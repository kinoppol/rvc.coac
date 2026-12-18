import { api } from '../api.js';
import { escapeHtml, fmtDateTime } from '../util.js';
import { alertDialog, confirmDialog } from '../dialog.js';

// เชื่อมต่อ Claude (MCP): every signed-in user makes connection tokens for themself (ApiTokenController).
// Claude Desktop connects to api/mcp (McpController) with the token and works as this user, with this
// user's permissions: it reads, records and organises what the user could on the web, and nothing more.
// The token is shown once, when it is made, with the address and settings to paste into Claude Desktop.

const ROLE_LABEL = { admin: 'ผู้ดูแลระบบ', manager: 'ผู้จัดการร้าน', advisor: 'ครูที่ปรึกษา', cashier: 'พนักงานขาย', closer: 'ผู้สรุปบัญชีรายวัน', executive: 'ผู้บริหาร (อ่านอย่างเดียว)', consignor: 'ผู้ฝากขาย' };
const EXPIRY = [['', 'ไม่หมดอายุ (ใช้จนกว่าจะยกเลิก)'], ['30', '30 วัน'], ['90', '90 วัน'], ['365', '1 ปี']];

function codeBox(id, text) {
    return `<div style="position:relative">
      <pre id="${id}" style="margin:0;padding:10px 12px;padding-right:72px;background:var(--surface-2, #f4f4f5);border-radius:8px;font-size:12px;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,monospace">${escapeHtml(text)}</pre>
      <button type="button" class="btn sm secondary" data-copy="${id}" style="position:absolute;top:6px;right:6px">คัดลอก</button>
    </div>`;
}

export async function render(container, { user }) {
    const serverUrl = `${location.origin}${location.pathname.replace(/[^/]*$/, '')}`;
    const mcpUrl = `${serverUrl}api/mcp`;
    let tokens = [];
    let all = null;
    let roles = [user.role];
    let notMigrated = null;
    let error = null;
    let made = null; // { token, data } just made: shown once
    let busy = false;
    const form = { name: 'Claude Desktop', role: user.role, days: '' };

    async function load() {
        try {
            const res = await api.get('/my/api-tokens');
            tokens = res.data || [];
            all = res.all || null;
            roles = res.roles || [user.role];
            notMigrated = res.not_migrated || null;
            error = null;
        } catch (e) {
            error = e.message;
        }
        draw();
    }

    function tokenRow(t, showOwner) {
        const expired = t.expires_at && new Date(t.expires_at.replace(' ', 'T')) < new Date();
        return `<tr>
          ${showOwner ? `<td>${escapeHtml(t.user_name || '')}</td>` : ''}
          <td><div style="font-weight:600">${escapeHtml(t.name)}</div>
            <div class="muted" style="font-size:11.5px;font-family:ui-monospace,monospace">${escapeHtml(t.hint)}</div></td>
          <td class="muted" style="font-size:12.5px">${escapeHtml(ROLE_LABEL[t.role] || t.role || '-')}</td>
          <td class="muted" style="font-size:12.5px">${fmtDateTime(t.created_at)}</td>
          <td class="muted" style="font-size:12.5px">${t.expires_at ? `${expired ? '<span class="badge warn">หมดอายุ</span> ' : ''}${fmtDateTime(t.expires_at)}` : 'ไม่หมดอายุ'}</td>
          <td class="muted" style="font-size:12.5px">${t.last_used_at ? `${fmtDateTime(t.last_used_at)}<div style="font-size:11px">${escapeHtml([t.last_ip, t.last_client].filter(Boolean).join(' · '))}</div>` : 'ยังไม่เคยใช้'}</td>
          <td style="text-align:right"><button type="button" class="btn sm secondary" data-revoke="${t.id}">ยกเลิก</button></td>
        </tr>`;
    }

    function madeHtml() {
        if (!made) return '';
        const urlWithToken = `${mcpUrl}/${made.token}`;
        const desktopConfig = JSON.stringify({
            mcpServers: {
                'rvc-coac': {
                    command: 'npx',
                    args: ['-y', 'mcp-remote', mcpUrl, '--header', 'Authorization:${AUTH_HEADER}'],
                    env: { AUTH_HEADER: `Bearer ${made.token}` },
                },
            },
        }, null, 2);
        return `
        <section class="card card-pad" style="border:2px solid var(--primary, #2563eb)">
          <h2 style="margin:0 0 6px;font-size:16px">สร้างโทเคน "${escapeHtml(made.data.name)}" แล้ว</h2>
          <div class="error-box" style="margin:0 0 12px">คัดลอกเก็บไว้ตอนนี้ — ระบบแสดงโทเคนนี้ครั้งเดียว ปิดหน้านี้แล้วจะดูอีกไม่ได้
            ใครได้โทเคนไปจะทำงานในระบบได้ในชื่อของคุณ อย่าส่งต่อหรือแปะในที่สาธารณะ</div>
          <div style="font-weight:600;margin:0 0 4px">โทเคน</div>
          ${codeBox('cl-token', made.token)}

          <h3 style="font-size:14px;margin:16px 0 4px">วิธีที่ 1: Claude Desktop → Settings → Connectors → Add custom connector</h3>
          <p class="muted" style="font-size:12.5px;margin:0 0 6px">ใส่ชื่อ เช่น "ร้านค้าสหการ" และวาง URL นี้ (มีโทเคนอยู่ในที่อยู่แล้ว ไม่ต้องตั้งค่า OAuth)
            วิธีนี้ Claude เชื่อมต่อจากอินเทอร์เน็ต เซิร์ฟเวอร์ต้องเปิดให้เข้าถึงจากภายนอกได้ด้วย https</p>
          ${codeBox('cl-url', urlWithToken)}

          <h3 style="font-size:14px;margin:16px 0 4px">วิธีที่ 2: ไฟล์ claude_desktop_config.json (ใช้ได้ในวง LAN / เครื่องเดียวกัน)</h3>
          <p class="muted" style="font-size:12.5px;margin:0 0 6px">Claude Desktop → Settings → Developer → Edit Config วางส่วนนี้ (ต้องติดตั้ง Node.js) แล้วปิดเปิด Claude Desktop ใหม่
            โทเคนส่งใน header ไม่อยู่ในที่อยู่</p>
          ${codeBox('cl-config', desktopConfig)}
          <div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn secondary" id="cl-done">คัดลอกแล้ว ปิดกล่องนี้</button></div>
        </section>`;
    }

    function draw() {
        container.innerHTML = `
        ${notMigrated ? `<div class="error-box">${escapeHtml(notMigrated)}</div>` : ''}
        ${error ? `<div class="error-box">${escapeHtml(error)}</div>` : ''}
        ${madeHtml()}
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;align-items:start">
          <section class="card card-pad">
            <h2 style="margin:0 0 6px;font-size:16px">สร้างโทเคนเชื่อมต่อ Claude</h2>
            <p class="muted" style="font-size:13px;margin:0 0 12px">Claude จะทำงานในชื่อ <b>${escapeHtml(user.full_name)}</b> ด้วยสิทธิ์ของบัญชีนี้เท่านั้น
              เช่น ค้นและสรุปข้อมูล บันทึกใบซื้อสินค้าจากใบเสร็จ จัดระเบียบสินค้า/ผู้จำหน่าย ทุกการบันทึกเก็บในประวัติการแก้ไขในชื่อคุณ
              และ Claude Desktop จะถามคุณก่อนเรียกเครื่องมือที่แก้ไขข้อมูล</p>
            <div class="form-grid">
              <label class="field">ชื่อโทเคน <input id="cl-name" maxlength="100" value="${escapeHtml(form.name)}" placeholder="เช่น Claude Desktop ที่โน้ตบุ๊ก"></label>
              ${roles.length > 1 ? `<label class="field">ทำงานด้วยบทบาท
                <select id="cl-role">${roles.map((r) => `<option value="${escapeHtml(r)}" ${r === form.role ? 'selected' : ''}>${escapeHtml(ROLE_LABEL[r] || r)}</option>`).join('')}</select></label>` : ''}
              <label class="field">อายุโทเคน
                <select id="cl-days">${EXPIRY.map(([v, l]) => `<option value="${v}" ${v === form.days ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
            </div>
            <div style="display:flex;justify-content:flex-end;margin-top:12px">
              <button type="button" class="btn" id="cl-make" ${busy || notMigrated ? 'disabled' : ''}>${busy ? 'กำลังสร้าง…' : 'สร้างโทเคน'}</button>
            </div>
          </section>
          <section class="card card-pad">
            <h2 style="margin:0 0 6px;font-size:16px">Claude ทำอะไรได้บ้าง</h2>
            <ul class="muted" style="font-size:13px;margin:0;padding-left:18px;line-height:1.7">
              <li>เรียก API ทุกส่วนของระบบที่บัญชีนี้มีสิทธิ์ (อ่าน: <code>api_get</code>, บันทึก/แก้ไข: <code>api_write</code>) พร้อมดูรายการ API และรายละเอียดข้อมูลที่รับ</li>
              <li>บันทึกใบซื้อสินค้าเข้าร้านแบบตรวจก่อน: ค้นว่าเคยบันทึกใบเสร็จนี้แล้วหรือยัง จับคู่สินค้าเดิมด้วย id ตรวจจำนวนชิ้นต่อแพ็ค ต้นทุนต่อชิ้น และยอดรวม แล้วจึงบันทึก</li>
              <li>สรุปแดชบอร์ด รายงาน วิเคราะห์ยอดขายสินค้า สมุดบัญชีผู้ฝาก รายการเบิกเงิน</li>
              <li>ทำไม่ได้: สร้างโทเคน จับคู่อุปกรณ์ สวมสิทธิ์ผู้ใช้อื่น หรือสิ่งที่บัญชีนี้ไม่มีสิทธิ์</li>
            </ul>
            <p class="muted" style="font-size:12px;margin:10px 0 0">ที่อยู่ MCP: <code>${escapeHtml(mcpUrl)}</code> (Streamable HTTP · Authorization: Bearer &lt;โทเคน&gt;)</p>
          </section>
        </div>
        <section class="card">
          <div class="card-head"><h2>โทเคนของฉัน</h2></div>
          <div class="table-wrap"><table>
            <thead><tr><th>ชื่อ</th><th>บทบาท</th><th>สร้างเมื่อ</th><th>หมดอายุ</th><th>ใช้ล่าสุด</th><th></th></tr></thead>
            <tbody>${tokens.map((t) => tokenRow(t, false)).join('') || '<tr><td colspan="6" class="empty">ยังไม่มีโทเคน</td></tr>'}</tbody>
          </table></div>
        </section>
        ${all ? `<section class="card">
          <div class="card-head"><h2>โทเคนที่ใช้งานอยู่ทั้งหมด (ผู้ดูแลระบบ)</h2></div>
          <div class="table-wrap"><table>
            <thead><tr><th>ผู้ใช้</th><th>ชื่อ</th><th>บทบาท</th><th>สร้างเมื่อ</th><th>หมดอายุ</th><th>ใช้ล่าสุด</th><th></th></tr></thead>
            <tbody>${all.map((t) => tokenRow(t, true)).join('') || '<tr><td colspan="7" class="empty">ไม่มี</td></tr>'}</tbody>
          </table></div>
        </section>` : ''}`;

        container.querySelector('#cl-name').addEventListener('input', (e) => { form.name = e.target.value; });
        container.querySelector('#cl-role')?.addEventListener('change', (e) => { form.role = e.target.value; });
        container.querySelector('#cl-days').addEventListener('change', (e) => { form.days = e.target.value; });
        container.querySelector('#cl-make').addEventListener('click', make);
        container.querySelector('#cl-done')?.addEventListener('click', () => { made = null; draw(); });
        container.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
            const text = container.querySelector(`#${b.dataset.copy}`).textContent;
            try {
                await navigator.clipboard.writeText(text);
                b.textContent = 'คัดลอกแล้ว ✓';
            } catch (e) {
                const range = document.createRange();
                range.selectNodeContents(container.querySelector(`#${b.dataset.copy}`));
                getSelection().removeAllRanges();
                getSelection().addRange(range);
                b.textContent = 'กด Ctrl+C';
            }
        }));
        container.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', () => revoke(Number(b.dataset.revoke))));
    }

    async function make() {
        if (busy) return;
        busy = true;
        draw();
        try {
            made = await api.post('/my/api-tokens', { name: form.name.trim(), role: form.role, days: form.days ? Number(form.days) : null });
            busy = false;
            await load();
            container.scrollIntoView?.({ block: 'start' });
        } catch (e) {
            busy = false;
            draw();
            await alertDialog(e.message, { tone: 'error' });
        }
    }

    async function revoke(id) {
        const t = tokens.find((x) => x.id === id) || (all || []).find((x) => x.id === id);
        if (!t) return;
        const ok = await confirmDialog(`ยกเลิกโทเคน "${t.name}"${t.user_name ? ` ของ ${t.user_name}` : ''}? Claude ที่ใช้โทเคนนี้จะเชื่อมต่อไม่ได้ทันที`,
            { title: 'ยกเลิกโทเคน?', okText: 'ยกเลิกโทเคน', danger: true });
        if (!ok) return;
        try {
            await api.post(`/my/api-tokens/${id}/revoke`);
            if (made && made.data.id === id) made = null;
            await load();
        } catch (e) {
            await alertDialog(e.message, { tone: 'error' });
        }
    }

    await load();
}
