<?php

declare(strict_types=1);

namespace App\Services;

use PDO;

/**
 * Days that differ from the store's normal week, set by a manager on สรุปบัญชีรายวัน: a special
 * opening day on a day off (store_special_days), or a normal day the store did not open
 * (store_holidays). Sales made after hours follow: they are booked on the next opening day.
 */
class StoreDayService
{
    public const TYPES = ['open', 'closed', 'default'];

    private SettingsService $settings;

    public function __construct(private PDO $db, private AuditLogger $audit)
    {
        $this->settings = new SettingsService($db);
    }

    /** Special opening days and days off from $from on, by date. */
    public function list(string $from): array
    {
        $special = $this->settings->specialDays();
        $out = [];
        foreach ($special + $this->settings->holidays() as $date => $name) {
            if ($date >= $from) {
                $out[$date] = ['date' => $date, 'type' => isset($special[$date]) ? 'open' : 'closed', 'name' => $name];
            }
        }
        ksort($out);
        return array_values($out);
    }

    /**
     * type: open = the store opens that day; closed = it does not, so nobody sums the day up;
     * default = take back what was set (a special opening day first, else the day off).
     * @return array{day:array, moved:int, kept:int} moved: after-hours bills booked on another day because
     *         of it; kept: bills left where they are because that day's drawer was already counted
     */
    public function set(string $date, string $type, string $name, int $userId, ?string $ip): array
    {
        if (!in_array($type, self::TYPES, true)) {
            throw new \RuntimeException('ประเภทวันไม่ถูกต้อง');
        }
        $name = mb_substr(trim($name), 0, 100);
        $before = $this->settings->dayStatus($date);
        $special = $this->settings->specialDays();
        $holidays = $this->settings->holidays();
        if ($type === 'open') {
            if (!$before['closed'] && !$before['special']) {
                throw new \RuntimeException('วันนี้เป็นวันทำการของร้านอยู่แล้ว');
            }
            $special[$date] = $name;
        } elseif ($type === 'closed') {
            if ($name === '') {
                throw new \RuntimeException('กรุณาระบุชื่อหรือเหตุผลของวันหยุด');
            }
            unset($special[$date]);
            $holidays[$date] = $name;
        } elseif (isset($special[$date])) {
            unset($special[$date]);
        } elseif (isset($holidays[$date])) {
            unset($holidays[$date]);
        } else {
            throw new \RuntimeException('วันนี้ไม่ได้ตั้งเป็นวันทำการพิเศษหรือวันหยุดไว้');
        }

        $this->db->beginTransaction();
        try {
            $this->settings->update(['store_special_days' => self::encode($special), 'store_holidays' => self::encode($holidays)], $userId);
            $after = $this->settings->dayStatus($date);
            [$moved, $kept] = [0, 0];
            if ($after['closed'] && !$before['closed']) {
                $moved = $this->close($date);
            } elseif (!$after['closed'] && $before['closed']) {
                [$moved, $kept] = $this->reopen($date);
            }
            $this->audit->log('store_days', 0, 'update', ['date' => $date] + $before, ['date' => $date, 'bills_moved' => $moved] + $after, $userId, $ip);
            $this->db->commit();
        } catch (\Throwable $e) {
            $this->db->rollBack();
            throw $e;
        }
        return ['day' => $after, 'moved' => $moved, 'kept' => $kept];
    }

    /**
     * The day becomes a day off. It must have no sales of its own and no summary; after-hours bills
     * carried over to it go on to the next opening day.
     */
    private function close(string $date): int
    {
        if ($this->exists('daily_closings', $date)) {
            throw new \RuntimeException('วันนี้สรุปบัญชีไปแล้ว ระบุเป็นวันหยุดไม่ได้');
        }
        $stmt = $this->db->prepare('SELECT id, sale_datetime, after_hours, DATE(sale_datetime) AS sold_on FROM sales WHERE business_date = ? FOR UPDATE');
        $stmt->execute([$date]);
        $sales = $stmt->fetchAll();
        $own = array_filter($sales, fn ($s) => !(int) $s['after_hours'] || $s['sold_on'] >= $date);
        if ($own) {
            throw new \RuntimeException('วันนี้มีการขาย ' . count($own) . ' บิล ระบุเป็นวันหยุดไม่ได้ ต้องสรุปบัญชีตามปกติ');
        }
        foreach ($sales as $s) {
            $to = $this->settings->businessDay(new \DateTimeImmutable($s['sale_datetime']))['date'];
            // A drawer already counted took these bills into account (or not): moving them would put it out.
            if ($this->exists('cash_drawers', $date) || $this->exists('cash_drawers', $to) || $this->exists('daily_closings', $to)) {
                throw new \RuntimeException('มีบิลขายนอกเวลา ' . count($sales) . ' บิลที่ลงบัญชีไว้ในวันนี้ และนับเงินในลิ้นชักไปแล้ว จึงย้ายไปวันทำการถัดไปไม่ได้ ต้องสรุปบัญชีตามปกติ');
            }
            $this->book((int) $s['id'], $to, true);
        }
        return count($sales);
    }

    /** The day becomes an opening day: bills carried past it come back to it. @return array{0:int,1:int} [moved, kept] */
    private function reopen(string $date): array
    {
        $stmt = $this->db->prepare(
            'SELECT id, sale_datetime, business_date FROM sales WHERE after_hours = 1 AND business_date > ? AND sale_datetime < DATE_ADD(?, INTERVAL 1 DAY) FOR UPDATE'
        );
        $stmt->execute([$date, $date]);
        $moved = $kept = 0;
        foreach ($stmt->fetchAll() as $s) {
            $day = $this->settings->businessDay(new \DateTimeImmutable($s['sale_datetime']));
            if ($day['date'] !== $date) {
                continue; // made after that day's closing time
            }
            if ($this->exists('cash_drawers', $s['business_date']) || $this->exists('daily_closings', $s['business_date'])
                || $this->exists('cash_drawers', $date) || $this->exists('daily_closings', $date)) {
                $kept++;
                continue;
            }
            $this->book((int) $s['id'], $date, (bool) $day['after_hours']);
            $moved++;
        }
        return [$moved, $kept];
    }

    private function book(int $saleId, string $date, bool $afterHours): void
    {
        $this->db->prepare('UPDATE sales SET business_date = ?, after_hours = ? WHERE id = ?')->execute([$date, (int) $afterHours, $saleId]);
    }

    /** @param 'cash_drawers'|'daily_closings' $table */
    private function exists(string $table, string $date): bool
    {
        $stmt = $this->db->prepare("SELECT 1 FROM {$table} WHERE business_date = ?");
        $stmt->execute([$date]);
        return $stmt->fetchColumn() !== false;
    }

    /** @param array<string,string> $days date => name */
    private static function encode(array $days): string
    {
        ksort($days);
        return json_encode(array_map(fn ($d, $n) => ['date' => $d, 'name' => $n], array_keys($days), $days), JSON_UNESCAPED_UNICODE);
    }
}
