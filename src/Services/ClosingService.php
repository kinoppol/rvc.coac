<?php

declare(strict_types=1);

namespace App\Services;

use PDO;

/**
 * สรุปบัญชีรายวัน: each accounting day is checked by whoever is on duty for its weekday
 * (the roster), who records the cash handed over to the college and its receipt.
 * Admin / manager see every day, set the roster and confirm a summary.
 */
class ClosingService
{
    public const WEEKDAYS = [1 => 'จันทร์', 2 => 'อังคาร', 3 => 'พุธ', 4 => 'พฤหัสบดี', 5 => 'ศุกร์', 6 => 'เสาร์', 7 => 'อาทิตย์'];
    /** Roles that can be put on the roster. */
    public const DUTY_ROLES = ['closer', 'manager', 'admin'];

    public function __construct(private PDO $db, private AuditLogger $audit)
    {
    }

    /** @return array<int, array<int, array{id:int, full_name:string}>> weekday => people on duty */
    public function roster(): array
    {
        $out = array_fill_keys(array_keys(self::WEEKDAYS), []);
        $rows = $this->db->query(
            'SELECT d.weekday, u.id, u.full_name FROM closing_duties d JOIN users u ON u.id = d.user_id
             WHERE u.active = 1 ORDER BY d.weekday, u.full_name'
        )->fetchAll();
        foreach ($rows as $r) {
            $out[(int) $r['weekday']][] = ['id' => (int) $r['id'], 'full_name' => $r['full_name']];
        }
        return $out;
    }

    /** People who may be put on the roster. */
    public function candidates(): array
    {
        $in = implode(',', array_fill(0, count(self::DUTY_ROLES), '?'));
        $stmt = $this->db->prepare("SELECT id, full_name, role FROM users WHERE active = 1 AND role IN ($in) ORDER BY role = 'closer' DESC, full_name");
        $stmt->execute(self::DUTY_ROLES);
        return $stmt->fetchAll();
    }

    /** @param array<int|string, array<int>> $roster weekday => user ids */
    public function setRoster(array $roster, int $userId, ?string $ip): array
    {
        $allowed = array_map(fn ($c) => (int) $c['id'], $this->candidates());
        $old = $this->roster();
        $this->db->beginTransaction();
        try {
            $this->db->exec('DELETE FROM closing_duties');
            $ins = $this->db->prepare('INSERT IGNORE INTO closing_duties (weekday, user_id) VALUES (?, ?)');
            foreach ($roster as $weekday => $ids) {
                $weekday = (int) $weekday;
                if (!isset(self::WEEKDAYS[$weekday]) || !is_array($ids)) {
                    continue;
                }
                foreach ($ids as $id) {
                    if (in_array((int) $id, $allowed, true)) {
                        $ins->execute([$weekday, (int) $id]);
                    }
                }
            }
            $new = $this->roster();
            $this->audit->log('closing_duties', 0, 'update', $old, $new, $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
        return $new;
    }

    public function weekdayOf(string $date): int
    {
        return (int) (new \DateTimeImmutable($date))->format('N');
    }

    public function isOnDuty(int $userId, string $date): bool
    {
        $stmt = $this->db->prepare('SELECT 1 FROM closing_duties WHERE weekday = ? AND user_id = ?');
        $stmt->execute([$this->weekdayOf($date), $userId]);
        return $stmt->fetchColumn() !== false;
    }

    /** The user's own duty weekdays. */
    public function dutiesOf(int $userId): array
    {
        $stmt = $this->db->prepare('SELECT weekday FROM closing_duties WHERE user_id = ? ORDER BY weekday');
        $stmt->execute([$userId]);
        return array_map('intval', $stmt->fetchAll(PDO::FETCH_COLUMN));
    }

    /**
     * Goods bought for the store dated that day. Each is paid from the day's drawer unless
     * marked as paid with other money (from_drawer = 0, e.g. profit taken out earlier).
     */
    public function purchasesOf(string $date): array
    {
        $sql = "SELECT pd.id, pd.doc_no, pd.supplier_name, pd.receipt_no, pd.total, pd.funding, %s AS from_drawer, %s AS flagged_by
                FROM purchase_documents pd %s
                WHERE pd.status = 'active' AND pd.funding <> 'stock' AND COALESCE(pd.receipt_date, DATE(pd.created_at)) = ? ORDER BY pd.id";
        try {
            $stmt = $this->db->prepare(sprintf($sql, 'COALESCE(f.from_drawer, 1)', 'u.full_name',
                'LEFT JOIN closing_purchase_flags f ON f.purchase_id = pd.id LEFT JOIN users u ON u.id = f.user_id'));
            $stmt->execute([$date]);
        } catch (\PDOException $e) {
            try {
                $stmt = $this->db->prepare(sprintf($sql, '1', 'NULL', '')); // migration 0053 not run yet
                $stmt->execute([$date]);
            } catch (\PDOException $e) {
                return []; // purchases not set up
            }
        }
        return array_map(fn ($r) => ['from_drawer' => (bool) $r['from_drawer']] + $r, $stmt->fetchAll());
    }

    /** Marks whether a purchase was paid from its day's drawer. */
    public function setPurchaseDrawer(string $date, int $purchaseId, bool $fromDrawer, int $userId, ?string $ip): void
    {
        if (!in_array($purchaseId, array_map(fn ($p) => (int) $p['id'], $this->purchasesOf($date)), true)) {
            throw new \RuntimeException('ไม่พบรายการซื้อสินค้าของวันนี้');
        }
        if ($fromDrawer) {
            (new PurchaseVoucherService($this->db, $this->audit))->guard($purchaseId, 'เปลี่ยนเป็นใช้เงินในลิ้นชัก');
        }
        try {
            $this->db->prepare(
                'INSERT INTO closing_purchase_flags (purchase_id, from_drawer, user_id, updated_at) VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE from_drawer = VALUES(from_drawer), user_id = VALUES(user_id), updated_at = NOW()'
            )->execute([$purchaseId, $fromDrawer ? 1 : 0, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังระบุไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0053) ก่อน');
        }
        $this->audit->log('purchase_documents', $purchaseId, 'update', null, ['closing_date' => $date, 'from_drawer' => $fromDrawer], $userId, $ip);
    }

    /**
     * Consignors paid that day. One paid in cash is paid from the day's drawer unless
     * marked as paid with other money; transfers never touch the drawer. Money held in the
     * account for consignors always leaves the drawer.
     */
    public function payoutsOf(string $date): array
    {
        // A payout for sales belongs to the drawer of the day those goods were sold (a payout for
        // several days is split by the sales of each day; paying more or less than the sales counts
        // on the last day sold). One not tied to sales belongs to the day it was paid.
        $sql = "SELECT w.id, w.doc_no, w.amount, w.method, w.paid_at, c.code AS consignor_code, c.name AS consignor_name,
                       IF(w.method = 'hold', 1, IF(w.method = 'cash', %s, 0)) AS from_drawer, %s AS flagged_by, %s
                FROM withdrawals w JOIN consignors c ON c.id = w.consignor_id %s
                WHERE w.status = 'paid' AND %s ORDER BY w.id";
        $flags = ['COALESCE(f.from_drawer, 1)', 'u.full_name', 'LEFT JOIN closing_payout_flags f ON f.withdrawal_id = w.id LEFT JOIN users u ON u.id = f.user_id'];
        $noFlags = ['1', 'NULL', '']; // migration 0054 not run yet
        $bySales = ['w.sales_from, w.sales_to, w.sales_amount', '(DATE(w.paid_at) = ? OR ? BETWEEN w.sales_from AND w.sales_to)', [$date, $date]];
        $byPaid = ['NULL AS sales_from, NULL AS sales_to, NULL AS sales_amount', 'DATE(w.paid_at) = ?', [$date]]; // migration 0057 not run yet
        $rows = null;
        foreach ([[$flags, $bySales], [$noFlags, $bySales], [$flags, $byPaid], [$noFlags, $byPaid]] as [$f, $s]) {
            try {
                $stmt = $this->db->prepare(sprintf($sql, $f[0], $f[1], $s[0], $f[2], $s[1]));
                $stmt->execute($s[2]);
                $rows = $stmt->fetchAll();
                break;
            } catch (\PDOException $e) {
                continue;
            }
        }
        if ($rows === null) {
            return [];
        }
        $perDay = $this->db->prepare(
            'SELECT COALESCE(s.business_date, DATE(s.sale_datetime)) AS day, SUM(si.cost_amount) AS share
             FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE si.withdrawal_id = ? GROUP BY day'
        );
        $out = [];
        foreach ($rows as $r) {
            if ($r['sales_from'] === null) {
                $alloc = [substr((string) $r['paid_at'], 0, 10) => (float) $r['amount']];
            } else {
                $alloc = [];
                try {
                    $perDay->execute([$r['id']]);
                    foreach ($perDay->fetchAll() as $d) {
                        $alloc[$d['day']] = (float) $d['share'];
                    }
                } catch (\PDOException $e) {
                    // no link to sale lines: the whole payout on its last sales day
                }
                $last = $alloc ? max(array_keys($alloc)) : (string) $r['sales_to'];
                $alloc[$last] = ($alloc[$last] ?? 0) + (float) $r['amount'] - array_sum($alloc);
            }
            if (!isset($alloc[$date])) {
                continue;
            }
            $r['total_amount'] = $r['amount'];
            $r['amount'] = round($alloc[$date], 2);
            $r['paid_day'] = substr((string) $r['paid_at'], 0, 10);
            $out[] = ['from_drawer' => (bool) $r['from_drawer']] + $r;
        }
        return $out;
    }

    /**
     * Switches a consignor payout of the day between cash and money held for consignors.
     * Back to cash only while what is held for that consignor still covers it.
     */
    public function setPayoutMethod(string $date, int $withdrawalId, string $method, int $userId, ?string $ip): void
    {
        if (!in_array($method, ['cash', 'hold'], true)) {
            throw new \RuntimeException('เปลี่ยนได้เฉพาะเงินสด / พักเงินในบัญชี');
        }
        $row = null;
        foreach ($this->payoutsOf($date) as $p) {
            if ((int) $p['id'] === $withdrawalId) {
                $row = $p;
            }
        }
        if (!$row || !in_array($row['method'], ['cash', 'hold'], true)) {
            throw new \RuntimeException('ไม่พบรายการจ่ายเงินสด / พักเงินให้ผู้ฝากขายของวันนี้');
        }
        if ($row['method'] === $method) {
            return;
        }
        $amount = (float) ($row['total_amount'] ?? $row['amount']);
        $stmt = $this->db->prepare('SELECT consignor_id FROM withdrawals WHERE id = ?');
        $stmt->execute([$withdrawalId]);
        $consignorId = (int) $stmt->fetchColumn();
        $holds = new ConsignorHoldService($this->db, $this->audit, new DocumentNumberService($this->db));
        if ($method === 'hold' && !$holds->ready()) {
            throw new \RuntimeException('ยังพักเงินไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0069) ก่อน');
        }
        if ($method === 'cash' && $holds->heldOf($consignorId) + 0.005 < $amount) {
            throw new \RuntimeException('เงินพักของผู้ฝากรายนี้ถูกจ่ายออกไปแล้ว จึงเปลี่ยนเป็นเงินสดไม่ได้');
        }
        $this->db->prepare('UPDATE withdrawals SET method = ? WHERE id = ?')->execute([$method, $withdrawalId]);
        $this->audit->log('withdrawals', $withdrawalId, 'update', ['method' => $row['method']], ['method' => $method, 'closing_date' => $date], $userId, $ip);
    }

    /** Marks whether a consignor paid in cash was paid from its day's drawer. */
    public function setPayoutDrawer(string $date, int $withdrawalId, bool $fromDrawer, int $userId, ?string $ip): void
    {
        $cash = array_filter($this->payoutsOf($date), fn ($p) => $p['method'] === 'cash');
        if (!in_array($withdrawalId, array_map(fn ($p) => (int) $p['id'], $cash), true)) {
            throw new \RuntimeException('ไม่พบรายการจ่ายเงินสดให้ผู้ฝากขายของวันนี้');
        }
        try {
            $this->db->prepare(
                'INSERT INTO closing_payout_flags (withdrawal_id, from_drawer, user_id, updated_at) VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE from_drawer = VALUES(from_drawer), user_id = VALUES(user_id), updated_at = NOW()'
            )->execute([$withdrawalId, $fromDrawer ? 1 : 0, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังระบุไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0054) ก่อน');
        }
        $this->audit->log('withdrawals', $withdrawalId, 'update', null, ['closing_date' => $date, 'from_drawer' => $fromDrawer], $userId, $ip);
    }

    /**
     * Marks whether a wage paid in cash that day came out of that day's drawer (sets or clears
     * its drawer_date; the drawer log records the change).
     */
    public function setWageDrawer(string $date, int $wageId, bool $fromDrawer, int $userId, ?string $ip): void
    {
        $stmt = $this->db->prepare(
            "SELECT w.*, u.full_name AS employee_name FROM wage_payments w LEFT JOIN users u ON u.id = w.user_id
             WHERE w.id = ? AND w.cancelled_at IS NULL AND w.method = 'cash' AND (w.pay_date = ? OR w.drawer_date = ?)"
        );
        $stmt->execute([$wageId, $date, $date]);
        $w = $stmt->fetch();
        if (!$w) {
            throw new \RuntimeException('ไม่พบรายการจ่ายค่าแรงเป็นเงินสดของวันนี้');
        }
        if ($w['drawer_date'] !== null && $w['drawer_date'] !== $date) {
            throw new \RuntimeException("{$w['doc_no']} จ่ายจากลิ้นชักของวันอื่นแล้ว");
        }
        if ($fromDrawer === ($w['drawer_date'] === $date)) {
            return;
        }
        if ($fromDrawer) {
            $drawer = $this->db->prepare('SELECT 1 FROM cash_drawers WHERE business_date = ?');
            $drawer->execute([$date]);
            if (!$drawer->fetchColumn()) {
                throw new \RuntimeException('วันนี้ไม่ได้ระบุเงินในลิ้นชัก จึงจ่ายจากลิ้นชักไม่ได้');
            }
        }
        $this->db->beginTransaction();
        try {
            $this->db->prepare('UPDATE wage_payments SET drawer_date = ? WHERE id = ?')->execute([$fromDrawer ? $date : null, $wageId]);
            $this->db->prepare(
                'INSERT INTO cash_drawer_events (business_date, user_id, subject_user_id, event, amount, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
            )->execute([
                $date, $userId, $w['user_id'], $fromDrawer ? 'wage_out' : 'wage_cancel', $w['amount'],
                mb_substr($fromDrawer ? "{$w['doc_no']} จ่ายค่าแรง {$w['employee_name']} (ระบุในสรุปบัญชี)" : "{$w['doc_no']} ไม่ได้จ่ายจากลิ้นชัก (ระบุในสรุปบัญชี)", 0, 500),
                date('Y-m-d H:i:s'),
            ]);
            $this->audit->log('wage_payments', $wageId, 'update', ['drawer_date' => $w['drawer_date']], ['closing_date' => $date, 'drawer_date' => $fromDrawer ? $date : null], $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
    }

    /**
     * Corrections of the day's opening cash by whoever sums up the day, newest first
     * (amount null = the correction was taken back). Empty before migration 0056.
     */
    public function openingAdjusts(string $date): array
    {
        try {
            $stmt = $this->db->prepare(
                'SELECT a.id, a.amount, a.reason, a.created_at, u.full_name AS user_name FROM closing_opening_adjusts a
                 LEFT JOIN users u ON u.id = a.user_id WHERE a.business_date = ? ORDER BY a.id DESC'
            );
            $stmt->execute([$date]);
        } catch (\PDOException $e) {
            return [];
        }
        return array_map(fn ($r) => ['amount' => $r['amount'] === null ? null : (float) $r['amount']] + $r, $stmt->fetchAll());
    }

    /** Sets ($amount) or takes back (null) the correction of the opening cash; the staff's count is kept. */
    public function adjustOpening(string $date, ?float $amount, string $reason, int $userId, ?string $ip): void
    {
        $drawer = $this->db->prepare('SELECT id, opening_cash FROM cash_drawers WHERE business_date = ?');
        $drawer->execute([$date]);
        $d = $drawer->fetch();
        if (!$d) {
            throw new \RuntimeException('วันนี้ไม่ได้ระบุเงินในลิ้นชัก จึงแก้เงินตอนเปิดร้านไม่ได้');
        }
        $reason = mb_substr(trim($reason), 0, 255);
        $current = $this->openingAdjusts($date)[0] ?? null;
        if ($amount !== null) {
            $amount = round($amount, 2);
            if ($amount < 0 || $amount > 10000000) {
                throw new \RuntimeException('จำนวนเงินไม่ถูกต้อง');
            }
            if ($reason === '') {
                throw new \RuntimeException('กรุณาระบุเหตุผลที่แก้เงินในลิ้นชักตอนเปิดร้าน');
            }
        } elseif ($current === null || $current['amount'] === null) {
            throw new \RuntimeException('ยังไม่มีการแก้เงินตอนเปิดร้านที่จะยกเลิก');
        }
        try {
            $this->db->prepare('INSERT INTO closing_opening_adjusts (business_date, amount, reason, user_id, created_at) VALUES (?, ?, ?, ?, NOW())')
                ->execute([$date, $amount, $reason !== '' ? $reason : null, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังแก้ไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0056) ก่อน');
        }
        $this->audit->log('cash_drawers', (int) $d['id'], 'update',
            ['closing_opening_cash' => $current['amount'] ?? null],
            ['closing_date' => $date, 'closing_opening_cash' => $amount, 'counted_opening_cash' => (float) $d['opening_cash'], 'reason' => $reason],
            $userId, $ip);
    }

    /**
     * Corrections of the cash counted in the drawer at closing by whoever sums up the day, newest
     * first (amount null = the correction was taken back). Empty before migration 0064.
     */
    public function countedAdjusts(string $date): array
    {
        try {
            $stmt = $this->db->prepare(
                'SELECT a.id, a.amount, a.reason, a.created_at, u.full_name AS user_name FROM closing_counted_adjusts a
                 LEFT JOIN users u ON u.id = a.user_id WHERE a.business_date = ? ORDER BY a.id DESC'
            );
            $stmt->execute([$date]);
        } catch (\PDOException $e) {
            return [];
        }
        return array_map(fn ($r) => ['amount' => $r['amount'] === null ? null : (float) $r['amount']] + $r, $stmt->fetchAll());
    }

    /**
     * Sets ($amount) or takes back (null) the correction of the cash counted at closing; the staff's
     * count is kept. On a day the staff did not count, this is the only closing figure there is.
     */
    public function adjustCounted(string $date, ?float $amount, string $reason, int $userId, ?string $ip): void
    {
        $drawer = $this->db->prepare('SELECT id, counted_cash FROM cash_drawers WHERE business_date = ?');
        $drawer->execute([$date]);
        $d = $drawer->fetch();
        if (!$d) {
            throw new \RuntimeException('วันนี้ไม่ได้ระบุเงินในลิ้นชัก จึงแก้เงินที่นับตอนปิดยอดไม่ได้');
        }
        $reason = mb_substr(trim($reason), 0, 255);
        $current = $this->countedAdjusts($date)[0] ?? null;
        if ($amount !== null) {
            $amount = round($amount, 2);
            if ($amount < 0 || $amount > 10000000) {
                throw new \RuntimeException('จำนวนเงินไม่ถูกต้อง');
            }
            if ($reason === '') {
                throw new \RuntimeException('กรุณาระบุเหตุผลที่แก้เงินในลิ้นชักตอนปิดร้าน');
            }
        } elseif ($current === null || $current['amount'] === null) {
            throw new \RuntimeException('ยังไม่มีการแก้เงินที่นับตอนปิดยอดที่จะยกเลิก');
        }
        try {
            $this->db->prepare('INSERT INTO closing_counted_adjusts (business_date, amount, reason, user_id, created_at) VALUES (?, ?, ?, ?, NOW())')
                ->execute([$date, $amount, $reason !== '' ? $reason : null, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังแก้ไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0064) ก่อน');
        }
        $this->audit->log('cash_drawers', (int) $d['id'], 'update',
            ['closing_counted_cash' => $current['amount'] ?? null],
            ['closing_date' => $date, 'closing_counted_cash' => $amount, 'staff_counted_cash' => $d['counted_cash'] !== null ? (float) $d['counted_cash'] : null, 'reason' => $reason],
            $userId, $ip);
    }

    /** The change left in the drawer for the next day, as saved with the day's summary (null = not set). */
    /** The change kept in the drawer for the next day unless said otherwise (admin setting). */
    public function defaultFloat(): float
    {
        $v = (new SettingsService($this->db))->get('closing_float_default');
        return is_numeric($v) && (float) $v >= 0 ? round((float) $v, 2) : 1500.0;
    }

    /**
     * What the bank said reached each receiving account that day, recorded before the summary:
     * method => [amount, user_name, created_at] (the latest record; amount null = taken back).
     * Empty before migration 0072.
     */
    public function accountReports(string $date): array
    {
        try {
            $stmt = $this->db->prepare(
                'SELECT r.id, r.method, r.amount, r.created_at, u.full_name AS user_name FROM closing_account_reports r
                 LEFT JOIN users u ON u.id = r.user_id WHERE r.business_date = ? ORDER BY r.id'
            );
            $stmt->execute([$date]);
        } catch (\PDOException $e) {
            return [];
        }
        $out = [];
        foreach ($stmt->fetchAll() as $r) {
            $out[$r['method']] = ['amount' => $r['amount'] === null ? null : (float) $r['amount']] + $r;
        }
        return array_filter($out, fn ($r) => $r['amount'] !== null);
    }

    /** Records ($amount) or takes back (null) what the bank said reached one receiving account that day. */
    public function setAccountReport(string $date, string $method, ?float $amount, int $userId, ?string $ip): void
    {
        if (!in_array($method, array_column($this->accounts($this->figures($date)), 'method'), true)) {
            throw new \RuntimeException('ไม่พบช่องทางรับเงินนี้ของวันนี้');
        }
        if ($amount !== null) {
            $amount = round($amount, 2);
            if ($amount < 0 || $amount > 100000000) {
                throw new \RuntimeException('จำนวนเงินไม่ถูกต้อง');
            }
        }
        $old = $this->accountReports($date)[$method]['amount'] ?? null;
        try {
            $this->db->prepare('INSERT INTO closing_account_reports (business_date, method, amount, user_id, created_at) VALUES (?, ?, ?, ?, NOW())')
                ->execute([$date, $method, $amount, $userId]);
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังบันทึกไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0072) ก่อน');
        }
        $this->audit->log('daily_closings', 0, 'update', ['account' => $method, 'amount' => $old],
            ['closing_date' => $date, 'account' => $method, 'amount' => $amount], $userId, $ip);
    }

    /** The change kept at the last summed-up day before $date: {date, amount}, or null. */
    private function previousFloat(string $date): ?array
    {
        if (!\App\Support\Db::hasColumn($this->db, 'daily_closings', 'float_kept')) {
            return null;
        }
        $stmt = $this->db->prepare('SELECT business_date, float_kept FROM daily_closings WHERE business_date < ? AND float_kept IS NOT NULL ORDER BY business_date DESC LIMIT 1');
        $stmt->execute([$date]);
        $r = $stmt->fetch();
        return $r ? ['date' => (string) $r['business_date'], 'amount' => (float) $r['float_kept']] : null;
    }

    private function savedFloat(string $date): ?float
    {
        if (!\App\Support\Db::hasColumn($this->db, 'daily_closings', 'float_kept')) {
            return null;
        }
        $stmt = $this->db->prepare('SELECT float_kept FROM daily_closings WHERE business_date = ?');
        $stmt->execute([$date]);
        $v = $stmt->fetchColumn();
        return $v === false || $v === null ? null : (float) $v;
    }

    /**
     * The day's figures as the system has them now: sales per payment method, the drawer at
     * closing (float + cash sales, against the count), cash paid out of it afterwards (wages,
     * consignors, goods bought), the change kept for the next day ($floatKept; by default as
     * saved, else the day's opening float) and the cash to hand over (the rest).
     */
    public function figures(string $date, ?float $floatKept = null): array
    {
        $s = (new CashDrawerService($this->db, $this->audit))->summary($date, false);
        $by = fn (array $methods) => round(array_sum(array_column($methods, 'amount')), 2);
        $cash = round((float) $s['cash_sales'], 2);
        $transfer = $by(array_filter($s['methods'], fn ($m) => in_array($m['method'], ['transfer', 'qr'], true)));
        $card = $by(array_filter($s['methods'], fn ($m) => $m['method'] === 'card'));
        $cashOut = round((float) $s['cash_out'], 2);
        $purchaseOut = round(array_sum(array_map(fn ($p) => $p['from_drawer'] ? (float) $p['total'] : 0, $this->purchasesOf($date))), 2);
        $payoutOut = round(array_sum(array_map(fn ($p) => $p['from_drawer'] ? (float) $p['amount'] : 0, $this->payoutsOf($date))), 2);
        $drawer = $s['drawer'];
        $counted = $drawer && $drawer['counted_cash'] !== null ? (float) $drawer['counted_cash'] : null;
        // The opening cash as the staff counted it, unless whoever sums up the day corrected it.
        $adjusts = $drawer ? $this->openingAdjusts($date) : [];
        $adjust = isset($adjusts[0]) && $adjusts[0]['amount'] !== null ? $adjusts[0] : null;
        if ($drawer) {
            $drawer['opening_counted'] = (float) $drawer['opening_cash'];
            if ($adjust) {
                $drawer['opening_cash'] = $adjust['amount'];
            }
        }
        // Likewise the cash counted at closing: as the staff counted it (if they did), unless corrected.
        $countedHistory = $drawer ? $this->countedAdjusts($date) : [];
        $countedAdjust = isset($countedHistory[0]) && $countedHistory[0]['amount'] !== null ? $countedHistory[0] : null;
        $countedStaff = $counted;
        if ($countedAdjust) {
            $counted = $countedAdjust['amount'];
        }
        // Goods bought with drawer money left it during the day, so the count at closing is already short of them;
        // wages and consignors paid from the drawer come out of that count afterwards.
        $atClose = $drawer ? round((float) $drawer['opening_cash'] + $cash - $purchaseOut, 2) : null;
        $afterPay = $drawer ? round(($counted ?? $atClose) - $cashOut - $payoutOut, 2) : null;
        $out = round($cashOut + $payoutOut + $purchaseOut, 2);
        // Change kept for the next day: as saved, else the default set by the admin, or all the cash left when less.
        $float = $drawer ? round($floatKept ?? $this->savedFloat($date) ?? min($this->defaultFloat(), max(0.0, $afterPay)), 2) : 0.0;
        $expected = $drawer
            ? round($afterPay - $float, 2) // what is left in the drawer, less the change kept for the next day
            : round($cash - $out, 2);
        return [
            'date' => $date,
            'total_sales' => round((float) $s['total']['amount'], 2),
            'sales_count' => (int) $s['total']['sales'],
            'cash_sales' => $cash,
            'transfer_sales' => $transfer,
            'card_sales' => $card,
            'unknown_sales' => round((float) $s['unknown']['amount'], 2),
            'cash_out' => $cashOut,
            'payout_out' => $payoutOut,
            'purchase_out' => $purchaseOut,
            'float_kept' => $float,
            'methods' => $s['methods'],
            'drawer' => $drawer ? [
                'opening_cash' => (float) $drawer['opening_cash'], // the one used: corrected, else as counted
                'opening_counted' => $drawer['opening_counted'],
                'opening_adjust' => $adjust,
                'opening_history' => $adjusts,
                // The opening as it happened, for the summary to show plainly (no taking back):
                // what the staff counted in the drawer, the cash sales of this day already in it then
                // (sold after hours / before the count; opening_cash above is the count less these),
                // and the change kept for this day at the last summed-up day before it.
                'counted_at_open' => isset($drawer['counted_at_open']) && $drawer['counted_at_open'] !== null ? (float) $drawer['counted_at_open'] : (float) $drawer['opening_counted'],
                'cash_before_open' => round((float) ($drawer['cash_sales_before_open'] ?? 0), 2),
                'prev_float' => $this->previousFloat($date),
                // Cash that should be in the drawer at closing: the float plus cash sales, less goods bought with it.
                'should_have' => $atClose,
                // Left in the drawer after wages and consignors were paid from it (from the count once closed).
                'after_pay' => $afterPay,
                'counted_cash' => $counted, // the one used: corrected, else as counted
                // Over (+) or short (−) of what should be in the drawer at closing.
                'over_short' => $counted !== null ? round($counted - $atClose, 2) : null,
                'counted_staff' => $countedStaff,
                'counted_adjust' => $countedAdjust,
                'counted_history' => $countedHistory,
                'expected_cash' => $drawer['expected_cash'] !== null ? (float) $drawer['expected_cash'] : null,
                'cash_diff' => $drawer['cash_diff'] !== null ? (float) $drawer['cash_diff'] : null,
                'closed_at' => $drawer['closed_at'],
                'closed_by_name' => $drawer['closed_by_name'] ?? null,
            ] : null,
            'expected_send' => max(0.0, $expected),
        ];
    }

    public function find(string $date): ?array
    {
        $stmt = $this->db->prepare(
            'SELECT dc.*, u.full_name AS closer_name, v.full_name AS verified_by_name FROM daily_closings dc
             LEFT JOIN users u ON u.id = dc.closer_id LEFT JOIN users v ON v.id = dc.verified_by
             WHERE dc.business_date = ?'
        );
        $stmt->execute([$date]);
        $row = $stmt->fetch();
        if (!$row) {
            return null;
        }
        $row['snapshot'] = $row['snapshot'] ? json_decode($row['snapshot'], true) : null;
        $row['actual_accounts'] = !empty($row['actual_accounts']) ? json_decode($row['actual_accounts'], true) : null;
        return $row;
    }

    /** One line per day from $from to $to (newest first): figures, who is on duty and the summary if made. */
    public function days(string $from, string $to): array
    {
        $roster = $this->roster();
        $stmt = $this->db->prepare(
            'SELECT dc.*, u.full_name AS closer_name, v.full_name AS verified_by_name FROM daily_closings dc
             LEFT JOIN users u ON u.id = dc.closer_id LEFT JOIN users v ON v.id = dc.verified_by
             WHERE dc.business_date BETWEEN ? AND ?'
        );
        $stmt->execute([$from, $to]);
        $closings = [];
        foreach ($stmt->fetchAll() as $r) {
            unset($r['snapshot']);
            $closings[$r['business_date']] = $r;
        }
        $out = [];
        for ($d = new \DateTimeImmutable($to); $d->format('Y-m-d') >= $from; $d = $d->modify('-1 day')) {
            $date = $d->format('Y-m-d');
            $f = $this->figures($date);
            unset($f['methods']);
            $weekday = (int) $d->format('N');
            $out[] = $f + [
                'weekday' => $weekday,
                'on_duty' => $roster[$weekday],
                'closing' => $closings[$date] ?? null,
            ];
        }
        return $out;
    }

    /**
     * Records (or corrects) the day's summary. The person on duty for that weekday may do it,
     * as may an admin / manager ($manage); once confirmed only they can change it.
     */
    public function submit(string $date, array $data, int $userId, bool $manage, string $today, ?string $ip): array
    {
        if ($date > $today) {
            throw new \RuntimeException('สรุปบัญชีล่วงหน้าไม่ได้');
        }
        if (!$manage && !$this->isOnDuty($userId, $date)) {
            throw new \RuntimeException('วัน' . self::WEEKDAYS[$this->weekdayOf($date)] . 'ไม่ใช่เวรสรุปบัญชีของคุณ');
        }
        $old = $this->find($date);
        if ($old && $old['verified_at'] !== null && !$manage) {
            throw new \RuntimeException('สรุปบัญชีวันนี้ได้รับการยืนยันแล้ว แก้ไขได้เฉพาะผู้ดูแลระบบหรือผู้จัดการร้าน');
        }
        $sent = round((float) ($data['cash_sent'] ?? -1), 2);
        if ($sent < 0) {
            throw new \RuntimeException('กรุณากรอกจำนวนเงินสดที่ส่งวิทยาลัย');
        }
        $text = fn (string $k, int $max) => ($v = mb_substr(trim((string) ($data[$k] ?? '')), 0, $max)) === '' ? null : $v;
        $sentTo = $text('sent_to', 150);
        $receipt = $text('receipt_no', 60);
        $note = $text('note', 500);
        $float = null;
        if (isset($data['float_kept']) && $data['float_kept'] !== '') {
            $float = round((float) $data['float_kept'], 2);
            if (!is_numeric($data['float_kept']) || $float < 0) {
                throw new \RuntimeException('เงินที่คงไว้เป็นเงินทอนวันถัดไปต้องไม่ติดลบ');
            }
        }
        $f = $this->figures($date, $float);
        if ($f['drawer'] && $f['float_kept'] > max(0.0, $f['drawer']['after_pay']) + 0.005) {
            throw new \RuntimeException('เงินที่คงไว้เป็นเงินทอนมากกว่าเงินสดที่เหลือในลิ้นชัก (฿' . number_format($f['drawer']['after_pay'], 2) . ')');
        }
        if (abs($sent - $f['expected_send']) >= 0.005 && $note === null) {
            throw new \RuntimeException('เงินที่ส่งไม่ตรงกับยอดที่ควรส่ง (฿' . number_format($f['expected_send'], 2) . ') กรุณาระบุหมายเหตุ');
        }
        // What actually reached each receiving account, for every non-cash method in use
        // (as typed, else as recorded from the bank before the summary).
        $actual = null;
        $transferDiff = null;
        $reports = $this->accountReports($date);
        if (\App\Support\Db::hasColumn($this->db, 'daily_closings', 'actual_accounts')) {
            $given = is_array($data['actual_accounts'] ?? null) ? $data['actual_accounts'] : [];
            $actual = [];
            foreach ($this->accounts($f) as $a) {
                $v = $given[$a['method']] ?? $reports[$a['method']]['amount'] ?? null;
                if ($v === null || $v === '' || !is_numeric($v) || (float) $v < 0) {
                    throw new \RuntimeException("กรุณากรอกยอดเงินโอนที่ธนาคารแจ้ง: {$a['label']}");
                }
                $actual[$a['method']] = round((float) $v, 2);
                $transferDiff = round(($transferDiff ?? 0) + $actual[$a['method']] - $a['expected'], 2);
            }
        }
        // Cash and transfers over or short of what they should be: the closer explains why.
        $cashDiff = $f['drawer']['over_short'] ?? null;
        $overShortNote = $text('over_short_note', 500);
        $off = fn (?float $v) => $v !== null && abs($v) >= 0.005;
        if (($off($cashDiff) || $off($transferDiff)) && $overShortNote === null) {
            throw new \RuntimeException('ยอดเงิน' . ($off($cashDiff) ? ($cashDiff < 0 ? 'สดขาด' : 'สดเกิน') . ' ฿' . number_format(abs($cashDiff), 2) : '')
                . ($off($cashDiff) && $off($transferDiff) ? ' และเงินโอน' : ($off($transferDiff) ? 'โอน' : ''))
                . ($off($transferDiff) ? ($transferDiff < 0 ? 'ขาด' : 'เกิน') . ' ฿' . number_format(abs($transferDiff), 2) : '')
                . ' กรุณาระบุคำอธิบายเงินขาด/เกิน (ข้อ 5)');
        }
        $hasOverShort = \App\Support\Db::hasColumn($this->db, 'daily_closings', 'cash_over_short');
        if (!$hasOverShort && $overShortNote !== null) {
            $note = mb_substr(trim('เงินขาด/เกิน: ' . $overShortNote . ($note !== null ? " · {$note}" : '')), 0, 500); // migration 0072 not run yet
        }
        $values = [
            $userId, $f['total_sales'], $f['cash_sales'], $f['transfer_sales'], $f['card_sales'], $f['unknown_sales'],
            $f['cash_out'], $f['expected_send'], $sent, $sentTo, $receipt, $note, json_encode($f, JSON_UNESCAPED_UNICODE),
        ];
        $this->saveRow($old, $date, $values, $actual);
        if ($f['drawer'] && \App\Support\Db::hasColumn($this->db, 'daily_closings', 'float_kept')) {
            $this->db->prepare('UPDATE daily_closings SET float_kept = ? WHERE business_date = ?')->execute([$f['float_kept'], $date]);
        }
        if ($hasOverShort) {
            $this->db->prepare('UPDATE daily_closings SET cash_over_short = ?, transfer_over_short = ?, over_short_note = ? WHERE business_date = ?')
                ->execute([$cashDiff, $transferDiff, $overShortNote, $date]);
            // The bank figures typed with the summary become the recorded ones.
            foreach ((array) $actual as $method => $v) {
                if (($reports[$method]['amount'] ?? null) !== $v) {
                    $this->db->prepare('INSERT INTO closing_account_reports (business_date, method, amount, user_id, created_at) VALUES (?, ?, ?, ?, NOW())')
                        ->execute([$date, $method, $v, $userId]);
                }
            }
        }
        $strip = fn (?array $r) => $r ? array_diff_key($r, array_flip(['snapshot', 'closer_name', 'verified_by_name'])) : null;
        $new = $this->find($date);
        $this->audit->log('daily_closings', (int) $new['id'], $old ? 'update' : 'create', $strip($old), $strip($new), $userId, $ip);
        return $new;
    }

    private function saveRow(?array $old, string $date, array $values, ?array $actual): void
    {
        if ($old) {
            // Any change needs confirming again.
            $this->db->prepare(
                'UPDATE daily_closings SET closer_id = ?, total_sales = ?, cash_sales = ?, transfer_sales = ?, card_sales = ?, unknown_sales = ?,
                    cash_out = ?, expected_send = ?, cash_sent = ?, sent_to = ?, receipt_no = ?, note = ?, snapshot = ?, updated_at = NOW(),
                    verified_by = NULL, verified_at = NULL
                 WHERE id = ?'
            )->execute([...$values, $old['id']]);
        } else {
            $this->db->prepare(
                'INSERT INTO daily_closings (closer_id, total_sales, cash_sales, transfer_sales, card_sales, unknown_sales,
                    cash_out, expected_send, cash_sent, sent_to, receipt_no, note, snapshot, business_date, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())'
            )->execute([...$values, $date]);
        }
        if ($actual !== null) {
            $this->db->prepare('UPDATE daily_closings SET actual_accounts = ? WHERE business_date = ?')
                ->execute([json_encode($actual), $date]);
        }
    }

    /** Non-cash methods in use (or that took money that day), with what the sales say each account should have received. */
    public function accounts(array $figures): array
    {
        $on = (new SettingsService($this->db))->paymentMethods();
        $got = array_column($figures['methods'], 'amount', 'method');
        $out = [];
        foreach (SettingsService::PAYMENT_METHODS as $method => $label) {
            if ($method === 'cash' || (!in_array($method, $on, true) && empty($got[$method]))) {
                continue;
            }
            $out[] = ['method' => $method, 'label' => $label, 'expected' => round((float) ($got[$method] ?? 0), 2)];
        }
        return $out;
    }

    /** Steps of the day's report that may be left for later. */
    public const SKIP_ITEMS = ['drawer' => 'ปิดยอดลิ้นชัก', 'wages' => 'จ่ายค่าแรง', 'payouts' => 'จ่ายเงินผู้ฝากขาย', 'purchases' => 'ซื้อสินค้าเข้าร้าน'];

    /**
     * The end-of-day report: sales, the drawer (float, what should be there, what was
     * counted), each receiving account (expected / actually received), wages paid,
     * consignors paid, money spent on goods for the store, and the steps skipped for now.
     */
    public function report(string $date): array
    {
        $f = $this->figures($date);
        $q = function (string $sql, array $args) {
            try {
                $stmt = $this->db->prepare($sql);
                $stmt->execute($args);
                return $stmt->fetchAll();
            } catch (\PDOException $e) {
                return []; // its migration not run yet
            }
        };
        $wages = $q(
            "SELECT w.id, w.doc_no, w.amount, w.method, w.drawer_date, w.note, u.full_name AS employee_name FROM wage_payments w
             LEFT JOIN users u ON u.id = w.user_id
             WHERE w.cancelled_at IS NULL AND (w.pay_date = ? OR w.drawer_date = ?) ORDER BY w.id",
            [$date, $date]
        );
        $payouts = $this->payoutsOf($date);
        // What each payout paid for: the products of the sales it settled, with their quantities and share.
        if ($payouts) {
            $ids = array_map(fn ($p) => (int) $p['id'], $payouts);
            $items = [];
            foreach ($q(
                'SELECT si.withdrawal_id, si.product_id, p.name, SUM(si.qty) AS qty, ROUND(SUM(si.cost_amount), 2) AS share,
                        MIN(COALESCE(s.business_date, DATE(s.sale_datetime))) AS first_day,
                        MAX(COALESCE(s.business_date, DATE(s.sale_datetime))) AS last_day
                 FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN products p ON p.id = si.product_id
                 WHERE si.withdrawal_id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')
                 GROUP BY si.withdrawal_id, si.product_id, p.name ORDER BY p.name',
                $ids
            ) as $r) {
                $items[(int) $r['withdrawal_id']][] = [
                    'product_id' => (int) $r['product_id'], 'name' => $r['name'], 'qty' => (float) $r['qty'],
                    'share' => (float) $r['share'], 'first_day' => $r['first_day'], 'last_day' => $r['last_day'],
                ];
            }
            foreach ($payouts as &$p) {
                $p['items'] = $items[(int) $p['id']] ?? [];
            }
            unset($p);
        }
        // The day's sales of consignor goods, per consignor and product, and which payout (if any) settled them.
        $consignorSales = $q(
            "SELECT si.consignor_id, c.code AS consignor_code, c.name AS consignor_name, si.product_id, p.name,
                    SUM(si.qty) AS qty, ROUND(SUM(si.qty * si.unit_price), 2) AS sales, ROUND(SUM(si.cost_amount), 2) AS share,
                    si.withdrawal_id, w.doc_no, DATE(w.paid_at) AS paid_day
             FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN products p ON p.id = si.product_id
             JOIN consignors c ON c.id = si.consignor_id LEFT JOIN withdrawals w ON w.id = si.withdrawal_id
             WHERE COALESCE(s.business_date, DATE(s.sale_datetime)) = ?
             GROUP BY si.consignor_id, c.code, c.name, si.product_id, p.name, si.withdrawal_id, w.doc_no, DATE(w.paid_at)
             ORDER BY c.code, p.name, si.withdrawal_id",
            [$date]
        );
        $pending = $q("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM withdrawals WHERE status = 'pending'", [])[0]
            ?? ['n' => 0, 'amount' => 0];
        $purchases = $this->purchasesOf($date);
        $skips = [];
        foreach ($q('SELECT s.item, s.note, s.created_at, u.full_name AS user_name FROM closing_skips s LEFT JOIN users u ON u.id = s.user_id WHERE s.business_date = ?', [$date]) as $s) {
            $skips[$s['item']] = $s;
        }
        $sum = fn (array $rows, string $k) => round(array_sum(array_map(fn ($r) => (float) $r[$k], $rows)), 2);
        $wageTotal = $sum($wages, 'amount');
        $payoutTotal = $sum($payouts, 'amount');
        $purchaseTotal = $sum($purchases, 'total');
        $wageDrawer = $sum(array_filter($wages, fn ($w) => $w['drawer_date'] === $date), 'amount');
        return [
            'figures' => $f,
            'accounts' => $this->accounts($f),
            'bank' => (object) $this->accountReports($date),
            // Item 3: what left the drawer before the closing count (goods bought during the day, item 1.2),
            // what was paid from it after the count (wages and consignors, item 4.1), and what was paid with other money.
            'expenses' => [
                'drawer_before' => $f['purchase_out'],
                'drawer_after' => round($wageDrawer + $f['payout_out'], 2),
                'drawer_total' => round($f['purchase_out'] + $wageDrawer + $f['payout_out'], 2),
                'other_wages' => round($wageTotal - $wageDrawer, 2),
                'other_payouts' => round($payoutTotal - $f['payout_out'], 2),
                'other_purchases' => round($purchaseTotal - $f['purchase_out'], 2),
                'other_total' => round($wageTotal - $wageDrawer + $payoutTotal - $f['payout_out'] + $purchaseTotal - $f['purchase_out'], 2),
            ],
            'wages' => ['rows' => $wages, 'total' => $sum($wages, 'amount'),
                'from_drawer' => $sum(array_filter($wages, fn ($w) => $w['drawer_date'] === $date), 'amount')],
            'payouts' => ['rows' => $payouts, 'total' => $sum($payouts, 'amount'),
                'cash' => $sum(array_filter($payouts, fn ($w) => $w['method'] === 'cash'), 'amount'), 'from_drawer' => $f['payout_out'],
                'hold' => $sum(array_filter($payouts, fn ($w) => $w['method'] === 'hold'), 'amount'),
                'pending_count' => (int) $pending['n'], 'pending_amount' => round((float) $pending['amount'], 2),
                'sales' => array_map(fn ($r) => [
                    'consignor_id' => (int) $r['consignor_id'], 'product_id' => (int) $r['product_id'], 'qty' => (float) $r['qty'],
                    'sales' => (float) $r['sales'], 'share' => (float) $r['share'],
                    'withdrawal_id' => $r['withdrawal_id'] === null ? null : (int) $r['withdrawal_id'],
                ] + $r, $consignorSales)],
            'purchases' => ['rows' => $purchases, 'total' => $sum($purchases, 'total'), 'from_drawer' => $f['purchase_out']],
            'skips' => (object) $skips,
        ];
    }

    /** Marks a step of the day's report as left for later ($on = false takes the mark back). */
    public function skip(string $date, string $item, bool $on, int $userId, ?string $note, ?string $ip): void
    {
        if (!isset(self::SKIP_ITEMS[$item])) {
            throw new \RuntimeException('ไม่รู้จักรายการนี้');
        }
        try {
            if ($on) {
                $this->db->prepare('INSERT IGNORE INTO closing_skips (business_date, item, user_id, note, created_at) VALUES (?, ?, ?, ?, NOW())')
                    ->execute([$date, $item, $userId, $note !== null && trim($note) !== '' ? mb_substr(trim($note), 0, 255) : null]);
            } else {
                $this->db->prepare('DELETE FROM closing_skips WHERE business_date = ? AND item = ?')->execute([$date, $item]);
            }
        } catch (\PDOException $e) {
            throw new \RuntimeException('ยังข้ามรายการไม่ได้: ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0052) ก่อน');
        }
        $this->audit->log('daily_closings', 0, 'update', null, ['date' => $date, 'skip' => $item, 'on' => $on], $userId, $ip);
    }

    /** Admin / manager: confirms the summary (the cash was received by the college). */
    public function verify(string $date, int $userId, ?string $ip): array
    {
        $old = $this->find($date);
        if (!$old) {
            throw new \RuntimeException('ยังไม่มีสรุปบัญชีของวันนี้');
        }
        if ($old['verified_at'] !== null) {
            throw new \RuntimeException('สรุปบัญชีวันนี้ยืนยันไปแล้ว');
        }
        // A manager on the roster sums up some days; someone else confirms them.
        if ((int) $old['closer_id'] === $userId) {
            throw new \RuntimeException('ยืนยันสรุปบัญชีที่ตัวเองบันทึกไม่ได้ ให้ผู้ดูแลระบบหรือผู้จัดการคนอื่นยืนยัน');
        }
        $this->db->prepare('UPDATE daily_closings SET verified_by = ?, verified_at = NOW() WHERE id = ?')->execute([$userId, $old['id']]);
        $this->audit->log('daily_closings', (int) $old['id'], 'update', ['verified_at' => null], ['verified_by' => $userId], $userId, $ip);
        return $this->find($date);
    }
}
