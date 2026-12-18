<?php

declare(strict_types=1);

namespace App\Services;

use App\Repositories\UserRepo;
use PDO;
use Psr\Http\Message\ResponseInterface;
use Slim\App;
use Slim\Psr7\Factory\ServerRequestFactory;
use Slim\Psr7\Factory\StreamFactory;
use Slim\Routing\RoutingResults;

/**
 * The tools Claude Desktop (or any MCP client) gets through McpController. Every tool that reads or
 * changes data does it by calling the system's own web API as the token's owner (the same endpoints,
 * permission checks, validation and audit log as the web pages), so Claude can do exactly what that
 * user can do on the web and nothing more. Read-only analysis tools of the in-app assistant (AiToolbox)
 * are offered as they are.
 */
class McpToolbox
{
    /** Endpoints a token never reaches: making or pairing more credentials, and switching the signed-in session. */
    private const BLOCKED = [
        '#^/my/api-tokens#', '#^/my/mobile-devices#', '#^/auth/(logout|role|qr|mobile-web)#',
        '#^/users/[0-9]+/impersonate#', '#^/mcp(/|$)#', '#^/(device|mobile)/#',
    ];
    /** Not for a signed-in user's programs: open endpoints and the apps' own APIs. */
    private const HIDDEN = ['#^/api/(device|mobile|app|portal|mcp)/#', '#^/api/mcp$#', '#^/api/auth/(login|methods|qr$|qr/status|mobile-web)#'];
    private const MAX_TEXT = 60000;
    private const MAX_IMAGE = 3 * 1048576;
    /** In-app assistant tools offered as-is (they only read). */
    private const ASSISTANT_TOOLS = ['get_dashboard_summary', 'search_consignors', 'get_consignor_passbook', 'search_products', 'analyze_product_sales', 'list_withdrawals', 'get_report'];

    private array $permissions;

    public function __construct(private App $app, private PDO $db, private array $user, private string $token, private ?string $ip)
    {
        $this->permissions = (new UserRepo($db))->permissionsFor($user['role']);
    }

    private function can(?string $perm): bool
    {
        return $perm === null || in_array($perm, $this->permissions, true);
    }

    public static function instructions(): string
    {
        return <<<TXT
        ระบบบริหารบัญชีร้านค้าสหการ (ระบบฝากขาย + ร้านค้าของวิทยาลัย): ขายหน้าร้าน (POS), ซื้อสินค้าเข้าร้าน, รับฝาก/คืนสินค้าผู้ฝากขาย,
        สมุดบัญชีและเบิกเงินผู้ฝากขาย, สต๊อกและตรวจนับ, สรุปบัญชีรายวัน/รายเดือน, รายงาน
        คุณทำงานในนามผู้ใช้ที่สร้างโทเคนนี้ และทำได้เท่ากับสิทธิ์ของผู้ใช้คนนั้นบนเว็บเท่านั้น ทุกการบันทึกถูกเก็บในประวัติการแก้ไขในชื่อผู้ใช้นั้น
        แนวทาง:
        - เริ่มด้วย whoami เพื่อดูชื่อ บทบาท และสิทธิ์ แล้วใช้ list_endpoints / describe_endpoint เพื่อหา API ที่ต้องการและดูว่ารับข้อมูลอะไร ก่อนใช้ api_get / api_write
        - อ่านข้อมูลให้ครบก่อนแก้ไข สรุปสิ่งที่จะบันทึกให้ผู้ใช้ตรวจ แล้วจึงบันทึก ห้ามเดาตัวเลขเงิน จำนวน หรือรหัส ถ้าไม่แน่ใจให้ถามผู้ใช้
        - จำนวนเงินเป็นบาท วันที่ใช้ ค.ศ. รูปแบบ YYYY-MM-DD เวลาเป็นเวลาประเทศไทย
        บันทึกการซื้อสินค้าเข้าร้านให้แม่นยำ:
        1) purchase_list ค้นเลขที่ใบเสร็จ/ชื่อร้าน ว่าเคยบันทึกใบนี้แล้วหรือยัง (กันบันทึกซ้ำ)
        2) purchase_find_products หาสินค้าเดิมของร้านทีละรายการ ถ้าตรงให้ใส่ product_id (สต๊อกจะเติมให้สินค้าตัวเดิม ไม่สร้างสินค้าซ้ำ) ถ้าเป็นสินค้าใหม่จริงใส่ new_product: true
        3) ระบุ pack_size เมื่อซื้อเป็นแพ็ค/ลัง (qty และ unit_cost เป็นต่อแพ็คตามใบเสร็จ ระบบเข้าสต๊อกและขายเป็นชิ้น) ใส่ pack_fixed: true เมื่อมั่นใจจำนวนชิ้นต่อแพ็ค
        4) purchase_preview ตรวจว่าแต่ละรายการจับคู่สินค้าใด ต้นทุนต่อชิ้นและราคาขายแนะนำเท่าไร และตรวจว่า ผลรวม line_total − discount = total ตามใบเสร็จ
           อ่าน warnings ของทุกรายการ (ชื่ออ่านไม่ชัด รส/ขนาดไม่ตรงกับสินค้าที่จับคู่ ต้นทุนต่อชิ้นต่างจากที่เคยซื้อ) และ candidates (สินค้าเดิมที่ชื่อคล้าย)
           ถ้ามี candidates ให้ตรวจว่าเป็นตัวเดียวกันหรือไม่ แล้วใส่ product_id หรือ new_product: true — ระบบจะไม่สร้างสินค้าใหม่ที่ชื่อคล้ายสินค้าเดิมมาก
           ห้ามบันทึกชื่อที่อ่านไม่ชัด เช่น "(สินค้า 20g X12)" หรือมี "(?)" เป็นสินค้าใหม่ ให้ถามผู้ใช้ก่อน
           ราคาขาย: สินค้าเดิมคงราคาขายปกติเดิมเสมอ (ช่อง price ของ preview) ห้ามใส่ change_price เว้นแต่ผู้ใช้สั่งเปลี่ยนราคาเอง
           ถ้ามี price_loss (ราคาขายต่ำกว่าต้นทุนต่อชิ้น) มักเป็นเพราะอ่านจำนวนหรือจำนวนชิ้นต่อแพ็คผิด ให้ตรวจกับใบเสร็จและถามผู้ใช้ก่อน
        5) แสดงสรุปให้ผู้ใช้ยืนยัน แล้วจึง purchase_create (ถ้าต้นทุนต่อชิ้นสูงผิดปกติ ระบบจะปฏิเสธจนกว่าจะแก้ pack_size และใส่ pack_fixed: true
           ถ้าราคาขายต่ำกว่าทุน ระบบจะปฏิเสธจนกว่าจะแก้ตัวเลข ตั้งราคาใหม่ (change_price) หรือผู้ใช้ยืนยัน confirm_loss: true)
        TXT;
    }

    /** MCP tool list for this user. */
    public function tools(): array
    {
        $ro = ['readOnlyHint' => true, 'openWorldHint' => false];
        $tools = [
            ['name' => 'whoami', 'title' => 'ผู้ใช้ของโทเคนนี้',
                'description' => 'ชื่อ บทบาท และรายการสิทธิ์ของผู้ใช้ที่ Claude ทำงานแทน (ทำได้เท่าที่สิทธิ์เหล่านี้อนุญาต)',
                'inputSchema' => ['type' => 'object', 'properties' => new \stdClass()], 'annotations' => $ro],
            ['name' => 'list_endpoints', 'title' => 'รายการ API ที่ใช้ได้',
                'description' => 'รายการ API ของระบบที่ผู้ใช้นี้ใช้ได้ (เมธอด, path, ตัวควบคุม และสิทธิ์ที่ต้องมี) ค้นด้วยคำ เช่น purchases, sales, stock, consignors, withdraw, closing, reports',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'search' => ['type' => 'string', 'description' => 'คำค้นใน path หรือชื่อตัวควบคุม (ไม่ใส่ = ทั้งหมด)'],
                ]], 'annotations' => $ro],
            ['name' => 'describe_endpoint', 'title' => 'ดูรายละเอียด API',
                'description' => 'โค้ดของตัวควบคุมที่รับ API นี้ เพื่อดูว่ารับพารามิเตอร์/ข้อมูลอะไร ตรวจอะไร และตอบกลับรูปแบบใด ใช้ก่อนเรียก api_write ที่ยังไม่เคยใช้',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'method' => ['type' => 'string', 'enum' => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']],
                    'path' => ['type' => 'string', 'description' => 'เช่น /purchases/12 หรือ /sales'],
                ], 'required' => ['method', 'path']], 'annotations' => $ro],
            ['name' => 'api_get', 'title' => 'อ่านข้อมูลจาก API',
                'description' => 'เรียก API แบบ GET (อ่านอย่างเดียว) ของระบบในนามผู้ใช้ เช่น path "/purchases" query {"q":"แม็คโคร","range":"month"}',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'path' => ['type' => 'string', 'description' => 'path ของ API ไม่ต้องมี /api นำหน้า เช่น /dashboard, /purchases/12'],
                    'query' => ['type' => 'object', 'description' => 'พารามิเตอร์ใน query string', 'additionalProperties' => true],
                ], 'required' => ['path']], 'annotations' => $ro],
            ['name' => 'api_write', 'title' => 'บันทึก/แก้ไขข้อมูลผ่าน API',
                'description' => 'เรียก API ที่บันทึก แก้ไข ยกเลิก หรือลบข้อมูล (POST/PUT/PATCH/DELETE) ในนามผู้ใช้ ระบบตรวจสิทธิ์และความถูกต้องเหมือนบนเว็บ และเก็บประวัติการแก้ไข สรุปให้ผู้ใช้ยืนยันก่อนเรียกทุกครั้ง',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'method' => ['type' => 'string', 'enum' => ['POST', 'PUT', 'PATCH', 'DELETE']],
                    'path' => ['type' => 'string'],
                    'body' => ['type' => 'object', 'description' => 'ข้อมูล JSON ที่ส่ง', 'additionalProperties' => true],
                    'query' => ['type' => 'object', 'additionalProperties' => true],
                ], 'required' => ['method', 'path']],
                'annotations' => ['readOnlyHint' => false, 'destructiveHint' => true, 'idempotentHint' => false, 'openWorldHint' => false]],
        ];

        if ($this->can('purchase.create')) {
            array_push($tools, ...$this->purchaseTools($ro));
        }

        $assistant = new AiToolbox($this->db, $this->user, $this->ip);
        foreach ($assistant->schemas() as $s) {
            $f = $s['function'];
            if (in_array($f['name'], self::ASSISTANT_TOOLS, true)) {
                $schema = $f['parameters'];
                if (empty($schema['properties'])) {
                    $schema['properties'] = new \stdClass();
                }
                $tools[] = ['name' => $f['name'], 'description' => $f['description'], 'inputSchema' => $schema, 'annotations' => $ro];
            }
        }
        return $tools;
    }

    private function purchaseTools(array $ro): array
    {
        $item = [
            'type' => 'object',
            'properties' => [
                'name' => ['type' => 'string', 'description' => 'ชื่อสินค้าเต็มตามที่พิมพ์ในใบเสร็จ'],
                'product_id' => ['type' => 'integer', 'description' => 'id สินค้าเดิมของร้านจาก purchase_find_products (แนะนำให้ใส่ทุกครั้งที่ตรง เพื่อเติมสต๊อกตัวเดิม)'],
                'new_product' => ['type' => 'boolean', 'description' => 'true = เป็นสินค้าใหม่จริง ไม่จับคู่กับสินค้าเดิม'],
                'product_name' => ['type' => 'string', 'description' => 'ชื่อสำหรับขายแยกชิ้น (ตัดส่วนบอกจำนวนในแพ็คออก) ใช้เมื่อสร้างสินค้าใหม่'],
                'barcode' => ['type' => 'string', 'description' => 'บาร์โค้ดที่พิมพ์ในใบเสร็จ ถ้าไม่มีใช้ "รหัสสินค้า" ของร้านผู้ขาย ห้ามใช้ลำดับ จำนวน หรือเลขภาษี'],
                'item_type' => ['type' => 'string', 'enum' => ['stock', 'supply'], 'description' => 'stock = ซื้อมาขาย (ค่าเริ่มต้น), supply = ซื้อมาใช้ในกิจการ ไม่เข้าสต๊อก ใส่เฉพาะเมื่อผู้ใช้บอก'],
                'qty' => ['type' => 'integer', 'description' => 'จำนวนตามใบเสร็จ (เช่น จำนวนแพ็ค)'],
                'pack_size' => ['type' => 'integer', 'description' => 'จำนวนชิ้นใน 1 แพ็ค/ลัง (ไม่ใช่แพ็ค = 1)'],
                'pack_fixed' => ['type' => 'boolean', 'description' => 'true = ใช้ pack_size ตามที่ระบุ ไม่ให้ระบบเดาจากชื่อ'],
                'unit_cost' => ['type' => 'number', 'description' => 'ราคาทุนต่อหน่วยตามใบเสร็จ (ต่อแพ็ค) หลังหักส่วนลดรายการ'],
                'line_total' => ['type' => 'number', 'description' => 'ยอดรวมของบรรทัดตามใบเสร็จ'],
                'sale_price' => ['type' => 'number', 'description' => 'ราคาขายต่อชิ้น ใช้กับสินค้าใหม่ (ไม่ใส่ = ราคาแนะนำจากต้นทุน) สินค้าเดิมใช้ราคาขายปกติเดิมเสมอ ไม่เปลี่ยนตามค่านี้ เว้นแต่ใส่ change_price'],
                'change_price' => ['type' => 'boolean', 'description' => 'true = ผู้ใช้สั่งให้เปลี่ยนราคาขายของสินค้าเดิมเป็น sale_price (ใส่เฉพาะเมื่อผู้ใช้บอกเองเท่านั้น)'],
                'confirm_loss' => ['type' => 'boolean', 'description' => 'true = ผู้ใช้ตรวจแล้วยืนยันขายราคาที่ต่ำกว่าต้นทุนต่อชิ้น (ดู price_loss จาก purchase_preview)'],
                'promo' => ['type' => 'boolean', 'description' => 'true = ขายราคาโปรโมชันของผู้ผลิตรอบนี้ (sale_price คือราคาโปร)'],
                'regular_price' => ['type' => 'number', 'description' => 'ราคาปกติต่อชิ้นเมื่อ promo = true'],
            ],
            'required' => ['name', 'qty', 'unit_cost'],
        ];
        return [
            ['name' => 'purchase_list', 'title' => 'ค้นใบซื้อสินค้า',
                'description' => 'ค้นใบซื้อสินค้าเข้าร้านด้วยเลขที่เอกสาร ชื่อร้าน เลขที่ใบเสร็จ หรือชื่อสินค้า ใช้ตรวจว่าใบเสร็จเคยบันทึกแล้วหรือยัง',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'q' => ['type' => 'string'],
                    'status' => ['type' => 'string', 'enum' => ['', 'draft', 'ordered', 'active', 'cancelled'], 'description' => 'ว่าง = ทุกสถานะยกเว้นยกเลิก'],
                    'range' => ['type' => 'string', 'enum' => ['all', 'today', 'week', 'month', 'year', 'custom']],
                    'from' => ['type' => 'string', 'description' => 'YYYY-MM-DD (range = custom)'],
                    'to' => ['type' => 'string'],
                    'page' => ['type' => 'integer'], 'per' => ['type' => 'integer', 'description' => 'สูงสุด 100'],
                ]], 'annotations' => $ro],
            ['name' => 'purchase_get', 'title' => 'ดูใบซื้อสินค้า',
                'description' => 'รายละเอียดใบซื้อสินค้า รายการ ราคาทุน สต๊อกที่เติม และประวัติการแก้ไข',
                'inputSchema' => ['type' => 'object', 'properties' => ['id' => ['type' => 'integer']], 'required' => ['id']], 'annotations' => $ro],
            ['name' => 'purchase_find_products', 'title' => 'หาสินค้าของร้านเพื่อจับคู่',
                'description' => 'ค้นสินค้าของร้าน (ไม่ใช่ฝากขาย) ด้วยชื่อหรือบาร์โค้ด ได้ id สต๊อก ต้นทุน ราคาขาย และบาร์โค้ดแพ็ค เพื่อใส่ product_id ในรายการซื้อ ชื่อภาษาไทยลองคำสั้นลงถ้าไม่พบ',
                'inputSchema' => ['type' => 'object', 'properties' => ['q' => ['type' => 'string']], 'required' => ['q']], 'annotations' => $ro],
            ['name' => 'purchase_preview', 'title' => 'ตรวจรายการซื้อก่อนบันทึก',
                'description' => 'ไม่บันทึกข้อมูล: บอกว่าแต่ละรายการจะจับคู่กับสินค้าใด (match) จำนวนชิ้นที่เข้าสต๊อก ต้นทุนต่อชิ้น ราคาขายที่จะใช้ (price) และคำเตือนขาดทุน (price_loss) ใช้ตรวจก่อน purchase_create',
                'inputSchema' => ['type' => 'object', 'properties' => ['items' => ['type' => 'array', 'items' => $item]], 'required' => ['items']], 'annotations' => $ro],
            ['name' => 'purchase_create', 'title' => 'บันทึกใบซื้อสินค้าเข้าร้าน',
                'description' => 'บันทึกใบซื้อสินค้าเข้าร้าน (สินค้าของร้านเอง) เติมสต๊อกและต้นทุนทันที หรือบันทึกเป็นใบสั่งซื้อ (order) ที่รอของมาส่ง ตรวจด้วย purchase_list และ purchase_preview และให้ผู้ใช้ยืนยันก่อน ถ้ามีใบที่เลขที่ใบเสร็จเดียวกันอยู่แล้วจะไม่บันทึก เว้นแต่ allow_duplicate = true',
                'inputSchema' => ['type' => 'object', 'properties' => [
                    'supplier_name' => ['type' => 'string', 'description' => 'ชื่อร้าน/บริษัทที่ซื้อ'],
                    'supplier_tax_id' => ['type' => 'string'],
                    'receipt_no' => ['type' => 'string', 'description' => 'เลขที่ใบเสร็จ/ใบกำกับภาษี'],
                    'receipt_date' => ['type' => 'string', 'description' => 'YYYY-MM-DD (ค.ศ.)'],
                    'items' => ['type' => 'array', 'items' => $item, 'minItems' => 1],
                    'discount' => ['type' => 'number', 'description' => 'ส่วนลดท้ายบิล'],
                    'vat' => ['type' => 'number'],
                    'total' => ['type' => 'number', 'description' => 'ยอดสุทธิที่พิมพ์ในใบเสร็จ'],
                    'note' => ['type' => 'string'],
                    'funding' => ['type' => 'string', 'enum' => ['capital', 'profit', 'stock'], 'description' => 'capital = เงินลงทุน (ค่าเริ่มต้น), profit = เงินกำไร, stock = สินค้าคงค้างที่อยู่ในร้านแล้ว (เฉพาะผู้ดูแลระบบ)'],
                    'buyer_id' => ['type' => 'integer', 'description' => 'id ผู้ซื้อ (ดูจาก api_get /purchases ช่อง buyers)'],
                    'from_drawer' => ['type' => 'boolean', 'description' => 'จ่ายจากเงินในลิ้นชักของวันนั้น (เฉพาะผู้ดูแลระบบ)'],
                    'order' => ['type' => 'boolean', 'description' => 'true = ใบสั่งซื้อ ของยังไม่มา ยังไม่เข้าสต๊อก'],
                    'draft' => ['type' => 'boolean', 'description' => 'ใช้กับ order: ร่าง ยังไม่ได้ส่งให้ผู้ขาย'],
                    'allow_duplicate' => ['type' => 'boolean'],
                ], 'required' => ['supplier_name', 'items']],
                'annotations' => ['readOnlyHint' => false, 'destructiveHint' => false, 'idempotentHint' => false, 'openWorldHint' => false]],
        ];
    }

    /** @return array{content:array, isError?:bool, structuredContent?:array} */
    public function call(string $name, array $args): array
    {
        try {
            return match ($name) {
                'whoami' => $this->result($this->whoami()),
                'list_endpoints' => $this->result($this->endpoints((string) ($args['search'] ?? ''))),
                'describe_endpoint' => $this->describe(strtoupper((string) ($args['method'] ?? 'GET')), (string) ($args['path'] ?? '')),
                'api_get' => $this->request('GET', (string) ($args['path'] ?? ''), (array) ($args['query'] ?? []), null),
                'api_write' => $this->write($args),
                'purchase_list' => $this->request('GET', '/purchases', array_filter(
                    array_intersect_key($args, array_flip(['q', 'status', 'range', 'from', 'to', 'page', 'per'])), fn ($v) => $v !== null && $v !== ''
                ) + ['per' => 20], null),
                'purchase_get' => $this->request('GET', '/purchases/' . (int) ($args['id'] ?? 0), [], null),
                'purchase_find_products' => $this->request('GET', '/purchases/products', ['q' => (string) ($args['q'] ?? '')], null),
                'purchase_preview' => $this->request('POST', '/purchases/preview', [], ['items' => array_values((array) ($args['items'] ?? []))]),
                'purchase_create' => $this->createPurchase($args),
                default => in_array($name, self::ASSISTANT_TOOLS, true)
                    ? $this->result((new AiToolbox($this->db, $this->user, $this->ip))->execute($name, $args))
                    : $this->fail("ไม่รู้จักเครื่องมือ {$name}"),
            };
        } catch (\InvalidArgumentException $e) {
            return $this->fail($e->getMessage());
        }
    }

    private function whoami(): array
    {
        return [
            'id' => (int) $this->user['id'],
            'full_name' => $this->user['full_name'] ?? null,
            'username' => $this->user['username'] ?? null,
            'role' => $this->user['role'],
            'roles' => $this->user['roles'] ?? [$this->user['role']],
            'permissions' => $this->permissions,
            'note' => 'ทำงานด้วยบทบาท "' . $this->user['role'] . '" ที่เลือกไว้ตอนสร้างโทเคน' . ($this->user['role'] === 'executive' ? ' (ผู้บริหาร: อ่านอย่างเดียว)' : ''),
        ];
    }

    private function write(array $args): array
    {
        $method = strtoupper((string) ($args['method'] ?? ''));
        if (!in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true)) {
            return $this->fail('method ต้องเป็น POST, PUT, PATCH หรือ DELETE (อ่านข้อมูลใช้ api_get)');
        }
        $body = $args['body'] ?? [];
        return $this->request($method, (string) ($args['path'] ?? ''), (array) ($args['query'] ?? []), is_array($body) ? $body : []);
    }

    private function createPurchase(array $args): array
    {
        $receiptNo = trim((string) ($args['receipt_no'] ?? ''));
        if ($receiptNo !== '' && empty($args['allow_duplicate'])) {
            $found = $this->dispatch('GET', '/purchases', ['q' => $receiptNo, 'per' => 20], null);
            $rows = json_decode((string) $found->getBody(), true)['data'] ?? [];
            $same = array_values(array_filter($rows, fn ($r) => mb_strtolower(trim((string) ($r['receipt_no'] ?? ''))) === mb_strtolower($receiptNo)));
            if ($same) {
                return $this->fail('มีใบซื้อเลขที่ใบเสร็จ ' . $receiptNo . ' อยู่แล้ว: ' . implode(', ', array_map(
                    fn ($r) => ($r['doc_no'] ?? '#' . $r['id']) . ' (' . ($r['supplier_name'] ?? '') . ', ' . ($r['total'] ?? '') . ' บาท, สถานะ ' . ($r['status'] ?? '') . ')', $same
                )) . ' — ถ้าเป็นใบคนละใบจริง ให้ผู้ใช้ยืนยันแล้วส่ง allow_duplicate: true');
            }
        }
        $header = array_intersect_key($args, array_flip(['supplier_name', 'supplier_tax_id', 'receipt_no', 'receipt_date', 'discount', 'vat', 'total', 'note', 'funding', 'buyer_id']));
        if (array_key_exists('from_drawer', $args)) {
            $header['from_drawer'] = !empty($args['from_drawer']) ? '1' : '0';
        }
        $body = ['header' => $header, 'items' => array_values((array) ($args['items'] ?? [])), 'source' => 'ai'];
        if (!empty($args['order'])) {
            $body['order'] = true;
            $body['draft'] = !empty($args['draft']);
        }
        return $this->request('POST', '/purchases', [], $body);
    }

    /** The API path under /api, checked: no full URLs, no climbing out, nothing blocked. */
    private function cleanPath(string $path): string
    {
        $path = trim($path);
        if (preg_match('#^[a-z]+://#i', $path) || str_contains($path, '..') || str_contains($path, '?') || str_contains($path, '#')) {
            throw new \InvalidArgumentException('path ต้องเป็น path ของ API เท่านั้น (เช่น /purchases/12) ส่ง query แยกในช่อง query');
        }
        $path = '/' . ltrim($path, '/');
        $path = preg_replace('#^/api(/|$)#', '/', $path);
        $path = '/' . ltrim($path, '/');
        foreach (self::BLOCKED as $re) {
            if (preg_match($re, $path)) {
                throw new \InvalidArgumentException('API นี้ใช้ผ่านการเชื่อมต่อ Claude ไม่ได้ (สร้างโทเคน จับคู่อุปกรณ์ หรือสลับการเข้าสู่ระบบ ต้องทำบนเว็บเอง)');
            }
        }
        return $path;
    }

    private function request(string $method, string $path, array $query, ?array $body): array
    {
        $response = $this->dispatch($method, $this->cleanPath($path), $query, $body);
        return $this->fromResponse($response);
    }

    /** Runs one API request through the app as the token's owner (all its middleware: auth, permissions, read-only role). */
    private function dispatch(string $method, string $path, array $query, ?array $body): ResponseInterface
    {
        $uri = $this->app->getBasePath() . '/api' . $path . ($query ? '?' . http_build_query($query) : '');
        $request = (new ServerRequestFactory())->createServerRequest($method, $uri, ['REMOTE_ADDR' => $this->ip, 'REQUEST_TIME_FLOAT' => microtime(true)])
            ->withQueryParams($query)
            ->withHeader('Authorization', 'Bearer ' . $this->token)
            ->withHeader('Accept', 'application/json')
            ->withHeader('X-Mcp-Client', 'mcp');
        if ($body !== null) {
            $json = json_encode($body, JSON_UNESCAPED_UNICODE);
            $request = $request->withHeader('Content-Type', 'application/json')
                ->withBody((new StreamFactory())->createStream((string) $json))
                ->withParsedBody($body);
        }
        return $this->app->handle($request);
    }

    private function fromResponse(ResponseInterface $response): array
    {
        $status = $response->getStatusCode();
        $type = strtolower($response->getHeaderLine('Content-Type'));
        $raw = (string) $response->getBody();
        $error = $status >= 400;
        if (str_starts_with($type, 'text/html')) {
            return $this->fail('ไม่พบ API นี้ (ดูรายการด้วย list_endpoints)');
        }
        if (str_starts_with($type, 'image/') && strlen($raw) <= self::MAX_IMAGE) {
            return ['content' => [['type' => 'image', 'data' => base64_encode($raw), 'mimeType' => explode(';', $type)[0]]]];
        }
        if (str_contains($type, 'json')) {
            $data = json_decode($raw, true);
            $text = "HTTP {$status}\n" . $this->clip(json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) ?: $raw);
            return ['content' => [['type' => 'text', 'text' => $text]]] + ($error ? ['isError' => true] : []);
        }
        if ($type === '' || str_starts_with($type, 'text/') || str_contains($type, 'csv')) {
            return ['content' => [['type' => 'text', 'text' => "HTTP {$status} ({$type})\n" . $this->clip($raw)]]] + ($error ? ['isError' => true] : []);
        }
        return ['content' => [['type' => 'text', 'text' => "HTTP {$status}: ไฟล์ {$type} ขนาด " . number_format(strlen($raw)) . ' ไบต์ (ส่งผ่านการเชื่อมต่อนี้ไม่ได้ ให้ผู้ใช้เปิด/ดาวน์โหลดบนเว็บ)']]] + ($error ? ['isError' => true] : []);
    }

    private function clip(string $text): string
    {
        if (strlen($text) <= self::MAX_TEXT) {
            return $text;
        }
        return mb_strcut($text, 0, self::MAX_TEXT) . "\n…(ตัดเหลือ " . number_format(self::MAX_TEXT) . ' ไบต์ จาก ' . number_format(strlen($text)) . ' ไบต์ ให้ขอทีละหน้าหรือกรองให้แคบลง เช่น page/per/q/from/to)';
    }

    private function result(mixed $data): array
    {
        $error = is_array($data) && isset($data['error']) && count($data) === 1;
        return ['content' => [['type' => 'text', 'text' => $this->clip((string) json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT))]]]
            + ($error ? ['isError' => true] : []);
    }

    private function fail(string $message): array
    {
        return ['content' => [['type' => 'text', 'text' => $message]], 'isError' => true];
    }

    // ---- The API catalogue ----

    private function endpoints(string $search): array
    {
        $perms = self::routePermissions();
        $search = mb_strtolower(trim($search));
        $out = [];
        foreach ($this->app->getRouteCollector()->getRoutes() as $route) {
            $pattern = $route->getPattern();
            if (!str_starts_with($pattern, '/api/') || $this->hidden($pattern)) {
                continue;
            }
            $callable = $route->getCallable();
            $handler = is_array($callable) && is_string($callable[0] ?? null) ? substr(strrchr('\\' . $callable[0], '\\'), 1) . '::' . $callable[1] : 'closure';
            foreach ($route->getMethods() as $method) {
                $perm = $perms["{$method} {$pattern}"] ?? null;
                if (!$this->can($perm)) {
                    continue;
                }
                $path = substr($pattern, 4);
                if ($this->isBlocked($path)) {
                    continue;
                }
                $line = "{$method} {$path} → {$handler}" . ($perm ? " [{$perm}]" : '');
                if ($search !== '' && !str_contains(mb_strtolower($line), $search)) {
                    continue;
                }
                $out[] = $line;
            }
        }
        return [
            'count' => count($out),
            'note' => 'path ไม่ต้องมี /api นำหน้า ([สิทธิ์] = สิทธิ์ที่ต้องมี บางรายการตรวจสิทธิ์เพิ่มในตัวควบคุม) {id:[0-9]+} = ใส่ตัวเลข ใช้ describe_endpoint ดูข้อมูลที่รับ',
            'endpoints' => $out,
        ];
    }

    private function hidden(string $pattern): bool
    {
        foreach (self::HIDDEN as $re) {
            if (preg_match($re, $pattern)) {
                return true;
            }
        }
        return false;
    }

    private function isBlocked(string $path): bool
    {
        foreach (self::BLOCKED as $re) {
            if (preg_match($re, $path)) {
                return true;
            }
        }
        return false;
    }

    private function describe(string $method, string $path): array
    {
        $path = $this->cleanPath($path);
        $results = $this->app->getRouteResolver()->computeRoutingResults($this->app->getBasePath() . '/api' . $path, $method);
        if ($results->getRouteStatus() !== RoutingResults::FOUND) {
            $allowed = $results->getRouteStatus() === RoutingResults::METHOD_NOT_ALLOWED ? ' (เมธอดที่ใช้ได้: ' . implode(', ', $results->getAllowedMethods()) . ')' : '';
            return $this->fail("ไม่พบ API {$method} {$path}{$allowed}");
        }
        $route = $this->app->getRouteResolver()->resolveRoute((string) $results->getRouteIdentifier());
        $pattern = $route->getPattern();
        if ($this->hidden($pattern)) {
            return $this->fail("ไม่พบ API {$method} {$path}");
        }
        $perm = self::routePermissions()["{$method} {$pattern}"] ?? null;
        $callable = $route->getCallable();
        $out = "{$method} " . substr($pattern, 4) . ($perm ? "\nสิทธิ์ที่ต้องมี: {$perm}" . ($this->can($perm) ? ' (มี)' : ' (ผู้ใช้นี้ไม่มี)') : '')
            . "\nพารามิเตอร์ใน path: " . json_encode($results->getRouteArguments(), JSON_UNESCAPED_UNICODE) . "\n";
        if (is_array($callable) && is_string($callable[0] ?? null) && method_exists($callable[0], $callable[1])) {
            $ref = new \ReflectionMethod($callable[0], $callable[1]);
            $lines = file((string) $ref->getFileName());
            $start = $ref->getStartLine();
            $doc = $ref->getDocComment();
            $code = implode('', array_slice($lines, $start - 1, min(220, $ref->getEndLine() - $start + 1)));
            $out .= "ตัวควบคุม: {$ref->class}::{$ref->name}\n"
                . "(ข้อมูล body อ่านจาก getParsedBody(), query จาก getQueryParams(), ผู้ใช้จาก getAttribute('user'))\n\n"
                . ($doc ? $doc . "\n" : '') . $code;
        }
        return ['content' => [['type' => 'text', 'text' => $this->clip($out)]]];
    }

    /**
     * "METHOD /api/pattern" => the RoleGuard permission written next to it in public/index.php,
     * read from the route table itself so it never falls out of step.
     */
    private static function routePermissions(): array
    {
        static $map = null;
        if ($map !== null) {
            return $map;
        }
        $map = [];
        $src = (string) @file_get_contents(dirname(__DIR__, 2) . '/public/index.php');
        $start = strpos($src, "\$app->group('/api', function");
        if ($start === false) {
            return $map;
        }
        $src = substr($src, $start);
        $parts = preg_split('/(?=\$group->(?:get|post|put|patch|delete)\()/', $src) ?: [];
        foreach ($parts as $part) {
            if (preg_match('/^\$group->(get|post|put|patch|delete)\(\s*([\'"])(.+?)\2/', $part, $m)) {
                $stmt = substr($part, 0, (int) (strpos($part, ';') ?: strlen($part)));
                if (preg_match("/RoleGuard\\('([^']+)'\\)/", $stmt, $g)) {
                    $map[strtoupper($m[1]) . ' /api' . $m[3]] = $g[1];
                }
            }
        }
        return $map;
    }
}
