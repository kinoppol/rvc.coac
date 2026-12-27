<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Services\AuditLogger;
use App\Services\PurchaseVoucherService;
use App\Support\Db;
use App\Support\JsonResponse;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;

/** ใบเบิกเงิน for purchases not paid from the drawer (PurchaseVoucherService). */
class PurchaseVoucherController
{
    use JsonResponse;

    /** ?page= */
    public function index(Request $request, Response $response): Response
    {
        return $this->run($response, fn ($s) => $s->list((int) ($request->getQueryParams()['page'] ?? 1)));
    }

    public function show(Request $request, Response $response, array $args): Response
    {
        return $this->run($response, function ($s) use ($args) {
            $voucher = $s->find((int) $args['id']);
            if (!$voucher) {
                throw new \RuntimeException('ไม่พบใบเบิกเงิน');
            }
            return ['data' => $voucher];
        });
    }

    /** Body: purchase_ids[], payee_name, voucher_date (YYYY-MM-DD, today when empty), note */
    public function store(Request $request, Response $response): Response
    {
        return $this->run($response, fn ($s) => ['data' => $s->create((array) $request->getParsedBody(), $this->userId($request), $this->ip($request))], 201);
    }

    /** Body: reason */
    public function cancel(Request $request, Response $response, array $args): Response
    {
        $reason = (string) (((array) $request->getParsedBody())['reason'] ?? '');
        return $this->run($response, fn ($s) => ['data' => $s->cancel((int) $args['id'], $reason, $this->userId($request), $this->ip($request))]);
    }

    private function run(Response $response, callable $do, int $status = 200): Response
    {
        $db = Db::connection();
        try {
            return $this->json($response, $do(new PurchaseVoucherService($db, new AuditLogger($db))), $status);
        } catch (\PDOException $e) {
            throw $e;
        } catch (\RuntimeException $e) {
            return $this->error($response, $e->getMessage(), 422);
        }
    }

    private function userId(Request $request): int
    {
        return (int) $request->getAttribute('user')['id'];
    }

    private function ip(Request $request): ?string
    {
        return $request->getServerParams()['REMOTE_ADDR'] ?? null;
    }
}
