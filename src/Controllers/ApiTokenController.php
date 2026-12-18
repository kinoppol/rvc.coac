<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Services\ApiTokenService;
use App\Services\AuditLogger;
use App\Support\Db;
use App\Support\JsonResponse;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;

/**
 * เชื่อมต่อ Claude: every signed-in user makes connection tokens for themself (no permission needed — a token
 * can do only what its owner can). Made and revoked only from a signed-in browser session, never with a token
 * or the mobile app's device token, and not while impersonating. An admin also sees and revokes everyone's.
 */
class ApiTokenController
{
    use JsonResponse;

    public function index(Request $request, Response $response): Response
    {
        $user = $request->getAttribute('user');
        try {
            $service = $this->service();
            $data = $service->forUser((int) $user['id']);
            $all = $user['role'] === 'admin' ? $service->allActive() : null;
        } catch (\PDOException $e) {
            if (!ApiTokenService::notMigrated($e)) {
                throw $e;
            }
            return $this->json($response, ['data' => [], 'not_migrated' => ApiTokenService::NOT_MIGRATED]);
        }
        return $this->json($response, ['data' => $data, 'all' => $all, 'roles' => $user['roles'] ?? [$user['role']], 'role' => $user['role']]);
    }

    public function store(Request $request, Response $response): Response
    {
        if ($denied = $this->browserOnly($request, $response)) {
            return $denied;
        }
        $user = $request->getAttribute('user');
        $body = (array) $request->getParsedBody();
        $roles = $user['roles'] ?? [$user['role']];
        $role = (string) ($body['role'] ?? $user['role']);
        if (!in_array($role, $roles, true)) {
            return $this->error($response, 'บทบาทที่เลือกไม่ใช่บทบาทของบัญชีนี้', 422);
        }
        $days = isset($body['days']) && (int) $body['days'] > 0 ? (int) $body['days'] : null;
        try {
            $made = $this->service()->create((int) $user['id'], (string) ($body['name'] ?? ''), $role, $days, $this->ip($request));
        } catch (\DomainException $e) {
            return $this->error($response, $e->getMessage(), 422);
        } catch (\PDOException $e) {
            if (!ApiTokenService::notMigrated($e)) {
                throw $e;
            }
            return $this->error($response, ApiTokenService::NOT_MIGRATED, 503);
        }
        return $this->json($response, $made, 201);
    }

    public function revoke(Request $request, Response $response, array $args): Response
    {
        if ($request->getAttribute('api_token') || $request->getAttribute('device')) {
            return $this->error($response, 'ยกเลิกโทเคนได้จากหน้าเว็บที่ลงชื่อเข้าใช้เท่านั้น', 403);
        }
        $user = $request->getAttribute('user');
        try {
            $this->service()->revoke((int) $args['id'], (int) $user['id'], $user['role'] === 'admin', $this->ip($request));
        } catch (\DomainException $e) {
            return $this->error($response, $e->getMessage(), 404);
        }
        return $this->json($response, ['ok' => true]);
    }

    private function browserOnly(Request $request, Response $response): ?Response
    {
        if ($request->getAttribute('api_token') || $request->getAttribute('via_device')) {
            return $this->error($response, 'สร้างโทเคนได้จากหน้าเว็บที่ลงชื่อเข้าใช้เท่านั้น', 403);
        }
        if ($request->getAttribute('impersonator')) {
            return $this->error($response, 'สร้างโทเคนขณะสวมสิทธิ์ผู้ใช้อื่นไม่ได้ ให้เจ้าของบัญชีลงชื่อเข้าใช้และสร้างเอง', 403);
        }
        return null;
    }

    private function service(): ApiTokenService
    {
        $db = Db::connection();
        return new ApiTokenService($db, new AuditLogger($db));
    }

    private function ip(Request $request): ?string
    {
        return $request->getServerParams()['REMOTE_ADDR'] ?? null;
    }
}
