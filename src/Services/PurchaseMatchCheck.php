<?php

declare(strict_types=1);

namespace App\Services;

/**
 * Checks that keep receipt lines from landing on the wrong product: names the
 * AI could not read, a flavour or size that differs from the matched product,
 * and existing products that look like the same thing under another spelling.
 * Pure functions (no database), so they are easy to test.
 */
final class PurchaseMatchCheck
{
    /** Flavours/variants: two names that each carry one of these but share none are different products. */
    private const FLAVOURS = [
        'ส้ม', 'เลมอน', 'มะนาว', 'องุ่น', 'สตรอเบอรี', 'บลูเบอรี', 'ราสเบอรี', 'มิกซ์เบอรี', 'เบอรี่รวม', 'ช็อกโกแลต', 'ไวท์ช็อก', 'โกโก้',
        'กาแฟ', 'มอคค่า', 'วานิลา', 'คาราเมล', 'คัสตาร์ด', 'สังขยา', 'จืด', 'หวาน', 'ธรรมชาติ', 'ผลไม้รวม', 'วุ้นมะพร้าว', 'ธัญพืช',
        'ต้มยำ', 'หมูสับ', 'ไก่', 'กุ้ง', 'ปู', 'ทะเล', 'ปลาหมึก', 'หมึก', 'บาร์บีคิว', 'ชีส', 'สาหร่าย', 'โนริ', 'เผ็ด', 'ซาวครีม',
        'น้ำผึ้ง', 'ลิ้นจี่', 'มะม่วง', 'สับปะรด', 'แอปเปิ้ล', 'พีช', 'แตงโม', 'โคล่า', 'ครีมโซดา', 'เก๊กฮวย', 'จับเลี้ยง', 'ใบเตย',
        'มะพร้าว', 'ทุเรียน', 'เผือก', 'กล้วย', 'ข้าวโพด', 'ถั่วแดง', 'ถั่วเขียว', 'งาดำ', 'มัทฉะ', 'ชาไทย',
        'จมูกข้าว', 'ข้าวญี่ปุ่น', 'เคียวโฮ', 'ต้นตำรับ', 'ออริจินัล', 'คลาสสิค', 'เมี่ยงคำ', 'มันฝรั่งแท้', 'หมาล่า', 'ฮอต', 'ไข่เค็ม',
        'ไวท์มอลต์', 'เพิ่มมอลต์', 'หมูหยอง', 'ทูน่า', 'ไก่หยอง', 'ปูอัด', 'อัลมอนด์', 'สเปียร์มินต์', 'เปปเปอร์มินต์', 'ดับเบิลมินต์',
        'กลางวัน', 'กลางคืน', 'ไนท์', 'คูลลิ่ง', 'ซากุระ', 'ออแกนิค', 'ซุปเปอร์เลมอน', 'สไปซี่', 'ส้มตำ', 'ฟรีแลคโตส', 'ไม่มีน้ำตาล',
        'น้ำตาลน้อย', 'ซีโร่', 'กะทิ', 'มะเขือเทศ', 'เนย', 'พริกเผา', 'กุ้งนึ่งมะนาว', 'ฟ้า', 'ชมพู', 'แดง', 'เขียว', 'น้ำเงิน', 'ม่วง', 'ดำ',
    ];

    /** Spellings that mean the same thing on receipts and product names. */
    private const SPELLINGS = [
        'ช็อค' => 'ช็อก', 'ช๊อก' => 'ช็อก', 'ช๊อค' => 'ช็อก', 'ชอค' => 'ช็อก', 'ช็อกโกแล็ต' => 'ช็อกโกแลต', 'ช็อกโกเล็ต' => 'ช็อกโกแลต',
        'ช็อกฯ' => 'ช็อกโกแลต', 'ช็อกโก ' => 'ช็อกโกแลต ', 'สตรอว์เบอร์รี่' => 'สตรอเบอรี', 'สตรอว์เบอรี่' => 'สตรอเบอรี',
        'สตรอเบอร์รี่' => 'สตรอเบอรี', 'สตรอเบอร์รี' => 'สตรอเบอรี', 'สตรอเบอรี่' => 'สตรอเบอรี', 'สตอเบอรี่' => 'สตรอเบอรี',
        'บลูเบอร์รี่' => 'บลูเบอรี', 'บลูเบอร์รี' => 'บลูเบอรี', 'บลูเบอรี่' => 'บลูเบอรี', 'ราสเบอร์รี่' => 'ราสเบอรี', 'ราสพ์เบอรี่' => 'ราสเบอรี',
        'มิกซ์เบอร์รี่' => 'มิกซ์เบอรี', 'มิกซ์เบอรี่' => 'มิกซ์เบอรี', 'มิกซ์เบอร์' => 'มิกซ์เบอรี',
        'วานิลลา' => 'วานิลา', 'วนิลลา' => 'วานิลา', 'วนิลา' => 'วานิลา', 'แอ็ปเปิ้ล' => 'แอปเปิ้ล', 'แอปเปิล' => 'แอปเปิ้ล',
        'สัปปะรด' => 'สับปะรด', 'เก็กฮวย' => 'เก๊กฮวย', 'ไวท์มอล' => 'ไวท์มอลต์', 'ไวมอลต์' => 'ไวท์มอลต์', 'มอลต์ต์' => 'มอลต์',
        'หม่าล่า' => 'หมาล่า', 'ฮ็อท' => 'ฮอต', 'ฮอท' => 'ฮอต', 'ชิลลี่' => 'ชิลลี', 'ออริจินอล' => 'ออริจินัล',
        'คลาสสิก' => 'คลาสสิค', 'เมียงคำ' => 'เมี่ยงคำ', 'ดับเบิ้ลมินต์' => 'ดับเบิลมินต์', 'ดับเบิลมิ้น' => 'ดับเบิลมินต์',
        'ซีส' => 'ชีส', 'bbq' => 'บาร์บีคิว', 'ยูเอชที' => 'uht', 'โค้ก' => 'โคคาโคล่า', 'โคคา-โคล่า' => 'โคคาโคล่า', 'เป๊ปซี่-โคล่า' => 'เป๊ปซี่',
        'เต้าแก่น้อย' => 'เถ้าแก่น้อย', 'เต่าทองน้อย' => 'เถ้าแก่น้อย', 'กุ้งที่โมง' => 'กุ้งกี่โมง', 'หมึกที่โมง' => 'หมึกกี่โมง',
        'หมึกกี้โมง' => 'หมึกกี่โมง', 'ดูลิโกะ' => 'กูลิโกะ', 'ซันไบท์ ' => 'ซันไบทส์ ', 'ฟาร์มเฮ้าส์' => 'ฟาร์มเฮาส์',
        'คูลลิ่งเฟรช' => 'คูลลิ่ง', 'คลูลิ่ง' => 'คูลลิ่ง', 'ไนท์' => 'กลางคืน', 'มิลลิลิตร' => 'มล', 'กรัม' => 'ก',
    ];

    /** Words that name the same flavour. */
    private const SAME_FLAVOUR = [
        'ธรรมชาติ' => 'จืด', 'มะนาว' => 'เลมอน', 'ออริจินัล' => 'ต้นตำรับ', 'คลาสสิค' => 'ต้นตำรับ', 'ไนท์' => 'กลางคืน',
        'ปลาหมึก' => 'หมึก',
    ];

    /** Product types that contain a flavour word but are not a flavour ("ขาไก่" is a snack shape, not chicken flavour). */
    private const NOT_FLAVOUR = ['ขาไก่', 'น่องไก่', 'ไก่เสียบไม้', 'วัวแดง', 'ชาเขียวพร้อมดื่ม', 'ชาเขียว', 'ชาดำพร้อมดื่ม', 'ชาขาว', 'ไอซ์ที'];

    /** Words that say a receipt line was not read properly (placeholders, guesses). */
    private const UNCLEAR = '/\(\s*\?\s*\)|อ่านไม่ชัด|อ่านไม่ออก|ไม่ชัด\)|ลายมือ|ชื่อตามใบเสร็จ|^\(?สินค้า\s|\(สินค้า|^[\d\s.,]+$|\.\.\.|…/u';

    public static function unclear(string $name): bool
    {
        $name = trim($name);
        if ($name === '' || preg_match(self::UNCLEAR, $name)) {
            return true;
        }
        // Too few letters to identify a product (e.g. "อิชิตัน", "ดีมอล", "17").
        return mb_strlen(preg_replace('/[^\p{L}\p{M}]/u', '', $name)) < 4;
    }

    /** Removes the reader's notes ("(?)", "(ชื่ออ่านไม่ชัด)") so they never become part of a product name. */
    public static function stripNotes(string $name): string
    {
        $out = preg_replace('/\s*\((?:\s*\?\s*|[^()]*(?:อ่านไม่ชัด|อ่านไม่ออก|ไม่แน่ใจ)[^()]*)\)\s*/u', ' ', $name) ?? $name;
        return trim(preg_replace('/\s{2,}/u', ' ', $out) ?? $out);
    }

    /** Lower-cased, one spelling per word, without pack counts, sizes and punctuation. */
    public static function normalize(string $name): string
    {
        $s = ' ' . mb_strtolower(self::stripNotes($name)) . ' ';
        $s = str_replace(array_keys(self::SPELLINGS), array_values(self::SPELLINGS), $s);
        $s = preg_replace('/(?:x|×|\*)\s*\d+(?:\s*\+\s*\d+)?/u', ' ', $s) ?? $s;
        $s = preg_replace('/[\d.,\/]+\s*(?:มล|ml|ก|g|ซม|cm|ลิตร|ล|l|แผ่น|ชิ้น|ซอง|เม็ด|แท่ง)\.?/u', ' ', $s) ?? $s;
        $s = str_replace(['รส', 'กลิ่น', 'สูตร', 'ขนาด', 'ขวด', 'กระป๋อง', 'แพ็ค', 'แพค', 'ยกลัง', 'บรรจุ'], ' ', $s);
        $s = preg_replace('/[^\p{L}\p{M}\d]+/u', ' ', $s) ?? $s;
        return trim(preg_replace('/\s+/u', ' ', $s) ?? $s);
    }

    /** Sizes printed in a name, e.g. "180 มล." → ['180มล'], "16/14.5 ก." → ['16ก','14.5ก']. */
    public static function sizes(string $name): array
    {
        $out = [];
        $name = str_replace(['กรัม', 'มิลลิลิตร', 'ml', 'ML', 'g.'], ['ก', 'มล', 'มล', 'มล', 'ก'], $name);
        if (preg_match_all('/((?:\d+(?:\.\d+)?\s*\/\s*)*\d+(?:\.\d+)?)\s*(มล|ก|ซม|ลิตร|แผ่น)(?![\p{L}])/u', $name, $m, PREG_SET_ORDER)) {
            foreach ($m as $hit) {
                foreach (preg_split('/\s*\/\s*/', $hit[1]) as $n) {
                    $out[] = $hit[2] === 'ลิตร' ? ((float) $n * 1000) . 'มล' : ((float) $n) . $hit[2];
                }
            }
        }
        return array_values(array_unique($out));
    }

    /** The flavour/variant words found in a name. */
    public static function flavours(string $name): array
    {
        $s = str_replace(self::NOT_FLAVOUR, ' ', self::normalize($name));
        $found = [];
        foreach (self::FLAVOURS as $f) {
            if (mb_strpos($s, $f) !== false) {
                $found[self::SAME_FLAVOUR[$f] ?? $f] = true;
            }
        }
        // A longer word covers the shorter one inside it ("ไวท์ช็อก" is not also "ช็อกโกแลต" here).
        foreach (array_keys($found) as $a) {
            foreach (array_keys($found) as $b) {
                if ($a !== $b && mb_strpos($a, $b) !== false) {
                    unset($found[$b]);
                }
            }
        }
        return array_keys($found);
    }

    /** Why the receipt line does not look like the product, or null. */
    public static function conflict(string $receiptName, string $productName): ?string
    {
        $a = self::flavours($receiptName);
        $b = self::flavours($productName);
        if ($a && $b && !self::overlap($a, $b)) {
            return sprintf('รสในใบเสร็จ (%s) ไม่ตรงกับสินค้าที่จับคู่ (%s)', implode(', ', $a), implode(', ', $b));
        }
        $sa = self::sizes($receiptName);
        $sb = self::sizes($productName);
        if ($sa && $sb && !array_intersect($sa, $sb) && !self::nearSize($sa, $sb)) {
            return sprintf('ขนาดในใบเสร็จ (%s) ไม่ตรงกับสินค้าที่จับคู่ (%s)', implode(', ', $sa), implode(', ', $sb));
        }
        return null;
    }

    /** Whether two flavour lists share one (or one word contains the other, e.g. "ซุปเปอร์เลมอน" / "เลมอน"). */
    private static function overlap(array $a, array $b): bool
    {
        foreach ($a as $x) {
            foreach ($b as $y) {
                if (mb_strpos($x, $y) !== false || mb_strpos($y, $x) !== false) {
                    return true;
                }
            }
        }
        return false;
    }

    /** Sizes within 15% of each other in the same unit (a reformulated pack, e.g. 14 → 16 ก., 590 → 640 มล. "free 50"). */
    private static function nearSize(array $a, array $b): bool
    {
        foreach ($a as $x) {
            foreach ($b as $y) {
                $ux = preg_replace('/[\d.]/', '', $x);
                $uy = preg_replace('/[\d.]/', '', $y);
                $nx = (float) $x;
                $ny = (float) $y;
                if ($ux === $uy && $nx > 0 && $ny > 0 && max($nx, $ny) / min($nx, $ny) <= 1.15) {
                    return true;
                }
            }
        }
        return false;
    }

    /** 0..1: how alike two names are (character pairs of the normalised names, so Thai without spaces works). */
    public static function similarity(string $a, string $b): float
    {
        return self::dice(self::pairs(self::normalize($a)), self::pairs(self::normalize($b)));
    }

    /** Character pairs of a normalised name, for comparing one name with many. */
    public static function fingerprint(string $name): array
    {
        return self::pairs(self::normalize($name));
    }

    private static function dice(array $pa, array $pb): float
    {
        if (!$pa || !$pb) {
            return 0.0;
        }
        $common = 0;
        foreach ($pa as $p => $n) {
            if (isset($pb[$p])) {
                $common += min($n, $pb[$p]);
            }
        }
        return round(2 * $common / (array_sum($pa) + array_sum($pb)), 3);
    }

    private static function pairs(string $s): array
    {
        $s = str_replace(' ', '', $s);
        $chars = preg_split('//u', $s, -1, PREG_SPLIT_NO_EMPTY);
        $out = [];
        for ($i = 0; $i < count($chars) - 1; $i++) {
            $p = $chars[$i] . $chars[$i + 1];
            $out[$p] = ($out[$p] ?? 0) + 1;
        }
        return $out;
    }

    /**
     * Existing products that look like this line, best first: alike names without
     * a flavour or size conflict. @param array[] $products rows with id, name (and optional aliases: other wordings)
     * @return array[] each with similarity added
     */
    public static function candidates(string $name, array $products, float $min = 0.6, int $limit = 3): array
    {
        $mine = self::fingerprint($name);
        $out = [];
        foreach ($products as $p) {
            // Fingerprints may be prepared once for many lines ("_fp"); wordings of earlier receipts
            // that went to this product ("aliases") count as its names too.
            $prints = $p['_fp'] ?? array_map([self::class, 'fingerprint'], array_merge([(string) $p['name']], (array) ($p['aliases'] ?? [])));
            $score = 0.0;
            foreach ($prints as $fp) {
                $score = max($score, self::dice($mine, $fp));
            }
            if ($score >= $min && self::conflict($name, (string) $p['name']) === null) {
                $out[] = array_diff_key($p, ['aliases' => 0, '_fp' => 0]) + ['similarity' => $score];
            }
        }
        usort($out, fn ($x, $y) => $y['similarity'] <=> $x['similarity']);
        return array_slice($out, 0, $limit);
    }
}
