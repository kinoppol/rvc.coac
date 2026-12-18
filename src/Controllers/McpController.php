<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Middleware\ApiTokenAuth;
use App\Services\McpToolbox;
use App\Support\AppShell;
use App\Support\Db;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;

/**
 * MCP server for Claude Desktop and other MCP clients (Streamable HTTP, stateless JSON-RPC 2.0; no SSE stream).
 *   POST /api/mcp              with "Authorization: Bearer rvc_…" (or X-Api-Token)
 *   POST /api/mcp/{token}      the token in the address, for clients that take only a URL (Claude's custom connector)
 * The token (ApiTokenService, made on the web page เชื่อมต่อ Claude) signs every call in as its owner; the tools
 * (McpToolbox) work through the system's own API, so they can do what that user can do on the web.
 */
class McpController
{
    private const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

    /** The running app, so tools can call its API (set in public/index.php). */
    public static ?App $app = null;

    public function handle(Request $request, Response $response, array $args): Response
    {
        $token = (string) ($args['token'] ?? '') ?: ApiTokenAuth::tokenOf($request);
        if ($token === '') {
            return $this->http($response, 401, ['error' => 'ต้องมีโทเคนเชื่อมต่อ (สร้างได้ที่หน้า "เชื่อมต่อ Claude" ในระบบ)'])
                ->withHeader('WWW-Authenticate', 'Bearer realm="rvc-coac"');
        }
        $resolved = ApiTokenAuth::resolve($request, $token);
        if ($resolved instanceof Response) {
            return $resolved;
        }
        $user = $resolved->getAttribute('user');

        $raw = (string) $request->getBody();
        $payload = json_decode($raw, true);
        if (!is_array($payload)) {
            return $this->http($response, 400, $this->error(null, -32700, 'Parse error'));
        }
        $toolbox = new McpToolbox(self::$app, Db::connection(), $user, $token, $request->getServerParams()['REMOTE_ADDR'] ?? null);

        $batch = array_is_list($payload) && $payload !== [];
        $answers = [];
        foreach ($batch ? $payload : [$payload] as $message) {
            $answer = is_array($message) ? $this->answer($message, $toolbox, $user) : $this->error(null, -32600, 'Invalid Request');
            if ($answer !== null) {
                $answers[] = $answer;
            }
        }
        if (!$answers) {
            return $response->withStatus(202); // only notifications / responses
        }
        return $this->http($response, 200, $batch ? $answers : $answers[0]);
    }

    /** GET (no server-sent stream is offered) and DELETE (no session to end). */
    public function noStream(Request $request, Response $response): Response
    {
        return $this->http($response, 405, ['error' => 'MCP endpoint นี้รับเฉพาะ POST (Streamable HTTP แบบไม่มี SSE)'])->withHeader('Allow', 'POST');
    }

    private function answer(array $m, McpToolbox $toolbox, array $user): ?array
    {
        $id = $m['id'] ?? null;
        $method = (string) ($m['method'] ?? '');
        if (!array_key_exists('id', $m) || $method === '') {
            return null; // a notification (notifications/initialized, cancelled…) or a reply to us
        }
        $params = (array) ($m['params'] ?? []);
        try {
            $result = match ($method) {
                'initialize' => [
                    'protocolVersion' => in_array($params['protocolVersion'] ?? '', self::PROTOCOLS, true) ? $params['protocolVersion'] : self::PROTOCOLS[1],
                    'capabilities' => ['tools' => ['listChanged' => false]],
                    'serverInfo' => ['name' => 'rvc-coac', 'title' => 'ระบบบริหารบัญชี ร้านค้าสหการ', 'version' => AppShell::build() ?: '1.0'],
                    'instructions' => McpToolbox::instructions() . "\nผู้ใช้: " . ($user['full_name'] ?? '') . ' (บทบาท ' . $user['role'] . ')',
                ],
                'ping' => new \stdClass(),
                'tools/list' => ['tools' => $toolbox->tools()],
                'tools/call' => $toolbox->call((string) ($params['name'] ?? ''), (array) ($params['arguments'] ?? [])),
                'resources/list' => ['resources' => []],
                'resources/templates/list' => ['resourceTemplates' => []],
                'prompts/list' => ['prompts' => []],
                default => null,
            };
        } catch (\Throwable $e) {
            return $method === 'tools/call'
                ? ['jsonrpc' => '2.0', 'id' => $id, 'result' => ['content' => [['type' => 'text', 'text' => 'เกิดข้อผิดพลาด: ' . $e->getMessage()]], 'isError' => true]]
                : $this->error($id, -32603, $e->getMessage());
        }
        if ($result === null) {
            return $this->error($id, -32601, "Method not found: {$method}");
        }
        return ['jsonrpc' => '2.0', 'id' => $id, 'result' => $result];
    }

    private function error(mixed $id, int $code, string $message): array
    {
        return ['jsonrpc' => '2.0', 'id' => $id, 'error' => ['code' => $code, 'message' => $message]];
    }

    private function http(Response $response, int $status, mixed $data): Response
    {
        $response->getBody()->write((string) json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        return $response->withHeader('Content-Type', 'application/json; charset=utf-8')->withHeader('Cache-Control', 'no-store')->withStatus($status);
    }
}
