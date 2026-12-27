import { api } from '../api.js';
import { money, escapeHtml, fmtDate, fmtDateTime, todayISO } from '../util.js';
import { uploadImage, uploadTextFile, isTextFile, attachmentUrl, imagesFromClipboard } from '../images.js';
import { markdown } from '../markdown.js';
import { printPurchaseDoc } from '../print-slip.js';
import { alertDialog, confirmDialog, promptDialog } from '../dialog.js';
import { openSupplierModal, supplierOptions } from '../supplier-modal.js';
import { openReconcile } from '../purchase-reconcile.js';
import { openVoucher, openVoucherCreate, openVoucherList } from '../purchase-voucher.js';

/**
 * ซื้อสินค้าเข้าร้าน: store-owned purchases. Receipt photos (one receipt may
 * span several overlapping photos) can be read by a vision model into a
 * draft that the user reviews here before saving. A receipt's evidence may also
 * be a .md file summarising the purchase (kept when a purchase is imported from one).
 */
export const DRAFT_KEY = 'purchase.draft';

const MAX_PHOTOS = 10;
const ACCEPT_EVIDENCE = 'image/*,.md,.markdown,.txt,text/markdown,text/plain';

const isImage = (f) => !f.mime || f.mime.startsWith('image/');
/** A saved attachment (publicInfo from the server) as a form/view entry. */
const evidence = (a) => ({ token: a.token, mime: a.mime, name: a.name, preview: attachmentUrl(a.token) });

function emptyHeader() {
    // funding: bought with invested money ('capital', counts toward งบลงทุน) or the business's profit ('profit');
    // 'stock' = leftover goods already in the store, brought into stock by an admin (no money spent)
    // buyer_id: the staff member who bought the goods ('' = not given)
    // from_drawer ('1'/'0'): paid from the drawer of the receipt's day (admin sets it; daily closing counts it).
    return { supplier_name: '', supplier_tax_id: '', receipt_no: '', receipt_date: '', discount: 0, vat: 0, total: 0, note: '', funding: 'capital', buyer_id: '', from_drawer: '1' };
}
function emptyItem() {
    // name = per-piece product name; qty/unit_cost/line_total = as printed (packs); sale_price = per piece
    // item_type: 'stock' = bought to sell, 'supply' = used in the business (cost only, no stock/price)
    // product_id/origName: set when editing a saved purchase, so an unrenamed line stays on the same product
    // pickedId: an existing product the user paired the line with by hand (it restocks that product)
    // forceNew: the user said the line is not the matched product, so saving creates a new one (notMatch = the product it is not)
    // presetPrice: a sale price that came with an AI draft or an order, used only if the line turns out to be a new product
    // promo: this round sells at the manufacturer's promotion price (sale_price); regular_price = the normal price meanwhile
    return { name: '', receipt_name: '', item_type: 'stock', typeTouched: false, pack_size: 1, barcode: '', qty: 1, unit_cost: 0, line_total: 0, list_price: 0, line_discount: 0, vat_added: 0, sale_price: 0, presetPrice: 0, priceTouched: false, promo: false, regular_price: 0, match: null, suggested: 0, product_id: null, origName: '', pickedId: null, forceNew: false, notMatch: '' };
}
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PER_PAGE = [10, 20, 50, 100];
const BUYER_ROLE = { cashier: 'พนักงาน', manager: 'ผู้จัดการ', admin: 'ผู้ดูแลระบบ' };
const RANGES = [
    ['all', 'ทุกช่วงเวลา'], ['today', 'วันนี้'], ['week', 'สัปดาห์นี้'], ['month', 'เดือนนี้'], ['year', 'ปีนี้'],
    ['7d', '7 วันล่าสุด'], ['last_month', 'เดือนที่แล้ว'], ['custom', 'กำหนดเอง'],
];
const STATUSES = [['', 'ทั้งหมด'], ['draft', 'ร่างใบสั่งซื้อ'], ['ordered', 'รอส่งของ'], ['active', 'รับเข้าแล้ว'], ['cancelled', 'ยกเลิกแล้ว']];

export async function render(container, { user, params } = {}) {
    const isAdmin = user?.role === 'admin';
    let photos = []; // receipt evidence: [{ token, preview, mime?, name? }] — photos and .md files
    let header = emptyHeader();
    let items = [emptyItem()];
    let warnings = [];
    let source = 'manual';
    let models = [];
    let modelId = null;
    let busy = null; // 'upload' | 'extract' | 'save'
    let ocr = null; // { model } when receipt photos are read into Markdown by the OCR model first
    let extractStep = ''; // progress shown on the read button while reading with OCR
    let error = null;
    let success = null;
    let docs = [];
    let markup = 20;
    let buyers = []; // staff who may be named as the buyer (cashier / manager / admin)
    let viewing = null; // purchase doc shown in the modal
    let voucherReady = false; // ใบเบิกเงิน can be made (migration 0095 run)
    const canVoucher = user?.role !== 'executive'; // the executive role only reads
    const picked = new Map(); // purchases ticked for a ใบเบิกเงิน, kept across pages and filters: id => row
    let mdOpen = null; // { token, name, html } — a .md file opened in the detail modal
    let evidenceBusy = false;
    let editing = null; // { id, doc_no, ordered?, receive? } while the form holds a saved purchase (ordered: an order not delivered yet)
    // The list: status '' = everything but cancelled; range = when the receipt is dated.
    const list = { q: '', status: '', range: 'all', from: todayISO(), to: todayISO(), page: 1, per: 10, total: 0, counts: {} };
    try {
        const saved = JSON.parse(localStorage.getItem('purchase.list') || 'null');
        if (saved && PER_PAGE.includes(saved.per)) list.per = saved.per;
        if (saved && RANGES.some(([k]) => k === saved.range)) list.range = saved.range;
    } catch (e) { /* private mode / bad value */ }
    let searchTimer = null;
    let orderDraft = false; // a new form filled from an order document (the assistant's "ใบสั่งของ"): save as an order by default
    let formOpen = false; // the purchase form modal
    let previewTimer = null;

    /** Applies a server preview to an item; returns true if the row needs redrawing. */
    function applyPreview(it, p) {
        // Lines are for sale unless the user picks "ใช้ในกิจการ"; history only adds a hint.
        const hintBefore = it.prevSupply;
        it.prevSupply = p.previous_type === 'supply';
        it.match = p.match;
        // Checks of this line (unreadable name, flavour/size not matching, cost far off) and look-alike products.
        const checksBefore = JSON.stringify([it.checks || [], (it.candidates || []).map((c) => c.product_id)]);
        it.checks = p.warnings || [];
        it.candidates = p.candidates || [];
        const checksChanged = checksBefore !== JSON.stringify([it.checks, it.candidates.map((c) => c.product_id)]);
        // A known pack barcode fills in how many pieces the pack holds.
        const packFilled = !it.packFixed && p.pack_size > 1 && Number(it.pack_size) <= 1;
        if (packFilled) it.pack_size = p.pack_size;
        it.suggested = p.match ? normalPrice(p.match) : p.suggested_price;
        // Restocking an existing product keeps its normal sale price (a promotion is for its own round only);
        // only a new product gets a preset or suggested one.
        if (!it.priceTouched && !it.promo) it.sale_price = (p.match ? it.suggested : it.presetPrice || it.suggested) || 0;
        if (it.promo && !(Number(it.regular_price) > 0)) it.regular_price = it.suggested || 0;
        return hintBefore !== it.prevSupply || packFilled || checksChanged;
    }

    /** The line's checks from the server, shown under its status (each one is worth a look before saving). */
    function checksHtml(it) {
        if (!it.checks?.length) return '';
        return `<ul class="pc-line-checks" style="margin:4px 0 0;padding-left:16px;max-width:220px;font-size:11.5px;color:var(--warn)">
          ${it.checks.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
    }

    try {
        // Cheapest vision model first (unpriced models last) so the default costs the least.
        const price = (m) => (m.price_in == null || m.price_out == null ? Infinity : m.price_in + m.price_out);
        const res = await api.get('/ai/models');
        ocr = res.ocr || null;
        // With OCR, any model can turn the text into items; otherwise it must read photos itself.
        models = res.data.filter((m) => ocr || m.supports_vision).sort((a, b) => price(a) - price(b));
        // The admin's default model goes first when it can read photos.
        const def = models.find((m) => m.id === res.default_id);
        if (def) models = [def, ...models.filter((m) => m !== def)];
    } catch (e) { models = []; }
    try {
        const saved = Number(localStorage.getItem('purchase.model'));
        modelId = models.some((m) => m.id === saved) ? saved : (models[0]?.id ?? null);
    } catch (e) { modelId = models[0]?.id ?? null; }

    // The assistant's "แก้ไขในฟอร์ม" stores a draft and (re)opens this route.
    loadDraftFromAssistant();
    await loadDocs();
    draw();
    if (items.some((i) => i.name)) refreshPreview();
    if (params?.edit) await openFromLink(params.edit);

    /** #/purchase?edit=ID (a document's edit button elsewhere): that purchase opens in the form. */
    async function openFromLink(id) {
        // Opened once: reloading the page or coming back to it later shows the plain list.
        history.replaceState(null, '', '#/purchase');
        try {
            const d = (await api.get(`/purchases/${encodeURIComponent(id)}`)).data;
            if (d.status === 'cancelled') {
                alertDialog(`ใบซื้อ ${d.doc_no} ถูกยกเลิกแล้ว แก้ไขไม่ได้`, { tone: 'error' });
                return;
            }
            startEdit(d);
        } catch (e) { alertDialog(e.message, { tone: 'error' }); }
    }

    function loadDraftFromAssistant() {
        let draft = null;
        try {
            draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
            sessionStorage.removeItem(DRAFT_KEY);
        } catch (e) { draft = null; }
        if (draft) {
            applyDraft(draft, draft.files ? draft.files.map(evidence) : (draft.attachments || []).map((token) => ({ token, preview: attachmentUrl(token) })));
            formOpen = true;
        }
    }

    function applyDraft(d, newPhotos) {
        header = {
            ...emptyHeader(),
            supplier_name: d.supplier_name || '', supplier_tax_id: d.supplier_tax_id || '', receipt_no: d.receipt_no || '',
            receipt_date: d.receipt_date || '', discount: d.discount || 0, vat: d.vat || 0, total: d.total || 0, note: d.note || '',
        };
        items = (d.items || []).map((it) => ({
            ...emptyItem(), name: it.product_name || it.name, receipt_name: it.name, pack_size: it.pack_size || 1,
            item_type: it.item_type === 'supply' ? 'supply' : 'stock', typeTouched: !!it.item_type,
            barcode: it.barcode || '', qty: it.qty, unit_cost: it.unit_cost,
            line_total: it.line_total, ...costParts(it), sale_price: it.sale_price || 0, presetPrice: Number(it.sale_price) || 0,
            ...(it.promo ? { promo: true, regular_price: Number(it.regular_price) || 0, priceTouched: true } : {}),
        }));
        if (!items.length) items = [emptyItem()];
        warnings = d.warnings || [];
        source = 'ai';
        orderDraft = !!d.order;
        if (newPhotos) photos = newPhotos;
    }

    /** Loads a saved purchase into the form; saving then updates it in place. */
    function startEdit(d, { receive = false } = {}) {
        const ordered = d.status === 'ordered' || d.status === 'draft';
        editing = { id: Number(d.id), doc_no: d.doc_no, ordered, draft: d.status === 'draft', receive: ordered && receive, orig: d };
        header = {
            ...emptyHeader(),
            supplier_name: d.supplier_name || '', supplier_tax_id: d.supplier_tax_id || '', receipt_no: d.receipt_no || '',
            receipt_date: d.receipt_date || '', discount: Number(d.discount) || 0, vat: Number(d.vat) || 0, total: Number(d.total) || 0, note: d.note || '',
            funding: ['profit', 'stock'].includes(d.funding) ? d.funding : 'capital',
            buyer_id: d.buyer_id ? String(d.buyer_id) : '',
            from_drawer: d.from_drawer === false ? '0' : '1',
        };
        // An order keeps its lines as entered: a line paired with a product stays paired.
        if (ordered) {
            items = (d.order_lines || []).map((it) => ({
                ...emptyItem(), name: it.product_name || it.name, receipt_name: it.name || '',
                item_type: it.item_type === 'supply' ? 'supply' : 'stock', typeTouched: true,
                pack_size: Number(it.pack_size) || 1, barcode: it.barcode || '', qty: Number(it.qty), unit_cost: Number(it.unit_cost),
                line_total: Number(it.line_total), sale_price: Number(it.sale_price) || 0, presetPrice: Number(it.sale_price) || 0,
                pickedId: it.product_id ? Number(it.product_id) : null, forceNew: !!it.new_product, packFixed: !!it.pack_fixed,
                priceTouched: !!it.change_price, // a new price typed in when ordering stays
                ...(it.promo ? { promo: true, regular_price: Number(it.regular_price) || 0, priceTouched: true } : {}),
            }));
            // Receiving: the delivery date, unless the order already carries the receipt's own date.
            if (editing.receive && !header.receipt_date) header.receipt_date = todayISO();
        } else items = d.items.map((it) => {
            const name = (it.item_type === 'stock' && it.product_name) || it.receipt_name;
            return {
                ...emptyItem(), name, origName: name, product_id: it.product_id ? Number(it.product_id) : null,
                receipt_name: it.receipt_name, item_type: it.item_type === 'supply' ? 'supply' : 'stock', typeTouched: true,
                pack_size: Number(it.pack_size) || 1, barcode: it.barcode || '', qty: Number(it.qty), unit_cost: Number(it.unit_cost),
                line_total: Number(it.line_total), sale_price: Number(it.sale_price) || 0, priceTouched: it.item_type === 'stock',
                promo: it.item_type === 'stock' && Number(it.is_promo) === 1, regular_price: Number(it.regular_price) || 0,
                packFixed: true, orig: it, // the saved line: compared on save (review of the changes)
                // Price as saved on this purchase: saving the edit leaves the product's current price alone unless changed here.
                keepPrice: it.item_type === 'stock',
            };
        });
        if (!items.length) items = [emptyItem()];
        photos = d.images.map(evidence);
        warnings = [];
        source = d.source;
        viewing = null;
        error = null;
        success = null;
        formOpen = true;
        draw();
        refreshPreview();
    }

    function clearForm() {
        photos = []; header = emptyHeader(); items = [emptyItem()]; warnings = []; source = 'manual'; editing = null; orderDraft = false;
    }

    async function loadDocs() {
        const p = new URLSearchParams({ q: list.q, status: list.status, range: list.range, page: list.page, per: list.per });
        if (list.range === 'custom') { p.set('from', list.from); p.set('to', list.to); }
        const res = await api.get(`/purchases?${p}`);
        docs = res.data;
        list.total = res.total ?? docs.length;
        list.counts = res.counts || {};
        markup = res.markup_percent;
        buyers = res.buyers || buyers;
        voucherReady = !!res.voucher_ready;
        // A ticked purchase seen again: take its current figures, or drop it when it can no longer be claimed.
        docs.forEach((d) => {
            if (!picked.has(Number(d.id))) return;
            if (d.can_voucher) picked.set(Number(d.id), d);
            else picked.delete(Number(d.id));
        });
        // A page past the end (e.g. after cancelling the last one on it): go back to the last page.
        const last = Math.max(1, Math.ceil(list.total / list.per));
        if (list.page > last) {
            list.page = last;
            await loadDocs();
        }
    }

    async function reloadList() {
        try { localStorage.setItem('purchase.list', JSON.stringify({ per: list.per, range: list.range })); } catch (e) { /* private mode */ }
        try {
            await loadDocs();
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
        draw();
    }

    function filtersHtml() {
        const n = (k) => (k === '' ? Object.entries(list.counts).filter(([s]) => s !== 'cancelled').reduce((t, [, v]) => t + v, 0) : list.counts[k] || 0);
        return `
        <section class="card card-pad pc-filters">
          <div class="actions-row">
            <input type="search" id="pc-q" class="search-input" placeholder="🔍 ค้นหาเลขที่ ร้าน/ผู้ขาย เลขใบเสร็จ หรือสินค้า" value="${escapeHtml(list.q)}">
            <select id="pc-range" title="ช่วงวันที่ในใบเสร็จ">${RANGES.map(([k, l]) => `<option value="${k}" ${k === list.range ? 'selected' : ''}>${l}</option>`).join('')}</select>
            ${list.range === 'custom' ? `<input type="date" id="pc-from" value="${escapeHtml(list.from)}"> ถึง <input type="date" id="pc-to" value="${escapeHtml(list.to)}">` : ''}
          </div>
          <div class="tabs" role="group" aria-label="สถานะ" style="margin-top:10px">
            ${STATUSES.map(([k, l]) => `<button type="button" class="tab-btn ${k === list.status ? 'active' : ''}" data-list-status="${k}">${l} (${n(k)})</button>`).join('')}
          </div>
        </section>`;
    }

    function pagerHtml() {
        const pages = Math.max(1, Math.ceil(list.total / list.per));
        const from = list.total ? (list.page - 1) * list.per + 1 : 0;
        const to = Math.min(list.total, list.page * list.per);
        // First, last and the pages around the current one.
        const nums = [...new Set([1, list.page - 1, list.page, list.page + 1, pages])].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b);
        const btns = nums.map((p, i) => `${i && p - nums[i - 1] > 1 ? '<span class="muted">…</span>' : ''}<button type="button" class="btn ${p === list.page ? '' : 'secondary'} sm" data-page="${p}" ${p === list.page ? 'aria-current="page"' : ''}>${p}</button>`).join('');
        return `
        <div class="pc-pager">
          <span class="muted">แสดง ${from}–${to} จาก ${list.total} ใบ</span>
          <label class="muted">ต่อหน้า <select id="pc-per">${PER_PAGE.map((p) => `<option value="${p}" ${p === list.per ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
          <span class="actions-row" style="gap:4px">
            <button type="button" class="btn secondary sm" data-page="${list.page - 1}" ${list.page <= 1 ? 'disabled' : ''} aria-label="หน้าก่อน">‹</button>
            ${btns}
            <button type="button" class="btn secondary sm" data-page="${list.page + 1}" ${list.page >= pages ? 'disabled' : ''} aria-label="หน้าถัดไป">›</button>
          </span>
        </div>`;
    }

    // ---------------- Rendering ----------------

    /** The purchase form, shown on a modal from «+ ซื้อสินค้าเข้าร้าน» or «แก้ไข». */
    function formHtml() {
        const subtotal = round2(items.reduce((s, i) => s + Number(i.line_total || 0), 0));
        return `
        <div class="modal-backdrop">
          <div class="modal pc-modal" role="dialog" aria-modal="true" aria-labelledby="pc-form-title">
            <div class="modal-head">
              <h2 id="pc-form-title">${editing?.receive ? `รับสินค้าตามใบสั่งซื้อ ${escapeHtml(editing.doc_no)}`
                  : editing?.draft ? `ร่างใบสั่งซื้อ ${escapeHtml(editing.doc_no)}`
                  : editing?.ordered ? `แก้ไขใบสั่งซื้อ ${escapeHtml(editing.doc_no)}`
                  : editing ? `แก้ไขใบซื้อ ${escapeHtml(editing.doc_no)}` : orderDraft ? 'บันทึกใบสั่งซื้อ (รอร้านมาส่ง)' : 'ซื้อสินค้าเข้าร้าน'}</h2>
              <button type="button" class="modal-close" data-close-form title="ปิด" aria-label="ปิด">✕</button>
            </div>
            <div class="modal-body pc-modal-body">
        ${editing?.ordered ? `<div class="pc-warn" style="margin:0">
          <div><b>${editing.receive ? 'ตรวจสินค้าที่มาส่งกับใบสั่งซื้อ' : editing.draft ? 'ร่างใบสั่งซื้อ ยังไม่ได้สั่ง' : 'ใบสั่งซื้อ รอร้านมาส่ง'} ${escapeHtml(editing.doc_no)}</b><br>
            <span style="font-size:12.5px">${editing.receive
                ? 'แก้จำนวน/ราคาให้ตรงกับของที่ได้รับจริงและใบเสร็จ/ใบส่งของ (หรือแนบใบเสร็จแล้วกด <b>✨ ตรวจกับใบเสร็จด้วย AI</b>) แล้วกด <b>ยืนยันรับสินค้าเข้าสต๊อก</b> — สินค้าจะเข้าสต๊อกและบันทึกเป็นใบซื้อ (เลขที่เดิม)'
                : editing.draft
                    ? 'เพิ่ม/แก้รายการได้ (หรือเลือกสินค้าเพิ่มจากหน้าสต๊อกสินค้า) เมื่อสั่งซื้อกับร้านเรียบร้อยแล้ว กด <b>ยืนยันสั่งซื้อแล้ว</b> สถานะจะเป็นรอรับของ'
                    : 'ใบสั่งซื้อยังไม่เข้าสต๊อก แก้ไขรายการได้จนกว่าจะยืนยันรับสินค้า'}</span></div>
        </div>` : editing ? `<div class="pc-warn" style="margin:0">
          <div><b>กำลังแก้ไขใบซื้อ ${escapeHtml(editing.doc_no)}</b><br>
            <span style="font-size:12.5px">เมื่อบันทึก ระบบจะหักสต๊อกตามใบเดิมออกแล้วรับเข้าตามรายการใหม่ (เลขที่ใบซื้อเดิม) — สินค้าที่ขายไปแล้วอาจทำให้สต๊อกติดลบ · สินค้าที่ตรวจนับหลังวันที่ในใบเสร็จคงยอดตามที่นับ</span></div>
        </div>` : orderDraft ? `<div class="pc-warn" style="margin:0">
          <div><b>ใบสั่งของ</b><br><span style="font-size:12.5px">บันทึกเป็นใบสั่งซื้อ (สั่งแล้ว รอรับของ) สินค้ายังไม่เข้าสต๊อก เมื่อร้านมาส่งของ กด <b>รับสินค้า</b> ที่ใบสั่งซื้อในรายการเพื่อยืนยันเข้าสต๊อก</span></div>
        </div>` : ''}

        <section class="card card-pad">
          <div class="step-title"><span class="step-num">1</span><h2>หลักฐานใบเสร็จ</h2>
            <span class="muted" style="font-size:12.5px;margin-left:auto">รูปภาพ หรือไฟล์ .md · ${photos.length}/${MAX_PHOTOS} ไฟล์</span></div>
          <div class="pc-photos" id="pc-photos">
            ${photos.map((p, i) => `
              <div class="pc-photo">
                ${isImage(p) ? `<img src="${escapeHtml(p.preview)}" alt="รูปที่ ${i + 1}">` : fileTileHtml(p)}
                <span class="pc-photo-no">${i + 1}</span>
                <div class="pc-photo-tools">
                  <button type="button" data-move="${i}" data-dir="-1" title="เลื่อนขึ้นก่อน" ${i === 0 ? 'disabled' : ''}>◀</button>
                  <button type="button" data-move="${i}" data-dir="1" title="เลื่อนไปหลัง" ${i === photos.length - 1 ? 'disabled' : ''}>▶</button>
                  <button type="button" data-remove-photo="${i}" title="ลบรูป">✕</button>
                </div>
              </div>`).join('')}
            ${photos.length < MAX_PHOTOS ? `
              <label class="pc-add" title="เพิ่มรูปใบเสร็จ หรือไฟล์ .md สรุปการซื้อ (วางรูปด้วย Ctrl+V ได้)">
                <input type="file" accept="${ACCEPT_EVIDENCE}" multiple id="pc-file" hidden>
                <span style="font-size:26px;line-height:1">＋</span>
                <span>${busy === 'upload' ? 'กำลังอัปโหลด...' : 'เพิ่มรูป / .md'}</span>
              </label>` : ''}
          </div>
          <div class="actions-row" style="margin-top:14px">
            ${models.length ? `
              <select id="pc-model" class="pc-select" title="${ocr ? `อ่านรูปด้วย OCR (${escapeHtml(ocr.model)}) แล้วใช้โมเดลนี้แยกรายการสินค้า` : 'โมเดลที่ใช้อ่านรูป'}">
                ${models.map((m) => `<option value="${m.id}" ${m.id === modelId ? 'selected' : ''}>${escapeHtml(m.label)} · ${escapeHtml(m.provider_name)}</option>`).join('')}
              </select>
              <button type="button" class="btn" id="pc-extract" ${photos.length && !busy ? '' : 'disabled'}
                title="${editing?.ordered ? 'อ่านใบเสร็จแล้วเทียบกับรายการในใบสั่งซื้อ ให้ตรวจก่อนปรับ' : 'อ่านรูปใบเสร็จ หรือไฟล์ .md เป็นรายการสินค้า'}">
                ${busy === 'extract' ? escapeHtml(extractStep || 'กำลังอ่านใบเสร็จ...') : editing?.ordered ? '✨ ตรวจกับใบเสร็จด้วย AI' : '✨ อ่านใบเสร็จด้วย AI'}
              </button>`
            : '<span class="muted" style="font-size:13px">ยังไม่มีโมเดล AI ที่อ่านรูปได้ — เปิดใช้ได้ที่หน้า "ตั้งค่าผู้ช่วย AI" (ติ๊ก "อ่านรูป") หรือกรอกรายการเองด้านล่าง</span>'}
          </div>
          ${editing?.ordered && models.length ? `<div class="muted" style="font-size:12.5px;margin-top:8px">ซื้อ/รับของได้ไม่ตรงกับใบสั่งซื้อ? แนบรูปใบเสร็จหรือไฟล์ .md ของที่ได้จริง แล้วกด <b>✨ ตรวจกับใบเสร็จด้วย AI</b>
            ระบบจะเทียบทีละรายการ — จำนวน ราคาทุน รายการที่ไม่ได้รับ และรายการที่ได้เพิ่ม — ให้ตรวจก่อนปรับรายการในฟอร์ม${photos.some((p) => p.fresh) ? ' (อ่านเฉพาะไฟล์ที่แนบเพิ่มครั้งนี้)' : ''}</div>` : ''}
        </section>

        <section class="card card-pad">
          <div class="step-title"><span class="step-num">2</span><h2>ข้อมูลใบเสร็จ</h2></div>
          <div class="form-grid">
            <div class="field" style="grid-column:span 2"><label for="pc-supplier">ร้าน/ผู้ขาย</label>
              <div class="ac">
                <input id="pc-supplier" data-h="supplier_name" value="${escapeHtml(header.supplier_name)}" placeholder="พิมพ์ค้นหาจากร้านที่เคยซื้อ หรือชื่อร้านใหม่" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="pc-supplier-list">
                <div class="ac-list" id="pc-supplier-list" role="listbox" hidden></div>
              </div>
            </div>
            <label class="field">เลขประจำตัวผู้เสียภาษี <input data-h="supplier_tax_id" value="${escapeHtml(header.supplier_tax_id)}"></label>
            <label class="field">เลขที่ใบเสร็จ <input data-h="receipt_no" value="${escapeHtml(header.receipt_no)}"></label>
            <label class="field">${editing?.receive ? 'วันที่รับสินค้า / ในใบเสร็จ' : editing?.ordered || orderDraft ? 'วันที่สั่ง / ในใบสั่งของ' : 'วันที่ในใบเสร็จ'} <input data-h="receipt_date" type="date" value="${escapeHtml(header.receipt_date)}"></label>
            <label class="field">หมายเหตุ <input data-h="note" value="${escapeHtml(header.note)}"></label>
            <label class="field">ซื้อด้วยเงิน
              <select data-h="funding">
                <option value="capital" ${header.funding === 'capital' ? 'selected' : ''}>เงินลงทุน (นับเป็นงบลงทุน)</option>
                <option value="profit" ${header.funding === 'profit' ? 'selected' : ''}>เงินกำไรของกิจการ</option>
                ${isAdmin || header.funding === 'stock' ? `<option value="stock" ${header.funding === 'stock' ? 'selected' : ''} ${isAdmin ? '' : 'disabled'}>สินค้าคงค้างในร้าน (ไม่ได้ซื้อใหม่)</option>` : ''}
              </select>
              <span class="muted" style="font-size:11.5px;font-weight:400" data-funding-hint>${fundingHint()}</span></label>
            <label class="field">ผู้ซื้อ
              <select data-h="buyer_id">
                <option value="">— ไม่ระบุ —</option>
                ${buyers.map((u) => `<option value="${u.id}" ${String(u.id) === String(header.buyer_id) ? 'selected' : ''}>${escapeHtml(u.full_name)} (${BUYER_ROLE[u.role] || escapeHtml(u.role)})</option>`).join('')}
              </select>
              <span class="muted" style="font-size:11.5px;font-weight:400">พนักงาน ผู้จัดการ หรือผู้ดูแลระบบที่ไปซื้อของ</span></label>
            ${isAdmin ? `<label class="field" data-drawer-field ${header.funding === 'stock' ? 'hidden' : ''}>จ่ายจากเงินในลิ้นชัก
              <select data-h="from_drawer">
                <option value="1" ${header.from_drawer !== '0' ? 'selected' : ''}>ใช้เงินในลิ้นชักของวันที่ในใบเสร็จ</option>
                <option value="0" ${header.from_drawer === '0' ? 'selected' : ''}>ไม่ได้ใช้เงินในลิ้นชัก</option>
              </select>
              <span class="muted" style="font-size:11.5px;font-weight:400">ใช้เงินในลิ้นชักจะหักจากเงินสดในลิ้นชักในสรุปบัญชีรายวัน</span></label>` : ''}
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="step-title" style="margin:0"><span class="step-num">3</span><h2>รายการสินค้า (${items.length})</h2></div>
            <button type="button" class="btn secondary sm" id="pc-add-row">+ เพิ่มรายการ</button>
          </div>
          <div class="table-wrap"><table class="pc-items">
            <thead><tr><th>#</th><th style="min-width:200px">ชื่อสินค้า (ขายแยกชิ้น)</th><th title="ซื้อมาขาย หรือซื้อมาใช้ในกิจการ (บันทึกเป็นต้นทุน ไม่เข้าสต๊อก)">ประเภท</th><th title="บาร์โค้ดที่พิมพ์ในใบเสร็จ (สินค้าแพ็คคือบาร์โค้ดของแพ็ค)">บาร์โค้ด (ใบเสร็จ)</th><th class="num">จำนวนซื้อ</th><th class="num" title="จำนวนชิ้นใน 1 แพ็ค/หน่วยที่ซื้อ (ไม่ใช่แพ็ค = 1)">ชิ้น/แพ็ค</th><th class="num">ทุน/หน่วยซื้อ</th><th class="num">รวม</th><th class="num">เข้าสต๊อก</th><th class="num">ทุน/ชิ้น</th><th class="num">ราคาขาย/ชิ้น</th><th>สถานะ</th><th></th></tr></thead>
            <tbody>
              ${items.map((it, i) => `
                <tr data-row="${i}">
                  <td class="muted">${i + 1}</td>
                  <td><input data-f="name" value="${escapeHtml(it.name)}">${it.receipt_name && it.receipt_name !== it.name ? `<div class="muted" style="font-size:11.5px;margin-top:2px" title="ชื่อตามใบเสร็จ">ใบเสร็จ: ${escapeHtml(it.receipt_name)}</div>` : ''}</td>
                  <td><select data-type class="pc-type ${it.item_type === 'supply' ? 'supply' : ''}">
                    <option value="stock" ${it.item_type === 'stock' ? 'selected' : ''}>เพื่อขาย</option>
                    <option value="supply" ${it.item_type === 'supply' ? 'selected' : ''}>ใช้ในกิจการ</option>
                  </select>${it.prevSupply && it.item_type === 'stock' ? '<div class="muted" style="font-size:11px;margin-top:2px" title="ใบซื้อก่อนหน้าบันทึกรายการนี้เป็นใช้ในกิจการ">เคยบันทึกเป็นใช้ในกิจการ</div>' : ''}</td>
                  <td><input data-f="barcode" data-barcode autocomplete="off" value="${escapeHtml(it.barcode)}" style="width:130px"></td>
                  <td><input data-f="qty" type="number" min="1" step="1" value="${it.qty}" class="num" style="width:70px"></td>
                  <td><input data-f="pack_size" type="number" min="1" step="1" value="${it.pack_size}" class="num" style="width:62px"></td>
                  <td><input data-f="unit_cost" type="number" min="0" step="0.01" value="${it.unit_cost}" class="num" style="width:90px"></td>
                  <td><input data-f="line_total" type="number" min="0" step="0.01" value="${it.line_total}" class="num" style="width:95px"><div data-break>${breakdownHtml(it)}</div></td>
                  <td class="num" data-units style="white-space:nowrap">${unitsHtml(it)}</td>
                  <td class="num" data-piece style="white-space:nowrap">${pieceHtml(it)}</td>
                  <td>${it.item_type === 'supply'
                    ? '<span class="muted" title="ใช้ในกิจการ ไม่มีราคาขาย">—</span>'
                    : `${priceModeHtml(it)}
                       <input data-f="sale_price" type="number" min="0" step="0.25" value="${it.sale_price || ''}" placeholder="${it.promo ? 'ราคาโปร' : it.suggested || ''}" class="num ${priceClass(it)}" style="width:85px" title="${it.promo ? 'ราคาโปรโมชัน/ชิ้น ขายในรอบนี้' : 'ราคาขายปกติ/ชิ้น'}">
                       ${it.promo ? `<label class="pc-reg" title="ราคาปกติ/ชิ้น เก็บไว้ใช้เมื่อหมดโปรโมชัน">ปกติ <input data-f="regular_price" type="number" min="0" step="0.25" value="${it.regular_price || ''}" class="num" style="width:62px"></label>` : ''}
                       <div data-price-tag>${priceTagHtml(it)}</div>`}</td>
                  <td data-status>${statusHtml(it)}</td>
                  <td><button type="button" class="btn secondary sm" data-remove-row="${i}" title="ลบรายการ">✕</button></td>
                </tr>`).join('')}
            </tbody>
          </table></div>
          <div class="pc-summary" id="pc-summary">${summaryHtml(subtotal)}</div>
          <div style="padding:0 18px 12px">${pricingHelpHtml()}</div>
          <div style="padding:0 18px 18px">
            ${warnings.length ? `<div class="pc-warn"><b>ข้อสังเกตจาก AI</b><ul>${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>` : ''}
            ${error ? `<div class="error-box" style="margin-bottom:12px">${escapeHtml(error)}</div>` : ''}
          </div>
        </section>

            </div>
            <div class="modal-foot">
              <button type="button" class="btn secondary" id="pc-reset">${editing ? 'ยกเลิกการแก้ไข' : 'ล้างฟอร์ม'}</button>
              ${saveButtonsHtml()}
            </div>
          </div>
        </div>`;
    }

    /** New form: save as received (stock in now) or as an order; an order: save it, or confirm the delivery. */
    function saveButtonsHtml() {
        const wait = busy ? 'disabled' : '';
        const label = (mode, text) => (busy === mode ? 'กำลังบันทึก...' : text);
        if (editing?.draft) {
            const receive = `<button type="button" class="btn ${editing.receive ? '' : 'secondary'}" data-save="receive" ${wait} title="ซื้อ/ได้รับของแล้ว: เข้าสต๊อกตามรายการนี้">${label('receive', '✓ ยืนยันรับสินค้าเข้าสต๊อก')}</button>`;
            const place = `<button type="button" class="btn ${editing.receive ? 'secondary' : ''}" data-save="place" ${wait} title="สั่งซื้อกับร้านแล้ว: สถานะเป็นรอรับของ">${label('place', '✓ บันทึกและยืนยันสั่งซื้อแล้ว')}</button>`;
            return `<span class="actions-row">
              <button type="button" class="btn secondary" data-save="order" ${wait}>${label('order', 'บันทึกร่าง')}</button>
              ${editing.receive ? place + receive : receive + place}</span>`;
        }
        if (editing?.ordered) {
            const order = `<button type="button" class="btn ${editing.receive ? 'secondary' : ''}" data-save="order" ${wait}>${label('order', `บันทึกใบสั่งซื้อ ${escapeHtml(editing.doc_no)}`)}</button>`;
            const receive = `<button type="button" class="btn ${editing.receive ? '' : 'secondary'}" data-save="receive" ${wait} title="ของมาส่งแล้ว: เข้าสต๊อกตามรายการนี้">${label('receive', '✓ ยืนยันรับสินค้าเข้าสต๊อก')}</button>`;
            return `<span class="actions-row">${order}${receive}</span>`;
        }
        if (editing) return `<button type="button" class="btn" data-save="purchase" ${wait}>${label('purchase', `บันทึกการแก้ไข ${escapeHtml(editing.doc_no)}`)}</button>`;
        // A supplier's order document is an order already placed; one typed here starts as a draft.
        const order = `<button type="button" class="btn ${orderDraft ? '' : 'secondary'}" data-save="order" ${wait} title="ยังไม่เข้าสต๊อก${orderDraft ? '' : ' — เพิ่มรายการได้อีก แล้วกด ยืนยันสั่งซื้อแล้ว เมื่อสั่งกับร้านเรียบร้อย'}">${label('order', orderDraft ? 'บันทึกใบสั่งซื้อ (สั่งแล้ว รอรับของ)' : 'บันทึกเป็นร่างใบสั่งซื้อ')}</button>`;
        const purchase = `<button type="button" class="btn ${orderDraft ? 'secondary' : ''}" data-save="purchase" ${wait}>${label('purchase', 'บันทึกใบซื้อ (ได้รับของแล้ว)')}</button>`;
        return `<span class="actions-row">${orderDraft ? purchase + order : order + purchase}</span>`;
    }

    /**
     * Where the open modals are scrolled to (the form's body, its items table sideways, the
     * detail modal). draw() rebuilds the page, so an action on one row (pairing a product,
     * new product, price mode...) would jump back to the top; this puts it back where it was.
     */
    // No CSS :has() here: older Chrome on the shop's tablets throws on it and the page won't open.
    function itemsWrap() {
        const items = container.querySelector('.pc-items');
        const wrap = items && items.parentElement;
        return wrap && wrap.classList.contains('table-wrap') ? wrap : null;
    }
    function viewBody() {
        for (const bd of container.querySelectorAll('.modal-backdrop')) {
            if (!bd.querySelector('.pc-modal')) return bd.querySelector('.modal-body');
        }
        return null;
    }
    function scrollState() {
        const pos = (el) => (el ? { top: el.scrollTop, left: el.scrollLeft } : null);
        return {
            title: container.querySelector('#pc-form-title')?.textContent || '',
            form: pos(container.querySelector('.pc-modal-body')),
            table: pos(itemsWrap()),
            view: pos(viewBody()),
            page: window.scrollY,
        };
    }
    function restoreScroll(s) {
        const sameForm = s.form && (container.querySelector('#pc-form-title')?.textContent || '') === s.title;
        const body = sameForm && container.querySelector('.pc-modal-body');
        if (body) body.scrollTop = s.form.top;
        const wrap = sameForm && s.table && itemsWrap();
        if (wrap) wrap.scrollLeft = s.table.left;
        const view = s.view && viewBody();
        if (view) view.scrollTop = s.view.top;
        if (Math.abs(window.scrollY - s.page) > 1) window.scrollTo(0, s.page);
    }

    function draw() {
        const keep = scrollState();
        drawPage();
        restoreScroll(keep);
    }

    function voucherOn() {
        return voucherReady && canVoucher;
    }

    /** What is ticked so far, with the button that makes a ใบเบิกเงิน of it. */
    function pickBarHtml() {
        if (!picked.size) return '';
        const total = [...picked.values()].reduce((s, d) => s + Math.round(Number(d.total) * 100), 0) / 100;
        return `<div class="pc-pickbar"><span>เลือก <b>${picked.size}</b> ใบ · รวม <b>฿ ${money(total)}</b></span>
          <span class="actions-row"><button type="button" class="btn secondary sm" data-pick-clear>ล้างที่เลือก</button>
          <button type="button" class="btn sm" data-pick-make>สร้างใบเบิกเงิน</button></span></div>`;
    }

    function pickCellHtml(d) {
        if (!voucherOn()) return '';
        return `<td class="pc-pick">${d.can_voucher ? `<label title="เลือกไปสร้างใบเบิกเงิน"><input type="checkbox" data-pick="${d.id}" ${picked.has(Number(d.id)) ? 'checked' : ''} aria-label="เลือก ${escapeHtml(d.doc_no)} ไปสร้างใบเบิกเงิน"></label>`
            : d.voucher ? `<input type="checkbox" disabled title="อยู่ในใบเบิกเงิน ${escapeHtml(d.voucher.doc_no)} แล้ว" aria-label="อยู่ในใบเบิกเงินแล้ว">` : ''}</td>`;
    }

    /** Redraws only the ticks and the bar, so ticking never moves the page. */
    function refreshPicks() {
        const bar = container.querySelector('#pc-pickbar');
        if (!bar) return;
        bar.innerHTML = pickBarHtml();
        const boxes = [...container.querySelectorAll('[data-pick]')];
        boxes.forEach((b) => { b.checked = picked.has(Number(b.dataset.pick)); });
        const all = container.querySelector('[data-pick-all]');
        if (all) {
            const n = boxes.filter((b) => b.checked).length;
            all.disabled = !boxes.length;
            all.checked = boxes.length > 0 && n === boxes.length;
            all.indeterminate = n > 0 && n < boxes.length;
        }
        bar.querySelector('[data-pick-clear]')?.addEventListener('click', () => { picked.clear(); refreshPicks(); });
        bar.querySelector('[data-pick-make]')?.addEventListener('click', () => openVoucherCreate([...picked.values()], {
            userName: user?.full_name || '',
            onDone: async (v) => {
                picked.clear();
                success = `สร้างใบเบิกเงิน ${v.doc_no} แล้ว: ${v.items.length} ใบ ยอด ฿${money(v.total)}`;
                await reloadList();
                showVoucher(v.id);
            },
        }));
    }

    function showVoucher(id) {
        openVoucher(id, { canEdit: canVoucher, onChange: voucherChanged });
    }

    async function voucherChanged(v) {
        success = `ยกเลิกใบเบิกเงิน ${v.doc_no} แล้ว เลือกใบซื้อไปสร้างใบเบิกเงินใหม่ได้`;
        viewing = null;
        await reloadList();
    }

    function drawPage() {
        const waiting = list.counts.ordered || 0;
        const drafts = list.counts.draft || 0;
        container.innerHTML = `
        ${success ? `<div class="pill ok" style="font-size:13px;padding:8px 14px">${escapeHtml(success)}</div>` : ''}
        <div class="hint"><div class="dot">i</div><div>
          บันทึกการซื้อสินค้าเข้าร้าน (สินค้าของร้านเอง ไม่ใช่ฝากขาย) — ถ่ายรูปใบเสร็จอย่างย่อแล้วให้ AI อ่านรายการให้ ตรวจแก้แล้วกดบันทึก
          ใบเสร็จยาวถ่ายต่อกันได้หลายรูป (เรียงจากบนลงล่าง ให้ขอบภาพซ้อนกันเล็กน้อย) ราคาในใบเสร็จคือ<b>ราคาทุน</b>
          ระบบตั้งราคาขายเริ่มต้นเป็นทุน + ${escapeHtml(markup)}% แก้ได้ทุกรายการ
        </div></div>
        <div class="actions-row" style="justify-content:space-between">
          <h2 style="font-size:15px;margin:0">ใบซื้อ${drafts ? ` <span class="pill muted" title="ร่างใบสั่งซื้อที่ยังไม่ได้สั่ง">ร่าง ${drafts} ใบ</span>` : ''}${waiting ? ` <span class="pill warn" title="ใบสั่งซื้อที่ร้านยังไม่มาส่ง">รอส่งของ ${waiting} ใบ</span>` : ''}</h2>
          <div class="actions-row">
            ${voucherReady ? '<button type="button" class="btn secondary" id="pc-vouchers" title="ใบเบิกเงินค่าซื้อสินค้าที่ไม่ได้ใช้เงินในลิ้นชัก">ใบเบิกเงิน</button>' : ''}
            <button type="button" class="btn secondary" id="pc-suppliers" title="รายชื่อร้าน/ผู้ขายที่เคยซื้อ รวมชื่อที่บันทึกไว้หลายแบบเป็นรายเดียว และกำหนดชื่อเล่น">รายชื่อร้าน/ผู้ขาย</button>
            <button type="button" class="btn" id="pc-open">+ ซื้อสินค้าเข้าร้าน</button>
          </div>
        </div>
        ${filtersHtml()}
        <section class="card">
          <div class="table-wrap"><table>
            <thead><tr>${voucherOn() ? '<th class="pc-pick"><label title="เลือกใบซื้อที่ไม่ได้ใช้เงินในลิ้นชักทั้งหมดในหน้านี้"><input type="checkbox" data-pick-all aria-label="เลือกทั้งหน้า"></label></th>' : ''}<th>เลขที่</th><th>วันที่ใบเสร็จ</th><th>ร้าน/ผู้ขาย</th><th class="num">รายการ</th><th class="num">ยอดสุทธิ</th><th class="num" title="ส่วนที่ซื้อมาใช้ในกิจการ (ต้นทุน)">ใช้ในกิจการ</th><th title="หลักฐานใบเสร็จ: รูปภาพ / ไฟล์ .md">หลักฐาน</th><th>บันทึกโดย</th><th></th></tr></thead>
            <tbody>
              ${docs.map((d) => `
                <tr class="${isCancelled(d) ? 'pc-cancelled' : ''}">
                  ${pickCellHtml(d)}
                  <td style="font-weight:600;white-space:nowrap">${escapeHtml(d.doc_no)} ${d.source === 'ai' ? '<span class="pill muted" title="อ่านจากใบเสร็จด้วย AI">AI</span>' : ''}${d.funding === 'profit' ? ' <span class="pill ok" title="ซื้อด้วยเงินกำไรของกิจการ ไม่นับเป็นงบลงทุน">เงินกำไร</span>' : ''}${d.funding === 'stock' ? ' <span class="pill muted" title="สินค้าคงค้างในร้าน ไม่ได้ซื้อใหม่ ไม่นับเป็นเงินที่จ่าย">สินค้าคงค้าง</span>' : ''}
                    ${isCancelled(d) ? `<span class="pill bad" title="${escapeHtml(d.cancel_reason || '')}">ยกเลิกแล้ว</span>` : ''}
                    ${isOrdered(d) ? '<span class="pill warn" title="ใบสั่งซื้อ ร้านยังไม่มาส่ง สินค้ายังไม่เข้าสต๊อก">รอส่งของ</span>' : ''}
                    ${isDraft(d) ? '<span class="pill muted" title="ยังไม่ได้สั่งกับร้าน เพิ่มรายการได้อีก">ร่างใบสั่งซื้อ</span>' : ''}
                    ${d.can_voucher ? '<div><span class="pill muted" style="font-size:11.5px">ไม่ได้ใช้เงินในลิ้นชัก</span></div>' : ''}
                    ${d.voucher ? `<div><button type="button" class="link-btn" data-voucher="${d.voucher.id}" title="ดูใบเบิกเงิน">ใบเบิก ${escapeHtml(d.voucher.doc_no)}</button></div>` : ''}</td>
                  <td>${d.receipt_date ? fmtDate(d.receipt_date) : '-'}</td>
                  <td>${escapeHtml(d.supplier_name)}${d.receipt_no ? `<div class="muted" style="font-size:12px">${escapeHtml(d.receipt_no)}</div>` : ''}</td>
                  <td class="num">${d.item_count}</td>
                  <td class="num"><span class="pc-total">${money(d.total)}</span></td>
                  <td class="num muted">${Number(d.supply_total) ? money(d.supply_total) : '-'}</td>
                  <td class="pc-ev-cell">${Number(d.image_count) || Number(d.file_count) ? `<button type="button" data-view="${d.id}" title="ดูหลักฐานใบเสร็จ">${[Number(d.image_count) ? `🖼 ${d.image_count}` : '', Number(d.file_count) ? `📄 ${d.file_count}` : ''].filter(Boolean).join(' ')}</button>` : ''}</td>
                  <td class="muted" style="font-size:12.5px">${escapeHtml(d.user_name || '')}<div>${fmtDateTime(d.created_at)}</div>${d.buyer_name ? `<div>ผู้ซื้อ: <b style="color:var(--text)">${escapeHtml(d.buyer_name)}</b></div>` : ''}</td>
                  <td style="white-space:nowrap"><button type="button" class="btn secondary sm" data-view="${d.id}">ดู</button>
                    ${isOrdered(d) ? `<button type="button" class="btn sm" data-receive="${d.id}" title="ของมาส่งแล้ว: ตรวจรายการแล้วยืนยันเข้าสต๊อก">รับสินค้า</button>` : ''}
                    ${isDraft(d) ? `<button type="button" class="btn sm" data-place="${d.id}" data-doc="${escapeHtml(d.doc_no)}" title="สั่งซื้อกับร้านเรียบร้อยแล้ว: เปลี่ยนเป็นรอรับของ">ยืนยันสั่งซื้อแล้ว</button>
                    <button type="button" class="btn secondary sm" data-receive="${d.id}" title="ซื้อของแล้ว: ตรวจกับใบเสร็จแล้วรับเข้าสต๊อก">รับสินค้า</button>` : ''}
                    ${isCancelled(d) ? '' : `<button type="button" class="btn secondary sm" data-edit="${d.id}" ${editing?.id === Number(d.id) ? 'disabled title="กำลังแก้ไขอยู่"' : ''}>แก้ไข</button>
                    <button type="button" class="btn secondary sm pc-cancel-btn" data-cancel="${d.id}" data-doc="${escapeHtml(d.doc_no)}">ยกเลิก</button>`}</td>
                </tr>`).join('') || `<tr><td colspan="${voucherOn() ? 10 : 9}" class="empty">${list.q || list.status || list.range !== 'all' ? 'ไม่พบใบซื้อตามเงื่อนไขที่เลือก' : 'ยังไม่มีใบซื้อ'}</td></tr>`}
            </tbody>
          </table></div>
          ${list.total > 0 ? pagerHtml() : ''}
        </section>
        <div id="pc-pickbar"></div>
        ${formOpen ? formHtml() : ''}
        ${viewing ? viewHtml(viewing) : ''}`;
        bind();
    }

    function isCancelled(d) {
        return d.status === 'cancelled';
    }
    function isOrdered(d) {
        return d.status === 'ordered';
    }
    function isDraft(d) {
        return d.status === 'draft';
    }

    function unitsOf(it) {
        return Math.max(0, Number(it.qty) || 0) * Math.max(1, Number(it.pack_size) || 1);
    }
    function pieceCost(it) {
        const units = unitsOf(it);
        return units ? round2(Number(it.line_total) / units) : 0;
    }
    /** How a line read from a receipt was costed: printed price, its own discounts, VAT added. */
    function costParts(r) {
        return { list_price: Number(r.list_price) || 0, line_discount: Number(r.line_discount) || 0, vat_added: Number(r.vat_added) || 0 };
    }
    /** The line's cost broken down, while it still adds up (a hand edit of the amounts drops it). */
    function breakdown(it) {
        const qty = Number(it.qty) || 0;
        const price = Number(it.list_price) || 0;
        const disc = Number(it.line_discount) || 0;
        const vat = Number(it.vat_added) || 0;
        if (!qty || !price || (!disc && !vat)) return null;
        const gross = round2(price * qty);
        return Math.abs(gross - disc + vat - Number(it.line_total)) <= 0.02 + 0.005 * qty ? { qty, price, gross, disc, vat } : null;
    }
    function breakdownHtml(it) {
        const b = breakdown(it);
        if (!b) return '';
        return `<div class="pc-break" title="ต้นทุนจริงของรายการ = ราคาตามใบเสร็จ − ส่วนลดของรายการ${b.vat ? ' + VAT' : ''}">ราคา ${b.qty > 1 ? `${b.qty} × ${money(b.price)}` : money(b.price)}${b.disc ? `<div class="pc-break-disc">− ส่วนลด ${money(b.disc)}</div>` : ''}${b.vat ? `<div>+ VAT ${money(b.vat)}</div>` : ''}</div>`;
    }
    /** Cost per piece; while the receipt's VAT is not yet in the lines, also what it will be with it. */
    function pieceHtml(it) {
        const units = unitsOf(it);
        const b = breakdown(it);
        const tip = units && b ? `(${money(b.gross)}${b.disc ? ` − ส่วนลด ${money(b.disc)}` : ''}${b.vat ? ` + VAT ${money(b.vat)}` : ''}) ÷ ${units} ชิ้น = ${money(pieceCost(it))}` : 'รวม ÷ จำนวนชิ้นที่เข้าสต๊อก';
        const subtotal = round2(items.reduce((s, i) => s + Number(i.line_total || 0), 0));
        const net = round2(subtotal - (Number(header.discount) || 0));
        const withVat = vatGap(subtotal) && net > 0 && units ? round2((Number(it.line_total) * (Number(header.total) || 0) / net) / units) : 0;
        return `<span title="${escapeHtml(tip)}">${money(pieceCost(it))}</span>${withVat
            ? `<div class="pc-break" title="ทุน/ชิ้นหลังรวม VAT (กดปุ่มรวม VAT เข้าต้นทุนด้านล่างเพื่อใช้ค่านี้)">รวม VAT ${money(withVat)}</div>`
            : b ? `<div class="pc-break" title="${escapeHtml(tip)}">ทุนจริง${b.vat ? ' รวม VAT' : ''}</div>` : ''}`;
    }
    function unitsHtml(it) {
        const pack = Math.max(1, Number(it.pack_size) || 1);
        if (it.item_type === 'supply') return '<span class="muted" style="font-size:12px">ไม่เข้าสต๊อก</span>';
        return pack > 1 ? `<b>${unitsOf(it)}</b> <span class="muted" style="font-size:11.5px">ชิ้น</span>` : `${unitsOf(it)}`;
    }

    /** A product's normal price: while it sells at a promotion price, the normal one kept aside. */
    function normalPrice(m) {
        return Number(m.regular_price) || Number(m.sale_price) || 0;
    }
    /** Normal / promotion price buttons: the product's normal price and its latest promotion price, when known. */
    function priceModeHtml(it) {
        const reg = it.match ? normalPrice(it.match) : 0;
        const promo = Number(it.match?.promo_price) || 0;
        return `<div class="pc-pmode" role="group" aria-label="ราคาขายรอบนี้">
          <button type="button" data-pmode="regular" class="${it.promo ? '' : 'on'}" aria-pressed="${!it.promo}" title="ขายราคาปกติ${reg ? ` ฿${money(reg)}` : ''}">ปกติ${reg ? ` ${money(reg)}` : ''}</button>
          <button type="button" data-pmode="promo" class="promo ${it.promo ? 'on' : ''}" aria-pressed="${it.promo}" title="${promo ? `ราคาโปรโมชันครั้งล่าสุด ฿${money(promo)}` : 'ผู้ผลิตจัดโปรโมชัน: ขายราคาโปรเฉพาะรอบนี้'}">โปร${promo ? ` ${money(promo)}` : ''}</button>
        </div>`;
    }
    /** Switches a line between the normal and the promotion price. */
    function setPriceMode(it, promo) {
        if (it.promo === promo) return;
        it.keepPrice = false;
        const reg = it.match ? normalPrice(it.match) : 0;
        if (promo) {
            it.regular_price = Number(it.regular_price) || reg || Number(it.sale_price) || Number(it.suggested) || 0;
            it.sale_price = Number(it.match?.promo_price) || 0;
            it.priceTouched = true;
        } else {
            it.sale_price = reg || Number(it.regular_price) || Number(it.sale_price) || 0;
            it.priceTouched = !it.match && !!it.sale_price;
        }
        it.promo = promo;
    }

    /** Restock lines compare the new selling price with the product's current one. */
    function priceDir(it) {
        if (it.item_type !== 'stock' || !it.match || it.promo) return null;
        const old = Number(it.match.sale_price) || 0;
        const cur = Number(it.sale_price) || old;
        return cur > old + 0.004 ? 'up' : cur < old - 0.004 ? 'down' : 'same';
    }
    function priceClass(it) {
        if (it.item_type === 'stock' && it.promo) return 'pc-price promo';
        const dir = priceDir(it);
        return dir ? `pc-price ${dir}` : '';
    }
    /**
     * The per-piece price saving this line sells at (as the server decides it): an existing
     * product keeps its normal price unless the price was typed in on purpose.
     */
    function finalPrice(it) {
        if (it.match && it.keepPrice) return Number(it.match.sale_price) || 0;
        if (it.promo) return Number(it.sale_price) || 0;
        if (it.match && !it.priceTouched && normalPrice(it.match) > 0) return normalPrice(it.match);
        return Number(it.sale_price) || Number(it.suggested) || 0;
    }
    /** A stock line that would sell below its cost per piece: { price, cost }, else null (often a wrong pieces-per-pack count). */
    function lossOf(it) {
        if (it.item_type !== 'stock' || !it.name?.trim() || (it.match && it.keepPrice)) return null;
        const price = finalPrice(it);
        const cost = pieceCost(it);
        return price > 0 && cost > 0 && price < cost - 0.004 ? { price, cost } : null;
    }
    function lossTagHtml(it) {
        const loss = lossOf(it);
        if (!loss) return '';
        return `<div class="pc-price-tag down" style="white-space:normal;max-width:170px" title="ราคาขาย ฿${money(loss.price)} ต่ำกว่าต้นทุน/ชิ้น ฿${money(loss.cost)} — มักเกิดจากจำนวนชิ้นต่อแพ็คหรือจำนวนไม่ถูกต้อง">⚠ ขาดทุน ฿${money(round2(loss.cost - loss.price))}/ชิ้น (ทุน ${money(loss.cost)}) ตรวจจำนวนชิ้น/แพ็คก่อนบันทึก</div>`;
    }
    function priceTagHtml(it) {
        return lossTagHtml(it) + priceTagBase(it);
    }
    function priceTagBase(it) {
        if (it.item_type === 'stock' && it.promo) {
            const price = Number(it.sale_price) || 0;
            const reg = Number(it.regular_price) || 0;
            if (!price) return '<div class="pc-price-tag promo">ใส่ราคาโปร/ชิ้น</div>';
            if (!reg) return '<div class="pc-price-tag down">ใส่ราคาปกติด้วย</div>';
            if (price >= reg) return '<div class="pc-price-tag down" title="ราคาโปรต้องต่ำกว่าราคาปกติ">ไม่ต่ำกว่าปกติ</div>';
            return `<div class="pc-price-tag promo" title="ขายราคาโปรเฉพาะรอบนี้ ซื้อรอบหน้ากลับเป็นราคาปกติได้">โปรรอบนี้ ลด ${money(round2(reg - price))}</div>`;
        }
        const dir = priceDir(it);
        if (!dir) return '';
        const old = Number(it.match.sale_price) || 0;
        if (it.keepPrice && dir !== 'same') {
            return `<div class="pc-price-tag same" title="ราคาขายตามใบซื้อนี้ บันทึกแล้วสินค้ายังขายราคาปัจจุบัน ฿${money(old)} (แก้ราคาในช่องนี้ถ้าต้องการเปลี่ยน)">ขายตอนนี้ ${money(old)} ไม่เปลี่ยน</div>`;
        }
        if (it.match.on_promo) {
            // Selling at the last round's promotion price: this round goes back to normal unless picked again.
            const cur = Number(it.sale_price) || old;
            return `<div class="pc-price-tag ${cur > old + 0.004 ? 'up' : cur < old - 0.004 ? 'down' : 'same'}" title="ตอนนี้ขายราคาโปร ฿${money(old)}">ตอนนี้ขายโปร ${money(old)}</div>`;
        }
        const diff = round2(Math.abs((Number(it.sale_price) || old) - old));
        if (dir === 'same') return `<div class="pc-price-tag same" title="ราคาขายปัจจุบันของสินค้านี้">ราคาเดิม ${money(old)}</div>`;
        return dir === 'up'
            ? `<div class="pc-price-tag up" title="ปรับราคาขึ้นจากราคาเดิม ${money(old)}">↑ ${money(diff)} (เดิม ${money(old)})</div>`
            : `<div class="pc-price-tag down" title="ปรับราคาลงจากราคาเดิม ${money(old)}">↓ ${money(diff)} (เดิม ${money(old)})</div>`;
    }
    function updatePriceCell(it, tr) {
        const sp = tr?.querySelector('[data-f="sale_price"]');
        if (!sp) return;
        sp.classList.remove('pc-price', 'same', 'up', 'down', 'promo');
        const cls = priceClass(it);
        if (cls) sp.classList.add(...cls.split(' '));
        tr.querySelector('[data-price-tag]').innerHTML = priceTagHtml(it);
    }

    function statusHtml(it) {
        if (!it.name) return '';
        if (it.item_type === 'supply') return '<span class="pill muted" title="บันทึกเป็นต้นทุนของร้าน">ต้นทุนกิจการ</span>';
        if (it.forceNew) {
            const same = it.notMatch && it.name.trim() === it.notMatch;
            return `<span class="pill warn" title="ไม่จับคู่กับสินค้าเดิม จะสร้างเป็นสินค้าใหม่">สินค้าใหม่</span>
              ${it.notMatch ? `<div class="muted" style="font-size:11.5px;max-width:170px">ไม่ใช่ ${escapeHtml(it.notMatch)}</div>` : ''}
              ${same ? '<div style="font-size:11.5px;max-width:170px;color:var(--warn)">ชื่อซ้ำกับสินค้าเดิม ควรแก้ชื่อให้ต่างกัน</div>' : ''}
              <button type="button" class="link-btn" data-pick>จับคู่สินค้าเดิม</button>
              <button type="button" class="link-btn" data-unnew style="margin-left:6px">ยกเลิก</button>`;
        }
        if (!it.match) {
            const cands = it.candidates || [];
            return `<span class="pill warn" title="ไม่พบในสต๊อก จะสร้างเป็นสินค้าใหม่">สินค้าใหม่</span>
              <button type="button" class="link-btn" data-pick title="เลือกสินค้าที่มีอยู่แล้ว เช่น ที่เคยขายหรือนำเข้ายอดขายไว้ก่อน">จับคู่สินค้าเดิม</button>
              ${cands.length ? `<div style="font-size:11.5px;max-width:220px;margin-top:4px">ใช่สินค้าเดิมตัวนี้หรือไม่?
                ${cands.map((c, k) => `<div><button type="button" class="link-btn" data-cand="${k}" title="คงเหลือ ${Number(c.qty_stock)} · ขาย ฿${money(c.sale_price)}">ใช่ ${escapeHtml(c.name)}</button></div>`).join('')}
                <div><button type="button" class="link-btn" data-new title="ไม่ใช่สินค้าเดิม บันทึกเป็นสินค้าใหม่แยกต่างหาก">ไม่ใช่ทั้งหมด เป็นสินค้าใหม่</button></div></div>` : ''}
              ${checksHtml({ checks: (it.checks || []).filter((w) => !w.startsWith('อาจเป็นสินค้าเดิม')) })}`;
        }
        const stock = Number(it.match.qty_stock);
        return `<span class="pill ok" title="มีในสต๊อก ${stock} ชิ้น">เติมสต๊อก</span>
          <div class="muted" style="font-size:11.5px;max-width:170px">→ ${escapeHtml(it.match.name)} · คงเหลือ <span style="${stock < 0 ? 'color:var(--bad)' : ''}">${stock}</span></div>
          ${it.match.discontinued ? '<div style="font-size:11.5px;max-width:170px;color:var(--warn);font-weight:600" title="สินค้านี้เลิกจำหน่ายอยู่ เมื่อรับสินค้าเข้าสต๊อกจะกลับมาจำหน่ายอัตโนมัติ">เลิกจำหน่ายอยู่ → รับเข้าแล้วกลับมาจำหน่าย</div>' : ''}
          <button type="button" class="link-btn" data-pick>${it.pickedId ? 'เปลี่ยน' : 'ไม่ใช่ตัวนี้? เลือกเอง'}</button>
          ${it.pickedId ? '<button type="button" class="link-btn" data-unpick style="margin-left:6px">ยกเลิกจับคู่</button>' : ''}
          <div><button type="button" class="link-btn" data-new title="ไม่ใช่สินค้าเดิม บันทึกเป็นสินค้าใหม่แยกต่างหาก">เป็นสินค้าใหม่</button></div>
          ${checksHtml(it)}`;
    }

    /** Pairing buttons in a row's status cell (the cell is also redrawn by refreshPreview). */
    function bindStatus(tr) {
        const it = items[Number(tr.dataset.row)];
        tr.querySelector('[data-status] [data-pick]')?.addEventListener('click', () => openProductPicker(it));
        tr.querySelector('[data-status] [data-unpick]')?.addEventListener('click', () => {
            it.pickedId = null;
            it.match = null;
            it.priceTouched = false;
            draw();
            refreshPreview();
        });
        tr.querySelector('[data-status] [data-new]')?.addEventListener('click', () => markNew(it));
        tr.querySelectorAll('[data-status] [data-cand]').forEach((b) => b.addEventListener('click', () => {
            const c = (it.candidates || [])[Number(b.dataset.cand)];
            if (!c) return;
            it.pickedId = Number(c.product_id);
            it.forceNew = false;
            it.notMatch = '';
            it.match = { product_id: Number(c.product_id), name: c.name, sale_price: Number(c.sale_price), qty_stock: Number(c.qty_stock), cost_price: Number(c.cost_price) };
            it.suggested = normalPrice(it.match);
            if (!it.priceTouched && !it.promo) it.sale_price = it.suggested || it.sale_price;
            draw();
            refreshPreview();
        }));
        tr.querySelector('[data-status] [data-unnew]')?.addEventListener('click', () => {
            if (it.nameBefore != null && it.name === it.receipt_name) it.name = it.nameBefore;
            it.forceNew = false;
            it.notMatch = '';
            it.priceTouched = false;
            draw();
            refreshPreview();
        });
    }

    /** The line is not the product it was matched with: save it as a new product instead. */
    function markNew(it) {
        it.notMatch = it.match?.name || it.notMatch;
        // A line still named after the wrong product takes the receipt's wording (ยกเลิก brings the name back).
        it.nameBefore = it.name;
        if (it.receipt_name && (!it.name.trim() || it.name.trim() === it.notMatch)) it.name = it.receipt_name;
        it.forceNew = true;
        it.pickedId = null;
        it.match = null;
        it.priceTouched = false;
        draw();
        refreshPreview();
    }

    /** Picks an existing store product for a receipt line (e.g. goods sold or imported before this purchase). */
    function openProductPicker(it) {
        const box = document.createElement('div');
        box.className = 'modal-backdrop';
        box.style.zIndex = 70;
        // Start broad: the first word of the receipt name (store names are often shorter).
        const start = it.name.trim().split(/[\s\-]+/)[0] || '';
        box.innerHTML = `
          <div class="modal" role="dialog" aria-modal="true" style="width:640px">
            <div class="modal-head"><h2>จับคู่กับสินค้าเดิม</h2><button type="button" class="modal-close" data-x aria-label="ปิด">✕</button></div>
            <div class="modal-body">
              <div class="muted" style="font-size:12.5px;margin-bottom:8px">รายการในใบเสร็จ: <b>${escapeHtml(it.receipt_name || it.name)}</b>${it.barcode ? ` · บาร์โค้ด ${escapeHtml(it.barcode)}` : ''}<br>
                เลือกสินค้าที่มีอยู่แล้ว ระบบจะเติมสต๊อกให้สินค้านั้นแทนการสร้างสินค้าใหม่ และจำบาร์โค้ดใบเสร็จนี้ไว้จับคู่ครั้งต่อไป</div>
              <input class="search-input" data-q value="${escapeHtml(start)}" placeholder="ค้นหาชื่อหรือบาร์โค้ด" style="max-width:none;width:100%">
              <div data-list style="margin-top:10px;max-height:52vh;overflow:auto"></div>
              ${it.match && !it.forceNew ? `<div style="margin-top:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
                <span class="muted" style="font-size:12.5px">ไม่ใช่ ${escapeHtml(it.match.name)} และไม่มีในรายการ?</span>
                <button type="button" class="btn sm" data-asnew>บันทึกเป็นสินค้าใหม่</button></div>` : ''}
            </div>
          </div>`;
        document.body.appendChild(box);
        const q = box.querySelector('[data-q]');
        const list = box.querySelector('[data-list]');
        const close = () => box.remove();
        let timer;
        let rows = [];
        const search = async () => {
            const res = await api.get(`/purchases/products?q=${encodeURIComponent(q.value.trim())}`).catch(() => ({ data: [] }));
            rows = res.data;
            list.innerHTML = rows.length ? `${res.matched ? `<div class="muted" style="font-size:12.5px;margin-bottom:6px">ไม่พบคำเต็ม แสดงผลที่มีคำว่า "<b>${escapeHtml(res.matched)}</b>"</div>` : ''}<table><thead><tr><th>สินค้า</th><th class="num">คงเหลือ</th><th class="num">ทุน/ชิ้น</th><th class="num">ราคาขาย</th><th></th></tr></thead><tbody>
              ${rows.map((p, i) => `<tr><td>${escapeHtml(p.name)}${Number(p.discontinued) ? ' <span class="pill warn" style="font-size:11px" title="เลือกแล้วรับเข้าสต๊อก จะกลับมาจำหน่ายอัตโนมัติ">เลิกจำหน่าย · ซื้อแล้วกลับมาจำหน่าย</span>' : ''}<div class="muted" style="font-size:11.5px">${escapeHtml([p.barcode, p.packs].filter(Boolean).join(' · ') || 'ไม่มีบาร์โค้ด')}</div></td>
                <td class="num" style="${Number(p.qty_stock) < 0 ? 'color:var(--bad);font-weight:600' : ''}">${Number(p.qty_stock)}</td>
                <td class="num">${money(p.cost_price)}</td><td class="num">${money(p.sale_price)}${p.on_promo ? `<div class="pc-price-tag promo">โปร · ปกติ ${money(p.regular_price)}</div>` : ''}</td>
                <td><button type="button" class="btn sm" data-choose="${i}">เลือก</button></td></tr>`).join('')}</tbody></table>`
                : '<div class="empty">ไม่พบสินค้า ลองพิมพ์คำสั้นลง</div>';
            list.querySelectorAll('[data-choose]').forEach((b) => b.addEventListener('click', () => {
                const p = rows[Number(b.dataset.choose)];
                it.pickedId = Number(p.id);
                it.forceNew = false;
                it.notMatch = '';
                it.match = {
                    product_id: Number(p.id), name: p.name, sale_price: Number(p.sale_price), qty_stock: Number(p.qty_stock), cost_price: Number(p.cost_price),
                    discontinued: !!Number(p.discontinued),
                    regular_price: p.regular_price != null ? Number(p.regular_price) : null, promo_price: p.promo_price != null ? Number(p.promo_price) : null, on_promo: !!p.on_promo,
                };
                it.suggested = normalPrice(it.match);
                if (!it.priceTouched && !it.promo) it.sale_price = it.suggested || it.sale_price;
                close();
                draw();
                refreshPreview();
            }));
        };
        q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 250); });
        box.querySelector('[data-x]').addEventListener('click', close);
        box.querySelector('[data-asnew]')?.addEventListener('click', () => { close(); markNew(it); });
        // Closed with the ✕ button only, so a stray click outside never closes it.
        q.focus();
        q.select();
        search();
    }

    function supplyTotal() {
        return round2(items.filter((i) => i.item_type === 'supply').reduce((s, i) => s + Number(i.line_total || 0), 0));
    }

    function summaryHtml(subtotal) {
        const discount = Number(header.discount) || 0;
        const net = round2(subtotal - discount);
        const printed = Number(header.total) || 0;
        const vat = Number(header.vat) || 0;
        const gap = vatGap(subtotal);
        // [data-sum] parts are the figures; redrawSummary() swaps only those while an amount is being typed.
        return `
          <span data-sum="split" class="muted">${supplyTotal() > 0 ? `เพื่อขาย ฿${money(subtotal - supplyTotal())} · ใช้ในกิจการ ฿${money(supplyTotal())}` : ''}</span>
          <label>รวมตามรายการ <b data-sum="subtotal">฿ ${money(subtotal)}</b></label>
          <label>ส่วนลดท้ายบิล <input data-h="discount" type="number" min="0" step="0.01" value="${header.discount}"></label>
          <label>VAT (ถ้ามี) <input data-h="vat" type="number" min="0" step="0.01" value="${header.vat}"></label>
          <label>ยอดสุทธิตามใบเสร็จ <input data-h="total" type="number" min="0" step="0.01" value="${header.total}"></label>
          <div data-sum="diff" class="pc-diff${gap ? ' info' : printed > 0 && Math.abs(net - printed) > 0.009 ? ' bad' : ''}">${diffText(subtotal, discount, net, vat, printed, gap)}</div>
          <span data-sum="vat">${gap ? `<button type="button" class="btn sm" data-add-vat title="เกลี่ย VAT ตามสัดส่วนราคาของแต่ละรายการ">รวม VAT ฿${money(gap)} เข้าต้นทุนทุกรายการ</button>` : ''}</span>`;
    }

    /** How the lines add up to the receipt's net total, in words (and what to do when they don't). */
    function diffText(subtotal, discount, net, vat, printed, gap) {
        const parts = `รวมตามรายการ ฿${money(subtotal)}${discount ? ` − ส่วนลด ฿${money(discount)}` : ''}`;
        if (!printed) return `ยอดสุทธิ ฿${money(net)} (กรอกยอดสุทธิตามใบเสร็จเพื่อตรวจทาน)`;
        if (Math.abs(net - printed) <= 0.009) {
            return `✓ ${parts} = ฿${money(net)} ตรงกับยอดสุทธิตามใบเสร็จ${vat ? ' — ต้นทุนในรายการรวม VAT แล้ว' : ''}`;
        }
        if (gap) {
            const pct = net ? (gap / net) * 100 : 0;
            return `ℹ ราคาในรายการเป็น<b>ราคาก่อน VAT</b>: ${parts} + VAT ฿${money(vat)} = ฿${money(net + vat)} ตรงกับใบเสร็จ
              <div class="muted" style="font-weight:400;margin-top:2px">ร้านจ่าย VAT ไปจริงและขอคืนไม่ได้ VAT จึงเป็นต้นทุนสินค้า — กดปุ่มด้านล่างเพื่อรวม VAT เข้าต้นทุน (ทุน/ชิ้นทุกรายการเพิ่มขึ้นประมาณ ${pct.toFixed(2)}%)</div>`;
        }
        return `⚠ ${parts}${vat ? ` + VAT ฿${money(vat)}` : ''} = ฿${money(net + vat)} แต่ยอดสุทธิตามใบเสร็จคือ ฿${money(printed)} (ต่าง ฿${money(net + vat - printed)})
          <div style="font-weight:400;margin-top:2px">ตรวจจำนวน ราคา และส่วนลดของแต่ละรายการให้ตรงกับใบเสร็จ หรือใส่ VAT ถ้าใบเสร็จแยก VAT ไว้</div>`;
    }

    /** What each money column means and how the totals are worked out. */
    function pricingHelpHtml() {
        return `
          <details class="pc-help">
            <summary>วิธีคิดราคา ภาษี VAT และยอดสุทธิ</summary>
            <ul>
              <li><b>จำนวนซื้อ</b> = จำนวนหน่วยตามใบเสร็จ (แพ็ค/ลัง) · <b>ชิ้น/แพ็ค</b> = จำนวนชิ้นในหนึ่งหน่วยซื้อ</li>
              <li><b>ทุน/หน่วยซื้อ</b> = ราคาต่อหน่วยหลังหักส่วนลดของรายการ · <b>รวม</b> = จำนวนซื้อ × ทุน/หน่วยซื้อ (ควรตรงกับช่องจำนวนเงินในใบเสร็จ)</li>
              <li><b>ส่วนลดหลายบรรทัดต่อสินค้า</b> (เช่น ส่วนลดโปรโมชันหลายรายการ + ส่วนลดช่องทางออนไลน์): AI รวมส่วนลดทุกบรรทัดแล้วหักออกจากรายการนั้น
                ใต้ช่อง <b>รวม</b> แสดงที่มา ราคาตามใบเสร็จ − ส่วนลด + VAT</li>
              <li><b>เข้าสต๊อก</b> = จำนวนซื้อ × ชิ้น/แพ็ค · <b>ทุน/ชิ้น</b> = รวม ÷ จำนวนชิ้นที่เข้าสต๊อก = ต้นทุนจริงหลังหักส่วนลดและรวม VAT (ใช้คิดต้นทุน กำไร และพิจารณาราคาขาย)</li>
              <li><b>ราคาขาย/ชิ้น</b> ระบบเสนอเป็นทุน/ชิ้น + ${escapeHtml(markup)}% (แก้ได้) สินค้าที่มีอยู่แล้วใช้ราคาขายเดิม</li>
              <li><b>VAT 7%</b>: ใบเสร็จบางร้านพิมพ์ราคาสินค้าเป็นราคาก่อน VAT แล้วบวก VAT ท้ายบิล
                ยอดสุทธิ = รวมตามรายการ − ส่วนลดท้ายบิล + VAT · ร้านค้าสหการไม่ได้ขอคืน VAT จึงควรรวม VAT เข้าต้นทุนสินค้า (กดปุ่ม "รวม VAT เข้าต้นทุน")</li>
              <li><b>ส่วนลดท้ายบิล</b> บันทึกไว้ในใบซื้อ แต่ไม่ได้หักออกจากทุน/ชิ้นของแต่ละรายการ (ยกเว้นตอนกดรวม VAT ซึ่งเกลี่ยทั้ง VAT และส่วนลดให้)</li>
              <li><b>สินค้าใหม่ / เติมสต๊อก</b>: ระบบจับคู่จากบาร์โค้ดหรือชื่อ ถ้าสินค้านี้เคยขายหรือนำเข้ายอดขายไว้ก่อนแล้วแต่ชื่อไม่ตรง กด <b>จับคู่สินค้าเดิม</b> เพื่อเติมสต๊อกให้สินค้านั้นแทนการสร้างใหม่</li>
            </ul>
          </details>`;
    }

    /** Receipt prices are before VAT when lines − discount + VAT = printed total; returns that VAT, else 0. */
    function vatGap(subtotal, h = header) {
        const vat = Number(h.vat) || 0;
        const net = round2(subtotal - (Number(h.discount) || 0));
        const printed = Number(h.total) || 0;
        const gap = round2(printed - net);
        return vat > 0 && net > 0 && gap > 0.009 && Math.abs(gap - vat) <= 0.05 ? gap : 0;
    }

    /** Spreads the VAT over every line (and the bill discount) so costs include it and match the printed total. */
    function addVatToLines() {
        if (!spreadVat(items, header)) return;
        draw();
        refreshPreview();
    }

    /**
     * Spreads the VAT over every line (and the bill discount) of lines + header ({ discount, vat,
     * total }) so costs include it and match the printed total. Each line keeps the VAT it got
     * (vat_added) to show how its cost is made up. Returns the VAT added, else 0.
     */
    function spreadVat(lines, h) {
        const subtotal = round2(lines.reduce((s, i) => s + Number(i.line_total || 0), 0));
        const net = round2(subtotal - (Number(h.discount) || 0));
        const printed = Number(h.total) || 0;
        const gap = vatGap(subtotal, h);
        if (!gap) return 0;
        const factor = printed / net;
        const add = (it, amount) => {
            const before = Number(it.line_total || 0);
            if (!Number(it.list_price) && Number(it.qty) > 0) {
                it.list_price = round2(before / Number(it.qty)); // the price as printed, before VAT
                it.line_discount = 0;
            }
            it.line_total = round2(before + amount);
            it.vat_added = round2((Number(it.vat_added) || 0) + amount);
            if (Number(it.qty) > 0) it.unit_cost = round2(it.line_total / Number(it.qty));
        };
        let biggest = null;
        lines.forEach((it) => {
            add(it, round2(Number(it.line_total || 0) * factor) - Number(it.line_total || 0));
            if (!biggest || it.line_total > biggest.line_total) biggest = it;
        });
        h.discount = round2((Number(h.discount) || 0) * factor);
        // Rounding leftovers go to the largest line so the lines match the printed total exactly.
        const diff = round2(printed - (lines.reduce((s, i) => s + i.line_total, 0) - h.discount));
        if (biggest && diff !== 0) add(biggest, diff);
        return gap;
    }

    /** Who created, edited, received or cancelled the purchase, and what changed. */
    function historyHtml(d) {
        const list = d.history || [];
        if (!list.length) return '';
        const edits = list.filter((h) => h.action !== 'create').length;
        return `<details style="margin-top:14px">
          <summary style="cursor:pointer;font-weight:600;font-size:14px">ประวัติการแก้ไข (${list.length})${edits ? ` <span class="pill warn" style="font-size:11px">แก้ไข/เปลี่ยนแปลง ${edits} ครั้ง</span>` : ''}</summary>
          <div class="table-wrap" style="margin-top:8px;border:1px solid var(--border);border-radius:10px"><table>
            <thead><tr><th>เมื่อ</th><th>โดย</th><th>รายการ</th><th>รายละเอียด</th></tr></thead>
            <tbody>${list.map((h) => `<tr>
              <td style="font-size:12.5px;white-space:nowrap">${escapeHtml(fmtDateTime(h.at))}</td>
              <td style="font-size:12.5px">${escapeHtml(h.user_name || '-')}</td>
              <td style="font-size:12.5px"><span class="pill ${h.action === 'cancel' ? 'bad' : h.action === 'create' ? 'ok' : 'muted'}">${escapeHtml(h.label)}</span></td>
              <td style="font-size:12.5px">${h.details.length ? `<ul style="margin:0;padding-left:16px">${h.details.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : '<span class="muted">-</span>'}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </details>`;
    }

    function viewHtml(d) {
        return `
        <div class="modal-backdrop">
          <div class="modal" role="dialog" aria-modal="true" style="width:900px">
            <div class="modal-head">
              <h2>ใบซื้อ ${escapeHtml(d.doc_no)}</h2>
              <button type="button" class="modal-close" data-close-view title="ปิด" aria-label="ปิด">✕</button>
            </div>
            <div class="modal-body">
              ${isCancelled(d) ? `<div class="error-box" style="margin-bottom:12px">
                <b>ใบซื้อนี้ถูกยกเลิกแล้ว</b> เมื่อ ${fmtDateTime(d.cancelled_at)}${d.cancelled_by_name ? ` โดย ${escapeHtml(d.cancelled_by_name)}` : ''}
                <div>เหตุผล: ${escapeHtml(d.cancel_reason || '-')}</div>
                <div style="font-size:12.5px">สินค้าตามรายการด้านล่างถูกหักออกจากสต๊อกแล้ว และไม่นับรวมในรายงาน</div></div>` : ''}
              ${isOrdered(d) ? `<div class="pc-warn" style="margin:0 0 12px"><div><b>ใบสั่งซื้อ รอร้านมาส่ง</b> — สั่งเมื่อ ${fmtDateTime(d.ordered_at)}${d.ordered_by_name ? ` โดย ${escapeHtml(d.ordered_by_name)}` : ''}
                <div style="font-size:12.5px">สินค้ายังไม่เข้าสต๊อก เมื่อของมาส่ง กด <b>รับสินค้า</b> เพื่อตรวจรายการและยืนยันเข้าสต๊อก</div></div></div>` : ''}
              ${isDraft(d) ? `<div class="pc-warn" style="margin:0 0 12px"><div><b>ร่างใบสั่งซื้อ ยังไม่ได้สั่ง</b>
                <div style="font-size:12.5px">เพิ่ม/แก้รายการได้ เมื่อสั่งซื้อกับร้านเรียบร้อยแล้ว กด <b>ยืนยันสั่งซื้อแล้ว</b></div></div></div>` : ''}
              <div class="stat-row" style="margin-bottom:14px;font-size:13.5px">
                <div><div class="muted">ร้าน/ผู้ขาย</div><b>${escapeHtml(d.supplier_name)}</b>${d.supplier_tax_id ? `<div class="muted">${escapeHtml(d.supplier_tax_id)}</div>` : ''}</div>
                <div><div class="muted">เลขที่ / วันที่ใบเสร็จ</div><b>${escapeHtml(d.receipt_no || '-')}</b><div>${d.receipt_date ? fmtDate(d.receipt_date) : '-'}</div></div>
                <div><div class="muted">ยอดสุทธิ</div><b>฿ ${money(d.total)}</b><div class="muted">ส่วนลด ฿${money(d.discount)} · VAT ฿${money(d.vat)}</div></div>
              </div>
              <div class="table-wrap" style="border:1px solid var(--border);border-radius:10px"><table>
                <thead><tr><th>สินค้า</th><th class="num">จำนวนซื้อ</th><th class="num">ทุน/หน่วยซื้อ</th><th class="num">รวม</th><th class="num">เข้าสต๊อก (ชิ้น)</th><th class="num">ทุน/ชิ้น</th><th class="num">ขาย/ชิ้น</th><th></th></tr></thead>
                <tbody>${d.items.map((it) => `
                  <tr><td>${escapeHtml(it.receipt_name)}${it.product_name && it.product_name !== it.receipt_name ? `<div class="muted" style="font-size:12px">→ ${escapeHtml(it.product_name)}</div>` : ''}${it.barcode ? `<div class="muted" style="font-size:11.5px">บาร์โค้ด${Number(it.pack_size) > 1 ? 'แพ็ค' : ''}: ${escapeHtml(it.barcode)}</div>` : ''}</td>
                      <td class="num">${it.qty}${Number(it.pack_size) > 1 ? ` × ${it.pack_size}` : ''}</td><td class="num">${money(it.unit_cost)}</td><td class="num">${money(it.line_total)}</td>
                      <td class="num">${it.item_type === 'supply' ? '—' : it.units}</td><td class="num">${money(it.piece_cost)}</td>
                      <td class="num">${it.item_type === 'supply' ? '—' : money(it.sale_price)}${Number(it.is_promo) ? `<div class="pc-price-tag promo" title="ขายราคาโปรโมชันในรอบนี้">โปร${Number(it.regular_price) ? ` · ปกติ ${money(it.regular_price)}` : ''}</div>` : ''}</td>
                      <td>${it.item_type === 'supply' ? '<span class="pill muted">ใช้ในกิจการ</span>' : isDraft(d) ? '<span class="pill muted">ร่าง</span>' : isOrdered(d) ? '<span class="pill warn">รอส่งของ</span>' : Number(it.is_new_product) ? '<span class="pill warn">สินค้าใหม่</span>' : '<span class="pill ok">เติมสต๊อก</span>'}</td></tr>`).join('')}
                </tbody></table></div>
              ${evidenceHtml(d)}
              ${historyHtml(d)}
              ${d.voucher ? `<p style="font-size:13px;margin:12px 0 0">เบิกเงินแล้วใน <button type="button" class="link-btn" data-voucher="${d.voucher.id}">${escapeHtml(d.voucher.doc_no)}</button></p>` : ''}
              <p class="muted" style="font-size:12.5px;margin:12px 0 0">${d.buyer_name ? `ผู้ซื้อ <b>${escapeHtml(d.buyer_name)}</b> · ` : ''}บันทึกโดย ${escapeHtml(d.user_name || '-')} · ${fmtDateTime(d.created_at)}${d.note ? ` · ${escapeHtml(d.note)}` : ''}</p>
            </div>
            <div class="modal-foot">${isCancelled(d) ? '<span></span>' : `<button type="button" class="btn secondary pc-cancel-btn" data-cancel="${d.id}" data-doc="${escapeHtml(d.doc_no)}">ยกเลิกใบซื้อนี้</button>`}<div class="actions-row">
              <button type="button" class="btn secondary" data-print-view>🖨 พิมพ์</button>
              ${isCancelled(d) ? '' : `<button type="button" class="btn ${isOrdered(d) || isDraft(d) ? 'secondary' : ''}" data-edit="${d.id}">${isDraft(d) ? 'แก้ไขร่าง' : isOrdered(d) ? 'แก้ไขใบสั่งซื้อ' : 'แก้ไขใบซื้อนี้'}</button>`}
              ${isOrdered(d) ? `<button type="button" class="btn" data-receive="${d.id}">รับสินค้าเข้าสต๊อก</button>` : ''}
              ${isDraft(d) ? `<button type="button" class="btn secondary" data-receive="${d.id}" title="ซื้อของแล้ว: ตรวจกับใบเสร็จแล้วรับเข้าสต๊อก">ซื้อแล้ว / รับสินค้า</button>
                <button type="button" class="btn" data-place="${d.id}" data-doc="${escapeHtml(d.doc_no)}">ยืนยันสั่งซื้อแล้ว</button>` : ''}
              <button type="button" class="btn secondary" data-close-view>ปิด</button></div></div>
          </div>
        </div>`;
    }

    /** Icon and name of a .md / .txt evidence file. */
    function fileTileHtml(f) {
        return `<div class="pc-file" style="height:100%"><span class="pc-file-icon">📄</span><span class="pc-file-name">${escapeHtml(f.name || 'ไฟล์ .md')}</span></div>`;
    }

    /** Receipt evidence on the detail modal: photos open full size, .md files open below; editable while active. */
    function evidenceHtml(d) {
        const editable = !isCancelled(d);
        if (!d.images.length && !editable) return '';
        const del = (im) => (editable ? `<button type="button" class="pc-photo-del" data-ev-remove="${escapeHtml(im.token)}" title="ลบหลักฐานนี้">✕</button>` : '');
        return `
          <div class="step-title" style="margin:16px 0 8px"><h2 style="font-size:14px;margin:0">หลักฐานใบเสร็จ (${d.images.length})</h2>
            <span class="muted" style="font-size:12.5px">รูปภาพ หรือไฟล์ .md สรุปการซื้อ</span></div>
          <div class="pc-photos">
            ${d.images.map((im, i) => (isImage(im)
                ? `<div class="pc-photo"><a href="${escapeHtml(attachmentUrl(im.token))}" target="_blank" rel="noopener" style="display:block;height:100%"><img src="${escapeHtml(attachmentUrl(im.token))}" alt="รูปที่ ${i + 1}"></a><span class="pc-photo-no">${i + 1}</span>${del(im)}</div>`
                : `<div class="pc-photo"><button type="button" class="pc-file ${mdOpen?.token === im.token ? 'open' : ''}" data-md-open="${escapeHtml(im.token)}" style="width:100%;height:100%;border:0;background:none" title="เปิดอ่าน">
                    <span class="pc-file-icon">📄</span><span class="pc-file-name">${escapeHtml(im.name || 'ไฟล์ .md')}</span></button><span class="pc-photo-no">${i + 1}</span>${del(im)}</div>`)).join('')}
            ${editable && d.images.length < MAX_PHOTOS ? `
              <label class="pc-add" title="แนบรูปใบเสร็จ หรือไฟล์ .md สรุปการซื้อ">
                <input type="file" accept="${ACCEPT_EVIDENCE}" multiple id="pc-ev-file" hidden ${evidenceBusy ? 'disabled' : ''}>
                <span style="font-size:26px;line-height:1">＋</span>
                <span>${evidenceBusy ? 'กำลังบันทึก...' : 'แนบหลักฐาน'}</span>
              </label>` : ''}
          </div>
          ${mdOpen ? `<div class="pc-md">
            <div class="pc-md-head">📄 <b style="flex:1;word-break:break-all">${escapeHtml(mdOpen.name || 'ไฟล์ .md')}</b>
              <a class="btn secondary sm" href="${escapeHtml(attachmentUrl(mdOpen.token))}?download" title="ดาวน์โหลดไฟล์">ดาวน์โหลด</a>
              <button type="button" class="btn secondary sm" data-md-close>ซ่อน</button></div>
            <div class="ai-bubble">${mdOpen.html}</div>
          </div>` : ''}`;
    }

    function redrawSummary() {
        // Cost per piece of every line: a changed line, VAT or printed total changes the "with VAT" figure.
        container.querySelectorAll('tr[data-row]').forEach((tr) => {
            const it = items[Number(tr.dataset.row)];
            const cell = tr.querySelector('[data-piece]');
            if (it && cell) cell.innerHTML = pieceHtml(it);
        });
        const el = container.querySelector('#pc-summary');
        if (!el) return;
        const subtotal = round2(items.reduce((s, i) => s + Number(i.line_total || 0), 0));
        // Typing in a summary amount: leave its box alone (rebuilding a number box puts the
        // caret back at the start, so digits came out reversed) and refresh the figures only.
        if (el.contains(document.activeElement) && document.activeElement.dataset.h) {
            const fresh = document.createElement('div');
            fresh.innerHTML = summaryHtml(subtotal);
            fresh.querySelectorAll('[data-sum]').forEach((part) => el.querySelector(`[data-sum="${part.dataset.sum}"]`)?.replaceWith(part));
            el.querySelector('[data-add-vat]')?.addEventListener('click', addVatToLines);
            return;
        }
        el.innerHTML = summaryHtml(subtotal);
        bindHeaderInputs(el);
    }

    // ---------------- Events ----------------

    function fundingHint() {
        return header.funding === 'stock'
            ? 'เพิ่มสินค้าที่มีอยู่ในร้านแล้วเข้าสต๊อก ไม่นับเป็นเงินที่จ่ายซื้อ (ไม่นับในงบลงทุนและเงินกำไร) ใส่ราคาทุนเดิมเพื่อใช้คิดกำไรตอนขาย'
            : 'ซื้อด้วยเงินกำไรของร้าน ไม่นับเพิ่มในงบลงทุน';
    }

    /**
     * ร้าน/ผู้ขาย box: suggests suppliers bought from before (most recent first), found by their
     * main name or any alias; picking one fills the main name and, when blank, the tax id.
     * A name not in the list is saved as typed (a new supplier).
     */
    function wireSupplierSearch() {
        const input = container.querySelector('#pc-supplier');
        const list = container.querySelector('#pc-supplier-list');
        if (!input || !list) return;
        let items = [];
        let active = -1;
        let seq = 0;
        const close = () => {
            list.hidden = true;
            input.setAttribute('aria-expanded', 'false');
            active = -1;
        };
        const show = async () => {
            const s = ++seq;
            let all;
            try { all = await supplierOptions(); } catch (e) { return; }
            if (s !== seq || document.activeElement !== input) return;
            const term = input.value.trim().toLowerCase();
            items = (term
                ? all.filter((o) => o.name.toLowerCase().includes(term) || o.aliases.some((a) => a.toLowerCase().includes(term)))
                    // An exact name or alias first, then names starting with what was typed.
                    .sort((a, b) => {
                        const rank = (o) => (o.name.toLowerCase() === term || o.aliases.some((x) => x.toLowerCase() === term) ? 0
                            : o.name.toLowerCase().startsWith(term) ? 1 : 2);
                        return rank(a) - rank(b);
                    })
                : all).slice(0, 12);
            active = -1;
            const aliasHit = (o) => (term ? o.aliases.filter((a) => a.toLowerCase().includes(term)) : []);
            list.innerHTML = items.map((o, i) => {
                const hit = aliasHit(o);
                const exactAlias = hit.find((a) => a.toLowerCase() === term) && o.name.toLowerCase() !== term;
                return `<div class="ac-item" role="option" data-i="${i}">
                  <span>${escapeHtml(o.name)}${exactAlias ? ' <span class="pill warn" style="font-size:11px">ชื่อหลักของชื่อที่พิมพ์</span>' : ''}</span>
                  <small>${hit.length ? `ชื่อเล่น: ${hit.map(escapeHtml).join(', ')} · ` : o.aliases.length ? `ชื่อเล่น ${o.aliases.length} ชื่อ · ` : ''}${o.tax_id ? `เลขผู้เสียภาษี ${escapeHtml(o.tax_id)} · ` : ''}${o.docs ? `ซื้อ ${o.docs} ใบ` : 'ยังไม่มีใบซื้อ'}${o.last_date ? ` · ล่าสุด ${fmtDate(o.last_date)}` : ''}</small>
                </div>`;
            }).join('') || (term ? '<div class="ac-note">ไม่พบในร้านที่เคยซื้อ — บันทึกเป็นร้าน/ผู้ขายใหม่ตามที่พิมพ์</div>' : '');
            list.hidden = !list.innerHTML;
            input.setAttribute('aria-expanded', String(!list.hidden));
        };
        const pick = (i) => {
            const o = items[i];
            close();
            if (!o) return;
            input.value = o.name;
            header.supplier_name = o.name;
            const tax = container.querySelector('[data-h="supplier_tax_id"]');
            if (o.tax_id && !header.supplier_tax_id.trim()) {
                header.supplier_tax_id = o.tax_id;
                if (tax) tax.value = o.tax_id;
            }
            (container.querySelector('[data-h="receipt_no"]') || tax)?.focus();
        };
        const highlight = () => list.querySelectorAll('.ac-item').forEach((el, i) => el.classList.toggle('active', i === active));
        input.addEventListener('focus', show);
        input.addEventListener('input', show);
        input.addEventListener('blur', () => setTimeout(close, 150));
        input.addEventListener('keydown', (e) => {
            if (list.hidden) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!items.length) return;
                active = e.key === 'ArrowDown' ? (active + 1) % items.length : (active - 1 + items.length) % items.length;
                highlight();
            } else if (e.key === 'Enter' && active >= 0) {
                e.preventDefault();
                pick(active);
            } else if (e.key === 'Escape') {
                close();
            }
        });
        list.addEventListener('mousedown', (e) => {
            const el = e.target.closest('.ac-item');
            if (!el) return;
            e.preventDefault();
            pick(Number(el.dataset.i));
        });
    }

    function bindHeaderInputs(root) {
        root.querySelectorAll('[data-h]').forEach((inp) => inp.addEventListener('input', () => {
            header[inp.dataset.h] = inp.value;
            if (inp.dataset.h === 'funding') {
                // Leftover goods have no supplier: name the source so the document reads clearly.
                if (inp.value === 'stock' && !header.supplier_name.trim()) {
                    header.supplier_name = 'สินค้าคงค้างในร้าน';
                    const name = root.querySelector('[data-h="supplier_name"]');
                    if (name) name.value = header.supplier_name;
                }
                const hint = root.querySelector('[data-funding-hint]');
                if (hint) hint.textContent = fundingHint();
                const drawer = root.querySelector('[data-drawer-field]');
                if (drawer) drawer.hidden = inp.value === 'stock'; // leftover goods cost no money
                return;
            }
            if (['discount', 'total', 'vat'].includes(inp.dataset.h)) redrawSummary();
        }));
        root.querySelector('[data-add-vat]')?.addEventListener('click', addVatToLines);
    }

    function bind() {
        const fileInput = container.querySelector('#pc-file');
        fileInput?.addEventListener('change', () => addPhotos([...fileInput.files]));
        container.querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', () => {
            const i = Number(b.dataset.move);
            const j = i + Number(b.dataset.dir);
            [photos[i], photos[j]] = [photos[j], photos[i]];
            draw();
        }));
        container.querySelectorAll('[data-remove-photo]').forEach((b) => b.addEventListener('click', () => {
            photos.splice(Number(b.dataset.removePhoto), 1);
            draw();
        }));
        container.querySelector('#pc-model')?.addEventListener('change', (e) => {
            modelId = Number(e.target.value);
            try { localStorage.setItem('purchase.model', String(modelId)); } catch (err) { /* ignore */ }
        });
        container.querySelector('#pc-extract')?.addEventListener('click', extract);

        bindHeaderInputs(container);
        wireSupplierSearch();
        container.querySelector('#pc-suppliers')?.addEventListener('click', () => openSupplierModal({ onChange: reloadList }));

        container.querySelectorAll('tr[data-row]').forEach((tr) => {
            const i = Number(tr.dataset.row);
            bindStatus(tr);
            tr.querySelectorAll('[data-f]').forEach((inp) => {
                inp.addEventListener('input', () => onItemInput(i, inp.dataset.f, inp.value, tr));
                inp.addEventListener('change', () => {
                    if (['name', 'barcode', 'unit_cost', 'qty', 'pack_size', 'line_total'].includes(inp.dataset.f)) refreshPreview();
                });
            });
        });
        container.querySelectorAll('tr[data-row] [data-pmode]').forEach((b) => b.addEventListener('click', () => {
            const row = Number(b.closest('tr').dataset.row);
            setPriceMode(items[row], b.dataset.pmode === 'promo');
            draw();
            const sp = container.querySelector(`tr[data-row="${row}"] [data-f="sale_price"]`);
            if (items[row].promo && !(Number(items[row].sale_price) > 0)) sp?.focus();
        }));
        container.querySelectorAll('tr[data-row] [data-type]').forEach((sel) => sel.addEventListener('change', () => {
            const it = items[Number(sel.closest('tr').dataset.row)];
            it.item_type = sel.value;
            it.typeTouched = true;
            draw();
            refreshPreview();
        }));
        container.querySelectorAll('[data-remove-row]').forEach((b) => b.addEventListener('click', () => {
            items.splice(Number(b.dataset.removeRow), 1);
            if (!items.length) items = [emptyItem()];
            draw();
        }));
        container.querySelector('#pc-add-row')?.addEventListener('click', () => {
            items.push(emptyItem());
            draw();
            const rows = container.querySelectorAll('tr[data-row] [data-f="name"]');
            rows[rows.length - 1]?.focus();
        });
        const resetForm = async () => {
            if (!(await confirmDialog(editing ? 'ใบซื้อเดิมไม่เปลี่ยนแปลง' : 'ข้อมูลที่กรอกในฟอร์มจะถูกล้างทั้งหมด',
                { title: editing ? `ยกเลิกการแก้ไข ${editing.doc_no}?` : 'ล้างข้อมูลในฟอร์ม?', okText: editing ? 'ยกเลิกการแก้ไข' : 'ล้างข้อมูล', cancelText: 'กลับไปแก้ไขต่อ', danger: true }))) return;
            clearForm();
            error = null; success = null;
            draw();
        };
        container.querySelector('#pc-reset')?.addEventListener('click', resetForm);
        // List filters: any change goes back to page 1.
        const q = container.querySelector('#pc-q');
        q?.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(async () => {
                list.q = q.value.trim();
                list.page = 1;
                const caret = q.selectionStart;
                await reloadList();
                const again = container.querySelector('#pc-q');
                again?.focus();
                again?.setSelectionRange(caret, caret);
            }, 350);
        });
        container.querySelector('#pc-range')?.addEventListener('change', (e) => { list.range = e.target.value; list.page = 1; reloadList(); });
        container.querySelector('#pc-from')?.addEventListener('change', (e) => { list.from = e.target.value || todayISO(); list.page = 1; reloadList(); });
        container.querySelector('#pc-to')?.addEventListener('change', (e) => { list.to = e.target.value || todayISO(); list.page = 1; reloadList(); });
        container.querySelectorAll('[data-list-status]').forEach((b) => b.addEventListener('click', () => { list.status = b.dataset.listStatus; list.page = 1; reloadList(); }));
        container.querySelector('#pc-per')?.addEventListener('change', (e) => { list.per = Number(e.target.value); list.page = 1; reloadList(); });
        container.querySelectorAll('[data-page]').forEach((b) => b.addEventListener('click', () => { list.page = Number(b.dataset.page); reloadList(); }));
        container.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('change', () => {
            const id = Number(b.dataset.pick);
            if (b.checked) picked.set(id, docs.find((d) => Number(d.id) === id));
            else picked.delete(id);
            refreshPicks();
        }));
        container.querySelector('[data-pick-all]')?.addEventListener('change', (e) => {
            docs.filter((d) => d.can_voucher).forEach((d) => (e.target.checked ? picked.set(Number(d.id), d) : picked.delete(Number(d.id))));
            refreshPicks();
        });
        refreshPicks();
        container.querySelector('#pc-vouchers')?.addEventListener('click', () => openVoucherList({ canEdit: canVoucher, onChange: voucherChanged }));
        container.querySelectorAll('[data-voucher]').forEach((b) => b.addEventListener('click', () => showVoucher(Number(b.dataset.voucher))));
        container.querySelector('#pc-open').addEventListener('click', () => {
            formOpen = true;
            error = null;
            success = null;
            draw();
            container.querySelector('[data-h="supplier_name"]')?.focus();
        });
        // Closing keeps a new purchase's data for later; closing an edit discards it.
        container.querySelectorAll('[data-close-form]').forEach((b) => b.addEventListener('click', async () => {
            if (editing) {
                if (!(await confirmDialog('ใบซื้อเดิมไม่เปลี่ยนแปลง', { title: `ปิดและยกเลิกการแก้ไข ${editing.doc_no}?`, okText: 'ปิดและยกเลิก', cancelText: 'กลับไปแก้ไขต่อ', danger: true }))) return;
                clearForm();
            }
            formOpen = false;
            error = null;
            draw();
        }));
        container.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', async () => {
            const formUsed = !editing && items.some((i) => i.name.trim());
            if ((formUsed || editing) && !(await confirmDialog('ข้อมูลที่กรอกค้างไว้ในฟอร์มจะถูกแทนที่ด้วยใบซื้อที่เลือก', { title: 'แทนที่ข้อมูลในฟอร์ม?', okText: 'ดำเนินการต่อ' }))) return;
            try {
                startEdit((await api.get(`/purchases/${b.dataset.edit}`)).data);
            } catch (e) { alertDialog(e.message, { tone: 'error' }); }
        }));
        container.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', () => save(b.dataset.save)));
        container.querySelectorAll('[data-place]').forEach((b) => b.addEventListener('click', () => placeDoc(Number(b.dataset.place), b.dataset.doc)));
        container.querySelectorAll('[data-receive]').forEach((b) => b.addEventListener('click', async () => {
            const formUsed = !editing && items.some((i) => i.name.trim());
            if ((formUsed || editing) && !(await confirmDialog('ข้อมูลที่กรอกค้างไว้ในฟอร์มจะถูกแทนที่ด้วยใบสั่งซื้อที่เลือก', { title: 'แทนที่ข้อมูลในฟอร์ม?', okText: 'ดำเนินการต่อ' }))) return;
            try {
                startEdit((await api.get(`/purchases/${b.dataset.receive}`)).data, { receive: true });
            } catch (e) { alertDialog(e.message, { tone: 'error' }); }
        }));
        container.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => cancelDoc(Number(b.dataset.cancel), b.dataset.doc)));
        container.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', async () => {
            try {
                viewing = (await api.get(`/purchases/${b.dataset.view}`)).data;
                mdOpen = null;
                draw();
            } catch (e) { alertDialog(e.message, { tone: 'error' }); }
        }));
        // The detail modal closes only via its close buttons.
        container.querySelector('[data-print-view]')?.addEventListener('click', () => printPurchaseDoc(viewing));
        container.querySelectorAll('[data-close-view]').forEach((b) => b.addEventListener('click', () => { viewing = null; mdOpen = null; draw(); }));
        container.querySelectorAll('[data-md-open]').forEach((b) => b.addEventListener('click', () => openMd(b.dataset.mdOpen)));
        container.querySelector('[data-md-close]')?.addEventListener('click', () => { mdOpen = null; draw(); });
        const evFile = container.querySelector('#pc-ev-file');
        evFile?.addEventListener('change', () => addEvidence([...evFile.files]));
        container.querySelectorAll('[data-ev-remove]').forEach((b) => b.addEventListener('click', () => removeEvidence(b.dataset.evRemove)));

        container.onpaste = (e) => {
            const files = imagesFromClipboard(e);
            if (files.length) {
                e.preventDefault();
                addPhotos(files);
            }
        };
    }

    function onItemInput(i, field, value, tr) {
        const it = items[i];
        if (field === 'name' || field === 'barcode') {
            it[field] = value;
        } else {
            it[field] = value === '' ? 0 : Number(value);
        }
        if (field === 'qty' || field === 'unit_cost') {
            it.line_total = round2(Number(it.qty) * Number(it.unit_cost));
            tr.querySelector('[data-f="line_total"]').value = it.line_total;
        } else if (field === 'line_total' && Number(it.qty) > 0) {
            it.unit_cost = round2(Number(it.line_total) / Number(it.qty));
            tr.querySelector('[data-f="unit_cost"]').value = it.unit_cost;
        } else if (field === 'sale_price') {
            it.priceTouched = value !== '';
            it.keepPrice = false;
        } else if (field === 'regular_price') {
            it.keepPrice = false;
        } else if (field === 'pack_size') {
            it.pack_size = Math.max(1, Math.round(Number(value) || 1));
            it.packFixed = true; // set by hand: not guessed again from the name or a pack barcode
        }
        tr.querySelector('[data-units]').innerHTML = unitsHtml(it);
        tr.querySelector('[data-break]').innerHTML = breakdownHtml(it);
        updatePriceCell(it, tr);
        redrawSummary();
    }

    function refreshPreview() {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(async () => {
            const payload = items.map((it) => ({
                name: it.receipt_name || it.name, product_name: it.name, barcode: it.barcode, qty: it.qty,
                pack_size: it.pack_size, pack_fixed: !!it.packFixed, unit_cost: it.unit_cost, line_total: it.line_total,
                item_type: it.typeTouched ? it.item_type : null, product_id: chosenProductId(it), new_product: it.forceNew,
            }));
            try {
                const res = await api.post('/purchases/preview', { items: payload });
                let typeChanged = false;
                res.data.forEach((p, i) => {
                    const it = items[i];
                    if (!it) return;
                    typeChanged = applyPreview(it, p) || typeChanged;
                    const tr = container.querySelector(`tr[data-row="${i}"]`);
                    if (!tr || it.item_type === 'supply') return;
                    tr.querySelector('[data-status]').innerHTML = statusHtml(it);
                    bindStatus(tr);
                    const sp = tr.querySelector('[data-f="sale_price"]');
                    if (!it.promo) sp.placeholder = it.suggested || '';
                    if (!it.priceTouched && document.activeElement !== sp) sp.value = it.sale_price || '';
                    // The normal / promotion buttons show the matched product's prices.
                    const mode = tr.querySelector('.pc-pmode');
                    if (mode) {
                        mode.outerHTML = priceModeHtml(it);
                        tr.querySelectorAll('[data-pmode]').forEach((b) => b.addEventListener('click', () => {
                            setPriceMode(it, b.dataset.pmode === 'promo');
                            draw();
                            if (it.promo && !(Number(it.sale_price) > 0)) container.querySelector(`tr[data-row="${i}"] [data-f="sale_price"]`)?.focus();
                        }));
                    }
                    const reg = tr.querySelector('[data-f="regular_price"]');
                    if (reg && document.activeElement !== reg) reg.value = it.regular_price || '';
                    updatePriceCell(it, tr);
                });
                // A history hint or a pack size filled in from a known barcode changes the row.
                if (typeChanged) draw();
            } catch (e) { /* preview is best-effort */ }
        }, 300);
    }

    // ---------------- Actions ----------------

    /**
     * Before an edit of a saved purchase is saved: every change against the saved document
     * (header, lines changed / added / removed, stock and price effects), confirmed by the user.
     */
    async function confirmEditReview(rows) {
        const d = editing.orig;
        const num = (v) => Number(v) || 0;
        const same = (a, b) => Math.abs(num(a) - num(b)) < 0.005;
        const arrow = (a, b, fmt = money) => `${fmt(a)} → <b>${fmt(b)}</b>`;
        const head = [];
        const hf = [['supplier_name', 'ร้าน/ผู้ขาย'], ['receipt_no', 'เลขที่ใบเสร็จ'], ['receipt_date', 'วันที่ในใบเสร็จ'], ['note', 'หมายเหตุ']];
        hf.forEach(([k, label]) => {
            if (String(d[k] || '').trim() !== String(header[k] || '').trim()) head.push(`${label}: ${escapeHtml(d[k] || '-')} → <b>${escapeHtml(header[k] || '-')}</b>`);
        });
        [['discount', 'ส่วนลด'], ['vat', 'VAT'], ['total', 'ยอดสุทธิ']].forEach(([k, label]) => {
            if (!same(d[k], header[k])) head.push(`${label}: ${arrow(d[k], header[k])}`);
        });
        const lines = [];
        const kept = new Set();
        rows.forEach((it) => {
            const o = it.orig;
            const name = escapeHtml(it.name.trim());
            if (!o) {
                lines.push(`<li><span class="pill warn">เพิ่ม</span> ${name} · ${it.qty}${num(it.pack_size) > 1 ? ` × ${it.pack_size}` : ''} = ${unitsOf(it)} ชิ้น · ฿${money(it.line_total)}</li>`);
                return;
            }
            kept.add(o);
            const ch = [];
            if (o.item_type !== it.item_type) ch.push(`ประเภท: ${o.item_type === 'supply' ? 'ใช้ในกิจการ' : 'เพื่อขาย'} → <b>${it.item_type === 'supply' ? 'ใช้ในกิจการ' : 'เพื่อขาย'}</b>`);
            if (((o.item_type === 'stock' && o.product_name) || o.receipt_name) !== it.name.trim()) ch.push(`ชื่อ: ${escapeHtml(o.product_name || o.receipt_name)} → <b>${name}</b>`);
            if (String(o.barcode || '') !== it.barcode.trim()) ch.push(`บาร์โค้ด: ${escapeHtml(o.barcode || '-')} → <b>${escapeHtml(it.barcode.trim() || '-')}</b>`);
            if (num(o.qty) !== num(it.qty)) ch.push(`จำนวนซื้อ: ${arrow(o.qty, it.qty, String)}`);
            if (num(o.pack_size) !== num(it.pack_size)) {
                ch.push(`ชิ้น/แพ็ค: ${arrow(o.pack_size, it.pack_size, String)}`);
                if (num(it.pack_size) === 1 && num(o.pack_size) > 1 && it.barcode.trim()) ch.push(`บาร์โค้ด ${escapeHtml(it.barcode.trim())} จะเลิกเป็นบาร์โค้ดแพ็ค×${o.pack_size} ใช้เป็นบาร์โค้ดชิ้น`);
            }
            if (!same(o.unit_cost, it.unit_cost)) ch.push(`ทุน/หน่วยซื้อ: ${arrow(o.unit_cost, it.unit_cost)}`);
            if (!same(o.line_total, it.line_total)) ch.push(`รวม: ${arrow(o.line_total, it.line_total)}`);
            if (!same(o.piece_cost, pieceCost(it))) ch.push(`ทุน/ชิ้น: ${arrow(o.piece_cost, pieceCost(it))}`);
            if (it.item_type === 'stock' && !same(o.sale_price, it.sale_price)) ch.push(`ราคาขาย/ชิ้น: ${arrow(o.sale_price, it.sale_price)}`);
            if (it.item_type === 'stock' && !!Number(o.is_promo) !== !!it.promo) ch.push(it.promo ? `<b>เป็นราคาโปร</b> (ปกติ ฿${money(it.regular_price)})` : '<b>เลิกราคาโปร</b> ใช้ราคาปกติ');
            const delta = (it.item_type === 'stock' ? unitsOf(it) : 0) - (o.item_type === 'stock' ? num(o.units) : 0);
            if (delta) {
                ch.push(`สต๊อก <b style="color:var(${delta < 0 ? '--bad' : '--ok'})">${delta > 0 ? '+' : ''}${delta} ชิ้น</b>`
                    + (o.counted_on ? ` <span style="color:var(--warn)">— ตรวจนับแล้ววันที่ ${fmtDate(o.counted_on)}: สต๊อกคงตามที่นับ ส่วนต่างไปอยู่ในผลต่างของรอบนับ</span>` : ''));
            }
            if (ch.length) lines.push(`<li><span class="pill">แก้ไข</span> ${escapeHtml(o.product_name || o.receipt_name)}<ul style="margin:2px 0 0;padding-left:18px">${ch.map((c) => `<li>${c}</li>`).join('')}</ul></li>`);
        });
        (d.items || []).filter((o) => !kept.has(o)).forEach((o) => {
            lines.push(`<li><span class="pill bad">ลบ</span> ${escapeHtml(o.product_name || o.receipt_name)} · ${o.item_type === 'stock' ? `สต๊อก <b style="color:var(--bad)">−${num(o.units)} ชิ้น</b>` : 'ใช้ในกิจการ'} · ฿${money(o.line_total)}${o.counted_on ? ` <span style="color:var(--warn)">— ตรวจนับแล้ว สต๊อกคงตามที่นับ</span>` : ''}</li>`);
        });
        if (!head.length && !lines.length) return confirmDialog('ไม่มีการเปลี่ยนแปลงจากใบเดิม บันทึกซ้ำหรือไม่?', { title: `บันทึก ${editing.doc_no}?`, okText: 'บันทึก' });
        const html = `<div style="max-height:55vh;overflow:auto;font-size:13px;line-height:1.55;text-align:left">
          ${head.length ? `<b>ข้อมูลใบเสร็จ</b><ul style="margin:4px 0 10px;padding-left:18px">${head.map((h) => `<li>${h}</li>`).join('')}</ul>` : ''}
          ${lines.length ? `<b>รายการสินค้า (${lines.length})</b><ul style="margin:4px 0 0;padding-left:18px;list-style:none">${lines.join('')}</ul>` : ''}
        </div>`;
        return confirmDialog(`ทวนรายการเปลี่ยนแปลงของ ${editing.doc_no} ก่อนบันทึก`, { title: 'ยืนยันการแก้ไขใบซื้อ', okText: 'ยืนยันบันทึกการแก้ไข', html, width: 680 });
    }

    async function addPhotos(files) {
        const room = MAX_PHOTOS - photos.length;
        if (!files.length || room <= 0) return;
        busy = 'upload';
        error = null;
        draw();
        try {
            for (const f of files.slice(0, room)) {
                photos.push({ ...(await uploadEvidence(f)), fresh: true });
                draw();
            }
            if (files.length > room) error = `แนบได้สูงสุด ${MAX_PHOTOS} ไฟล์ต่อใบเสร็จ`;
        } catch (e) {
            error = e.message;
        }
        busy = null;
        draw();
    }

    /** Uploads a receipt photo or a .md / .txt file. */
    async function uploadEvidence(f) {
        if (isTextFile(f)) {
            const up = await uploadTextFile(f);
            return { token: up.token, mime: up.mime, name: up.name, preview: attachmentUrl(up.token) };
        }
        if (f.type.startsWith('image/')) return uploadImage(f);
        throw new Error(`ไม่รองรับไฟล์ ${f.name} (แนบได้เฉพาะรูปภาพ และไฟล์ .md / .txt)`);
    }

    /** Adds evidence files to the purchase shown in the detail modal (its lines stay as they are). */
    async function addEvidence(files) {
        const d = viewing;
        const room = MAX_PHOTOS - d.images.length;
        if (!files.length || room <= 0) return;
        evidenceBusy = true;
        draw();
        try {
            const added = [];
            for (const f of files.slice(0, room)) added.push((await uploadEvidence(f)).token);
            await saveEvidence(d, [...d.images.map((im) => im.token), ...added]);
            if (files.length > room) alertDialog(`แนบได้สูงสุด ${MAX_PHOTOS} ไฟล์ต่อใบซื้อ`, { tone: 'error' });
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
        evidenceBusy = false;
        draw();
    }

    async function removeEvidence(token) {
        const d = viewing;
        const im = d.images.find((x) => x.token === token);
        if (!im || !(await confirmDialog(`${isImage(im) ? 'รูปนี้' : `ไฟล์ ${im.name || '.md'}`} จะถูกนำออกจากใบซื้อ ${d.doc_no}`, { title: 'ลบหลักฐาน?', okText: 'ลบ', danger: true }))) return;
        try {
            await saveEvidence(d, d.images.filter((x) => x.token !== token).map((x) => x.token));
            if (mdOpen?.token === token) mdOpen = null;
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
        draw();
    }

    async function saveEvidence(d, tokens) {
        const res = await api.put(`/purchases/${d.id}/attachments`, { attachments: tokens });
        if (viewing === d) viewing = res.data;
        await loadDocs();
    }

    async function openMd(token) {
        if (mdOpen?.token === token) { mdOpen = null; draw(); return; }
        const im = viewing.images.find((x) => x.token === token);
        try {
            const r = await fetch(attachmentUrl(token), { credentials: 'same-origin' });
            if (!r.ok) throw new Error('เปิดไฟล์ไม่ได้');
            mdOpen = { token, name: im?.name, html: markdown(await r.text()) };
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
        draw();
    }

    async function extract() {
        if (!photos.length || !modelId) return;
        const reconcile = !!editing?.ordered && items.some((i) => i.name.trim());
        const hasData = items.some((i) => i.name);
        if (!reconcile && hasData && !(await confirmDialog('ข้อมูลรายการที่กรอกไว้จะถูกแทนที่ด้วยผลการอ่านจาก AI', { title: 'อ่านใบเสร็จด้วย AI?', okText: 'ดำเนินการต่อ' }))) return;
        busy = 'extract';
        extractStep = '';
        error = null;
        success = null;
        draw();
        try {
            const res = await readReceipt();
            if (reconcile) {
                busy = null;
                extractStep = '';
                draw();
                await reconcileWith(res);
                return;
            }
            applyDraft(res.data, null);
            res.preview.forEach((p, i) => {
                if (items[i]) applyPreview(items[i], p);
            });
            if (!res.data.items.length) error = 'AI ไม่พบรายการสินค้าในรูป ลองถ่ายให้ชัดขึ้นหรือกรอกเอง';
        } catch (e) {
            error = e.message;
        }
        busy = null;
        extractStep = '';
        draw();
    }

    function step(text) {
        extractStep = text;
        const btn = container.querySelector('#pc-extract');
        if (btn) btn.textContent = text;
    }

    /**
     * Reads the receipt evidence: the files added in this form if any (an order's own older
     * evidence stays out), else all of them. A .md / .txt file is read as text (exact); else
     * the photos (OCR first when set up). Returns { data, preview } like /purchases/extract.
     */
    async function readReceipt() {
        const fresh = photos.filter((p) => p.fresh);
        const pool = fresh.length ? fresh : photos;
        const texts = pool.filter((p) => !isImage(p));
        if (texts.length) {
            step('กำลังเปิดไฟล์ .md...');
            const parts = await Promise.all(texts.map(async (f) => {
                const r = await fetch(attachmentUrl(f.token), { credentials: 'same-origin' });
                if (!r.ok) throw new Error(`เปิดไฟล์ ${f.name || '.md'} ไม่ได้`);
                return r.text();
            }));
            return readMarkdown(parts.join('\n\n'), texts[0].name || 'ใบเสร็จ.md', false, null);
        }
        const tokens = pool.filter(isImage).map((p) => p.token);
        if (!tokens.length) throw new Error('ยังไม่มีรูปใบเสร็จหรือไฟล์ .md');
        return ocr ? extractWithOcr(tokens) : api.post('/purchases/extract', { model: modelId, attachments: tokens });
    }

    /** Reads the photos into Markdown with the OCR model, then reads that like a .md file. */
    async function extractWithOcr(tokens) {
        step(`กำลังอ่านรูป${tokens.length > 1 ? ` ${tokens.length} รูป` : ''}ด้วย OCR...`);
        const md = (await api.post('/ai/ocr', { attachments: tokens })).markdown;
        return readMarkdown(md, 'ใบเสร็จจากรูป (OCR).md', true, tokens);
    }

    /**
     * Has the chosen model convert a receipt's text into items a few lines at a time (like a
     * .md import in the assistant). tokens: the photos it came from (OCR), tried directly
     * by a model that reads photos when the text has no item lines.
     */
    async function readMarkdown(md, fileName, isOcr, tokens) {
        step('กำลังแยกรายการสินค้า...');
        const plan = await api.post('/ai/receipt/plan', { content: md, file_name: fileName, ocr: isOcr });
        if (!plan.rows.length) {
            // No item lines found in the text: a model that reads photos can still try the photos.
            if (tokens && models.find((m) => m.id === modelId)?.supports_vision) {
                step('ไม่พบรายการในข้อความ OCR — ให้ AI อ่านจากรูปแทน...');
                return api.post('/purchases/extract', { model: modelId, attachments: tokens });
            }
            throw new Error(isOcr ? 'OCR อ่านรูปได้ แต่ไม่พบรายการสินค้าในข้อความ ลองถ่ายให้ชัดขึ้น เลือกโมเดลที่อ่านรูปได้ หรือกรอกเอง'
                : `ไม่พบรายการสินค้าในไฟล์ ${fileName}`);
        }
        const warnings = [];
        const items = [];
        const total = plan.rows.length;
        const read = async (from, to) => {
            step(`กำลังอ่านรายการที่ ${from + 1}${to - from > 1 ? `–${to}` : ''} จาก ${total}...`);
            try {
                const res = await api.post('/ai/receipt/items', { model: modelId, columns: plan.columns, rows: plan.rows.slice(from, to) });
                if (res.fallback) warnings.push(`รายการที่ ${from + 1}: AI อ่านไม่ได้ ระบบแยกข้อมูลให้แทน กรุณาตรวจ`);
                return res.items;
            } catch (e) {
                if (to - from <= 1) throw e;
                const mid = from + Math.ceil((to - from) / 2);
                return [...await read(from, mid), ...await read(mid, to)];
            }
        };
        for (let i = 0; i < total; i += plan.chunk_size) {
            items.push(...await read(i, Math.min(i + plan.chunk_size, total)));
        }
        step('กำลังสรุปยอด (ร้านค้า เลขที่ใบเสร็จ ส่วนลด ยอดสุทธิ)...');
        const sum = await api.post('/ai/receipt/summary', {
            model: modelId, header: plan.header, footer: plan.footer, file_name: fileName.replace(/\.(md|markdown|txt)$/i, ''), item_count: items.length, ocr: isOcr,
        });
        if (sum.error) warnings.push(`อ่านยอดสรุปไม่สำเร็จ (${sum.error}) กรุณาตรวจชื่อร้านและยอดสุทธิเอง`);
        const s = sum.summary || {};
        const data = {
            supplier_name: s.supplier_name || '', supplier_tax_id: s.supplier_tax_id || '', receipt_no: s.receipt_no || '',
            receipt_date: s.receipt_date || '', discount: s.discount || 0, vat: s.vat || 0, total: s.total || 0,
            items, warnings,
        };
        // A summary may print the items' own discounts added up: those are already off each line.
        const lineDiscounts = round2(items.reduce((t, it) => t + (Number(it.line_discount) || 0), 0));
        if (lineDiscounts > 0 && Math.abs(Number(data.discount) - lineDiscounts) <= 0.05) data.discount = 0;
        // Prices before VAT: the VAT goes into every line's cost (as when a photo is read directly).
        const vatAdded = spreadVat(items, data);
        if (vatAdded) warnings.push(`ราคาสินค้าในใบเสร็จยังไม่รวม VAT ฿${money(vatAdded)} — บวก VAT เข้าในราคาทุนของทุกรายการแล้ว`);
        step('กำลังจับคู่สินค้ากับสต๊อก...');
        const preview = (await api.post('/purchases/preview', { items })).data;
        return { data, preview };
    }

    /**
     * The receipt against the draft / order in the form: the user checks each pairing in a
     * dialog, then matched lines take the receipt's quantity and cost, lines bought on top are
     * added and lines not received are taken out. Nothing is saved until the form is saved.
     */
    async function reconcileWith(res) {
        const d = res.data || {};
        const recItems = d.items || [];
        if (!recItems.length) {
            error = 'AI ไม่พบรายการสินค้าในใบเสร็จ ลองถ่ายให้ชัดขึ้น หรือปรับรายการเอง';
            draw();
            return;
        }
        const lines = items.filter((it) => it.name.trim());
        const order = lines.map((it) => ({
            name: it.name, receipt_name: it.receipt_name, barcode: it.barcode, productId: it.pickedId || it.match?.product_id || null,
            qty: Number(it.qty), unit_cost: Number(it.unit_cost), line_total: Number(it.line_total),
        }));
        const rec = recItems.map((r, i) => ({
            name: r.name || r.product_name || '', product_name: r.product_name || '', barcode: r.barcode || '',
            productId: res.preview?.[i]?.match?.product_id || null,
            qty: Number(r.qty) || 0, unit_cost: Number(r.unit_cost) || 0, line_total: Number(r.line_total) || 0,
        }));
        const choice = await openReconcile({ docNo: editing.doc_no, order, rec, receipt: d, warnings: d.warnings || [] });
        if (!choice) return;

        const notes = [];
        const added = [];
        recItems.forEach((r, i) => {
            const k = choice.pair[i];
            if (k === -2) return;
            if (k >= 0) {
                const it = lines[k];
                const before = { qty: Number(it.qty), cost: Number(it.unit_cost) };
                it.qty = Number(r.qty) || it.qty;
                it.unit_cost = Number(r.unit_cost) || it.unit_cost;
                it.line_total = Number(r.line_total) || round2(it.qty * it.unit_cost);
                Object.assign(it, costParts(r));
                if (!it.barcode && r.barcode) it.barcode = String(r.barcode);
                if (r.name && r.name !== it.name) it.receipt_name = r.name;
                if (!it.packFixed && Number(r.pack_size) > 1 && Number(it.pack_size) <= 1) it.pack_size = Number(r.pack_size);
                const bits = [];
                if (before.qty !== Number(it.qty)) bits.push(`จำนวน ${before.qty} → ${it.qty}`);
                if (Math.abs(before.cost - Number(it.unit_cost)) >= 0.005) bits.push(`ทุน ${money(before.cost)} → ${money(it.unit_cost)}`);
                if (bits.length) notes.push(`${it.name}: ${bits.join(', ')}`);
                return;
            }
            const it = {
                ...emptyItem(), name: r.product_name || r.name, receipt_name: r.name || '', pack_size: Number(r.pack_size) || 1,
                item_type: r.item_type === 'supply' ? 'supply' : 'stock', typeTouched: !!r.item_type,
                barcode: r.barcode || '', qty: Number(r.qty) || 1, unit_cost: Number(r.unit_cost) || 0,
                line_total: Number(r.line_total) || 0, ...costParts(r), sale_price: Number(r.sale_price) || 0, presetPrice: Number(r.sale_price) || 0,
            };
            if (res.preview?.[i]) applyPreview(it, res.preview[i]);
            added.push(it);
            notes.push(`ได้เพิ่ม: ${it.name} ${it.qty} × ${money(it.unit_cost)}`);
        });
        const removed = new Set(choice.remove.map((k) => lines[k]));
        removed.forEach((it) => notes.push(`ไม่ได้รับ (นำออก): ${it.name}`));
        items = [...lines.filter((it) => !removed.has(it)), ...added];
        if (!items.length) items = [emptyItem()];
        if (choice.header) {
            for (const f of ['receipt_no', 'receipt_date']) if (d[f]) header[f] = d[f];
            if (d.supplier_tax_id && !header.supplier_tax_id) header.supplier_tax_id = d.supplier_tax_id;
            header.discount = Number(d.discount) || 0;
            header.vat = Number(d.vat) || 0;
            if (Number(d.total)) header.total = Number(d.total);
        }
        warnings = [`ปรับตามใบเสร็จแล้ว — ${notes.length ? notes.join(' · ') : 'ทุกรายการตรงกับใบสั่งซื้อ'}`, ...(d.warnings || [])];
        source = 'ai';
        // Checked against what was bought: confirming the goods into stock is the next step.
        editing.receive = true;
        if (!header.receipt_date) header.receipt_date = todayISO();
        draw();
        refreshPreview();
    }

    /** The product a line restocks: one paired by hand, else (editing) the one it was saved with. */
    function chosenProductId(it) {
        if (it.item_type !== 'stock' || it.forceNew) return null;
        return it.pickedId || keptProductId(it);
    }

    /** While editing, a line keeps its product unless it was renamed or switched to a business supply. */
    function keptProductId(it) {
        return it.product_id && it.item_type === 'stock' && it.name.trim() === it.origName ? it.product_id : null;
    }

    /** A draft order was sent to the supplier: it waits for delivery from now on. */
    async function placeDoc(id, docNo, ask = true) {
        if (ask && !(await confirmDialog('สั่งซื้อกับร้านเรียบร้อยแล้ว ใบนี้จะเปลี่ยนเป็น รอรับของ (แก้ไขรายการได้จนกว่าจะรับสินค้า)',
            { title: `ยืนยันสั่งซื้อ ${docNo} แล้ว?`, okText: 'ยืนยันสั่งซื้อแล้ว' }))) return false;
        try {
            await api.post(`/purchases/${id}/place`);
            success = `ยืนยันสั่งซื้อ ${docNo} แล้ว — รอรับของ`;
            error = null;
            viewing = null;
            await loadDocs();
            draw();
            return true;
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
            return false;
        }
    }

    async function cancelDoc(id, docNo) {
        const reason = await promptDialog('สินค้าตามใบนี้จะถูกหักออกจากสต๊อก และไม่นับรวมในรายงาน (ยกเลิกแล้วกู้คืนไม่ได้)\nกรุณาระบุเหตุผลที่ยกเลิก:',
            { title: `ยกเลิกใบซื้อ ${docNo}?`, okText: 'ยกเลิกใบซื้อ', cancelText: 'ไม่ยกเลิก', placeholder: 'เหตุผลที่ยกเลิก', required: 'กรุณาระบุเหตุผลที่ยกเลิก', multiline: true, danger: true });
        if (reason === null) return;
        try {
            const res = await api.post(`/purchases/${id}/cancel`, { reason: reason.trim() });
            success = res.data.ordered
                ? `ยกเลิกใบสั่งซื้อ ${res.data.doc_no} แล้ว (ยังไม่ได้เข้าสต๊อก ไม่มีการหักสต๊อก)`
                : `ยกเลิกใบซื้อ ${res.data.doc_no} แล้ว — หักสินค้าออกจากสต๊อก ${res.data.units} ชิ้น`;
            error = null;
            if (editing?.id === id) {
                clearForm();
                formOpen = false;
            }
            viewing = null;
            await loadDocs();
            draw();
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
    }

    /** mode: 'purchase' (goods in hand / an edit), 'order' (delivered later, no stock), 'receive' (an order's goods arrived). */
    async function save(mode = 'purchase') {
        error = null;
        success = null;
        const rows = items.filter((it) => it.name.trim() || Number(it.unit_cost));
        if (!header.supplier_name.trim()) {
            error = 'กรุณากรอกชื่อร้าน/ผู้ขาย';
        } else if (!rows.length) {
            error = 'กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ';
        } else {
            const bad = rows.findIndex((it) => !it.name.trim() || Number(it.qty) <= 0 || Number(it.unit_cost) <= 0);
            if (bad >= 0) error = `รายการที่ ${items.indexOf(rows[bad]) + 1} ต้องมีชื่อ จำนวน และราคาทุน`;
            const promoBad = rows.findIndex((it) => it.item_type === 'stock' && it.promo
                && !(Number(it.sale_price) > 0 && Number(it.regular_price) > Number(it.sale_price)));
            if (!error && promoBad >= 0) error = `รายการที่ ${items.indexOf(rows[promoBad]) + 1} ราคาโปรโมชัน: ต้องระบุราคาโปรและราคาปกติ และราคาโปรต้องต่ำกว่าราคาปกติ`;
        }
        if (error) { draw(); showFormError(); return; }

        // Selling below cost is usually a misread pieces-per-pack count or quantity: check before saving.
        const losses = rows.map((it) => ({ it, loss: lossOf(it) })).filter((x) => x.loss);
        if (losses.length) {
            const html = `<ul style="margin:8px 0 0;padding-left:18px">${losses.map(({ it, loss }) => `<li style="margin-bottom:4px">
                รายการที่ ${items.indexOf(it) + 1} <b>${escapeHtml(it.name)}</b>: ขาย ฿${money(loss.price)} ทุน/ชิ้น ฿${money(loss.cost)}
                <span style="color:var(--bad)">(ขาดทุน ฿${money(round2(loss.cost - loss.price))}/ชิ้น)</span>
                <div class="muted" style="font-size:12px">${Number(it.qty)} × ${Math.max(1, Number(it.pack_size) || 1)} ชิ้น/แพ็ค = ${unitsOf(it)} ชิ้น · ยอด ฿${money(it.line_total)}</div></li>`).join('')}</ul>
                <div style="margin-top:8px">ตรวจจำนวน จำนวนชิ้นต่อแพ็ค และราคาทุนให้ตรงใบเสร็จก่อน ถ้าถูกต้องแล้วให้ตั้งราคาขายใหม่ในช่องราคาขาย</div>`;
            if (!(await confirmDialog(`มี ${losses.length} รายการที่ราคาขายต่ำกว่าต้นทุนต่อชิ้น`,
                { title: 'ราคาขายจะขาดทุน — ตรวจสอบก่อนบันทึก', okText: 'ตรวจแล้ว บันทึกราคานี้', cancelText: 'กลับไปแก้ไข', danger: true, html, width: 620 }))) return;
        }
        const lossOk = new Set(losses.map((x) => x.it));

        if (editing && !editing.ordered && !(await confirmEditReview(rows))) return;
        if (mode === 'receive' && !(await confirmDialog('สินค้าตามรายการในฟอร์มจะเข้าสต๊อกทันที และใบสั่งซื้อจะกลายเป็นใบซื้อ (แก้ไขภายหลังได้เหมือนใบซื้อทั่วไป)',
            { title: `ยืนยันรับสินค้าตาม ${editing.doc_no}?`, okText: 'ยืนยันรับสินค้าเข้าสต๊อก' }))) return;
        busy = mode;
        draw();
        try {
            const payload = {
                header: { ...header },
                items: rows.map((it) => ({
                    name: (it.receipt_name || it.name).trim(), product_name: it.name.trim(), pack_size: Math.max(1, Number(it.pack_size) || 1),
                    pack_fixed: !!it.packFixed, keep_price: it.item_type === 'stock' && !!it.keepPrice,
                    // An existing product keeps its normal price unless the price was typed in on purpose.
                    change_price: it.item_type === 'stock' && !!it.match && !!it.priceTouched && !it.keepPrice && !it.promo,
                    confirm_loss: lossOk.has(it),
                    item_type: it.item_type, product_id: chosenProductId(it), new_product: it.item_type === 'stock' && it.forceNew,
                    barcode: it.barcode.trim(), qty: Number(it.qty), unit_cost: Number(it.unit_cost),
                    line_total: Number(it.line_total), sale_price: Number(it.sale_price) || null,
                    ...(it.item_type === 'stock' && it.promo ? { promo: true, regular_price: Number(it.regular_price) || null } : {}),
                })),
                attachments: photos.map((p) => p.token),
                source,
                ...(mode === 'order' && !editing ? { order: true, draft: !orderDraft } : {}),
                ...(mode === 'receive' ? { receive: true } : {}),
            };
            const res = editing ? await api.put(`/purchases/${editing.id}`, payload) : await api.post('/purchases', payload);
            const d = res.data;
            if (d.ordered) {
                const placeAfter = mode === 'place' ? { id: d.id, doc_no: d.doc_no } : null;
                success = d.status === 'draft'
                    ? `บันทึกร่างใบสั่งซื้อ ${d.doc_no} แล้ว: ${d.items} รายการ ยอด ฿${money(d.total)} — ยังไม่ได้สั่ง`
                    : `บันทึกใบสั่งซื้อ ${d.doc_no} แล้ว: ${d.items} รายการ ยอด ฿${money(d.total)} — รอร้านมาส่ง (ยังไม่เข้าสต๊อก)`;
                clearForm();
                formOpen = false;
                busy = null;
                if (placeAfter) {
                    await placeDoc(placeAfter.id, placeAfter.doc_no, false);
                    return;
                }
                await loadDocs();
                draw();
                return;
            }
            const newCount = d.items.filter((i) => i.new).length;
            const supplyCount = d.items.filter((i) => i.type === 'supply').length;
            const unitsIn = d.items.filter((i) => i.type !== 'supply').reduce((n, i) => n + Number(i.units || 0), 0);
            success = `${d.received ? 'รับสินค้าตามใบสั่งซื้อ' : editing ? 'บันทึกการแก้ไขใบซื้อ' : 'บันทึกใบซื้อ'} ${d.doc_no} แล้ว: สินค้าใหม่ ${newCount} รายการ เติมสต๊อก ${d.items.length - newCount - supplyCount} รายการ (เข้าสต๊อกรวม ${unitsIn} ชิ้น)${supplyCount ? ` ใช้ในกิจการ ${supplyCount} รายการ ฿${money(d.supply_total)}` : ''} ยอด ฿${money(d.total)}`;
            const back = d.items.filter((i) => i.reactivated).map((i) => i.name);
            if (back.length) success += ` · กลับมาจำหน่าย ${back.length} รายการ: ${back.join(', ')}`;
            clearForm();
            formOpen = false;
            await loadDocs();
        } catch (e) {
            error = e.message;
        }
        busy = null;
        draw();
        showFormError();
    }

    /** draw() keeps the form where it was scrolled: bring a save error into view. */
    function showFormError() {
        if (error && formOpen) container.querySelector('.pc-modal-body .error-box')?.scrollIntoView({ block: 'nearest' });
    }

}
