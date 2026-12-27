<?php

declare(strict_types=1);

namespace App\Services;

use App\Support\Crypto;
use PDO;

class SettingsService
{
    public const APP_TITLE = 'ระบบบัญชีสหการวิทยาลัยอาชีวศึกษาร้อยเอ็ด';

    private const DEFAULTS = [
        'fee_mode' => 'fixed',
        'fee_fixed' => '2',
        'fee_percent' => '10',
        'rounding_mode' => 'whole_baht',
        'rounding_beneficiary' => 'store',
        'listing_fee' => '5',
        'free_listings' => '5',
        'waive_qty' => '20',
        'purchase_markup_percent' => '20',
        'low_stock_threshold' => '10', // store products with this many pieces or fewer count as running low (stock page / purchase list)
        // The low-stock assistant (LowStockService): each product's own line = average sold per open day
        // over the last low_stock_avg_days days × low_stock_cover_days, rounded up; no sales = low_stock_no_sales.
        'low_stock_avg_days' => '14',
        'low_stock_cover_days' => '3',
        'low_stock_no_sales' => '5',
        'ai_cost_general' => '1',
        'ai_cost_markdown' => '3',
        'ai_cost_receipt' => '5',
        'ai_markdown_min_chars' => '1000',
        'ai_markdown_min_table_rows' => '10',
        'login_methods' => 'both',
        'session_hours' => '12', // idle hours before a signed-in session ends (App\Support\SessionLifetime)
        'qr_login' => '0', // '1' = signed-out screens offer sign-in by scanning a QR-Code with a signed-in phone
        'timezone' => '', // '' = app.timezone from config/config.php
        'ai_default_model' => '', // "<provider_id>:<model_id>"; '' = cheapest model (auto)
        'ai_ocr_model' => '', // "<provider_id>:<model_id>" of an OCR model; receipt photos are read into Markdown first, '' = off (photos go to a vision model)
        'pos_payment_methods' => 'cash,transfer,qr,card', // comma list of PAYMENT_METHODS accepted at the POS
        // Thai QR Payment with the amount, shown when "qr" is the payment method (admin only):
        'pos_promptpay_enabled' => '0',
        'pos_promptpay_target' => '', // PromptPay number, or the text of the store's merchant QR (App\Support\ThaiQr)
        'pos_promptpay_title' => '',
        'pos_promptpay_account' => '',
        // Shown above the code; '' = that line is not shown.
        'pos_promptpay_warning_title' => 'โปรดโอนเงินให้พอดีกับยอดชำระ',
        'pos_promptpay_warning_detail' => 'หากชำระเกินจะต้องทำเรื่องขอคืนเงินและจะได้รับเงินโอนคืนเข้าบัญชีที่โอนมาเท่านั้น เพื่อการป้องกันการทุจริตและการฟอกเงิน',
        // Roles that may turn on the POS switches (comma list of POS_ROLES):
        // paying one sale with several methods, and selling products whose recorded
        // stock is below 1 (miscounted stock, or goods never received in the system).
        'pos_mixed_roles' => 'admin,manager,advisor,cashier',
        'pos_short_stock_roles' => 'admin,manager',
        'pos_short_stock_always' => '0', // '1' = every user sells stock below 1 without the POS switch
        // Cashiers may ask to correct a sale they made, within this many minutes of it;
        // the correction takes effect once a manager or admin approves it.
        'sale_edit_enabled' => '1',
        'sale_edit_minutes' => '5',
        // Store hours, HH:MM; '' = no set hours (every sale counts on the day it is made).
        'store_open_time' => '',
        'store_close_time' => '',
        'store_closed_days' => '', // comma list of weekdays the store is closed, 0 = Sunday … 6 = Saturday
        'store_holidays' => '[]', // JSON [{date: "Y-m-d", name}]: public holidays and other days the store is closed
        'store_special_days' => '[]', // JSON [{date, name}]: days the store opens although it is a closed weekday or a holiday
        // Daily summary (สรุปบัญชีรายวัน), set by the admin.
        'closing_default_wage' => '', // daily wage filled in when paying a day's wage ('' = none)
        'closing_float_default' => '1500', // change kept in the drawer for the next day
        'closing_sent_to' => 'งานศูนย์บ่มเพาะ', // who receives the day's cash for the college
        'closing_payout_method' => 'hold', // how "pay every consignor" pays: hold | cash | promptpay | bank_transfer
        'app_title' => self::APP_TITLE, // the system's name in the top bar of the Android apps ('' = this default)
        // The faint picture behind every screen of the POS app: '' = the default (หอโหวด, public/assets/img/pos-background.jpg),
        // 'none' = no picture, else the token of an uploaded attachment (folder pos-background).
        'pos_background' => '',
        'pos_background_opacity' => '15', // percent, 0–60
        // Store members' points (MemberService, migration 0088): 1 point per member_baht_per_point baht paid,
        // fractions dropped; member_welcome_points on a member's first purchase; held points come back after member_hold_minutes.
        'member_points_enabled' => '1',
        'member_baht_per_point' => '25',
        'member_welcome_points' => '5',
        'member_hold_minutes' => '60',
        'asset_mode' => 'production', // production | development — how JS/CSS are cached (App\Support\AppShell)
    ];

    /** The system's name shown in the Android apps' top bar. */
    public function appTitle(): string
    {
        return trim((string) $this->get('app_title')) ?: self::APP_TITLE;
    }

    /** The default picture behind the POS app's screens. */
    public const POS_BACKGROUND_DEFAULT = 'public/assets/img/pos-background.jpg';

    /**
     * The POS app's background as the app reads it: token 'default' (the picture built into the app),
     * 'none', or an uploaded attachment's token (the app fetches it once per token); opacity 0–60 %.
     * @return array{token:string, opacity:int}
     */
    public function posBackground(): array
    {
        $v = trim((string) $this->get('pos_background'));
        $token = $v === '' ? 'default' : ($v === 'none' ? 'none' : (preg_match('/^[a-f0-9]{32}$/', $v) ? $v : 'default'));
        return ['token' => $token, 'opacity' => max(0, min(60, (int) $this->get('pos_background_opacity')))];
    }

    /** @return array<string,string> date => name of the days off set in store_holidays */
    public function holidays(): array
    {
        return self::dates($this->get('store_holidays'));
    }

    /** @return array<string,string> date => name of the days the store opens on a day off (store_special_days) */
    public function specialDays(): array
    {
        return self::dates($this->get('store_special_days'));
    }

    /**
     * Whether the store opens on a day: a special opening day comes before a holiday and a closed weekday.
     * @return array{closed:bool, special:bool, holiday:bool, name:string}
     */
    public function dayStatus(string $date): array
    {
        $special = $this->specialDays();
        $holidays = $this->holidays();
        $isSpecial = isset($special[$date]);
        return [
            'closed' => $this->closedDayTest()(new \DateTimeImmutable($date)),
            'special' => $isSpecial,
            'holiday' => !$isSpecial && isset($holidays[$date]),
            'name' => $isSpecial ? $special[$date] : ($holidays[$date] ?? ''),
        ];
    }

    /** @return \Closure(\DateTimeImmutable):bool whether the store is closed that day (settings read once) */
    private function closedDayTest(): \Closure
    {
        $closedDays = array_filter(explode(',', (string) $this->get('store_closed_days')), 'strlen');
        $holidays = $this->holidays();
        $special = $this->specialDays();
        return fn (\DateTimeImmutable $d) => !isset($special[$d->format('Y-m-d')])
            && (in_array($d->format('w'), $closedDays, true) || isset($holidays[$d->format('Y-m-d')]));
    }

    /** @return array<string,string> date => name from a JSON list of {date, name} */
    private static function dates(?string $json): array
    {
        $out = [];
        foreach ((array) json_decode((string) $json, true) as $h) {
            if (is_array($h) && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) ($h['date'] ?? ''))) {
                $out[$h['date']] = (string) ($h['name'] ?? '');
            }
        }
        return $out;
    }

    /**
     * The accounting day for a sale made at $at. After closing time, before
     * opening time on a closed day, or any time on a closed day, a sale counts
     * toward the next day the store opens; before opening on an open day it
     * counts toward that same day. Holidays (store_holidays) are closed days too,
     * unless the day is a special opening day (store_special_days).
     * After closing time, sales stay on the day until its drawer is counted (past_close);
     * once counted (day_closed) they carry over to the next opening day.
     * @return array{date:string, after_hours:bool, holiday?:string, past_close?:bool, next_date?:string, day_closed?:bool}
     */
    public function businessDay(\DateTimeImmutable $at): array
    {
        $open = (string) $this->get('store_open_time');
        $close = (string) $this->get('store_close_time');
        $holidays = $this->holidays();
        $isClosedDay = $this->closedDayTest();
        $nextOpenDay = function (\DateTimeImmutable $d) use ($isClosedDay): \DateTimeImmutable {
            // A long holiday after a weekend can close the store for more than a week.
            for ($i = 0, $n = $d->modify('+1 day'); $i < 60 && $isClosedDay($n); $i++) {
                $n = $n->modify('+1 day');
            }
            return $n;
        };

        $day = $at->setTime(0, 0);
        if ($isClosedDay($day)) {
            $name = $holidays[$day->format('Y-m-d')] ?? null;
            return ['date' => $nextOpenDay($day)->format('Y-m-d'), 'after_hours' => true]
                + ($name !== null ? ['holiday' => $name !== '' ? $name : 'วันหยุด'] : []);
        }
        if ($open === '' || $close === '') {
            return ['date' => $day->format('Y-m-d'), 'after_hours' => false];
        }
        $time = $at->format('H:i');
        if ($time >= $close) {
            $next = $nextOpenDay($day)->format('Y-m-d');
            // Selling goes on past closing time until the drawer is counted: those sales are still the
            // day's (the cash is in the drawer being counted). Only sales after the count carry over.
            if ($this->drawerStillOpen($day->format('Y-m-d'), $at)) {
                return ['date' => $day->format('Y-m-d'), 'after_hours' => false, 'past_close' => true, 'next_date' => $next];
            }
            return ['date' => $next, 'after_hours' => true, 'day_closed' => true];
        }
        return ['date' => $day->format('Y-m-d'), 'after_hours' => $time < $open];
    }

    /**
     * Whether the drawer of $date was opened and not yet counted at closing as of $at
     * (closed_at after $at counts as still open, for sales an offline device sends late).
     */
    public function drawerStillOpen(string $date, \DateTimeImmutable $at): bool
    {
        try {
            $stmt = $this->db->prepare('SELECT closed_at FROM cash_drawers WHERE business_date = ?');
            $stmt->execute([$date]);
            $closedAt = $stmt->fetchColumn();
        } catch (\PDOException $e) {
            return false; // migration 0033 not run yet
        }
        if ($closedAt === false) {
            return false; // never opened: nobody counts it at closing, the old rule stands
        }
        return $closedAt === null || (string) $closedAt > $at->format('Y-m-d H:i:s');
    }

    /**
     * The accounting day whose drawer is counted at closing. Sales after closing time go to the next
     * opening day, but the count made then is of the day just ended: today once it has closed,
     * the last opening day on a day off or before opening time.
     */
    public function dayToClose(\DateTimeImmutable $at): string
    {
        $day = $this->businessDay($at);
        if (empty($day['after_hours'])) {
            return $day['date'];
        }
        $today = $at->setTime(0, 0);
        $close = (string) $this->get('store_close_time');
        $isClosedDay = $this->closedDayTest();
        if (!$isClosedDay($today) && $close !== '' && $at->format('H:i') >= $close) {
            return $today->format('Y-m-d');
        }
        $d = $today->modify('-1 day');
        for ($i = 0; $i < 60 && $isClosedDay($d); $i++) {
            $d = $d->modify('-1 day');
        }
        return $d->format('Y-m-d');
    }

    /**
     * Whether the selling of $date is over, so its drawer may be closed and its day summed
     * up: the last sale can be made up to closing time. Past days always are, future days
     * never; today once closing time has come, or when the store does not open today.
     */
    public function closeTimeReached(string $date, \DateTimeImmutable $at): bool
    {
        $today = $at->format('Y-m-d');
        if ($date !== $today) {
            return $date < $today;
        }
        if ((string) $this->get('store_close_time') === '') {
            return true; // no store hours set: nothing to wait for
        }
        // Closing time has passed or the store does not open today (selling may still go on until the count).
        $day = $this->businessDay($at);
        return $day['date'] !== $today || !empty($day['past_close']);
    }

    /** The message for counting before closing time. */
    public function closeTimeMessage(string $action): string
    {
        return "{$action}ได้ตั้งแต่เวลาปิดร้าน (" . substr((string) $this->get('store_close_time'), 0, 5) . ' น.) เป็นต้นไป เพราะยังมีการขายได้จนถึงเวลาปิดร้าน';
    }

    public const POS_ROLES =['admin', 'manager', 'advisor', 'cashier'];

    /** Whether a user in $role may turn on the POS switch whose roles are kept in $key. */
    public function posRoleAllows(string $key, ?string $role): bool
    {
        return $role !== null && in_array($role, explode(',', (string) $this->get($key)), true);
    }

    /** Whether a sale may take products whose stock is below 1: always (admin setting), or the user turned the POS switch on and their role may. */
    public function sellShortStock(?string $role, bool $switchOn): bool
    {
        return $this->get('pos_short_stock_always') === '1' || ($switchOn && $this->posRoleAllows('pos_short_stock_roles', $role));
    }

    public const PAYMENT_METHODS = ['cash' => 'เงินสด', 'transfer' => 'โอนเงินเข้าบัญชี', 'qr' => 'สแกน QR-Code', 'card' => 'บัตรเครดิต'];

    /**
     * What the POS needs to show its Thai QR Payment, or null when it should not show one.
     * @return array{target:string,title:string,account_name:string,merchant_code:?string,warning_title:string,warning_detail:string}|null
     */
    public function promptPay(): ?array
    {
        $s = $this->all();
        $target = (string) ($s['pos_promptpay_target'] ?? '');
        if (($s['pos_promptpay_enabled'] ?? '0') !== '1' || $target === '' || !in_array('qr', $this->paymentMethods(), true)) {
            return null;
        }
        return [
            'target' => $target,
            'title' => (string) ($s['pos_promptpay_title'] ?? ''),
            'account_name' => (string) ($s['pos_promptpay_account'] ?? ''),
            'merchant_code' => \App\Support\ThaiQr::merchantCode($target),
            'warning_title' => (string) ($s['pos_promptpay_warning_title'] ?? ''),
            'warning_detail' => (string) ($s['pos_promptpay_warning_detail'] ?? ''),
        ];
    }

    /** @return string[] payment methods the admin has turned on, in PAYMENT_METHODS order */
    public function paymentMethods(): array
    {
        $on = explode(',', (string) $this->get('pos_payment_methods'));
        return array_values(array_filter(array_keys(self::PAYMENT_METHODS), fn ($m) => in_array($m, $on, true)));
    }

    /** Which RVC-ONE users the sync pulls: '' = staff and students (everything the app is allowed). */
    public const OA_SYNC_TYPE_KEY = 'oa_sync_type';
    public const OA_SYNC_TYPES = ['', 'staff', 'student'];

    /** both = password + RVC-ONE; sso = RVC-ONE only (admins keep a password fallback). */
    public const LOGIN_METHODS = ['both', 'password', 'sso'];

    public function loginMethods(): string
    {
        $v = $this->get('login_methods');
        return in_array($v, self::LOGIN_METHODS, true) ? $v : 'both';
    }

    /** RVC-ONE client_secret, stored encrypted; never returned by all() or the settings API. */
    private const OA_SECRET_KEY = 'oa_client_secret_enc';

    /** Store products with this many pieces or fewer are running low (set on the stock page). */
    public function lowStockThreshold(): int
    {
        return max(0, (int) $this->get('low_stock_threshold'));
    }

    public function __construct(private PDO $db)
    {
    }

    public function all(): array
    {
        $rows = $this->db->query('SELECT setting_key, setting_value FROM settings')->fetchAll();
        $out = self::DEFAULTS;
        foreach ($rows as $r) {
            if ($r['setting_key'] === self::OA_SECRET_KEY) {
                continue;
            }
            $out[$r['setting_key']] = $r['setting_value'];
        }
        return $out;
    }

    public function get(string $key): ?string
    {
        return $this->all()[$key] ?? self::DEFAULTS[$key] ?? null;
    }

    /**
     * Updates settings, recording each change into settings_audit_log.
     * @param array<string,string> $values
     */
    public function update(array $values, ?int $userId): void
    {
        $current = $this->all();
        $upsert = $this->db->prepare(
            'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
        );
        $audit = $this->db->prepare(
            'INSERT INTO settings_audit_log (setting_key, old_value, new_value, changed_by, changed_at)
             VALUES (?, ?, ?, ?, NOW())'
        );

        foreach ($values as $key => $value) {
            if (!array_key_exists($key, self::DEFAULTS)) {
                continue;
            }
            $old = $current[$key] ?? null;
            $new = (string) $value;
            if ($old === $new) {
                continue;
            }
            $upsert->execute([$key, $new]);
            $audit->execute([$key, $old, $new, $userId]);
        }
    }

    public function oaClientSecret(): string
    {
        $stmt = $this->db->prepare('SELECT setting_value FROM settings WHERE setting_key = ?');
        $stmt->execute([self::OA_SECRET_KEY]);
        $enc = $stmt->fetchColumn();
        return $enc === false ? '' : Crypto::decrypt((string) $enc);
    }

    /** Saves (or, with '', removes) the RVC-ONE client_secret; the audit log records only that it changed. */
    public function setOaClientSecret(string $secret, ?int $userId): void
    {
        $had = $this->oaClientSecret() !== '';
        if ($secret === '') {
            $this->db->prepare('DELETE FROM settings WHERE setting_key = ?')->execute([self::OA_SECRET_KEY]);
        } else {
            $this->db->prepare(
                'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
            )->execute([self::OA_SECRET_KEY, Crypto::encrypt($secret)]);
        }
        $this->db->prepare(
            'INSERT INTO settings_audit_log (setting_key, old_value, new_value, changed_by, changed_at)
             VALUES (?, ?, ?, ?, NOW())'
        )->execute(['oa_client_secret', $had ? '(ตั้งค่าไว้)' : '', $secret === '' ? '' : '(ตั้งค่าใหม่)', $userId]);
    }

    /** Always stored (even '') so it overrides oa.sync_type in config/config.php. */
    public function setOaSyncType(string $type, ?int $userId): void
    {
        $stmt = $this->db->prepare('SELECT setting_value FROM settings WHERE setting_key = ?');
        $stmt->execute([self::OA_SYNC_TYPE_KEY]);
        $old = $stmt->fetchColumn();
        $this->db->prepare(
            'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)'
        )->execute([self::OA_SYNC_TYPE_KEY, $type]);
        if ($old !== $type) {
            $this->db->prepare(
                'INSERT INTO settings_audit_log (setting_key, old_value, new_value, changed_by, changed_at)
                 VALUES (?, ?, ?, ?, NOW())'
            )->execute([self::OA_SYNC_TYPE_KEY, $old === false ? null : $old, $type, $userId]);
        }
    }

    public function auditLog(int $limit = 20): array
    {
        $stmt = $this->db->prepare(
            'SELECT sal.*, u.full_name AS user_name FROM settings_audit_log sal
             LEFT JOIN users u ON u.id = sal.changed_by
             ORDER BY sal.id DESC LIMIT ?'
        );
        $stmt->bindValue(1, $limit, PDO::PARAM_INT);
        $stmt->execute();
        return $stmt->fetchAll();
    }
}
