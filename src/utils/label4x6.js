// 4 x 6 (label printer) version of the Zales / Banter.com print packet.
// Per box: page 1 = the UPS label full page (portrait), then one Banter-style 4x6 invoice per PO.
// Pure drawing + slip-reading helpers. Browser-only bits (pdf.js render, canvas crop) are at the bottom.

export const P4W = 288; // 4 in in points
export const P4H = 432; // 6 in
const M = 9;

// ---------- read the Signet packing slip (pdf.js text items: { s, x, y } with y measured from the TOP of the page) ----------

// Lines of text whose position falls inside a box (points), top to bottom, left to right.
export function linesIn(items, x0, y0, x1, y1) {
  const hit = items
    .filter((t) => t.x >= x0 && t.x <= x1 && t.y >= y0 && t.y <= y1)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  for (const t of hit) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - t.y) <= 3) last.parts.push(t);
    else rows.push({ y: t.y, parts: [t] });
  }
  return rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.s).join(" ").trim()).filter(Boolean);
}

// The value that follows a label on the same row ("ORD#:" ... "10001345491097"), whether pdf.js
// delivered label and value as one text item or as two.
function valueAfter(items, labelRe, valueRe) {
  for (const t of items) {
    if (!labelRe.test(t.s)) continue;
    const own = t.s.replace(labelRe, " ").match(valueRe);
    if (own) return own[0];
    const next = items
      .filter((o) => o !== t && Math.abs(o.y - t.y) <= 3 && o.x > t.x && valueRe.test(o.s))
      .sort((a, b) => a.x - b.x)[0];
    if (next) return next.s.match(valueRe)[0];
  }
  return null;
}

const PRICE = /\$\s?\d[\d,]*\.\d\d/g;

export function parseSlip(items) {
  const ord = valueAfter(items, /ORD#:?/i, /\d{6,}/);
  const date = valueAfter(items, /Order Date:?/i, /\d{1,2}\/\d{1,2}\/\d{4}/);
  // prices: one row per item line, [unit price, extended price]
  const toks = [];
  for (const t of items) {
    if (t.y < 130) continue; // header area
    for (const m of t.s.matchAll(PRICE)) toks.push({ x: t.x, y: t.y, v: m[0].replace(/\s/g, "") });
  }
  toks.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  for (const k of toks) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - k.y) <= 3) last.t.push(k);
    else rows.push({ y: k.y, t: [k] });
  }
  const priceRows = rows.map((r) => {
    const v = r.t.sort((a, b) => a.x - b.x).map((k) => k.v);
    return { unit: v[0], ext: v[1] || v[0] };
  });
  const clean = (l) => l.replace(/^(BILL|SHIP)\s*TO:?\s*/i, "").trim();
  const bill = linesIn(items, 10, 60, 220, 125).map(clean).filter(Boolean);
  const ship = linesIn(items, 370, 60, 560, 125).map(clean).filter(Boolean);
  return { ord, date, priceRows, bill, ship };
}

// ---------- draw one invoice page ----------
// d = { po, ord, date, service, bill:[lines], ship:[lines], items:[{qty, vendor_sku, merchant_sku, description, size}],
//       priceRows:[{unit, ext}], returnFrom:[lines], logo, ordBar, retBar }   (logo / bars = { url, w, h } PNG crops, optional)
export function drawInvoice4x6(doc, d) {
  const W = P4W;
  const black = () => { doc.setTextColor(0, 0, 0); doc.setDrawColor(0, 0, 0); };
  black();

  // header
  if (d.logo) {
    const h = 30;
    doc.addImage(d.logo.url, "PNG", M, M, (h * d.logo.w) / d.logo.h, h, undefined, "FAST");
  }
  doc.setFont("helvetica", "normal").setFontSize(6);
  doc.text("Customer Service", 118, M + 6);
  doc.text("1-800-866-9700", 118, M + 14);
  doc.text("Page 1 of 1", W - M, M + 6, { align: "right" });
  doc.text(d.service, W - M, M + 14, { align: "right" });

  // bill to / ship to
  const y0 = 52;
  for (const [x, label, lines] of [[M, "BILL TO:", d.bill], [W / 2 + 4, "SHIP TO:", d.ship]]) {
    doc.setFont("helvetica", "normal").setFontSize(5.5).text(label, x, y0);
    doc.setFontSize(6.3);
    lines.slice(0, 5).forEach((ln, k) => doc.text(ln, x + 27, y0 + 7.5 * k));
  }

  // order number + barcode
  const yo = y0 + 4 * 7.5 + 13;
  doc.setFontSize(6).text(`ORD#:  ${d.ord}`, M, yo);
  if (d.ordBar) {
    const bh = 14;
    const bw = Math.min(110, (bh * d.ordBar.w) / d.ordBar.h);
    doc.addImage(d.ordBar.url, "PNG", W - M - bw, yo - 6, bw, bh, undefined, "FAST");
  }

  // table header (dark rounded bars)
  const cols = [[M, 22, "QTY"], [M + 22, 60, "ITEM NO"], [M + 82, 112, "DESCRIPTION"], [M + 194, 38, "UNIT PRICE"], [M + 232, 38, "EXT. PRICE"]];
  const ty = yo + 10;
  doc.setFillColor(26, 26, 26);
  for (const [x, w] of cols) doc.roundedRect(x + 0.5, ty, w - 1, 11, 3, 3, "F");
  doc.setTextColor(255, 255, 255).setFont("helvetica", "bold").setFontSize(5.5);
  for (const [x, w, lab] of cols) doc.text(lab, x + w / 2, ty + 7.4, { align: "center" });
  black();

  // item rows
  const top = ty + 11;
  let y = top + 9;
  const compact = d.items.length > 1; // multi-item invoices use tighter rows so the return instructions still fit
  doc.setFont("helvetica", "normal").setFontSize(6.3);
  d.items.forEach((it, k) => {
    const p = d.priceRows[k] || {};
    const desc = doc.splitTextToSize(String(it.description || ""), 106).slice(0, 3);
    doc.text(String(it.qty ?? ""), M + 11, y, { align: "center" });
    doc.text(String(it.vendor_sku || ""), M + 25, y);
    doc.text(`[${it.merchant_sku || ""}]`, M + 25, y + 7);
    desc.forEach((ln, q) => doc.text(ln, M + 85, y + 7 * q));
    if (compact) {
      doc.text(`Personalization: Ring Size: ${it.size || ""}`.trim(), M + 85, y + 7 * desc.length);
    } else {
      doc.text("Personalization:", M + 85, y + 7 * desc.length + 6);
      if (it.size) doc.text(`Ring Size: ${it.size}`, M + 85, y + 7 * desc.length + 13);
    }
    doc.text(p.unit || "", M + 213, y, { align: "center" });
    doc.text(p.ext || "", M + 251, y, { align: "center" });
    y += 7 * desc.length + (compact ? 12 : 22);
  });
  doc.setLineWidth(0.5);
  for (const [x] of cols.slice(1)) doc.line(x, top, x, y);
  doc.line(M, top, M, y);
  doc.line(W - M, top, W - M, y);
  doc.line(M, y, W - M, y);

  // PO / date
  y += 9;
  doc.setFontSize(6).text(`PO#:  ${d.po}`, M + 85, y);
  doc.text(`Order Date:  ${d.date}`, W - M, y, { align: "right" });

  // Easy return instructions (Signet's Steps 1-4) when they fit above the return label, else the short note
  const bt = 337, bh = 64;
  const used = drawReturnInstructions(doc, y + 9, bt - 3);
  if (!used) {
    y += 14;
    doc.setFont("helvetica", "bold").setFontSize(6.3).text("RETURN POLICY: Feel confident in your purchase.", W / 2, y, { align: "center" });
    doc.setFont("helvetica", "normal").setFontSize(5.4);
    for (const ln of [
      "Return at your local store with this packing slip, or free by mail.",
      "Details: www.banter.com/return-and-exchange-policy",
      "Jewelry must be in good condition with all original certificates and accessories.",
      "Personalized, custom, engraved and special-order items are final sale.",
      "Damage or incorrect item? Call Customer Service 1-800-866-9700.",
    ]) {
      y += 7;
      doc.text(ln, M, y);
    }
  }

  // return label block (FROM customer / TO SJIX Processing + order barcode)
  doc.setLineDashPattern([1, 1.5], 0).setLineWidth(0.5).rect(M, bt, W - 2 * M, bh);
  doc.setLineDashPattern([], 0);
  [["FROM", d.returnFrom], ["TO", ["SJIX-Processing", "375 Ghent Road", "Akron, OH 44333", "US"]]].forEach(([lab, blk], k) => {
    const ry = bt + 4 + k * 31;
    doc.setFillColor(0, 0, 0).rect(M + 3, ry, 10, 27, "F");
    doc.setTextColor(255, 255, 255).setFont("helvetica", "bold").setFontSize(4.5);
    [...lab].forEach((ch, q) => doc.text(ch, M + 8, ry + 7 + 6 * q, { align: "center" }));
    black();
    doc.setFont("helvetica", "normal").setFontSize(5.5);
    blk.slice(0, 4).forEach((ln, q) => doc.text(ln, M + 17, ry + 6 + 6.3 * q));
  });
  doc.setFont("helvetica", "bolditalic").setFontSize(6.5).text("Order Number", M + 150, bt + 12);
  if (d.retBar) {
    const rh = 18;
    const rw = Math.min(100, (rh * d.retBar.w) / d.retBar.h);
    doc.addImage(d.retBar.url, "PNG", M + 150, bt + 17, rw, rh, undefined, "FAST");
  }
  doc.setFont("helvetica", "normal").setFontSize(5.5).text(String(d.ord), M + 150, bt + 44);
  doc.setFont("helvetica", "bold").setFontSize(4.6);
  doc.text("Use this pre-addressed label to return merchandise.", M + 120, bt + bh - 12);
  doc.text("Attach with tape; ship via FedEx, UPS or insured US Mail.", M + 120, bt + bh - 6);

  // California certification bar
  const cy = P4H - M - 19;
  doc.setFillColor(0, 0, 0).rect(M, cy, W - 2 * M, 19, "F");
  doc.setTextColor(255, 255, 255).setFont("helvetica", "bold").setFontSize(4.3);
  doc.text("Seller certifies the jewelry described herein does not contain lead or cadmium at a level prohibiting sale", W / 2, cy + 7.5, { align: "center" });
  doc.text("under Article 10.1.1, Chapter 6.5, Division 20, CA Health & Safety Code [Sections 25214.1 - 25214.4.2]", W / 2, cy + 14, { align: "center" });
  black();
}

// ---------- Signet's "EASY RETURN INSTRUCTIONS" block ----------
const RETURN_INTRO = "If there is any damage to the merchandise or you received an incorrect item, please call Customer Service immediately at 1-800-866-9700 Monday-Friday 9AM-10PM ET, Saturday 10AM-10PM ET, Sunday 12PM-9PM ET";
const RETURN_REASONS = "_Damaged    _Wrong Merchandise Sent    _Changed Mind    _Arrived Late    _Merchandise Not As Expected    _Wrong Ring Size    _Duplicate Order    _Other (Explain) ____________";
const RETURN_SHIPPING = "Complete this form and include your receipt and any other related correspondence. Incomplete information may delay the processing of your return. To avoid any damage during shipping, carefully repack the items. We reserve the right to have a gemologist inspect any item containing a diamond and/or gemstone prior to issuing a refund. Place the return address label (below) on your package and return via UPS, Fedex, or Insured US Mail with tracking for your protection. Insurance should be for the full retail price. Postage and handling are not refundable. Sorry - COD packages cannot be accepted.";
const RETURN_PAYMENT = [
  "Credit Card: Refund will be issued/credited to the original form of payment for merchandise returned within policy.",
  "PayPal: Refund will be issued/credited to the original form of payment for merchandise returned within policy.",
  "Gift Card: Refund will be issued to a new electronic gift card that will be emailed to the email address on the original order.",
  "The purchase of gift cards in store for payment will be refunded to an electronic gift card. Contact your local store for assistance with this process.",
];

// Draws the block from y down; returns the y it ended at, or null (drawing nothing) if it would pass maxY.
function drawReturnInstructions(doc, y, maxY) {
  const W = P4W, FS = 4.6, LH = 5.3, w = W - 2 * M;
  doc.setFont("helvetica", "normal").setFontSize(FS);
  const wrap = (t) => doc.splitTextToSize(t, w);
  const intro = wrap(RETURN_INTRO), reasons = wrap(RETURN_REASONS), ship = wrap(RETURN_SHIPPING);
  const pay = RETURN_PAYMENT.flatMap(wrap);
  const STEP = 8.5; // a step heading row
  const total = 12 + intro.length * LH + 3 + STEP + STEP + LH + reasons.length * LH + 2 + STEP + ship.length * LH + 2 + STEP + pay.length * LH;
  if (y + total > maxY) return null;

  const lines = (arr) => arr.forEach((ln) => { doc.text(ln, M, y); y += LH; });
  const step = (n, title, rest) => {
    doc.setFillColor(26, 26, 26).roundedRect(M, y - 5.6, 20, 7, 1.5, 1.5, "F");
    doc.setTextColor(255, 255, 255).setFont("helvetica", "bold").setFontSize(4.4).text(`STEP ${n}`, M + 10, y - 0.9, { align: "center" });
    doc.setTextColor(0, 0, 0).setFontSize(6);
    const tw = doc.getTextWidth(title);
    doc.text(title, M + 24, y);
    if (rest) doc.setFont("helvetica", "normal").setFontSize(FS).text(rest, M + 24 + tw + 6, y);
    doc.setFont("helvetica", "normal").setFontSize(FS);
    y += STEP;
  };
  doc.setFont("helvetica", "normal").setFontSize(FS);
  lines(intro);
  y += 1;
  doc.setFont("helvetica", "bold").setFontSize(6.3).text("EASY RETURN INSTRUCTIONS", W / 2, y + 3, { align: "center" });
  y += 12;
  doc.setFont("helvetica", "normal").setFontSize(FS);
  step(1, "CIRCLE THE ITEM(S) YOU ARE RETURNING.");
  step(2, "REASON FOR RETURN:", "To help us improve our service, please indicate below your reason for this return.");
  doc.text("Check Appropriate Box:", M, y); y += LH;
  lines(reasons);
  y += 2;
  step(3, "RETURN SHIPPING POLICY");
  lines(ship);
  y += 2;
  step(4, "PAYMENT METHOD RULES / POLICIES");
  lines(pay);
  return y;
}

// ---------- browser-only helpers (pdf.js + canvas) ----------

// One slip page: its text items (y from the top, points) and a 300 dpi canvas to crop the logo / barcodes from.
export async function slipPageData(bytes, pageIndex, cache) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if (!cache.has(bytes)) cache.set(bytes, await pdfjs.getDocument({ data: bytes.slice() }).promise);
  const page = await cache.get(bytes).getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1 });
  const items = (await page.getTextContent()).items
    .filter((t) => t.str && t.str.trim())
    .map((t) => ({ s: t.str.trim(), x: t.transform[4], y: base.height - t.transform[5] }));
  const scale = 300 / 72;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return { items, canvas, scale };
}

// Crop a region (points) out of the rendered slip and trim the white margin. Returns { url, w, h } or null.
export function cropTrim(canvas, scale, x0, y0, x1, y1) {
  const sx = Math.round(x0 * scale), sy = Math.round(y0 * scale);
  const sw = Math.round((x1 - x0) * scale), sh = Math.round((y1 - y0) * scale);
  const c = document.createElement("canvas");
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  const px = ctx.getImageData(0, 0, sw, sh).data;
  let minX = sw, minY = sh, maxX = -1, maxY = -1;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (px[(y * sw + x) * 4] < 200) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const tw = maxX - minX + 1, th = maxY - minY + 1;
  const o = document.createElement("canvas");
  o.width = tw;
  o.height = th;
  o.getContext("2d").drawImage(c, minX, minY, tw, th, 0, 0, tw, th);
  return { url: o.toDataURL("image/png"), w: tw, h: th };
}

// Where things are on Signet's Banter packing slip (points, from the top-left of the letter page).
export const SLIP_CROPS = {
  logo: [0, 0, 140, 66],
  ordBar: [242, 88, 360, 108],
  retBar: [242, 693, 356, 711],
};
