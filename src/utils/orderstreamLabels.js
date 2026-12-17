// Labels for OrderStream (Signet / Banter.com / Zales e-comm) dropship orders.
// Port of zales_labels.py (the tested reference) to the PLM. Same rules:
//  - ups-ship preset zales_customer (3rd-party bill Zales Y81323, shipper SJIX Akron, no
//    signature, no declared value, residential), customer from the order's SHIP TO
//  - one carton per customer, all their POs on the reference line ("8403049, 8403050")
//  - sandbox (test:true) for EVERY box first; if any box fails, nothing live is created
//  - explicit confirmation before live; never default weight/box (unknown type = error)
//  - never label a PO twice (ups_labels check)
//  - pack sheet: label top half 6x4 in (left 1200x800 px of the UPS GIF), items bottom half

import { createUpsLabels, loadJsPdf } from "./upsLabels";
import { P4W, P4H, SLIP_CROPS, drawInvoice4x6, parseSlip, slipPageData, cropTrim } from "./label4x6";

export const SERVICES = [
  { code: "03", label: "UPS Ground", osCode: "UG" },
  { code: "02", label: "UPS 2nd Day Air", osCode: "UB" },
  { code: "13", label: "Next Day Air Saver", osCode: "UPSN_PM" },
  { code: "01", label: "Next Day Air", osCode: "UR" },
];
export const osShipMethod = (code) => SERVICES.find((s) => s.code === code)?.osCode || "UG";

// Weight / box by item type. Unknown types throw: never fall back to the server's 20 lb default.
// Ring is from the SOP. Pendant and necklace are carried over from the reference script and are
// UNCONFIRMED (confirmed:false shows a warning before any live purchase).
export const PACKING = {
  ring: { weightLbs: 1, dims: { l: 6, w: 4, h: 2 }, confirmed: true },
  pendant: { weightLbs: 1, dims: { l: 6, w: 4, h: 2 }, confirmed: false },
  necklace: { weightLbs: 1, dims: { l: 6, w: 4, h: 2 }, confirmed: false },
};

function kindOf(item) {
  const d = String(item.description || "").toLowerCase();
  const k = Object.keys(PACKING).find((x) => d.includes(x));
  if (k) return k;
  if (/\dR-/.test(item.vendor_sku || "")) return "ring"; // style numbers like B2742R-GP/9
  return null;
}

// Heaviest item decides the box (same as the reference).
export function packagingFor(items) {
  let best = null;
  let unconfirmed = false;
  for (const it of items) {
    const kind = kindOf(it);
    if (!kind) {
      throw new Error(`No weight/box defined for ${it.vendor_sku} (${it.description}). Add it to PACKING, never let ups-ship default to 20 lbs.`);
    }
    if (!PACKING[kind].confirmed) unconfirmed = true;
    if (!best || PACKING[kind].weightLbs > best.weightLbs) best = PACKING[kind];
  }
  return { weightLbs: best.weightLbs, dims: best.dims, unconfirmed };
}

export function customerShipTo(job) {
  const s = job.ship_to || {};
  const lines = Array.isArray(s.lines) ? s.lines : [];
  if (!s.name || !lines[0] || !s.city || !s.state || !s.zip) {
    throw new Error(`PO ${job.po_number}: ship-to not fully parsed (need name, street, city, state, zip)`);
  }
  return {
    name: s.name,
    address1: lines[0],
    address2: lines.slice(1).join(" ") || "", // "Apt 210" stays in address2
    city: s.city,
    state: s.state,
    zip: s.zip,
    residential: true,
  };
}

// Service speed: Ground < 2nd Day Air < Next Day Air Saver < Next Day Air. The page picker can UPGRADE what the order asked for, never downgrade it.
const SVC_RANK = { "03": 1, "02": 2, "13": 3, "01": 4 };
export function effService(box, picker) {
  const asked = box.service;
  if (!asked) return picker;
  return (SVC_RANK[picker] || 0) > (SVC_RANK[asked] || 0) ? picker : asked;
}

// The ship method the Signet order asked for (stored by the bridge in detail.requested_method).
// Anything we cannot map exactly is refused: never guess a service or drop a signature.
export function requestedService(job) {
  const raw = String(job.detail?.requested_method || "").trim();
  if (!raw) throw new Error(`PO ${job.po_number}: requested ship method not loaded yet. Run a sync and try again.`);
  const sig = /,\s*signature required$/i.test(raw);
  const base = raw.replace(/,\s*signature required$/i, "").trim().toLowerCase();
  const code = { "ups ground": "03", "ups 2nd day air": "02", "ups next day air saver": "13", "ups next day air": "01" }[base.replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim()];
  if (!code) throw new Error(`PO ${job.po_number}: ship method "${raw}" is not one we can label automatically. Make this label by hand.`);
  return { service: code, signature: sig, raw };
}

const norm = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Same recipient name AND same street address / city / state / ZIP5 (case, spacing and punctuation ignored).
export const mergeKey = (j) => {
  const s = j.ship_to || {};
  if (!s.name || !(s.lines || []).length || !s.zip) return "";
  return [s.name, (s.lines || []).join(" "), s.city, s.state, String(s.zip).slice(0, 5)].map(norm).join("|");
};
const groupKey = (j) => {
  const r = requestedService(j); // orders asking for different service/signature never share a box
  return (mergeKey(j) || `solo-${j.order_id}`) + `#${r.service}${r.signature ? "S" : ""}`;
};

// "B2742R-GP/9" -> "9", "B2744R-GP/7-DS" -> "7"
export const ringSizeOf = (sku) => (String(sku || "").match(/\/(\d+(?:\.\d+)?)/) || [])[1] || "";

// Same customer + address = one box. Returns [{ jobs, shipTo, items, pos, weightLbs, dims, unconfirmed }]
export function planBoxes(jobs) {
  const groups = new Map();
  for (const j of jobs) {
    if (j.problems?.length) throw new Error(`PO ${j.po_number} has parse problems: ${j.problems.join("; ")}`);
    const k = groupKey(j);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  return [...groups.values()].map((js) => {
    const items = js.flatMap((j) => (j.items || []).map((i) => ({ ...i, po: j.po_number })));
    const pos = [...new Set(js.map((j) => j.po_number))].sort();
    const { service, signature } = requestedService(js[0]);
    return { jobs: js, shipTo: customerShipTo(js[0]), items, pos, service, signature, ...packagingFor(items) };
  });
}

// Refuse a PO that already has a live (non-voided) label.
export async function findExistingLabels(supabase, pos) {
  const hits = [];
  for (const po of pos) {
    const { data, error } = await supabase
      .from("ups_labels")
      .select("tracking, zales_po")
      .ilike("zales_po", `%${po}%`) // prefilter only; zales_po holds "8403049, 8403050", so compare each PO exactly below
      .is("voided_at", null)
      .limit(200);
    if (error) throw new Error("duplicate check failed: " + error.message);
    const want = String(po).trim().toLowerCase();
    const hit = (data || []).find((r) => String(r.zales_po ?? "").split(/[,\s]+/).filter(Boolean).some((x) => x.toLowerCase() === want));
    if (hit) hits.push({ po, tracking: hit.tracking });
  }
  return hits;
}

// Reference 2 on the label: what is in the box, "SKU xQty", max 35 chars (UPS limit).
export function itemsRef(items) {
  const parts = (items || []).map((i) => `${i.vendor_sku} x${i.qty}`);
  const all = parts.join(", ");
  if (all.length <= 35) return all;
  let out = "";
  for (let n = 0; n < parts.length; n++) {
    const rest = parts.length - n - 1;
    const cand = (out ? out + ", " : "") + parts[n];
    const tail = rest > 0 ? ` +${rest}` : "";
    if ((cand + tail).length > 35) return (out || parts[0].slice(0, 30)) + ` +${parts.length - (out ? n : 1)}`;
    out = cand;
  }
  return out;
}

const upsBox = (box, idx) => ({
  boxNumber: idx + 1,
  zalesPo: box.pos.join(", "), // reference line 1 carries every PO in the carton
  invoiceNumber: itemsRef(box.items), // reference line 2 carries the items (ups-ship sends it as the second reference)
  weightLbs: box.weightLbs,
  dims: box.dims,
});

// Step 1 of every run: sandbox every box. Any failure throws and nothing live is created.
export async function sandboxCheck(supabase, plan, service = "03") {
  for (const [idx, box] of plan.entries()) {
    try {
      await createUpsLabels(supabase, { boxes: [upsBox(box, idx)], service: effService(box, service), signature: !!box.signature, test: true, shipToPreset: "zales_customer", customerShipTo: box.shipTo });
    } catch (e) {
      throw new Error(`Sandbox failed for PO ${box.pos.join(", ")}: ${e.message}`);
    }
  }
}

const CLAIM_TTL_MS = 15 * 60 * 1000;

// Create labels for planned boxes.
//   test:true  -> UPS sandbox, fake labels, nothing stored, jobs untouched
//   test:false -> real labels; each job becomes "labeled" with its tracking number.
//                 Caller must have run sandboxCheck and got an explicit yes first.
export async function createOrderLabels(supabase, plan, { test = true, service = "03", onProgress } = {}) {
  const jobs = plan.flatMap((p) => p.jobs);
  const { data: fresh, error: fe } = await supabase.from("dropship_jobs").select("order_id,status").in("order_id", jobs.map((j) => j.order_id));
  if (fe) throw new Error(fe.message);
  const bad = (fresh || []).filter((r) => !["new", "error"].includes(r.status));
  if (bad.length) throw new Error(`Already processed: ${bad.map((b) => `${b.order_id} (${b.status})`).join(", ")}. Refresh the page.`);

  // Live run: claim the jobs first (atomic compare-and-set on claim_token) so two clicks / two users cannot both buy labels.
  // A claim older than CLAIM_TTL_MS is treated as abandoned (crashed tab) so a job can never stay stuck.
  const ids = jobs.map((j) => j.order_id);
  const token = test ? null : (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
  const release = async () => {
    if (!token) return;
    await supabase.from("dropship_jobs").update({ claim_token: null, claimed_at: null }).eq("claim_token", token).in("order_id", ids);
  };
  if (!test) {
    const stale = new Date(Date.now() - CLAIM_TTL_MS).toISOString();
    const { data: got, error: ce } = await supabase
      .from("dropship_jobs")
      .update({ claim_token: token, claimed_at: new Date().toISOString() })
      .in("order_id", ids)
      .in("status", ["new", "error"])
      .or(`claim_token.is.null,claimed_at.lt.${stale}`)
      .select("order_id");
    if (ce) { await release(); throw new Error("Could not claim the orders for labeling: " + ce.message); }
    if ((got?.length ?? 0) !== new Set(ids).size) {
      await release();
      throw new Error("Another user or run is already labeling (or has changed) one of these orders. Refresh the page and check before trying again.");
    }
  }

  const boxes = [];
  const jobUpdateErrors = [];
  const created = []; // trackings bought so far, reported even if a later step throws
  let failure = null;
  try {
    if (!test) {
      const dupes = await findExistingLabels(supabase, plan.flatMap((p) => p.pos));
      if (dupes.length) throw new Error(`Label already exists: ${dupes.map((d) => `PO ${d.po} (${d.tracking})`).join(", ")}`);
    }
    for (const [idx, box] of plan.entries()) {
      const want = effService(box, service); // faster of (order request, page picker): an upgrade wins, never a downgrade
      let res = null;
      let pkg = null;
      try {
        res = await createUpsLabels(supabase, {
          boxes: [upsBox(box, idx)],
          service: want,
          signature: !!box.signature,
          test,
          shipToPreset: "zales_customer",
          customerShipTo: box.shipTo,
          idempotencyKey: `os:${box.jobs.map((j) => j.order_id).sort().join("+")}`, // same boxes retried => ups-ship returns the label already bought
        });
        pkg = res.packages[0];
        if (!test) created.push(pkg.tracking);
        // Record the label on the jobs right away, so a later check that throws cannot lose it.
        // A holiday shipping rule (Settings > Holiday shipping) may upgrade the service server side; that is expected, never a downgrade.
        const got = res.service || want;
        const ruleUpgrade = !!res.shippingRuleId && (SVC_RANK[got] || 0) > (SVC_RANK[want] || 0);
        const mismatch = got !== want && !ruleUpgrade
          ? `UPS returned service ${got}, order asked for ${want}. Void tracking ${pkg.tracking} before retrying.`
          : !test && !!res.signature !== !!box.signature
            ? `Signature setting on the label does not match the order (tracking ${pkg.tracking}). Void it before retrying.`
            : null;
        if (!test) {
          const patch = mismatch
            ? { status: "error", prev_status: "new", tracking: pkg.tracking, error: `label: ${mismatch}` }
            : { status: "labeled", tracking: pkg.tracking, ship_method: osShipMethod(got), error: null };
          for (const j of box.jobs) {
            const { data: upd, error } = await supabase
              .from("dropship_jobs")
              .update({ ...patch, claim_token: null, claimed_at: null, updated_at: new Date().toISOString() })
              .eq("order_id", j.order_id)
              .eq("claim_token", token)
              .select("order_id");
            if (error) jobUpdateErrors.push(`${j.order_id}: ${error.message}`);
            else if (!upd?.length) jobUpdateErrors.push(`${j.order_id}: job was no longer claimed by this run`);
          }
        }
        if (mismatch) throw new Error(mismatch);
        boxes.push({ ...box, tracking: pkg.tracking, labelB64: pkg.labelB64, shipmentId: res.shipmentId });
        onProgress?.(boxes.length, plan.length);
      } catch (e) {
        failure = new Error(`${e.message}${created.length ? ` Labels already bought in this run: ${created.join(", ")} (saved on their orders; do not buy again, reprint).` : ""}`);
        break;
      }
    }
  } catch (e) {
    failure = e;
  } finally {
    await release().catch(() => {}); // anything still claimed (failed / not reached) goes back to its old status
  }
  if (failure) {
    failure.boxes = boxes;
    failure.jobUpdateErrors = jobUpdateErrors;
    failure.createdTrackings = created;
    throw failure;
  }
  return { test, boxes, jobUpdateErrors };
}

// Reprint source for orders already labeled: rebuild boxes from stored labels (same PO set = one box).
export async function boxesFromStored(supabase, jobs) {
  const trackings = [...new Set(jobs.map((j) => j.tracking).filter(Boolean))];
  const { data, error } = await supabase.from("ups_labels").select("tracking, label_b64").in("tracking", trackings).is("voided_at", null);
  if (error) throw new Error(error.message);
  const labels = Object.fromEntries((data || []).map((r) => [r.tracking, r.label_b64]));
  const byTracking = new Map();
  for (const j of jobs) if (j.tracking) byTracking.set(j.tracking, [...(byTracking.get(j.tracking) || []), j]);
  return [...byTracking.entries()].map(([tracking, js]) => ({
    jobs: js,
    shipTo: customerShipTo(js[0]),
    items: js.flatMap((j) => (j.items || []).map((i) => ({ ...i, po: j.po_number }))),
    pos: [...new Set(js.map((j) => j.po_number))].sort(),
    tracking,
    signature: (() => { try { return requestedService(js[0]).signature; } catch { return false; } })(),
    labelB64: labels[tracking] || null,
  }));
}

// UPS returns a 1400x800 landscape GIF; the real 4x6 label is the left 1200x800 (6in x 4in at 200 dpi).
async function labelPng(b64) {
  const img = new Image();
  img.src = "data:image/gif;base64," + b64;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 800;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 1200, 800);
  if (img.height > img.width) {
    // portrait (not expected): rotate to landscape first
    ctx.translate(1200, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(img, 0, 0, 800, 1200);
  } else {
    ctx.drawImage(img, 0, 0, 1200, 800, 0, 0, 1200, 800); // crop: left 1200x800 only
  }
  return canvas.toDataURL("image/png");
}

// Pack sheet, ported 1:1 from zales_labels.py build_pack_sheets (points, letter, one page per box).
// Never shows prices, the billing account or "Box x of y".
export async function packSheetPdf(boxes, filename = "Zales dropship pack sheets.pdf") {
  const { doc } = await buildPackSheet(boxes);
  doc.save(filename);
}

async function buildPackSheet(boxes) {
  const withLabel = boxes.filter((b) => b.labelB64);
  if (!withLabel.length) throw new Error("no label images to print");
  const jsPDF = await loadJsPdf();
  const doc = new jsPDF({ unit: "pt", format: "letter", orientation: "portrait" });
  doc.setProperties({ title: "Zales dropship pack sheets" });
  const PW = 612, PH = 792, M = 36, half = PH / 2;
  const Y = (y) => PH - y; // reportlab y (from bottom) -> jsPDF y (from top)
  const gray = (g) => doc.setTextColor(g * 255, g * 255, g * 255);

  for (let n = 0; n < withLabel.length; n++) {
    const r = withLabel[n];
    if (n > 0) doc.addPage("letter", "portrait");

    // TOP HALF: label exactly 6in x 4in
    const lw = 6 * 72, lh = 4 * 72;
    doc.addImage(await labelPng(r.labelB64), "PNG", M, M, lw, lh, undefined, "FAST"); // FAST = lossless deflate; keeps barcodes exact, packet stays small
    doc.setDrawColor(153).setLineWidth(0.5);
    doc.rect(M, M, lw, lh);
    doc.setLineDashPattern([4, 3], 0);
    doc.line(M, half, PW - M, half);
    doc.setLineDashPattern([], 0);
    doc.setFont("helvetica", "normal").setFontSize(7);
    gray(0.5);
    doc.text("fold / cut", M, half - 3);

    // BOTTOM HALF: items
    let y = half - 30;
    doc.setTextColor(0, 0, 0).setFont("helvetica", "bold").setFontSize(14);
    doc.text("ITEMS IN THIS BOX", M, Y(y));
    y -= 26;
    const cols = [["PO", M], ["QTY", M + 78], ["ITEM NO", M + 112], ["SKU", M + 225], ["DESCRIPTION", M + 285], ["SIZE", PW - M - 34]];
    doc.setFont("helvetica", "bold").setFontSize(8);
    gray(0.35);
    cols.forEach(([t, x]) => doc.text(t, x, Y(y)));
    y -= 6;
    doc.setDrawColor(0).line(M, Y(y), PW - M, Y(y));
    doc.setTextColor(0, 0, 0);
    for (const it of r.items) {
      y -= 20;
      doc.setFont("helvetica", "bold").setFontSize(11).text(String(it.po || ""), M, Y(y));
      doc.setFont("helvetica", "normal").setFontSize(11).text(String(it.qty ?? ""), M + 78, Y(y));
      doc.setFontSize(9.5).text(String(it.vendor_sku || ""), M + 112, Y(y)); // ITEM NO = our style number
      doc.setFontSize(11).text(String(it.merchant_sku || ""), M + 225, Y(y)); // SKU = Signet 8-digit
      doc.setFontSize(8.5).text(String(it.description || "").slice(0, 38), M + 285, Y(y));
      doc.setFont("helvetica", "bold").setFontSize(11).text(ringSizeOf(it.vendor_sku) || "-", PW - M - 34, Y(y));
      y -= 6;
      doc.setDrawColor(204).line(M, Y(y), PW - M, Y(y));
      doc.setDrawColor(0);
    }
    // FOOTER: customer, tracking, PO(s), signature note
    doc.setDrawColor(153).line(M, Y(70), PW - M, Y(70));
    doc.setTextColor(0, 0, 0).setFont("helvetica", "bold").setFontSize(12).text(String(r.shipTo.name || ""), M, Y(54));
    doc.setFont("courier", "bold").setFontSize(10).text(String(r.tracking || ""), M + 190, Y(54));
    doc.setFont("helvetica", "normal").setFontSize(9);
    gray(0.3);
    doc.text(`PO ${r.pos.join(", ")}   |   ${r.signature ? "SIGNATURE REQUIRED" : "no signature"}, no declared value`, M, Y(40));
  }
  return { doc, boxes: withLabel };
}

// ---- One printable PDF: for each box, its label/pack sheet page, then the Signet packing slip page(s) for its PO(s).
// The packing slips come from the files the OrderStream bridge downloaded (table dropship_files).
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const poRegex = (po) => new RegExp("(?<!\\d)" + String(po).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?!\\d)");

// Finds which stored packing-slip file + page holds each PO. Returns { found: Map(po -> {fileId, bytes, pageIndexes}), missing: [po] }.
async function findSlipPages(supabase, pos, limit = 40) {
  const want = new Set(pos.map(String));
  const found = new Map();
  const { data: files, error } = await supabase
    .from("dropship_files")
    .select("file_id")
    .not("pdf_b64", "is", null)
    .order("fetched_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error("packing slips: " + error.message);
  if (files?.length) {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const workerUrl = (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    for (const f of files) {
      if (![...want].some((po) => !found.has(po))) break;
      // one file at a time: pulling 40 files' base64 in a single request is too big and fails
      const { data: row, error: e2 } = await supabase.from("dropship_files").select("pdf_b64").eq("file_id", f.file_id).single();
      if (e2) throw new Error("packing slips: " + e2.message);
      const bytes = b64ToBytes(row.pdf_b64);
      const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
      // Every page of a PO's slip: pages that carry the PO number, plus any "Page x of n" continuation pages
      // that follow them in the same file (a long order can run past one page).
      const texts = [];
      for (let i = 1; i <= pdf.numPages; i++) texts.push((await (await pdf.getPage(i)).getTextContent()).items.map((t) => t.str).join(" "));
      const hitsHere = new Map();
      for (let i = 0; i < texts.length; i++) {
        for (const po of want) {
          if (found.has(po) || !poRegex(po).test(texts[i])) continue; // whole PO number only, not inside a longer number
          if (!hitsHere.has(po)) hitsHere.set(po, new Set());
          hitsHere.get(po).add(i);
          const m = texts[i].match(/Page\s*(\d+)\s*of\s*(\d+)/i);
          if (m) for (let k = 1; k <= Number(m[2]) - Number(m[1]) && i + k < texts.length; k++) hitsHere.get(po).add(i + k);
        }
      }
      for (const [po, set] of hitsHere) found.set(po, { fileId: f.file_id, bytes, pageIndexes: [...set].sort((a, b) => a - b) });
    }
  }
  return { found, missing: [...want].filter((po) => !found.has(po)) };
}

// Slip pages are rendered to images (200 dpi JPEG) instead of copied with pdf-lib: copying a page out of
// Signet's packing-slip file drags the whole file along each time, and a 48-order day hit 5.5 GB.
async function slipPageJpeg(bytes, pageIndex, cache) {
  const key = bytes;
  if (!cache.has(key)) {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    cache.set(key, await pdfjs.getDocument({ data: bytes.slice() }).promise);
  }
  const page = await cache.get(key).getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 200 / 72 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const jpg = b64ToBytes(canvas.toDataURL("image/jpeg", 0.9).split(",")[1]);
  canvas.width = canvas.height = 0;
  return { jpg, w: base.width, h: base.height };
}

export async function packetPdf(supabase, boxes, filename = "Zales dropship print packet.pdf") {
  // One sheet per label, never two: drop any box whose tracking number is already in the packet.
  const seen = new Set();
  boxes = boxes.filter((b) => !b.tracking || (seen.has(b.tracking) ? false : (seen.add(b.tracking), true)));
  // Settings > Printer > "Dropship label size" picks the layout. Read fresh each time so a change applies right away.
  if ((await labelSizeSetting(supabase)) === "4x6") return packet4x6(supabase, boxes, filename);
  const { doc, boxes: used } = await buildPackSheet(boxes);
  const { PDFDocument } = await import("pdf-lib");
  const out = await PDFDocument.create();
  const sheet = await PDFDocument.load(doc.output("arraybuffer"));
  const allPos = [...new Set(used.flatMap((b) => b.pos.map(String)))];
  const { found, missing } = await findSlipPages(supabase, allPos);
  // Never print a packet that is missing a packing slip: someone would ship without it.
  if (missing.length) {
    const err = new Error(`Not printed: no packing slip yet for PO ${missing.join(", ")}. The robot downloads slips from OrderStream; try again after the next sync.`);
    err.missingPos = missing;
    throw err;
  }
  const sheetPages = await out.copyPages(sheet, used.map((_, n) => n));
  const pdfCache = new Map();
  let slipPages = 0;
  for (let n = 0; n < used.length; n++) {
    out.addPage(sheetPages[n]);
    for (const po of used[n].pos.map(String)) {
      const hit = found.get(po);
      if (!hit) continue;
      for (const pi of hit.pageIndexes) {
        const { jpg, w, h } = await slipPageJpeg(hit.bytes, pi, pdfCache);
        const img = await out.embedJpg(jpg);
        out.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
        slipPages++;
      }
    }
  }
  for (const d of pdfCache.values()) d.destroy?.();
  const expected = used.length + [...found.values()].reduce((t, h) => t + h.pageIndexes.length, 0); // 1 pack sheet per box + every slip page per PO
  if (out.getPageCount() !== expected || slipPages < allPos.length) throw new Error(`Packet not printed: built ${out.getPageCount()} pages, expected ${expected} (${used.length} sheets + ${expected - used.length} slip pages for ${allPos.length} POs).`);
  const bytes = await out.save();
  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { pages: out.getPageCount(), expected, missing, bytes, filename, pos: allPos, trackings: used.map((b) => b.tracking).filter(Boolean) };
}

// ---- 4x6 label printer packet --------------------------------------------------------------------------------
// settings.options.dropshipLabelSize: "letter" (default) or "4x6". Anything else counts as letter.
export async function labelSizeSetting(supabase) {
  const { data, error } = await supabase.from("settings").select("options").eq("id", 1).single();
  if (error) throw new Error("Could not read the label size setting: " + error.message);
  return data?.options?.dropshipLabelSize === "4x6" ? "4x6" : "letter";
}

// The 1200x800 landscape label turned a quarter turn clockwise = an upright 800x1200 (4x6 in at 200 dpi) page.
async function labelPortraitPng(b64) {
  const img = new Image();
  img.src = await labelPng(b64);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  canvas.height = 1200;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 800, 1200);
  ctx.translate(800, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, 0, 0, 1200, 800);
  return canvas.toDataURL("image/png");
}

const cityLine = (s) => `${s.city}, ${s.state} ${s.zip}`;

// Per box: page 1 = the label (full 4x6 page), then one 4x6 Banter-style invoice per PO, built from the stored Signet slip.
// Same safety rules as the letter packet: never print without a slip, exact page count check, one sheet per tracking number.
async function packet4x6(supabase, boxes, filename) {
  const used = boxes.filter((b) => b.labelB64);
  if (!used.length) throw new Error("no label images to print");
  const allPos = [...new Set(used.flatMap((b) => b.pos.map(String)))];
  const { found, missing } = await findSlipPages(supabase, allPos);
  if (missing.length) {
    const err = new Error(`Not printed: no packing slip yet for PO ${missing.join(", ")}. The robot downloads slips from OrderStream; try again after the next sync.`);
    err.missingPos = missing;
    throw err;
  }
  const letterHint = " Switch the label size to Letter in Settings > Printer to print this one.";
  const jsPDF = await loadJsPdf();
  const doc = new jsPDF({ unit: "pt", format: [P4W, P4H], orientation: "portrait" });
  doc.setProperties({ title: "Zales dropship 4x6 packet" });
  const pdfCache = new Map();
  let pages = 0;
  const newPage = () => { if (pages > 0) doc.addPage([P4W, P4H], "portrait"); pages++; };

  for (const b of used) {
    newPage();
    doc.addImage(await labelPortraitPng(b.labelB64), "PNG", 0, 0, P4W, P4H, undefined, "FAST");
    const shipLines = [b.shipTo.name, [b.shipTo.address1, b.shipTo.address2].filter(Boolean).join(" "), cityLine(b.shipTo), "US"];
    const service = String(b.jobs[0]?.detail?.requested_method || "UPS Ground").replace(/,.*$/, "").trim();
    for (const po of b.pos.map(String)) {
      const hit = found.get(po);
      if (hit.pageIndexes.length !== 1) throw new Error(`PO ${po}: its packing slip runs ${hit.pageIndexes.length} pages, which does not fit a 4x6 invoice.${letterHint}`);
      const poItems = b.items.filter((i) => String(i.po) === po).sort((x, y) => (x.line || 0) - (y.line || 0));
      if (!poItems.length || poItems.length > 3) throw new Error(`PO ${po}: ${poItems.length} item lines does not fit a 4x6 invoice.${letterHint}`);
      const { items, canvas, scale } = await slipPageData(hit.bytes, hit.pageIndexes[0], pdfCache);
      try {
        const s = parseSlip(items);
        if (!s.ord || !s.date || s.priceRows.length < poItems.length) {
          throw new Error(`PO ${po}: could not read the order number, date or prices off its packing slip.${letterHint}`);
        }
        newPage();
        drawInvoice4x6(doc, {
          po,
          ord: s.ord,
          date: s.date,
          service,
          bill: s.bill.length ? s.bill : shipLines,
          ship: s.ship.length ? s.ship : shipLines,
          returnFrom: s.ship.length ? s.ship.slice(0, 4) : shipLines,
          items: poItems.map((i) => ({ qty: i.qty, vendor_sku: i.vendor_sku, merchant_sku: i.merchant_sku, description: i.description, size: ringSizeOf(i.vendor_sku) })),
          priceRows: s.priceRows,
          logo: cropTrim(canvas, scale, ...SLIP_CROPS.logo),
          ordBar: cropTrim(canvas, scale, ...SLIP_CROPS.ordBar),
          retBar: cropTrim(canvas, scale, ...SLIP_CROPS.retBar),
        });
      } finally {
        canvas.width = canvas.height = 0;
      }
    }
  }
  for (const d of pdfCache.values()) d.destroy?.();
  const expected = used.length + used.reduce((t, b) => t + b.pos.length, 0); // 1 label page per box + 1 invoice per PO
  if (pages !== expected) throw new Error(`Packet not printed: built ${pages} pages, expected ${expected}.`);
  const bytes = new Uint8Array(doc.output("arraybuffer"));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { pages, expected, missing, bytes, filename, pos: allPos, trackings: used.map((b) => b.tracking).filter(Boolean), size: "4x6" };
}

// Save the finished packet (exact bytes that were downloaded) to dropship_packets. Best-effort: returns the id or null.
export async function savePacket(supabase, action, pk) {
  try {
    let bin = "";
    const u8 = pk.bytes instanceof Uint8Array ? pk.bytes : new Uint8Array(pk.bytes);
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    const { data: u } = await supabase.auth.getUser();
    const { data, error } = await supabase.from("dropship_packets").insert({
      user_email: u?.user?.email ?? null, action, filename: pk.filename, pos: pk.pos, trackings: pk.trackings,
      pages: pk.pages, expected_pages: pk.expected, pdf_b64: btoa(bin),
    }).select("id").single();
    if (error) throw error;
    return data.id;
  } catch (e) {
    console.warn("packet not saved:", e?.message || e);
    return null;
  }
}

// One PO's Signet packing slip page, pulled out of the stored OrderStream files (for reprints). Looks further back than a packet does.
export async function packingSlipPdf(supabase, po) {
  const key = String(po);
  const { found } = await findSlipPages(supabase, [key], 40);
  const hit = found.get(key);
  if (!hit) return { missing: true, po: key };
  const { PDFDocument } = await import("pdf-lib");
  const src = await PDFDocument.load(hit.bytes);
  const out = await PDFDocument.create();
  for (const pg of await out.copyPages(src, hit.pageIndexes)) out.addPage(pg);
  return { missing: false, po: key, pages: hit.pageIndexes.length, bytes: await out.save(), filename: `Packing slip PO ${key}.pdf` };
}
