import { api } from '../api.js';
import { openLowStockAssist } from '../low-stock-assist.js';
import { money, count, escapeHtml, fmtDate, fmtDateTime, todayISO } from '../util.js';
import { alertDialog, confirmDialog, promptDialog } from '../dialog.js';
import { openDetailModal } from '../detail-modal.js';
import { openProductModal, openOrderCheckModal } from '../product-modal.js';
import { openPoBuilder } from '../po-builder.js';
import { openSplitModal } from '../split-modal.js';
import { openDamageModal, openDamageReport } from '../damage-modal.js';
import { openInventoryMobile } from '../inventory-mobile.js';
import { openMobileCount } from './count-mobile.js';
import { openTrendCompare, COMPARE_MAX } from '../trend-compare.js';
import { fileToDataUrl, thumbDataUrl } from '../images.js';

const QR_LIB = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/+esm';

/** [key, header, tooltip, type] — type picks how the column sorts and which way it starts. */
const COLUMNS = [
    ['name', 'สินค้า', 'ชื่อสินค้า ใต้ชื่อคือบาร์โค้ดชิ้น ตามด้วย (บาร์โค้ดแพ็ค ×ชิ้นต่อแพ็ค ราคายกแพ็ค)', 'text'],
    ['qty_received', 'รับเข้า', '', 'num'],
    ['qty_sold', 'ขายแล้ว', '', 'num'],
    ['qty_stock', 'คงเหลือ', '', 'num'],
    ['cost_price', 'ต้นทุน/ชิ้น', '', 'num'],
    ['sale_price', 'ราคาขาย', '', 'num'],
    ['margin_percent', 'กำไร %', '', 'num'],
    ['stock_cost_value', 'มูลค่าทุนคงเหลือ', '', 'num'],
    ['profit_total', 'กำไรสะสม', '', 'num'],
    ['last_purchase', 'ซื้อล่าสุด', '', 'date'],
    ['last_counted_at', 'นับล่าสุด', 'วันที่นับสินค้านี้ครั้งล่าสุด (การนับที่มีผลแล้ว) กดเพื่อดูทุกวันที่นับ', 'date'],
];
// A product not counted for longer than this (or never) is due for counting.
const COUNT_DUE_DAYS = 14;
/** Whole days since the product was last counted (null = never). */
const daysSinceCount = (p) => (p.last_counted_at
    ? Math.max(0, Math.round((Date.parse(`${todayISO()}T00:00:00Z`) - Date.parse(`${String(p.last_counted_at).slice(0, 10)}T00:00:00Z`)) / 864e5))
    : null);
const SORT_KEY = 'inventory.sort';
const FILTER_KEY = 'inventory.filter';
const FILTERS = [
    ['all', 'ทั้งหมด', () => true],
    // No piece barcode yet: still to be collected, or marked as an item that really has none.
    ['nobarcode', 'ยังไม่มีบาร์โค้ด', (p) => !(p.barcode || '').trim() && !Number(p.no_barcode)],
    ['barcodeless', 'สินค้าไม่มีบาร์โค้ด', (p) => !(p.barcode || '').trim() && !!Number(p.no_barcode)],
    ['nopic', 'ไม่มีรูป', (p) => !p.image_token],
    ['consign', 'สินค้าฝากขาย', (p) => p.consignor_id != null],
    // Store goods at or below the low-stock line set on this page (the test needs it: set in render).
    ['low', 'ใกล้หมด', null],
    ['out', 'สินค้าหมด (เหลือต่ำกว่า 1)', (p) => Number(p.qty_stock) < 1],
    ['discontinued', 'เลิกจำหน่าย', (p) => !!p.discontinued_at],
    ['oldstock', 'สินค้าเก่าของร้าน', (p) => !!Number(p.old_stock)],
    // Still on sale (or still holding stock) and not counted within COUNT_DUE_DAYS days, or never.
    ['countdue', `ยังไม่ได้นับเกิน ${COUNT_DUE_DAYS} วัน`, (p) => (!p.discontinued_at || Number(p.qty_stock) !== 0)
        && (daysSinceCount(p) === null || daysSinceCount(p) > COUNT_DUE_DAYS)],
    ['nocost', 'ไม่ทราบต้นทุน', (p) => p.consignor_id == null && !(Number(p.cost_price) > 0)],
    // Same / almost the same name of the same owner (the test needs the loaded list: set in render).
    ['dup', 'สินค้าซ้ำซ้อน', null],
];
const FILTER_TIPS = {
    oldstock: 'สินค้าที่ร้านซื้อไว้ก่อนใช้ระบบ ต้นทุนนับเป็นทุนของร้าน ไม่เป็นกำไร — ติ๊กเลือกสินค้าในตารางแล้วกด "ระบุเป็นสินค้าเก่า" หรือระบุจากหน้ารายละเอียดสินค้า',
    discontinued: 'สินค้าที่ตั้งเลิกจำหน่ายแล้ว ไม่แสดงในรายการหน้าขาย (POS) แต่สแกนบาร์โค้ดที่ตรงยังดูราคาและหยิบลงตะกร้าได้ ไม่แสดงในแท็บอื่นเมื่อไม่มีคงเหลือ',
    nobarcode: 'สินค้าที่ยังไม่ได้เก็บบาร์โค้ดชิ้น (ตัวสินค้ามีบาร์โค้ดแต่ยังไม่ได้บันทึก) — ถ้าสินค้าไม่มีบาร์โค้ดจริง กด "ไม่มีบาร์โค้ด" ในคอลัมน์บาร์โค้ดชิ้น',
    barcodeless: 'สินค้าที่ทำเครื่องหมายว่าไม่มีบาร์โค้ดจริง (ทำเอง ขายแยกชิ้น ฯลฯ) ไม่ต้องเก็บบาร์โค้ด',
    low: 'สินค้าของร้านที่คงเหลือไม่เกินเกณฑ์ใกล้หมด (ไม่รวมสินค้าเลิกจำหน่าย) — ตั้งเกณฑ์ได้ใต้แท็บนี้',
    countdue: 'สินค้าที่ยังไม่ได้นับเลย หรือนับครั้งล่าสุดนานกว่า 14 วัน (ไม่รวมสินค้าเลิกจำหน่ายที่ไม่มีคงเหลือ) — นับได้ที่หน้าตรวจนับสต๊อก ปุ่มนับรายการ',
    dup: 'ชื่อเดียวกันหรือสะกดต่างกันเล็กน้อย ของเจ้าของเดียวกัน (ขนาด/ตัวเลขในชื่อตรงกัน)',
};
const thCollator =new Intl.Collator('th', { numeric: true, sensitivity: 'base' });

/**
 * Sale price colour by profit on the price: at least 20% green, above 0% yellow, at or below cost red.
 * No colour while the cost is unknown (0).
 */
function marginStyle(price, cost) {
    price = Number(price);
    cost = Number(cost);
    if (!(cost > 0)) return '';
    if (!(price > 0)) return 'color:var(--bad);font-weight:600';
    const m = ((price - cost) / price) * 100;
    const c = m >= 20 - 1e-9 ? 'var(--ok)' : m > 0 ? 'var(--warn)' : 'var(--bad)';
    return `color:${c};font-weight:600`;
}
const marginTitle = (price, cost) => (Number(cost) > 0 && Number(price) > 0
    ? `กำไร ${(((Number(price) - Number(cost)) / Number(price)) * 100).toFixed(1)}% ของราคาขาย (เขียว ≥ 20% · เหลือง ต่ำกว่า 20% · แดง เท่าทุนหรือขาดทุน)` : '');

export async function render(container, { navigate, permissions, user }) {
    let search = '';
    let res = null;
    // Barcode editor: piece barcode (scanned at the POS) + any number of pack barcodes.
    // Admins can also hand the product to a consignor (goods that skipped receiving).
    let editing = null; // { id, name, barcode, packs: [{ codes: [barcode...], pack_size, sale_price }], consign, consignorId, consignCost, error, busy }

    /**
     * Pack barcodes as edited: one row per pack (size + whole-pack price) holding all its barcodes,
     * e.g. the same 12-bottle pack from two suppliers. Saved as one pack barcode per code.
     */
    function packRows(list) {
        const rows = new Map();
        for (const b of list) {
            const key = `${b.pack_size}|${b.sale_price ?? ''}`;
            if (!rows.has(key)) rows.set(key, { codes: [], pack_size: b.pack_size, sale_price: b.sale_price });
            if (b.barcode) rows.get(key).codes.push(b.barcode);
        }
        return [...rows.values()].map((r) => (r.codes.length ? r : { ...r, codes: [''] }));
    }
    const canEdit = permissions.includes('purchase.create');
    const canConsign = canEdit && user?.role === 'admin';
    // Admin / manager: merge duplicate rows of one item (store goods or consigned goods alike).
    const canMerge = canEdit && ['admin', 'manager'].includes(user?.role);
    // Counting one product at a time with no round open (นับรายการ): over 10 pieces off waits for a manager.
    const canCount = permissions.includes('stockcount.create');
    // Admin / manager: sales booked with no cost (sold before the first purchase) that can now be costed.
    const canFixCost = ['admin', 'manager'].includes(user?.role);
    // Admin / manager: set the piece sale price of the store's goods in the editor.
    const canSetPrice = canEdit && ['admin', 'manager'].includes(user?.role);
    let zeroCost = [];
    // Store goods with this many pieces or fewer are running low: the product's own line (set by the
    // low-stock assistant, migration 0078), else the shop-wide setting low_stock_threshold.
    const lowAt = () => Number(res?.low_stock_threshold ?? 10);
    const lineOf = (p) => (p.low_stock_at === null || p.low_stock_at === undefined ? lowAt() : Number(p.low_stock_at));
    const isLow = (p) => p.consignor_id == null && !p.discontinued_at && Number(p.qty_stock) <= lineOf(p);
    let lowBusy = false;
    let consignors = null; // loaded the first time an admin opens the editor
    const picked = new Set(); // products ticked: store goods for a purchase order; any (admin / manager) to merge
    /** Ticked store goods (consigned goods are never bought from suppliers). */
    const pickedStore = () => [...picked].filter((id) => res?.data.some((p) => Number(p.id) === id && p.consignor_id == null));
    let sort = { key: 'name', dir: 'asc' };
    try {
        const saved = JSON.parse(localStorage.getItem(SORT_KEY) || 'null');
        if (saved && COLUMNS.some(([k]) => k === saved.key) && ['asc', 'desc'].includes(saved.dir)) sort = saved;
    } catch (e) { /* private mode / bad value */ }
    // A phone used as this computer's barcode scanner: { code, after, phone, shown, qr, codes, timer }.
    let link = null;
    let filter = 'all';
    // Discontinued goods with no stock show only under their own tab; with stock they stay in view.
    const listedUnder = (k) => res.data.filter((p) => k === 'discontinued' || !p.discontinued_at || Number(p.qty_stock) > 0).filter(filterFn(k));
    try {
        const saved = localStorage.getItem(FILTER_KEY);
        if (FILTERS.some(([k]) => k === saved)) filter = saved;
    } catch (e) { /* private mode */ }

    /** Last counted: the date and how long ago (due = red), a click lists every count of the product. */
    function countCell(p) {
        const days = daysSinceCount(p);
        const due = days === null || days > COUNT_DUE_DAYS;
        const label = days === null ? 'ยังไม่เคยนับ' : `${fmtDate(p.last_counted_at)}<div style="font-size:11.5px">${days === 0 ? 'วันนี้' : `${count(days)} วันก่อน`} · ${count(p.count_times)} ครั้ง</div>`;
        return `<button type="button" class="link-btn" data-counts="${p.id}" style="text-align:right;font-weight:400;${due ? 'color:var(--bad)' : 'color:inherit'}" title="ดูทุกวันที่นับสินค้านี้">${label}</button>`;
    }

    function openCounts(id) {
        const p = res.data.find((x) => String(x.id) === String(id));
        const STATUS = { approved: 'มีผลแล้ว', submitted: 'รอผู้จัดการรับรอง', cancelled: 'ไม่รับรอง / ยกเลิก' };
        openDetailModal(async () => {
            const rows = (await api.get(`/inventory/${id}/counts`)).data;
            const done = rows.filter((r) => r.status === 'approved');
            return {
                title: `การนับสินค้า: ${p ? p.name : ''}`,
                note: rows.length
                    ? `นับแล้ว ${done.length} ครั้ง · ล่าสุด ${done[0] ? fmtDateTime(done[0].at) : '-'} · คงเหลือตอนนี้ ${p ? count(p.qty_stock) : '-'} ชิ้น — "ในระบบ" คือยอดในระบบตอนนับ`
                    : 'ยังไม่เคยนับสินค้านี้ — นับได้ที่หน้าตรวจนับสต๊อก ปุ่มนับรายการ',
                sections: [{
                    title: 'วันที่นับ',
                    total: false,
                    columns: [['at', 'วันเวลาที่นับ', 'datetime'], ['doc_no', 'เลขที่', 'text'], ['kind', 'แบบ', 'text'], ['counter_name', 'ผู้นับ', 'text'],
                        ['system', 'ในระบบ', 'qty'], ['counted', 'นับได้', 'qty'], ['diff', 'ผลต่าง', 'text'], ['why', 'สาเหตุ / หมายเหตุ', 'text'], ['state', 'ผล', 'text']],
                    rows: rows.map((r) => ({
                        at: r.at, doc_no: r.doc_no, kind: r.kind === 'item' ? 'นับรายการ' : 'รอบทั้งร้าน', counter_name: r.counter_name,
                        system: r.system_at_count, counted: r.counted_at_count,
                        diff: r.diff_at_count ? `${r.diff_at_count > 0 ? '+' : ''}${r.diff_at_count}` : 'ตรง',
                        why: [r.reason_label, r.diff_detail, r.count_place ? `นับที่ ${r.count_place}` : null, r.cancel_reason ? `เหตุผล: ${r.cancel_reason}` : null,
                            r.edited_at ? `แก้ไขแล้ว (เดิมนับได้ ${r.original_counted_qty}) โดย ${r.editor_name || '-'} ${fmtDateTime(r.edited_at)}: ${r.edit_reason || '-'}` : null].filter(Boolean).join(' · '),
                        state: STATUS[r.status] || r.status,
                    })),
                }],
            };
        });
    }

    function sortValue(p, key) {
        if (key === 'packs') return p.pack_barcodes[0]?.barcode ?? '';
        return p[key];
    }

    /** Sorted copy; empty values (no barcode, never bought) always go last. */
    function sorted(list) {
        const [, , , type] = COLUMNS.find(([k]) => k === sort.key);
        const sign = sort.dir === 'asc' ? 1 : -1;
        return [...list].sort((a, b) => {
            const va = sortValue(a, sort.key);
            const vb = sortValue(b, sort.key);
            const ea = va === null || va === undefined || va === '';
            const eb = vb === null || vb === undefined || vb === '';
            if (ea || eb) return ea === eb ? thCollator.compare(a.name, b.name) : (ea ? 1 : -1);
            let c = type === 'num' ? Number(va) - Number(vb) : thCollator.compare(String(va), String(vb));
            if (c === 0) c = thCollator.compare(a.name, b.name) * sign;
            return c * sign;
        });
    }

    function headHtml() {
        return (canEdit ? '<th class="pick-col"><input type="checkbox" data-pick-all title="เลือกสินค้าที่แสดงทั้งหมด" aria-label="เลือกทั้งหมด"></th>' : '') + COLUMNS.map(([key, label, title, type]) => {
            const on = sort.key === key;
            const aria = on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
            return `<th aria-sort="${aria}" class="${type === 'num' ? 'num' : ''}"${title ? ` title="${escapeHtml(title)}"` : ''}>
              <button type="button" class="th-sort ${on ? 'on' : ''}" data-sort="${key}">${escapeHtml(label)}<span class="th-arrow" aria-hidden="true">${on ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span></button></th>`;
        }).join('');
    }

    async function load() {
        const q = search ? `&q=${encodeURIComponent(search)}` : '';
        res = await api.get(`/inventory?consigned=1${q}`);
        if (canFixCost) zeroCost = (await api.get('/inventory/zero-cost').catch(() => ({ data: [] }))).data;
        draw();
    }

    function filterFn(key) {
        if (key === 'low') return isLow;
        return key === 'dup' ? (p) => dupsOf(p).length > 1 : FILTERS.find(([k]) => k === key)[2];
    }

    // A redraw (after saving an edit, say) keeps the table where it was: the row worked on (or,
    // when it has left the filter, the row after it) stays at the same height on screen, so the
    // next item is right there. The wide table scrolls inside its own box (.boxed), which a fresh
    // table would otherwise start at the top.
    let focusRow = null; // id of the row last clicked in
    function captureView() {
        const wrap = container.querySelector('.table-wrap.sticky-page');
        if (!wrap) return null;
        const boxed = wrap.classList.contains('boxed');
        const box = boxed ? wrap.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
        const headH = wrap.querySelector('thead')?.offsetHeight || 0;
        const rows = [...wrap.querySelectorAll('tbody tr[data-row]')];
        const visible = (r) => { const b = r.getBoundingClientRect(); return b.bottom > box.top + headH && b.top < box.bottom; };
        let i = rows.findIndex((r) => r.dataset.row === String(focusRow));
        if (i < 0 || !visible(rows[i])) i = rows.findIndex(visible);
        return {
            left: wrap.scrollLeft, top: wrap.scrollTop, winY: window.scrollY,
            ids: i < 0 ? [] : rows.slice(i, i + 30).map((r) => r.dataset.row),
            rowTop: i < 0 ? 0 : rows[i].getBoundingClientRect().top,
        };
    }
    function restoreView(v) {
        const wrap = container.querySelector('.table-wrap.sticky-page');
        if (!v || !wrap) return;
        // Box it now (as responsive.js would on the next frame) so it can be scrolled at once.
        const table = wrap.querySelector(':scope > table');
        if (table) wrap.classList.toggle('boxed', table.offsetWidth > wrap.clientWidth + 1);
        wrap.scrollLeft = v.left;
        wrap.scrollTop = v.top;
        window.scrollTo(0, v.winY);
        const row = v.ids.map((id) => wrap.querySelector(`tr[data-row="${id}"]`)).find(Boolean);
        if (!row) return;
        const d = row.getBoundingClientRect().top - v.rowTop;
        if (wrap.classList.contains('boxed')) wrap.scrollTop += d; else window.scrollBy(0, d);
    }

    function draw() {
        const s = res.summary;
        let shown = sorted(listedUnder(filter));
        // Duplicates: each group's rows together, in the order the sort puts the group's first row.
        if (filter === 'dup') {
            const at = new Map();
            shown.forEach((p, i) => { const g = dupsOf(p)[0].id; if (!at.has(g)) at.set(g, i); });
            shown = shown.map((p, i) => [at.get(dupsOf(p)[0].id), i, p]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
        }
        const canBuy = permissions.includes('purchase.create');
        const view = captureView();
        container.innerHTML = `
        <div id="inv-page" hidden></div>
        <div class="actions-row" style="margin-bottom:12px">
          <button type="button" class="btn secondary" id="mobile-data" title="เปิดบนมือถือ: สแกนบาร์โค้ดด้วยกล้องเพื่อดูข้อมูล ผูกบาร์โค้ด และถ่ายรูปสินค้า">📱 เก็บข้อมูลด้วยมือถือ</button>
          ${canCount ? '<button type="button" class="btn secondary" id="quick-count" title="นับสินค้าทีละรายการโดยไม่ต้องเปิดรอบตรวจนับ: ถ่ายรูป ระบุที่นับ ยอดต่างจากระบบต้องระบุสาเหตุ ต่างเกิน 10 ชิ้นต้องให้ผู้จัดการรับรองก่อนจึงปรับสต๊อก (เมื่อไม่มีรอบตรวจนับเปิดอยู่)">🔢 นับรายการ</button>' : ''}
        </div>
        <div class="kpi-grid">
          <div class="kpi"><div class="lbl">มูลค่าสต๊อก (ต้นทุน)</div><div class="val">฿ ${money(s.stock_cost_value)}</div>
            <div class="sub">${count(s.stock_units)} ชิ้น · ${count(s.items)} รายการ${s.out_of_stock ? ` · หมด ${count(s.out_of_stock)}` : ''}</div></div>
          <div class="kpi"><div class="lbl">มูลค่าสต๊อก (ราคาขาย)</div><div class="val">฿ ${money(s.stock_retail_value)}</div>
            <div class="sub">กำไรที่คาดว่าจะได้ ฿ ${money(s.expected_profit)}</div></div>
          <div class="kpi"><div class="lbl">ยอดขายสะสม</div><div class="val">฿ ${money(s.sales_total)}</div>
            <div class="sub">${count(s.qty_sold)} ชิ้น · ต้นทุนขาย ฿ ${money(s.cogs_total)}</div></div>
          <div class="kpi"><div class="lbl">กำไรขั้นต้น</div><div class="val">฿ ${money(s.gross_profit)}</div>
            <div class="sub">หักค่าวัสดุใช้ในร้าน ฿ ${money(s.supply_cost)}${s.wage_cost ? ` · ค่าแรง ฿ ${money(s.wage_cost)}` : ''}${Number(s.damage_cost) ? ` · สินค้าเสียหาย ฿ ${money(s.damage_cost)}` : ''}${Number(s.count_difference) ? ` · ${s.count_difference < 0 ? 'หัก สินค้าหายจากการนับ' : 'บวก สินค้าเกินจากการนับ'} ฿ ${money(Math.abs(s.count_difference))}` : ''} = กำไรสุทธิ ฿ ${money(s.net_profit)}</div></div>
        </div>
        ${zeroCost.length ? zeroCostHtml() : ''}
        <section class="card card-pad">
          <div class="actions-row" style="justify-content:space-between">
            <input type="search" id="q" class="search-input" placeholder="🔍 ค้นหาชื่อหรือบาร์โค้ด (ชิ้น/แพ็ค) แล้วกด Enter" value="${escapeHtml(search)}">
            <div class="actions-row">
              <button type="button" class="btn secondary" id="phone-link" title="ใช้กล้องมือถือสแกนบาร์โค้ดแล้วส่งเข้าหน้านี้บนคอมพิวเตอร์">📲 ใช้มือถือสแกนให้คอม</button>
              ${canMerge ? `<button type="button" class="btn secondary" id="dup-check" title="หาสินค้าชื่อเดียวกันหรือสะกดต่างกันเล็กน้อยของเจ้าของเดียวกัน แล้วรวมเป็นรายการเดียว">ตรวจสอบสินค้าซ้ำซ้อน (${count(dupGroupList().length)})</button>` : ''}
              ${canMerge ? `<button type="button" class="btn secondary" id="group-picked" ${pickedStore().length > 1 ? '' : 'disabled'} title="ติ๊กเลือกสินค้าของร้านที่หน้าตาคล้ายกัน ไม่มีบาร์โค้ด และต้นทุนเท่ากัน 2 รายการขึ้นไป แล้วรวมเป็นสินค้ารายการเดียวหน้า POS (ขายและนับเป็นกลุ่ม ตัดยอดสลับแต่ละรายการ)">จัดกลุ่มขายหน้า POS (${pickedStore().length})</button>
                <button type="button" class="btn secondary" id="sale-groups" title="ดู แก้ไข หรือยกเลิกกลุ่มขายหน้า POS">กลุ่มขายหน้า POS</button>` : ''}
              ${canMerge && res.old_stock_ready ? `<button type="button" class="btn secondary" id="old-picked" ${pickedStore().length ? '' : 'disabled'} title="ติ๊กเลือกสินค้าของร้านที่ซื้อไว้ก่อนใช้ระบบ แล้วระบุเป็นสินค้าเก่า (ใช้ต้นทุนปัจจุบันของแต่ละสินค้า) ในแท็บสินค้าเก่าปุ่มนี้ใช้ยกเลิกการระบุ">${filter === 'oldstock' ? 'ยกเลิกสินค้าเก่า' : 'ระบุเป็นสินค้าเก่า'} (${pickedStore().length})</button>` : ''}
              ${canMerge ? `<button type="button" class="btn secondary" id="merge-picked" ${picked.size > 1 ? '' : 'disabled'} title="ติ๊กเลือกสินค้าที่เป็นสินค้าเดียวกันในตาราง 2 รายการขึ้นไป แล้วรวมเป็นรายการเดียว (เจ้าของเดียวกัน)">รวมรายการที่เลือก (${picked.size})</button>` : ''}
              ${canEdit ? `<button type="button" class="btn secondary" id="compare-picked" ${picked.size > 1 ? '' : 'disabled'} title="ติ๊กเลือกสินค้าในตาราง 2–${COMPARE_MAX} รายการ แล้วดูกราฟแนวโน้มการขายรายวันเทียบกัน">เปรียบเทียบแนวโน้มการขาย (${picked.size})</button>` : ''}
              ${permissions.includes('reports.view') ? '<button type="button" class="btn secondary" id="damage-report" title="สถิติสินค้าเสียหายที่ตัดสต๊อก แยกตามสินค้า สาเหตุ ร้านที่ซื้อ และรายเดือน">รายงานสินค้าเสียหาย</button>' : ''}
              ${user?.role === 'admin' ? `<button type="button" class="btn secondary" id="order-check" title="หาสินค้าที่ยอดอาจเพี้ยนจากการบันทึกเอกสารล่าช้าหรือสลับลำดับ">ตรวจสอบข้อมูลล่าช้า / สลับลำดับ</button>` : ''}
              ${canBuy ? `<button type="button" class="btn secondary" id="make-po" ${pickedStore().length ? '' : 'disabled'} title="ติ๊กเลือกสินค้าในตาราง แล้วสร้างใบสั่งซื้อแยกตามร้านค้าที่เคยซื้อ (เฉพาะสินค้าของร้าน)">สร้างใบรายการสั่งซื้อ (${pickedStore().length})</button>` : ''}
              ${canBuy ? `<button type="button" class="btn secondary" id="go-reorder" title="รวบรวมสินค้าของร้านที่ใกล้หมด เปรียบเทียบต้นทุนของผู้ขายแต่ละราย แล้วพิมพ์ใบรายการซื้อสินค้า">📋 รายการซื้อสินค้าใกล้หมด</button>` : ''}
              ${canBuy ? `<button type="button" class="btn" id="go-buy">ซื้อสินค้าเข้าร้าน</button>` : ''}
            </div>
          </div>
          <div class="tabs" style="margin-top:12px" role="group" aria-label="กรองสินค้า">
            ${FILTERS.map(([k, l]) => `<button type="button" class="tab-btn ${k === filter ? 'active' : ''}" data-filter="${k}"${FILTER_TIPS[k] ? ` title="${FILTER_TIPS[k]}"` : ''}>${k === 'low' ? `${l} (ตามเกณฑ์)` : l} (${count(listedUnder(k).length)})</button>`).join('')}
          </div>
          ${lowLineHtml()}
          ${filter === 'all' || filter === 'consign' ? '<div class="muted" style="font-size:12px;margin-top:8px">ตัวเลขสรุปด้านบนเป็นของสินค้าของร้านเท่านั้น · สินค้าฝากขายแสดงเฉพาะล็อตที่ยังมีของเหลือ — ค้นหาชื่อ/บาร์โค้ดจะพบล็อตที่หมดหรือคืนผู้ฝากแล้วด้วย (ต้นทุน = ราคาที่ผู้ฝากได้, กำไร = ค่าฝากขายของร้าน)</div>' : ''}
        </section>
        <section class="card">
          <div class="table-wrap sticky-page"><table>
            <thead><tr>${headHtml()}</tr></thead>
            <tbody>${shown.map(row).join('')
                || `<tr><td colspan="${canEdit ? 12 : 11}" class="empty">${filter === 'all' ? 'ยังไม่มีสินค้าของร้าน — เริ่มจากเมนู ซื้อสินค้าเข้าร้าน' : 'ไม่มีสินค้าในกลุ่มนี้'}</td></tr>`}</tbody>
          </table></div>
        </section>
        ${editing ? editHtml() : ''}
        ${link ? linkHtml() : ''}`;
        restoreView(view);
        container.querySelector('tbody')?.addEventListener('click', (ev) => {
            const tr = ev.target.closest('tr[data-row]');
            if (tr) focusRow = tr.dataset.row;
        });

        const input = container.querySelector('#q');
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { search = input.value.trim(); load(); } });
        container.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => {
            const key = b.dataset.sort;
            const [, , , type] = COLUMNS.find(([k]) => k === key);
            // Same column flips; a new column starts A→ก for text, biggest/newest first for numbers and dates.
            sort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: type === 'text' ? 'asc' : 'desc' };
            try { localStorage.setItem(SORT_KEY, JSON.stringify(sort)); } catch (e) { /* private mode */ }
            draw();
        }));
        container.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => {
            filter = b.dataset.filter;
            try { localStorage.setItem(FILTER_KEY, filter); } catch (e) { /* private mode */ }
            draw();
        }));
        container.querySelectorAll('[data-discontinue]').forEach((b) => b.addEventListener('click', () => setDiscontinued(b.dataset.discontinue, b.dataset.on === '1')));
        container.querySelector('#order-check')?.addEventListener('click', () => openOrderCheckModal(navigate));
        container.querySelector('#damage-report')?.addEventListener('click', () => openDamageReport({ canEdit, onChange: load }));
        container.querySelector('#mobile-data').addEventListener('click', () => openInventoryMobile({
            canLink: canEdit, canPhoto: permissions.includes('stockcount.create'), onClose: load,
        }));
        container.querySelector('#quick-count')?.addEventListener('click', () => {
            openMobileCount({ quick: true, stockCount: null, items: [], onClose: load });
        });
        container.querySelector('#phone-link').addEventListener('click', () => {
            if (link) { link.shown = true; draw(); } else openLink();
        });
        bindLink();
        container.querySelectorAll('[data-product]').forEach((b) => b.addEventListener('click', () => openProductModal(b.dataset.product, navigate, { onChange: load })));
        container.querySelectorAll('[data-split]').forEach((b) => b.addEventListener('click', () => openSplitModal(b.dataset.split, { onDone: load })));
        container.querySelectorAll('[data-counts]').forEach((b) => b.addEventListener('click', () => openCounts(b.dataset.counts)));
        container.querySelectorAll('[data-damage]').forEach((b) => b.addEventListener('click', () => openDamageModal(b.dataset.damage, { onDone: load })));
        container.querySelectorAll('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
            const p = res.data.find((x) => String(x.id) === b.dataset.claim);
            const ok = await confirmDialog(
                `ยอดขาย «${p.name}» ${count(p.store_sold_qty)} ชิ้นที่ขายก่อนเปลี่ยนเป็นสินค้าฝากขาย จะย้ายจากกำไรของร้านไปเป็นรายรับในบัญชีของ ${p.consignor_name} (หักค่าฝากขายแล้ว)`,
                { title: 'โอนยอดขายเดิมเข้าบัญชีผู้ฝาก?', okText: 'โอนยอดขาย' }
            );
            if (!ok) return;
            b.disabled = true;
            try {
                const r = (await api.post(`/inventory/${p.id}/claim-sales`)).data;
                await alertDialog(`โอนยอดขาย ${count(r.qty)} ชิ้น ฿${money(r.sale)} หักค่าฝากขาย ฿${money(r.fee)} เข้าบัญชี ${p.consignor_name} แล้ว`, { title: 'โอนยอดขายแล้ว' });
                await load();
            } catch (err) {
                b.disabled = false;
                alertDialog(err.message, { tone: 'error' });
            }
        }));
        container.querySelectorAll('[data-merge]').forEach((b) => b.addEventListener('click', () => {
            mergeInto(res.data.find((x) => String(x.id) === b.dataset.merge));
        }));
        container.querySelectorAll('[data-no-barcode]').forEach((b) => b.addEventListener('click', () => {
            b.disabled = true;
            setNoBarcode(b.dataset.noBarcode, b.dataset.on === '1');
        }));
        container.querySelectorAll('[data-held-release]').forEach((b) => b.addEventListener('click', () => releaseHeld(b.dataset.heldRelease, b.dataset.code)));
        container.querySelector('#zc-view')?.addEventListener('click', () => openDetailModal(async () => ({
            title: 'ยอดขายที่ต้นทุนเป็น 0',
            note: 'สินค้าเหล่านี้ขายไปก่อนบันทึกใบซื้อครั้งแรก ตอนขายยังไม่มีต้นทุน ระบบจึงบันทึกต้นทุนเป็น 0 ทำให้กำไรสูงเกินจริง ต้นทุนที่จะเติมคิดจากทุน/ชิ้นในใบซื้อแรกของสินค้านั้น',
            sections: [{ title: 'แยกตามสินค้า', columns: [['product', 'สินค้า', 'text'], ['first_purchase', 'ใบซื้อแรก', 'text'], ['qty', 'ชิ้นที่ขาย', 'qty'], ['sales', 'ยอดขาย', 'money'], ['piece_cost', 'ทุน/ชิ้น', 'money'], ['cost', 'ต้นทุนที่จะเติม', 'money']], rows: zeroCost }],
        })));
        container.querySelector('#zc-fill')?.addEventListener('click', fillZeroCost);
        // Ticking products for a purchase order: the button count updates without redrawing the table.
        const poBtn = container.querySelector('#make-po');
        const mergeBtn = container.querySelector('#merge-picked');
        const groupBtn = container.querySelector('#group-picked');
        const compareBtn = container.querySelector('#compare-picked');
        const syncPick = () => {
            const storePicks = pickedStore().length;
            if (poBtn) {
                poBtn.textContent = `สร้างใบรายการสั่งซื้อ (${storePicks})`;
                poBtn.disabled = !storePicks;
            }
            const oldBtn = container.querySelector('#old-picked');
            if (oldBtn) {
                oldBtn.textContent = `${filter === 'oldstock' ? 'ยกเลิกสินค้าเก่า' : 'ระบุเป็นสินค้าเก่า'} (${storePicks})`;
                oldBtn.disabled = !storePicks;
            }
            if (groupBtn) {
                groupBtn.textContent = `จัดกลุ่มขายหน้า POS (${storePicks})`;
                groupBtn.disabled = storePicks < 2;
            }
            if (mergeBtn) {
                mergeBtn.textContent = `รวมรายการที่เลือก (${picked.size})`;
                mergeBtn.disabled = picked.size < 2;
            }
            if (compareBtn) {
                compareBtn.textContent = `เปรียบเทียบแนวโน้มการขาย (${picked.size})`;
                compareBtn.disabled = picked.size < 2;
            }
            const boxes = [...container.querySelectorAll('[data-pick]')];
            const all = container.querySelector('[data-pick-all]');
            if (all) {
                all.checked = boxes.length > 0 && boxes.every((b) => b.checked);
                all.indeterminate = !all.checked && boxes.some((b) => b.checked);
            }
        };
        container.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('change', () => {
            if (b.checked) picked.add(Number(b.dataset.pick)); else picked.delete(Number(b.dataset.pick));
            syncPick();
        }));
        container.querySelector('[data-pick-all]')?.addEventListener('change', (e) => {
            container.querySelectorAll('[data-pick]').forEach((b) => {
                b.checked = e.target.checked;
                if (b.checked) picked.add(Number(b.dataset.pick)); else picked.delete(Number(b.dataset.pick));
            });
            syncPick();
        });
        syncPick();
        mergeBtn?.addEventListener('click', mergePicked);
        container.querySelector('#old-picked')?.addEventListener('click', markOldPicked);
        groupBtn?.addEventListener('click', groupPicked);
        container.querySelector('#sale-groups')?.addEventListener('click', openSaleGroups);
        container.querySelectorAll('[data-sale-group]').forEach((b) => b.addEventListener('click', openSaleGroups));
        compareBtn?.addEventListener('click', () => {
            if (picked.size > COMPARE_MAX) {
                alertDialog(`เปรียบเทียบได้ครั้งละไม่เกิน ${COMPARE_MAX} รายการ (เลือกไว้ ${picked.size} รายการ) กรุณาเอาติ๊กออกบางรายการ`, { title: 'เปรียบเทียบแนวโน้มการขาย' });
                return;
            }
            openTrendCompare([...picked], navigate, { canAi: permissions.includes('ai.use') });
        });
        container.querySelector('#dup-check')?.addEventListener('click', checkDuplicates);
        poBtn?.addEventListener('click', () => openPoBuilder(pickedStore(), {
            navigate,
            onDone: () => { picked.clear(); draw(); },
        }));
        container.querySelector('#go-reorder')?.addEventListener('click', () => navigate('reorder'));
        container.querySelector('#low-save')?.addEventListener('click', saveLowAt);
        container.querySelector('#low-assist')?.addEventListener('click', () => openLowStockAssist({ onSaved: load }));
        container.querySelector('#low-at')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveLowAt(); });
        const buy = container.querySelector('#go-buy');
        if (buy) buy.addEventListener('click', () => navigate('purchase'));
        container.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', async () => {
            const p = res.data.find((x) => String(x.id) === b.dataset.edit);
            const consigned = p.consignor_id != null;
            if (canConsign && !consigned && !consignors) consignors = (await api.get('/consignors/options').catch(() => ({ data: [] }))).data;
            editing = {
                id: p.id, name: p.name, barcode: p.barcode || '', packs: packRows(p.pack_barcodes), consigned, consignorName: p.consignor_name,
                imageToken: p.image_token || null, photoData: null, // photoData: the new photo, saved with the rest
                // As shown when opened: the server keeps barcodes added meanwhile (e.g. from a phone) instead of wiping them.
                origBarcode: p.barcode || '', origPacks: p.pack_barcodes.map((b) => b.barcode).filter(Boolean),
                consign: false, consignorId: '', consignCost: String(Number(p.cost_price)), salePrice: Number(p.sale_price),
                priceInput: String(Number(p.sale_price)), costPrice: Number(p.cost_price), knownCost: '',
                // Manufacturer's promotion: priceInput = the promotion price, regularInput = the normal price kept aside.
                promo: !!Number(p.on_promo), regularInput: p.regular_price != null ? String(Number(p.regular_price)) : '',
                promoPrice: p.promo_price != null ? Number(p.promo_price) : null, forgetPromo: false,
                soldQty: Number(p.qty_sold),
                // Goods the store had before using the system (admin / manager).
                oldStock: !!Number(p.old_stock), origOldStock: !!Number(p.old_stock),
                oldCost: Number(p.old_stock) && p.old_stock_cost != null ? String(Number(p.old_stock_cost)) : (Number(p.cost_price) > 0 ? String(Number(p.cost_price)) : ''),
                origOldCost: p.old_stock_cost != null ? Number(p.old_stock_cost) : null,
                // Cost not from a purchase yet: unknown (0) or set by hand, so it can be set / corrected.
                costByHand: p.consignor_id == null && !p.last_purchase,
                pastQty: Number(p.store_sold_qty), claimPast: true,
                // Consigned goods (admin): what the consignor gets and the shelf price, per piece.
                cpCost: String(Number(p.cost_price)), cpPrice: String(Number(p.sale_price)),
                error: null, busy: false,
            };
            if (!consigned && !editing.packs.length) editing.packs.push({ codes: [''], pack_size: '' });
            draw();
            container.querySelector(consigned ? '#bc-piece' : '#bc-name')?.focus();
            if (!consigned) {
                const e = editing;
                const opts = (await api.get(`/inventory/${p.id}/name-options`).catch(() => ({ data: [] }))).data;
                if (editing === e && opts.length) {
                    e.nameOptions = opts;
                    const focused = document.activeElement?.id;
                    draw();
                    if (focused) container.querySelector(`#${focused}`)?.focus();
                }
            }
        }));
        if (editing) bindEdit();
    }

    // ---- phone as this computer's barcode scanner ----
    async function openLink() {
        try {
            const res = await api.post('/scan-links');
            const url = `${location.origin}${location.pathname}#/scanlink?c=${res.code}`;
            let qrSvg;
            try {
                const { default: qrcode } = await import(QR_LIB);
                const qr = qrcode(0, 'M');
                qr.addData(url);
                qr.make();
                qrSvg = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
            } catch (e) {
                qrSvg = '<div class="muted" style="font-size:12px">โหลดตัวสร้าง QR-Code ไม่ได้ (ต้องต่ออินเทอร์เน็ต)</div>';
            }
            link = { code: res.code, after: 0, phone: null, shown: true, qr: qrSvg, codes: [] };
            link.timer = setInterval(pollLink, 1500);
            draw();
        } catch (e) { alertDialog(e.message, { tone: 'error' }); }
    }

    function closeLink() {
        if (!link) return;
        clearInterval(link.timer);
        api.post(`/scan-links/${link.code}/close`).catch(() => {});
        link = null;
    }

    let polling = false;
    async function pollLink() {
        // Left the inventory page: stop listening.
        if (!document.getElementById('inv-page')) { closeLink(); return; }
        if (polling || !link) return;
        polling = true;
        const l = link;
        try {
            const res = await api.get(`/scan-links/${l.code}/codes?after=${l.after}`);
            if (link !== l) return;
            const was = JSON.stringify(l.phone);
            l.phone = res.phone;
            for (const c of res.codes) {
                l.after = Math.max(l.after, Number(c.id));
                l.codes.unshift(c.barcode);
                applyCode(c.barcode);
            }
            l.codes.length = Math.min(l.codes.length, 8);
            if (!res.active) {
                clearInterval(l.timer);
                link = null;
                draw();
            } else if (res.codes.length || JSON.stringify(l.phone) !== was) {
                updateLinkUi();
            }
        } catch (e) { /* network hiccup: try again */ } finally { polling = false; }
    }

    /**
     * A barcode from the phone: into the barcode editor when it is open (the focused
     * barcode box, else the piece barcode if empty, else a pack row), otherwise it searches the list.
     */
    function applyCode(code) {
        if (editing) {
            const e = editing;
            const focused = document.activeElement;
            if (focused && container.contains(focused) && (focused.id === 'bc-piece' || focused.dataset?.pf === 'barcode')) {
                focused.value = code;
                focused.dispatchEvent(new Event('input', { bubbles: true }));
                return;
            }
            if (!e.barcode.trim() || e.consigned) {
                e.barcode = code;
            } else if (e.barcode.trim() !== code && !e.packs.some((p) => p.codes.some((c) => c.trim() === code))) {
                const empty = e.packs.find((p) => p.codes.some((c) => !c.trim()));
                if (empty) empty.codes[empty.codes.findIndex((c) => !c.trim())] = code;
                else e.packs.push({ codes: [code], pack_size: '' });
            }
            draw();
            return;
        }
        search = code;
        load();
    }

    function linkStatus() {
        const p = link.phone;
        if (!p) return '<span class="pill muted">รอมือถือสแกน QR-Code</span>';
        return p.online ? `<span class="pill ok">มือถือเชื่อมต่อแล้ว</span> ${escapeHtml(p.user_name)}` : '<span class="pill warn">มือถือไม่ได้เปิดหน้าสแกนอยู่</span>';
    }

    function linkHtml() {
        if (!link.shown) {
            return `<div class="card card-pad" style="position:fixed;right:16px;bottom:16px;z-index:45;display:flex;gap:10px;align-items:center;flex-wrap:wrap;max-width:calc(100% - 32px);box-shadow:0 10px 30px rgba(10,18,36,.2)">
              <span>📲</span><span data-link-status>${linkStatus()}</span>
              <span class="muted" style="font-size:12.5px" data-link-last>${link.codes[0] ? `ล่าสุด ${escapeHtml(link.codes[0])}` : ''}</span>
              <button type="button" class="btn secondary sm" data-link-show>แสดง QR-Code</button>
              <button type="button" class="btn secondary sm" data-link-stop>หยุด</button></div>`;
        }
        return `
        <div class="modal-backdrop">
          <div class="modal" role="dialog" aria-modal="true" style="width:520px">
            <div class="modal-head"><h2>📲 ใช้มือถือสแกนบาร์โค้ดให้คอมพิวเตอร์</h2>
              <button type="button" class="modal-close" data-link-hide title="ซ่อน" aria-label="ซ่อน">✕</button></div>
            <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;align-items:center;text-align:center">
              <div class="qr-login-img" style="width:220px">${link.qr}</div>
              <div style="font-size:13.5px">ใช้มือถือที่ลงชื่อเข้าใช้ระบบนี้ไว้ สแกน QR-Code นี้ แล้วกด "เปิดกล้องสแกน" บนมือถือ</div>
              <div data-link-status>${linkStatus()}</div>
              <div class="muted" style="font-size:12.5px;text-align:left;background:var(--surface2);border-radius:10px;padding:10px 12px;line-height:1.7">
                บาร์โค้ดที่มือถือสแกน: ถ้าเปิดหน้าต่าง "แก้ไขสินค้า" อยู่ จะใส่ลงช่องบาร์โค้ดที่คลิกเลือกไว้ (หรือช่องบาร์โค้ดชิ้นถ้ายังว่าง ไม่เช่นนั้นเป็นบาร์โค้ดแพ็ค)
                ถ้าไม่ได้เปิด จะค้นหาสินค้าในตารางให้ · ซ่อนหน้าต่างนี้แล้วใช้งานต่อได้ การเชื่อมต่อใช้ได้ 4 ชั่วโมง</div>
              <div data-link-codes class="muted" style="font-size:12.5px">${link.codes.length ? `ได้รับแล้ว: ${link.codes.map(escapeHtml).join(', ')}` : ''}</div>
            </div>
            <div class="modal-foot"><button type="button" class="btn secondary" data-link-stop>หยุดเชื่อมต่อ</button>
              <button type="button" class="btn" data-link-hide>ซ่อน (ใช้งานต่อ)</button></div>
          </div>
        </div>`;
    }

    /** Status and received codes change in place, so typing on the page is not disturbed. */
    function updateLinkUi() {
        if (!link) return;
        container.querySelectorAll('[data-link-status]').forEach((el) => { el.innerHTML = linkStatus(); });
        const last = container.querySelector('[data-link-last]');
        if (last) last.textContent = link.codes[0] ? `ล่าสุด ${link.codes[0]}` : '';
        const codes = container.querySelector('[data-link-codes]');
        if (codes) codes.textContent = link.codes.length ? `ได้รับแล้ว: ${link.codes.join(', ')}` : '';
    }

    function bindLink() {
        container.querySelectorAll('[data-link-hide]').forEach((b) => b.addEventListener('click', () => { link.shown = false; draw(); }));
        container.querySelectorAll('[data-link-show]').forEach((b) => b.addEventListener('click', () => { link.shown = true; draw(); }));
        container.querySelectorAll('[data-link-stop]').forEach((b) => b.addEventListener('click', () => { closeLink(); draw(); }));
    }

    function zeroCostHtml() {
        const qty = zeroCost.reduce((s, r) => s + Number(r.qty), 0);
        const cost = zeroCost.reduce((s, r) => s + Number(r.cost), 0);
        return `
        <div class="hint" style="align-items:center">
          <div class="dot">!</div>
          <div style="flex:1">มียอดขาย <b>${count(zeroCost.length)} สินค้า (${count(qty)} ชิ้น)</b> ที่ขายไปก่อนบันทึกใบซื้อ จึงบันทึกต้นทุนเป็น 0 —
            เติมต้นทุนย้อนหลังจากใบซื้อแรกได้ ฿ ${money(cost)} (กำไรขั้นต้นจะลดลงเท่ากัน)</div>
          <button type="button" class="btn secondary sm" id="zc-view">ดูรายการ</button>
          <button type="button" class="btn sm" id="zc-fill">เติมต้นทุนย้อนหลัง</button>
        </div>`;
    }

    async function fillZeroCost() {
        const cost = zeroCost.reduce((s, r) => s + Number(r.cost), 0);
        const ok = await confirmDialog(
            `ยอดขาย ${zeroCost.length} สินค้าที่ต้นทุนเป็น 0 จะได้ต้นทุนตามทุน/ชิ้นของใบซื้อแรก รวม ฿${money(cost)} กำไรขั้นต้นสะสมจะลดลงเท่ากัน (บันทึกในประวัติการแก้ไข)`,
            { title: 'เติมต้นทุนย้อนหลัง?', okText: 'เติมต้นทุน' }
        );
        if (!ok) return;
        try {
            const r = (await api.post('/inventory/zero-cost')).data;
            await load();
            alertDialog(`เติมต้นทุนให้ ${count(r.products)} สินค้า ${count(r.lines)} รายการขาย (${count(r.qty)} ชิ้น) รวม ฿${money(r.cost)} แล้ว`, { title: 'เติมต้นทุนย้อนหลังแล้ว' });
        } catch (e) { alertDialog(e.message, { tone: 'error' }); }
    }

    // Duplicate rows of one item (same owner + same or almost the same name, e.g. a repeat deposit
    // booked as a new listing, or "สตรอเบอร์รี่" / "สตรอว์เบอร์รี่"): admins and managers can merge them.
    // The oldest row is the usual one to keep.
    let dupGroups = { data: null, byId: new Map() };
    function dupsOf(p) {
        if (dupGroups.data !== res.data) dupGroups = { data: res.data, byId: groupDuplicates(res.data) };
        return dupGroups.byId.get(p.id) || [p];
    }
    // Name as spelled loosely: no spaces/punctuation/case, tone marks dropped, a silent letter with
    // ์ (ว์, ร์) dropped, units written alike (มล. = ml).
    const looseName = (name) => String(name).toLowerCase()
        .replace(/มล\.?|มิลลิลิตร/g, 'ml').replace(/ลิตร/g, 'l').replace(/กรัม|ก\./g, 'g')
        .replace(/[ก-ฮ]์/g, '')
        .replace(/[็-๎]/g, '')
        .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    const digitsOf = (name) => (name.match(/\d+/g) || []).join(',');
    // One letter added/removed/changed (a typo), on names long enough for that to be a typo.
    function oneEditApart(a, b) {
        if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 10) return false;
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
        return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
    }
    /** product id => its duplicate group (oldest first). Sizes / numbers in the name must match. */
    function groupDuplicates(list) {
        const keyed = list.map((p) => {
            const loose = looseName(p.name);
            return { p, owner: String(p.consignor_id ?? 'store'), loose, digits: digitsOf(loose) };
        });
        const parent = keyed.map((_, i) => i);
        const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
        const buckets = new Map();
        keyed.forEach((k, i) => {
            const key = `${k.owner}|${k.digits}`;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(i);
        });
        for (const idx of buckets.values()) {
            for (let x = 0; x < idx.length; x++) {
                for (let y = x + 1; y < idx.length; y++) {
                    const a = keyed[idx[x]].loose;
                    const b = keyed[idx[y]].loose;
                    if (a === b || oneEditApart(a, b)) parent[find(idx[x])] = find(idx[y]);
                }
            }
        }
        const groups = new Map();
        keyed.forEach((k, i) => {
            const r = find(i);
            if (!groups.has(r)) groups.set(r, []);
            groups.get(r).push(k.p);
        });
        const byId = new Map();
        for (const g of groups.values()) {
            g.sort((a, b) => Number(a.id) - Number(b.id));
            g.forEach((p) => byId.set(p.id, g));
        }
        return byId;
    }
    /** Duplicate groups (2+ rows) of the loaded list, oldest row first in each. */
    function dupGroupList() {
        if (!res) return [];
        const seen = new Set();
        const out = [];
        for (const p of res.data) {
            const g = dupsOf(p);
            if (g.length > 1 && !seen.has(g[0].id)) { seen.add(g[0].id); out.push(g); }
        }
        return out;
    }

    /** Admin: the duplicate groups found, each mergeable from here. */
    async function checkDuplicates() {
        const groups = dupGroupList();
        if (!groups.length) {
            await alertDialog(`ไม่พบสินค้าที่ชื่อซ้ำหรือสะกดต่างกันเล็กน้อย${search ? ' (ในผลการค้นหานี้)' : ''} · ถ้าเป็นสินค้าเดียวกันแต่ชื่อต่างกันมาก ให้ติ๊กเลือกในตารางแล้วกด "รวมรายการที่เลือก"`, { title: 'ตรวจสอบสินค้าซ้ำซ้อน' });
            return;
        }
        let pickGroup = null;
        const html = `
          <div class="tbl-scroll" style="margin-top:12px;border:1px solid var(--border);border-radius:10px;overflow:auto;max-height:60vh">
          <table style="font-size:13px">
            <thead><tr><th>กลุ่ม</th><th style="min-width:220px">รายการ (รหัส · ชื่อ · บาร์โค้ด · คงเหลือ)</th><th>เจ้าของ</th><th></th></tr></thead>
            <tbody>${groups.map((g, i) => `<tr>
              <td class="muted">${i + 1}</td>
              <td>${g.map((x) => `<div style="margin:2px 0">${x.id} · ${escapeHtml(x.name)} <span class="muted" style="font-size:12px">· ${escapeHtml(x.barcode || 'ไม่มีบาร์โค้ด')} · เหลือ ${count(x.qty_stock)}</span></div>`).join('')}</td>
              <td style="font-size:12px">${g[0].consignor_id != null ? `ฝากขาย: ${escapeHtml(g[0].consignor_name)}` : 'ร้าน'}</td>
              <td><button type="button" class="btn sm" data-dup-group="${i}" style="white-space:nowrap">รวม ${g.length} รายการ…</button></td>
            </tr>`).join('')}</tbody>
          </table></div>
          <div class="muted" style="font-size:12.5px;margin-top:8px">ตรวจจากชื่อเดียวกันหรือสะกดต่างกันเล็กน้อยของเจ้าของเดียวกัน (ขนาด/ตัวเลขในชื่อต้องตรงกัน)${search ? ' เฉพาะผลการค้นหาที่แสดงอยู่' : ''}
            · สินค้าเดียวกันที่ชื่อต่างกันมาก ให้ติ๊กเลือกในตารางแล้วกด "รวมรายการที่เลือก"</div>`;
        const onClick = (ev) => {
            const b = ev.target.closest?.('[data-dup-group]');
            if (!b) return;
            pickGroup = groups[Number(b.dataset.dupGroup)];
            document.querySelector('.app-dialog [data-cancel]')?.click();
        };
        document.addEventListener('click', onClick);
        const show = await confirmDialog(`พบสินค้าที่อาจซ้ำกัน ${count(groups.length)} กลุ่ม (${count(groups.reduce((s, g) => s + g.length, 0))} รายการ) กด "รวม" ที่กลุ่มเพื่อตรวจรายละเอียดก่อนรวม`, {
            title: 'ตรวจสอบสินค้าซ้ำซ้อน', okText: 'แสดงในตาราง', cancelText: 'ปิด', html, width: 820,
        }).finally(() => document.removeEventListener('click', onClick));
        if (pickGroup) {
            await mergeInto(pickGroup[0], pickGroup);
        } else if (show) {
            filter = 'dup';
            try { localStorage.setItem(FILTER_KEY, filter); } catch (e) { /* private mode */ }
            draw();
        }
    }

    /** Admin: merge the rows ticked in the table (the same item under names too different to be found). */
    // ---- Sale groups (migration 0084): look-alike store goods sold and counted as one POS item ----

    /** Small form for a group: name and price. Resolves to { name, sale_price } or null. */
    function groupForm({ title, intro, name, price, okText }) {
        return new Promise((resolve) => {
            const el = document.createElement('div');
            el.className = 'modal-backdrop';
            el.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="width:560px">
              <div class="modal-head"><h2>${escapeHtml(title)}</h2><button type="button" class="modal-close" data-c aria-label="ปิด">✕</button></div>
              <div class="modal-body" style="padding-top:12px">
                <div style="font-size:13px;margin-bottom:10px">${intro}</div>
                <label class="field"><span>ชื่อที่แสดงหน้า POS</span><input type="text" data-name maxlength="200" value="${escapeHtml(name)}"></label>
                <label class="field" style="margin-top:8px"><span>ราคาขาย/ชิ้น (บาท)</span><input type="number" step="0.01" min="0" data-price value="${escapeHtml(String(price))}"></label>
                <div class="app-dialog-error" data-err hidden></div>
              </div>
              <div class="modal-foot"><button type="button" class="btn secondary" data-c>ยกเลิก</button><button type="button" class="btn" data-ok>${escapeHtml(okText)}</button></div></div>`;
            document.body.appendChild(el);
            const $ = (s) => el.querySelector(s);
            const done = (v) => { el.remove(); document.removeEventListener('keydown', onEsc, true); resolve(v); };
            const onEsc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
            document.addEventListener('keydown', onEsc, true);
            el.addEventListener('input', () => { $('[data-err]').hidden = true; });
            el.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => done(null)));
            $('[data-ok]').addEventListener('click', () => {
                const n = $('[data-name]').value.trim();
                const pr = Number($('[data-price]').value);
                const err = (m) => { $('[data-err]').textContent = m; $('[data-err]').hidden = false; };
                if (!n) return err('กรุณาตั้งชื่อกลุ่ม');
                if (!(pr > 0)) return err('ราคาขายต้องมากกว่า 0');
                done({ name: n, sale_price: pr });
            });
            $('[data-name]').focus();
        });
    }

    /** The words the names share at the start (a name for the group), else the first name. */
    function commonName(names) {
        const words = names.map((n) => n.trim().split(/\s+/));
        const out = [];
        for (let i = 0; i < words[0].length; i++) {
            if (words.every((w) => w[i] === words[0][i])) out.push(words[0][i]); else break;
        }
        return out.join(' ') || names[0];
    }

    async function groupPicked() {
        const list = res.data.filter((p) => picked.has(Number(p.id)) && p.consignor_id == null);
        if (list.length < 2) return;
        const inGroup = list.filter((p) => p.sale_group_id);
        if (inGroup.length) {
            alertDialog(`อยู่ในกลุ่มขายแล้ว: ${inGroup.map((p) => `${p.name} (${p.sale_group_name})`).join(', ')} — เพิ่มสินค้าเข้ากลุ่มเดิมหรือเอาออกจากกลุ่มได้ที่ปุ่ม "กลุ่มขายหน้า POS"`, { title: 'จัดกลุ่มขายหน้า POS' });
            return;
        }
        const costs = new Set(list.map((p) => Number(p.cost_price).toFixed(2)));
        if (costs.size > 1) {
            alertDialog(`สินค้าในกลุ่มขายต้องมีต้นทุนต่อชิ้นเท่ากัน — ${list.map((p) => `${p.name} ฿${money(p.cost_price)}`).join(', ')}`, { title: 'ต้นทุนไม่เท่ากัน', tone: 'error' });
            return;
        }
        const prices = list.map((p) => Number(p.sale_price));
        const price = prices.sort((a, b) => prices.filter((x) => x === b).length - prices.filter((x) => x === a).length)[0];
        const v = await groupForm({
            title: 'จัดกลุ่มขายหน้า POS',
            intro: `สินค้า ${list.length} รายการนี้จะแสดงหน้า POS เป็นรายการเดียว ขายแล้วระบบตัดยอดจากรายการที่เหลือมากที่สุดก่อน สลับกันไปจนหมดทุกรายการ และตอนนับสต๊อกนับรวมทั้งกลุ่ม · ซื้อเข้าร้านแยกรายการตามเดิม
              <ul style="margin:8px 0 0;padding-left:18px">${list.map((p) => `<li>${escapeHtml(p.name)} <span class="muted">คงเหลือ ${count(p.qty_stock)} · ทุน ฿${money(p.cost_price)} · ราคา ฿${money(p.sale_price)}</span></li>`).join('')}</ul>`,
            name: commonName(list.map((p) => p.name)), price, okText: 'จัดกลุ่ม',
        });
        if (!v) return;
        try {
            await api.post('/sale-groups', { ...v, product_ids: list.map((p) => p.id) });
            list.forEach((p) => picked.delete(Number(p.id)));
            await load();
            alertDialog(`หน้า POS จะแสดง "${v.name}" เป็นรายการเดียว ราคา ฿${money(v.sale_price)}`, { title: 'จัดกลุ่มขายแล้ว' });
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
    }

    /** Every sale group: rename / reprice, add the ticked products, take members out, or ungroup. */
    function openSaleGroups() {
        const box = document.createElement('div');
        box.className = 'modal-backdrop';
        box.innerHTML = '<div class="modal" role="dialog" aria-modal="true" style="width:820px"><div class="modal-body">กำลังโหลด...</div></div>';
        document.body.appendChild(box);
        let groups = [];
        let changed = false;
        const close = () => { box.remove(); document.removeEventListener('keydown', onKey); if (changed) load(); };
        const onKey = (e) => { if (e.key === 'Escape' && [...document.querySelectorAll('.modal-backdrop')].pop() === box) close(); };
        document.addEventListener('keydown', onKey);
        const run = async (fn) => {
            try { await fn(); changed = true; await reload(); } catch (e) { alertDialog(e.message, { tone: 'error' }); }
        };
        async function reload() {
            try { groups = (await api.get('/sale-groups')).data; } catch (e) { groups = []; alertDialog(e.message, { tone: 'error' }); }
            draw();
        }
        function draw() {
            const ticked = res.data.filter((p) => picked.has(Number(p.id)) && p.consignor_id == null && !p.sale_group_id);
            box.querySelector('.modal').innerHTML = `
              <div class="modal-head"><h2>กลุ่มขายหน้า POS (${groups.length})</h2><button type="button" class="modal-close" data-x aria-label="ปิด">✕</button></div>
              <div class="modal-body" style="padding-top:8px">
                <div class="muted" style="font-size:12.5px;margin-bottom:10px">สินค้าของร้านที่หน้าตาคล้ายกัน ไม่มีบาร์โค้ด ต้นทุนเท่ากัน แสดงหน้า POS เป็นรายการเดียว ขายแล้วตัดยอดจากรายการที่เหลือมากที่สุดก่อน สลับไปจนหมดทุกรายการ · นับสต๊อกนับรวมทั้งกลุ่ม · ซื้อเข้าร้านแยกรายการตามเดิม · สร้างกลุ่มใหม่: ติ๊กสินค้าในตารางแล้วกด "จัดกลุ่มขายหน้า POS"</div>
                ${groups.length ? groups.map((g) => `
                  <section class="card" style="margin:0 0 12px;padding:12px">
                    <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
                      <div><b style="font-size:15px">${escapeHtml(g.name)}</b> <span class="pill ok">฿${money(g.sale_price)}</span>
                        <span class="muted" style="font-size:12.5px">คงเหลือรวม ${count(g.qty_stock)} ชิ้น · ${g.members.length} รายการ</span></div>
                      <div class="actions-row" style="gap:6px">
                        <button type="button" class="btn secondary sm" data-g-edit="${g.id}">แก้ชื่อ/ราคา</button>
                        ${ticked.length ? `<button type="button" class="btn secondary sm" data-g-add="${g.id}" title="${escapeHtml(ticked.map((p) => p.name).join(', '))}">เพิ่มสินค้าที่ติ๊ก (${ticked.length})</button>` : ''}
                        <button type="button" class="btn danger sm" data-g-del="${g.id}">ยกเลิกกลุ่ม</button>
                      </div>
                    </div>
                    <div class="table-wrap" style="margin-top:8px"><table>
                      <thead><tr><th>สินค้าในกลุ่ม</th><th class="num">คงเหลือ</th><th class="num">ทุน/ชิ้น</th><th class="num">ราคาของรายการ</th><th></th></tr></thead>
                      <tbody>${g.members.map((m) => `<tr><td>${escapeHtml(m.name)}${m.barcode ? `<div class="muted" style="font-size:12px">${escapeHtml(m.barcode)}</div>` : ''}</td>
                        <td class="num" style="${Number(m.qty_stock) < 0 ? 'color:var(--bad)' : ''}">${count(m.qty_stock)}</td><td class="num">${money(m.cost_price)}</td><td class="num">${money(m.sale_price)}</td>
                        <td><button type="button" class="link-btn" data-g-out="${g.id}:${m.id}" style="font-size:12.5px">เอาออกจากกลุ่ม</button></td></tr>`).join('')}</tbody>
                    </table></div>
                  </section>`).join('') : '<div class="empty">ยังไม่มีกลุ่มขาย</div>'}
              </div>
              <div class="modal-foot"><button type="button" class="btn secondary" data-x>ปิด</button></div>`;
            box.querySelectorAll('[data-x]').forEach((b) => b.addEventListener('click', close));
            const byId = (id) => groups.find((g) => String(g.id) === String(id));
            box.querySelectorAll('[data-g-edit]').forEach((b) => b.addEventListener('click', async () => {
                const g = byId(b.dataset.gEdit);
                const v = await groupForm({ title: `แก้ไขกลุ่ม ${g.name}`, intro: 'ชื่อและราคาที่แสดงหน้า POS (ราคานี้ใช้ขายทุกรายการในกลุ่ม)', name: g.name, price: Number(g.sale_price), okText: 'บันทึก' });
                if (v) run(() => api.put(`/sale-groups/${g.id}`, v));
            }));
            box.querySelectorAll('[data-g-add]').forEach((b) => b.addEventListener('click', () => {
                const ids = res.data.filter((p) => picked.has(Number(p.id)) && p.consignor_id == null && !p.sale_group_id).map((p) => p.id);
                run(async () => { await api.put(`/sale-groups/${b.dataset.gAdd}`, { add: ids }); ids.forEach((id) => picked.delete(Number(id))); });
            }));
            box.querySelectorAll('[data-g-out]').forEach((b) => b.addEventListener('click', async () => {
                const [gid, pid] = b.dataset.gOut.split(':');
                const g = byId(gid);
                const m = g.members.find((x) => String(x.id) === pid);
                if (!(await confirmDialog(`"${m.name}" จะแสดงและขายแยกเป็นรายการของตัวเองหน้า POS`, { title: `เอาออกจากกลุ่ม ${g.name}?`, okText: 'เอาออก' }))) return;
                run(() => api.put(`/sale-groups/${gid}`, { remove: [Number(pid)] }));
            }));
            box.querySelectorAll('[data-g-del]').forEach((b) => b.addEventListener('click', async () => {
                const g = byId(b.dataset.gDel);
                if (!(await confirmDialog(`สินค้า ${g.members.length} รายการในกลุ่มจะกลับไปแสดงและขายแยกรายการหน้า POS (สต๊อกและประวัติการขายไม่เปลี่ยน)`, { title: `ยกเลิกกลุ่ม ${g.name}?`, okText: 'ยกเลิกกลุ่ม', danger: true }))) return;
                run(() => api.post(`/sale-groups/${g.id}/delete`));
            }));
        }
        reload();
    }

    /** The ticked store goods become old stock (in that tab: stop being it), at the cost each has now. */
    async function markOldPicked() {
        const ids = pickedStore();
        const old = filter !== 'oldstock';
        const ok = await confirmDialog(old
            ? `สินค้า ${count(ids.length)} รายการจะเป็นสินค้าเก่าของร้าน ใช้ต้นทุนปัจจุบันของแต่ละสินค้า: ยอดจากการตรวจนับครั้งแรกและยอดตั้งต้นนับเป็นทุนของร้าน ไม่เป็นรายได้ และเติมต้นทุนให้ยอดขายที่ต้นทุนเป็น 0`
            : `สินค้า ${count(ids.length)} รายการจะไม่เป็นสินค้าเก่าอีก ยอดจากการตรวจนับครั้งแรกกลับไปคิดเป็นสินค้าเกิน/สูญหาย`,
        { title: old ? 'ระบุเป็นสินค้าเก่าของร้าน?' : 'ยกเลิกสินค้าเก่า?', okText: 'ยืนยัน' });
        if (!ok) return;
        try {
            const r = (await api.post('/inventory/old-stock', { ids, old })).data;
            picked.clear();
            await load();
            alertDialog(`บันทึกแล้ว ${count(r.done)} รายการ${r.skipped.length ? `\nยังไม่ทราบต้นทุน (ระบุทีละรายการจากหน้ารายละเอียดสินค้า): ${r.skipped.join(', ')}` : ''}`, { title: old ? 'ระบุสินค้าเก่าแล้ว' : 'ยกเลิกสินค้าเก่าแล้ว' });
        } catch (e) { alertDialog(e.message, { tone: 'error' }); }
    }

    async function mergePicked() {
        const group = res.data.filter((p) => picked.has(Number(p.id))).sort((a, b) => Number(a.id) - Number(b.id));
        if (group.length < 2) {
            alertDialog('ติ๊กเลือกสินค้าที่จะรวมอย่างน้อย 2 รายการ (รายการที่เลือกไว้อาจไม่อยู่ในผลการค้นหานี้)', { title: 'รวมรายการที่เลือก' });
            return;
        }
        if (new Set(group.map((p) => String(p.consignor_id ?? 'store'))).size > 1) {
            alertDialog('รวมได้เฉพาะสินค้าของเจ้าของเดียวกัน — สินค้าของร้านด้วยกัน หรือสินค้าฝากขายของผู้ฝากรายเดียวกัน', { title: 'รวมรายการไม่ได้', tone: 'error' });
            return;
        }
        if (await mergeInto(group[0], group, { manual: true })) {
            group.forEach((p) => picked.delete(Number(p.id)));
            draw();
        }
    }

    /** Merge group into p (the main row, kept). Resolves true when merged. */
    async function mergeInto(p, group = dupsOf(p), { manual = false } = {}) {
        const others = group.filter((x) => x.id !== p.id);
        const older = group[0].id === p.id;
        // Cost goes on from the row bought / received last (as the server picks it); past costs
        // stay on their documents and sale lines, so profit of each period keeps its own cost.
        const latest = group.reduce((a, x) => (`${x.last_purchase || ''}|${String(x.id).padStart(12, '0')}` > `${a.last_purchase || ''}|${String(a.id).padStart(12, '0')}` ? x : a));
        // A consignor's price set comes with that lot; store goods keep the main row's shelf price.
        const after = { cost_price: latest.cost_price, sale_price: p.consignor_id != null ? latest.sale_price : p.sale_price };
        const costsDiffer = group.some((x) => money(x.cost_price) !== money(after.cost_price));
        // Piece barcode: kept as is when there is one (or all match); different ones: the row bought /
        // received last goes on, the others are held for checking (no other product may use them).
        const byLatest = [...group].sort((a, b) => (`${b.last_purchase || ''}|${String(b.id).padStart(12, '0')}` > `${a.last_purchase || ''}|${String(a.id).padStart(12, '0')}` ? 1 : -1));
        const codes = [...new Set(byLatest.map((x) => (x.barcode || '').trim()).filter(Boolean))];
        // Several: the user picks the one that goes on (the latest row's by default); the rest are held.
        let useCode = codes[0] || null;
        const heldCodes = codes.slice(1);
        const salesDiffer = group.some((x) => money(x.sale_price) !== money(after.sale_price));
        // Photo: the latest one taken goes on (as the server picks it), the others are kept as backups.
        const withPhoto = group.filter((x) => x.image_token);
        const photoKey = (x) => `${x.image_at || ''}|${String(x.id).padStart(12, '0')}`;
        const usePhoto = withPhoto.reduce((a, x) => (!a || photoKey(x) > photoKey(a) ? x : a), null);
        const photoCell = (x) => (x.image_token
            ? `<img src="${api.downloadUrl(`/products/${x.id}/photo?size=thumb&v=${encodeURIComponent(x.image_token)}`)}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:6px;display:block">
               ${withPhoto.length > 1 ? (x.id === usePhoto.id ? '<span class="pill ok" style="font-size:11px">● ใช้ต่อ</span>' : '<span class="pill muted" style="font-size:11px">รูปสำรอง</span>') : ''}`
            : '<span class="muted">—</span>');
        const sum = (k) => group.reduce((s, x) => s + Number(x[k] || 0), 0);
        let switchTo = null; // another row picked as the main one: the dialog opens again for it
        const table = `
          <div class="tbl-scroll" style="margin-top:12px;border:1px solid var(--border);border-radius:10px;overflow:auto">
          <table style="font-size:13px">
            <thead><tr><th></th><th>รหัส</th><th>รูป</th><th style="min-width:170px">ชื่อสินค้า</th><th>บาร์โค้ด</th><th>ซื้อ/รับล่าสุด</th><th class="num">ต้นทุน/ชิ้น</th><th class="num">ราคาขาย</th><th class="num">รับเข้า</th><th class="num">ขายแล้ว</th><th class="num">คงเหลือ</th></tr></thead>
            <tbody>${group.map((x) => {
                const keep = x.id === p.id;
                const isLatest = costsDiffer && x.id === latest.id;
                const saleOff = money(x.sale_price) !== money(after.sale_price);
                return `<tr style="${keep ? 'background:var(--ok-bg);font-weight:600;box-shadow:inset 4px 0 0 var(--ok)' : ''}">
                  <td style="white-space:nowrap">${keep ? '<span class="pill ok" style="font-size:11.5px">★ รายการหลัก</span>'
                      : `<span class="pill muted" style="font-size:11.5px">→ รวมเข้า แล้วลบ</span><div><button type="button" class="link-btn" data-merge-keep="${x.id}" style="font-size:12px;font-weight:400" title="เก็บรายการนี้ไว้ (ใช้ชื่อของรายการนี้) แล้วรวมรายการอื่นเข้ามา">ใช้เป็นรายการหลัก</button></div>`}</td>
                  <td class="muted" style="white-space:nowrap">${x.id}${x.id === group[0].id ? ' <span style="font-size:11px">(เก่าสุด)</span>' : ''}</td>
                  <td style="white-space:nowrap">${photoCell(x)}</td>
                  <td>${escapeHtml(x.name)}</td>
                  <td style="font-size:12px;white-space:nowrap">${heldCodes.length && x.barcode
                      ? `<label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:400"><input type="radio" name="merge-code" value="${escapeHtml(x.barcode.trim())}" ${x.barcode.trim() === useCode ? 'checked' : ''}> ${escapeHtml(x.barcode)}</label>
                         <div data-merge-pill="${escapeHtml(x.barcode.trim())}">${x.barcode.trim() === useCode ? '<span class="pill ok" style="font-size:11px">● ใช้ต่อ</span>' : '<span class="pill warn" style="font-size:11px">⏸ เก็บไว้ตรวจสอบ</span>'}</div>`
                      : escapeHtml(x.barcode || '—')}</td>
                  <td style="font-size:12px;white-space:nowrap">${x.last_purchase ? fmtDate(x.last_purchase) : '—'}</td>
                  <td class="num" style="white-space:nowrap">฿${money(x.cost_price)}${isLatest ? ' <span class="pill" style="font-size:11px">● ล่าสุด ใช้ต่อ</span>' : ''}</td>
                  <td class="num" style="${saleOff ? 'color:var(--muted);text-decoration:line-through' : ''}">฿${money(x.sale_price)}</td>
                  <td class="num">${count(x.qty_received)}</td><td class="num">${count(x.qty_sold)}</td><td class="num">${count(x.qty_stock)}</td>
                </tr>`;
            }).join('')}
            <tr style="border-top:2px solid var(--border)"><td colspan="4"><b>หลังรวม</b> <span class="muted" style="font-size:12px">(รหัส ${p.id})</span></td>
              <td style="font-size:12px"><b data-merge-use>${escapeHtml(useCode || '—')}</b></td><td></td>
              <td class="num"><b>฿${money(after.cost_price)}</b></td><td class="num"><b>฿${money(after.sale_price)}</b></td>
              <td class="num"><b>${count(sum('qty_received'))}</b></td><td class="num"><b>${count(sum('qty_sold'))}</b></td><td class="num"><b>${count(sum('qty_stock'))}</b></td></tr>
            </tbody>
          </table></div>
          ${costsDiffer ? `<div class="hint" style="margin:10px 0 0;font-size:13px"><div class="dot">i</div><div>ต้นทุนไม่เท่ากัน (ราคาส่งต่างกันหรือมีการปรับราคา) — หลังรวมใช้ต้นทุนของรายการที่ซื้อ/รับล่าสุด <b>฿${money(after.cost_price)}</b> ต่อจากนี้
            · ต้นทุนเดิมเก็บเป็นประวัติในเอกสารซื้อ/รับแต่ละใบ (ดูในบัตรสต๊อก) และกำไรของยอดที่ขายไปแล้วคิดตามต้นทุนของช่วงเวลานั้น ไม่เปลี่ยน</div></div>` : ''}
          ${salesDiffer ? `<div class="error-box" style="margin-top:8px;font-size:13px">ราคาขายไม่เท่ากัน — หลังรวมขายที่ ฿${money(after.sale_price)} (ราคาที่ขีดฆ่าจะไม่ใช้ต่อ)</div>` : ''}
          ${heldCodes.length ? `<div class="error-box" style="margin-top:8px;font-size:13px">บาร์โค้ดชิ้นไม่ตรงกัน ${codes.length} อัน — <b>เลือกบาร์โค้ดที่จะใช้ต่อ</b> ในคอลัมน์บาร์โค้ด (ตั้งไว้เป็นของรายการที่ซื้อ/รับล่าสุด)
            · บาร์โค้ดที่เหลือเก็บไว้ทั้งหมด (รอตรวจสอบที่รายการนี้) ไม่หาย และใช้กับสินค้าอื่นไม่ได้จนกว่าผู้ดูแลระบบหรือผู้จัดการร้านจะตรวจสอบและลบออก</div>` : ''}
          ${group.some((x) => x.name !== p.name) ? `<div class="hint" style="margin:10px 0 0;font-size:13px"><div class="dot">i</div><div>ชื่อสินค้าสะกดต่างกันเล็กน้อย — ตรวจให้แน่ใจว่าเป็นสินค้าเดียวกัน หลังรวมใช้ชื่อ <b>«${escapeHtml(p.name)}»</b> ของรายการหลัก
            (ถ้าต้องการชื่ออื่น กด "ใช้เป็นรายการหลัก" ที่รายการนั้น หรือแก้ชื่อภายหลัง)</div></div>` : ''}
          ${withPhoto.length > 1 ? `<div class="hint" style="margin:10px 0 0;font-size:13px"><div class="dot">i</div><div>มีรูปสินค้า ${withPhoto.length} รูป — หลังรวมใช้รูปล่าสุด (รายการ ${usePhoto.id}) รูปอื่นเก็บเป็นรูปสำรอง ไม่ลบ ดูหรือเปลี่ยนกลับได้ในหน้ารายละเอียดสินค้า</div></div>` : ''}
          ${older ? '' : '<div class="error-box" style="margin-top:8px;font-size:13px">รายการหลักนี้ไม่ใช่รายการที่เก่าที่สุด ปกติควรใช้รายการที่เก่ากว่าเป็นหลัก</div>'}`;
        // The barcode picked in the dialog (its radios live in the dialog's markup).
        const onKeep = (ev) => {
            const b = ev.target.closest?.('[data-merge-keep]');
            if (!b) return;
            switchTo = group.find((x) => String(x.id) === b.dataset.mergeKeep);
            document.querySelector('.app-dialog [data-cancel]')?.click();
        };
        const onPick = (ev) => {
            if (ev.target?.name !== 'merge-code') return;
            useCode = ev.target.value;
            document.querySelectorAll('[data-merge-pill]').forEach((el) => {
                el.innerHTML = el.dataset.mergePill === useCode
                    ? '<span class="pill ok" style="font-size:11px">● ใช้ต่อ</span>' : '<span class="pill warn" style="font-size:11px">⏸ เก็บไว้ตรวจสอบ</span>';
            });
            document.querySelectorAll('input[name="merge-code"]').forEach((r) => { r.checked = r.value === useCode; });
            const use = document.querySelector('[data-merge-use]');
            if (use) use.textContent = useCode;
        };
        document.addEventListener('change', onPick);
        document.addEventListener('click', onKeep);
        const namesDiffer = manual && group.some((x) => looseName(x.name) !== looseName(p.name));
        const ok = await confirmDialog(
            (namesDiffer ? 'รายการที่เลือกมีชื่อต่างกัน ตรวจให้แน่ใจว่าเป็นสินค้าเดียวกันจริง (รวมแล้วแยกกลับไม่ได้) · ' : '')
            + `รวม «${p.name}» ${group.length} รายการเป็นรายการเดียว ยอดรับเข้า ขายแล้ว คืน และคงเหลือจะรวมกัน`
            + ` เอกสารรับฝาก/ขาย/ตรวจนับ และบาร์โค้ดของรายการ ${others.map((x) => x.id).join(', ')} จะย้ายมาที่รายการหลัก แล้วลบรายการซ้ำทิ้ง`
            + (p.consignor_id != null ? ' · ค่าทำข้อมูลที่เก็บจากรายการซ้ำจะคืนเข้าบัญชีผู้ฝาก' : ''),
            { title: manual ? 'รวมรายการที่เลือก?' : 'รวมรายการสินค้าซ้ำ?', okText: heldCodes.length ? 'รวมรายการ (ใช้บาร์โค้ดที่เลือก)' : 'รวมรายการ', danger: !older || namesDiffer, html: table, width: 920 }
        ).finally(() => { document.removeEventListener('change', onPick); document.removeEventListener('click', onKeep); });
        if (switchTo) return mergeInto(switchTo, group, { manual });
        if (!ok) return false;
        try {
            const r = await api.post('/inventory/merge', { keep_id: p.id, ids: group.map((x) => x.id), ...(heldCodes.length ? { barcode: useCode } : {}) });
            await alertDialog(`รวม ${count(r.merged + 1)} รายการเป็นรายการเดียวแล้ว${r.refunded > 0 ? ` · คืนค่าทำข้อมูล ฿${money(r.refunded)} เข้าบัญชีผู้ฝาก` : ''}${r.held?.length ? ` · บาร์โค้ด ${r.held.join(', ')} เก็บไว้ตรวจสอบ` : ''}`, { title: 'รวมรายการแล้ว' });
            group.forEach((x) => { if (x.id !== p.id) picked.delete(Number(x.id)); }); // deleted rows
            await load();
            return true;
        } catch (err) {
            alertDialog(err.message, { tone: 'error' });
            return false;
        }
    }

    /** An admin checked a held barcode (a mistyped entry): remove it so it can be used again. */
    async function releaseHeld(id, code) {
        const p = res.data.find((x) => String(x.id) === String(id));
        const ok = await confirmDialog(
            `บาร์โค้ด ${code} ถูกเก็บไว้ตรวจสอบที่ «${p?.name || ''}» หลังรวมรายการซ้ำ ลบออกเมื่อตรวจแล้วว่าเป็นการบันทึกผิดพลาด หลังลบบาร์โค้ดนี้ใช้กับสินค้าอื่นได้`,
            { title: 'ลบบาร์โค้ดที่รอตรวจสอบ?', okText: 'ลบ', danger: true }
        );
        if (!ok) return;
        try {
            await api.post(`/inventory/${id}/held-barcodes/release`, { barcode: code });
            await load();
        } catch (err) {
            alertDialog(err.message, { tone: 'error' });
        }
    }

    /** No piece barcode: not collected yet, or marked as an item that really has none (either can be switched). */
    /** Under the name: piece barcode, then (pack barcode ×pieces ฿pack price, ...), and the edit link. */
    function barcodeLine(p) {
        const packs = p.pack_barcodes.map((b) => `${b.barcode ? escapeHtml(b.barcode) : 'ไม่มีบาร์โค้ด'} ×${b.pack_size}${b.sale_price != null
            ? ` <span style="${marginStyle(b.sale_price, Number(p.cost_price) * b.pack_size) || 'font-weight:600'}" title="ราคาขายยกแพ็ค · ${escapeHtml(marginTitle(b.sale_price, Number(p.cost_price) * b.pack_size))}">฿${money(b.sale_price)}</span>` : ''}`);
        const edit = (canEdit && p.consignor_id == null) || (canConsign && p.consignor_id != null)
            ? ` · <button type="button" class="link-btn" data-edit="${p.id}" style="font-size:12px;font-weight:400" title="${p.consignor_id == null ? 'แก้ไขชื่อสินค้า บาร์โค้ดชิ้น/แพ็ค' : 'แก้ไขราคาฝากขายและบาร์โค้ดชิ้นของสินค้าฝากขาย'}">แก้ไข</button>` : '';
        return `<div class="muted inv-codes" style="font-size:12px;margin-top:2px">${p.barcode ? escapeHtml(p.barcode) : noBarcodeCell(p)}${packs.length
            ? ` <span title="บาร์โค้ดแพ็ค ×ชิ้นต่อแพ็ค ราคายกแพ็ค">(${packs.join(', ')})</span>` : ''}${edit}</div>`;
    }

    function noBarcodeCell(p) {
        const can = canEdit && (p.consignor_id == null || canConsign);
        if (Number(p.no_barcode)) {
            return `<span class="pill muted" style="font-size:11px;white-space:nowrap" title="สินค้านี้ไม่มีบาร์โค้ดจริง ไม่ต้องเก็บบาร์โค้ด">ไม่มีบาร์โค้ด</span>${can
                ? ` <button type="button" class="link-btn" data-no-barcode="${p.id}" data-on="0" style="font-size:12px;font-weight:400" title="ย้ายกลับไปเป็นสินค้าที่ยังต้องเก็บบาร์โค้ด">ยกเลิก</button>` : ''}`;
        }
        return `<span title="ยังไม่ได้เก็บบาร์โค้ดชิ้น">ยังไม่มีบาร์โค้ด</span>${can
            ? ` · <button type="button" class="link-btn" data-no-barcode="${p.id}" data-on="1" style="font-size:12px;font-weight:400" title="ตัวสินค้าไม่มีบาร์โค้ดจริง (ทำเอง ขายแยกชิ้น ฯลฯ) ไม่ต้องเก็บบาร์โค้ด">ไม่มีบาร์โค้ด</button>` : ''}`;
    }

    async function setNoBarcode(id, on) {
        try {
            await api.post(`/inventory/${id}/no-barcode`, { no_barcode: on });
            const p = res.data.find((x) => String(x.id) === String(id));
            if (p) p.no_barcode = on ? 1 : 0;
            draw();
        } catch (err) {
            alertDialog(err.message, { tone: 'error' });
        }
    }

    /** Admin / manager: a product with no stock can be discontinued (with a reason), and a discontinued one put back on sale. */
    function discontinuedCell(p) {
        const admin = ['admin', 'manager'].includes(user?.role);
        if (p.discontinued_at) {
            const why = p.discontinued_reason ? `เหตุผล: ${p.discontinued_reason}${p.discontinued_by_name ? ` (${p.discontinued_by_name})` : ''}` : '';
            return `<div><span class="pill warn" style="font-size:11.5px" title="${escapeHtml(why)}">เลิกจำหน่าย</span>${admin ? ` <button type="button" class="link-btn" data-discontinue="${p.id}" data-on="0" style="font-size:12px;font-weight:400;white-space:nowrap">กลับมาจำหน่าย</button>` : ''}${why ? `<div class="muted" style="font-size:11.5px;white-space:normal">${escapeHtml(why)}</div>` : ''}</div>`;
        }
        return admin && Number(p.qty_stock) <= 0
            ? `<div><button type="button" class="link-btn" data-discontinue="${p.id}" data-on="1" style="font-size:12px;font-weight:400;white-space:nowrap" title="ไม่นำมาขายแล้ว: ไม่แสดงในรายการหน้าขาย (POS) และหน้าตรวจนับ ดูได้ที่แท็บเลิกจำหน่าย สแกนบาร์โค้ดที่ตรงยังหยิบลงตะกร้าได้ จนกว่าจะรับสินค้าเข้าอีกครั้ง">เลิกจำหน่าย</button></div>` : '';
    }

    async function setDiscontinued(id, on) {
        const p = res.data.find((x) => String(x.id) === String(id));
        let reason = '';
        if (on) {
            reason = await promptDialog(`"${p.name}" จะไม่แสดงในรายการหน้าขาย (POS) และหน้าตรวจนับ ดูได้ที่แท็บเลิกจำหน่าย สแกนบาร์โค้ดที่ตรงยังดูราคาและหยิบลงตะกร้าได้ และกลับมาจำหน่ายเองเมื่อรับสินค้านี้เข้าอีกครั้ง\n\nระบุเหตุผลที่เลิกจำหน่าย`, { title: 'ตั้งเป็นเลิกจำหน่าย?', okText: 'เลิกจำหน่าย', cancelText: 'ไม่เปลี่ยน', placeholder: 'เช่น ผู้ฝากไม่นำมาส่งแล้ว / ขายไม่ออก / เลิกผลิต', required: 'กรุณาระบุเหตุผลที่เลิกจำหน่าย', multiline: true });
            if (reason === null) return;
            reason = reason.trim();
        }
        try {
            await api.post(`/products/${id}/discontinued`, { discontinued: on, reason });
            p.discontinued_at = on ? new Date().toISOString() : null;
            p.discontinued_reason = on ? reason : null;
            p.discontinued_by_name = on ? (user?.full_name || null) : null;
            draw();
        } catch (err) {
            alertDialog(err.message, { tone: 'error' });
        }
    }

    /** The low-stock line: admin / manager change it here; others see it. */
    function lowLineHtml() {
        const n = count(lowAt());
        return `<div class="actions-row" style="margin-top:10px;font-size:13px;gap:8px">
          ${canSetPrice
              ? `<label for="low-at">เกณฑ์กลางสินค้าใกล้หมด: คงเหลือไม่เกิน</label>
                 <input type="number" id="low-at" min="0" step="1" value="${lowAt()}" class="num" style="width:80px" aria-label="จำนวนชิ้นที่ถือว่าใกล้หมด">
                 <span>ชิ้น</span>
                 <button type="button" class="btn secondary sm" id="low-save" ${lowBusy ? 'disabled' : ''}>${lowBusy ? 'กำลังบันทึก...' : 'บันทึก'}</button>
                 <button type="button" class="btn sm" id="low-assist" title="คำนวณเกณฑ์ของแต่ละสินค้าจากยอดขายเฉลี่ย">✨ ผู้ช่วยกำหนดเกณฑ์ใกล้หมด</button>`
              : `<span>เกณฑ์กลางสินค้าใกล้หมด: คงเหลือไม่เกิน <b>${n}</b> ชิ้น</span>`}
          <span class="muted" style="font-size:12px">สินค้าที่มีเกณฑ์ของตัวเอง (จากผู้ช่วยกำหนดเกณฑ์) ใช้เกณฑ์นั้น ที่เหลือใช้เกณฑ์กลาง · ใช้กับแท็บใกล้หมด หน้ารายการซื้อสินค้าใกล้หมด และการแจ้งเตือนที่แดชบอร์ด (เฉพาะสินค้าของร้าน)</span>
        </div>`;
    }

    async function saveLowAt() {
        const input = container.querySelector('#low-at');
        const v = input?.value.trim() ?? '';
        if (!/^\d+$/.test(v)) {
            alertDialog('ใส่จำนวนชิ้นเป็นจำนวนเต็มตั้งแต่ 0 ขึ้นไป', { tone: 'error' });
            return;
        }
        if (Number(v) === lowAt() || lowBusy) return;
        lowBusy = true;
        draw();
        try {
            res.low_stock_threshold = (await api.put('/inventory/low-stock-threshold', { threshold: Number(v) })).threshold;
        } catch (e) {
            alertDialog(e.message, { tone: 'error' });
        }
        lowBusy = false;
        draw();
    }

    function row(p) {
        const dups = canMerge ? dupsOf(p) : [];
        const low = p.consignor_id == null ? isLow(p) : Number(p.qty_stock) <= 3;
        // Only the store's own goods are bought from suppliers.
        const pick = canEdit ? `<td class="pick-col">${p.consignor_id == null || canMerge
            ? `<input type="checkbox" data-pick="${p.id}" ${picked.has(Number(p.id)) ? 'checked' : ''} aria-label="เลือก ${escapeHtml(p.name)}">` : ''}</td>` : '';
        return `<tr data-row="${p.id}">${pick}
          <td><button type="button" class="prod-link" data-product="${p.id}" title="ดูรายละเอียดและความเคลื่อนไหวสต๊อก">${escapeHtml(p.name)}</button>${Number(p.old_stock) ? ' <span class="pill ok" style="font-size:11px" title="ซื้อไว้ก่อนใช้ระบบ ต้นทุนนับเป็นทุนของร้าน">สินค้าเก่า</span>' : ''}
            ${barcodeLine(p)}${p.consignor_id != null ? `<div class="muted" style="font-size:12px">ฝากขาย: ${escapeHtml(p.consignor_name)}</div>` : ''}
            ${p.sale_group_id ? `<div style="margin-top:3px"><button type="button" class="pill ok" data-sale-group="${p.sale_group_id}" style="font-size:11.5px;border:0;cursor:pointer" title="ขายและนับเป็นกลุ่มหน้า POS — กดเพื่อจัดการกลุ่ม">▦ กลุ่มขาย: ${escapeHtml(p.sale_group_name || '')}</button></div>` : ''}
            ${(p.held_barcodes || []).map((h) => `<div style="margin-top:4px;white-space:nowrap" title="${escapeHtml(h.note || '')}">
              <span class="pill warn" style="font-size:11.5px">⏸ รอตรวจสอบ ${escapeHtml(h.barcode)}</span>
              ${canMerge ? `<button type="button" class="btn secondary sm" data-held-release="${p.id}" data-code="${escapeHtml(h.barcode)}" title="ตรวจแล้วว่าบันทึกผิด ลบออกให้ใช้บาร์โค้ดนี้ได้อีก">ลบ</button>` : ''}</div>`).join('')}
            ${canConsign && p.consignor_id != null && Number(p.store_sold_qty) > 0
                ? `<button type="button" class="btn secondary sm" data-claim="${p.id}" style="margin-top:4px" title="ยอดขายนี้เกิดก่อนเปลี่ยนเป็นสินค้าฝากขาย จึงยังเป็นของร้าน">โอนยอดขายเดิม ${count(p.store_sold_qty)} ชิ้น เข้าบัญชีผู้ฝาก</button>` : ''}
            ${dups.length > 1
                ? `<div><button type="button" class="btn ${dups[0].id === p.id ? '' : 'secondary'} sm" data-merge="${p.id}" style="margin-top:4px" title="สินค้าชื่อเดียวกัน (หรือสะกดต่างกันเล็กน้อย) ของเจ้าของเดียวกันมี ${dups.length} รายการ รวมรายการอื่นเข้ามาที่รายการนี้">${dups[0].id === p.id ? `รวมรายการซ้ำ (${dups.length}) เข้ารายการนี้ · เก่ากว่า` : 'รวมเข้ารายการนี้แทน'}</button></div>` : ''}</td>
          <td class="num">${count(p.qty_received)}</td>
          <td class="num">${count(p.qty_sold)}</td>
          <td class="num" style="${low ? 'color:var(--warn);font-weight:600' : ''}">${count(p.qty_stock)}${discontinuedCell(p)}${canEdit && p.consignor_id == null
              ? `<div><button type="button" class="link-btn" data-split="${p.id}" style="font-size:12px;font-weight:400" title="สินค้าแพ็คที่ข้างในมีหลายแบบ แต่ละแบบมีบาร์โค้ดของตัวเอง (คละรส คละสี): แยกจำนวนชิ้นออกเป็นสินค้าแต่ละแบบ">แยกสินค้า</button></div>
                <div><button type="button" class="link-btn" data-damage="${p.id}" style="font-size:12px;font-weight:400;color:var(--bad);white-space:nowrap" title="ตัดสินค้าที่ชำรุด/ขายไม่ได้ออกจากสต๊อก (เช่น ซื้อแพ็คใหญ่แล้วมีบางชิ้นเสียหาย) เก็บสาเหตุไว้ทำสถิติ">สินค้าเสียหาย</button></div>` : ''}</td>
          <td class="num">${money(p.cost_price)}${canSetPrice && p.consignor_id == null && !(Number(p.cost_price) > 0)
              ? `<div><button type="button" class="btn secondary sm" data-edit="${p.id}" style="margin-top:4px" title="ใส่ต้นทุนที่สืบทราบภายหลัง กำไรย้อนหลังจะคำนวณใหม่">ระบุต้นทุน</button></div>`
              : canSetPrice && p.consignor_id == null && !p.last_purchase
                ? `<div><button type="button" class="link-btn" data-edit="${p.id}" style="font-size:12px" title="ต้นทุนนี้ระบุเอง (ยังไม่มีใบซื้อ) แก้ได้ กำไรย้อนหลังจะคำนวณใหม่">แก้ต้นทุน</button></div>` : ''}</td>
          <td class="num"><span style="${marginStyle(p.sale_price, p.cost_price)}" title="${escapeHtml(marginTitle(p.sale_price, p.cost_price))}">${money(p.sale_price)}</span>${Number(p.on_promo) ? `<div><span class="pill promo" title="ขายราคาโปรโมชัน ราคาปกติ ฿${money(p.regular_price)}">โปร · ปกติ ${money(p.regular_price)}</span></div>` : ''}</td>
          <td class="num" style="${marginStyle(p.sale_price, p.cost_price)}">${p.margin_percent}%</td>
          <td class="num">${money(p.stock_cost_value)}</td>
          <td class="num">${money(p.profit_total)}</td>
          <td class="muted">${fmtDate(p.last_purchase)}</td>
          <td style="white-space:nowrap">${countCell(p)}</td>
        </tr>`;
    }

    function editHtml() {
        const e = editing;
        return `
        <div class="modal-backdrop">
          <div class="modal" role="dialog" aria-modal="true" style="width:660px">
            <div class="modal-head">
              <h2>${e.consigned ? 'แก้ไขสินค้าฝากขาย' : 'แก้ไขสินค้า'}</h2>
              <button type="button" class="modal-close" data-close-edit title="ปิด" aria-label="ปิด">✕</button>
            </div>
            <div class="modal-body">
              ${photoFieldHtml(e)}
              ${e.consigned ? `<div style="margin-bottom:16px"><div style="font-weight:600">${escapeHtml(e.name)}</div>
                <div class="muted" style="font-size:12.5px">ฝากขาย: ${escapeHtml(e.consignorName)} · สินค้าฝากขายใช้ได้เฉพาะบาร์โค้ดชิ้น</div></div>`
                : `<label class="field" style="display:block;margin-bottom:16px">ชื่อสินค้า (ชื่อที่ใช้ขายต่อชิ้น)
                <input id="bc-name" value="${escapeHtml(e.name)}" maxlength="191" style="width:100%">
              </label>${nameOptionsHtml(e)}`}
              <label class="field" style="display:block;margin-bottom:16px">บาร์โค้ดชิ้น (สแกนตอนขาย)
                <input id="bc-piece" data-barcode autocomplete="off" value="${escapeHtml(e.barcode)}" placeholder="สแกนบาร์โค้ดบนตัวสินค้า 1 ชิ้น" style="width:100%">
              </label>
              ${canSetPrice && !e.consigned ? priceFieldHtml(e) : ''}
              ${canSetPrice && !e.consigned && (!(e.costPrice > 0) || e.costByHand) ? knownCostHtml(e) : ''}
              ${canSetPrice && !e.consigned ? oldStockHtml(e) : ''}
              ${e.consigned ? consignPriceHtml(e) : packsHtml(e)}
              ${canConsign && !e.consigned ? consignHtml(e) : ''}
              ${e.error ? `<div class="error-box" style="margin-top:12px">${escapeHtml(e.error)}</div>` : ''}
            </div>
            <div class="modal-foot"><button type="button" class="btn secondary" data-close-edit>ยกเลิก</button>
              <button type="button" class="btn" id="bc-save" ${e.busy ? 'disabled' : ''}>${e.busy ? 'กำลังบันทึก...' : 'บันทึก'}</button></div>
          </div>
        </div>`;
    }

    /** The product's photo; a new one is only a preview until "บันทึก", and "ยกเลิก" leaves the old one. */
    function photoFieldHtml(e) {
        const src = e.photoData
            || (e.imageToken ? api.downloadUrl(`/products/${e.id}/photo?size=thumb&v=${encodeURIComponent(e.imageToken)}`) : null);
        return `
              <div style="display:flex;gap:14px;align-items:center;margin-bottom:16px">
                ${src ? `<img class="pm-photo" id="bc-photo-preview" src="${escapeHtml(src)}" alt="รูปสินค้า">` : '<div class="pm-photo pm-nophoto" id="bc-photo-preview" aria-hidden="true">📷</div>'}
                <div>
                  <div style="font-weight:600;margin-bottom:6px">รูปสินค้า</div>
                  <div class="actions-row">
                    <label class="btn secondary sm" style="cursor:pointer">${src ? 'เปลี่ยนรูป' : 'อัปโหลดรูป'}<input type="file" id="bc-photo" accept="image/*" hidden></label>
                    ${e.photoData ? '<button type="button" class="btn secondary sm" id="bc-photo-undo">ไม่ใช้รูปนี้</button>' : ''}
                  </div>
                  <div class="muted" style="font-size:12px;margin-top:6px">${e.photoData
                      ? 'รูปใหม่จะบันทึกเมื่อกด «บันทึก»'
                      : e.imageToken ? 'รูปเดิมยังเก็บไว้ เรียกคืนได้จากหน้ารายละเอียดสินค้า' : 'เลือกรูปจากเครื่อง หรือถ่ายรูปบนมือถือ'}</div>
                </div>
              </div>`;
    }

    /** Names this product goes by on receipts / in the POS, offered as a replacement for a mistyped name. */
    function nameOptionsHtml(e) {
        if (!e.nameOptions?.length) return '';
        const toggle = `<button type="button" class="name-opts-toggle" data-name-toggle aria-expanded="${e.namesOpen ? 'true' : 'false'}">
                ${e.namesOpen ? '▾' : '▸'} ชื่ออื่น ๆ ในระบบ (${e.nameOptions.length})</button>`;
        if (!e.namesOpen) return `<div class="name-opts">${toggle}</div>`;
        return `
              <div class="name-opts">
                ${toggle}
                <div class="muted" style="font-size:12.5px;margin-bottom:2px">ชื่อของสินค้าตัวนี้จากใบเสร็จ/POS — กดเพื่อใช้แทนชื่อปัจจุบัน</div>
                ${e.nameOptions.map((o, i) => `<button type="button" class="name-opt ${o.name === e.name ? 'on' : ''}" data-name-opt="${i}">
                  <span class="name-opt-name">${escapeHtml(o.name)}</span>
                  <span class="name-opt-src">${o.trimmed ? 'ตัดขนาดแพ็คออก · ' : ''}${o.sources.map((s) => `${escapeHtml(s.name)}${s.times > 1 ? ` ×${s.times}` : ''}`).join(', ')}${o.last_date ? ` · ล่าสุด ${fmtDate(o.last_date)}` : ''}</span>
                </button>`).join('')}
              </div>`;
    }

    function packsHtml(e) {
        return `
              <div style="font-weight:600;margin-bottom:4px">บาร์โค้ดแพ็ค/ลัง</div>
              <div class="muted" style="font-size:12.5px;margin-bottom:8px">สินค้าเดียวกันอาจมาหลายแพ็ค (เช่น 24, 30, 50 ชิ้น) แต่ละแพ็คมีบาร์โค้ดของตัวเอง แพ็คเดียวกันมีได้หลายบาร์โค้ด (เช่น ซื้อจากหลายร้าน) กด "+ บาร์โค้ด" (แพ็คที่ไม่มีบาร์โค้ดใส่เฉพาะชิ้น/แพ็คกับราคายกแพ็คได้)
                ระบบใช้จับคู่สินค้าและเติมจำนวนชิ้น/แพ็คให้ตอนซื้อเข้า</div>
              <table><thead><tr><th>บาร์โค้ดแพ็ค</th><th class="num">ชิ้น/แพ็ค</th>
                <th class="num" title="ส่วนลดเมื่อซื้อยกแพ็ค เทียบกับซื้อแยกชิ้น (ราคา/ชิ้น × ชิ้น/แพ็ค)">ส่วนลด/แพ็ค</th>
                <th class="num" title="เว้นว่าง = ไม่ขายยกแพ็ค ขายแยกชิ้นเท่านั้น">ราคาขายยกแพ็ค</th><th></th></tr></thead><tbody>
                ${e.packs.map((p, i) => `<tr data-pack="${i}">
                  <td>${p.codes.map((c, j) => `<div class="pack-code">
                      <input data-pf="barcode" data-code="${j}" data-barcode autocomplete="off" value="${escapeHtml(c)}" placeholder="${j ? 'สแกนบาร์โค้ดเพิ่ม' : 'ไม่มีก็ได้ ถ้าตั้งราคายกแพ็ค'}">
                      ${p.codes.length > 1 ? `<button type="button" class="link-btn" data-del-code="${j}" title="เอาบาร์โค้ดนี้ออก" aria-label="เอาบาร์โค้ดนี้ออก">✕</button>` : ''}</div>`).join('')}
                    <button type="button" class="link-btn" data-add-code style="font-size:12px">+ บาร์โค้ด</button></td>
                  <td><input data-pf="pack_size" type="number" min="2" step="1" value="${escapeHtml(p.pack_size)}" class="num" style="width:80px"></td>
                  <td><input data-pd type="number" min="0" step="0.25" value="${escapeHtml(packDiscount(p))}" placeholder="0" class="num" style="width:90px"></td>
                  <td><input data-pf="sale_price" type="number" min="0" step="0.25" value="${escapeHtml(p.sale_price ?? '')}" placeholder="ไม่ขายยกแพ็ค" class="num" style="width:110px">
                    <div class="muted" data-pack-hint style="font-size:11.5px">${packHint(p)}</div></td>
                  <td><button type="button" class="btn secondary sm" data-del-pack="${i}" title="ลบ">✕</button></td>
                </tr>`).join('')}
              </tbody></table>
              <button type="button" class="btn secondary sm" id="bc-add" style="margin-top:8px">+ เพิ่มบาร์โค้ดแพ็ค</button>
              <div class="muted" style="font-size:12.5px;margin-top:6px">ราคาขายยกแพ็ค: สแกนบาร์โค้ดแพ็คที่หน้าขายจะขายทั้งแพ็คในราคานี้ (หรือกดปุ่ม "ยกแพ็ค" ที่หน้าขาย) · เว้นว่างถ้าขายแยกชิ้นเท่านั้น
                · ใส่ส่วนลด/แพ็คแล้วระบบคำนวณราคายกแพ็คให้ (ราคา/ชิ้น × ชิ้น/แพ็ค − ส่วนลด) — ราคายกแพ็คที่บันทึกไม่เปลี่ยนตามราคาชิ้นที่แก้ภายหลัง</div>`;
    }

    /** Store goods booked at cost 0 (cost not known then): the cost found out later. */
    function knownCostHtml(e) {
        const cost = Number(e.knownCost);
        return `
              <div class="hint" style="margin:0 0 16px;display:block">
                <label class="field" style="display:block">ต้นทุน/ชิ้น (บาท) ${e.costPrice > 0
                    ? `<span class="pill" style="font-size:11.5px">ระบุเอง ฿${money(e.costPrice)} · แก้ได้จนกว่าจะมีใบซื้อ</span>`
                    : '<span class="pill warn" style="font-size:11.5px">ยังไม่ทราบต้นทุน (0)</span>'}
                  <input id="bc-known-cost" type="number" min="0" step="0.01" value="${escapeHtml(e.knownCost)}" placeholder="${e.costPrice > 0 ? `ต้นทุนใหม่ (เดิม ${money(e.costPrice)})` : 'ใส่ต้นทุนที่สืบทราบ'}" style="width:180px">
                </label>
                <div class="muted" style="font-size:12.5px;margin-top:6px" id="bc-known-hint">${knownCostHint(e, cost)}</div>
              </div>`;
    }

    /** Tick: goods the store had before using the system — their cost is the store's capital, not profit. */
    function oldStockHtml(e) {
        const ready = !!res?.old_stock_ready;
        return `<div style="margin-bottom:16px;padding:10px 12px;border-radius:10px;border:1px solid var(--border)">
          <label style="display:flex;align-items:center;gap:10px;font-weight:600;cursor:pointer">
            <input type="checkbox" id="bc-old" ${e.oldStock ? 'checked' : ''} ${ready ? '' : 'disabled'} style="width:20px;height:20px"> สินค้าเก่าของร้าน (ซื้อไว้ก่อนใช้ระบบ)</label>
          <div class="muted" style="font-size:12.5px;margin-top:4px">${ready
              ? 'ต้นทุนนับเป็นทุนของร้าน ไม่เป็นกำไร: ยอดจากการตรวจนับครั้งแรกและยอดตั้งต้นนับเข้างบลงทุน และเติมต้นทุนให้ยอดขายที่ต้นทุนเป็น 0'
              : '<span class="pill warn">ยังใช้ไม่ได้</span> ให้ผู้ดูแลระบบรันการปรับฐานข้อมูล (migration 0092) ก่อน'}</div>
          <label class="field" id="bc-old-cost-wrap" style="display:block;margin-top:8px" ${e.oldStock ? '' : 'hidden'}>ต้นทุนสินค้าเก่า/ชิ้น (บาท)
            <input id="bc-old-cost" type="number" min="0" step="0.01" value="${escapeHtml(e.oldCost)}" placeholder="ต้นทุนต่อชิ้นของของเดิม" style="width:180px"></label>
        </div>`;
    }

    function knownCostHint(e, cost) {
        const base = `บันทึกแล้วยอดขายย้อนหลังทุกรายการของสินค้านี้ที่ต้นทุนเป็น 0${e.costPrice > 0 ? ` หรือคิดต้นทุน ฿${money(e.costPrice)} ไว้` : ''} (ขายหน้าร้านและนำเข้าจาก POS) จะคิดต้นทุนตามนี้ กำไรย้อนหลังในรายงาน/แดชบอร์ดจะถูกคำนวณใหม่`;
        if (!(cost > 0)) return base;
        const price = Number(e.priceInput) || e.salePrice;
        return `${base} · ขายไปแล้ว ${count(e.soldQty)} ชิ้น ≈ ต้นทุน ฿${money(e.soldQty * cost)} · กำไร/ชิ้น ฿${money(price - cost)}${price < cost ? ' ⚠️ ต่ำกว่าทุน' : ''}`;
    }

    /** The piece price, normal or a manufacturer's promotion (normal price kept aside until the promotion ends). */
    function priceFieldHtml(e) {
        const ready = !!res?.promo_ready;
        return `<div style="margin-bottom:16px">
          <div class="field" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px">ราคาขาย/ชิ้น (บาท)
            ${ready ? `<div class="pc-pmode" role="group" aria-label="ราคาที่ขายตอนนี้" style="margin:0">
              <button type="button" data-bc-pmode="regular" class="${e.promo ? '' : 'on'}" aria-pressed="${!e.promo}">ราคาปกติ</button>
              <button type="button" data-bc-pmode="promo" class="promo ${e.promo ? 'on' : ''}" aria-pressed="${e.promo}" title="ผู้ผลิตจัดโปรโมชันลดราคา: ขายราคาโปร เก็บราคาปกติไว้">ราคาโปรโมชัน</button>
            </div>` : ''}
          </div>
          <label class="field" style="display:block">${e.promo ? 'ราคาโปรโมชัน/ชิ้น' : ''}
            <input id="bc-price" type="number" min="0" step="0.25" value="${escapeHtml(e.priceInput)}" style="width:180px">
            <span class="muted" id="bc-price-hint" style="font-size:12.5px;margin-left:8px">${priceHint(e)}</span>
          </label>
          <label class="field" style="display:block;margin-top:8px">เหตุผลที่ปรับราคา <span class="muted" style="font-weight:400;font-size:12px">(ต้องระบุเมื่อเปลี่ยนราคา · แสดงในประวัติการปรับราคา)</span>
            <input id="bc-price-reason" value="${escapeHtml(e.priceReason || '')}" maxlength="255" placeholder="เช่น ผู้ผลิตปรับราคา, ราคาตามป้ายใหม่" style="width:100%">
          </label>
          ${e.promo ? `<label class="field" style="display:block;margin-top:8px">ราคาปกติ/ชิ้น
            <input id="bc-regular" type="number" min="0" step="0.25" value="${escapeHtml(e.regularInput)}" style="width:180px">
            <span class="muted" style="font-size:12.5px;margin-left:8px">หน้าซื้อสินค้าเข้าร้านจะให้เลือกกลับเป็นราคานี้ในรอบถัดไป</span>
          </label>` : ready && e.promoPrice ? `<div class="muted" style="font-size:12.5px;margin-top:6px">
            ราคาโปรครั้งล่าสุด ฿${money(e.promoPrice)} — หน้าซื้อสินค้าเข้าร้านจะเสนอให้เลือกในรอบถัดไป
            <label style="display:inline-flex;align-items:center;gap:4px;margin-left:8px"><input type="checkbox" id="bc-forget-promo" ${e.forgetPromo ? 'checked' : ''}> ล้างราคาโปรนี้</label>
          </div>` : ''}
        </div>`;
    }

    /** Cost and margin next to the piece price being set. */
    function priceHint(e) {
        const price = Number(e.priceInput);
        if (!(price > 0)) return `ทุน/ชิ้น ฿${money(e.costPrice)}`;
        const margin = price - e.costPrice;
        return `ทุน/ชิ้น ฿${money(e.costPrice)} · กำไร ฿${money(margin)}${e.costPrice > 0 ? ` (${(margin / e.costPrice * 100).toFixed(1)}% ของทุน)` : ''}${margin < 0 ? ' ⚠️ ต่ำกว่าทุน' : ''}`;
    }

    /** Discount of buying the pack whole vs. its pieces one by one ('' when there is no pack price). */
    function packDiscount(p) {
        const price = Number(p.sale_price);
        const size = Number(p.pack_size);
        const piece = editing ? Number(editing.salePrice) : 0;
        if (p.sale_price === '' || p.sale_price == null || !(size > 1) || !(piece > 0)) return '';
        return String(Math.round((piece * size - price) * 100) / 100);
    }

    /** Pack price per piece next to the piece price, so the discount is visible. */
    function packHint(p) {
        const price = Number(p.sale_price);
        const size = Number(p.pack_size);
        if (p.sale_price === '' || p.sale_price == null || !(price > 0) || !(size > 1)) return '';
        const per = price / size;
        const piece = editing ? Number(editing.salePrice) : 0;
        return `ชิ้นละ ฿${money(per)}${piece > 0 ? ` (แยกชิ้น ฿${money(piece)}${per < piece ? `, ถูกกว่า ฿${money((piece - per) * size)}/แพ็ค` : ''})` : ''}`;
    }

    /** Admin: correct a consigned product's prices (applies to sales from now on). */
    function consignPriceHtml(e) {
        return `
              <div style="font-weight:600;margin-bottom:8px">ราคาฝากขาย (ต่อชิ้น)</div>
              <div class="form-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px">
                <label class="field">ราคาที่ผู้ฝากได้ (บาท) <input id="cp-cost" type="number" min="0" step="0.25" value="${escapeHtml(e.cpCost)}"></label>
                <label class="field">ราคาขายหน้าร้าน (บาท) <input id="cp-price" type="number" min="0" step="0.25" value="${escapeHtml(e.cpPrice)}"></label>
              </div>
              <div style="display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-top:8px">
                <span class="muted" id="cp-hint" style="font-size:12.5px">${consignPriceHint(e)}</span>
                <button type="button" class="btn secondary sm" id="cp-calc">คำนวณราคาขายตามค่าฝากขาย</button>
              </div>
              <div class="muted" style="font-size:12px;margin-top:6px">มีผลกับการขายตั้งแต่บันทึกเป็นต้นไป · ยอดที่ขายและลงสมุดบัญชีผู้ฝากไปแล้วไม่เปลี่ยน</div>`;
    }

    function consignPriceHint(e) {
        const cost = Number(e.cpCost);
        const price = Number(e.cpPrice);
        if (e.cpCost === '' || e.cpPrice === '' || !(price > 0)) return 'ใส่ราคาให้ครบ';
        if (cost > price) return '⚠️ ราคาที่ผู้ฝากได้สูงกว่าราคาขาย';
        return `ร้านได้ค่าฝากขาย ฿${money(price - cost)}/ชิ้น`;
    }

    /** Admin section: turn this store product into a consignor's product. */
    function consignHtml(e) {
        const cost = Number(e.consignCost);
        const fee = e.salePrice - cost;
        return `
          <div style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border)">
            <label style="display:flex;gap:8px;align-items:center;font-weight:600;cursor:pointer">
              <input type="checkbox" id="cs-on" ${e.consign ? 'checked' : ''}> เปลี่ยนเป็นสินค้าฝากขาย <span class="pill muted">ผู้ดูแลระบบ</span>
            </label>
            <div class="muted" style="font-size:12.5px;margin-top:4px">สำหรับสินค้าของผู้ฝากที่ไม่ได้ผ่านขั้นตอนรับฝาก — ยอดขายต่อจากนี้จะเข้าบัญชีผู้ฝาก ยอดขายก่อนหน้ายังเป็นของร้าน</div>
            ${e.consign ? `
              <div class="form-grid" style="margin-top:10px">
                <label class="field" style="grid-column:span 2">ผู้ฝากขาย *
                  <select id="cs-consignor"><option value="">— เลือกผู้ฝากขาย —</option>
                    ${(consignors || []).map((o) => `<option value="${o.id}" ${String(o.id) === String(e.consignorId) ? 'selected' : ''}>${escapeHtml(o.code)} - ${escapeHtml(o.name)}</option>`).join('')}
                  </select>
                </label>
                <label class="field">ราคาที่ผู้ฝากได้/ชิ้น (บาท) *
                  <input id="cs-cost" type="number" min="0" step="0.25" max="${e.salePrice}" value="${escapeHtml(e.consignCost)}">
                </label>
                <div class="field">ค่าฝากขายของร้าน/ชิ้น
                  <div class="price-preview" id="cs-fee">${Number.isFinite(fee) && fee >= 0 ? `฿ ${money(fee)}` : '-'}</div>
                </div>
              </div>
              <div class="muted" style="font-size:12.5px;margin-top:6px">ราคาขายคงเดิม ฿${money(e.salePrice)} · ไม่คิดค่าทำข้อมูล</div>
              ${e.pastQty > 0 ? `<label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px;font-size:13px;cursor:pointer">
                <input type="checkbox" id="cs-past" ${e.claimPast ? 'checked' : ''}>
                <span>โอนยอดขายที่ขายไปแล้ว ${count(e.pastQty)} ชิ้น เข้าบัญชีผู้ฝากด้วย
                  <span class="muted" style="display:block;font-size:12px">ยอดขายเดิมจะย้ายจากกำไรของร้านไปเป็นรายรับของผู้ฝาก (หักค่าฝากขายแล้ว)</span></span>
              </label>` : ''}` : ''}
          </div>`;
    }

    function bindEdit() {
        const e = editing;
        container.querySelector('#bc-photo')?.addEventListener('change', async (ev) => {
            const file = ev.target.files[0];
            ev.target.value = '';
            if (!file) return;
            try {
                e.photoData = await fileToDataUrl(file);
                e.error = null;
            } catch (err) {
                e.error = err.message;
            }
            if (editing === e) draw();
        });
        container.querySelector('#bc-photo-undo')?.addEventListener('click', () => { e.photoData = null; draw(); });
        container.querySelector('#cs-on')?.addEventListener('change', (ev) => { e.consign = ev.target.checked; draw(); });
        container.querySelector('#cs-consignor')?.addEventListener('change', (ev) => { e.consignorId = ev.target.value; });
        container.querySelector('#cs-past')?.addEventListener('change', (ev) => { e.claimPast = ev.target.checked; });
        container.querySelector('#cs-cost')?.addEventListener('input', (ev) => {
            e.consignCost = ev.target.value;
            const fee = e.salePrice - Number(ev.target.value);
            container.querySelector('#cs-fee').textContent = ev.target.value !== '' && fee >= 0 ? `฿ ${money(fee)}` : '-';
        });
        container.querySelector('#bc-name')?.addEventListener('input', (ev) => {
            e.name = ev.target.value;
            container.querySelectorAll('[data-name-opt]').forEach((b) => b.classList.toggle('on', e.nameOptions[Number(b.dataset.nameOpt)].name === e.name));
        });
        container.querySelector('[data-name-toggle]')?.addEventListener('click', () => {
            e.namesOpen = !e.namesOpen;
            draw();
        });
        container.querySelectorAll('[data-name-opt]').forEach((b) => b.addEventListener('click', () => {
            e.name = e.nameOptions[Number(b.dataset.nameOpt)].name;
            draw();
            container.querySelector('#bc-name')?.focus();
        }));
        container.querySelector('#bc-piece').addEventListener('input', (ev) => { e.barcode = ev.target.value; });
        const cpHint = () => { container.querySelector('#cp-hint').textContent = consignPriceHint(e); };
        container.querySelector('#cp-cost')?.addEventListener('input', (ev) => { e.cpCost = ev.target.value; cpHint(); });
        container.querySelector('#cp-price')?.addEventListener('input', (ev) => { e.cpPrice = ev.target.value; cpHint(); });
        container.querySelector('#cp-calc')?.addEventListener('click', async () => {
            if (e.cpCost === '' || !(Number(e.cpCost) >= 0)) { e.error = 'กรุณาใส่ราคาที่ผู้ฝากได้ก่อน'; draw(); return; }
            try {
                e.cpPrice = String((await api.post('/receive/quote', { cost_price: Number(e.cpCost) })).data.price);
                container.querySelector('#cp-price').value = e.cpPrice;
                cpHint();
            } catch (err) {
                e.error = err.message;
                draw();
            }
        });
        container.querySelector('#bc-old')?.addEventListener('change', (ev) => {
            e.oldStock = ev.target.checked;
            container.querySelector('#bc-old-cost-wrap').hidden = !e.oldStock; // no redraw: the dialog stays where it is
        });
        container.querySelector('#bc-old-cost')?.addEventListener('input', (ev) => { e.oldCost = ev.target.value; e.oldCostTyped = true; });
        container.querySelector('#bc-known-cost')?.addEventListener('input', (ev) => {
            e.knownCost = ev.target.value;
            container.querySelector('#bc-known-hint').textContent = knownCostHint(e, Number(ev.target.value));
        });
        container.querySelectorAll('[data-bc-pmode]').forEach((b) => b.addEventListener('click', () => {
            const promo = b.dataset.bcPmode === 'promo';
            if (promo === e.promo) return;
            if (promo) {
                // The current price becomes the normal one; the promotion price starts from the last one known.
                e.regularInput = e.priceInput;
                e.priceInput = e.promoPrice ? String(e.promoPrice) : '';
            } else {
                e.priceInput = e.regularInput || e.priceInput;
            }
            e.promo = promo;
            e.error = null;
            draw();
            if (promo && !e.priceInput) container.querySelector('#bc-price')?.focus();
        }));
        container.querySelector('#bc-regular')?.addEventListener('input', (ev) => { e.regularInput = ev.target.value; });
        container.querySelector('#bc-price-reason')?.addEventListener('input', (ev) => { e.priceReason = ev.target.value; });
        container.querySelector('#bc-forget-promo')?.addEventListener('change', (ev) => { e.forgetPromo = ev.target.checked; });
        container.querySelector('#bc-price')?.addEventListener('input', (ev) => {
            e.priceInput = ev.target.value;
            if (Number(ev.target.value) > 0) e.salePrice = Number(ev.target.value);
            container.querySelector('#bc-price-hint').textContent = priceHint(e);
            container.querySelectorAll('tr[data-pack]').forEach((tr) => {
                const p = e.packs[Number(tr.dataset.pack)];
                tr.querySelector('[data-pack-hint]').innerHTML = packHint(p);
                tr.querySelector('[data-pd]').value = packDiscount(p);
            });
        });
        container.querySelectorAll('tr[data-pack]').forEach((tr) => {
            const p = e.packs[Number(tr.dataset.pack)];
            tr.querySelectorAll('[data-pf]').forEach((inp) => inp.addEventListener('input', () => {
                if (inp.dataset.code != null) p.codes[Number(inp.dataset.code)] = inp.value;
                else p[inp.dataset.pf] = inp.value;
                tr.querySelector('[data-pack-hint]').innerHTML = packHint(p);
                if (inp.dataset.pf !== 'barcode') tr.querySelector('[data-pd]').value = packDiscount(p);
            }));
            // A discount sets the pack price from the piece price: piece × pieces per pack − discount.
            tr.querySelector('[data-pd]').addEventListener('input', (ev) => {
                const size = Number(p.pack_size);
                const piece = Number(e.salePrice);
                if (ev.target.value === '' || !(size > 1) || !(piece > 0)) return;
                const price = Math.max(0, Math.round((piece * size - Number(ev.target.value)) * 100) / 100);
                p.sale_price = String(price);
                tr.querySelector('[data-pf="sale_price"]').value = p.sale_price;
                tr.querySelector('[data-pack-hint]').innerHTML = packHint(p);
            });
            tr.querySelector('[data-add-code]').addEventListener('click', () => {
                p.codes.push('');
                draw();
                container.querySelector(`tr[data-pack="${tr.dataset.pack}"] [data-code="${p.codes.length - 1}"]`)?.focus();
            });
            tr.querySelectorAll('[data-del-code]').forEach((b) => b.addEventListener('click', () => {
                p.codes.splice(Number(b.dataset.delCode), 1);
                draw();
            }));
        });
        container.querySelectorAll('[data-del-pack]').forEach((b) => b.addEventListener('click', () => {
            e.packs.splice(Number(b.dataset.delPack), 1);
            draw();
        }));
        container.querySelector('#bc-add')?.addEventListener('click', () => {
            e.packs.push({ codes: [''], pack_size: '' });
            draw();
            const inputs = container.querySelectorAll('[data-pf="barcode"]');
            inputs[inputs.length - 1]?.focus();
        });
        container.querySelectorAll('[data-close-edit]').forEach((b) => b.addEventListener('click', () => { editing = null; draw(); }));
        container.querySelector('#bc-save').addEventListener('click', async () => {
            if (!e.name.trim()) { e.error = 'กรุณากรอกชื่อสินค้า'; draw(); return; }
            const setPrice = canSetPrice && !e.consigned;
            if (setPrice && !(Number(e.priceInput) > 0)) { e.error = e.promo ? 'กรุณาระบุราคาโปรโมชัน/ชิ้นให้มากกว่า 0' : 'กรุณาระบุราคาขาย/ชิ้นให้มากกว่า 0'; draw(); return; }
            if (setPrice && e.promo && !(Number(e.regularInput) > Number(e.priceInput))) { e.error = 'ราคาปกติ/ชิ้นต้องมากกว่าราคาโปรโมชัน'; draw(); return; }
            const p0 = res.data.find((x) => x.id === e.id);
            const cpChanged = e.consigned && (Math.abs(Number(e.cpCost) - Number(p0.cost_price)) >= 0.005 || Math.abs(Number(e.cpPrice) - Number(p0.sale_price)) >= 0.005);
            if (cpChanged && (e.cpCost === '' || !(Number(e.cpPrice) > 0) || !(Number(e.cpCost) >= 0) || Number(e.cpCost) > Number(e.cpPrice))) {
                e.error = 'ราคาขายต้องมากกว่า 0 และราคาที่ผู้ฝากได้ต้องอยู่ระหว่าง 0 ถึงราคาขาย';
                draw();
                return;
            }
            const promoChanged = setPrice && !!res.promo_ready && (e.promo !== !!Number(p0.on_promo) || e.forgetPromo
                || (e.promo && Math.abs(Number(e.regularInput) - Number(p0.regular_price)) >= 0.005));
            const priceChanged = setPrice && (promoChanged || Math.abs(Number(e.priceInput) - Number(p0.sale_price)) >= 0.005);
            const knownCost = setPrice && (!(e.costPrice > 0) || e.costByHand) && e.knownCost !== '' ? Number(e.knownCost) : null;
            if (knownCost !== null && !(knownCost > 0)) { e.error = 'ต้นทุน/ชิ้นต้องมากกว่า 0'; draw(); return; }
            // Old stock: the cost typed for it, else the product cost given just now, else the one already shown.
            const oldCost = e.oldCostTyped ? Number(e.oldCost) : knownCost || Number(e.oldCost) || e.costPrice;
            if (setPrice && e.oldStock && !(oldCost > 0)) { e.error = 'สินค้าเก่าของร้านต้องระบุต้นทุน/ชิ้น'; draw(); return; }
            const oldChanged = setPrice && !!res.old_stock_ready && !e.consign
                && (e.oldStock !== e.origOldStock || (e.oldStock && Math.abs(oldCost - Number(e.origOldCost)) >= 0.005));
            if (knownCost !== null && !await confirmDialog(
                e.costPrice > 0
                    ? `แก้ต้นทุน «${e.name.trim()}» จาก ฿${money(e.costPrice)} เป็น ฿${money(knownCost)}/ชิ้น และปรับยอดขายย้อนหลังที่คิดต้นทุนเดิม (หรือ 0) เป็นต้นทุนใหม่ — กำไรย้อนหลังจะคำนวณใหม่`
                    : `ตั้งต้นทุน «${e.name.trim()}» เป็น ฿${money(knownCost)}/ชิ้น และคิดต้นทุนนี้ให้ยอดขายย้อนหลังทุกรายการที่ต้นทุนเป็น 0 — กำไรย้อนหลังจะลดลงตามต้นทุน`,
                { title: 'ระบุต้นทุนย้อนหลัง?', okText: 'บันทึกต้นทุน' })) return;
            if (priceChanged && !(e.priceReason || '').trim()) { e.error = 'กรุณาระบุเหตุผลที่ปรับราคา'; draw(); container.querySelector('#bc-price-reason')?.focus(); return; }
            if (priceChanged && Number(e.priceInput) < e.costPrice
                && !await confirmDialog(`ราคาขาย ฿${money(e.priceInput)} ต่ำกว่าต้นทุน ฿${money(e.costPrice)} ต่อชิ้น ต้องการบันทึกหรือไม่?`, { title: 'ราคาขายต่ำกว่าทุน', okText: 'บันทึก' })) return;
            let consignor = null;
            if (e.consign) {
                consignor = (consignors || []).find((o) => String(o.id) === String(e.consignorId));
                const cost = Number(e.consignCost);
                if (!consignor) { e.error = 'กรุณาเลือกผู้ฝากขาย'; draw(); return; }
                if (e.consignCost === '' || !(cost >= 0) || cost > e.salePrice) {
                    e.error = `ราคาที่ผู้ฝากได้ต้องอยู่ระหว่าง 0 ถึง ${money(e.salePrice)} บาท`;
                    draw();
                    return;
                }
                const ok = await confirmDialog(
                    `«${e.name.trim()}» จะย้ายไปเป็นสินค้าฝากขายของ ${consignor.code} - ${consignor.name} และหายไปจากรายการสต๊อกสินค้าของร้าน`,
                    { title: 'เปลี่ยนเป็นสินค้าฝากขาย?', okText: 'เปลี่ยนเป็นสินค้าฝากขาย' }
                );
                if (!ok) return;
            }
            // Barcodes taken off in the editor: only when meant (scanning them will no longer find the product).
            const keptPacks = new Set(e.packs.flatMap((p) => p.codes.map((c) => c.trim())).filter(Boolean));
            const gone = [
                ...(e.origBarcode && e.barcode.trim() !== e.origBarcode ? [`บาร์โค้ดชิ้น ${e.origBarcode}${e.barcode.trim() ? ` (แทนที่ด้วย ${e.barcode.trim()})` : ''}`] : []),
                ...e.origPacks.filter((c) => !keptPacks.has(c)).map((c) => `บาร์โค้ดแพ็ค ${c}`),
            ];
            if (gone.length && !await confirmDialog(
                `จะลบออกจาก «${e.name.trim()}»: ${gone.join(', ')} — หลังบันทึกสแกนบาร์โค้ดเดิมจะไม่พบสินค้านี้`,
                { title: 'ลบ/เปลี่ยนบาร์โค้ด?', okText: 'บันทึก', danger: true }
            )) return;
            e.busy = true; e.error = null; draw();
            try {
                const out = await api.put(`/inventory/${e.id}/barcodes`, {
                    name: e.name.trim(),
                    barcode: e.barcode.trim(),
                    orig_barcode: e.origBarcode,
                    orig_pack_barcodes: e.origPacks,
                    ...(setPrice ? { sale_price: Number(e.priceInput), price_reason: (e.priceReason || '').trim() } : {}),
                    ...(setPrice && res.promo_ready ? { promo: e.promo, regular_price: e.promo ? Number(e.regularInput) : null, forget_promo: !e.promo && e.forgetPromo } : {}),
                    ...(knownCost !== null ? { known_cost: knownCost } : {}),
                    ...(cpChanged ? { cost_price: Number(e.cpCost), sale_price: Number(e.cpPrice) } : {}),
                    // A row counts with a barcode, or with a whole-pack price alone (a pack with no barcode).
                    pack_barcodes: e.packs.flatMap((p) => {
                        const size = Number(p.pack_size);
                        const price = p.sale_price === '' || p.sale_price == null ? null : Number(p.sale_price);
                        const codes = [...new Set(p.codes.map((c) => c.trim()).filter(Boolean))];
                        if (codes.length) return codes.map((barcode) => ({ barcode, pack_size: size, sale_price: price }));
                        return price !== null ? [{ barcode: '', pack_size: size, sale_price: price }] : [];
                    }),
                });
                const p = res.data.find((x) => x.id === e.id);
                p.name = out.data.name;
                p.barcode = out.data.barcode;
                p.pack_barcodes = out.data.pack_barcodes;
                if (e.photoData) {
                    const saved = await api.post(`/inventory/${e.id}/photo`, { data_url: e.photoData, thumb_data_url: await thumbDataUrl(e.photoData) })
                        .catch((err) => { throw new Error(`บันทึกข้อมูลสินค้าแล้ว แต่บันทึกรูปไม่สำเร็จ: ${err.message}`); });
                    p.image_token = saved.data.image_token;
                    e.imageToken = p.image_token;
                    e.photoData = null;
                }
                let oldResult = null;
                if (oldChanged) {
                    oldResult = (await api.post(`/inventory/${e.id}/old-stock`, { old: e.oldStock, cost: e.oldStock ? oldCost : '' })
                        .catch((err) => { throw new Error(`บันทึกข้อมูลสินค้าแล้ว แต่ระบุสินค้าเก่าไม่สำเร็จ: ${err.message}`); })).data;
                }
                if (consignor) {
                    await api.post(`/inventory/${e.id}/consign`, {
                        consignor_id: consignor.id, cost_price: Number(e.consignCost), include_past_sales: e.pastQty > 0 && e.claimPast,
                    });
                    editing = null;
                    await load(); // the product left the store's stock: refresh list and totals
                    return;
                }
                editing = null;
                if (oldResult && !out.data.known_cost) {
                    await load(); // the mark, capital and profit follow
                    if (oldResult.sales_costed) alertDialog(`เติมต้นทุนให้ยอดขายเดิม ${count(oldResult.sales_costed)} รายการแล้ว`, { title: 'บันทึกสินค้าเก่าแล้ว' });
                    return;
                }
                if (out.data.known_cost) {
                    const k = out.data.known_cost;
                    await load(); // cost, stock value, profit and totals follow the cost
                    alertDialog(k.lines
                        ? `ตั้งต้นทุน ฿${money(knownCost)}/ชิ้นแล้ว · ปรับต้นทุนยอดขายย้อนหลัง ${count(k.lines)} รายการ (${count(k.qty)} ชิ้น) รวม ฿${money(k.cost)}`
                        : `ตั้งต้นทุน ฿${money(knownCost)}/ชิ้นแล้ว (ยังไม่มียอดขายที่ต้องเติมต้นทุน)`, { title: 'บันทึกต้นทุนแล้ว' });
                    return;
                }
                if (priceChanged || cpChanged) {
                    await load(); // margin, stock value and totals follow the new price
                    return;
                }
            } catch (err) {
                e.busy = false;
                e.error = err.message;
            }
            draw();
        });
    }

    await load();
}
