<?php

declare(strict_types=1);

namespace App\Services;

use App\Support\Db;
use PDO;

/**
 * ใบเบิกเงิน: claims back the money of purchases that were not paid from the drawer, several on
 * one voucher. A purchase on an active voucher cannot go on another until that one is cancelled,
 * and meanwhile its total, its money source and its status cannot change (migration 0095).
 */
class PurchaseVoucherService
{
    private const MAX_ITEMS = 200;

    public function __construct(private PDO $db, private AuditLogger $audit)
    {
    }

    public function ready(): bool
    {
        return Db::hasColumn($this->db, 'purchase_voucher_items', 'active_purchase_id')
            && Db::hasColumn($this->db, 'closing_purchase_flags', 'from_drawer');
    }

    /**
     * The active voucher of each purchase that is on one.
     * @param int[] $purchaseIds
     * @return array<int,array{id:int,doc_no:string}>
     */
    public function activeFor(array $purchaseIds): array
    {
        if (!$purchaseIds || !$this->ready()) {
            return [];
        }
        $stmt = $this->db->prepare(
            'SELECT vi.active_purchase_id, v.id, v.doc_no FROM purchase_voucher_items vi JOIN purchase_vouchers v ON v.id = vi.voucher_id
             WHERE vi.active_purchase_id IN (' . self::marks($purchaseIds) . ')'
        );
        $stmt->execute(array_values($purchaseIds));
        $out = [];
        foreach ($stmt->fetchAll() as $r) {
            $out[(int) $r['active_purchase_id']] = ['id' => (int) $r['id'], 'doc_no' => $r['doc_no']];
        }
        return $out;
    }

    /** Refuses a change to a purchase that its active voucher relies on. */
    public function guard(int $purchaseId, string $action): void
    {
        $voucher = $this->activeFor([$purchaseId])[$purchaseId] ?? null;
        if ($voucher) {
            throw new \RuntimeException("ใบซื้อนี้อยู่ในใบเบิกเงิน {$voucher['doc_no']} {$action}ไม่ได้ ต้องยกเลิกใบเบิกเงินก่อน");
        }
    }

    /**
     * Adds from_drawer, voucher and can_voucher to purchase rows.
     */
    public function decorate(array $rows): array
    {
        $ids = array_map(fn ($d) => (int) $d['id'], $rows);
        if (!$ids || !$this->ready()) {
            return $rows;
        }
        $stmt = $this->db->prepare('SELECT purchase_id, from_drawer FROM closing_purchase_flags WHERE purchase_id IN (' . self::marks($ids) . ')');
        $stmt->execute($ids);
        $flags = array_column($stmt->fetchAll(), 'from_drawer', 'purchase_id');
        $vouchers = $this->activeFor($ids);
        return array_map(function ($d) use ($flags, $vouchers) {
            $id = (int) $d['id'];
            $d['from_drawer'] = (bool) ($flags[$id] ?? 1);
            $d['voucher'] = $vouchers[$id] ?? null;
            $d['can_voucher'] = !$d['voucher'] && self::problem($d) === null;
            return $d;
        }, $rows);
    }

    /** Why a purchase (with from_drawer) cannot be claimed, null when it can. */
    private static function problem(array $d): ?string
    {
        return match (true) {
            ($d['status'] ?? 'active') === 'cancelled' => 'ถูกยกเลิกแล้ว',
            ($d['status'] ?? 'active') !== 'active' => 'ยังไม่ได้รับสินค้าเข้าร้าน',
            ($d['funding'] ?? '') === 'stock' => 'เป็นสินค้าคงค้าง ไม่ได้จ่ายเงินซื้อ',
            (bool) $d['from_drawer'] => 'ใช้เงินในลิ้นชัก',
            (float) $d['total'] <= 0 => 'ไม่มียอดเงิน',
            default => null,
        };
    }

    /** @param array{purchase_ids?:array, payee_name?:string, voucher_date?:string, note?:string} $d */
    public function create(array $d, int $userId, ?string $ip): array
    {
        $this->assertReady();
        $ids = array_values(array_unique(array_filter(array_map('intval', (array) ($d['purchase_ids'] ?? [])), fn ($i) => $i > 0)));
        if (!$ids) {
            throw new \RuntimeException('กรุณาเลือกใบซื้ออย่างน้อย 1 ใบ');
        }
        if (count($ids) > self::MAX_ITEMS) {
            throw new \RuntimeException('เลือกได้ไม่เกิน ' . self::MAX_ITEMS . ' ใบต่อใบเบิกเงิน');
        }
        $payee = mb_substr(trim((string) ($d['payee_name'] ?? '')), 0, 150);
        if ($payee === '') {
            throw new \RuntimeException('กรุณาระบุชื่อผู้เบิกเงิน');
        }
        $date = trim((string) ($d['voucher_date'] ?? '')) ?: date('Y-m-d');
        $parsed = \DateTimeImmutable::createFromFormat('!Y-m-d', $date);
        if (!$parsed || $parsed->format('Y-m-d') !== $date) {
            throw new \RuntimeException('วันที่ใบเบิกเงินไม่ถูกต้อง');
        }
        $note = mb_substr(trim((string) ($d['note'] ?? '')), 0, 255);

        $this->db->beginTransaction();
        try {
            // Locked, so the same purchase cannot be claimed, edited or cancelled at the same moment.
            $stmt = $this->db->prepare('SELECT * FROM purchase_documents WHERE id IN (' . self::marks($ids) . ') ORDER BY id FOR UPDATE');
            $stmt->execute($ids);
            $docs = $this->decorate($stmt->fetchAll());
            if (count($docs) !== count($ids)) {
                throw new \RuntimeException('ไม่พบใบซื้อบางใบที่เลือก กรุณาโหลดหน้าใหม่');
            }
            foreach ($docs as $doc) {
                if ($doc['voucher']) {
                    throw new \RuntimeException("ใบซื้อ {$doc['doc_no']} อยู่ในใบเบิกเงิน {$doc['voucher']['doc_no']} แล้ว ต้องยกเลิกใบเบิกเงินนั้นก่อน");
                }
                if ($why = self::problem($doc)) {
                    throw new \RuntimeException("สร้างใบเบิกเงินจากใบซื้อ {$doc['doc_no']} ไม่ได้: {$why}");
                }
            }
            $total = round(array_sum(array_map(fn ($x) => (float) $x['total'], $docs)), 2);
            $docNo = (new DocumentNumberService($this->db))->next('PV', 'purchase_vouchers');
            $this->db->prepare(
                'INSERT INTO purchase_vouchers (doc_no, voucher_date, payee_name, total, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, NOW())'
            )->execute([$docNo, $date, $payee, $total, $note !== '' ? $note : null, $userId]);
            $id = (int) $this->db->lastInsertId();
            $add = $this->db->prepare('INSERT INTO purchase_voucher_items (voucher_id, purchase_id, active_purchase_id, amount) VALUES (?, ?, ?, ?)');
            foreach ($docs as $doc) {
                $add->execute([$id, $doc['id'], $doc['id'], $doc['total']]);
                $this->audit->log('purchase_documents', (int) $doc['id'], 'update', null, ['note' => "สร้างใบเบิกเงิน {$docNo}"], $userId, $ip);
            }
            $this->audit->log('purchase_vouchers', $id, 'create', null, [
                'doc_no' => $docNo, 'payee_name' => $payee, 'total' => $total, 'purchases' => array_column($docs, 'doc_no'),
            ], $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            if ($e instanceof \PDOException && ($e->errorInfo[0] ?? '') === '23000') {
                throw new \RuntimeException('มีผู้สร้างใบเบิกเงินพร้อมกัน กรุณาลองอีกครั้ง');
            }
            throw $e;
        }
        return $this->find($id);
    }

    /** Cancels a voucher: its purchases can be claimed again. */
    public function cancel(int $id, string $reason, int $userId, ?string $ip): array
    {
        $this->assertReady();
        $reason = mb_substr(trim($reason), 0, 255);
        if ($reason === '') {
            throw new \RuntimeException('กรุณาระบุเหตุผลที่ยกเลิก');
        }
        $this->db->beginTransaction();
        try {
            $stmt = $this->db->prepare('SELECT * FROM purchase_vouchers WHERE id = ? FOR UPDATE');
            $stmt->execute([$id]);
            $v = $stmt->fetch();
            if (!$v) {
                throw new \RuntimeException('ไม่พบใบเบิกเงิน');
            }
            if ($v['cancelled_at'] !== null) {
                throw new \RuntimeException("ใบเบิกเงิน {$v['doc_no']} ถูกยกเลิกไปแล้ว");
            }
            $this->db->prepare('UPDATE purchase_vouchers SET cancelled_at = NOW(), cancelled_by = ?, cancel_reason = ? WHERE id = ?')->execute([$userId, $reason, $id]);
            $this->db->prepare('UPDATE purchase_voucher_items SET active_purchase_id = NULL WHERE voucher_id = ?')->execute([$id]);
            $items = $this->db->prepare('SELECT purchase_id FROM purchase_voucher_items WHERE voucher_id = ?');
            $items->execute([$id]);
            foreach ($items->fetchAll(PDO::FETCH_COLUMN) as $purchaseId) {
                $this->audit->log('purchase_documents', (int) $purchaseId, 'update', null, ['note' => "ยกเลิกใบเบิกเงิน {$v['doc_no']}"], $userId, $ip);
            }
            $this->audit->log('purchase_vouchers', $id, 'cancel', ['doc_no' => $v['doc_no'], 'total' => (float) $v['total']], ['reason' => $reason], $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
        return $this->find($id);
    }

    public function find(int $id): ?array
    {
        $this->assertReady();
        $stmt = $this->db->prepare(
            'SELECT v.*, u.full_name AS created_by_name, c.full_name AS cancelled_by_name FROM purchase_vouchers v
             LEFT JOIN users u ON u.id = v.created_by LEFT JOIN users c ON c.id = v.cancelled_by WHERE v.id = ?'
        );
        $stmt->execute([$id]);
        $v = $stmt->fetch();
        if (!$v) {
            return null;
        }
        $items = $this->db->prepare(
            'SELECT vi.purchase_id, vi.amount, pd.doc_no, pd.supplier_name, pd.receipt_no, pd.receipt_date
             FROM purchase_voucher_items vi JOIN purchase_documents pd ON pd.id = vi.purchase_id
             WHERE vi.voucher_id = ? ORDER BY COALESCE(pd.receipt_date, DATE(pd.created_at)), pd.id'
        );
        $items->execute([$id]);
        return $v + ['items' => $items->fetchAll()];
    }

    /** Newest first, cancelled ones included. */
    public function list(int $page = 1, int $per = 20): array
    {
        $this->assertReady();
        $page = max(1, $page);
        $rows = $this->db->query(
            'SELECT v.*, u.full_name AS created_by_name, (SELECT COUNT(*) FROM purchase_voucher_items vi WHERE vi.voucher_id = v.id) AS item_count
             FROM purchase_vouchers v LEFT JOIN users u ON u.id = v.created_by
             ORDER BY v.id DESC LIMIT ' . $per . ' OFFSET ' . (($page - 1) * $per)
        )->fetchAll();
        return ['data' => $rows, 'total' => (int) $this->db->query('SELECT COUNT(*) FROM purchase_vouchers')->fetchColumn(), 'page' => $page, 'per' => $per];
    }

    private function assertReady(): void
    {
        if (!$this->ready()) {
            throw new \RuntimeException('ยังใช้ใบเบิกเงินไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0095) ก่อน');
        }
    }

    private static function marks(array $ids): string
    {
        return implode(',', array_fill(0, count($ids), '?'));
    }
}
