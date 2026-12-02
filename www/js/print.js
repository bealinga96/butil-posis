/* =====================================================================
   Printing & PDF
   - Bluetooth receipt printing: builds ESC/POS bytes and sends them straight to the paired
     thermal printer through the native BtPrinter plugin (auto-detected); RawBT is only a fallback.
   - PDF export: small built-in PDF writer (no external library, works offline).
   Everything here runs on demand; nothing is needed at start-up.
   ===================================================================== */

/* ---------- store details printed on every receipt ---------- */
const STORE_ADDR = 'South National Highway, Barangay Sta. Monica, Puerto Princesa City, Palawan';
function logoBm(w) {       // 1-bit logo raster, padded with white so it sits in the middle of the paper
  const big = w > 32, src = big ? LOGO.l : LOGO.s, wb = (big ? 576 : 384) / 8, sb = src.w / 8, pad = (wb - sb) >> 1, bin = atob(src.b), bytes = new Uint8Array(wb * src.h);
  for (let y = 0; y < src.h; y++) for (let x = 0; x < sb; x++) bytes[y * wb + pad + x] = bin.charCodeAt(y * sb + x);
  return { wb, h: src.h, bytes };
}

/* ---------- per-device printer settings ---------- */
const PrintCfg = {
  key: 'butil_printer_v1',
  def: { width: 32, header: 'Butil by Salt & Pepperr', sub: 'Your Premium Coffee Experience', addr: '', footer: 'Thank you! Please come again.', auto: true, cut: true },
  get() { try { const st = JSON.parse(localStorage.getItem(this.key) || '{}'), o = Object.assign({}, this.def, st); if (!st.a2) o.auto = true; return o; } catch (e) { return Object.assign({}, this.def); } },
  set(o) { try { o.a2 = 1; localStorage.setItem(this.key, JSON.stringify(o)); } catch (e) {} }
};

/* ---------- text helpers ---------- */
const ascii = s => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/₱/g, 'P').replace(/[–—−]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/×/g, 'x').replace(/…/g, '...').replace(/[•·]/g, '-')
  .replace(/[^\x20-\x7e]/g, '?');
const pn = n => Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const php = n => 'PHP ' + pn(n);
function wrapTxt(s, w) {
  const out = []; let line = '';
  String(s).split(/\s+/).filter(Boolean).forEach(word => {
    while (word.length > w) { if (line) { out.push(line); line = ''; } out.push(word.slice(0, w)); word = word.slice(w); }
    if (!line) line = word; else if ((line + ' ' + word).length <= w) line += ' ' + word; else { out.push(line); line = word; }
  });
  if (line) out.push(line);
  return out.length ? out : [''];
}
const lr = (a, b, w) => {      // left text + right text on one line of w characters
  a = String(a); b = String(b);
  const room = w - b.length - 1; if (a.length > room) a = a.slice(0, Math.max(room, 1));
  return a + ' '.repeat(Math.max(1, w - a.length - b.length)) + b;
};
function b64(bytes) {
  let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

/* ---------- receipt as text lines (used by the thermal printer AND the PDF) ---------- */
function receiptLines(s, w) {
  const c = PrintCfg.get(), L = [];
  const push = (t, o) => L.push(Object.assign({ s: ascii(t), al: 'l', b: false }, o || {}));
  const sep = () => push('-'.repeat(w));
  L.push({ s: '', al: 'c', b: false, logo: true, bm: logoBm(w) });                    // store logo (centered)
  wrapTxt(ascii(c.addr || STORE_ADDR), w).forEach(t => push(t, { al: 'c' }));          // store address (centered)
  sep();
  push('Cashier: ' + ascii(s.staff || '-'), { b: true });                              // cashier name, then the rest of the receipt
  push('Receipt: ' + s.receiptNo);
  push(fmtDT(s.date));
  push('Payment: ' + (s.payment || '-'));
  if (s.payRef) { push((s.payment === 'Card' ? 'Card: ' : 'Paid via: ') + ascii(s.payApp || '-')); push('Ref: ' + ascii(s.payRef)); push('Customer: ' + ascii(s.payName || '-')); }
  sep();
  s.items.forEach(i => {
    wrapTxt(ascii(i.name), w).forEach(t => push(t));
    push(lr('  ' + i.qty + ' x ' + pn(i.price), pn(i.price * i.qty), w));
  });
  sep();
  const d = +s.discountAmount || 0;
  if (d > 0) {
    push(lr('Subtotal', php(s.subtotal != null ? s.subtotal : s.total + d), w));
    push(lr('Discount (' + ascii(s.discountLabel || '') + ')', '-' + php(d), w));
    if (s.discountItem) wrapTxt('  on 1 x ' + ascii(s.discountItem), w).forEach(t => push(t));
  }
  push(lr('TOTAL', php(s.total), w), { b: true });
  if (s.payment === 'Cash' && s.tendered != null) { push(lr('Cash', php(s.tendered), w)); push(lr('Change', php(s.change), w)); }
  if (s.discountId4) {          // PWD / Senior Citizen: customer details + signature line
    sep();
    wrapTxt('Customer: ' + ascii(s.discountName || '-'), w).forEach(t => push(t));
    push('ID (last 4 digits): ' + ascii(s.discountId4));
    push(''); push('');
    push('_'.repeat(w));
    push('Customer Signature', { al: 'c' });
  }
  if (s.status === 'refunded') { sep(); push('*** REFUNDED ***', { al: 'c', b: true }); if (s.refundedAt) push(fmtDT(s.refundedAt), { al: 'c' }); }
  sep();
  if (c.footer) wrapTxt(ascii(c.footer), w).forEach(t => push(t, { al: 'c' }));
  push('');
  return L;
}

/* ---------- ESC/POS bytes ---------- */
function escpos(docs, cut) {      // docs: array of line-arrays, one printed slip each
  const out = [0x1b, 0x40];       // initialise
  const txt = s => { for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0x7f); };
  docs.forEach(L => {
    L.forEach(l => {
      if (l.logo && l.bm) {       // centered raster logo, sent in bands of 128 rows (GS v 0)
        const m = l.bm; out.push(0x1b, 0x61, 1);
        for (let y0 = 0; y0 < m.h; y0 += 128) {
          const hh = Math.min(128, m.h - y0);
          out.push(0x1d, 0x76, 0x30, 0, m.wb & 255, m.wb >> 8, hh & 255, hh >> 8);
          for (let i = y0 * m.wb; i < (y0 + hh) * m.wb; i++) out.push(m.bytes[i]);
        }
        out.push(0x1b, 0x61, 0); return;
      }
      out.push(0x1b, 0x61, l.al === 'c' ? 1 : l.al === 'r' ? 2 : 0);
      out.push(0x1b, 0x45, l.b ? 1 : 0);
      txt(l.s); out.push(0x0a);
    });
    out.push(0x1b, 0x45, 0, 0x1b, 0x61, 0);
    if (cut) out.push(0x1b, 0x64, 3, 0x1d, 0x56, 0x42, 0x00);   // feed 3 lines, then partial cut (ignored if no cutter)
    else out.push(0x1b, 0x64, 5);
  });
  return Uint8Array.from(out);
}

/* ---------- send to the Bluetooth printer ----------
   Direct Bluetooth through the native "BtPrinter" plugin: the paired thermal printer is detected
   automatically (like Loyverse) and remembered. Falls back to RawBT only if the plugin is missing. */
const BtPrinter = (window.Capacitor && window.Capacitor.registerPlugin) ? window.Capacitor.registerPlugin('BtPrinter') : null;
const hasBt = () => isNative() && !!BtPrinter && !(window.Capacitor.isPluginAvailable && !window.Capacitor.isPluginAvailable('BtPrinter'));
const PrinterPref = {          // which paired printer to use ('' = auto-detect); saved on this device
  key: 'butil_btprinter_v1',
  get() { try { return JSON.parse(localStorage.getItem(this.key) || '{}'); } catch (e) { return {}; } },
  set(o) { try { localStorage.setItem(this.key, JSON.stringify(o)); } catch (e) {} }
};
const Printer = {
  busy: false, queue: [],
  send(bytes) {
    if (!isNative()) { toast('Bluetooth printing works in the Android app'); return false; }
    if (!hasBt()) { window.location.href = 'rawbt:base64,' + b64(bytes); return true; }   // old build without the plugin
    this.queue.push(bytes); this.pump(); return true;
  },
  async pump() {                // one job at a time so receipts never interleave
    if (this.busy) return; this.busy = true;
    while (this.queue.length) {
      const bytes = this.queue.shift(), pref = PrinterPref.get();
      try {
        const r = await BtPrinter.print({ data: b64(bytes), address: pref.address || '' });
        if (!pref.manual && r && r.address) PrinterPref.set({ address: r.address, name: r.name, manual: false });   // remember the auto-detected printer
        toast('Printed on ' + ((r && r.name) || 'printer'));
      } catch (e) {
        this.queue.length = 0;
        toast((e && e.message) || 'Could not print. Check the printer is on and paired.');
      }
    }
    this.busy = false;
  }
};
function printReceipts(list) {
  if (!list.length) { toast('Select at least one receipt'); return; }
  if (list.length > 60) { toast('Please select up to 60 receipts at a time'); return; }
  const c = PrintCfg.get(), docs = list.slice().sort((a, b) => new Date(a.date) - new Date(b.date)).map(s => receiptLines(s, c.width));
  if (Printer.send(escpos(docs, c.cut))) toast('Sending to printer…');
}
function printTextList(title, blocks, footer) {       // blocks: [[line1, line2, ...]] -> compact slip for lists
  const c = PrintCfg.get(), w = c.width, L = [], push = (t, o) => L.push(Object.assign({ s: ascii(t), al: 'l', b: false }, o || {}));
  wrapTxt(ascii(c.header), w).forEach(t => push(t, { al: 'c', b: true }));
  wrapTxt(ascii(title), w).forEach(t => push(t, { al: 'c', b: true }));
  push(fmtDT(new Date().toISOString()), { al: 'c' }); push('-'.repeat(w));
  blocks.forEach(b => b.forEach((t, i) => wrapTxt(ascii(t), w).forEach((x, j) => push(x, { b: i === 0 && j === 0 }))));
  push('-'.repeat(w)); if (footer) push(footer, { b: true }); push('');
  if (Printer.send(escpos([L], c.cut))) toast('Sending to printer…');
}

/* ---------- PDF writer (Helvetica / Courier, WinAnsi) ---------- */
const HW = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const PDFMAP = { '₱': 'PHP ', '−': '-', '–': '-', '—': '-', '…': '...', '‘': "'", '’': "'", '“': '"', '”': '"', '•': '-', '✓': '', '₂': '2' };
const pdfEnc = s => { let o = ''; for (const ch of String(s == null ? '' : s)) { const c = ch.codePointAt(0); o += c < 256 ? ch : (PDFMAP[ch] != null ? PDFMAP[ch] : '?'); } return o; };
const pdfTw = (s, size, font) => {
  if (font === 'c' || font === 'cb') return s.length * 0.6 * size;
  let w = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); w += (c >= 32 && c <= 126) ? HW[c - 32] : 556; }
  return w * size / 1000 * (font === 'hb' ? 1.05 : 1);
};
function pdfFit(s, maxW, size, font) {
  s = pdfEnc(s); if (pdfTw(s, size, font) <= maxW) return s;
  while (s.length > 1 && pdfTw(s + '...', size, font) > maxW) s = s.slice(0, -1);
  return s + '...';
}
function pdfPage(w, h) {
  const ops = [], col = c => (c || [0, 0, 0]).map(v => (v / 255).toFixed(3)).join(' '), F = { h: 'F1', hb: 'F2', c: 'F3', cb: 'F4' };
  const p = {
    w, h, ops,
    text(x, y, s, o) {
      o = o || {}; const size = o.size || 10, font = o.font || 'h'; s = pdfEnc(s);
      const wd = pdfTw(s, size, font); let X = x; if (o.al === 'r') X = x - wd; else if (o.al === 'c') X = x - wd / 2;
      ops.push(col(o.color) + ' rg BT /' + F[font] + ' ' + size + ' Tf ' + X.toFixed(2) + ' ' + (h - y).toFixed(2) + ' Td (' + s.replace(/[\\()]/g, '\\$&') + ') Tj ET');
    },
    image(x, y, iw, ih) { p.img = true; ops.push('q ' + iw.toFixed(2) + ' 0 0 ' + ih.toFixed(2) + ' ' + x.toFixed(2) + ' ' + (h - y - ih).toFixed(2) + ' cm /Im1 Do Q'); },
    rect(x, y, rw, rh, c) { ops.push(col(c) + ' rg ' + x.toFixed(2) + ' ' + (h - y - rh).toFixed(2) + ' ' + rw.toFixed(2) + ' ' + rh.toFixed(2) + ' re f'); },
    line(x1, y1, x2, y2, lw, c) { ops.push(col(c) + ' RG ' + (lw || 0.5) + ' w ' + x1.toFixed(2) + ' ' + (h - y1).toFixed(2) + ' m ' + x2.toFixed(2) + ' ' + (h - y2).toFixed(2) + ' l S'); }
  };
  return p;
}
function pdfBuild(pages) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  ['Helvetica', 'Helvetica-Bold', 'Courier', 'Courier-Bold'].forEach((f, i) => objs[3 + i] = '<< /Type /Font /Subtype /Type1 /BaseFont /' + f + ' /Encoding /WinAnsiEncoding >>');
  const kids = [], iid = 7 + pages.length * 2, useImg = pages.some(p => p.img);
  if (useImg) { const raw = atob(LOGO.g.b); objs[iid] = '<< /Type /XObject /Subtype /Image /Width ' + LOGO.g.w + ' /Height ' + LOGO.g.h + ' /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ' + raw.length + ' >>\nstream\n' + raw + '\nendstream'; }
  pages.forEach((p, i) => {
    const pid = 7 + i * 2, cid = pid + 1, content = p.ops.join('\n'); kids.push(pid + ' 0 R');
    objs[pid] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + p.w.toFixed(2) + ' ' + p.h.toFixed(2) + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >>' + (p.img ? ' /XObject << /Im1 ' + iid + ' 0 R >>' : '') + ' >> /Contents ' + cid + ' 0 R >>';
    objs[cid] = '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream';
  });
  objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pages.length + ' >>';
  let out = '%PDF-1.4\n'; const offs = [];
  for (let i = 1; i < objs.length; i++) { offs[i] = out.length; out += i + ' 0 obj\n' + objs[i] + '\nendobj\n'; }
  const xref = out.length;
  out += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n' + offs.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  const b = new Uint8Array(out.length); for (let i = 0; i < out.length; i++) b[i] = out.charCodeAt(i) & 255;
  return b;
}
/* receipts: one 80 mm-wide page per receipt */
function receiptsPdf(list) {
  const sorted = list.slice().sort((a, b) => new Date(a.date) - new Date(b.date));
  return pdfBuild(sorted.map(s => {
    const L = receiptLines(s, 40), fs = 7.4, lh = 10.2, w = 226.8, m = 14, LS = 84, H = L.reduce((a, l) => a + (l.logo ? LS + 6 : lh), 0), p = pdfPage(w, Math.max(150, H + m * 2));
    let y = m;
    L.forEach(l => {
      if (l.logo) { p.image((w - LS) / 2, y, LS, LS); y += LS + 6; return; }
      y += lh; p.text(l.al === 'c' ? w / 2 : m, y - 2.5, l.s, { size: fs, font: l.b ? 'cb' : 'c', al: l.al === 'c' ? 'c' : 'l' });
    });
    return p;
  }));
}
/* tables: A4 portrait, repeating header row, page numbers */
function tablePdf(o) {
  const PW = 595.28, PH = 841.89, M = 34, RH = 17, HH = 20, top = 96, bottom = 46, FS = 8.5, GREEN = [24, 51, 31];
  const cw = PW - M * 2, tot = o.cols.reduce((a, c) => a + c.w, 0), cols = o.cols.map(c => Object.assign({}, c, { pw: c.w / tot * cw }));
  const per = Math.floor((PH - top - bottom - HH) / RH), n = Math.max(1, Math.ceil(o.rows.length / per)), pages = [];
  for (let pi = 0; pi < n; pi++) {
    const p = pdfPage(PW, PH);
    p.text(M, 42, 'Butil by Salt & Pepperr', { size: 9, font: 'hb', color: [138, 83, 40] });
    p.text(M, 64, o.title, { size: 18, font: 'hb', color: GREEN });
    p.text(M, 80, pdfFit(o.sub || '', cw, 8.5, 'h'), { size: 8.5, color: [90, 89, 74] });
    let y = top, x = M; p.rect(M, y, cw, HH, GREEN);
    cols.forEach(c => { p.text(c.al === 'r' ? x + c.pw - 5 : x + 5, y + 13.5, pdfFit(c.h, c.pw - 10, FS, 'hb'), { size: FS, font: 'hb', color: [255, 255, 255], al: c.al === 'r' ? 'r' : 'l' }); x += c.pw; });
    y += HH;
    o.rows.slice(pi * per, (pi + 1) * per).forEach((r, ri) => {
      if (ri % 2) p.rect(M, y, cw, RH, [247, 244, 233]);
      x = M; cols.forEach((c, ci) => { p.text(c.al === 'r' ? x + c.pw - 5 : x + 5, y + 12, pdfFit(r[ci] == null ? '' : r[ci], c.pw - 10, FS, 'h'), { size: FS, al: c.al === 'r' ? 'r' : 'l' }); x += c.pw; });
      p.line(M, y + RH, M + cw, y + RH, 0.4, [226, 220, 198]); y += RH;
    });
    if (!o.rows.length) p.text(M + 5, y + 14, 'No records.', { size: 9 });
    if (pi === n - 1 && o.foot) p.text(M, y + 20, o.foot, { size: 9, font: 'hb', color: GREEN });
    p.text(M, PH - 26, 'Generated ' + o.gen, { size: 8, color: [90, 89, 74] });
    p.text(PW - M, PH - 26, 'Page ' + (pi + 1) + ' of ' + n, { size: 8, color: [90, 89, 74], al: 'r' });
    pages.push(p);
  }
  return pdfBuild(pages);
}
/* save: write to cache, then open the Android share sheet (Save to Drive/Files, Print, WhatsApp...) - same way the Excel report works */
async function savePdf(bytes, name) {
  try {
    const P = window.Capacitor && window.Capacitor.Plugins;
    if (isNative() && P && P.Filesystem && P.Share) {
      const r = await P.Filesystem.writeFile({ path: name, data: b64(bytes), directory: 'CACHE' });
      await P.Share.share({ title: name, url: r.uri, dialogTitle: 'Save, print or share the PDF' });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })); a.download = name;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    }
    toast('PDF ready');
  } catch (e) { console.error(e); toast('Could not save the PDF'); }
}
const pdfName = base => 'Butil_' + base + '_' + (typeof todayKey === 'function' ? todayKey() : 'export') + '.pdf';
const genStamp = () => fmtDT(new Date().toISOString());

/* ---------- Receipts: print / PDF ---------- */
const salesById = ids => D().sales.filter(s => ids.has ? ids.has(s.id) : ids.includes(s.id));
function pdfReceipts(list) {
  if (!list.length) { toast('Select at least one receipt'); return; }
  savePdf(receiptsPdf(list), pdfName(list.length === 1 ? list[0].receiptNo : 'Receipts'));
}

/* ---------- Inventory / Stocks / Accounts: print + PDF ---------- */
function exportInv(mode) {
  let list = invFiltered(); const picked = invSel.size > 0; if (picked) list = list.filter(p => invSel.has(p.id));
  if (!list.length) { toast('Nothing to ' + (mode === 'pdf' ? 'download' : 'print')); return; }
  const sub = list.length + ' product' + (list.length === 1 ? '' : 's') + (picked ? ' (selected)' : '') + ' · Generated ' + genStamp();
  if (mode === 'pdf') {
    savePdf(tablePdf({ title: 'Inventory', sub, gen: genStamp(), foot: 'Total stock units: ' + list.reduce((a, p) => a + (+p.stock || 0), 0),
      cols: [{ h: '#', w: 22 }, { h: 'SKU', w: 62 }, { h: 'Barcode', w: 84 }, { h: 'Product Name', w: 130 }, { h: 'Category', w: 70 }, { h: 'Price', w: 58, al: 'r' }, { h: 'Stock', w: 40, al: 'r' }],
      rows: list.map((p, i) => [i + 1, p.sku, p.barcode, p.name, catName(p.category), p.tp ? 'By topping' : pn(p.price), +p.stock || 0]) }), pdfName('Inventory'));
  } else {
    printTextList('INVENTORY', list.map((p, i) => [(i + 1) + '. ' + p.name, lr('   ' + p.sku, (p.tp ? 'By topping' : pn(p.price)) + '  Stk ' + (+p.stock || 0), PrintCfg.get().width)]), list.length + ' product(s)');
  }
}
function exportStocks(mode) {
  let list = stkFiltered(); const picked = stkSel.size > 0; if (picked) list = list.filter(i => stkSel.has(i.id));
  if (!list.length) { toast('Nothing to ' + (mode === 'pdf' ? 'download' : 'print')); return; }
  const sub = list.length + ' ingredient' + (list.length === 1 ? '' : 's') + (picked ? ' (selected)' : '') + ' · Generated ' + genStamp();
  if (mode === 'pdf') {
    savePdf(tablePdf({ title: 'Stocks (Ingredients)', sub, gen: genStamp(),
      cols: [{ h: 'Auto Number', w: 70 }, { h: 'SKU', w: 64 }, { h: 'Ingredient Name', w: 136 }, { h: 'Quantity', w: 80, al: 'r' }, { h: 'Expiration Date', w: 92 }, { h: 'Status', w: 72 }],
      rows: list.map(i => [i.no, i.sku, i.name, fmtQty(i), fmtDay(i.exp), stkStatus(i)]) }), pdfName('Stocks'));
  } else {
    const w = PrintCfg.get().width;
    printTextList('STOCKS', list.map(i => [i.no + '. ' + i.name, lr('   ' + i.sku + '  ' + fmtQty(i), stkStatus(i), w)].concat(i.exp ? ['   Exp: ' + fmtDay(i.exp)] : [])), list.length + ' ingredient(s)');
  }
}
function exportAcc(mode) {
  const list = accFiltered();
  if (!list.length) { toast('Nothing to ' + (mode === 'pdf' ? 'download' : 'print')); return; }
  const out = s => s.timeOut ? fmtDT(s.timeOut) + (s.auto ? ' (app closed)' : '') : 'Active';
  if (mode === 'pdf') {
    savePdf(tablePdf({ title: 'Staff Accounts', sub: list.length + ' login record' + (list.length === 1 ? '' : 's') + ' · Generated ' + genStamp(), gen: genStamp(),
      cols: [{ h: 'Time in', w: 150 }, { h: 'Time out', w: 190 }, { h: 'Staff Name', w: 160 }],
      rows: list.map(s => [fmtDT(s.timeIn), out(s), s.name]) }), pdfName('Accounts'));
  } else {
    printTextList('STAFF ACCOUNTS', list.map(s => [s.name, '   In : ' + fmtDT(s.timeIn), '   Out: ' + out(s)]), list.length + ' record(s)');
  }
}

/* ---------- Printer Setup page ---------- */
function pgPrinter(c) {
  const k = PrintCfg.get();
  c.innerHTML = '<div class="page-head"><h2>Printer Setup</h2><div class="toolbar" style="margin:0"><button class="btn btn-primary" id="pr-test">🖨 Test print</button></div></div>' +
    '<div class="card"><h3>Bluetooth printer</h3>' +
    '<div id="pr-status" class="small muted" style="margin-bottom:8px">Looking for paired printers…</div>' +
    '<div class="form-grid"><div class="full"><label for="pr-dev">Printer</label><select id="pr-dev"><option value="">Auto-detect (recommended)</option></select></div></div>' +
    '<div class="toolbar" style="margin:8px 0 0"><button class="btn btn-ghost btn-sm" id="pr-refresh">↻ Refresh</button><button class="btn btn-ghost btn-sm" id="pr-get" style="display:none">Get RawBT (old method)</button></div>' +
    '<div class="small muted" style="margin-top:8px">Turn the printer on and <b>pair it once</b> in your phone’s Bluetooth settings. The app then finds and uses it automatically. Works with common 58 mm and 80 mm ESC/POS thermal printers. Settings below are saved on this device only.</div></div>' +
    '<div class="card"><h3>Receipt layout</h3><div class="form-grid">' +
    '<div><label for="pr-w">Paper width</label><select id="pr-w"><option value="32">58 mm (32 characters)</option><option value="48">80 mm (48 characters)</option></select></div>' +
    '<div><label for="pr-h">Receipt title</label><input id="pr-h" type="text" maxlength="40" value="' + esc(k.header) + '"></div>' +
    '<div><label for="pr-s">Tagline <span class="muted small">optional</span></label><input id="pr-s" type="text" maxlength="48" value="' + esc(k.sub) + '"></div>' +
    '<div><label for="pr-a">Address / contact <span class="muted small">optional</span></label><input id="pr-a" type="text" maxlength="80" value="' + esc(k.addr || STORE_ADDR) + '"></div>' +
    '<div class="full"><label for="pr-f">Footer message <span class="muted small">optional</span></label><input id="pr-f" type="text" maxlength="80" value="' + esc(k.footer) + '"></div>' +
    '<div class="full"><label class="check"><input type="checkbox" id="pr-auto"' + (k.auto ? ' checked' : '') + '> Print the receipt automatically once the payment is confirmed (when a Bluetooth printer is paired)</label>' +
    '<label class="check"><input type="checkbox" id="pr-cut"' + (k.cut ? ' checked' : '') + '> Cut the paper after each receipt (ignored by printers without a cutter)</label></div></div></div>';
  $('#pr-w', c).value = String(k.width);
  const save = () => PrintCfg.set({ width: +$('#pr-w', c).value, header: $('#pr-h', c).value.trim(), sub: $('#pr-s', c).value.trim(), addr: $('#pr-a', c).value.trim(), footer: $('#pr-f', c).value.trim(), auto: $('#pr-auto', c).checked, cut: $('#pr-cut', c).checked });
  ['#pr-w', '#pr-h', '#pr-s', '#pr-a', '#pr-f', '#pr-auto', '#pr-cut'].forEach(id => { const e = $(id, c); e.onchange = save; e.oninput = save; });
  $('#pr-get', c).onclick = () => { window.location.href = 'https://play.google.com/store/apps/details?id=ru.a_s.rawbt'; };
  const st = $('#pr-status', c), sel = $('#pr-dev', c);
  const loadPrinters = async () => {
    if (!hasBt()) {
      st.textContent = isNative() ? 'This version has no built-in Bluetooth printing; using the RawBT app instead.' : 'Bluetooth printing works in the Android app.';
      $('#pr-get', c).style.display = isNative() ? '' : 'none'; sel.disabled = true; return;
    }
    try {
      const r = await BtPrinter.listPrinters(), pref = PrinterPref.get(), list = r.printers || [];
      if (!r.bluetooth) { st.textContent = 'Bluetooth is turned off. Turn it on, then tap Refresh.'; return; }
      sel.innerHTML = '<option value="">Auto-detect (recommended)</option>' + list.map(p => '<option value="' + esc(p.address) + '">' + esc(p.name) + (p.likelyPrinter ? ' 🖨' : '') + '</option>').join('');
      sel.value = pref.manual ? (pref.address || '') : '';
      const likely = list.filter(p => p.likelyPrinter);
      st.textContent = !list.length ? 'No paired devices yet. Pair your printer in Android Bluetooth settings, then tap Refresh.'
        : pref.manual ? 'Using the printer you selected.'
        : likely.length ? 'Detected: ' + likely.map(p => p.name).join(', ') + '. It will be used automatically.'
        : 'No printer recognised by name. Choose yours from the list.';
    } catch (e) { st.textContent = (e && e.message) || 'Could not read Bluetooth devices.'; }
  };
  sel.onchange = () => PrinterPref.set(sel.value ? { address: sel.value, manual: true } : { manual: false });
  $('#pr-refresh', c).onclick = loadPrinters;
  loadPrinters();
  $('#pr-test', c).onclick = () => {
    save(); const w = PrintCfg.get().width, L = [], push = (t, o) => L.push(Object.assign({ s: t, al: 'l', b: false }, o || {}));
    wrapTxt(ascii(PrintCfg.get().header), w).forEach(t => push(t, { al: 'c', b: true }));
    push('Printer test', { al: 'c' }); push('-'.repeat(w)); push(lr('Width', w + ' chars', w)); push(lr('Sample item x2', pn(240), w)); push(lr('TOTAL', php(240), w), { b: true }); push('-'.repeat(w));
    push('If you can read this,', { al: 'c' }); push('printing works.', { al: 'c' }); push('');
    if (Printer.send(escpos([L], PrintCfg.get().cut))) toast('Sending to printer…');
  };
}
