<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Services\AuditLogger;
use App\Services\SelfUpdateService;
use App\Support\Db;
use App\Support\JsonResponse;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;

/** ตั้งค่าระบบ > อัปเดตระบบ: admins only (see SelfUpdateService). */
class SelfUpdateController
{
    use JsonResponse;

    /** GET /admin/update — what is installed, local only (no network). */
    public function index(Request $request, Response $response): Response
    {
        if ($denied = $this->deny($request, $response)) {
            return $denied;
        }
        $svc = new SelfUpdateService();
        $unavailable = $svc->unavailable();
        return $this->json($response, ['data' => [
            'unavailable' => $unavailable,
            'permission_problem' => $unavailable ? null : $svc->permissionProblem(),
            'status' => $unavailable ? null : $svc->status(),
            'pending_migrations' => $svc->pendingMigrations(),
            'history' => $svc->history(),
        ]]);
    }

    /** POST /admin/update/check — git fetch, then the commits not installed yet. */
    public function check(Request $request, Response $response): Response
    {
        if ($denied = $this->deny($request, $response)) {
            return $denied;
        }
        @set_time_limit(180);
        $svc = new SelfUpdateService();
        if ($problem = $svc->unavailable() ?? $svc->permissionProblem()) {
            return $this->error($response, $problem, 422);
        }
        try {
            return $this->json($response, ['data' => $svc->check()]);
        } catch (\RuntimeException $e) {
            return $this->error($response, $e->getMessage(), 502);
        }
    }

    /** POST /admin/update/run {confirm: "อัปเดต"} */
    public function run(Request $request, Response $response): Response
    {
        if ($denied = $this->deny($request, $response)) {
            return $denied;
        }
        $body = (array) $request->getParsedBody();
        if (trim((string) ($body['confirm'] ?? '')) !== 'อัปเดต') {
            return $this->error($response, 'ยืนยันการอัปเดตก่อน', 422);
        }
        @set_time_limit(300);
        ignore_user_abort(true); // closing the tab must not stop git half way
        $svc = new SelfUpdateService();
        if ($problem = $svc->unavailable() ?? $svc->permissionProblem()) {
            return $this->error($response, $problem, 422);
        }
        $user = $request->getAttribute('user');
        $ip = $request->getServerParams()['REMOTE_ADDR'] ?? null;
        try {
            $result = $svc->update($user);
        } catch (\RuntimeException $e) {
            (new AuditLogger(Db::connection()))->log('system', 0, 'self_update', null, ['ok' => false, 'error' => $e->getMessage()], (int) $user['id'], $ip);
            return $this->error($response, $e->getMessage(), 502);
        }
        $logged = $result;
        unset($logged['output']);
        (new AuditLogger(Db::connection()))->log('system', 0, 'self_update', null, $logged, (int) $user['id'], $ip);
        return $this->json($response, ['data' => $result]);
    }

    /**
     * POST /admin/update/migrate — runs the pending migrations. Called by the page right after a successful
     * update, as its own request so the new code is loaded (and by the button when some are left pending).
     */
    public function migrate(Request $request, Response $response): Response
    {
        if ($denied = $this->deny($request, $response)) {
            return $denied;
        }
        @set_time_limit(600);
        ignore_user_abort(true); // closing the tab must not stop a migration half way
        $user = $request->getAttribute('user');
        $result = (new SelfUpdateService())->migrate();
        (new AuditLogger(Db::connection()))->log('migrations', 0, 'run_after_update', null, [
            'ran' => $result['ran'], 'pending' => count($result['pending']), 'error' => $result['error'],
        ], (int) $user['id'], $request->getServerParams()['REMOTE_ADDR'] ?? null);
        if ($result['error'] !== null) {
            return $this->json($response, ['error' => $result['error'], 'data' => $result], 500);
        }
        return $this->json($response, ['data' => $result]);
    }

    private function deny(Request $request, Response $response): ?Response
    {
        $user = $request->getAttribute('user');
        return ($user['role'] ?? '') === 'admin' ? null : $this->error($response, 'เฉพาะผู้ดูแลระบบเท่านั้น', 403);
    }
}
