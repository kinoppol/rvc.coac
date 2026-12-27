import { money, escapeHtml, fmtDate, fmtDateTime, fmtNow } from './util.js';

const STATUS = { pending: 'รอร้านตรวจรับ', received: 'รับฝากแล้ว', rejected: 'ไม่รับฝาก', cancelled: 'ยกเลิกแล้ว' };

/**
 * Prints a consignment request as an A4 slip (ใบฝากขาย) for the consignor and
 * the checking staff to sign. quote(cost) must resolve to the shop's sale price.
 */
export async function printConsignSlip(req, quote) {
    const costs = [...new Set(req.items.map((i) => Number(i.cost_price)))];
    const prices = new Map(await Promise.all(costs.map(async (c) => [c, await quote(c)])));
    const rows = req.items.map((i) => {
        const cost = Number(i.cost_price);
        const qty = Number(i.qty);
        return { ...i, cost, qty, price: prices.get(cost) };
    });
    const totalQty = rows.reduce((s, r) => s + r.qty, 0);
    const totalCost = rows.reduce((s, r) => s + r.cost * r.qty, 0);
    const totalSale = rows.reduce((s, r) => s + r.price * r.qty, 0);

    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>ใบฝากขาย ${escapeHtml(req.request_no)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @page { size: A4; margin: 14mm 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Tahoma', sans-serif; color: #111; background: #fff; font-size: 13.5px; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 12px; }
  h1 { font-size: 22px; margin: 0; }
  .sub { color: #444; font-size: 13px; }
  .meta { text-align: right; font-size: 13px; line-height: 1.6; }
  .meta b { font-size: 15px; }
  .box { border: 1px solid #999; border-radius: 6px; padding: 8px 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 2px 24px; margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #999; padding: 5px 7px; vertical-align: top; }
  th { background: #eee; font-weight: 600; font-size: 12.5px; }
  .num { text-align: right; white-space: nowrap; }
  .c { text-align: center; }
  .bc { font-family: ui-monospace, monospace; font-size: 11px; color: #555; }
  tfoot td { font-weight: 700; background: #f6f6f6; }
  .note { margin-top: 10px; font-size: 13px; }
  .check { margin-top: 10px; font-size: 12.5px; color: #333; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 46px; text-align: center; }
  .sign .line { border-top: 1px dotted #111; margin: 0 20px 4px; padding-top: 4px; }
  .foot { margin-top: 24px; font-size: 11px; color: #777; text-align: right; }
</style></head><body>
  <div class="head">
    <div><h1>ใบฝากขายสินค้า</h1><div class="sub">ร้านค้าสหการ · ระบบบริหารบัญชี</div></div>
    <div class="meta">เลขที่ <b>${escapeHtml(req.request_no)}</b><br>
      วันที่แจ้ง ${escapeHtml(fmtDateTime(req.created_at))}<br>
      สถานะ: ${escapeHtml(STATUS[req.status] || req.status)}${req.receive_doc_no ? `<br>ใบรับฝากเลขที่ ${escapeHtml(req.receive_doc_no)}` : ''}</div>
  </div>
  <div class="box">
    <div>ผู้ฝากขาย: <b>${escapeHtml(req.consignor_name)}</b></div>
    <div>รหัสผู้ฝาก: <b>${escapeHtml(req.consignor_code)}</b></div>
    <div>แผนก / ชั้นปี: ${escapeHtml(req.consignor_department || '-')}</div>
    <div>โทรศัพท์: ${escapeHtml(req.consignor_phone || '-')}</div>
  </div>
  <table>
    <thead><tr>
      <th class="c" style="width:34px">ที่</th><th>สินค้า</th><th class="c">วันที่ผลิต</th><th class="c">วันหมดอายุ</th>
      <th class="num">ผู้ฝากได้/ชิ้น</th><th class="num">ราคาขาย/ชิ้น</th><th class="num">จำนวน</th><th class="num">ผู้ฝากได้รวม</th>
      <th class="c" style="width:70px">รับจริง</th>
    </tr></thead>
    <tbody>${rows.map((r, i) => `
      <tr>
        <td class="c">${i + 1}</td>
        <td>${escapeHtml(r.name)}${r.barcode ? `<div class="bc">${escapeHtml(r.barcode)}</div>` : ''}</td>
        <td class="c">${r.mfg_date ? escapeHtml(fmtDate(r.mfg_date)) : '-'}</td>
        <td class="c">${r.expiry_date ? escapeHtml(fmtDate(r.expiry_date)) : '-'}</td>
        <td class="num">${money(r.cost)}</td>
        <td class="num">${money(r.price)}</td>
        <td class="num">${r.qty}</td>
        <td class="num">${money(r.cost * r.qty)}</td>
        <td></td>
      </tr>`).join('')}
    </tbody>
    <tfoot><tr>
      <td colspan="6">รวม ${rows.length} รายการ (มูลค่าตามราคาขาย ฿${money(totalSale)})</td>
      <td class="num">${totalQty}</td><td class="num">${money(totalCost)}</td><td></td>
    </tr></tfoot>
  </table>
  ${req.note ? `<div class="note">หมายเหตุจากผู้ฝาก: ${escapeHtml(req.note)}</div>` : ''}
  <div class="check">ราคาขายเป็นราคาโดยประมาณตามอัตราค่าฝากขายปัจจุบัน · พนักงานจะตรวจนับและบันทึกจำนวนที่รับจริงในช่อง «รับจริง»
    ยอดที่ผู้ฝากได้จะคำนวณจากสินค้าที่ขายได้จริงเท่านั้น</div>
  <div class="sign">
    <div><div class="line">(${escapeHtml(req.consignor_name)})</div>ผู้ฝากขาย<br>วันที่ ........../........../..........</div>
    <div><div class="line">(.................................................)</div>ผู้ตรวจรับสินค้า<br>วันที่ ........../........../..........</div>
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
</body></html>`;

    printHtml(html);
}

const PURCHASE_TYPE = { stock: 'เติมสต๊อก', new: 'สินค้าใหม่', supply: 'ใช้ในกิจการ' };

/**
 * Prints a store purchase (ใบซื้อสินค้าเข้าร้าน) on A4 in TH Sarabun New —
 * the font installed on the computer when present, else the Sarabun web font.
 */
export function printPurchaseDoc(d) {
    const cancelled = d.status === 'cancelled';
    const typeOf = (it) => (it.item_type === 'supply' ? 'supply' : Number(it.is_new_product) ? 'new' : 'stock');
    const subtotal = d.items.reduce((s, it) => s + Number(it.line_total || 0), 0);
    const supply = d.items.filter((it) => it.item_type === 'supply').reduce((s, it) => s + Number(it.line_total || 0), 0);
    const units = d.items.filter((it) => it.item_type !== 'supply').reduce((s, it) => s + Number(it.units || 0), 0);

    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>ใบซื้อสินค้าเข้าร้าน ${escapeHtml(d.doc_no)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @font-face { font-family: 'THSarabun'; font-weight: 400; src: local('TH Sarabun New'), local('THSarabunNew'), local('TH SarabunPSK'), local('THSarabunPSK'); }
  @font-face { font-family: 'THSarabun'; font-weight: 700; src: local('TH Sarabun New Bold'), local('THSarabunNew-Bold'), local('TH SarabunPSK Bold'), local('THSarabunPSK-Bold'); }
  @page { size: A4; margin: 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'THSarabun', 'TH Sarabun New', 'TH SarabunPSK', 'Sarabun', sans-serif; color: #111; background: #fff; font-size: 16pt; line-height: 1.15; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 10px; }
  h1 { font-size: 24pt; margin: 0; line-height: 1.1; }
  .sub { color: #444; font-size: 15pt; }
  .meta { text-align: right; font-size: 15pt; }
  .meta b { font-size: 18pt; }
  .void { border: 2px solid #b00; color: #b00; padding: 4px 10px; margin-bottom: 10px; }
  .box { border: 1px solid #999; border-radius: 6px; padding: 6px 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 0 24px; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 15pt; }
  th, td { border: 1px solid #999; padding: 2px 6px; vertical-align: top; }
  th { background: #eee; font-weight: 700; }
  tr { page-break-inside: avoid; }
  .num { text-align: right; white-space: nowrap; }
  .c { text-align: center; white-space: nowrap; }
  .small { font-size: 13pt; color: #444; }
  .sum { margin-left: auto; margin-top: 8px; width: 60%; font-size: 16pt; page-break-inside: avoid; }
  .sum td { border: 0; padding: 1px 6px; }
  .sum tr.net td { border-top: 1.5px solid #111; font-weight: 700; font-size: 18pt; }
  .note { margin-top: 8px; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 40px; text-align: center; page-break-inside: avoid; }
  .sign .line { border-top: 1px dotted #111; margin: 0 20px 2px; padding-top: 2px; }
  .foot { margin-top: 18px; font-size: 12pt; color: #777; text-align: right; }
</style></head><body>
  <div class="head">
    <div><h1>ใบซื้อสินค้าเข้าร้าน</h1><div class="sub">ร้านค้าสหการ</div></div>
    <div class="meta">เลขที่ <b>${escapeHtml(d.doc_no)}</b><br>
      บันทึกเมื่อ ${escapeHtml(fmtDateTime(d.created_at))}<br>
      บันทึกโดย ${escapeHtml(d.user_name || '-')}</div>
  </div>
  ${cancelled ? `<div class="void"><b>ยกเลิกแล้ว</b> เมื่อ ${escapeHtml(fmtDateTime(d.cancelled_at))}${d.cancelled_by_name ? ` โดย ${escapeHtml(d.cancelled_by_name)}` : ''} · เหตุผล: ${escapeHtml(d.cancel_reason || '-')}</div>` : ''}
  <div class="box">
    <div>ร้าน/ผู้ขาย: <b>${escapeHtml(d.supplier_name || '-')}</b></div>
    <div>เลขประจำตัวผู้เสียภาษี: ${escapeHtml(d.supplier_tax_id || '-')}</div>
    <div>เลขที่ใบเสร็จ: <b>${escapeHtml(d.receipt_no || '-')}</b></div>
    <div>วันที่ใบเสร็จ: ${d.receipt_date ? escapeHtml(fmtDate(d.receipt_date)) : '-'}</div>
  </div>
  <table>
    <thead><tr>
      <th class="c" style="width:30px">ที่</th><th>สินค้า</th><th class="num">จำนวนซื้อ</th><th class="num">ทุน/หน่วยซื้อ</th><th class="num">รวม</th>
      <th class="num">เข้าสต๊อก (ชิ้น)</th><th class="num">ทุน/ชิ้น</th><th class="num">ขาย/ชิ้น</th><th class="c">ประเภท</th>
    </tr></thead>
    <tbody>${d.items.map((it, i) => `
      <tr>
        <td class="c">${i + 1}</td>
        <td>${escapeHtml(it.receipt_name)}${it.product_name && it.product_name !== it.receipt_name ? `<div class="small">→ ${escapeHtml(it.product_name)}</div>` : ''}${it.barcode ? `<div class="small">บาร์โค้ด${Number(it.pack_size) > 1 ? 'แพ็ค' : ''}: ${escapeHtml(it.barcode)}</div>` : ''}</td>
        <td class="num">${escapeHtml(String(it.qty))}${Number(it.pack_size) > 1 ? ` × ${escapeHtml(String(it.pack_size))}` : ''}</td>
        <td class="num">${money(it.unit_cost)}</td>
        <td class="num">${money(it.line_total)}</td>
        <td class="num">${it.item_type === 'supply' ? '—' : escapeHtml(String(it.units))}</td>
        <td class="num">${money(it.piece_cost)}</td>
        <td class="num">${it.item_type === 'supply' ? '—' : money(it.sale_price)}</td>
        <td class="c">${PURCHASE_TYPE[typeOf(it)]}</td>
      </tr>`).join('')}
    </tbody>
  </table>
  <table class="sum">
    <tr><td colspan="2">รวม ${d.items.length} รายการ · เข้าสต๊อก ${units} ชิ้น</td></tr>
    ${supply > 0 ? `<tr><td>เพื่อขาย / ใช้ในกิจการ</td><td class="num">${money(subtotal - supply)} / ${money(supply)}</td></tr>` : ''}
    <tr><td>รวมตามรายการ</td><td class="num">${money(subtotal)}</td></tr>
    <tr><td>ส่วนลดท้ายบิล</td><td class="num">${money(d.discount)}</td></tr>
    <tr><td>VAT</td><td class="num">${money(d.vat)}</td></tr>
    <tr class="net"><td>ยอดสุทธิ (บาท)</td><td class="num">${money(d.total)}</td></tr>
  </table>
  ${d.note ? `<div class="note">หมายเหตุ: ${escapeHtml(d.note)}</div>` : ''}
  <div class="sign">
    <div><div class="line">(${escapeHtml(d.user_name || '.................................................')})</div>ผู้บันทึก<br>วันที่ ........../........../..........</div>
    <div><div class="line">(.................................................)</div>ผู้ตรวจสอบ<br>วันที่ ........../........../..........</div>
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
</body></html>`;

    printHtml(html);
}

/**
 * Prints a purchase list (ใบรายการซื้อสินค้า) from the low-stock page on A4: one section per
 * supplier (optionally one page each) with what to buy, the price expected, a box to tick off
 * when bought, and the other suppliers' cost per piece for comparing.
 * groups: [{ supplier_name, supplier_tax_id, known, lines: [{ name, receipt_name, barcode, qty_stock,
 *           sold_30d, qty, pack_size, unit_cost, piece_cost, total, cheapest, others: [{name, piece_cost}] }] }]
 */
export function printPurchaseList({ groups, threshold, splitPages = true, preparedBy = '' }) {
    const sum = (ls) => ls.reduce((t, l) => t + Number(l.total || 0), 0);
    const grand = groups.reduce((t, g) => t + sum(g.lines), 0);
    const items = groups.reduce((t, g) => t + g.lines.length, 0);
    const last = groups.length - 1;
    const head = (g, i) => `
  <div class="head">
    <div><h1>ใบรายการซื้อสินค้า</h1><div class="sub">ร้านค้าสหการ · สินค้าใกล้หมด (คงเหลือไม่เกิน ${escapeHtml(String(threshold))} ชิ้น)</div></div>
    <div class="meta">${splitPages && groups.length > 1 ? `ผู้ขาย ${i + 1} / ${groups.length}<br>` : ''}วันที่ ${escapeHtml(fmtNow({ dateStyle: 'medium' }))}</div>
  </div>`;
    const supplierBox = (g) => `
  <div class="box">
    <div>ร้าน/ผู้ขาย: <b>${escapeHtml(g.supplier_name)}</b></div>
    <div>เลขประจำตัวผู้เสียภาษี: ${escapeHtml(g.supplier_tax_id || '-')}</div>
  </div>`;
    const other = (o, l) => {
        const d = l.piece_cost > 0 ? ` (${o.piece_cost >= l.piece_cost ? '+' : '−'}${money(Math.abs(o.piece_cost - l.piece_cost))})` : '';
        return `${escapeHtml(o.name)} ${money(o.piece_cost)}${d}`;
    };
    const line = (l, k) => `
      <tr>
        <td class="c">${k + 1}</td>
        <td>${escapeHtml(l.name)}${l.receipt_name ? `<div class="small">ชื่อในใบเสร็จ: ${escapeHtml(l.receipt_name)}</div>` : ''}${l.barcode ? `<div class="small">บาร์โค้ด${l.pack_size > 1 ? 'แพ็ค' : ''}: ${escapeHtml(l.barcode)}</div>` : ''}</td>
        <td class="num">${escapeHtml(String(l.qty_stock))}</td>
        <td class="num">${escapeHtml(String(l.sold_30d))}</td>
        <td class="num">${escapeHtml(String(l.qty))} ${l.pack_size > 1 ? `แพ็ค<div class="small">× ${escapeHtml(String(l.pack_size))} = ${escapeHtml(String(l.qty * l.pack_size))} ชิ้น</div>` : 'ชิ้น'}</td>
        <td class="num">${l.unit_cost > 0 ? money(l.unit_cost) : '-'}</td>
        <td class="num">${l.piece_cost > 0 ? money(l.piece_cost) : '-'}${l.cheapest ? '<div class="small">ถูกสุด</div>' : ''}</td>
        <td class="num">${l.total > 0 ? money(l.total) : '-'}</td>
        <td class="small">${l.others.length ? l.others.map((o) => other(o, l)).join('<br>') : '-'}</td>
        <td class="c"><span class="tick"></span></td>
      </tr>`;
    const signs = `
  <div class="sign">
    <div><div class="line">(${escapeHtml(preparedBy || '.................................................')})</div>ผู้จัดทำรายการ<br>วันที่ ........../........../..........</div>
    <div><div class="line">(.................................................)</div>ผู้อนุมัติการซื้อ<br>วันที่ ........../........../..........</div>
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())} · ราคาจากใบซื้อครั้งล่าสุดของผู้ขายแต่ละราย ราคาจริงอาจเปลี่ยนแปลง</div>`;
    const section = (g, i) => `
  <section class="${splitPages && i > 0 ? 'page' : ''}">
  ${splitPages || i === 0 ? head(g, i) : ''}
  ${splitPages ? supplierBox(g) : `<h2>ร้าน/ผู้ขาย: ${escapeHtml(g.supplier_name)}${g.supplier_tax_id ? ` <span class="small">(เลขผู้เสียภาษี ${escapeHtml(g.supplier_tax_id)})</span>` : ''}</h2>`}
  <table>
    <thead><tr>
      <th class="c" style="width:28px">ที่</th><th>สินค้า</th><th class="num">คงเหลือ</th><th class="num">ขาย 30 วัน</th>
      <th class="num">จำนวนซื้อ</th><th class="num">ราคา/หน่วย</th><th class="num">ทุน/ชิ้น</th><th class="num">รวม</th>
      <th>ราคาผู้ขายอื่น (ต่อชิ้น)</th><th class="c" style="width:34px">✓</th>
    </tr></thead>
    <tbody>${g.lines.map(line).join('')}
    </tbody>
    <tfoot><tr><td colspan="7" class="num">รวม ${g.lines.length} รายการ${g.known ? '' : ' (ราคาประมาณจากทุนเฉลี่ย)'}</td><td class="num">${money(sum(g.lines))}</td><td colspan="2"></td></tr></tfoot>
  </table>
  ${groups.length > 1 && i === last ? `<div class="grand">รวมทุกผู้ขาย ${groups.length} ราย ${items} รายการ ประมาณ ${money(grand)} บาท</div>` : ''}
  ${splitPages || i === last ? signs : ''}
  </section>`;

    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>ใบรายการซื้อสินค้า</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @font-face { font-family: 'THSarabun'; font-weight: 400; src: local('TH Sarabun New'), local('THSarabunNew'), local('TH SarabunPSK'), local('THSarabunPSK'); }
  @font-face { font-family: 'THSarabun'; font-weight: 700; src: local('TH Sarabun New Bold'), local('THSarabunNew-Bold'), local('TH SarabunPSK Bold'), local('THSarabunPSK-Bold'); }
  @page { size: A4; margin: 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'THSarabun', 'TH Sarabun New', 'TH SarabunPSK', 'Sarabun', sans-serif; color: #111; background: #fff; font-size: 15pt; line-height: 1.15; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .page { page-break-before: always; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 10px; }
  h1 { font-size: 24pt; margin: 0; line-height: 1.1; }
  h2 { font-size: 17pt; margin: 16px 0 6px; page-break-after: avoid; }
  .sub { color: #444; font-size: 15pt; }
  .meta { text-align: right; font-size: 15pt; }
  .box { border: 1px solid #999; border-radius: 6px; padding: 6px 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 0 24px; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 14pt; }
  th, td { border: 1px solid #999; padding: 2px 5px; vertical-align: top; }
  th { background: #eee; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  tfoot td { font-weight: 700; }
  .num { text-align: right; white-space: nowrap; }
  .c { text-align: center; white-space: nowrap; }
  .small { font-size: 12pt; color: #444; }
  .tick { display: inline-block; width: 14px; height: 14px; border: 1.5px solid #111; margin-top: 3px; }
  .grand { margin-top: 10px; text-align: right; font-weight: 700; font-size: 17pt; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 36px; text-align: center; page-break-inside: avoid; }
  .sign .line { border-top: 1px dotted #111; margin: 0 20px 2px; padding-top: 2px; }
  .foot { margin-top: 16px; font-size: 12pt; color: #777; text-align: right; }
</style></head><body>
${groups.map(section).join('')}
</body></html>`;
    printHtml(html);
}

const LEDGER_CODE = { open: 'ยกมา', sale: 'ขาย', fee: 'ค่าฝาก', listing_fee: 'ค่าทำข้อมูล', listing_fee_refund: 'คืนค่าข้อมูล', withdrawal: 'เบิกเงิน', hold_release: 'รับเงินที่พัก' };

/** dd/mm/yy in the Buddhist year, like a bank passbook line. */
function shortDate(s) {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${String(Number(m[1]) + 543).slice(-2)}` : '';
}

/**
 * Prints a consignor's ledger as a bank-style passbook (สมุดคู่ฝาก): account box on top,
 * then one compact numbered line per entry — date, code, withdrawal, deposit, balance.
 */
export function printPassbook(consignor, entries, balance) {
    const totalIn = entries.reduce((s, e) => s + Number(e.amount_in), 0);
    const totalOut = entries.reduce((s, e) => s + Number(e.amount_out), 0);
    const amt = (v) => (Number(v) ? money(v) : '');

    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>สมุดคู่ฝาก ${escapeHtml(consignor.code)} ${escapeHtml(consignor.name)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @page { size: A4; margin: 12mm 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Tahoma', sans-serif; color: #111; background: #fff; font-size: 13px; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .book { border: 2px solid #1d3f8f; border-radius: 10px; overflow: hidden; margin-bottom: 12px; }
  .book-head { background: #1d3f8f; color: #fff; padding: 8px 14px; display: flex; justify-content: space-between; align-items: center;
    -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .book-head h1 { font-size: 19px; margin: 0; letter-spacing: .5px; }
  .book-head span { font-size: 12px; opacity: .9; }
  .acct { display: grid; grid-template-columns: 1.4fr 1fr 1fr; gap: 6px 18px; padding: 10px 14px; }
  .acct small { display: block; color: #666; font-size: 11px; }
  .acct b { font-size: 15px; }
  .acct .no { font-family: ui-monospace, 'Consolas', monospace; font-size: 17px; letter-spacing: 1px; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  thead th { border-top: 2px solid #1d3f8f; border-bottom: 2px solid #1d3f8f; padding: 6px 6px; font-size: 12px; font-weight: 700; color: #1d3f8f; }
  td { padding: 5px 6px; border-bottom: 1px dotted #9aa6c4; white-space: nowrap; vertical-align: top; }
  tbody tr:nth-child(even) td { background: #f3f6fc; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  tr { page-break-inside: avoid; }
  .n { text-align: right; color: #666; width: 30px; }
  .d { width: 72px; font-family: ui-monospace, 'Consolas', monospace; }
  .code { width: 82px; font-weight: 600; }
  .desc { white-space: normal; color: #444; font-size: 11.5px; }
  .ref { font-family: ui-monospace, 'Consolas', monospace; font-size: 10.5px; color: #777; }
  .num { text-align: right; width: 92px; font-family: ui-monospace, 'Consolas', monospace; font-size: 13px; }
  .out { color: #b42318; }
  .bal { font-weight: 700; }
  tfoot td { border-top: 2px solid #1d3f8f; border-bottom: 0; font-weight: 700; padding-top: 7px; background: none; }
  .legend { margin-top: 10px; font-size: 11px; color: #666; }
  .foot { margin-top: 18px; display: flex; justify-content: space-between; font-size: 11px; color: #777; }
  .sign { margin-top: 36px; width: 260px; margin-left: auto; text-align: center; font-size: 12.5px; }
  .sign .line { border-top: 1px dotted #111; padding-top: 4px; }
</style></head><body>
  <div class="book">
    <div class="book-head"><h1>สมุดคู่ฝาก · ร้านค้าสหการ</h1><span>ระบบบริหารบัญชี</span></div>
    <div class="acct">
      <div><small>ชื่อบัญชี</small><b>${escapeHtml(consignor.name)}</b></div>
      <div><small>เลขที่บัญชี (รหัสผู้ฝาก)</small><span class="no">${escapeHtml(consignor.code)}</span></div>
      <div><small>ยอดคงเหลือที่เบิกได้</small><b>฿ ${money(balance)}</b></div>
      <div><small>ประเภท</small>${escapeHtml(consignor.type || '-')}</div>
      <div><small>ช่องทางรับเงิน</small>${escapeHtml(consignor.pay_channel || '-')}</div>
      <div><small>ข้อมูล ณ วันที่</small>${escapeHtml(fmtNow({ dateStyle: 'medium' }))}</div>
    </div>
  </div>
  <table>
    <thead><tr>
      <th class="n">ที่</th><th class="d" style="text-align:left">วันที่</th><th class="code" style="text-align:left">รายการ</th>
      <th style="text-align:left">รายละเอียด</th>
      <th class="num">ถอน / จ่าย</th><th class="num">ฝาก / รับ</th><th class="num">คงเหลือ</th>
    </tr></thead>
    <tbody>${entries.map((e, i) => `
      <tr>
        <td class="n">${i + 1}</td>
        <td class="d">${shortDate(e.entry_date || e.created_at)}</td>
        <td class="code">${escapeHtml(LEDGER_CODE[e.type] || e.type)}</td>
        <td class="desc">${escapeHtml(e.description)}<div class="ref">${escapeHtml(e.ref_no)}</div></td>
        <td class="num out">${amt(e.amount_out)}</td>
        <td class="num">${amt(e.amount_in)}</td>
        <td class="num bal">${money(e.balance_after)}</td>
      </tr>`).join('')}
    </tbody>
    <tfoot><tr>
      <td colspan="4">รวม ${entries.length} รายการ</td>
      <td class="num out">${money(totalOut)}</td><td class="num">${money(totalIn)}</td><td class="num">${money(balance)}</td>
    </tr></tfoot>
  </table>
  <div class="legend">ขาย = รายรับจากสินค้าที่ขายได้ · ค่าฝาก = ค่าฝากขายที่ร้านหัก · ค่าทำข้อมูล / คืนค่าข้อมูล = ค่าทำข้อมูลสินค้าใหม่และการคืนเมื่อขายได้ตามเกณฑ์ · เบิกเงิน = รับเงินออกจากบัญชี</div>
  <div class="sign"><div class="line">(.................................................)</div>เจ้าหน้าที่ร้าน</div>
  <div class="foot"><span>${escapeHtml(consignor.code)} · ${escapeHtml(consignor.name)}</span><span>พิมพ์เมื่อ ${escapeHtml(fmtNow())}</span></div>
</body></html>`;

    printHtml(html);
}

/**
 * Prints a report on its own A4 page: title, period and print time on top, then the
 * report body (tables already rendered by the reports page). Wide tables go landscape.
 */
export function printReport({ title, period, body, landscape = false }) {
    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 10mm; }
  :root { color-scheme: light; --text: #111; --muted: #555; --border: #bbb; --soft: #eef2fa; --ok: #0f7a44; --bad: #b42318; --surface2: #f1f3f7; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Tahoma', sans-serif; color: #111; background: #fff; font-size: 11.5px; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 10px; }
  h1 { font-size: 18px; margin: 0; }
  .sub { color: #444; font-size: 12px; }
  .meta { text-align: right; font-size: 11px; color: #444; }
  .muted { color: var(--muted); }
  .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 10px; }
  .kpi { border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; }
  .kpi .lbl { font-size: 10.5px; color: var(--muted); }
  .kpi .val { font-size: 15px; font-weight: 700; }
  .kpi .sub { font-size: 10px; }
  table { width: 100%; max-width: none !important; border-collapse: collapse; }
  th, td { border: 1px solid var(--border); padding: 3px 5px; vertical-align: top; text-align: left; }
  thead th { background: #eee; font-weight: 600; font-size: 10.5px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  tfoot td { font-weight: 700; background: #f6f6f6; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .note { margin-top: 8px; font-size: 10.5px; color: #555; }
  .link-btn[data-src] { display: none; }
  .link-btn[data-drill] { border: 0; background: none; padding: 0; font: inherit; color: inherit; }
  .st-note { font-size: 10px; color: #555; }
  .foot { margin-top: 12px; font-size: 10px; color: #777; text-align: right; }
</style></head><body>
  <div class="head">
    <div><h1>${escapeHtml(title)}</h1><div class="sub">ร้านค้าสหการ · ${escapeHtml(period)}</div></div>
    <div class="meta">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
  </div>
  ${body}
</body></html>`;
    printHtml(html);
}

/** An amount in Thai words: 1437.22 → หนึ่งพันสี่ร้อยสามสิบเจ็ดบาทยี่สิบสองสตางค์ */
export function bahtText(amount) {
    const DIGIT = ['', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
    const PLACE = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน'];
    const read = (n) => {
        if (n >= 1e6) return `${read(Math.floor(n / 1e6))}ล้าน${n % 1e6 ? read(n % 1e6) : ''}`;
        const s = String(n);
        return [...s].map((ch, i) => {
            const d = Number(ch);
            const place = s.length - 1 - i;
            if (!d) return '';
            if (place === 0 && d === 1 && s.length > 1) return 'เอ็ด';
            if (place === 1 && d === 1) return 'สิบ';
            if (place === 1 && d === 2) return 'ยี่สิบ';
            return DIGIT[d] + PLACE[place];
        }).join('');
    };
    const satang = Math.round(Number(amount) * 100);
    const baht = Math.floor(satang / 100);
    const rest = satang % 100;
    return `${baht || !rest ? `${baht ? read(baht) : 'ศูนย์'}บาท` : ''}${rest ? `${read(rest)}สตางค์` : 'ถ้วน'}`;
}

/** Prints a claim (ใบเบิกเงิน) for purchases not paid from the drawer, on A4 with signature lines. */
export function printPurchaseVoucher(v) {
    const dots = '.................................................';
    const sign = (role, name) => `<div><div class="line">(${escapeHtml(name || dots)})</div>${role}<br>วันที่ ........../........../..........</div>`;
    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>ใบเบิกเงิน ${escapeHtml(v.doc_no)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @page { size: A4; margin: 14mm 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Tahoma', sans-serif; color: #111; background: #fff; font-size: 14px; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 12px; }
  h1 { font-size: 22px; margin: 0; }
  .sub { color: #444; font-size: 13px; }
  .meta { text-align: right; line-height: 1.6; }
  .void { border: 2px solid #b00; color: #b00; padding: 4px 10px; margin-bottom: 10px; }
  p { margin: 0 0 10px; line-height: 1.7; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #999; padding: 5px 7px; vertical-align: top; text-align: left; }
  th { background: #eee; font-weight: 600; }
  tr { page-break-inside: avoid; }
  .num { text-align: right; white-space: nowrap; }
  .c { text-align: center; white-space: nowrap; }
  .total td { font-weight: 700; background: #f6f6f6; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 44px 40px; margin-top: 50px; text-align: center; page-break-inside: avoid; }
  .sign .line { border-top: 1px dotted #111; margin: 0 20px 4px; padding-top: 4px; }
  .foot { margin-top: 24px; font-size: 11px; color: #777; text-align: right; }
</style></head><body>
  <div class="head">
    <div><h1>ใบเบิกเงิน</h1><div class="sub">ร้านค้าสหการ · ค่าซื้อสินค้าเข้าร้าน</div></div>
    <div class="meta">เลขที่ <b>${escapeHtml(v.doc_no)}</b><br>วันที่ ${escapeHtml(fmtDate(v.voucher_date))}</div>
  </div>
  ${v.cancelled_at ? `<div class="void"><b>ยกเลิกแล้ว</b> · เหตุผล: ${escapeHtml(v.cancel_reason || '-')}</div>` : ''}
  <p>ข้าพเจ้า <b>${escapeHtml(v.payee_name)}</b> ขอเบิกเงินค่าซื้อสินค้าเข้าร้านซึ่งไม่ได้ใช้เงินในลิ้นชัก ตามรายการต่อไปนี้</p>
  <table>
    <thead><tr><th class="c">ที่</th><th>เลขที่ใบซื้อ</th><th>วันที่ใบเสร็จ</th><th>ร้าน/ผู้ขาย</th><th>เลขที่ใบเสร็จ</th><th class="num">จำนวนเงิน (บาท)</th></tr></thead>
    <tbody>${v.items.map((it, i) => `<tr>
      <td class="c">${i + 1}</td><td style="white-space:nowrap">${escapeHtml(it.doc_no)}</td>
      <td style="white-space:nowrap">${it.receipt_date ? escapeHtml(fmtDate(it.receipt_date)) : '-'}</td>
      <td>${escapeHtml(it.supplier_name || '-')}</td><td>${escapeHtml(it.receipt_no || '-')}</td>
      <td class="num">${money(it.amount)}</td></tr>`).join('')}
      <tr class="total"><td colspan="5">รวม ${v.items.length} ใบ (${bahtText(v.total)})</td><td class="num">${money(v.total)}</td></tr>
    </tbody>
  </table>
  ${v.note ? `<p style="margin-top:10px">หมายเหตุ: ${escapeHtml(v.note)}</p>` : ''}
  <div class="sign">
    ${sign('ผู้เบิกเงิน', v.payee_name)}${sign('ผู้อนุมัติ')}${sign('ผู้จ่ายเงิน')}${sign('ผู้รับเงิน')}
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
</body></html>`;
    printHtml(html);
}

/** Prints a wage voucher (ใบสำคัญจ่ายค่าแรง) for the employee to sign for the money. */
export function printWageSlip(w, types = {}, methods = {}) {
    const unit = { day: 'วัน', hour: 'ชั่วโมง' }[w.wage_type] || '';
    const period = w.period_from ? `${fmtDate(w.period_from)}${w.period_to && w.period_to !== w.period_from ? ` – ${fmtDate(w.period_to)}` : ''}` : '-';
    const detail = w.units !== null && w.rate !== null ? `${Number(w.units)} ${unit} × ${money(w.rate)} บาท` : (types[w.wage_type] || '');
    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>ใบสำคัญจ่ายค่าแรง ${escapeHtml(w.doc_no)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @page { size: A5 landscape; margin: 10mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Tahoma', sans-serif; color: #111; background: #fff; font-size: 14px; margin: 0; padding: 4mm; }
  @media print { body { padding: 0; } }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 12px; }
  h1 { font-size: 20px; margin: 0; }
  .sub { color: #444; font-size: 13px; }
  .meta { text-align: right; font-size: 13px; line-height: 1.6; }
  .void { border: 2px solid #b00; color: #b00; padding: 4px 10px; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #999; padding: 6px 8px; vertical-align: top; text-align: left; }
  th { background: #eee; width: 30%; font-weight: 600; }
  .amount { font-size: 20px; font-weight: 700; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 40px; text-align: center; }
  .sign .line { border-top: 1px dotted #111; margin: 0 20px 4px; padding-top: 4px; }
  .foot { margin-top: 14px; font-size: 11px; color: #777; text-align: right; }
</style></head><body>
  <div class="head">
    <div><h1>ใบสำคัญจ่ายค่าแรง</h1><div class="sub">ร้านค้าสหการ</div></div>
    <div class="meta">เลขที่ <b>${escapeHtml(w.doc_no)}</b><br>วันที่จ่าย ${escapeHtml(fmtDate(w.pay_date))}</div>
  </div>
  ${w.cancelled_at ? `<div class="void"><b>ยกเลิกแล้ว</b> · เหตุผล: ${escapeHtml(w.cancel_reason || '-')}</div>` : ''}
  <table>
    <tr><th>ผู้รับเงิน</th><td>${escapeHtml(w.employee_name || '-')}</td></tr>
    <tr><th>ช่วงวันที่ทำงาน</th><td>${escapeHtml(period)}</td></tr>
    <tr><th>รายละเอียด</th><td>ค่าแรง${escapeHtml(types[w.wage_type] || '')} · ${escapeHtml(detail)}${w.note ? `<br>${escapeHtml(w.note)}` : ''}</td></tr>
    <tr><th>วิธีจ่าย</th><td>${escapeHtml(methods[w.method] || w.method)}${w.drawer_date ? ' (จากเงินในลิ้นชัก)' : ''}</td></tr>
    <tr><th>จำนวนเงิน</th><td class="amount">฿ ${money(w.amount)}</td></tr>
  </table>
  <div class="sign">
    <div><div class="line">(${escapeHtml(w.employee_name || '.................................................')})</div>ผู้รับเงิน</div>
    <div><div class="line">(${escapeHtml(w.created_by_name || '.................................................')})</div>ผู้จ่ายเงิน</div>
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
</body></html>`;

    printHtml(html);
}

/** Prints a standalone HTML document through a hidden iframe (no pop-up window to block). */
const CLOSING_PAY = { cash: 'เงินสด', promptpay: 'พร้อมเพย์', bank_transfer: 'โอนธนาคาร', hold: 'พักในบัญชีเพื่อผู้ฝากขาย' };

/**
 * Prints the end-of-day account summary (รายงานสรุปบัญชีประจำวัน) as a plain accounting
 * sheet on one A4 page in TH Sarabun New (else the Sarabun web font), shrunk to fit.
 * r: the day's report (figures, accounts, wages, payouts, purchases, closing, on_duty);
 * send: what was / is being handed over {cash_sent, expected_send, float_kept, sent_to, receipt_no, note, actual}.
 */
export function printClosingReport(r, { weekday, status, send }) {
    const f = r.figures;
    const dr = f.drawer;
    const c = r.closing;
    const ex = r.expenses;
    const n = (v) => money(v);
    const row = (label, v, cls = '') => `<tr class="${cls}"><td>${label}</td><td class="num">${v}</td></tr>`;
    // A difference said in words: "ขาด 143.00" / "เกิน 20.00" / "ตรงกัน".
    const os = (v) => (v === null || v === undefined ? '-' : Math.abs(v) < 0.005 ? 'ตรงกัน' : `${v < 0 ? 'ขาด' : 'เกิน'} ${money(Math.abs(v))}`);
    const none = (text) => `<tr><td colspan="2" class="muted">${text}</td></tr>`;
    const head = (text) => `<tr class="head"><td colspan="2">${text}</td></tr>`;
    const box = (title, body) => `<div class="box"><div class="box-h">${title}</div><table class="led"><tbody>${body}</tbody></table></div>`;

    // 1. Cash in the drawer.
    // The opening as it happened: the change from the day before + after-hours cash sales = what should be there; the count; the difference.
    const before = dr?.cash_before_open || 0;
    const prev = dr?.prev_float;
    const shouldOpen = prev ? prev.amount + before : null;
    const drawer = box('1. เงินในลิ้นชัก', dr ? `
        ${row(`1) ยอดเงินที่เตรียมไว้ทอนจากวันก่อนหน้า${prev ? ` (สรุปบัญชีวันที่ ${escapeHtml(fmtDate(prev.date))})` : ''}`, prev ? n(prev.amount) : '-')}
        ${row('2) บวก ยอดขายล่วงเวลาที่เป็นเงินสด (ก่อนนับเงินเปิดร้าน)', n(before))}
        ${shouldOpen !== null ? row('3) ยอดเงินที่ควรมีในลิ้นชักตอนเปิดร้าน', n(shouldOpen), 'sub') : ''}
        ${row(dr.opening_adjust ? `4) ยอดเงินที่นับได้ตอนเปิดร้าน (ผู้สรุปบัญชีแก้จาก ${n(dr.opening_counted + before)}: ${escapeHtml(dr.opening_adjust.reason || '-')})` : '4) ยอดเงินที่นับได้ตอนเปิดร้าน', n(dr.opening_cash + before))}
        ${shouldOpen !== null ? row('5) ส่วนต่างตอนเปิดร้าน', os(Math.round((dr.opening_cash + before - shouldOpen) * 100) / 100)) : ''}
        ${row('บวก ยอดขายเงินสดหลังเปิดร้าน', n(f.cash_sales - before))}
        ${row('1.1 เงินก่อนปิดร้าน', n(dr.opening_cash + f.cash_sales), 'sub')}
        ${row('1.2 หัก ค่าซื้อสินค้าที่ใช้เงินในลิ้นชัก (ข้อ 3.3)', n(f.purchase_out))}
        ${row('ยอดเงินที่ควรมีในลิ้นชัก', n(dr.should_have), 'sub')}
        ${dr.counted_cash !== null
            ? `${row(dr.counted_adjust ? `1.3 ยอดเงินที่มีในลิ้นชัก (ผู้สรุปบัญชี${dr.counted_staff !== null ? `แก้จาก ${n(dr.counted_staff)}` : 'ระบุ'}: ${escapeHtml(dr.counted_adjust.reason || '-')})` : '1.3 ยอดเงินที่มีในลิ้นชัก (นับจริง)', n(dr.counted_cash), 'total')}
               ${Math.abs(dr.counted_cash - dr.should_have) >= 0.005 ? row('ส่วนต่าง', os(dr.counted_cash - dr.should_have)) : ''}`
            : row('1.3 ยอดเงินที่มีในลิ้นชัก (นับจริง)', 'ยังไม่ได้นับ')}
        ${dr.counted_staff !== null ? `<tr><td colspan="2" class="muted">ปิดยอดลิ้นชักโดย ${escapeHtml(dr.closed_by_name || '-')} ${dr.closed_at ? escapeHtml(fmtDateTime(dr.closed_at)) : ''}</td></tr>` : ''}`
        : none('ไม่ได้ระบุเงินในลิ้นชัก'));

    // 2. Transfers.
    const actual = (a) => {
        const v = send.actual?.[a.method];
        return v === undefined || v === null || v === '' ? null : Number(v);
    };
    const bank = box('2. เงินโอน', r.accounts.length ? r.accounts.map((a) => {
        const got = actual(a);
        return `${head(escapeHtml(a.label))}
            ${row('ยอดขายที่เป็นเงินโอน', n(a.expected))}
            ${row('ยอดเงินโอนที่ธนาคารแจ้ง', got === null ? 'ยังไม่ได้ตรวจ' : n(got), 'total')}
            ${got !== null && Math.abs(got - a.expected) >= 0.005 ? row('ส่วนต่าง', os(got - a.expected)) : ''}`;
    }).join('') : none('ไม่ได้เปิดรับชำระด้วยการโอน / QR-Code / บัตร'));

    // 3. Expenses.
    const wages = r.wages.rows.length ? `
        ${r.wages.rows.map((w) => row(`${escapeHtml(w.employee_name || '-')} <span class="muted">${escapeHtml(w.doc_no)} · ${w.drawer_date === f.date ? 'จากลิ้นชัก' : w.method === 'cash' ? 'เงินสด (ไม่ใช้เงินลิ้นชัก)' : 'โอน'}</span>`, n(w.amount))).join('')}
        ${row('รวม', n(r.wages.total), 'sub')}` : none('ไม่มีการจ่ายค่าแรง');
    const payouts = r.payouts.rows.length ? `
        ${r.payouts.rows.map((w) => row(`${escapeHtml(w.consignor_code)} ${escapeHtml(w.consignor_name)} <span class="muted">${escapeHtml(w.doc_no)} · ${CLOSING_PAY[w.method] || w.method}${w.method === 'hold' ? ' จากลิ้นชัก' : w.method === 'cash' ? (w.from_drawer ? ' จากลิ้นชัก' : ' (ไม่ใช้เงินลิ้นชัก)') : ''}</span>`, n(w.amount))).join('')}
        ${row('รวม', n(r.payouts.total), 'sub')}` : none('ไม่มีการจ่ายเงินผู้ฝากขาย');
    const purchases = r.purchases.rows.length ? `
        ${r.purchases.rows.map((p) => row(`${escapeHtml(p.supplier_name || '-')} <span class="muted">${escapeHtml(p.doc_no)}${p.receipt_no ? ` · ใบเสร็จ ${escapeHtml(p.receipt_no)}` : ''} · ${p.from_drawer ? 'จากลิ้นชัก' : 'ไม่ใช้เงินลิ้นชัก'}</span>`, n(p.total))).join('')}
        ${row(`รวม${ex.other_purchases ? ` (ใช้เงินในลิ้นชัก ${n(r.purchases.from_drawer)})` : ''}`, n(r.purchases.total), 'sub')}` : none('ไม่มีการซื้อสินค้าเข้าร้าน');
    const expenses = `<div class="box"><div class="box-h">3. ค่าใช้จ่าย</div>
        <div class="cols">
          <table class="led"><tbody>${head('3.1 การจ่ายค่าแรง')}${wages}${head('3.3 ค่าซื้อสินค้าเข้าร้าน')}${purchases}</tbody></table>
          <table class="led"><tbody>${head('3.2 ค่าสินค้าฝากขาย')}${payouts}</tbody></table>
        </div>
        <table class="led" style="margin-top:2px;border-top:1px solid #000"><tbody>
          ${row('3.4 ค่าใช้จ่ายทั้งหมดที่นำออกจากลิ้นชัก', n(ex.drawer_total), 'total')}
          ${row('&nbsp;&nbsp;3.4.1 จ่ายระหว่างวัน ก่อนนับปิดยอด (ค่าซื้อสินค้า) — หักแล้วในข้อ 1.2', n(ex.drawer_before))}
          ${row('&nbsp;&nbsp;3.4.2 จ่ายหลังนับปิดยอด (ค่าแรง + ค่าสินค้าฝากขาย) — หักในข้อ 4.1', n(ex.drawer_after))}
          ${row(`3.5 ค่าใช้จ่ายที่ไม่ได้ใช้เงินจากลิ้นชัก${ex.other_total ? ` <span class="muted">(${[
              ex.other_wages ? `ค่าแรง ${n(ex.other_wages)}` : '', ex.other_payouts ? `ฝากขาย ${n(ex.other_payouts)}` : '', ex.other_purchases ? `ซื้อสินค้า ${n(ex.other_purchases)}` : '',
          ].filter(Boolean).join(' · ')})</span>` : ''}`, n(ex.other_total))}
        </tbody></table></div>`;

    // 4. Summary.
    const sent = send.cash_sent !== undefined && send.cash_sent !== null && send.cash_sent !== '';
    const summary = box('4. สรุป', `
        ${dr ? `
          ${row('เงินก่อนปิดร้าน (ข้อ 1.1)', n(dr.opening_cash + f.cash_sales))}
          ${row('หัก ค่าซื้อสินค้าเข้าร้านที่ใช้เงินในลิ้นชัก (ข้อ 3.3 / 3.4.1)', n(f.purchase_out))}
          ${r.purchases.rows.filter((p) => p.from_drawer).map((p) => row(`<span class="muted">&nbsp;&nbsp;• ${escapeHtml(p.supplier_name || '-')} ${escapeHtml(p.doc_no)}</span>`, n(p.total))).join('')}
          ${row('ยอดเงินที่ควรมีในลิ้นชัก', n(dr.should_have))}
          ${row(`เงินในลิ้นชัก (ข้อ 1.3)${dr.counted_cash === null ? ' — ยังไม่ได้นับ ใช้ยอดที่ควรมี' : ''}`, n(dr.counted_cash ?? dr.should_have))}
          ${dr.counted_cash !== null && Math.abs(dr.counted_cash - dr.should_have) >= 0.005 ? row('&nbsp;&nbsp;ส่วนต่างจากยอดที่ควรมี (ดูข้อ 5)', os(dr.counted_cash - dr.should_have)) : ''}
          ${row('หัก ค่าใช้จ่ายหลังนับปิดยอด (ข้อ 3.4.2)', n(ex.drawer_after))}
          ${row('4.1 เงินสดคงเหลือ', n(dr.after_pay), 'sub')}
          ${row('4.2 เก็บไว้ในลิ้นชักเป็นเงินทอนวันถัดไป', n(send.float_kept ?? f.float_kept))}` : ''}
        ${row(`4.3 เงินที่นำส่งวิทยาลัยฯ ผ่าน${escapeHtml(send.sent_to || '..........................')}`, n(send.expected_send), 'total')}
        ${row('เงินสดที่ส่งจริง', sent ? n(send.cash_sent) : '..........................')}
        ${sent && Math.abs(Number(send.cash_sent) - send.expected_send) >= 0.005 ? row('ส่งต่างจากยอดที่ควรส่ง', os(Number(send.cash_sent) - send.expected_send)) : ''}
        ${row('เลขที่ใบเสร็จ / ใบรับเงิน', escapeHtml(send.receipt_no || '..........................'))}
        ${send.note ? `<tr><td colspan="2">หมายเหตุ: ${escapeHtml(send.note)}</td></tr>` : ''}`);

    // 5. Over / short.
    const cd = send.cash_diff ?? null;
    const td = send.transfer_diff ?? null;
    const overShort = box('5. เงินขาด / เกิน', `
        ${row('เงินสด (ข้อ 1.3 เทียบยอดที่ควรมี)', dr ? os(cd) : '-')}
        ${row('เงินโอน (ข้อ 2 เทียบยอดขาย)', r.accounts.length ? os(td) : '-')}
        ${row('รวม', cd === null && td === null ? '-' : os((cd || 0) + (td || 0)), 'total')}
        <tr><td colspan="2" style="padding-top:3px">คำอธิบาย: ${send.over_short_note ? escapeHtml(send.over_short_note) : (Math.abs(cd || 0) >= 0.005 || Math.abs(td || 0) >= 0.005 ? '..................................................' : '-')}</td></tr>`);

    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>รายงานสรุปบัญชีประจำวัน ${escapeHtml(fmtDate(f.date))}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;700&display=swap" rel="stylesheet">
<style>
  @font-face { font-family: 'THSarabun'; font-weight: 400; src: local('TH Sarabun New'), local('THSarabunNew'), local('TH SarabunPSK'), local('THSarabunPSK'); }
  @font-face { font-family: 'THSarabun'; font-weight: 700; src: local('TH Sarabun New Bold'), local('THSarabunNew-Bold'), local('TH SarabunPSK Bold'), local('THSarabunPSK-Bold'); }
  @page { size: A4 portrait; margin: 10mm 12mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: 'THSarabun', 'TH Sarabun New', 'TH SarabunPSK', 'Sarabun', sans-serif; color: #000; background: #fff;
         font-size: 14pt; line-height: 1.1; margin: 0; width: 186mm; }
  .head { text-align: center; margin-bottom: 4px; }
  .head h1 { font-size: 18pt; margin: 0; }
  .head div { font-size: 14pt; }
  .info { display: flex; justify-content: space-between; border-top: 1.5px solid #000; border-bottom: 1.5px solid #000; padding: 1px 0; margin-bottom: 6px; }
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0 4mm; align-items: stretch; margin-bottom: 3mm; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 0 5mm; align-items: start; }
  .box { border: 1.2px solid #000; border-radius: 2mm; padding: 1.5mm 2.5mm 2mm; margin-bottom: 3mm; break-inside: avoid; }
  .row2 .box { margin-bottom: 0; }
  .box-h { font-weight: 700; font-size: 15pt; border-bottom: 1px solid #000; margin-bottom: 1mm; }
  .led { width: 100%; border-collapse: collapse; }
  .led td { padding: 0; vertical-align: top; }
  .led td.num { text-align: right; white-space: nowrap; padding-left: 8px; font-variant-numeric: tabular-nums; width: 1%; }
  .led tr.head td { font-weight: 700; padding-top: 2px; text-decoration: underline; text-align: left; }
  .led tr.sub td { font-weight: 700; }
  .led tr.sub td.num { border-top: 1px solid #000; }
  .led tr.total td { font-weight: 700; }
  .led tr.total td.num { border-top: 1px solid #000; border-bottom: 3px double #000; }
  .muted { color: #444; font-size: 12pt; }
  .sign { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6mm; margin-top: 12mm; text-align: center; }
  .sign .line { border-top: 1px dotted #000; margin: 0 4mm 1px; padding-top: 1px; }
  .foot { margin-top: 4mm; font-size: 11pt; color: #444; text-align: right; }
</style></head><body>
  <div class="head"><h1>รายงานสรุปบัญชีประจำวัน</h1><div>ร้านค้าสหการ</div></div>
  <div class="info">
    <span>วัน${escapeHtml(weekday)}ที่ ${escapeHtml(fmtDate(f.date))}</span>
    <span>ยอดขายรวม ${n(f.total_sales)} (${f.sales_count} บิล)</span>
    <span>ผู้มีเวรสรุปบัญชี: ${escapeHtml(r.on_duty.map((p) => p.full_name).join(', ') || '-')}</span>
    <span>สถานะ: ${escapeHtml(status)}</span>
  </div>
  <div class="row2">${drawer}${bank}</div>
  ${expenses}
  <div class="row2">${summary}${overShort}</div>
  <div class="sign">
    <div><div class="line">(${escapeHtml(c?.closer_name || '.......................................')})</div>ผู้สรุปบัญชี</div>
    <div><div class="line">(.......................................)</div>ผู้รับเงิน (${escapeHtml(send.sent_to || 'วิทยาลัย')})</div>
    <div><div class="line">(${escapeHtml(c?.verified_by_name || '.......................................')})</div>ผู้ตรวจสอบ</div>
  </div>
  <div class="foot">พิมพ์เมื่อ ${escapeHtml(fmtNow())}</div>
</body></html>`;

    printHtml(html, { fitPage: true });
}

/**
 * Prints a paper stock-count sheet (ใบตรวจนับสินค้า) on A4, two lists side by side to fit twice as
 * many products on a sheet: order no., product name with its piece barcode below, a blank box for
 * the counted quantity and one for notes. Numbers run down the left list, then the right, then on
 * to the next page. The monthly count has no fixed day (it falls on a day the shop is closed, before
 * or after month end), so the count date (default: the day printed) and the month it is for are
 * chosen when printing. Every page has the title with the count date on top and the counter /
 * checker sign-off at the bottom, with their names when given, else blank lines.
 * Rows differ in height (long names wrap), so a script in the printed page fills each page by
 * measuring: once at once, again when the fonts have loaded (before printHtml prints).
 * items: [{ name, barcode, stock, counted? }]. showStock adds a column with the stock in the system.
 * showCounted fills in the number counted on rows already counted in the system since countedFrom
 * (counted: { qty, pending }); a count still waiting for a manager is noted as such.
 */
export function printCountSheet({ items, countDate, month, scope = '', counter = '', checker = '', showStock = false, showCounted = false, countedFrom = '' }) {
    const thDate = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' });
    const thMonth = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString('th-TH', { month: 'long', year: 'numeric' });
    const title = `ใบตรวจนับสินค้า${month ? ` ประจำเดือน${thMonth(month)}` : ''}`;
    const dateText = countDate ? thDate(countDate) : '........../........../..........';
    const sign = (role, name) => `<div class="who">
        <div>ลงชื่อ ............................................... ${role}</div>
        <div>(${name ? escapeHtml(name) : '...............................................'})</div>
        <div>วันที่ ${escapeHtml(dateText)}</div></div>`;
    const done = showCounted ? items.filter((p) => p.counted).length : 0;
    const legend = showCounted ? `<div class="sub">แถวสีเทา = นับแล้วในระบบ${countedFrom ? `ตั้งแต่ ${escapeHtml(thDate(countedFrom))}` : ''} ${done.toLocaleString('th-TH')} รายการ · ยังไม่ได้นับ ${(items.length - done).toLocaleString('th-TH')} รายการ</div>` : '';
    const head = `<div class="head">
        <div><h1>${escapeHtml(title)}</h1><div class="sub">ร้านค้าสหการ${scope ? ` · ${escapeHtml(scope)}` : ''} · รวม ${items.length.toLocaleString('th-TH')} รายการ</div>${legend}</div>
        <div class="meta">วันที่ตรวจนับ<br><b>${escapeHtml(dateText)}</b></div></div>`;
    const foot = `<div class="foot"><div class="sign">${sign('ผู้นับ', counter)}${sign('ผู้ตรวจสอบ', checker)}</div>
        <div class="printed"><span data-pageno></span><span>พิมพ์เมื่อ ${escapeHtml(fmtNow())}</span></div></div>`;
    // With the stock column the remark box gives up some width, so the name keeps enough.
    const list = `<table class="list"><colgroup><col style="width:8mm"><col>${showStock ? '<col style="width:13mm">' : ''}<col style="width:15mm"><col style="width:${showStock ? 14 : 17}mm"></colgroup>
        <thead><tr><th>ที่</th><th>ชื่อสินค้า / รหัสบาร์โค้ด</th>${showStock ? '<th>คงเหลือ<br>ในระบบ</th>' : ''}<th>จำนวน<br>ที่นับได้</th><th>หมายเหตุ</th></tr></thead><tbody></tbody></table>`;
    const page = `<section class="page">${head}<div class="cols">${list}${list}</div>${foot}</section>`;
    // In the page's script: JSON with "<" escaped cannot close the script tag.
    // Per row: name, barcode, text of the quantity box, text of the remark box, counted, stock in the system.
    const data = JSON.stringify(items.map((p) => {
        const c = showCounted ? p.counted : null;
        return [String(p.name || ''), String(p.barcode || ''),
            c ? Number(c.qty).toLocaleString('th-TH') : '', c?.pending ? 'รอรับรอง' : '', c ? 1 : 0,
            showStock ? Number(p.stock || 0).toLocaleString('th-TH') : null];
    })).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<title>${escapeHtml(title)} ${escapeHtml(dateText)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
  @font-face { font-family: 'THSarabun'; font-weight: 400; src: local('TH Sarabun New'), local('THSarabunNew'), local('TH SarabunPSK'), local('THSarabunPSK'); }
  @font-face { font-family: 'THSarabun'; font-weight: 700; src: local('TH Sarabun New Bold'), local('THSarabunNew-Bold'), local('TH SarabunPSK Bold'), local('THSarabunPSK-Bold'); }
  @page { size: A4; margin: 10mm; }
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body { font-family: 'THSarabun', 'TH Sarabun New', 'TH SarabunPSK', 'Sarabun', sans-serif; color: #111; font-size: 14pt; line-height: 1.1; }
  /* One A4 sheet less the margins (a hair short, so rounding never spills onto an extra page). */
  .page { width: 190mm; height: 276mm; display: flex; flex-direction: column; overflow: hidden; page-break-after: always; break-after: page; }
  .page:last-child { page-break-after: auto; break-after: auto; }
  @media screen { body { background: #ddd; } .page { background: #fff; margin: 4mm auto; padding: 0; outline: 10mm solid #fff; } }
  .head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #111; padding-bottom: 4px; margin-bottom: 6px; flex: none; }
  h1 { font-size: 20pt; margin: 0; line-height: 1.1; }
  .sub { color: #444; font-size: 13pt; }
  .meta { text-align: right; font-size: 13pt; line-height: 1.15; }
  .meta b { font-size: 16pt; }
  .cols { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 4mm; align-items: start; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td { border: 1px solid #777; padding: 1px 3px; vertical-align: middle; }
  th { background: #eee; font-weight: 700; font-size: 12pt; line-height: 1; text-align: center; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  td { height: 8mm; font-size: 12pt; line-height: 1.1; overflow-wrap: anywhere; }
  td:first-child { text-align: center; font-size: 12pt; }
  tr.done td { background: #ececec; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  td.qty { text-align: center; font-weight: 700; font-size: 13pt; }
  td.stock { text-align: center; }
  td.note { font-size: 10pt; text-align: center; }
  .bc { font-family: ui-monospace, Consolas, monospace; font-size: 9pt; line-height: 1; color: #444; }
  .foot { flex: none; padding-top: 8px; }
  .sign { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; text-align: center; font-size: 13pt; line-height: 1.2; }
  .printed { margin-top: 4px; font-size: 10pt; color: #777; display: flex; justify-content: space-between; }
</style></head><body>
<template id="page">${page}</template>
<script>
(function () {
  var items = ${data};
  function esc(s) { return s.replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function layout() {
    var tpl = document.getElementById('page');
    Array.prototype.slice.call(document.querySelectorAll('.page')).forEach(function (p) { p.remove(); });
    var i = 0, pages = [];
    do {
      var pg = tpl.content.firstElementChild.cloneNode(true);
      document.body.appendChild(pg);
      pages.push(pg);
      var room = pg.querySelector('.cols').clientHeight;
      var bodies = pg.querySelectorAll('tbody');
      for (var side = 0; side < 2 && i < items.length; side++) {
        var table = bodies[side].parentNode, placed = 0;
        while (i < items.length) {
          var tr = document.createElement('tr');
          if (items[i][4]) tr.className = 'done';
          tr.innerHTML = '<td>' + (i + 1) + '</td><td>' + esc(items[i][0]) + (items[i][1] ? '<div class="bc">' + esc(items[i][1]) + '</div>' : '') + '</td>'
            + (items[i][5] === null ? '' : '<td class="stock">' + esc(items[i][5]) + '</td>')
            + '<td class="qty">' + esc(items[i][2]) + '</td><td class="note">' + esc(items[i][3]) + '</td>';
          bodies[side].appendChild(tr);
          // Always at least one row, so a name too long for a page still moves on.
          if (table.offsetHeight > room && placed > 0) { tr.remove(); break; }
          placed++; i++;
        }
      }
      // Nothing to count in the right list: leave it out rather than print an empty header.
      if (!bodies[1].children.length) bodies[1].parentNode.style.visibility = 'hidden';
    } while (i < items.length);
    pages.forEach(function (p, n) { p.querySelector('[data-pageno]').textContent = 'หน้า ' + (n + 1) + ' / ' + pages.length; });
  }
  layout();
  // Measured again in the real font, before printHtml (which waits for the fonts too) prints.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(layout);
})();
</script>
</body></html>`;
    printHtml(html);
}

function printHtml(html, { fitPage = false } = {}) {
    // Inside the mobile app the page goes to Android's print service (print or save as PDF).
    if (window.CoacApp?.printHtml) {
        window.CoacApp.printHtml(html, !!fitPage);
        return;
    }
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const win = frame.contentWindow;
    let done = false;
    const go = async () => {
        if (done) return;
        done = true;
        // Wait for the Thai web font (if it loads) so the print isn't in a fallback font.
        try { await Promise.race([win.document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]); } catch (e) { /* ignore */ }
        if (fitPage) {
            // Shrink to one A4 page: 297mm less the 10mm top and bottom margins, in CSS px.
            const page = (277 * 96) / 25.4;
            const body = win.document.body;
            const h = body.scrollHeight;
            if (h > page) body.style.zoom = String(Math.floor((page / h) * 0.98 * 1000) / 1000);
        }
        win.addEventListener('afterprint', () => frame.remove());
        setTimeout(() => frame.remove(), 120000);
        win.focus();
        win.print();
    };
    frame.onload = go;
    win.document.open();
    win.document.write(html);
    win.document.close();
    setTimeout(go, 2500); // onload may not fire for document.write in some browsers
}
