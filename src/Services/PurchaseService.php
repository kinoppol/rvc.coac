<?php

declare(strict_types=1);

namespace App\Services;

use App\Repositories\ProductRepo;
use PDO;

/**
 * Purchases of store-owned goods (ใบซื้อสินค้าเข้าร้าน). Each line either
 * restocks an existing store product (matched by id, barcode or exact name)
 * or creates a new one with consignor_id = NULL. Receipt prices are the cost.
 */
class PurchaseService
{
    public function __construct(
        private PDO $db,
        private ProductRepo $products,
        private SettingsService $settings,
        private DocumentNumberService $docs,
        private AttachmentService $attachments,
        private AuditLogger $audit
    ) {
    }

    /** Promotion prices are kept once migration 0070 has run. */
    public function promoReady(): bool
    {
        return \App\Support\Db::hasColumn($this->db, 'products', 'on_promo');
    }

    /** A product's normal price: while it sells at a promotion price, the price kept aside. */
    public static function regularOf(array $p): float
    {
        return !empty($p['on_promo']) && (float) ($p['regular_price'] ?? 0) > 0 ? (float) $p['regular_price'] : (float) $p['sale_price'];
    }

    /** What the form shows for a product's prices: normal, the latest promotion, and which one sells now. */
    public static function pricesOf(array $p): array
    {
        return [
            'regular_price' => self::regularOf($p),
            'promo_price' => isset($p['promo_price']) && (float) $p['promo_price'] > 0 ? (float) $p['promo_price'] : null,
            'on_promo' => !empty($p['on_promo']),
        ];
    }

    public function markupPercent(): float
    {
        return (float) ($this->settings->get('purchase_markup_percent') ?? 20);
    }

    /** Default selling price: cost + markup, rounded like consignment prices. */
    public function suggestedPrice(float $unitCost): float
    {
        $raw = $unitCost * (1 + $this->markupPercent() / 100);
        return match ($this->settings->get('rounding_mode') ?? 'whole_baht') {
            'quarter_baht' => round(ceil(($raw - 1e-9) * 4) / 4, 2),
            'none' => round($raw, 2),
            default => (float) ceil($raw - 1e-9),
        };
    }

    /**
     * Finds the store-owned product a receipt line refers to: explicit id, then
     * barcode (piece barcode, a known pack barcode, or one seen on an earlier
     * purchase of it), then
     * per-piece product name, then the same receipt wording as before.
     */
    public function matchProduct(?int $productId, ?string $barcode, string $productName, string $receiptName = ''): ?array
    {
        $first = function (string $sql, array $params): ?array {
            $stmt = $this->db->prepare($sql);
            $stmt->execute($params);
            return $stmt->fetch() ?: null;
        };
        if ($productId && ($row = $first('SELECT * FROM products WHERE id = ? AND consignor_id IS NULL', [$productId]))) {
            return $row;
        }
        $barcode = trim((string) $barcode);
        if ($barcode !== '') {
            $row = $first('SELECT * FROM products WHERE barcode = ? AND consignor_id IS NULL ORDER BY id DESC LIMIT 1', [$barcode])
                ?? $this->products->findByPackBarcode($barcode)
                ?? $first(
                    'SELECT p.* FROM purchase_items pi JOIN products p ON p.id = pi.product_id
                     WHERE pi.barcode = ? AND p.consignor_id IS NULL ORDER BY pi.id DESC LIMIT 1',
                    [$barcode]
                );
            if ($row) {
                return $row;
            }
        }
        foreach (array_unique(array_filter([trim($productName), trim($receiptName)])) as $name) {
            $row = $first('SELECT * FROM products WHERE name = ? AND consignor_id IS NULL ORDER BY id DESC LIMIT 1', [$name])
                ?? $first(
                    'SELECT p.* FROM purchase_items pi JOIN products p ON p.id = pi.product_id
                     WHERE pi.receipt_name = ? AND p.consignor_id IS NULL ORDER BY pi.id DESC LIMIT 1',
                    [$name]
                );
            if ($row) {
                return $row;
            }
        }
        return null;
    }

    /**
     * Whether this receipt line was recorded as a business-use supply last
     * time (same barcode or wording), so the same choice is suggested again.
     */
    public function previousType(?string $barcode, string $receiptName, string $productName): ?string
    {
        $stmt = $this->db->prepare(
            'SELECT item_type FROM purchase_items
             WHERE (barcode IS NOT NULL AND barcode = ?) OR receipt_name = ? OR receipt_name = ?
             ORDER BY id DESC LIMIT 1'
        );
        $stmt->execute([trim((string) $barcode), trim($receiptName), trim($productName)]);
        $type = $stmt->fetchColumn();
        return $type === false ? null : (string) $type;
    }

    /**
     * Normalises one receipt line. qty/unit_cost are as printed (packs); goods
     * bought by the pack are stocked, costed and priced per piece.
     */
    private function line(array $item): array
    {
        $receiptName = trim((string) ($item['name'] ?? ''));
        [$guessName, $guessPack] = ReceiptExtractor::splitPack($receiptName);
        $barcode = trim((string) ($item['barcode'] ?? ''));
        // pack_fixed: the pack size was set by hand (or comes from a saved purchase), even 1 —
        // never guessed again from the name ("60" may be grams) or a pack barcode saved before.
        $packFixed = !empty($item['pack_fixed']) && isset($item['pack_size']) && (int) $item['pack_size'] >= 1;
        $pack = $packFixed ? min((int) $item['pack_size'], 1000)
            : (isset($item['pack_size']) && (int) $item['pack_size'] > 1 ? min((int) $item['pack_size'], 1000) : $guessPack);
        // A known pack barcode tells how many pieces are in it, even when the receipt does not.
        if (!$packFixed && $pack <= 1 && $barcode !== '' && ($known = $this->products->findByPackBarcode($barcode))) {
            $pack = (int) $known['pack_size'];
        }
        $productName = trim((string) ($item['product_name'] ?? ''));
        if ($productName === '') {
            $productName = $pack > 1 ? $guessName : $receiptName;
        }
        $qty = (int) ($item['qty'] ?? 0);
        $packCost = 0.0;
        if (isset($item['unit_cost']) && (float) $item['unit_cost'] > 0) {
            $packCost = round((float) $item['unit_cost'], 2);
        } elseif (isset($item['line_total']) && (float) $item['line_total'] > 0 && $qty > 0) {
            $packCost = round((float) $item['line_total'] / $qty, 2);
        }
        $lineTotal = isset($item['line_total']) && (float) $item['line_total'] > 0
            ? round((float) $item['line_total'], 2)
            : round($packCost * max($qty, 0), 2);
        $units = max($qty, 0) * $pack;
        $type = $item['item_type'] ?? null;
        $salePrice = isset($item['sale_price']) && (float) $item['sale_price'] > 0 ? round((float) $item['sale_price'], 2) : null;
        // Bought on a manufacturer's promotion: sale_price is the promotion price for this round.
        $promo = !empty($item['promo']) && $salePrice !== null;
        return [
            // 'supply' = bought for use in the business: cost only, never stocked or priced.
            'item_type' => in_array($type, ['stock', 'supply'], true) ? $type : null,
            'receipt_name' => $receiptName !== '' ? $receiptName : $productName,
            'product_name' => $productName,
            'barcode' => $barcode !== '' ? $barcode : null,
            'product_id' => isset($item['product_id']) ? (int) $item['product_id'] : null,
            // The user said this line is not any existing product: skip matching and create one.
            'new_product' => !empty($item['new_product']),
            'qty' => $qty,
            'pack_size' => $pack,
            'pack_fixed' => $packFixed,
            'units' => $units,
            'pack_cost' => $packCost,
            'line_total' => $lineTotal,
            // Line total already reflects per-line discounts.
            'piece_cost' => $units > 0 ? round($lineTotal / $units, 2) : 0.0,
            'sale_price' => $salePrice,
            // An edited purchase line whose price was not touched: the product keeps the price it sells at
            // now (a later purchase or the stock page may have changed it); the line keeps its own.
            'keep_price' => !empty($item['keep_price']),
            'promo' => $promo,
            // The normal price while this round sells at the promotion price (null = the product's own).
            'regular_price' => $promo && isset($item['regular_price']) && (float) $item['regular_price'] > 0 ? round((float) $item['regular_price'], 2) : null,
        ];
    }

    /** Preview for the review form: which lines restock existing goods, and suggested per-piece prices. */
    public function preview(array $items): array
    {
        $out = [];
        foreach ($items as $item) {
            $l = $this->line((array) $item);
            $previous = $this->previousType($l['barcode'], $l['receipt_name'], $l['product_name']);
            // Goods are for sale unless the user marks the line; previous_type is only a hint.
            $type = $l['item_type'] ?? 'stock';
            $match = $type === 'stock' && !$l['new_product'] ? $this->matchProduct($l['product_id'], $l['barcode'], $l['product_name'], $l['receipt_name']) : null;
            $out[] = [
                'item_type' => $type,
                'previous_type' => $previous,
                'match' => $match ? [
                    'product_id' => (int) $match['id'], 'name' => $match['name'],
                    'sale_price' => (float) $match['sale_price'], 'qty_stock' => (int) $match['qty_stock'],
                    'cost_price' => (float) $match['cost_price'],
                    // Restocking it puts it back on sale (ProductRepo::addStock).
                    'discontinued' => !empty($match['discontinued_at']),
                ] + self::pricesOf($match) : null,
                'pack_size' => $l['pack_size'],
                'units' => $l['units'],
                'piece_cost' => $l['piece_cost'],
                'suggested_price' => $l['piece_cost'] > 0 ? $this->suggestedPrice($l['piece_cost']) : 0,
            ];
        }
        return $out;
    }

    /**
     * @param array $header supplier_name, supplier_tax_id, receipt_no, receipt_date, discount, vat, total, note
     * @param array<int,array{name:string,product_name?:string,qty:int,pack_size?:int,unit_cost?:float,line_total?:float,sale_price?:float,barcode?:string,product_id?:int}> $items
     *        sale_price is per piece; qty/unit_cost are per pack as printed on the receipt
     * @param array[] $attachments rows from AttachmentService::ownedBy()
     */
    public function create(array $header, array $items, array $attachments, string $source, int $userId, ?string $ip): array
    {
        [$h, $lines] = $this->validate($header, $items);

        $this->db->beginTransaction();
        try {
            $docNo = $this->docs->next('PO', 'purchase_documents', 'doc_no');
            $ins = $this->db->prepare(
                'INSERT INTO purchase_documents
                    (doc_no, supplier_name, supplier_tax_id, receipt_no, receipt_date, subtotal, discount, vat, total, total_qty, note, source, user_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())'
            );
            $ins->execute([
                $docNo, $h['supplier_name'], $h['supplier_tax_id'], $h['receipt_no'], $h['receipt_date'],
                $h['subtotal'], $h['discount'], $h['vat'], $h['total'], $h['total_qty'], $h['note'],
                $source === 'ai' ? 'ai' : 'manual',
                $userId,
            ]);
            $docId = (int) $this->db->lastInsertId();
            $this->saveFunding($docId, $h['funding']);
            $this->saveBuyer($docId, $h['buyer_id']);
            $result = $this->applyLines($docId, $lines, [], $userId, $ip);

            $this->attachments->linkToPurchase($attachments, $docId);
            $this->audit->log('purchase_documents', $docId, 'create', null, [
                'doc_no' => $docNo, 'supplier_name' => $h['supplier_name'], 'total' => $h['total'], 'items' => count($lines), 'source' => $source,
            ], $userId, $ip);

            $this->db->commit();
            return ['id' => $docId, 'doc_no' => $docNo, 'subtotal' => $h['subtotal'], 'supply_total' => $this->supplyTotal($lines), 'total' => $h['total'], 'items' => $result];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /**
     * Goods ordered from a supplier who delivers later: saved with its lines as entered
     * (order_items) and no stock or cost change until the delivery is confirmed.
     * $draft: not placed with the supplier yet (items may still be added; placeOrder() later).
     */
    public function createOrder(array $header, array $items, array $attachments, string $source, int $userId, ?string $ip, bool $draft = false): array
    {
        $status = $draft ? 'draft' : 'ordered';
        [$h, $lines] = $this->validate($header, $items);

        $this->db->beginTransaction();
        try {
            $docNo = $this->docs->next('PO', 'purchase_documents', 'doc_no');
            $this->db->prepare(
                "INSERT INTO purchase_documents
                    (doc_no, supplier_name, supplier_tax_id, receipt_no, receipt_date, subtotal, discount, vat, total, total_qty, note, source,
                     status, order_items, ordered_at, ordered_by, user_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())"
            )->execute([
                $docNo, $h['supplier_name'], $h['supplier_tax_id'], $h['receipt_no'], $h['receipt_date'],
                $h['subtotal'], $h['discount'], $h['vat'], $h['total'], $h['total_qty'], $h['note'],
                $source === 'ai' ? 'ai' : 'manual', $status, json_encode(array_values($items), JSON_UNESCAPED_UNICODE),
                $draft ? null : date('Y-m-d H:i:s'), $userId, $userId,
            ]);
            $docId = (int) $this->db->lastInsertId();
            $this->saveFunding($docId, $h['funding']);
            $this->saveBuyer($docId, $h['buyer_id']);
            $this->attachments->linkToPurchase($attachments, $docId);
            $this->audit->log('purchase_documents', $docId, 'create', null, [
                'doc_no' => $docNo, 'status' => $status, 'supplier_name' => $h['supplier_name'], 'total' => $h['total'], 'items' => count($lines),
            ], $userId, $ip);
            $this->db->commit();
            return ['id' => $docId, 'doc_no' => $docNo, 'ordered' => true, 'status' => $status, 'total' => $h['total'], 'items' => count($lines), 'total_qty' => $h['total_qty']];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /** Changes an order that has not been delivered yet (no stock is involved). */
    private function updateOrder(array $doc, array $h, array $items, array $keepTokens, array $newAttachments, int $userId, ?string $ip): array
    {
        $this->db->prepare(
            'UPDATE purchase_documents SET supplier_name = ?, supplier_tax_id = ?, receipt_no = ?, receipt_date = ?,
                subtotal = ?, discount = ?, vat = ?, total = ?, total_qty = ?, note = ?, order_items = ? WHERE id = ?'
        )->execute([
            $h['supplier_name'], $h['supplier_tax_id'], $h['receipt_no'], $h['receipt_date'], $h['subtotal'], $h['discount'],
            $h['vat'], $h['total'], $h['total_qty'], $h['note'], json_encode(array_values($items), JSON_UNESCAPED_UNICODE), $doc['id'],
        ]);
        $this->saveFunding((int) $doc['id'], $h['funding']);
        $this->saveBuyer((int) $doc['id'], $h['buyer_id']);
        $this->relinkAttachments((int) $doc['id'], $keepTokens, $newAttachments);
        $this->audit->log('purchase_documents', (int) $doc['id'], 'update',
            ['doc_no' => $doc['doc_no'], 'status' => $doc['status'], 'total' => (float) $doc['total'],
                'lines' => self::linesForLog(json_decode((string) ($doc['order_items'] ?? ''), true) ?: [])],
            ['doc_no' => $doc['doc_no'], 'status' => $doc['status'], 'total' => $h['total'], 'items' => count($items), 'lines' => self::linesForLog($items)], $userId, $ip);
        return ['id' => (int) $doc['id'], 'doc_no' => $doc['doc_no'], 'ordered' => true, 'status' => $doc['status'], 'total' => $h['total'], 'items' => count($items), 'total_qty' => $h['total_qty']];
    }

    /** The supplier's latest draft order, to add more items to instead of starting another. */
    public function draftFor(string $supplierName): ?int
    {
        // Any name the supplier goes by (its main name and aliases, migration 0074).
        $names = (new SupplierService($this->db))->namesOf($supplierName);
        $in = implode(',', array_fill(0, count($names), '?'));
        $stmt = $this->db->prepare("SELECT id FROM purchase_documents WHERE status = 'draft' AND supplier_name IN ($in) ORDER BY id DESC LIMIT 1");
        $stmt->execute($names);
        $id = $stmt->fetchColumn();
        return $id === false ? null : (int) $id;
    }

    /**
     * Adds lines to a draft order: a product already on it (same pack) gets the quantity
     * added and the new cost; anything else is appended. Totals are worked out again.
     */
    public function appendToDraft(int $id, array $items, int $userId, ?string $ip): array
    {
        $this->db->beginTransaction();
        try {
            [$doc] = $this->lockActive($id, 'เพิ่มรายการ');
            if ($doc['status'] !== 'draft') {
                throw new \RuntimeException("ใบสั่งซื้อ {$doc['doc_no']} ไม่ใช่ร่างแล้ว เพิ่มรายการไม่ได้");
            }
            $stmt = $this->db->prepare('SELECT order_items FROM purchase_documents WHERE id = ?');
            $stmt->execute([$id]);
            $lines = json_decode((string) $stmt->fetchColumn(), true) ?: [];
            foreach ($items as $it) {
                $at = null;
                foreach ($lines as $k => $l) {
                    if (!empty($it['product_id']) && (int) ($l['product_id'] ?? 0) === (int) $it['product_id']
                        && (int) ($l['pack_size'] ?? 1) === (int) ($it['pack_size'] ?? 1)) {
                        $at = $k;
                        break;
                    }
                }
                if ($at === null) {
                    $lines[] = $it;
                    continue;
                }
                $lines[$at]['qty'] = (int) $lines[$at]['qty'] + (int) $it['qty'];
                $lines[$at]['unit_cost'] = (float) $it['unit_cost'];
                $lines[$at]['line_total'] = round($lines[$at]['qty'] * (float) $it['unit_cost'], 2);
            }
            $header = array_intersect_key($doc, array_flip(['supplier_name', 'supplier_tax_id', 'receipt_no', 'receipt_date', 'discount', 'vat', 'note', 'funding', 'buyer_id']));
            [$h] = $this->validate(['total' => 0] + $header, $lines);
            $keep = array_column($this->attachments->forPurchase($id), 'token');
            $result = $this->updateOrder($doc, $h, $lines, $keep, [], $userId, $ip);
            $this->db->commit();
            return $result + ['merged' => true];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /** A draft order was sent to the supplier: it now waits for delivery. */
    public function placeOrder(int $id, int $userId, ?string $ip): array
    {
        $this->db->beginTransaction();
        try {
            [$doc] = $this->lockActive($id, 'ยืนยันสั่งซื้อ');
            if ($doc['status'] !== 'draft') {
                throw new \RuntimeException("ใบสั่งซื้อ {$doc['doc_no']} ไม่ใช่ร่าง");
            }
            $this->db->prepare("UPDATE purchase_documents SET status = 'ordered', ordered_at = NOW(), ordered_by = ? WHERE id = ?")->execute([$userId, $id]);
            $this->audit->log('purchase_documents', $id, 'update', ['doc_no' => $doc['doc_no'], 'status' => 'draft'],
                ['doc_no' => $doc['doc_no'], 'status' => 'ordered', 'note' => 'ยืนยันสั่งซื้อแล้ว รอรับของ'], $userId, $ip);
            $this->db->commit();
            return ['id' => $id, 'doc_no' => $doc['doc_no'], 'status' => 'ordered'];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /**
     * The ordered goods arrived: the lines (as checked against the delivery) go into stock
     * like a new purchase, and the document becomes an ordinary purchase recorded now.
     */
    private function receiveOrder(array $doc, array $h, array $lines, array $keepTokens, array $newAttachments, int $userId, ?string $ip): array
    {
        $id = (int) $doc['id'];
        $result = $this->applyLines($id, $lines, [], $userId, $ip);
        $this->db->prepare(
            "UPDATE purchase_documents SET supplier_name = ?, supplier_tax_id = ?, receipt_no = ?, receipt_date = ?,
                subtotal = ?, discount = ?, vat = ?, total = ?, total_qty = ?, note = ?, status = 'active', user_id = ?, created_at = NOW()
             WHERE id = ?"
        )->execute([
            $h['supplier_name'], $h['supplier_tax_id'], $h['receipt_no'], $h['receipt_date'], $h['subtotal'], $h['discount'],
            $h['vat'], $h['total'], $h['total_qty'], $h['note'], $userId, $id,
        ]);
        $this->saveFunding($id, $h['funding']);
        $this->saveBuyer($id, $h['buyer_id']);
        $this->relinkAttachments($id, $keepTokens, $newAttachments);
        $this->audit->log('purchase_documents', $id, 'update',
            ['doc_no' => $doc['doc_no'], 'status' => $doc['status'], 'total' => (float) $doc['total']],
            ['doc_no' => $doc['doc_no'], 'status' => 'active', 'note' => 'ยืนยันรับสินค้าตามใบสั่งซื้อเข้าสต๊อก', 'total' => $h['total'], 'items' => count($lines)],
            $userId, $ip);
        return ['id' => $id, 'doc_no' => $doc['doc_no'], 'received' => true, 'subtotal' => $h['subtotal'], 'supply_total' => $this->supplyTotal($lines), 'total' => $h['total'], 'items' => $result];
    }

    /**
     * Edits a saved purchase in place (same doc no.): the old lines are taken
     * back out of stock (and out of the moving-average cost), then the edited
     * lines are applied as on create. Stock may end up negative when the goods
     * were already sold; a product counted on or after the receipt date keeps
     * its counted stock (see keepCountedStock).
     * @param string[] $keepTokens photos already on this purchase to keep
     * @param array[] $newAttachments rows from AttachmentService::ownedBy() to add
     */
    public function update(int $id, array $header, array $items, array $keepTokens, array $newAttachments, int $userId, ?string $ip, bool $receive = false): array
    {
        [$h, $lines] = $this->validate($header, $items);

        $this->db->beginTransaction();
        try {
            [$doc, $old] = $this->lockActive($id, 'แก้ไข');
            if (in_array($doc['status'], ['draft', 'ordered'], true)) {
                // A draft may be received straight away: the goods were bought at the shop
                // (checked against the receipt) without a separate order step.
                $result = $receive
                    ? $this->receiveOrder($doc, $h, $lines, $keepTokens, $newAttachments, $userId, $ip)
                    : $this->updateOrder($doc, $h, $items, $keepTokens, $newAttachments, $userId, $ip);
                $this->db->commit();
                return $result;
            }

            // 1) Undo the old lines, 2) apply the edited ones.
            $stockBefore = $this->stockOf(array_column($old['items'], 'product_id'));
            $discontinued = $this->discontinuedOf(array_column($old['items'], 'product_id'));
            $createdHere = $this->reverseLines($old['items'], $userId, $ip);
            $this->db->prepare('DELETE FROM purchase_items WHERE purchase_document_id = ?')->execute([$id]);
            $result = $this->applyLines($id, $lines, $createdHere, $userId, $ip);
            // Applying the lines again is no new purchase: unless the edit brings in more of it,
            // a product discontinued since stays discontinued.
            $result = $this->keepDiscontinued($discontinued, $old['items'], $result, $userId, $ip);

            // 3) Stock may go below zero (the goods were already sold). A product counted on or
            //    after the receipt date keeps the counted stock.
            foreach ($result as $r) {
                // A product only the edited lines bring in: its stock before is now minus what they added.
                if ($r['type'] === 'stock' && $r['product_id'] && !isset($stockBefore[(int) $r['product_id']]) && !$r['new']) {
                    $added = array_sum(array_map(fn ($x) => $x['product_id'] === $r['product_id'] ? (int) $x['units'] : 0, $result));
                    $stockBefore[(int) $r['product_id']] = (int) $this->products->find((int) $r['product_id'])['qty_stock'] - $added;
                }
            }
            $docDate = min((string) ($doc['receipt_date'] ?: substr((string) $doc['created_at'], 0, 10)), (string) ($h['receipt_date'] ?: date('Y-m-d')));
            $this->keepCountedStock($stockBefore, $docDate, $userId, $ip);

            // 4) Products this purchase created that are no longer on it and never moved are removed.
            $this->removeUnusedCreated($createdHere, array_column($result, 'product_id'), $userId, $ip);

            // 5) Header, totals and photos.
            $this->db->prepare(
                'UPDATE purchase_documents SET supplier_name = ?, supplier_tax_id = ?, receipt_no = ?, receipt_date = ?,
                    subtotal = ?, discount = ?, vat = ?, total = ?, total_qty = ?, note = ? WHERE id = ?'
            )->execute([
                $h['supplier_name'], $h['supplier_tax_id'], $h['receipt_no'], $h['receipt_date'],
                $h['subtotal'], $h['discount'], $h['vat'], $h['total'], $h['total_qty'], $h['note'], $id,
            ]);
            $this->saveFunding($id, $h['funding']);
            $this->saveBuyer($id, $h['buyer_id']);
            $this->relinkAttachments($id, $keepTokens, $newAttachments);

            $summary = fn ($d, $n) => [
                'supplier_name' => $d['supplier_name'], 'receipt_no' => $d['receipt_no'], 'receipt_date' => $d['receipt_date'],
                'discount' => (float) $d['discount'], 'total' => (float) $d['total'], 'items' => $n,
            ];
            $this->audit->log('purchase_documents', $id, 'update',
                $summary($doc, count($old['items'])) + ['lines' => self::linesForLog($old['items'])],
                $summary($h, count($lines)) + ['lines' => self::linesForLog($lines)], $userId, $ip);

            $this->db->commit();
            return ['id' => $id, 'doc_no' => $doc['doc_no'], 'subtotal' => $h['subtotal'], 'supply_total' => $this->supplyTotal($lines), 'total' => $h['total'], 'items' => $result];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /**
     * Cancels a purchase: its goods go back out of stock (and out of the
     * moving-average cost) and its lines stop counting in reports and totals.
     * The document stays, marked cancelled, with a snapshot of its lines.
     * Stock may end up negative when some of the goods were already sold.
     */
    public function cancel(int $id, string $reason, int $userId, ?string $ip): array
    {
        $reason = trim($reason);
        if ($reason === '') {
            throw new \RuntimeException('กรุณาระบุเหตุผลที่ยกเลิก');
        }
        $this->db->beginTransaction();
        try {
            [$doc, $old] = $this->lockActive($id, 'ยกเลิก');
            // An order never delivered moved no stock: nothing to take back.
            $ordered = in_array($doc['status'], ['draft', 'ordered'], true);
            $stockBefore = $ordered ? [] : $this->stockOf(array_column($old['items'], 'product_id'));
            $createdHere = $ordered ? [] : $this->reverseLines($old['items'], $userId, $ip);
            // Stock may go below zero; a product counted on or after the receipt date keeps the counted stock.
            $this->keepCountedStock($stockBefore, (string) ($doc['receipt_date'] ?: substr((string) $doc['created_at'], 0, 10)), $userId, $ip);
            $snapshot = array_map(fn ($it) => array_intersect_key($it, array_flip([
                'product_id', 'product_name', 'item_type', 'receipt_name', 'barcode', 'qty', 'unit_cost', 'pack_size', 'units',
                'piece_cost', 'line_total', 'sale_price', 'is_new_product', 'is_promo', 'regular_price',
            ])), $old['items']); // an order not delivered: its ordered lines (find() shapes them the same way)
            $this->db->prepare('DELETE FROM purchase_items WHERE purchase_document_id = ?')->execute([$id]);
            $this->removeUnusedCreated($createdHere, [], $userId, $ip);
            $this->db->prepare(
                'UPDATE purchase_documents SET status = ?, cancelled_at = NOW(), cancelled_by = ?, cancel_reason = ?, cancelled_items = ? WHERE id = ?'
            )->execute(['cancelled', $userId, mb_substr($reason, 0, 255), json_encode($snapshot, JSON_UNESCAPED_UNICODE), $id]);
            $this->audit->log('purchase_documents', $id, 'cancel',
                ['doc_no' => $doc['doc_no'], 'total' => (float) $doc['total'], 'items' => count($old['items'])],
                ['status' => 'cancelled', 'reason' => $reason], $userId, $ip);
            $this->db->commit();
            return ['id' => $id, 'doc_no' => $doc['doc_no'], 'ordered' => $ordered, 'items' => count($old['items']), 'units' => $ordered ? 0 : array_sum(array_map(
                fn ($it) => $it['item_type'] === 'stock' ? (int) $it['units'] : 0, $old['items']
            ))];
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /** @return array{0:array,1:array} [locked document row, find() result]; only active purchases can change. */
    /**
     * Changes only the receipt evidence (photos / .md files) of a saved purchase.
     * @param string[] $keepTokens files already on this purchase to keep
     * @param array[] $newAttachments rows from AttachmentService::ownedBy() to add
     */
    public function setAttachments(int $id, array $keepTokens, array $newAttachments, int $userId, ?string $ip): void
    {
        $this->db->beginTransaction();
        try {
            [$doc] = $this->lockActive($id, 'แนบหลักฐาน');
            $before = array_column($this->attachments->forPurchase($id), 'token');
            $this->relinkAttachments($id, $keepTokens, $newAttachments);
            $after = array_column($this->attachments->forPurchase($id), 'token');
            if ($before !== $after) {
                $this->audit->log('purchase_documents', $id, 'update', ['doc_no' => $doc['doc_no'], 'attachments' => count($before)], ['doc_no' => $doc['doc_no'], 'attachments' => count($after)], $userId, $ip);
            }
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /** Unlinks this purchase's files not in $keepTokens, then links the new ones. */
    private function relinkAttachments(int $id, array $keepTokens, array $newAttachments): void
    {
        $keep = array_flip(array_map('strval', $keepTokens));
        $unlink = $this->db->prepare('UPDATE attachments SET purchase_document_id = NULL WHERE id = ?');
        foreach ($this->attachments->forPurchase($id) as $a) {
            if (!isset($keep[$a['token']])) {
                $unlink->execute([$a['id']]);
            }
        }
        $this->attachments->linkToPurchase($newAttachments, $id);
    }

    private function lockActive(int $id, string $action): array
    {
        $stmt = $this->db->prepare('SELECT * FROM purchase_documents WHERE id = ? FOR UPDATE');
        $stmt->execute([$id]);
        $doc = $stmt->fetch();
        if (!$doc) {
            throw new \RuntimeException('ไม่พบใบซื้อ');
        }
        if (($doc['status'] ?? 'active') === 'cancelled') {
            throw new \RuntimeException("ใบซื้อ {$doc['doc_no']} ถูกยกเลิกแล้ว {$action}ไม่ได้");
        }
        return [$doc, $this->find($id)];
    }

    /**
     * Takes a purchase's stock lines back out of stock and out of the
     * moving-average cost. Returns the products this purchase created.
     * @return array<int,true>
     */
    private function reverseLines(array $items, int $userId, ?string $ip): array
    {
        $createdHere = [];
        foreach ($items as $it) {
            if ($it['item_type'] !== 'stock' || !$it['product_id']) {
                continue;
            }
            $productId = (int) $it['product_id'];
            if ((int) $it['is_new_product']) {
                $createdHere[$productId] = true;
            }
            $p = $this->products->find($productId);
            $units = (int) $it['units'];
            $left = (int) $p['qty_stock'] - $units;
            $cost = $left > 0
                ? max(0, round(((int) $p['qty_stock'] * (float) $p['cost_price'] - $units * (float) $it['piece_cost']) / $left, 2))
                : (float) $p['cost_price'];
            $this->products->addStock($productId, -$units, $userId, $ip);
            $this->db->prepare('UPDATE products SET cost_price = ?, updated_at = NOW() WHERE id = ?')->execute([$cost, $productId]);
            // The promotion round taken back while its price still sells: the normal price returns.
            if (!empty($it['is_promo']) && !empty($p['on_promo']) && (float) ($p['regular_price'] ?? 0) > 0
                && abs((float) $p['sale_price'] - (float) $it['sale_price']) < 0.005) {
                $this->db->prepare('UPDATE products SET sale_price = regular_price, on_promo = 0, regular_price = NULL WHERE id = ?')->execute([$productId]);
            }
        }
        return $createdHere;
    }

    /** @return array<int,int> product id => qty_stock now */
    private function stockOf(array $productIds): array
    {
        $out = [];
        foreach (array_unique(array_map('intval', array_filter($productIds))) as $productId) {
            $p = $this->products->find($productId);
            if ($p) {
                $out[$productId] = (int) $p['qty_stock'];
            }
        }
        return $out;
    }

    /** @return array<int,array> product id => its discontinued columns, for the products discontinued now */
    private function discontinuedOf(array $productIds): array
    {
        $out = [];
        foreach (array_unique(array_map('intval', array_filter($productIds))) as $productId) {
            $p = $this->products->find($productId);
            if ($p && !empty($p['discontinued_at'])) {
                $out[$productId] = array_intersect_key($p, array_flip(['discontinued_at', 'discontinued_reason', 'discontinued_by']));
            }
        }
        return $out;
    }

    private function keepDiscontinued(array $discontinued, array $oldItems, array $result, int $userId, ?string $ip): array
    {
        $units = fn (array $lines, int $productId) => array_sum(array_map(
            fn ($l) => (int) ($l['product_id'] ?? 0) === $productId ? (int) $l['units'] : 0, $lines
        ));
        foreach ($discontinued as $productId => $columns) {
            if ($units($result, $productId) > $units(array_filter($oldItems, fn ($i) => $i['item_type'] === 'stock'), $productId)) {
                continue;
            }
            $set = implode(', ', array_map(fn ($c) => "$c = ?", array_keys($columns)));
            $this->db->prepare("UPDATE products SET $set WHERE id = ?")->execute([...array_values($columns), $productId]);
            $this->audit->log('products', $productId, 'update', ['discontinued' => false],
                ['discontinued' => true, 'note' => 'แก้ไขใบซื้อโดยไม่ได้ซื้อเพิ่ม: คงสถานะเลิกจำหน่าย'], $userId, $ip);
            foreach ($result as &$r) {
                if ((int) ($r['product_id'] ?? 0) === $productId) {
                    $r['reactivated'] = false;
                }
            }
            unset($r);
        }
        return $result;
    }

    /**
     * A product whose stock was counted (approved count dated on or after $docDate) already
     * had its stock fixed to what was on the shelf, which included this purchase as it really
     * was. Changing the purchase then must not move the stock: the change goes into that
     * count's line instead (the system quantity it was compared with, and so its difference).
     * @param array<int,int> $stockBefore product id => qty_stock before the purchase changed
     */
    private function keepCountedStock(array $stockBefore, string $docDate, int $userId, ?string $ip): void
    {
        $count = $this->db->prepare(
            "SELECT sci.id FROM stock_count_items sci JOIN stock_counts sc ON sc.id = sci.stock_count_id
             WHERE sci.product_id = ? AND sc.status = 'approved' AND sci.counted_qty IS NOT NULL AND sc.count_date >= ?
             ORDER BY sc.count_date DESC, sc.approved_at DESC, sci.id DESC LIMIT 1"
        );
        foreach ($stockBefore as $productId => $before) {
            $p = $this->products->find($productId);
            $delta = $p ? (int) $p['qty_stock'] - $before : 0;
            if ($delta === 0) {
                continue;
            }
            $count->execute([$productId, $docDate]);
            $itemId = $count->fetchColumn();
            if ($itemId === false) {
                continue;
            }
            $this->db->prepare('UPDATE products SET qty_stock = ?, updated_at = NOW() WHERE id = ?')->execute([$before, $productId]);
            $this->db->prepare('UPDATE stock_count_items SET system_qty = system_qty + ?, diff_qty = diff_qty - ? WHERE id = ?')
                ->execute([$delta, $delta, $itemId]);
            $this->audit->log('products', $productId, 'update', $p, $this->products->find($productId) + [
                'note' => 'แก้ไข/ยกเลิกใบซื้อที่ลงวันที่ก่อนการตรวจนับ: คงสต๊อกตามที่นับ ส่วนต่าง ' . $delta . ' ชิ้นไปอยู่ในผลต่างของรอบตรวจนับ',
            ], $userId, $ip);
        }
    }

    /** Deletes products this purchase created that it no longer uses, if nothing else ever touched them. */
    private function removeUnusedCreated(array $createdHere, array $stillUsedIds, int $userId, ?string $ip): void
    {
        $stillUsed = array_flip(array_map('intval', array_filter($stillUsedIds)));
        foreach (array_keys($createdHere) as $productId) {
            $p = isset($stillUsed[$productId]) ? null : $this->products->find($productId);
            if ($p && (int) $p['qty_stock'] === 0 && (int) $p['qty_received'] === 0 && (int) $p['qty_sold'] === 0) {
                try {
                    // Its pack barcodes go with it (ON DELETE CASCADE).
                    $this->db->prepare('DELETE FROM products WHERE id = ?')->execute([$productId]);
                    $this->audit->log('products', $productId, 'delete', $p, null, $userId, $ip);
                } catch (\PDOException $e) {
                    // Still referenced elsewhere (e.g. another purchase): keep it with zero stock.
                }
            }
        }
    }

    /** @return array{0:array,1:array} [clean header with totals, normalised lines] */
    private function validate(array $header, array $items): array
    {
        $supplier = trim((string) ($header['supplier_name'] ?? ''));
        if ($supplier === '') {
            throw new \RuntimeException('กรุณาระบุชื่อร้าน/ผู้ขาย');
        }
        $lines = [];
        foreach ($items as $i => $item) {
            $l = $this->line((array) $item);
            if ($l['product_name'] === '' || $l['qty'] <= 0 || $l['pack_cost'] <= 0) {
                throw new \RuntimeException('รายการที่ ' . ($i + 1) . ' ข้อมูลไม่ครบ (ต้องมีชื่อ จำนวน และราคาทุน)');
            }
            $l['item_type'] ??= 'stock';
            if (!empty($item['promo']) && $l['item_type'] === 'stock' && $l['sale_price'] === null) {
                throw new \RuntimeException('รายการที่ ' . ($i + 1) . ' เลือกราคาโปรโมชัน กรุณาระบุราคาโปรโมชัน/ชิ้น');
            }
            $lines[] = $l;
        }
        if (!$lines) {
            throw new \RuntimeException('ไม่มีรายการสินค้าในใบซื้อ');
        }

        $receiptDate = trim((string) ($header['receipt_date'] ?? ''));
        if ($receiptDate !== '' && !preg_match('/^\d{4}-\d{2}-\d{2}$/', $receiptDate)) {
            throw new \RuntimeException('วันที่ในใบเสร็จต้องอยู่ในรูปแบบ ปปปป-ดด-วว');
        }
        $subtotal = round(array_sum(array_column($lines, 'line_total')), 2);
        $discount = round(abs((float) ($header['discount'] ?? 0)), 2);
        return [[
            'supplier_name' => mb_substr($supplier, 0, 191),
            'supplier_tax_id' => trim((string) ($header['supplier_tax_id'] ?? '')) ?: null,
            'receipt_no' => trim((string) ($header['receipt_no'] ?? '')) ?: null,
            'receipt_date' => $receiptDate ?: null,
            'subtotal' => $subtotal,
            'discount' => $discount,
            'vat' => round((float) ($header['vat'] ?? 0), 2),
            'total' => isset($header['total']) && (float) $header['total'] > 0 ? round((float) $header['total'], 2) : round($subtotal - $discount, 2),
            'total_qty' => array_sum(array_map(fn ($l) => $l['item_type'] === 'stock' ? $l['units'] : 0, $lines)),
            'note' => trim((string) ($header['note'] ?? '')) ?: null,
            'funding' => in_array($header['funding'] ?? '', self::FUNDING, true) ? $header['funding'] : 'capital',
            'buyer_id' => $this->buyerId($header['buyer_id'] ?? null),
        ], $lines];
    }

    /** Bought with invested money (counts toward งบลงทุน) or with the business's profit. */
    /** Staff who may be named as the buyer: cashiers, managers and admins still active. */
    public function buyers(): array
    {
        return $this->db->query(
            "SELECT id, full_name, role FROM users WHERE active = 1 AND role IN ('cashier', 'manager', 'admin') ORDER BY full_name"
        )->fetchAll();
    }

    /** The buyer chosen on the form, checked against buyers(); null when none was chosen. */
    private function buyerId(mixed $value): ?int
    {
        $id = (int) $value;
        if ($id <= 0) {
            return null;
        }
        $stmt = $this->db->prepare("SELECT 1 FROM users WHERE id = ? AND active = 1 AND role IN ('cashier', 'manager', 'admin')");
        $stmt->execute([$id]);
        if (!$stmt->fetchColumn()) {
            throw new \RuntimeException('ผู้ซื้อต้องเป็นผู้ใช้ในระบบที่เป็นพนักงาน ผู้จัดการ หรือผู้ดูแลระบบ');
        }
        return $id;
    }

    private function saveBuyer(int $id, ?int $buyerId): void
    {
        try {
            $this->db->prepare('UPDATE purchase_documents SET buyer_id = ? WHERE id = ?')->execute([$buyerId, $id]);
        } catch (\PDOException $e) {
            if ($buyerId !== null) {
                throw new \RuntimeException('ยังบันทึกผู้ซื้อไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0045) ก่อน');
            }
        }
    }

    /** Adds buyer_name to purchase rows (a lookup, so lists still load before migration 0045). */
    private function withBuyerNames(array $rows): array
    {
        $ids = array_values(array_unique(array_filter(array_map(fn ($d) => (int) ($d['buyer_id'] ?? 0), $rows))));
        $names = [];
        if ($ids) {
            $stmt = $this->db->prepare('SELECT id, full_name FROM users WHERE id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')');
            $stmt->execute($ids);
            $names = array_column($stmt->fetchAll(), 'full_name', 'id');
        }
        return array_map(fn ($d) => $d + ['buyer_name' => $names[(int) ($d['buyer_id'] ?? 0)] ?? null], $rows);
    }

    /** Whether the purchase counts as paid from its day's drawer in the daily closing (yes unless flagged otherwise). */
    private function paidFromDrawer(int $id): bool
    {
        try {
            $stmt = $this->db->prepare('SELECT from_drawer FROM closing_purchase_flags WHERE purchase_id = ?');
            $stmt->execute([$id]);
            $flag = $stmt->fetchColumn();
        } catch (\PDOException $e) {
            return true; // migration 0053 not run yet
        }
        return $flag === false || (bool) $flag;
    }

    /**
     * Admin marks whether the purchase was paid from the drawer of the receipt's day
     * (same flag the daily closing sets). Only a change is written, so an untouched
     * purchase keeps whoever flagged it before.
     */
    public function setFromDrawer(int $id, bool $fromDrawer, int $userId, ?string $ip): void
    {
        if ($this->paidFromDrawer($id) === $fromDrawer) {
            return;
        }
        try {
            $this->db->prepare(
                'INSERT INTO closing_purchase_flags (purchase_id, from_drawer, user_id, updated_at) VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE from_drawer = VALUES(from_drawer), user_id = VALUES(user_id), updated_at = NOW()'
            )->execute([$id, $fromDrawer ? 1 : 0, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('บันทึกใบซื้อแล้ว แต่ยังระบุการใช้เงินในลิ้นชักไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0053) ก่อน');
        }
        $this->audit->log('purchase_documents', $id, 'update', ['from_drawer' => !$fromDrawer], ['from_drawer' => $fromDrawer], $userId, $ip);
    }

    /** capital = invested money, profit = the business's profit, stock = leftover goods brought in (admin only, no money spent). */
    public const FUNDING = ['capital', 'profit', 'stock'];

    private function saveFunding(int $id, string $funding): void
    {
        try {
            $this->db->prepare('UPDATE purchase_documents SET funding = ? WHERE id = ?')->execute([$funding, $id]);
        } catch (\PDOException $e) {
            if ($funding === 'stock') {
                throw new \RuntimeException('ยังบันทึกสินค้าคงค้างไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0048) ก่อน');
            }
            // migration 0036 not run yet: every purchase counts as invested money
        }
    }

    private function supplyTotal(array $lines): float
    {
        return round(array_sum(array_map(fn ($l) => $l['item_type'] === 'supply' ? $l['line_total'] : 0, $lines)), 2);
    }

    /**
     * Writes a purchase's lines: restocks matched products (moving-average cost)
     * or creates new ones. $createdHere = products this purchase created before
     * an edit; they stay marked as new.
     */
    private function applyLines(int $docId, array $lines, array $createdHere, int $userId, ?string $ip): array
    {
        $promoReady = $this->promoReady();
        // The price history names the purchase that set a product's price.
        $docNo = $this->db->prepare('SELECT doc_no FROM purchase_documents WHERE id = ?');
        $docNo->execute([$docId]);
        $source = 'ใบซื้อ ' . (string) $docNo->fetchColumn();
        $insItem = $this->db->prepare(
            'INSERT INTO purchase_items
                (purchase_document_id, product_id, item_type, receipt_name, barcode, qty, unit_cost, pack_size, units, piece_cost, line_total, sale_price, is_new_product'
                . ($promoReady ? ', is_promo, regular_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' : ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        );
        $promoArgs = fn (bool $promo, ?float $regular) => $promoReady ? [$promo ? 1 : 0, $promo ? $regular : null] : [];
        $result = [];
        foreach ($lines as $l) {
            if ($l['item_type'] === 'supply') {
                $insItem->execute([
                    $docId, null, 'supply', mb_substr($l['receipt_name'], 0, 191), $l['barcode'], $l['qty'], $l['pack_cost'],
                    $l['pack_size'], $l['units'], $l['piece_cost'], $l['line_total'], 0, 0, ...$promoArgs(false, null),
                ]);
                $result[] = [
                    'product_id' => null, 'type' => 'supply', 'name' => $l['product_name'], 'qty' => $l['qty'], 'pack_size' => $l['pack_size'],
                    'units' => $l['units'], 'piece_cost' => $l['piece_cost'], 'line_total' => $l['line_total'], 'sale_price' => null, 'new' => false,
                ];
                continue;
            }
            // A pack's barcode is not the barcode of the single piece sold at the POS;
            // each pack size has its own, kept in product_pack_barcodes.
            $pieceBarcode = $l['pack_size'] === 1 ? $l['barcode'] : null;
            $packBarcode = $l['pack_size'] > 1 ? $l['barcode'] : null;
            $match = $l['new_product'] ? null : $this->matchProduct($l['product_id'], $l['barcode'], $l['product_name'], $l['receipt_name']);
            if ($match === null && $pieceBarcode !== null && $this->pieceBarcodeTaken($pieceBarcode)) {
                // A barcode another product already sells under stays with it; set the new one's later.
                $pieceBarcode = null;
            }
            if ($match) {
                $productId = (int) $match['id'];
                // A round at the normal price ends a promotion: no price given = back to the normal one.
                $regular = self::regularOf($match);
                $promo = $promoReady && $l['promo'];
                if ($promo) {
                    $regular = $l['regular_price'] ?? $regular;
                }
                $salePrice = $l['sale_price'] ?? $regular;
                // Moving weighted-average cost: blend what is on the shelf with this lot.
                $before = $this->products->find($productId);
                $onHand = max((int) $before['qty_stock'], 0);
                $avgCost = $onHand + $l['units'] > 0
                    ? round(($onHand * (float) $before['cost_price'] + $l['units'] * $l['piece_cost']) / ($onHand + $l['units']), 2)
                    : $l['piece_cost'];
                $this->products->addStock($productId, $l['units'], $userId, $ip);
                $old = $this->products->find($productId);
                $upd = $this->db->prepare(
                    'UPDATE products SET cost_price = ?, sale_price = ?, barcode = COALESCE(barcode, ?), updated_at = NOW()
                     WHERE id = ?'
                );
                $upd->execute([$avgCost, $l['keep_price'] ? (float) $match['sale_price'] : $salePrice, $pieceBarcode, $productId]);
                if ($promoReady && !$l['keep_price']) {
                    $this->savePromo($productId, $promo, $salePrice, $regular);
                }
                $this->audit->log('products', $productId, 'update', $old, $this->products->find($productId) + ['source' => $source], $userId, $ip);
                $isNew = isset($createdHere[$productId]);
            } else {
                $salePrice = $l['sale_price'] ?? $this->suggestedPrice($l['piece_cost']);
                $promo = $promoReady && $l['promo'];
                $regular = $promo ? ($l['regular_price'] ?? $this->suggestedPrice($l['piece_cost'])) : $salePrice;
                $productId = $this->products->create([
                    'consignor_id' => null,
                    'name' => mb_substr($l['product_name'], 0, 191),
                    'barcode' => $pieceBarcode,
                    'cost_price' => $l['piece_cost'],
                    'sale_price' => $salePrice,
                    'fee_per_unit' => 0,
                    'round_per_unit' => 0,
                    'rounding_beneficiary' => 'store',
                    'qty' => $l['units'],
                    'listing_fee_status' => 'waived',
                    'listing_fee_amount' => 0,
                ], $userId, $ip);
                if ($promo) {
                    $this->savePromo($productId, true, $salePrice, $regular);
                }
                $isNew = true;
            }
            if ($packBarcode !== null) {
                $this->products->savePackBarcode($productId, $packBarcode, $l['pack_size']);
            } elseif ($l['pack_fixed'] && $l['barcode'] !== null) {
                $this->dropWrongPackBarcode($productId, $l['barcode'], $userId, $ip);
            }
            $insItem->execute([
                $docId, $productId, 'stock', mb_substr($l['receipt_name'], 0, 191), $l['barcode'], $l['qty'], $l['pack_cost'],
                $l['pack_size'], $l['units'], $l['piece_cost'], $l['line_total'], $salePrice, $isNew ? 1 : 0, ...$promoArgs($promo, $regular),
            ]);
            $result[] = [
                'product_id' => $productId, 'type' => 'stock', 'name' => $l['product_name'], 'qty' => $l['qty'], 'pack_size' => $l['pack_size'],
                'units' => $l['units'], 'piece_cost' => $l['piece_cost'], 'sale_price' => $salePrice, 'new' => $isNew,
                'promo' => $promo, 'regular_price' => $promo ? $regular : null,
                // A discontinued product bought again: back on sale.
                'reactivated' => $match !== null && !empty($match['discontinued_at']) && $l['units'] > 0,
            ];
        }
        return $result;
    }

    /**
     * A line set by hand to single pieces whose barcode was saved as a pack of the same product
     * (e.g. "60" read as 60 pieces when it is 60 grams): the barcode is the piece's, not a pack's.
     */
    private function dropWrongPackBarcode(int $productId, string $barcode, int $userId, ?string $ip): void
    {
        $stmt = $this->db->prepare('SELECT * FROM product_pack_barcodes WHERE product_id = ? AND barcode = ?');
        $stmt->execute([$productId, $barcode]);
        $row = $stmt->fetch();
        if (!$row) {
            return;
        }
        $this->db->prepare('DELETE FROM product_pack_barcodes WHERE id = ?')->execute([$row['id']]);
        $this->db->prepare('UPDATE products SET barcode = ?, updated_at = NOW() WHERE id = ? AND barcode IS NULL')->execute([$barcode, $productId]);
        $this->audit->log('products', $productId, 'update', ['pack_barcode' => $barcode, 'pack_size' => (int) $row['pack_size']],
            ['pack_barcode' => null, 'note' => "แก้ใบซื้อเป็นขายแยกชิ้น: บาร์โค้ด {$barcode} ไม่ใช่บาร์โค้ดแพ็ค×{$row['pack_size']}"], $userId, $ip);
    }

    /**
     * Promotion state of a product after a purchase line set its price: on promotion, the normal
     * price is kept aside and the promotion price remembered for the next round; at the normal
     * price, the promotion ends (its price stays remembered).
     */
    private function savePromo(int $productId, bool $promo, float $salePrice, float $regular): void
    {
        $this->db->prepare(
            'UPDATE products SET on_promo = ?, regular_price = ?, promo_price = IF(?, ?, promo_price) WHERE id = ?'
        )->execute([$promo ? 1 : 0, $promo ? $regular : null, $promo ? 1 : 0, $salePrice, $productId]);
    }

    private function pieceBarcodeTaken(string $barcode): bool
    {
        $stmt = $this->db->prepare('SELECT 1 FROM products WHERE barcode = ? LIMIT 1');
        $stmt->execute([$barcode]);
        if ($stmt->fetchColumn()) {
            return true;
        }
        try { // held for checking after a merge (migration 0055)
            $stmt = $this->db->prepare('SELECT 1 FROM held_barcodes WHERE barcode = ?');
            $stmt->execute([$barcode]);
            return (bool) $stmt->fetchColumn();
        } catch (\PDOException $e) {
            return false;
        }
    }

    /**
     * The purchase list, newest first, a page at a time.
     * @param array{q?:string, status?:string, from?:?string, to?:?string, page?:int, per?:int} $f
     *        status: '' = everything except cancelled, or one status; from/to: date on the receipt
     * @return array{data:array, total:int, counts:array<string,int>}
     */
    public function search(array $f): array
    {
        $where = [];
        $params = [];
        $date = 'COALESCE(pd.receipt_date, DATE(pd.created_at))';
        if (!empty($f['from']) && !empty($f['to'])) {
            $where[] = "$date BETWEEN ? AND ?";
            array_push($params, $f['from'], $f['to']);
        }
        $q = trim((string) ($f['q'] ?? ''));
        if ($q !== '') {
            // Doc no., supplier, receipt no. or a product on it.
            $where[] = "(pd.doc_no LIKE ? OR pd.supplier_name LIKE ? OR pd.receipt_no LIKE ? OR pd.note LIKE ?
                OR EXISTS (SELECT 1 FROM purchase_items pi LEFT JOIN products p ON p.id = pi.product_id
                           WHERE pi.purchase_document_id = pd.id AND (pi.receipt_name LIKE ? OR p.name LIKE ? OR pi.barcode = ?)))";
            $like = '%' . $q . '%';
            array_push($params, $like, $like, $like, $like, $like, $like, $q);
            // A supplier found by any of its names finds purchases typed with its other names too.
            if ((new SupplierService($this->db))->ready()) {
                $where[count($where) - 1] = substr($where[count($where) - 1], 0, -1)
                    . " OR pd.supplier_name IN (SELECT a.alias FROM supplier_aliases a JOIN suppliers s ON s.id = a.supplier_id
                                                 WHERE s.name LIKE ? OR EXISTS (SELECT 1 FROM supplier_aliases a2 WHERE a2.supplier_id = s.id AND a2.alias LIKE ?)
                                                 UNION SELECT s.name FROM suppliers s JOIN supplier_aliases a ON a.supplier_id = s.id WHERE a.alias LIKE ?))";
                array_push($params, $like, $like, $like);
            }
        }
        $base = $where ? 'WHERE ' . implode(' AND ', $where) : '';
        // Counts per status for the filter chips (same search and dates).
        $stmt = $this->db->prepare("SELECT pd.status, COUNT(*) AS n FROM purchase_documents pd $base GROUP BY pd.status");
        $stmt->execute($params);
        $counts = array_map('intval', array_column($stmt->fetchAll(), 'n', 'status'));

        $status = (string) ($f['status'] ?? '');
        if (in_array($status, ['draft', 'ordered', 'active', 'cancelled'], true)) {
            $where[] = 'pd.status = ?';
            $params[] = $status;
        } else {
            $where[] = "pd.status <> 'cancelled'";
        }
        $cond = 'WHERE ' . implode(' AND ', $where);
        $stmt = $this->db->prepare("SELECT COUNT(*) FROM purchase_documents pd $cond");
        $stmt->execute($params);
        $total = (int) $stmt->fetchColumn();
        $per = max(1, min(100, (int) ($f['per'] ?? 10)));
        $page = max(1, (int) ($f['page'] ?? 1));
        return ['data' => $this->recent($per, ($page - 1) * $per, $cond, $params), 'total' => $total, 'counts' => $counts];
    }

    public function recent(int $limit = 30, int $offset = 0, string $cond = '', array $params = []): array
    {
        $stmt = $this->db->prepare(
            "SELECT pd.*, u.full_name AS user_name,
                    (SELECT COUNT(*) FROM purchase_items pi WHERE pi.purchase_document_id = pd.id) AS item_count,
                    (SELECT COALESCE(SUM(pi.line_total), 0) FROM purchase_items pi WHERE pi.purchase_document_id = pd.id AND pi.item_type = 'supply') AS supply_total,
                    (SELECT COUNT(*) FROM attachments a WHERE a.purchase_document_id = pd.id AND a.mime LIKE 'image/%') AS image_count,
                    (SELECT COUNT(*) FROM attachments a WHERE a.purchase_document_id = pd.id AND a.mime NOT LIKE 'image/%') AS file_count
             FROM purchase_documents pd LEFT JOIN users u ON u.id = pd.user_id
             {$cond}
             ORDER BY pd.id DESC LIMIT " . (int) $limit . ' OFFSET ' . (int) $offset
        );
        $stmt->execute($params);
        return array_map(function ($d) {
            // A cancelled purchase has no lines left; show the counts from its snapshot.
            // An order not delivered yet has no lines either: count from what was ordered.
            $snapshot = match ($d['status'] ?? 'active') {
                'cancelled' => (string) $d['cancelled_items'],
                'draft', 'ordered' => (string) ($d['order_items'] ?? ''),
                default => null,
            };
            if ($snapshot !== null) {
                $items = json_decode($snapshot, true) ?: [];
                $d['item_count'] = count($items);
                $d['supply_total'] = round(array_sum(array_map(fn ($i) => ($i['item_type'] ?? 'stock') === 'supply' ? (float) $i['line_total'] : 0, $items)), 2);
            }
            unset($d['cancelled_items'], $d['order_items']);
            return $d;
        }, $this->withBuyerNames($stmt->fetchAll()));
    }

    /** Ordered lines (as the form sent them) in the shape of purchase_items rows, for showing. */
    private function orderLinesForView(array $lines): array
    {
        return array_map(function ($l) {
            $qty = (int) ($l['qty'] ?? 0);
            $size = max(1, (int) ($l['pack_size'] ?? 1));
            $total = (float) ($l['line_total'] ?? 0);
            $units = $qty * $size;
            return [
                'product_id' => $l['product_id'] ?? null, 'product_name' => $l['product_name'] ?? null,
                'item_type' => ($l['item_type'] ?? 'stock') === 'supply' ? 'supply' : 'stock',
                'receipt_name' => (string) ($l['name'] ?? ''), 'barcode' => $l['barcode'] ?? '', 'qty' => $qty,
                'unit_cost' => (float) ($l['unit_cost'] ?? 0), 'pack_size' => $size, 'units' => $units,
                'piece_cost' => $units > 0 ? round($total / $units, 2) : 0, 'line_total' => $total,
                'sale_price' => $l['sale_price'] ?? null, 'is_new_product' => empty($l['product_id']) ? 1 : 0,
                'is_promo' => !empty($l['promo']) ? 1 : 0, 'regular_price' => !empty($l['promo']) ? ($l['regular_price'] ?? null) : null,
            ];
        }, $lines);
    }

    /**
     * Purchase lines in a short form for the edit history: saved rows (purchase_items / find()),
     * normalised lines (line()) or lines as the form sent them all come out the same.
     */
    private static function linesForLog(array $items): array
    {
        return array_values(array_map(function ($l) {
            $name = (string) (($l['product_name'] ?? '') ?: ($l['receipt_name'] ?? '') ?: ($l['name'] ?? ''));
            $supply = ($l['item_type'] ?? 'stock') === 'supply';
            return [
                'name' => $name, 'type' => $supply ? 'supply' : 'stock',
                'qty' => (int) ($l['qty'] ?? 0), 'pack' => max(1, (int) ($l['pack_size'] ?? 1)),
                'total' => round((float) ($l['line_total'] ?? 0), 2),
                'sale' => $supply || !isset($l['sale_price']) || $l['sale_price'] === null ? null : round((float) $l['sale_price'], 2),
            ];
        }, $items));
    }

    /**
     * Who did what to a purchase and when, oldest first: created, edited (with the fields and
     * lines that changed, when the edit kept them), order placed / received, drawer, evidence, cancelled.
     */
    public function history(int $id): array
    {
        $stmt = $this->db->prepare(
            "SELECT a.action, a.old_data, a.new_data, a.created_at, u.full_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
             WHERE a.table_name = 'purchase_documents' AND a.record_id = ? ORDER BY a.id ASC"
        );
        $stmt->execute([$id]);
        $money = fn ($v) => number_format((float) $v, 2);
        $out = [];
        foreach ($stmt->fetchAll() as $r) {
            $old = (array) json_decode((string) $r['old_data'], true);
            $new = (array) json_decode((string) $r['new_data'], true);
            $details = [];
            if ($r['action'] === 'create') {
                $label = match ($new['status'] ?? 'active') { 'draft' => 'สร้างร่างใบสั่งซื้อ', 'ordered' => 'สร้างใบสั่งซื้อ', default => 'บันทึกใบซื้อ' };
                $details[] = ($new['items'] ?? 0) . ' รายการ · ยอด ฿' . $money($new['total'] ?? 0) . (($new['source'] ?? '') === 'ai' ? ' · อ่านจากใบเสร็จด้วย AI' : '');
            } elseif ($r['action'] === 'cancel') {
                $label = 'ยกเลิกใบซื้อ';
                $details[] = 'เหตุผล: ' . ($new['reason'] ?? '-');
            } elseif (array_key_exists('from_drawer', $new)) {
                $label = 'จ่ายจากเงินในลิ้นชัก';
                $details[] = ($new['from_drawer'] ? 'ใช้เงินในลิ้นชัก' : 'ไม่ได้ใช้เงินในลิ้นชัก') . (isset($new['closing_date']) ? ' (สรุปบัญชีวันที่ ' . $new['closing_date'] . ')' : '');
            } elseif (array_key_exists('attachments', $new)) {
                $label = 'เปลี่ยนหลักฐานใบเสร็จ';
                $details[] = ($old['attachments'] ?? 0) . ' → ' . $new['attachments'] . ' ไฟล์';
            } else {
                $label = (string) ($new['note'] ?? '') ?: 'แก้ไขใบซื้อ';
                $fields = ['supplier_name' => 'ร้าน/ผู้ขาย', 'receipt_no' => 'เลขที่ใบเสร็จ', 'receipt_date' => 'วันที่ในใบเสร็จ', 'discount' => 'ส่วนลด', 'total' => 'ยอดสุทธิ', 'items' => 'จำนวนรายการ'];
                foreach ($fields as $k => $name) {
                    if (!array_key_exists($k, $old) || !array_key_exists($k, $new)) {
                        continue;
                    }
                    $a = $old[$k];
                    $b = $new[$k];
                    $num = in_array($k, ['discount', 'total'], true);
                    if ($num ? abs((float) $a - (float) $b) >= 0.005 : (string) $a !== (string) $b) {
                        $details[] = "{$name}: " . ($num ? $money($a) : ($a ?: '-')) . ' → ' . ($num ? $money($b) : ($b ?: '-'));
                    }
                }
                if (isset($old['lines'], $new['lines'])) {
                    array_push($details, ...$this->lineChanges((array) $old['lines'], (array) $new['lines']));
                } elseif (!isset($new['note'])) {
                    $details[] = 'ไม่มีรายละเอียดรายการสินค้า (แก้ไขก่อนระบบเก็บรายละเอียด)';
                }
                if (!$details && !isset($new['note'])) {
                    $details[] = 'บันทึกโดยไม่มีการเปลี่ยนแปลง';
                }
            }
            $out[] = ['at' => $r['created_at'], 'user_name' => $r['full_name'], 'action' => $r['action'], 'label' => $label, 'details' => $details];
        }
        return $out;
    }

    /** What changed between two linesForLog() lists, matched by name (then by order among same names). */
    private function lineChanges(array $before, array $after): array
    {
        $money = fn ($v) => number_format((float) $v, 2);
        $key = function (array $lines): array {
            $seen = [];
            $out = [];
            foreach ($lines as $l) {
                $n = (string) ($l['name'] ?? '');
                $seen[$n] = ($seen[$n] ?? 0) + 1;
                $out[$n . '#' . $seen[$n]] = $l;
            }
            return $out;
        };
        $b = $key($before);
        $a = $key($after);
        $qty = fn ($l) => $l['qty'] . ((int) $l['pack'] > 1 ? ' × ' . $l['pack'] : '');
        $out = [];
        foreach ($a as $k => $l) {
            if (!isset($b[$k])) {
                $out[] = "เพิ่ม {$l['name']} · {$qty($l)} · ฿" . $money($l['total']);
                continue;
            }
            $o = $b[$k];
            $ch = [];
            if ((int) $o['qty'] !== (int) $l['qty']) {
                $ch[] = "จำนวน {$o['qty']} → {$l['qty']}";
            }
            if ((int) $o['pack'] !== (int) $l['pack']) {
                $ch[] = "ชิ้น/แพ็ค {$o['pack']} → {$l['pack']}";
            }
            if (abs((float) $o['total'] - (float) $l['total']) >= 0.005) {
                $ch[] = 'รวม ฿' . $money($o['total']) . ' → ฿' . $money($l['total']);
            }
            if ($o['sale'] !== null && $l['sale'] !== null && abs((float) $o['sale'] - (float) $l['sale']) >= 0.005) {
                $ch[] = 'ราคาขาย ฿' . $money($o['sale']) . ' → ฿' . $money($l['sale']);
            }
            if (($o['type'] ?? 'stock') !== ($l['type'] ?? 'stock')) {
                $ch[] = $l['type'] === 'supply' ? 'เปลี่ยนเป็นใช้ในกิจการ' : 'เปลี่ยนเป็นเพื่อขาย';
            }
            if ($ch) {
                $out[] = "{$l['name']}: " . implode(' · ', $ch);
            }
        }
        foreach ($b as $k => $o) {
            if (!isset($a[$k])) {
                $out[] = "ลบ {$o['name']} · {$qty($o)} · ฿" . $money($o['total']);
            }
        }
        return $out;
    }

    public function find(int $id): ?array
    {
        $stmt = $this->db->prepare('SELECT pd.*, u.full_name AS user_name FROM purchase_documents pd LEFT JOIN users u ON u.id = pd.user_id WHERE pd.id = ?');
        $stmt->execute([$id]);
        $doc = $stmt->fetch();
        if (!$doc) {
            return null;
        }
        $items = $this->db->prepare(
            'SELECT pi.*, p.name AS product_name, p.qty_stock FROM purchase_items pi LEFT JOIN products p ON p.id = pi.product_id
             WHERE pi.purchase_document_id = ? ORDER BY pi.id ASC'
        );
        $items->execute([$id]);
        $doc['items'] = $items->fetchAll();
        $doc['from_drawer'] = $this->paidFromDrawer($id);
        if (($doc['status'] ?? 'active') === 'cancelled') {
            $doc['items'] = json_decode((string) $doc['cancelled_items'], true) ?: [];
            $by = $this->db->prepare('SELECT full_name FROM users WHERE id = ?');
            $by->execute([(int) $doc['cancelled_by']]);
            $doc['cancelled_by_name'] = $by->fetchColumn() ?: null;
        }
        if (in_array($doc['status'] ?? 'active', ['draft', 'ordered'], true)) {
            // The lines as entered (the form reloads them) and as they will go into stock.
            $doc['order_lines'] = json_decode((string) $doc['order_items'], true) ?: [];
            $doc['items'] = $this->orderLinesForView($doc['order_lines']);
            $by = $this->db->prepare('SELECT full_name FROM users WHERE id = ?');
            $by->execute([(int) $doc['ordered_by']]);
            $doc['ordered_by_name'] = $by->fetchColumn() ?: null;
        }
        unset($doc['cancelled_items'], $doc['order_items']);
        if (($doc['status'] ?? 'active') === 'active' && $doc['items']) {
            // A product counted on or after the receipt date keeps its counted stock when the purchase is edited.
            $since = (string) ($doc['receipt_date'] ?: substr((string) $doc['created_at'], 0, 10));
            $counted = $this->db->prepare(
                "SELECT MAX(sc.count_date) FROM stock_count_items sci JOIN stock_counts sc ON sc.id = sci.stock_count_id
                 WHERE sci.product_id = ? AND sc.status = 'approved' AND sci.counted_qty IS NOT NULL AND sc.count_date >= ?"
            );
            foreach ($doc['items'] as &$it) {
                $it['counted_on'] = null;
                if (($it['item_type'] ?? '') === 'stock' && !empty($it['product_id'])) {
                    $counted->execute([(int) $it['product_id'], $since]);
                    $it['counted_on'] = $counted->fetchColumn() ?: null;
                }
            }
            unset($it);
        }
        $doc = $this->withBuyerNames([$doc])[0];
        $doc['images'] = array_map([$this->attachments, 'publicInfo'], $this->attachments->forPurchase($id));
        return $doc;
    }
}
