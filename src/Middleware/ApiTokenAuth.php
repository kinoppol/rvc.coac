<?php

declare(strict_types=1);

namespace App\Middleware;

use App\Repositories\UserRepo;
use App\Services\ApiTokenService;
use App\Services\AuditLogger;
use App\Support\Db;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\Psr7\Factory\ResponseFactory;

/**
 * Connection tokens (ApiTokenService) sign a request in as the user who made them:
 * "Authorization: Bearer rvc_…" or "X-Api-Token: rvc_…". The request then carries 'user' (with role and
 * roles, like AuthMiddleware: the role chosen when the token was made, else the user's first) and 'api_token'.
 * Used by AuthMiddleware, so a token reaches every web endpoint the user may use, and by McpController.
 */
final class ApiTokenAuth
{
    /** The connection token the request carries, or '' (a device token is not one). */
    public static function tokenOf(Request $request): string
    {
        $token = trim($request->getHeaderLine('X-Api-Token'));
        if ($token === '' && preg_match('/^Bearer\s+(\S+)$/i', $request->getHeaderLine('Authorization'), $m)) {
            $token = $m[1];
        }
        return ApiTokenService::looksLikeToken($token) ? $token : '';
    }

    public static function resolve(Request $request, string $token): Request|Response
    {
        $db = Db::connection();
        $tokens = new ApiTokenService($db, new AuditLogger($db));
        try {
            $row = $tokens->byToken($token);
        } catch (\PDOException $e) {
            if (!ApiTokenService::notMigrated($e)) {
                throw $e;
            }
            return self::deny(503, ApiTokenService::NOT_MIGRATED);
        }
        if (!$row) {
            return self::deny(401, 'โทเคนเชื่อมต่อไม่ถูกต้อง ถูกยกเลิก หรือหมดอายุแล้ว กรุณาสร้างโทเคนใหม่ที่หน้า "เชื่อมต่อ Claude"');
        }
        $users = new UserRepo($db);
        $user = $users->find((int) $row['user_id']);
        if (!$user || !UserRepo::canSignIn($user)) {
            return self::deny(403, 'บัญชีผู้ใช้ของโทเคนนี้ปิดอยู่หรือถูกระงับ กรุณาติดต่อผู้ดูแลระบบ');
        }
        $roles = $users->rolesOf($user);
        if (!$roles) {
            return self::deny(403, 'บัญชีนี้ยังไม่ได้ผูกกับผู้ฝากขาย กรุณาติดต่อผู้ดูแลระบบ');
        }
        $user['role'] = in_array($row['role'], $roles, true) ? $row['role'] : $roles[0];
        $user['roles'] = $roles;
        $tokens->touch($row, $request->getServerParams()['REMOTE_ADDR'] ?? null, $request->getHeaderLine('X-Mcp-Client') ?: $request->getHeaderLine('User-Agent'));
        return $request->withAttribute('user', $user)->withAttribute('api_token', ['id' => (int) $row['id'], 'name' => $row['name']]);
    }

    private static function deny(int $status, string $message): Response
    {
        $response = (new ResponseFactory())->createResponse($status);
        $response->getBody()->write(json_encode(['error' => $message], JSON_UNESCAPED_UNICODE));
        return $response->withHeader('Content-Type', 'application/json; charset=utf-8');
    }
}
