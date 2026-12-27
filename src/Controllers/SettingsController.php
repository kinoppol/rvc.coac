<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Repositories\UserRepo;
use App\Services\AttachmentService;
use App\Services\SettingsService;
use App\Support\AppShell;
use App\Support\Config;
use App\Support\Db;
use App\Support\JsonResponse;
use App\Support\SessionLifetime;
use App\Support\ThaiQr;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;

class SettingsController
{
    use JsonResponse;

    public function show(Request $request, Response $response): Response
    {
        $db = Db::connection();
        $settings = new SettingsService($db);
        $userRepo = new UserRepo($db);
        return $this->json($response, [
            'settings' => $settings->all(),
            'promptpay_merchant_code' => ThaiQr::merchantCode((string) $settings->get('pos_promptpay_target')),
            'role_permissions' => $userRepo->rolePermissions(),
            'audit_log' => $settings->auditLog(),
            'timezones' => \DateTimeZone::listIdentifiers(),
            'timezone_default' => (string) Config::get('app.timezone', 'Asia/Bangkok'),
            'timezone_current' => date_default_timezone_get(),
        ]);
    }

    public function update(Request $request, Response $response): Response
    {
        $body = (array) $request->getParsedBody();
        if (isset($body['login_methods']) && !in_array($body['login_methods'], SettingsService::LOGIN_METHODS, true)) {
            return $this->error($response, 'วิธีการเข้าสู่ระบบไม่ถูกต้อง', 422);
        }
        if (isset($body['asset_mode']) && !in_array($body['asset_mode'], AppShell::MODES, true)) {
            return $this->error($response, 'โหมดการทำงานไม่ถูกต้อง', 422);
        }
        if (isset($body['session_hours'])) {
            if (($request->getAttribute('user')['role'] ?? '') !== 'admin') {
                return $this->error($response, 'เฉพาะผู้ดูแลระบบเท่านั้นที่กำหนดระยะเวลาเข้าสู่ระบบได้', 403);
            }
            $hours = (int) $body['session_hours'];
            if ($hours < SessionLifetime::MIN_HOURS || $hours > SessionLifetime::MAX_HOURS) {
                return $this->error($response, 'ระยะเวลาเข้าสู่ระบบต้องอยู่ระหว่าง ' . SessionLifetime::MIN_HOURS . '–' . SessionLifetime::MAX_HOURS . ' ชั่วโมง', 422);
            }
            $body['session_hours'] = (string) $hours;
        }
        if (isset($body['qr_login'])) {
            $body['qr_login'] = in_array($body['qr_login'], ['1', 1, true], true) ? '1' : '0';
        }
        if (isset($body['pos_short_stock_always'])) {
            $body['pos_short_stock_always'] = in_array($body['pos_short_stock_always'], ['1', 1, true], true) ? '1' : '0';
        }
        if (isset($body['sale_edit_enabled'])) {
            $body['sale_edit_enabled'] = in_array($body['sale_edit_enabled'], ['1', 1, true], true) ? '1' : '0';
        }
        if (isset($body['sale_edit_minutes'])) {
            $minutes = (int) $body['sale_edit_minutes'];
            if ($minutes < 1 || $minutes > 1440) {
                return $this->error($response, 'ระยะเวลาที่แก้ไขการขายได้ต้องอยู่ระหว่าง 1–1440 นาที', 422);
            }
            $body['sale_edit_minutes'] = (string) $minutes;
        }
        if (isset($body['timezone']) && $body['timezone'] !== '' && !Db::isTimezone((string) $body['timezone'])) {
            return $this->error($response, 'Time zone ไม่ถูกต้อง', 422);
        }
        if (isset($body['pos_payment_methods'])) {
            $methods = array_values(array_intersect(array_keys(SettingsService::PAYMENT_METHODS), explode(',', (string) $body['pos_payment_methods'])));
            if (!$methods) {
                return $this->error($response, 'ต้องเปิดรับชำระอย่างน้อย 1 วิธี', 422);
            }
            $body['pos_payment_methods'] = implode(',', $methods);
        }
        if (array_intersect_key($body, array_flip(['pos_promptpay_enabled', 'pos_promptpay_target', 'pos_promptpay_title', 'pos_promptpay_account', 'pos_promptpay_warning_title', 'pos_promptpay_warning_detail']))) {
            // Where customers' money goes: admins only (the change is in the settings audit log).
            if (($request->getAttribute('user')['role'] ?? '') !== 'admin') {
                return $this->error($response, 'เฉพาะผู้ดูแลระบบเท่านั้นที่กำหนดบัญชีรับเงินและการแสดง QR-Code ได้', 403);
            }
            $current = (new SettingsService(Db::connection()))->all();
            $target = trim((string) ($body['pos_promptpay_target'] ?? $current['pos_promptpay_target'] ?? ''));
            if ($target !== '') {
                $target = ThaiQr::normalize($target);
                if ($target === null) {
                    return $this->error($response, 'หมายเลขบัญชีรับเงินไม่ถูกต้อง: ใช้เบอร์โทรศัพท์ 10 หลัก เลขประจำตัวผู้เสียภาษี 13 หลัก เลข e-Wallet 15 หลัก หรือข้อความจาก QR-Code ของร้าน', 422);
                }
            }
            $enabled = in_array($body['pos_promptpay_enabled'] ?? $current['pos_promptpay_enabled'] ?? '0', ['1', 1, true], true) ? '1' : '0';
            if ($enabled === '1' && $target === '') {
                return $this->error($response, 'กรุณาระบุหมายเลขบัญชีรับเงินก่อนเปิดแสดง QR-Code', 422);
            }
            $body['pos_promptpay_enabled'] = $enabled;
            $body['pos_promptpay_target'] = $target;
            foreach (['pos_promptpay_title' => 100, 'pos_promptpay_account' => 100, 'pos_promptpay_warning_title' => 200, 'pos_promptpay_warning_detail' => 500] as $key => $max) {
                if (isset($body[$key])) {
                    $body[$key] = mb_substr(trim((string) $body[$key]), 0, $max);
                }
            }
        }
        if (array_intersect_key($body, array_flip(['closing_default_wage', 'closing_float_default', 'closing_sent_to', 'closing_payout_method']))) {
            if (($request->getAttribute('user')['role'] ?? '') !== 'admin') {
                return $this->error($response, 'เฉพาะผู้ดูแลระบบเท่านั้นที่กำหนดค่าเริ่มต้นของสรุปบัญชีรายวันได้', 403);
            }
            foreach (['closing_default_wage', 'closing_float_default'] as $key) {
                if (isset($body[$key])) {
                    $v = trim((string) $body[$key]);
                    if (($v !== '' || $key === 'closing_float_default') && (!is_numeric($v) || (float) $v < 0 || (float) $v > 1000000)) {
                        return $this->error($response, $key === 'closing_float_default' ? 'เงินทอนเริ่มต้นไม่ถูกต้อง' : 'ค่าแรงรายวันเริ่มต้นไม่ถูกต้อง', 422);
                    }
                    $body[$key] = $v === '' ? '' : (string) round((float) $v, 2);
                }
            }
            if (isset($body['closing_sent_to'])) {
                $body['closing_sent_to'] = mb_substr(trim((string) $body['closing_sent_to']), 0, 150);
            }
            if (isset($body['closing_payout_method']) && !in_array($body['closing_payout_method'], ['hold', 'cash', 'promptpay', 'bank_transfer'], true)) {
                return $this->error($response, 'ช่องทางจ่ายเงินผู้ฝากขายไม่ถูกต้อง', 422);
            }
        }
        if (isset($body['app_title'])) {
            $body['app_title'] = mb_substr(trim((string) $body['app_title']), 0, 150);
        }
        // A new picture is uploaded with POST /settings/pos-background; here only default / none / opacity.
        if (isset($body['pos_background']) && !in_array($body['pos_background'], ['', 'none'], true)) {
            unset($body['pos_background']);
        }
        if (isset($body['pos_background_opacity'])) {
            $opacity = (int) $body['pos_background_opacity'];
            if ($opacity < 0 || $opacity > 60) {
                return $this->error($response, 'ความเข้มของภาพพื้นหลังต้องอยู่ระหว่าง 0–60%', 422);
            }
            $body['pos_background_opacity'] = (string) $opacity;
        }
        foreach (['store_open_time', 'store_close_time'] as $key) {
            if (isset($body[$key]) && $body[$key] !== '' && !preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', (string) $body[$key])) {
                return $this->error($response, 'เวลาเปิด-ปิดร้านไม่ถูกต้อง', 422);
            }
        }
        if (isset($body['store_open_time'], $body['store_close_time'])) {
            $open = (string) $body['store_open_time'];
            $close = (string) $body['store_close_time'];
            if (($open === '') !== ($close === '')) {
                return $this->error($response, 'กรุณาระบุทั้งเวลาเปิดและเวลาปิดร้าน หรือเว้นว่างทั้งคู่', 422);
            }
            if ($open !== '' && $close <= $open) {
                return $this->error($response, 'เวลาปิดร้านต้องหลังเวลาเปิดร้าน', 422);
            }
        }
        if (isset($body['store_closed_days'])) {
            $body['store_closed_days'] = implode(',', array_intersect(['0', '1', '2', '3', '4', '5', '6'], explode(',', (string) $body['store_closed_days'])));
            if (count(explode(',', $body['store_closed_days'])) === 7) {
                return $this->error($response, 'ต้องเปิดร้านอย่างน้อย 1 วันต่อสัปดาห์', 422);
            }
        }
        if (isset($body['store_holidays'])) {
            $holidays = [];
            foreach ((array) (is_string($body['store_holidays']) ? json_decode($body['store_holidays'], true) : $body['store_holidays']) as $h) {
                $date = (string) ($h['date'] ?? '');
                if (!preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $date, $m) || !checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
                    return $this->error($response, 'วันหยุดต้องระบุวันที่ให้ถูกต้อง', 422);
                }
                $holidays[$date] = ['date' => $date, 'name' => mb_substr(trim((string) ($h['name'] ?? '')), 0, 100)];
            }
            ksort($holidays);
            $body['store_holidays'] = json_encode(array_values($holidays), JSON_UNESCAPED_UNICODE);
        }
        foreach (['pos_mixed_roles', 'pos_short_stock_roles'] as $key) {
            if (isset($body[$key])) {
                $body[$key] = implode(',', array_intersect(SettingsService::POS_ROLES, explode(',', (string) $body[$key])));
            }
        }
        $user = $request->getAttribute('user');
        $db = Db::connection();
        $settings = new SettingsService($db);
        if (isset($holidays)) {
            // A day newly made a holiday here is no longer a special opening day.
            $special = array_diff_key($settings->specialDays(), array_diff_key($holidays, $settings->holidays()));
            $body['store_special_days'] = json_encode(array_map(fn ($d, $n) => ['date' => $d, 'name' => $n], array_keys($special), $special), JSON_UNESCAPED_UNICODE);
        }
        $settings->update($body, (int) $user['id']);
        if (isset($body['session_hours'])) {
            SessionLifetime::save((int) $body['session_hours']);
        }
        return $this->json($response, ['settings' => $settings->all()]);
    }

    /** POST /settings/pos-background {data_url} — a new picture behind the POS app's screens. */
    public function uploadPosBackground(Request $request, Response $response): Response
    {
        $body = (array) $request->getParsedBody();
        $user = $request->getAttribute('user');
        $db = Db::connection();
        try {
            $row = (new AttachmentService($db))->saveDataUrl((string) ($body['data_url'] ?? ''), (int) $user['id'], 'pos-background');
        } catch (\RuntimeException $e) {
            return $this->error($response, $e->getMessage(), 422);
        }
        $settings = new SettingsService($db);
        $settings->update(['pos_background' => $row['token']], (int) $user['id']);
        return $this->json($response, ['settings' => $settings->all(), 'pos_background' => $settings->posBackground()]);
    }

    /**
     * GET /pos-background (web) and GET /api/device/v1/background (POS app) — the picture behind the
     * POS app's screens: the uploaded one, else the default (หอโหวด). ?token= is only there for caching.
     */
    public function posBackgroundImage(Request $request, Response $response): Response
    {
        $db = Db::connection();
        $bg = (new SettingsService($db))->posBackground();
        $path = null;
        $mime = 'image/jpeg';
        if (!in_array($bg['token'], ['default', 'none'], true)) {
            $service = new AttachmentService($db);
            $row = $service->findByToken($bg['token']);
            if ($row && AttachmentService::isImage($row)) {
                try {
                    $path = $service->absolutePath($row);
                    $mime = $row['mime'];
                } catch (\RuntimeException $e) {
                    $path = null;
                }
            }
        }
        $path ??= dirname(__DIR__, 2) . '/' . SettingsService::POS_BACKGROUND_DEFAULT;
        if (!is_file($path)) {
            return $this->error($response, 'ไม่พบภาพพื้นหลัง', 404);
        }
        $response->getBody()->write((string) file_get_contents($path));
        return $response
            ->withHeader('Content-Type', $mime)
            ->withHeader('Cache-Control', 'private, max-age=300')
            ->withHeader('X-Content-Type-Options', 'nosniff');
    }
}
