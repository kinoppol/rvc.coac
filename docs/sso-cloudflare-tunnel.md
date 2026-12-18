# ปรับระบบให้เชื่อม SSO (RVC-ONE) ผ่าน Cloudflare tunnel

เอกสารนี้สำหรับผู้ดูแลระบบอื่นที่ใช้ SSO ของ RVC-ONE (`workspace.rvc.ac.th/oa`) แล้วเข้าสู่ระบบไม่ได้หลัง RVC-ONE ย้ายไปอยู่หลัง Cloudflare tunnel
อ้างอิงจากการแก้ระบบ COAC (คอมมิต `9374ff7`)

---

## 1. เกิดอะไรขึ้น

RVC-ONE ย้ายไปให้บริการผ่าน Cloudflare tunnel ตอนนี้ Cloudflare รับเฉพาะ **https**
ถ้าเรียกด้วย `http://` จะได้คำตอบ **`301 Moved Permanently`** ไปที่ `https://` แทนข้อมูล JSON

| การเรียก | ก่อนย้าย | หลังย้าย |
|---|---|---|
| `http://workspace.rvc.ac.th/oa/...` | ได้ JSON | ได้ `301` ไป `https://...` (ไม่มี JSON) |
| `https://workspace.rvc.ac.th/oa/...` | — | ได้ JSON ตามปกติ |

ฝั่งเบราว์เซอร์ (ตอนพาผู้ใช้ไปหน้า login) มักยังใช้ได้ เพราะเบราว์เซอร์ตาม redirect เองอัตโนมัติ
แต่ **การเรียกจากเซิร์ฟเวอร์ไปเซิร์ฟเวอร์** (`verify_token`, `users` API) จะพัง

### อาการที่พบ

- กด "เข้าสู่ระบบด้วย RVC-ONE" แล้วกลับมาที่ระบบ ขึ้นว่า **ติดต่อ RVC-ONE ไม่ได้** / ตรวจสอบ token ไม่ผ่าน / response ไม่ใช่ JSON
- ใน log เห็น HTTP status `301` (หรือ `302`, `308`) จาก `verify_token.php`
- การดึงรายชื่อผู้ใช้ (sync ผ่าน `users.php`) ล้มเหลวด้วยสาเหตุเดียวกัน

### ทำไมเปิด "ตาม redirect อัตโนมัติ" อย่างเดียวไม่พอ

ถ้าแก้ด้วยการเปิด `CURLOPT_FOLLOWLOCATION` (หรือเทียบเท่าในภาษาอื่น) อาจยังพังอยู่ เพราะ

- เมื่อเจอ `301`/`302` ไลบรารี HTTP ส่วนใหญ่ (รวมถึง curl) จะ **เปลี่ยน `POST` เป็น `GET` และทิ้ง body**
  → `verify_token.php` ไม่ได้รับ `token_id` / `token_key` / `client_id`
- บางไลบรารีจะทิ้ง header `Authorization` (HTTP Basic ของ `client_id:client_secret`) เมื่อถูก redirect

**วิธีที่ถูกคือเปลี่ยน URL เป็น `https://` ตรง ๆ** (ข้อ 2.1) ส่วนการตาม redirect เป็นเพียงตาข่ายกันพลาด (ข้อ 2.2)

---

## 2. สิ่งที่ต้องแก้

### 2.1 เปลี่ยน URL ของ RVC-ONE ทั้งหมดเป็น https (จำเป็น)

ค้นหาทุกที่ที่มี `http://workspace.rvc.ac.th` ทั้งในโค้ด ไฟล์ config ไฟล์ `.env` และค่าที่เก็บในฐานข้อมูล/หน้าตั้งค่า

```text
authorize_url : https://workspace.rvc.ac.th/oa/index.php
verify_url    : https://workspace.rvc.ac.th/oa/api/verify_token.php
users_url     : https://workspace.rvc.ac.th/oa/api/users.php
```

คำสั่งช่วยค้นหาในโปรเจกต์:

```powershell
git grep -n "http://workspace.rvc.ac.th"
```

> อย่าลืมค่า override ที่อาจตั้งไว้นอกโค้ด เช่น `config.php` บนเซิร์ฟเวอร์จริง ตัวแปร environment หรือตาราง settings — แก้แค่ค่า default ในโค้ดอาจไม่มีผล

### 2.2 (แนะนำ) ตาม redirect http → https อย่างปลอดภัย

กันกรณีมีค่า `http://` หลงเหลือที่ใดที่หนึ่ง ให้ทำแบบเดียวกับ COAC:

- ตามเฉพาะ redirect `301/302/307/308` ที่ **host เดิม** และเปลี่ยนแค่ `http` → `https`
- ส่งคำขอใหม่ไปที่ URL https **ด้วย method, body และ Basic auth เดิม** (ไม่ใช้ `CURLOPT_FOLLOWLOCATION`)
- ตามแค่ **ครั้งเดียว** และ **ไม่ตาม** redirect ไป host อื่น (ป้องกัน client_secret รั่วไปที่อื่น)

ตัวอย่าง PHP (curl):

```php
/** @return array{0:int,1:?array} [HTTP status, JSON ที่ decode แล้ว] */
function oaSend(string $method, string $url, array $opts, bool $retried = false): array
{
    [$status, $raw, $location] = oaRequest($method, $url, $opts);

    if (!$retried && in_array($status, [301, 302, 307, 308], true) && isHttpsUpgrade($url, $location)) {
        return oaSend($method, $location, $opts, true); // ส่งซ้ำแบบเดิมทุกอย่าง แค่เปลี่ยนเป็น https
    }
    $data = json_decode((string) $raw, true);
    return [$status, is_array($data) ? $data : null];
}

function isHttpsUpgrade(string $from, string $to): bool
{
    $a = parse_url($from);
    $b = parse_url($to);
    return ($a['scheme'] ?? '') === 'http' && ($b['scheme'] ?? '') === 'https'
        && strcasecmp((string) ($a['host'] ?? ''), (string) ($b['host'] ?? '')) === 0;
}

/** @return array{0:int,1:string,2:string} [status, body, URL ปลายทางของ redirect] */
function oaRequest(string $method, string $url, array $opts): array
{
    $ch = curl_init($url);
    curl_setopt_array($ch, $opts + [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => false, // ไม่ให้ curl ตามเอง (จะเปลี่ยน POST เป็น GET)
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT        => 15,
    ]);
    $raw      = curl_exec($ch);
    $status   = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $location = (string) curl_getinfo($ch, CURLINFO_REDIRECT_URL);
    $errno    = curl_errno($ch);
    $error    = curl_error($ch);
    curl_close($ch);

    if ($raw === false || $errno !== 0) {
        // แสดงข้อความ error ของ curl ด้วย จะได้รู้สาเหตุจริง (เช่น SSL certificate)
        throw new RuntimeException("เชื่อมต่อ RVC-ONE ไม่สำเร็จ (curl error $errno: $error)");
    }
    return [$status, (string) $raw, $location];
}
```

ตัวอย่างการเรียก `verify_token`:

```php
$opts = [
    CURLOPT_POSTFIELDS => http_build_query([
        'token_id'  => $tokenId,
        'token_key' => $tokenKey,
        'client_id' => $clientId,
    ]),
    CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json'],
    CURLOPT_HTTPAUTH   => CURLAUTH_BASIC,
    CURLOPT_USERPWD    => $clientId . ':' . $clientSecret,
];
[$status, $data] = oaSend('POST', 'https://workspace.rvc.ac.th/oa/api/verify_token.php', $opts);
```

ภาษาอื่น หลักการเดียวกัน: ปิดการตาม redirect อัตโนมัติ แล้วส่งซ้ำเองเมื่อเป็น http→https ที่ host เดิม
หรืออย่างน้อยใช้ URL https ตั้งแต่ต้นตามข้อ 2.1

### 2.3 ตรวจว่าเซิร์ฟเวอร์เรียก https ออกไปได้

เมื่อเปลี่ยนเป็น https เซิร์ฟเวอร์ของระบบต้องตรวจใบรับรอง SSL ของ Cloudflare ได้

- **อย่า** แก้ด้วยการปิดการตรวจใบรับรอง (`CURLOPT_SSL_VERIFYPEER => false`) — จะเปิดช่องให้ดักอ่าน client_secret และ token ได้
- ถ้าได้ `curl error 60` (SSL certificate problem) หรือ `77` ให้ติดตั้ง/ชี้ CA bundle ให้ถูกต้อง
  - XAMPP บน Windows: ดาวน์โหลด `cacert.pem` (จาก curl.se) แล้วตั้งใน `php.ini`
    ```ini
    curl.cainfo = "C:\xampp\php\extras\ssl\cacert.pem"
    openssl.cafile = "C:\xampp\php\extras\ssl\cacert.pem"
    ```
    แล้ว restart Apache
  - Linux: ติดตั้งแพ็กเกจ `ca-certificates` ให้เป็นรุ่นปัจจุบัน
- ถ้าได้ `curl error 6` (resolve host ไม่ได้) หรือ `7`/`28` (เชื่อมต่อไม่ได้/หมดเวลา) ให้ตรวจ DNS และ firewall ขาออกพอร์ต **443**
  - ถ้าเซิร์ฟเวอร์เคยตั้ง DNS หรือไฟล์ `hosts` ให้ `workspace.rvc.ac.th` ชี้ไป IP ภายใน ให้ตรวจว่า IP นั้นยังให้บริการ https อยู่ หรือเอาออกให้ไปตาม DNS ของ Cloudflare

### 2.4 สิ่งที่ไม่ต้องเปลี่ยน

- `client_id`, `client_secret` — ใช้ค่าเดิม
- รูปแบบคำขอและคำตอบของ API (`verify_token.php`, `users.php`) — เหมือนเดิม
- `redirect_uri` ของระบบเอง — เปลี่ยนเฉพาะถ้าระบบของคุณเองย้าย URL (ต้องตรงกับที่ลงทะเบียนไว้ที่ RVC-ONE ทุกตัวอักษร)

---

## 3. ทดสอบหลังแก้

1. ทดสอบจากเครื่องเซิร์ฟเวอร์ของระบบ (ไม่ใช่เครื่องตัวเอง) ว่าเรียก https ได้:

   ```powershell
   curl.exe -sS -o NUL -w "%{http_code}`n" https://workspace.rvc.ac.th/oa/api/verify_token.php
   ```

   ได้รหัส HTTP (เช่น `400`, `401`, `405`) แปลว่าเชื่อมต่อได้ — ถ้าได้ `301` แปลว่ายังเรียก http อยู่ ถ้าขึ้น SSL error ให้ดูข้อ 2.3

2. เปรียบเทียบกับ http เพื่อยืนยันว่าเป็นปัญหานี้จริง:

   ```powershell
   curl.exe -sS -I http://workspace.rvc.ac.th/oa/api/verify_token.php
   ```

   ควรเห็น `301` และ `Location: https://...`

3. ทดสอบเข้าสู่ระบบด้วย RVC-ONE จริงหนึ่งครั้ง และ (ถ้ามี) สั่ง sync ผู้ใช้หนึ่งรอบ

---

## 4. Checklist สรุป

- [ ] เปลี่ยน `authorize_url`, `verify_url`, `users_url` เป็น `https://` ในโค้ด
- [ ] เปลี่ยนค่าเดียวกันใน config / `.env` / ฐานข้อมูลบนเซิร์ฟเวอร์จริง
- [ ] (แนะนำ) เพิ่มการตาม redirect http→https ที่ host เดิม โดยคง method, body และ Basic auth
- [ ] ไม่ใช้ `CURLOPT_FOLLOWLOCATION` กับคำขอ POST ไป RVC-ONE
- [ ] เซิร์ฟเวอร์ตรวจใบรับรอง SSL ได้ (ไม่ปิด `SSL_VERIFYPEER`)
- [ ] firewall ขาออกพอร์ต 443 เปิด และ DNS/hosts ไม่ชี้ผิด
- [ ] ข้อความ error แสดง `curl_error()` เพื่อหาสาเหตุได้เร็ว (ห้าม log token หรือ client_secret)
- [ ] ทดสอบเข้าสู่ระบบและ sync ผู้ใช้สำเร็จ
