import { api } from './api.js';
import { money, escapeHtml, fmtDate, fmtDateTime, todayISO } from './util.js';
import { alertDialog, promptDialog } from './dialog.js';
import { printPurchaseVoucher } from './print-slip.js';

// ใบเบิกเงิน: claims the money of purchases not paid from the drawer. A purchase on an active
// voucher cannot be claimed again until that voucher is cancelled.

function openBox(width) {
    const box = document.createElement('div');
    box.className = 'modal-backdrop';
    document.body.appendChild(box);
    const onKey = (e) => {
        if (e.key === 'Escape' && [...document.querySelectorAll('.modal-backdrop')].pop() === box) close();
    };
    function close() {
        box.remove();
        document.removeEventListener('keydown', onKey);
    }
    document.addEventListener('keydown', onKey);
    const show = (title, body, foot) => {
        box.innerHTML = `
          <div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}" style="width:${width}px">
            <div class="modal-head"><h2>${escapeHtml(title)}</h2>
              <button type="button" class="modal-close" data-x title="ปิด" aria-label="ปิด">✕</button></div>
            <div class="modal-body">${body}</div>
            <div class="modal-foot">${foot}</div>
          </div>`;
        box.querySelectorAll('[data-x]').forEach((b) => b.addEventListener('click', close));
    };
    return { box, close, show };
}

function itemsTable(rows, total) {
    return `<div class="table-wrap" style="border:1px solid var(--border);border-radius:10px"><table>
      <thead><tr><th>ใบซื้อ</th><th>วันที่ใบเสร็จ</th><th>ร้าน/ผู้ขาย</th><th class="num">จำนวนเงิน</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td style="white-space:nowrap;font-weight:600">${escapeHtml(r.doc_no)}</td>
        <td style="white-space:nowrap">${r.receipt_date ? escapeHtml(fmtDate(r.receipt_date)) : '-'}</td>
        <td>${escapeHtml(r.supplier_name || '-')}${r.receipt_no ? `<div class="muted" style="font-size:12px">${escapeHtml(r.receipt_no)}</div>` : ''}</td>
        <td class="num">${money(r.amount)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3"><b>รวม ${rows.length} ใบ</b></td><td class="num"><b>${money(total)}</b></td></tr></tfoot>
    </table></div>`;
}

/** Asks who claims and when, then creates the voucher. docs: the purchases ticked on the list. */
export function openVoucherCreate(docs, { userName = '', onDone } = {}) {
    const { box, close, show } = openBox(720);
    const rows = docs.map((d) => ({ ...d, amount: d.total }));
    const total = rows.reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0) / 100;
    // The buyer claims the money when every purchase names the same one.
    const buyers = [...new Set(docs.map((d) => d.buyer_name || ''))];
    const payee = (buyers.length === 1 && buyers[0]) || userName;
    show('สร้างใบเบิกเงิน', `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:14px">
        <label class="field">ผู้เบิกเงิน<input id="pv-payee" maxlength="150" value="${escapeHtml(payee)}"></label>
        <label class="field">วันที่เบิก<input type="date" id="pv-date" value="${todayISO()}"></label>
        <label class="field" style="grid-column:1/-1">หมายเหตุ<input id="pv-note" maxlength="255" placeholder="ไม่บังคับ"></label>
      </div>
      ${itemsTable(rows, total)}
      <div class="error-box" data-error hidden style="margin-top:12px"></div>`,
    `<button type="button" class="btn secondary" data-x>ปิด</button>
     <button type="button" class="btn" data-ok>สร้างใบเบิกเงิน ฿${money(total)}</button>`);
    const ok = box.querySelector('[data-ok]');
    ok.addEventListener('click', async () => {
        const err = box.querySelector('[data-error]');
        err.hidden = true;
        ok.disabled = true;
        try {
            const v = (await api.post('/purchase-vouchers', {
                purchase_ids: docs.map((d) => Number(d.id)),
                payee_name: box.querySelector('#pv-payee').value,
                voucher_date: box.querySelector('#pv-date').value,
                note: box.querySelector('#pv-note').value,
            })).data;
            close();
            await onDone?.(v);
        } catch (e) {
            err.textContent = e.message;
            err.hidden = false;
            ok.disabled = false;
        }
    });
    box.querySelector('#pv-payee').focus();
}

/** One voucher: its purchases, print, cancel. onChange runs after it is cancelled. */
export async function openVoucher(id, { canEdit = true, onChange } = {}) {
    let v;
    try {
        v = (await api.get(`/purchase-vouchers/${id}`)).data;
    } catch (e) {
        alertDialog(e.message, { tone: 'error' });
        return;
    }
    const { box, show } = openBox(720);
    draw();

    function draw() {
        show(`ใบเบิกเงิน ${v.doc_no}`, `
          ${v.cancelled_at ? `<div class="error-box" style="margin-bottom:12px"><b>ยกเลิกแล้ว</b> เมื่อ ${escapeHtml(fmtDateTime(v.cancelled_at))}${v.cancelled_by_name ? ` โดย ${escapeHtml(v.cancelled_by_name)}` : ''}
            <div>เหตุผล: ${escapeHtml(v.cancel_reason || '-')}</div></div>` : ''}
          <div class="stat-row" style="margin-bottom:14px;font-size:13.5px">
            <div><div class="muted">ผู้เบิกเงิน</div><b>${escapeHtml(v.payee_name)}</b></div>
            <div><div class="muted">วันที่เบิก</div><b>${escapeHtml(fmtDate(v.voucher_date))}</b></div>
            <div><div class="muted">จำนวนเงิน</div><b>฿ ${money(v.total)}</b></div>
          </div>
          ${itemsTable(v.items, v.total)}
          <p class="muted" style="font-size:12.5px;margin:12px 0 0">สร้างโดย ${escapeHtml(v.created_by_name || '-')} · ${escapeHtml(fmtDateTime(v.created_at))}${v.note ? ` · ${escapeHtml(v.note)}` : ''}</p>`,
        `${v.cancelled_at || !canEdit ? '<span></span>' : '<button type="button" class="btn secondary pc-cancel-btn" data-void>ยกเลิกใบเบิกเงิน</button>'}
         <div class="actions-row"><button type="button" class="btn" data-print>🖨 พิมพ์</button>
         <button type="button" class="btn secondary" data-x>ปิด</button></div>`);
        box.querySelector('[data-print]').addEventListener('click', () => printPurchaseVoucher(v));
        box.querySelector('[data-void]')?.addEventListener('click', cancel);
    }

    async function cancel() {
        const reason = await promptDialog('ใบซื้อในใบเบิกเงินนี้จะเลือกไปสร้างใบเบิกเงินใหม่ได้อีก', {
            title: `ยกเลิกใบเบิกเงิน ${v.doc_no}?`, okText: 'ยกเลิกใบเบิกเงิน', cancelText: 'ไม่ยกเลิก',
            placeholder: 'เหตุผลที่ยกเลิก', required: 'กรุณาระบุเหตุผลที่ยกเลิก', danger: true,
        });
        if (reason === null) return;
        try {
            v = (await api.post(`/purchase-vouchers/${v.id}/cancel`, { reason })).data;
            draw();
            await onChange?.(v);
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
    }
}

/** Every voucher, cancelled ones included. */
export async function openVoucherList({ canEdit = true, onChange } = {}) {
    let page = 1;
    let res;
    const { box, show } = openBox(820);
    show('ใบเบิกเงินค่าซื้อสินค้า', '<p class="muted">กำลังโหลด...</p>', '<button type="button" class="btn secondary" data-x>ปิด</button>');
    await load();

    async function load() {
        try {
            res = await api.get(`/purchase-vouchers?page=${page}`);
        } catch (e) {
            show('ใบเบิกเงินค่าซื้อสินค้า', `<div class="error-box">${escapeHtml(e.message)}</div>`, '<button type="button" class="btn secondary" data-x>ปิด</button>');
            return;
        }
        const pages = Math.max(1, Math.ceil(res.total / res.per));
        show('ใบเบิกเงินค่าซื้อสินค้า', res.data.length ? `
          <div class="table-wrap"><table>
            <thead><tr><th>เลขที่</th><th>วันที่เบิก</th><th>ผู้เบิกเงิน</th><th class="num">ใบซื้อ</th><th class="num">จำนวนเงิน</th><th></th></tr></thead>
            <tbody>${res.data.map((r) => `<tr class="${r.cancelled_at ? 'pc-cancelled' : ''}">
              <td style="white-space:nowrap;font-weight:600">${escapeHtml(r.doc_no)}${r.cancelled_at ? ` <span class="pill bad" title="${escapeHtml(r.cancel_reason || '')}">ยกเลิกแล้ว</span>` : ''}</td>
              <td style="white-space:nowrap">${escapeHtml(fmtDate(r.voucher_date))}</td>
              <td>${escapeHtml(r.payee_name)}</td>
              <td class="num">${r.item_count}</td>
              <td class="num"><span class="pc-total">${money(r.total)}</span></td>
              <td><button type="button" class="btn secondary sm" data-open="${r.id}">ดู</button></td></tr>`).join('')}</tbody>
          </table></div>` : '<p class="empty">ยังไม่มีใบเบิกเงิน</p>',
        `${pages > 1 ? `<div class="actions-row"><button type="button" class="btn secondary sm" data-go="-1" ${page <= 1 ? 'disabled' : ''}>‹ ก่อนหน้า</button>
          <span class="muted">หน้า ${page} / ${pages}</span>
          <button type="button" class="btn secondary sm" data-go="1" ${page >= pages ? 'disabled' : ''}>ถัดไป ›</button></div>` : '<span></span>'}
         <button type="button" class="btn secondary" data-x>ปิด</button>`);
        box.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => { page += Number(b.dataset.go); load(); }));
        box.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openVoucher(Number(b.dataset.open), {
            canEdit,
            onChange: async (v) => { await load(); await onChange?.(v); },
        })));
    }
}
