import { api } from '../api.js';
import { escapeHtml, fmtDateTime } from '../util.js';
import { alertDialog, confirmDialog } from '../dialog.js';
import { showBusy } from '../busy.js';

/**
 * ตั้งค่าระบบ > อัปเดตระบบ: ตรวจและอัปเดตโค้ดจาก git (admins). Right after a successful update the page runs the
 * pending migrations in a second request (/admin/update/migrate), so they run with the new code loaded.
 */
export async function render(container) {
    let info = null;      // GET /admin/update
    let check = null;     // last ตรวจอัปเดต result
    let result = null;    // last อัปเดต result
    let migrated = null;  // last migrate result {ran, pending, error}
    let error = null;

    async function load() {
        info = (await api.get('/admin/update')).data;
        draw();
    }

    const when = (d) => (d ? fmtDateTime(d) : '-');

    function notes(r) {
        const out = [];
        if (r === result && migrated) {
            if (migrated.error) {
                out.push(`<span style="color:var(--bad)">รันการปรับฐานข้อมูลไม่สำเร็จ: ${escapeHtml(migrated.error)}</span>${migrated.ran.length ? ` (สำเร็จก่อนหน้า ${migrated.ran.length} รายการ)` : ''} — แก้ไขแล้วกด "รัน migration ที่ค้าง" หรือดูที่แท็บ <a href="#/settings?tab=migrations">ฐานข้อมูล (Migrations)</a>`);
            } else if (migrated.ran.length) {
                out.push(`ปรับโครงสร้างฐานข้อมูลแล้ว ${migrated.ran.length} รายการ: <code>${migrated.ran.map(escapeHtml).join('</code>, <code>')}</code>`);
            }
        } else if (r.new_migrations || r.pending_migrations) {
            out.push(r === check
                ? `มีการเปลี่ยนแปลงโครงสร้างฐานข้อมูล (${r.new_migrations} ไฟล์) — ระบบจะรัน migration ให้อัตโนมัติหลังอัปเดต`
                : `มีการเปลี่ยนแปลงโครงสร้างฐานข้อมูล${r.pending_migrations ? ` (ค้างรัน ${r.pending_migrations} รายการ)` : ''} — ไปที่แท็บ <a href="#/settings?tab=migrations">ฐานข้อมูล (Migrations)</a>`);
        }
        if (r.composer_changed) {
            out.push('ไฟล์ composer.json / composer.lock เปลี่ยน — ต้องรัน <code>composer install --no-dev</code> บนเซิร์ฟเวอร์ด้วย');
        }
        return out.length ? `<ul style="margin:10px 0 0;padding-left:20px;line-height:1.7">${out.map((n) => `<li>${n}</li>`).join('')}</ul>` : '';
    }

    function draw() {
        const s = info.status;
        const blocked = info.unavailable || info.permission_problem;
        container.innerHTML = `
        <section class="card card-pad" style="max-width:860px">
          <div class="actions-row" style="justify-content:space-between;margin-bottom:14px;align-items:flex-start">
            <div>
              <h2>อัปเดตระบบ</h2>
              <p class="muted" style="font-size:13px;margin:4px 0 0">ดึงโค้ดรุ่นล่าสุดจาก Git มาแทนที่ไฟล์ของระบบ ข้อมูลในฐานข้อมูล ไฟล์ตั้งค่า และไฟล์ที่อัปโหลดไม่ถูกแตะ</p>
            </div>
            <div class="actions-row">
              <button type="button" class="btn secondary" id="btn-check" ${blocked ? 'disabled' : ''}>ตรวจอัปเดต</button>
              <button type="button" class="btn" id="btn-run" ${blocked || (check && !check.count) ? 'disabled' : ''}>อัปเดตตอนนี้${check?.count ? ` (${check.count})` : ''}</button>
            </div>
          </div>
          ${info.unavailable ? `<div class="error-box" style="margin-bottom:14px">${escapeHtml(info.unavailable)}</div>` : ''}
          ${info.permission_problem ? `<div class="error-box" style="margin-bottom:14px">${escapeHtml(info.permission_problem)}</div>` : ''}
          ${error ? `<div class="error-box" style="margin-bottom:14px">${escapeHtml(error)}</div>` : ''}
          ${info.pending_migrations?.length ? `
            <div style="background:var(--warn-bg);color:var(--warn);border-radius:9px;padding:10px 14px;margin-bottom:14px;font-size:13.5px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
              <div style="flex:1;min-width:220px">ฐานข้อมูลยังไม่ได้ปรับโครงสร้าง ${info.pending_migrations.length} รายการ
                <div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;margin-top:4px">${info.pending_migrations.slice(0, 8).map(escapeHtml).join(', ')}${info.pending_migrations.length > 8 ? ', …' : ''}</div></div>
              <button type="button" class="btn" id="btn-migrate">รัน migration ที่ค้าง (${info.pending_migrations.length})</button>
            </div>` : ''}
          ${result ? `
            <div style="background:var(--ok-bg);color:var(--ok);border-radius:9px;padding:12px 14px;margin-bottom:14px;font-size:14px">
              <b>อัปเดตสำเร็จ</b> ${escapeHtml(result.from)} → ${escapeHtml(result.to)} (${result.commits} รายการ, ${result.seconds} วินาที)
              <div style="color:var(--text)">${notes(result)}</div>
              <div style="margin-top:10px"><button type="button" class="btn" id="btn-reload">โหลดหน้าใหม่เพื่อใช้รุ่นล่าสุด</button></div>
              ${result.output ? `<details style="margin-top:8px;color:var(--muted)"><summary>ผลลัพธ์จาก git</summary><pre style="white-space:pre-wrap;font-size:12px">${escapeHtml(result.output)}</pre></details>` : ''}
            </div>` : ''}
          ${s ? `
            <div class="form-grid" style="font-size:14px;margin-bottom:6px">
              <div><span class="muted">รุ่นที่ติดตั้ง</span><br><code>${escapeHtml(s.short)}</code> ${escapeHtml(s.subject)}</div>
              <div><span class="muted">วันที่ของรุ่นนี้</span><br>${when(s.date)}</div>
              <div><span class="muted">Branch</span><br><code>${escapeHtml(s.branch)}</code> → <code>${escapeHtml(s.upstream)}</code></div>
            </div>
            ${s.modified.length ? `<div style="background:var(--warn-bg);color:var(--warn);border-radius:9px;padding:10px 14px;margin-top:12px;font-size:13.5px">
              ไฟล์ที่ถูกแก้บนเซิร์ฟเวอร์ ${s.modified.length} ไฟล์ จะถูกทับด้วยรุ่นจาก Git เมื่ออัปเดต:
              <div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;margin-top:6px">${s.modified.slice(0, 20).map(escapeHtml).join('<br>')}${s.modified.length > 20 ? '<br>…' : ''}</div></div>` : ''}` : ''}
          ${check ? `
            <h3 style="margin:18px 0 8px">${check.count ? `มีรุ่นใหม่ ${check.count} รายการ` : 'ใช้รุ่นล่าสุดอยู่แล้ว'}</h3>
            ${check.count ? `
              <div class="table-wrap"><table>
                <thead><tr><th>Commit</th><th>รายละเอียด</th><th>วันที่</th></tr></thead>
                <tbody>${check.commits.map((c) => `<tr>
                  <td><code>${escapeHtml(c.short)}</code></td>
                  <td style="font-size:13px">${escapeHtml(c.subject.length > 160 ? c.subject.slice(0, 160) + '…' : c.subject)}</td>
                  <td class="muted" style="white-space:nowrap">${when(c.date)}</td></tr>`).join('')}</tbody>
              </table></div>${notes(check)}` : ''}` : ''}
          ${info.history.length ? `
            <h3 style="margin:22px 0 8px">ประวัติการอัปเดต</h3>
            <div class="table-wrap"><table>
              <thead><tr><th>วันที่</th><th>ผู้อัปเดต</th><th>ผล</th><th>เวลา</th></tr></thead>
              <tbody>${info.history.slice(0, 10).map((h) => `<tr>
                <td class="muted" style="white-space:nowrap">${when(h.at)}</td>
                <td>${escapeHtml(h.user || '-')}</td>
                <td>${h.ok ? `<span class="pill ok">สำเร็จ</span> <code>${escapeHtml(h.from)}</code> → <code>${escapeHtml(h.to)}</code>` : `<span class="pill bad">ไม่สำเร็จ</span> <span style="font-size:12.5px">${escapeHtml(h.error || '')}</span>`}</td>
                <td class="muted">${h.seconds ?? '-'} วิ</td></tr>`).join('')}</tbody>
            </table></div>` : ''}
        </section>`;

        container.querySelector('#btn-check')?.addEventListener('click', doCheck);
        container.querySelector('#btn-run')?.addEventListener('click', doRun);
        container.querySelector('#btn-reload')?.addEventListener('click', () => location.reload());
        container.querySelector('#btn-migrate')?.addEventListener('click', async () => {
            const n = info.pending_migrations.length;
            const ok = await confirmDialog(`รันการปรับโครงสร้างฐานข้อมูล (migration) ที่ค้าง ${n} รายการตอนนี้? ควรแบ็คอัพฐานข้อมูลก่อนถ้ายังไม่ได้ทำ`,
                { title: 'รัน migration ที่ค้าง?', okText: 'รัน migration' });
            if (!ok) return;
            await runMigrations();
            try { await load(); } catch (e) { draw(); }
        });
    }

    async function doCheck() {
        const hide = showBusy({
            title: 'กำลังตรวจหาอัปเดต',
            steps: ['เชื่อมต่อ Git remote', 'ดึงข้อมูลรุ่นล่าสุด (git fetch)', 'เปรียบเทียบกับรุ่นที่ติดตั้ง'],
            stepSeconds: 3,
            slowAfter: 45,
        });
        try {
            check = (await api.post('/admin/update/check')).data;
            error = null;
            result = null;
        } catch (e) {
            error = e.message;
        } finally {
            hide();
        }
        draw();
    }

    async function doRun() {
        const modified = info.status?.modified.length || 0;
        const ok = await confirmDialog(
            `ระบบจะดึงโค้ดรุ่นล่าสุดจาก Git มาแทนไฟล์ของระบบ${modified ? ` ไฟล์ที่แก้บนเซิร์ฟเวอร์ ${modified} ไฟล์จะถูกทับและย้อนคืนไม่ได้` : ''} แล้วรันการปรับโครงสร้างฐานข้อมูล (migration) ที่ค้างให้อัตโนมัติ ระหว่างอัปเดตผู้ใช้คนอื่นอาจเจอหน้าผิดพลาดชั่วครู่`,
            { title: 'อัปเดตระบบตอนนี้?', okText: 'อัปเดต', danger: modified > 0 }
        );
        if (!ok) return;
        const hide = showBusy({
            title: 'กำลังอัปเดตระบบ',
            steps: ['ดึงโค้ดล่าสุด (git fetch)', 'อัปเดตไฟล์ (git reset --hard)', 'ล้างแคช OPcache', 'ตรวจรายการ migration ที่ค้าง', 'บันทึกประวัติการอัปเดต'],
            stepSeconds: 5,
            slowText: 'ใช้เวลานานกว่าปกติ (เครือข่ายช้าหรือมีไฟล์เปลี่ยนมาก) — ระบบยังทำงานอยู่ กรุณารอ',
        });
        try {
            result = (await api.post('/admin/update/run', { confirm: 'อัปเดต' })).data;
            check = null;
            error = null;
            migrated = null;
        } catch (e) {
            error = e.message;
        } finally {
            hide();
        }
        // Its own request: the new code (and new migration files) is loaded only from the next request on.
        if (result && !error && result.pending_migrations !== 0) {
            await runMigrations();
        }
        try {
            await load();
        } catch (e) {
            draw();
        }
    }

    async function runMigrations() {
        const hide = showBusy({
            title: 'กำลังปรับโครงสร้างฐานข้อมูล',
            steps: ['ตรวจรายการ migration ที่ค้าง', 'รัน migration ทีละรายการ', 'บันทึกผล'],
            stepSeconds: 4,
            slowText: 'migration บางรายการใช้เวลานาน (ตารางมีข้อมูลมาก) — ระบบยังทำงานอยู่ อย่าปิดหน้านี้',
        });
        try {
            migrated = (await api.post('/admin/update/migrate')).data;
        } catch (e) {
            migrated = { ran: e.data?.data?.ran || [], pending: e.data?.data?.pending || [], error: e.message };
        } finally {
            hide();
        }
        if (!result) {
            error = migrated.error ? `รัน migration ไม่สำเร็จ: ${migrated.error}` : null;
            if (!migrated.error) {
                await alertDialog(`ปรับโครงสร้างฐานข้อมูลแล้ว ${migrated.ran.length} รายการ`, { title: 'รัน migration สำเร็จ' });
            }
        }
    }

    await load();
}
