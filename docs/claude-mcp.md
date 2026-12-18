# เชื่อมต่อ Claude Desktop (MCP)

ให้ Claude ทำงานในระบบแทนผู้ใช้ ด้วยสิทธิ์ของผู้ใช้คนนั้นเท่านั้น (ต้องรัน migration 0094)

## สร้างโทเคน
เมนู ระบบ → **เชื่อมต่อ Claude (MCP)** → สร้างโทเคน (เลือกบทบาทได้ถ้าบัญชีมีหลายบทบาท, กำหนดอายุได้)
ระบบแสดงโทเคนครั้งเดียว เก็บเฉพาะ SHA-256 ยกเลิกได้ทุกเมื่อ ผู้ดูแลระบบเห็นและยกเลิกโทเคนของทุกคนได้

## ตั้งค่าใน Claude Desktop
1. **Custom connector** (Settings → Connectors → Add custom connector): URL `https://<เซิร์ฟเวอร์>/api/mcp/<โทเคน>`
   Claude เชื่อมต่อจากอินเทอร์เน็ต เซิร์ฟเวอร์ต้องเข้าถึงได้จากภายนอกด้วย https
2. **claude_desktop_config.json** (ใช้ใน LAN ได้ ต้องมี Node.js):
   ```json
   { "mcpServers": { "rvc-coac": {
       "command": "npx",
       "args": ["-y", "mcp-remote", "https://<เซิร์ฟเวอร์>/api/mcp", "--header", "Authorization:${AUTH_HEADER}"],
       "env": { "AUTH_HEADER": "Bearer <โทเคน>" } } } }
   ```

## การทำงาน
- `POST /api/mcp` (Streamable HTTP, JSON-RPC แบบ stateless ไม่มี SSE) — `src/Controllers/McpController.php`
- เครื่องมือ (`src/Services/McpToolbox.php`) เรียก API ของระบบเองผ่าน `$app->handle()` ในนามเจ้าของโทเคน
  จึงผ่าน AuthMiddleware, RoleGuard, ReadOnlyGuard (ผู้บริหารอ่านอย่างเดียว), การตรวจข้อมูล และบันทึกประวัติการแก้ไขเหมือนบนเว็บ
- เครื่องมือ: `whoami`, `list_endpoints`, `describe_endpoint` (แสดงโค้ดตัวควบคุมเพื่อดูข้อมูลที่รับ), `api_get`, `api_write`,
  งานซื้อสินค้า `purchase_list` / `purchase_get` / `purchase_find_products` / `purchase_preview` / `purchase_create`
  (กันบันทึกเลขที่ใบเสร็จซ้ำ) และเครื่องมืออ่านข้อมูลของผู้ช่วย AI ในระบบ (แดชบอร์ด รายงาน วิเคราะห์ยอดขาย ฯลฯ)
- โทเคนใช้กับ API ปกติได้ด้วย: `Authorization: Bearer rvc_…` หรือ `X-Api-Token: rvc_…` (ไม่มี session/CSRF)
- โทเคนสร้างโทเคน จับคู่อุปกรณ์ อนุมัติ QR login หรือสวมสิทธิ์ผู้ใช้อื่นไม่ได้
