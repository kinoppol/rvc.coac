<?php

declare(strict_types=1);

namespace App\Services;

use App\Repositories\ProductRepo;
use PDO;

class ReturnService
{
    public function __construct(
        private PDO $db,
        private ProductRepo $products,
        private DocumentNumberService $docs,
        private AuditLogger $audit
    ) {
    }

    /**
     * @param array<int,array{product_id:int, qty:int}> $items
     * @param \DateTimeImmutable|null $at when the return happened (numbered and dated by it); null = now
     */
    public function returnGoods(int $consignorId, array $items, ?string $recipientName, int $userId, ?string $ip, ?\DateTimeImmutable $at = null): array
    {
        if (empty($items)) {
            throw new \RuntimeException('ไม่มีรายการคืนสินค้า');
        }

        // Inside a caller's transaction (a consignor payout returning goods) it joins that one.
        $own = !$this->db->inTransaction();
        if ($own) {
            $this->db->beginTransaction();
        }
        try {
            $docNo = $this->docs->next('RT', 'return_documents', 'doc_no', $at);
            $insDoc = $this->db->prepare(
                'INSERT INTO return_documents (doc_no, consignor_id, user_id, recipient_name, total_qty, total_value, created_at)
                 VALUES (?, ?, ?, ?, 0, 0, COALESCE(?, NOW()))'
            );
            $insDoc->execute([$docNo, $consignorId, $userId, $recipientName, $at?->format('Y-m-d H:i:s')]);
            $docId = (int) $this->db->lastInsertId();

            $insItem = $this->db->prepare(
                'INSERT INTO return_items (return_document_id, product_id, qty, sale_price) VALUES (?, ?, ?, ?)'
            );

            $totalQty = 0;
            $totalValue = 0.0;

            foreach ($items as $line) {
                $stmt = $this->db->prepare('SELECT * FROM products WHERE id = ? FOR UPDATE');
                $stmt->execute([$line['product_id']]);
                $product = $stmt->fetch();
                if (!$product || (int) $product['consignor_id'] !== $consignorId) {
                    throw new \RuntimeException('ไม่พบสินค้าของผู้ฝากรายนี้');
                }
                $qty = (int) $line['qty'];
                if ($qty <= 0 || $qty > (int) $product['qty_stock']) {
                    throw new \RuntimeException('คืนได้ไม่เกินจำนวนคงเหลือของ ' . $product['name']);
                }

                $insItem->execute([$docId, $product['id'], $qty, $product['sale_price']]);
                $this->products->applyReturn((int) $product['id'], $qty, $userId, $ip);

                $totalQty += $qty;
                $totalValue += $qty * (float) $product['sale_price'];
            }

            $upd = $this->db->prepare('UPDATE return_documents SET total_qty = ?, total_value = ? WHERE id = ?');
            $upd->execute([$totalQty, round($totalValue, 2), $docId]);

            $this->audit->log('return_documents', $docId, 'create', null, [
                'doc_no' => $docNo, 'total_qty' => $totalQty, 'total_value' => round($totalValue, 2),
            ], $userId, $ip);

            if ($own) {
                $this->db->commit();
            }
            return ['id' => $docId, 'doc_no' => $docNo, 'total_qty' => $totalQty, 'total_value' => round($totalValue, 2)];
        } catch (\Throwable $e) {
            if ($own) {
                $this->db->rollBack();
            }
            throw $e;
        }
    }

    /**
     * Hands every piece of one consigned product back to its consignor: a return document like
     * any other takes the stock to 0, and the product's line in open counting rounds closes.
     */
    public function returnAll(int $productId, int $userId, ?string $ip): array
    {
        $this->db->beginTransaction();
        try {
            $stmt = $this->db->prepare('SELECT consignor_id, qty_stock FROM products WHERE id = ? FOR UPDATE');
            $stmt->execute([$productId]);
            $product = $stmt->fetch();
            if (!$product || $product['consignor_id'] === null) {
                throw new \RuntimeException('ไม่พบสินค้าฝากขายรายการนี้');
            }
            if ((int) $product['qty_stock'] <= 0) {
                throw new \RuntimeException('สินค้านี้ไม่มีคงเหลือให้คืน');
            }
            $result = $this->returnGoods((int) $product['consignor_id'], [['product_id' => $productId, 'qty' => (int) $product['qty_stock']]], null, $userId, $ip);
            (new StockCountService($this->db, $this->docs, $this->audit))
                ->closeReturnedLines($productId, StockCountService::RETURNED_NOTE . " (ปรับยอดเป็น 0) ตามใบคืน {$result['doc_no']}");
            $this->db->commit();
            return $result;
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /**
     * What a consignor had in the store at the end of $date, for a return the staff forgot to
     * record: each product's stock now, less what was received after that day (later lots
     * were not there to give back). sold_after: pieces of it sold after that day, a sign the
     * goods may still have been in the store.
     * @return array<int,array{product_id:int, name:string, sale_price:float, qty_stock:int, received_after:int, sold_after:int, qty:int}>
     */
    public function stockAsOf(int $consignorId, string $date, bool $lock = false): array
    {
        $next = (new \DateTimeImmutable($date))->modify('+1 day')->format('Y-m-d') . ' 00:00:00';
        $notCancelled = \App\Support\Db::hasColumn($this->db, 'receive_documents', 'cancelled_at') ? ' AND rd.cancelled_at IS NULL' : '';
        $stmt = $this->db->prepare(
            "SELECT p.id AS product_id, p.name, p.sale_price, p.qty_stock,
                    (SELECT COALESCE(SUM(ri.qty), 0) FROM receive_items ri JOIN receive_documents rd ON rd.id = ri.receive_document_id
                      WHERE ri.product_id = p.id AND rd.created_at >= ?{$notCancelled}) AS received_after,
                    (SELECT COALESCE(SUM(si.qty), 0) FROM sale_items si JOIN sales s ON s.id = si.sale_id
                      WHERE si.product_id = p.id AND COALESCE(s.business_date, DATE(s.sale_datetime)) > ?) AS sold_after
             FROM products p
             WHERE p.consignor_id = ? AND p.qty_stock > 0
             ORDER BY p.name ASC, p.id ASC" . ($lock ? ' FOR UPDATE' : '')
        );
        $stmt->execute([$next, $date, $consignorId]);
        $out = [];
        foreach ($stmt->fetchAll() as $r) {
            $qty = (int) $r['qty_stock'] - (int) $r['received_after'];
            if ($qty <= 0) {
                continue;
            }
            $out[] = [
                'product_id' => (int) $r['product_id'], 'name' => $r['name'], 'sale_price' => (float) $r['sale_price'],
                'qty_stock' => (int) $r['qty_stock'], 'received_after' => (int) $r['received_after'],
                'sold_after' => (int) $r['sold_after'], 'qty' => $qty,
            ];
        }
        return $out;
    }

    /**
     * A return the staff forgot to record: every consigned piece the consignor had in the store
     * at the end of $date goes back, on a return document dated that day with the reason
     * (admin / store manager; the controller checks the permission).
     */
    public function returnAllBackdated(int $consignorId, string $date, string $reason, ?string $recipientName, int $userId, ?string $ip): array
    {
        $reason = mb_substr(trim($reason), 0, 255);
        if ($reason === '') {
            throw new \RuntimeException('กรุณาระบุเหตุผลที่บันทึกคืนย้อนหลัง');
        }
        $d = \DateTimeImmutable::createFromFormat('!Y-m-d', $date);
        if (!$d || $d->format('Y-m-d') !== $date) {
            throw new \RuntimeException('วันที่คืนไม่ถูกต้อง');
        }
        if ($date >= date('Y-m-d')) {
            throw new \RuntimeException('วันที่คืนย้อนหลังต้องก่อนวันนี้ (คืนวันนี้ใช้การคืนสินค้าตามปกติ)');
        }
        if (!\App\Support\Db::hasColumn($this->db, 'return_documents', 'backdate_reason')) {
            throw new \RuntimeException('ยังคืนย้อนหลังไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0093) ก่อน');
        }
        // The day's end, so the return comes after whatever else happened that day.
        $at = new \DateTimeImmutable($date . ' 23:59:59');

        $this->db->beginTransaction();
        try {
            $lines = $this->stockAsOf($consignorId, $date, true);
            if (!$lines) {
                throw new \RuntimeException('ผู้ฝากรายนี้ไม่มีสินค้าคงเหลือ ณ วันที่ ' . $date . ' ให้คืน');
            }
            $recipient = trim((string) $recipientName);
            $result = $this->returnGoods(
                $consignorId,
                array_map(fn ($l) => ['product_id' => $l['product_id'], 'qty' => $l['qty']], $lines),
                $recipient !== '' ? mb_substr($recipient, 0, 150) : null,
                $userId, $ip, $at
            );
            $this->db->prepare('UPDATE return_documents SET backdate_reason = ?, backdate_entered_at = NOW() WHERE id = ?')
                ->execute([$reason, $result['id']]);
            // Products now at 0: close their lines in open counting rounds, as a whole return does.
            $counts = new StockCountService($this->db, $this->docs, $this->audit);
            foreach ($lines as $l) {
                if ($l['qty'] === $l['qty_stock']) {
                    $counts->closeReturnedLines($l['product_id'], StockCountService::RETURNED_NOTE . " (ปรับยอดเป็น 0) ตามใบคืน {$result['doc_no']}");
                }
            }
            $this->audit->log('return_documents', $result['id'], 'backdate', null,
                ['doc_no' => $result['doc_no'], 'return_date' => $date, 'reason' => $reason, 'total_qty' => $result['total_qty']], $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
        return $result + ['return_date' => $date];
    }

    /** Recent return documents (newest first), optionally matching a doc no., consignor, recipient or product name. */
    public function documents(string $q = '', int $limit = 50): array
    {
        $like = '%' . addcslashes($q, '%_\\') . '%';
        // Cancel columns come with migration 0050; until it runs nothing is cancelled.
        $cancel = \App\Support\Db::hasColumn($this->db, 'return_documents', 'cancelled_at')
            ? 'rd.cancelled_at, rd.cancel_reason' : 'NULL AS cancelled_at, NULL AS cancel_reason';
        // Backdated returns (migration 0093) show their reason.
        $cancel .= \App\Support\Db::hasColumn($this->db, 'return_documents', 'backdate_reason')
            ? ', rd.backdate_reason, rd.backdate_entered_at' : ', NULL AS backdate_reason, NULL AS backdate_entered_at';
        $stmt = $this->db->prepare(
            "SELECT rd.id, rd.doc_no, rd.created_at, rd.recipient_name, rd.total_qty, rd.total_value, {$cancel},
                    c.code AS consignor_code, c.name AS consignor_name, u.full_name AS user_name,
                    (SELECT COUNT(*) FROM return_items ri WHERE ri.return_document_id = rd.id) AS items,
                    (SELECT GROUP_CONCAT(p.name ORDER BY ri.id SEPARATOR ', ') FROM return_items ri JOIN products p ON p.id = ri.product_id
                      WHERE ri.return_document_id = rd.id) AS names
             FROM return_documents rd
             JOIN consignors c ON c.id = rd.consignor_id
             LEFT JOIN users u ON u.id = rd.user_id
             WHERE ? = '' OR rd.doc_no LIKE ? OR c.name LIKE ? OR c.code LIKE ? OR rd.recipient_name LIKE ?
                OR EXISTS (SELECT 1 FROM return_items ri JOIN products p ON p.id = ri.product_id WHERE ri.return_document_id = rd.id AND p.name LIKE ?)
             ORDER BY rd.id DESC
             LIMIT " . max(1, min(200, $limit))
        );
        $stmt->execute([$q, $like, $like, $like, $like, $like]);
        return $stmt->fetchAll();
    }

    /** One return document with its lines and each lot's current stock. */
    public function document(int $id): ?array
    {
        $stmt = $this->db->prepare(
            \App\Support\Db::hasColumn($this->db, 'return_documents', 'cancelled_by')
                ? 'SELECT rd.*, c.code AS consignor_code, c.name AS consignor_name, u.full_name AS user_name, cu.full_name AS cancelled_by_name
                   FROM return_documents rd JOIN consignors c ON c.id = rd.consignor_id LEFT JOIN users u ON u.id = rd.user_id
                   LEFT JOIN users cu ON cu.id = rd.cancelled_by
                   WHERE rd.id = ?'
                : 'SELECT rd.*, NULL AS cancelled_at, NULL AS cancel_reason, NULL AS cancelled_by_name,
                          c.code AS consignor_code, c.name AS consignor_name, u.full_name AS user_name
                   FROM return_documents rd JOIN consignors c ON c.id = rd.consignor_id LEFT JOIN users u ON u.id = rd.user_id
                   WHERE rd.id = ?'
        );
        $stmt->execute([$id]);
        $doc = $stmt->fetch();
        if (!$doc) {
            return null;
        }
        $items = $this->db->prepare(
            'SELECT ri.id, ri.product_id, ri.qty, ri.sale_price, p.name, p.barcode, p.expiry_date, p.qty_stock
             FROM return_items ri JOIN products p ON p.id = ri.product_id
             WHERE ri.return_document_id = ? ORDER BY ri.id'
        );
        $items->execute([$id]);
        $doc['items'] = $items->fetchAll();
        return $doc;
    }

    /** Admin: cancels a return with a reason; its goods go back into the store's stock (the document stays). */
    public function cancel(int $docId, string $reason, int $userId, ?string $ip): array
    {
        $reason = mb_substr(trim($reason), 0, 255);
        if ($reason === '') {
            throw new \RuntimeException('กรุณาระบุเหตุผลที่ยกเลิก');
        }
        $this->db->beginTransaction();
        try {
            $stmt = $this->db->prepare('SELECT * FROM return_documents WHERE id = ? FOR UPDATE');
            $stmt->execute([$docId]);
            $doc = $stmt->fetch();
            if (!$doc) {
                throw new \RuntimeException('ไม่พบใบคืนสินค้า');
            }
            if (!array_key_exists('cancelled_at', $doc)) {
                throw new \RuntimeException('ยังยกเลิกใบคืนสินค้าไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0050) ก่อน');
            }
            if ($doc['cancelled_at'] !== null) {
                throw new \RuntimeException('ใบคืนสินค้านี้ถูกยกเลิกไปแล้ว');
            }
            $stmt = $this->db->prepare('SELECT product_id, qty FROM return_items WHERE return_document_id = ?');
            $stmt->execute([$docId]);
            $back = $this->db->prepare(
                'UPDATE products SET qty_returned = GREATEST(qty_returned - ?, 0), qty_stock = qty_stock + ?, updated_at = NOW() WHERE id = ?'
            );
            foreach ($stmt->fetchAll() as $line) {
                $back->execute([(int) $line['qty'], (int) $line['qty'], (int) $line['product_id']]);
            }
            $this->db->prepare('UPDATE return_documents SET cancelled_by = ?, cancelled_at = NOW(), cancel_reason = ? WHERE id = ?')
                ->execute([$userId, $reason, $docId]);
            $this->audit->log('return_documents', $docId, 'cancel',
                ['doc_no' => $doc['doc_no'], 'total_qty' => (int) $doc['total_qty'], 'total_value' => (float) $doc['total_value']],
                ['cancel_reason' => $reason], $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
        return $this->document($docId);
    }
}
