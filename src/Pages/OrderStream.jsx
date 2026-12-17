import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, PackageCheck, Inbox, Tag, Printer, RotateCcw, Ban, Pause, Play, AlertTriangle, CloudDownload, FileText, Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { useSupabase } from "../components/SupaBaseProvider";
import { useAlert } from "../components/Alerts/AlertContext";
import { trackQbProcess } from "../utils/qbSyncStatus";
import { useQbSyncJobStore } from "../store/QbSyncJobStore";
import usePersistedState from "../Hooks/usePersistedState";
import { fetchUpsStatuses, refreshUpsTracking, upsChipMeta } from "../utils/upsStatus";
import { fetchAll } from "../utils/fetchAll";
import usePermissions from "../Hooks/usePermissions";
import { createOrderLabels, sandboxCheck, boxesFromStored, packSheetPdf, packetPdf, packingSlipPdf, planBoxes, mergeKey, SERVICES, savePacket } from "../utils/orderstreamLabels";

// OrderStream: Signet dropship orders synced from CommerceHub OrderStream by the
// bridge job (tools/orderstream-bridge) into dropship_jobs. Buttons: retry, void label, pause automation.
//   New     = still needs work (new, labeled, error)
//   Shipped = cleared on OrderStream (shipped, invoiced, stock_updated, done) = archive

const DONE_STATUSES = ["shipped", "invoiced", "stock_updated", "done"];
const TABS = [
  { key: "new", label: "New", icon: Inbox, statuses: ["new", "skipped"] },
  { key: "labeled", label: "Labeled", icon: Tag, statuses: ["labeled"] },
  { key: "attention", label: "Needs attention", icon: AlertTriangle, statuses: ["error"] },
  { key: "shipped", label: "Shipped", icon: PackageCheck, statuses: DONE_STATUSES },
];
const CHIP = {
  new: "bg-blue-100 text-blue-700 border-blue-300",
  labeled: "bg-indigo-100 text-indigo-700 border-indigo-300",
  shipped: "bg-emerald-100 text-emerald-700 border-emerald-300",
  invoiced: "bg-emerald-100 text-emerald-700 border-emerald-300",
  stock_updated: "bg-emerald-100 text-emerald-700 border-emerald-300",
  done: "bg-emerald-100 text-emerald-700 border-emerald-300",
  error: "bg-red-100 text-red-700 border-red-300",
  skipped: "bg-gray-100 text-gray-600 border-gray-300",
};
const QB_LABEL = { posted: "In QuickBooks", queued: "QB: queued", failed: "QB: failed", needs_review: "QB: needs review" };
const QB_CHIP = {
  posted: "bg-green-50 text-green-700 border-green-200",
  queued: "bg-gray-100 text-gray-600 border-gray-300",
  failed: "bg-red-50 text-red-700 border-red-200",
  needs_review: "bg-amber-50 text-amber-700 border-amber-200",
};
const addrText = (a) => (a ? [a.name, ...(a.lines ?? []), [a.city, [a.state, a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join("\n") : "");

// All stored detail for one order (from the OrderStream order detail page).
function OrderDetail({ r }) {
  const d = r.detail ?? {};
  const Box = ({ title, children }) => (
    <div className="rounded border bg-white p-2">
      <div className="mb-1 text-xs font-semibold uppercase text-gray-500">{title}</div>
      {children}
    </div>
  );
  const kv = [
    ["PO number", r.po_number], ["OrderStream order id", r.order_id], ["Customer order number", r.customer_order_number],
    ["Order date", fmtDate(r.order_date)], ["Status", [r.os_status, r.os_substatus].filter(Boolean).join(" / ")],
    ["Shipping method", d.ship_method_label], ["Sales division", d.sales_division], ["Merchant", d.merchant ?? r.merchant], ["Vendor", d.vendor],
    ["Tracking", r.tracking], ["Invoice number", r.invoice_number], ["QuickBooks", r.qb_status ? (QB_LABEL[r.qb_status] ?? r.qb_status) + (r.qb_error ? ` - ${r.qb_error}` : "") : null],
    ["Order total", (() => { const t = (r.items ?? []).reduce((a, i) => a + (parseFloat(i.unit_cost) || 0) * (Number(i.qty) || 0), 0); return t ? `$${t.toFixed(2)}` : null; })()],
  ];
  return (
    <div className="grid gap-2 bg-gray-50 p-3 text-xs md:grid-cols-2">
      <Box title="Order summary">
        <dl className="grid grid-cols-[10rem_1fr] gap-x-2 gap-y-0.5">
          {kv.filter(([, v]) => v).map(([k, v]) => (<Fragment key={k}><dt className="text-gray-500">{k}</dt><dd>{v}</dd></Fragment>))}
        </dl>
        {!r.detail && <div className="mt-2 text-amber-700">No OrderStream detail stored for this order yet.</div>}
      </Box>
      <Box title="Ship to">
        <div className="whitespace-pre-line">{addrText(r.ship_to)}</div>
        {r.ship_to?.phone && <div className="mt-1">Phone: {r.ship_to.phone}</div>}
      </Box>
      {d.bill_to && (
        <Box title="Bill to">
          <div className="whitespace-pre-line">{addrText(d.bill_to)}</div>
          {d.bill_to.phone && <div className="mt-1">Phone: {d.bill_to.phone}</div>}
          {d.bill_to.email && <div>Email: {d.bill_to.email}</div>}
        </Box>
      )}
      <Box title="Line items">
        <table className="w-full">
          <thead className="text-left text-gray-500"><tr><th>#</th><th>Merchant SKU</th><th>Vendor SKU</th><th>Description</th><th>Unit cost</th><th>Qty</th><th>Status</th><th>Exp. ship</th><th>Exp. delivery</th></tr></thead>
          <tbody>
            {(r.items ?? []).map((i, n) => (
              <Fragment key={n}>
                <tr className="border-t">
                  <td>{i.line}</td><td>{i.merchant_sku}</td><td>{i.vendor_sku}</td><td>{i.description}</td><td>{i.unit_cost}</td>
                  <td>{i.qty}</td><td>{i.status}</td><td>{i.expected_ship}</td><td>{i.expected_delivery}</td>
                </tr>
                {i.personalization && <tr><td></td><td colSpan={8} className="text-gray-600">Personalization: {i.personalization}</td></tr>}
              </Fragment>
            ))}
          </tbody>
        </table>
      </Box>
      <Box title="Shipments">
        {(d.shipments ?? []).length ? d.shipments.map((s, n) => (
          <div key={n}>{[s.carrier, s.service, s.tracking].filter(Boolean).join(" · ")}{s.note && <div className="text-gray-500">{s.note}</div>}</div>
        )) : <div className="text-gray-500">No shipments recorded.</div>}
      </Box>
      <Box title="Events">
        {(d.events ?? []).length ? (
          <table className="w-full">
            <tbody>
              {d.events.map((e, n) => (<tr key={n} className="border-t"><td className="pr-2">{e.event}</td><td className="pr-2 text-gray-600">{e.description}</td><td className="pr-2">{e.date}</td><td>{e.time}</td></tr>))}
            </tbody>
          </table>
        ) : <div className="text-gray-500">No events.</div>}
      </Box>
      {(d.messages ?? []).length > 0 && (
        <Box title="Messages"><pre className="whitespace-pre-wrap">{JSON.stringify(d.messages, null, 1)}</pre></Box>
      )}
      {d.source && <div className="text-gray-400 md:col-span-2">Source: {d.source}</div>}
    </div>
  );
}

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString() : "");
// A sync batch = the orders one sync inserted. They are written in one statement, so they share first_seen_at exactly.
const localDay = (d) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };
const timeOnly = (d) => new Date(d).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const batchLabel = (k) => new Date(k).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
// UPS tracking progress bar, shown right under the tracking number.
const TRACK_STEPS = ["Label made", "Picked up", "On the way", "Out for delivery", "Delivered"];
function trackStage(u) {
  const st = String(u?.status || "").toLowerCase();
  if (!u) return 1;
  if (st === "delivered") return 5;
  if (/out for delivery/.test(st)) return 4;
  if (/on the way|in transit|arrived|departed|processing|clearance/.test(st)) return 3;
  if (/we have your package|picked up|origin scan/.test(st)) return 2;
  return 1;
}
function TrackingProgress({ u, stalled }) {
  const done = trackStage(u);
  return (
    <div className="mt-1 w-56">
      <div className="flex gap-0.5">
        {TRACK_STEPS.map((n, i) => (
          <div key={n} className={`h-1.5 flex-1 rounded-sm ${i < done ? (done === 5 ? "bg-emerald-500" : "bg-blue-500") : i === done ? (stalled ? "bg-red-400" : "bg-blue-200") : "bg-gray-200"}`} />
        ))}
      </div>
      <div className="mt-0.5 flex justify-between text-[10px] leading-none text-gray-500">
        {TRACK_STEPS.map((n, i) => <span key={n} className={i < done ? "text-gray-700" : ""}>{n.replace("Out for delivery", "Out").replace("On the way", "Moving").replace("Label made", "Label")}</span>)}
      </div>
    </div>
  );
}

// Business days (Mon-Fri) between a past time and now; a package with no scan for STALL_BIZ_DAYS+ is flagged.
const STALL_BIZ_DAYS = 2;
const bizDaysSince = (t) => {
  const start = new Date(t); if (isNaN(start)) return 0;
  const now = new Date(); let n = 0;
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  while (d < end) { d.setDate(d.getDate() + 1); const w = d.getDay(); if (w !== 0 && w !== 6) n++; }
  return n;
};
const fmtTime = (d) => (d ? new Date(d).toLocaleString() : "never");

// Click-to-open month calendar for the Shipped tab. Days that had a sync are highlighted with the order count;
// days with several syncs list each sync time underneath so you can pick one.
function SyncCalendar({ batches, value, onPick, onPickDay }) { // batches: [[firstSeenAt, count], ...] newest first
  const [open, setOpen] = useState(false);
  const byDay = useMemo(() => {
    const m = new Map();
    for (const [k, n] of batches) { const d = localDay(k); m.set(d, [...(m.get(d) || []), [k, n]]); }
    return m;
  }, [batches]);
  const selDay = value ? localDay(value) : null;
  const [month, setMonth] = useState(() => { const d = value ? new Date(value) : new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  useEffect(() => { if (open && value) { const d = new Date(value); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); } }, [open, value]);
  const first = month.getDay();
  const dim = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = [...Array(first).fill(null), ...Array.from({ length: dim }, (_, i) => i + 1)];
  const keyOf = (n) => `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
  const selBatches = selDay ? byDay.get(selDay) || [] : [];
  return (
    <div className="relative">
      <button onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-2 rounded border bg-white px-3 py-1 hover:bg-gray-50" title="Pick a sync date">
        <Calendar size={14} /> {value ? batchLabel(value) : "Pick a date"}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute left-0 z-20 mt-1 w-72 rounded border bg-white p-3 shadow-lg">
            <div className="mb-2 flex items-center justify-between">
              <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="rounded p-1 hover:bg-gray-100"><ChevronLeft size={16} /></button>
              <span className="font-medium">{month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</span>
              <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="rounded p-1 hover:bg-gray-100"><ChevronRight size={16} /></button>
            </div>
            <div className="grid grid-cols-7 gap-1 text-center text-xs text-gray-400">{["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <div key={i}>{d}</div>)}</div>
            <div className="mt-1 grid grid-cols-7 gap-1 text-center text-sm">
              {cells.map((n, i) => {
                if (!n) return <div key={i} />;
                const k = keyOf(n); const list = byDay.get(k);
                const count = list ? list.reduce((a, [, c]) => a + c, 0) : 0;
                return (
                  <button
                    key={i}
                    disabled={!list}
                    onClick={() => { onPickDay(k); if (list.length === 1) setOpen(false); }}
                    className={`relative rounded py-1 ${list ? "bg-blue-50 font-medium text-blue-800 hover:bg-blue-100" : "text-gray-300"} ${k === selDay ? "ring-2 ring-blue-600" : ""}`}
                    title={list ? `${list.length} sync${list.length === 1 ? "" : "s"}, ${count} order${count === 1 ? "" : "s"}` : "No sync"}
                  >
                    {n}
                    {list && <span className="absolute -right-0.5 -top-0.5 rounded-full bg-blue-600 px-1 text-[9px] leading-3 text-white">{count}</span>}
                  </button>
                );
              })}
            </div>
            {selBatches.length > 1 && (
              <div className="mt-3 border-t pt-2 text-xs">
                <div className="mb-1 text-gray-500">Or just one sync that day</div>
                <div className="flex flex-wrap gap-1">
                  {selBatches.map(([k, n]) => (
                    <button key={k} onClick={() => { onPick(k); setOpen(false); }} className={`rounded border px-2 py-0.5 ${k === value ? "border-blue-600 bg-blue-600 text-white" : "hover:bg-gray-50"}`}>
                      {timeOnly(k)} ({n})
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default function OrderStream() {
  const { supabase } = useSupabase();
  const { role } = usePermissions();
  const isAdmin = role === "admin";
  const [tab, setTab] = usePersistedState("orderstream.tab", "new", (v) => TABS.some((t) => t.key === v));
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(() => new Set());
  const [testMode, setTestMode] = useState(false); // live labels by default; tick Test mode for the UPS sandbox
  const [service, setService] = useState("03"); // 03 Ground, 13 Next Day Air Saver, 01 Next Day Air
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null); // { kind: "ok" | "err", text }
  const [checking, setChecking] = useState(false);
  const [slips, setSlips] = useState([]); // packing slip files the bridge downloaded from OrderStream (one per sync that found new ones)
  const [bridge, setBridge] = useState({}); // dropship_settings.bridge_status written by the cloud function
  const [open, setOpen] = useState(() => new Set()); // expanded order rows
  const { showConfirm } = useAlert();
  const toggleOpen = (id) => setOpen((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const [paused, setPaused] = useState(true); // dropship_settings.paused: the runner on Brian's box obeys this

  // Latest-wins counter: a slow 30s poll must not overwrite a fresher manual
  // reload, and nothing lands after unmount.
  const loadSeq = useRef(0);
  const loadedOnce = useRef(false);
  useEffect(() => () => { loadSeq.current = -1; }, []);
  const load = useCallback(async () => {
    if (loadSeq.current < 0) loadSeq.current = 0; // StrictMode re-mount
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    // Spinner only on the first load — the 30s poll refreshes in place, no flash.
    if (!loadedOnce.current) setLoading(true);
    setErr("");
    try {
      // Paged: PostgREST caps one response at 1000 rows no matter the .limit().
      const data = await fetchAll(() => supabase
        .from("dropship_jobs")
        .select("*")
        .order("first_seen_at", { ascending: false })
        .order("order_id", { ascending: false })); // dropship_jobs has no id column; order_id is its key
      if (stale()) return;
      // QuickBooks posting status (view qb_invoice_status) merged onto each job by invoice number.
      const qbP = fetchAll(() => supabase.from("qb_invoice_status").select("invoice_number, status, last_error, attempts").order("invoice_number")).catch(() => []);
      // What UPS itself says about each label (service + signature), for the Ship method column.
      const trks = [...new Set((data ?? []).map((r) => r.tracking).filter(Boolean))];
      const upsMap = new Map();
      const chunks = [];
      for (let i = 0; i < trks.length; i += 100) chunks.push(trks.slice(i, i + 100));
      const [qb, upsChunks] = await Promise.all([
        qbP,
        Promise.all(chunks.map((c) => supabase.from("ups_tracking_status").select("tracking, raw").in("tracking", c))),
      ]);
      if (stale()) return;
      for (const { data: u } of upsChunks) for (const x of u ?? []) upsMap.set(x.tracking, x.raw);
      const m = new Map((qb ?? []).map((q) => [q.invoice_number, q]));
      setRows((data ?? []).map((r0) => { const raw = upsMap.get(r0.tracking); const r = raw ? { ...r0, ups_service: raw.service?.description ?? null, ups_sig: (raw.additionalServices || []).some((a) => /SIGNATURE/i.test(a)) } : r0; return r; }).map((r) => (r.invoice_number && m.has(r.invoice_number) ? { ...r, qb_status: m.get(r.invoice_number).status, qb_error: m.get(r.invoice_number).last_error, qb_attempts: m.get(r.invoice_number).attempts } : r)));
      loadedOnce.current = true;
    } catch (e) {
      if (!stale()) setErr(e?.message || String(e));
    }
    if (!stale()) setLoading(false);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  const loadPaused = useCallback(async () => {
    const { data } = await supabase.from("dropship_settings").select("key, value").in("key", ["paused", "bridge_status"]);
    const get = (k) => data?.find((r) => r.key === k)?.value;
    setPaused(get("paused") !== false);
    setBridge(get("bridge_status") ?? {});
  }, [supabase]);
  useEffect(() => { loadPaused(); }, [loadPaused]);


  const loadSlips = useCallback(async () => {
    const { data } = await supabase.from("dropship_files").select("file_id, file_name, fetched_at, bytes, note").not("bytes", "is", null).order("fetched_at", { ascending: false }).limit(50);
    setSlips(data ?? []);
  }, [supabase]);
  useEffect(() => { loadSlips(); }, [loadSlips]);

  async function downloadSlip(f) {
    try {
      const { data, error } = await supabase.from("dropship_files").select("pdf_b64").eq("file_id", f.file_id).single();
      if (error || !data?.pdf_b64) throw new Error(error?.message || "No stored PDF for this file.");
      const bytes = Uint8Array.from(atob(data.pdf_b64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      window.open(url, "_blank"); // view in a new tab; download from the viewer
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    }
  }

  // A sync's own slip file is matched by download time; when none matches (OrderStream published the slips later),
  // look each of the sync's POs up in all stored slip files and download them together as one PDF.
  async function downloadSyncSlips(key) {
    setNote(null);
    try {
      const pos = [...new Set(rows.filter((r) => r.first_seen_at === key).map((r) => String(r.po_number)).filter(Boolean))];
      const { PDFDocument } = await import("pdf-lib");
      const out = await PDFDocument.create();
      const missing = [];
      for (const po of pos) {
        const res = await packingSlipPdf(supabase, po);
        if (res.missing) { missing.push(po); continue; }
        const src = await PDFDocument.load(res.bytes);
        for (const pg of await out.copyPages(src, src.getPageIndices())) out.addPage(pg);
      }
      logPrint("sync_slips_download", { pos, pages: out.getPageCount(), note: `sync ${key}` });
      if (!out.getPageCount()) { setNote({ kind: "err", text: `No stored packing slip found for PO ${missing.join(", ")}.` }); return; }
      const url = URL.createObjectURL(new Blob([await out.save()], { type: "application/pdf" }));
      const a = document.createElement("a");
      a.href = url; a.download = `Packing slips ${batchLabel(key)}.pdf`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (missing.length) setNote({ kind: "err", text: `Packing slip not found for PO ${missing.join(", ")}.` });
    } catch (e) { setNote({ kind: "err", text: "Packing slips: " + (e.message || e) }); }
  }

  // Print one PO's Signet packing slip (pulled from the files OrderStream sent). Opens the print dialog.
  async function printSlip(r) {
    setNote(null);
    try {
      const res = await packingSlipPdf(supabase, r.po_number);
      logPrint("slip_print", { pos: [r.po_number], pages: res.missing ? 0 : res.pages, note: res.missing ? "slip not stored" : null });
      if (res.missing) {
        setNote({ kind: "err", text: `Packing slip for PO ${r.po_number} is not stored yet. Orders and their slips come in with the 9 AM sync; use Check OrderStream now if this one is newer.` });
        return;
      }
      const url = URL.createObjectURL(new Blob([res.bytes], { type: "application/pdf" }));
      const f = document.createElement("iframe");
      f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
      f.src = url;
      f.onload = () => {
        try { f.contentWindow.focus(); f.contentWindow.print(); }
        catch { window.open(url, "_blank"); }
        setTimeout(() => { URL.revokeObjectURL(url); f.remove(); }, 60000);
      };
      document.body.appendChild(f);
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    }
  }

  // the list reloads itself; there is no Refresh button
  useEffect(() => {
    const t = setInterval(() => { load(); loadPaused(); }, 30000);
    return () => clearInterval(t);
  }, [load, loadPaused]);

  // asks the cloud function to pull new orders from OrderStream now (and finish labeled ones if automation is on)
  async function checkNow() {
    setChecking(true);
    setNote(null);
    try {
      const { data, error } = await supabase.functions.invoke("orderstream-bridge", { body: { action: "check" } });
      if (error) {
        let msg = error.message;
        try { msg = (await error.context.json()).error || msg; } catch { /* keep message */ }
        throw new Error(msg);
      }
      setNote({ kind: "ok", text: `Checked OrderStream: ${data.seen} open, ${data.inserted} new.${data.run?.processed ? ` ${data.run.processed} order step(s) completed.` : ""}` });
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    } finally {
      await Promise.all([load(), loadPaused(), loadSlips()]);
      setChecking(false);
    }
  }

  async function togglePause() {
    const next = !paused;
    if (!next && !(await showConfirm("Resume automation? The runner will ship, invoice and clear labeled orders on OrderStream.", { title: "Automation", confirmText: "Resume" }))) return;
    const { error } = await supabase.from("dropship_settings").update({ value: next, updated_at: new Date().toISOString() }).eq("key", "paused");
    if (error) setNote({ kind: "err", text: error.message });
    else setPaused(next);
  }

  async function retryQb() {
    const { data, error } = await supabase.rpc("qb_retry_failed_invoices");
    if (error) setNote({ kind: "err", text: error.message });
    else { setNote({ kind: "ok", text: `${data} invoice(s) re-queued for QuickBooks.` }); load(); }
  }

  async function retry(r) {
    const back = r.prev_status ?? (r.tracking ? "labeled" : "new");
    const { error } = await supabase.from("dropship_jobs").update({ status: back, error: null, updated_at: new Date().toISOString() }).eq("order_id", r.order_id);
    if (error) setNote({ kind: "err", text: error.message }); else load();
  }

  async function voidLabel(r) {
    if (!(await showConfirm(`Void the UPS label ${r.tracking} for PO ${r.po_number}? The order goes back to New.`, { title: "Void label", confirmText: "Void" }))) return;
    try {
      const { data: lab, error: e1 } = await supabase.from("ups_labels").select("shipment_ups_id").eq("tracking", r.tracking).is("voided_at", null).maybeSingle();
      if (e1 || !lab?.shipment_ups_id) throw new Error(e1?.message || "Stored label not found; void it in UPS.");
      const { data, error } = await supabase.functions.invoke("ups-ship", { body: { action: "void", shipmentId: lab.shipment_ups_id, test: false } });
      if (error || data?.error) throw new Error(error?.message || data.error);
      const { error: e3 } = await supabase.from("dropship_jobs").update({ status: "new", tracking: null, ship_method: null, error: null, updated_at: new Date().toISOString() }).eq("order_id", r.order_id);
      if (e3) throw new Error("Voided at UPS but status did not save: " + e3.message);
      setNote({ kind: "ok", text: `Label ${r.tracking} voided. PO ${r.po_number} is back to New.` });
      load();
    } catch (e) { setNote({ kind: "err", text: e.message }); }
  }


  const counts = useMemo(() => {
    const c = {};
    for (const t of TABS) c[t.key] = rows.filter((r) => t.statuses.includes(r.status)).length;
    return c;
  }, [rows]);

  
  // POs still to label that go to the same name + address: they can ship in one box.
  const mergeGroups = useMemo(() => {
    const m = new Map();
    for (const r of rows) {
      if (!(r.status === "new" || (r.status === "error" && !r.tracking))) continue;
      const k = mergeKey(r); if (!k) continue;
      m.set(k, [...(m.get(k) || []), r]);
    }
    return [...m.entries()].filter(([, v]) => v.length > 1);
  }, [rows]);
  const mergeable = useMemo(() => new Map(mergeGroups.flatMap(([k, v], i) => v.map((r) => [r.order_id, { k, n: i + 1, size: v.length }]))), [mergeGroups]);

  const shown = useMemo(() => {
    const statuses = TABS.find((t) => t.key === tab).statuses;
    const needle = q.trim().toLowerCase();
    return rows
      .filter((r) => statuses.includes(r.status))
      .filter((r) => {
        if (!needle) return true;
        const hay = [
          r.po_number, r.order_id, r.tracking, r.invoice_number, r.ship_to?.name, r.ship_to?.city, r.ship_to?.zip,
          ...(r.items ?? []).flatMap((i) => [i.vendor_sku, i.merchant_sku]),
        ].join(" ").toLowerCase();
        return hay.includes(needle);
      });
  }, [rows, tab, q]);

  const canLabel = (r) => r.status === "new" || (r.status === "error" && !r.tracking);
  // Same name + address = one box, always. Ticking one PO of a group brings its mates along, even ones hidden by a filter.
  const selectedRows = useMemo(() => {
    const ids = new Set(sel);
    for (const r of rows) {
      const m = mergeable.get(r.order_id);
      if (m && sel.has(r.order_id)) for (const x of mergeGroups.find(([k]) => k === m.k)?.[1] ?? []) ids.add(x.order_id);
    }
    return rows.filter((r) => ids.has(r.order_id) && canLabel(r));
  }, [rows, sel, mergeable, mergeGroups]);
  // Shipped tab: orders grouped by sync batch (what one sync pulled in, with that sync's packing slip), newest first.
  // View = "all" (everything, one long scroll), "day:YYYY-MM-DD" (every sync that day, stacked) or one sync's key.
  const [day, setDay] = useState(null);
  const shippedDays = useMemo(() => {
    if (tab !== "shipped") return [];
    const m = new Map();
    for (const r of shown) m.set(r.first_seen_at, (m.get(r.first_seen_at) || 0) + 1);
    return [...m.entries()].sort((a, b) => (new Date(a[0]) < new Date(b[0]) ? 1 : -1)); // [[batchKey, count], ...]
  }, [shown, tab]);
  const dayGroups = useMemo(() => {
    const m = new Map();
    for (const [k, n] of shippedDays) { const d = localDay(k); m.set(d, [...(m.get(d) || []), [k, n]]); }
    return [...m.entries()]; // newest day first
  }, [shippedDays]);
  const view = (() => {
    if (tab !== "shipped" || !shippedDays.length) return null;
    if (day === "all") return "all";
    if (day?.startsWith("day:") && dayGroups.some(([d]) => d === day.slice(4))) return day;
    if (day && shippedDays.some(([k]) => k === day)) return day;
    return `day:${dayGroups[0][0]}`; // default: the newest day, all of its syncs
  })();
  const visibleKeys = !view ? [] : view === "all" ? shippedDays.map(([k]) => k)
    : view.startsWith("day:") ? (dayGroups.find(([d]) => d === view.slice(4))?.[1] ?? []).map(([k]) => k) : [view];
  const firstIdx = visibleKeys.length ? shippedDays.findIndex(([k]) => k === visibleKeys[0]) : -1;
  const lastIdx = visibleKeys.length ? shippedDays.findIndex(([k]) => k === visibleKeys[visibleKeys.length - 1]) : -1;
  const slipsFor = (key) => slips.filter((f) => { const d = new Date(key) - new Date(f.fetched_at); return d >= -2000 && d <= 5 * 60 * 1000; }); // a sync stores its slip a moment before its orders
  // flat list for the table: a header marker, then that sync's orders
  const tableRows = tab === "shipped" && visibleKeys.length
    ? visibleKeys.flatMap((k) => { const rs = shown.filter((r) => r.first_seen_at === k); return [{ __header: true, key: k, n: rs.length }, ...rs]; })
    : shown;
  const selectable = shown.filter(canLabel);
  const allSelected = selectable.length > 0 && selectable.every((r) => sel.has(r.order_id));
  const toggleAll = () => setSel(allSelected ? new Set() : new Set(selectable.map((r) => r.order_id)));
  const toggle = (id) => setSel((p) => {
    const n = new Set(p);
    const m = mergeable.get(id);
    const ids = m ? (mergeGroups.find(([k]) => k === m.k)?.[1] ?? []).map((x) => x.order_id) : [id];
    const on = !n.has(id);
    ids.forEach((x) => (on ? n.add(x) : n.delete(x)));
    return n;
  });

  // Audit trail of everything that prints or downloads packets/slips (table dropship_print_log). Never blocks the work.
  async function logPrint(action, { pos = [], trackings = [], pages = null, note = null, packet = null } = {}) {
    try {
      const { data: u } = await supabase.auth.getUser();
      const packet_id = packet ? await savePacket(supabase, action, packet) : null;
      const row = { user_email: u?.user?.email ?? null, action, pos: pos.map(String), trackings, pages, note };
      const { error } = await supabase.from("dropship_print_log").insert(packet_id ? { ...row, packet_id } : row);
      if (error && packet_id) await supabase.from("dropship_print_log").insert(row); // packet_id column not migrated yet
    } catch { /* logging must never break printing */ }
  }

  async function makeLabels() {
    setNote(null);
    let packNote = "";
    try {
      const plan = planBoxes(selectedRows); // validates ship-to, packaging, parse problems
      logPrint("create_labels_click", { pos: plan.flatMap((b) => b.pos), note: `${testMode ? "TEST " : ""}${plan.length} box(es), busy=${busy}` });
      const who = plan.map((b) => `${b.shipTo.name} (PO ${b.pos.join(", ")}, ${b.weightLbs} lb${b.unconfirmed ? ", UNCONFIRMED box size" : ""})`).join("\n");
      const svc = SERVICES.find((x) => x.code === service)?.label;
      setBusy(true);
      if (!testMode) {
        // same order as the Python script: sandbox every box first, abort on any failure, then ask
        await sandboxCheck(supabase, plan, service);
        const warn = plan.some((b) => b.unconfirmed) ? "\n\nWARNING: some box weights are unconfirmed with the team." : "";
        if (!(await showConfirm(`Sandbox OK for all boxes.\n\nBUY ${plan.length} REAL UPS label(s) (${svc}), billed to Zales Y81323:\n${who}${warn}\n\nThis cannot be undone except by voiding.`, { title: "Buy UPS labels", confirmText: "Buy labels" }))) {
          setBusy(false);
          return;
        }
      }
      // Tracked in the site-wide job widget: survives navigation, and after a reload it shows as "interrupted" instead of vanishing.
      // Each box saves its own label + job status the moment UPS returns, so an interrupted run can be refreshed, not re-bought.
      const res = await trackQbProcess(supabase,
        { type: "ups-labels", label: `${testMode ? "Test " : ""}UPS labels (${plan.length} box${plan.length === 1 ? "" : "es"})`, total: plan.length, source: "orderstream", action: "ups-labels" },
        (procId) => createOrderLabels(supabase, plan, { test: testMode, service, onProgress: (done, total) => useQbSyncJobStore.getState().updateProcess(procId, { done, total, phase: `Label ${done} of ${total}` }) }),
        (r) => ({ summary: { labels: r.boxes.length }, status: r.jobUpdateErrors.length ? "error" : "done", message: `Finished: ${r.boxes.length} UPS label(s)` })
      );
      const pk = await packetPdf(supabase, res.boxes, `${testMode ? "TEST " : ""}Zales dropship print packet ${(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })()}.pdf`);
      if (!testMode) await markPrinted(res.boxes.flatMap((b) => b.jobs));
      logPrint(testMode ? "create_labels_test_packet" : "create_labels_packet", { packet: pk, pos: res.boxes.flatMap((b) => b.pos), trackings: res.boxes.map((b) => b.tracking), pages: pk.pages, note: `${res.boxes.length} box(es)` });
      packNote = pk.missing.length ? ` Packing slip not found for PO ${pk.missing.join(", ")}: print those from OrderStream.` : "";
      setSel(new Set());
      const tr = res.boxes.map((b) => b.tracking).join(", ");
      setNote({
        kind: res.jobUpdateErrors.length ? "err" : "ok",
        text: testMode
          ? `Test labels made for ${plan.length} box(es) (${tr}). Check the PDF layout. Nothing was billed, saved or changed.${packNote}`
          : res.jobUpdateErrors.length
            ? `Labels bought (${tr}) but the order status did not save: ${res.jobUpdateErrors.join("; ")}. Do NOT buy again; reprint from the stored label.`
            : `Labels bought: ${tr}. Orders marked labeled. Print the packet (label + packing slip per box).${packNote}`,
      });
      if (!testMode) { await load(); await loadBatches(); }
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    } finally {
      setBusy(false);
    }
  }

  // Remember which orders had their packet printed (never in test mode) so the list can grey them out.
  async function markPrinted(jobs) {
    const ids = jobs.map((j) => j.order_id);
    if (!ids.length) return;
    const now = new Date().toISOString();
    const { error } = await supabase.from("dropship_jobs").update({ printed_at: now }).in("order_id", ids);
    if (error) setErr("Printed, but could not save the printed mark: " + error.message);
    else setRows((prev) => prev.map((x) => (ids.includes(x.order_id) ? { ...x, printed_at: now } : x)));
  }

  // Label batches: everything labeled on the same calendar day is one batch (one print packet for the day's orders). Each batch can re-download its print packet (label + packing slip per box).
  const [batches, setBatches] = useState([]); // [{ key, at, oldest, trackings }] newest first
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(null);
  const [poText, setPoText] = useState("");
  const loadBatches = useCallback(async () => {
    const { data } = await supabase.from("ups_labels").select("tracking, created_at").is("voided_at", null).order("created_at", { ascending: false }).limit(500);
    const out = [];
    const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
    for (const l of data ?? []) { // newest first; one batch per calendar day
      const k = dayOf(l.created_at);
      const last = out[out.length - 1];
      if (last && last.key === k) { last.trackings.push(l.tracking); last.oldest = l.created_at; }
      else out.push({ key: k, at: l.created_at, oldest: l.created_at, trackings: [l.tracking] });
    }
    setBatches(out);
  }, [supabase]);
  useEffect(() => { loadBatches(); }, [loadBatches]);

  // UPS tracking: statuses refresh server-side every 4 hours; this reads them and can force a refresh.
  const [ups, setUps] = useState(null); // Map<TRACKING,row> | null
  const [upsBusy, setUpsBusy] = useState(false);
  const loadUps = useCallback(async () => { setUps(await fetchUpsStatuses(supabase)); }, [supabase]);
  useEffect(() => { loadUps(); }, [loadUps]);
  const upsFor = (r) => (r.tracking && ups ? ups.get(String(r.tracking).trim().toUpperCase()) : null);
  const stallOf = (r) => {
    const s = upsFor(r);
    if (!s || s.status === "Delivered" || /cancel|void/i.test(s.status || "")) return 0;
    const since = s.last_event_at || r.last_step_at || r.updated_at;
    const n = since ? bizDaysSince(since) : 0;
    return n >= STALL_BIZ_DAYS ? n : 0;
  };
  async function refreshUps() {
    setUpsBusy(true);
    try { const res = await refreshUpsTracking(supabase); await loadUps(); setNote({ kind: "ok", text: `UPS checked ${res.checked} package(s), ${res.delivered} delivered.` }); }
    catch (e) { setNote({ kind: "err", text: "UPS refresh failed: " + e.message }); }
    finally { setUpsBusy(false); }
  }
  const batchJobs = (b) => rows.filter((r) => r.tracking && b.trackings.includes(r.tracking));
  // ups_labels also holds labels made elsewhere in the PLM (shipments, samples): only batches with OrderStream orders belong here
  const orderBatches = useMemo(() => batches.filter((b) => rows.some((r) => r.tracking && b.trackings.includes(r.tracking))), [batches, rows]);
  async function printBatch(b) {
    setNote(null); setBatchBusy(b.key);
    try {
      const jobs = batchJobs(b);
      if (!jobs.length) throw new Error("No orders found for this batch.");
      const boxes = await boxesFromStored(supabase, jobs);
      const d = new Date(b.oldest);
      const stamp = b.key;
      const pk = await packetPdf(supabase, boxes, `Zales dropship print packet ${stamp}.pdf`);
      logPrint("batch_reprint", { packet: pk, pos: boxes.flatMap((x) => x.pos), trackings: boxes.map((x) => x.tracking), pages: pk.pages, note: `batch ${b.key}` });
      if (pk.missing.length) setNote({ kind: "err", text: `Packing slip not found for PO ${pk.missing.join(", ")}.` });
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    } finally {
      setBatchBusy(null);
    }
  }

  // Packet (label + packing slip) for just the POs typed in. Refuses if any slip is missing, like every packet.
  async function printPoList() {
    setNote(null); setBatchBusy("pos");
    try {
      const want = new Set((poText.match(/\d{6,}/g) || []));
      if (!want.size) throw new Error("Type or paste PO numbers first.");
      const jobs = rows.filter((r) => want.has(String(r.po_number)) && r.tracking);
      const gone = [...want].filter((po) => !jobs.some((r) => String(r.po_number) === po));
      if (gone.length) throw new Error(`No labeled order found for PO ${gone.join(", ")}.`);
      const boxes = await boxesFromStored(supabase, jobs);
      const pk = await packetPdf(supabase, boxes, `Zales dropship print packet (${jobs.length} POs).pdf`);
      logPrint("po_list_packet", { packet: pk, pos: boxes.flatMap((x) => x.pos), trackings: boxes.map((x) => x.tracking), pages: pk.pages });
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    } finally {
      setBatchBusy(null);
    }
  }

  async function reprint(r) {
    setNote(null);
    try {
      const boxes = await boxesFromStored(supabase, [r]);
      const pk = await packetPdf(supabase, boxes, `OrderStream PO ${r.po_number} print packet.pdf`);
      logPrint("order_reprint", { packet: pk, pos: [r.po_number], trackings: [r.tracking], pages: pk.pages });
      await markPrinted(boxes.flatMap((b) => b.jobs));
      if (pk.missing.length) setNote({ kind: "err", text: `Packing slip not found for PO ${pk.missing.join(", ")}.` });
    } catch (e) {
      setNote({ kind: "err", text: e.message });
    }
  }

  const stalledPkgs = ups ? rows.filter((r) => DONE_STATUSES.includes(r.status) && r.tracking && stallOf(r)).sort((x, y) => stallOf(y) - stallOf(x)) : [];

  return (
    <div className="p-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">OrderStream</h1>
        <span className="text-xs text-gray-500">
          Last checked OrderStream: {fmtTime(bridge.last_sync)}. Automation is {paused ? "off" : "on"}.
        </span>
        {bridge.needs_login && (
          <span className="rounded border border-red-300 bg-red-50 px-2 py-0.5 text-xs text-red-700">
            OrderStream login needed. {bridge.message}
          </span>
        )}
        {ups && (
          <span
            title={stalledPkgs.length ? stalledPkgs.slice(0, 15).map((r) => `PO ${r.po_number}: ${stallOf(r)}d, ${upsFor(r)?.last_event || upsFor(r)?.status || "no scan"}`).join("\n") : "UPS checks every 4 hours"}
            className={`inline-flex items-center gap-2 rounded border px-2 py-0.5 text-xs ${stalledPkgs.length ? "border-red-300 bg-red-50 text-red-800" : "border-green-300 bg-green-50 text-green-800"}`}
          >
            {stalledPkgs.length ? `UPS: ${stalledPkgs.length} with no movement in ${STALL_BIZ_DAYS}+ business days` : "UPS: all moving or delivered"}
            <button onClick={refreshUps} disabled={upsBusy} className="rounded border bg-white px-1.5 py-0.5 text-gray-700 hover:bg-gray-50 disabled:opacity-50">{upsBusy ? "Checking..." : "Refresh"}</button>
          </span>
        )}
        <button
          onClick={togglePause}
          className={`ml-auto inline-flex items-center gap-1 rounded border px-2 py-1 text-sm ${paused ? "border-amber-400 bg-amber-50 text-amber-800" : "border-emerald-400 bg-emerald-50 text-emerald-800"}`}
        >
          {paused ? <Play size={14} /> : <Pause size={14} />} {paused ? "Automation: Off (turn on)" : "Automation: On (turn off)"}
        </button>
        <button onClick={checkNow} disabled={checking} className="inline-flex items-center gap-1 rounded border px-2 py-1 text-sm hover:bg-gray-50 disabled:opacity-50">
          <CloudDownload size={14} className={checking ? "animate-pulse" : ""} /> {checking ? "Checking..." : "Check OrderStream now"}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`inline-flex items-center gap-1 rounded border px-3 py-1 text-sm ${tab === t.key ? "bg-gray-900 text-white" : "hover:bg-gray-50"}`}
          >
            <t.icon size={14} /> {t.label} <span className="opacity-70">({counts[t.key] ?? 0})</span>
          </button>
        ))}
        <div className="relative ml-auto">
          <Search size={14} className="absolute left-2 top-2 text-gray-400" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="PO, SKU, name, tracking"
            className="w-64 rounded border py-1 pl-7 pr-2 text-sm"
          />
        </div>
      </div>

      {tab === "new" && !!orderBatches.length && (
        <div className="text-sm">
          <button onClick={() => setBatchOpen((v) => !v)} className="inline-flex items-center gap-1 text-blue-700 hover:underline">
            <Printer size={14} /> Label batch history ({orderBatches.length})
          </button>
          {batchOpen && (
            <div className="mt-1 max-h-72 overflow-y-auto rounded border bg-white p-2 text-xs">
              {orderBatches.map((b) => {
                const n = batchJobs(b).length;
                return (
                  <div key={b.key} className="flex items-center gap-3 py-1">
                    <span className="font-medium">{new Date(b.oldest).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</span>
                    <span className="text-gray-500">{b.trackings.length} label{b.trackings.length === 1 ? "" : "s"} · {n} order{n === 1 ? "" : "s"}</span>
                    <button onClick={() => printBatch(b)} disabled={batchBusy === b.key || !n} className="inline-flex items-center gap-1 text-blue-600 hover:underline disabled:text-gray-400">
                      <FileText size={12} /> {batchBusy === b.key ? "Building..." : "Print packet PDF"}
                    </button>
                  </div>
                );
              })}
              <div className="mt-2 flex items-center gap-2 border-t pt-2">
                <input value={poText} onChange={(e) => setPoText(e.target.value)} placeholder="Paste PO numbers (any separator)" className="w-80 rounded border px-2 py-1" />
                <button onClick={printPoList} disabled={batchBusy === "pos" || !poText.trim()} className="inline-flex items-center gap-1 text-blue-600 hover:underline disabled:text-gray-400">
                  <FileText size={12} /> {batchBusy === "pos" ? "Building..." : "Print packet for these POs"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "new" && (
        <div className="flex flex-wrap items-center gap-3 rounded border bg-gray-50 p-2 text-sm">
          <button
            onClick={makeLabels}
            disabled={busy || !selectedRows.length}
            className="inline-flex items-center gap-1 rounded bg-gray-900 px-3 py-1 text-white disabled:opacity-40"
          >
            <Tag size={14} /> {busy ? "Working..." : `Make labels (${selectedRows.length})`}
          </button>
          <label className="inline-flex items-center gap-1">
            <input type="checkbox" checked={testMode} onChange={(e) => setTestMode(e.target.checked)} /> Test mode (UPS sandbox)
          </label>
          <select value={service} onChange={(e) => setService(e.target.value)} className="rounded border px-1 py-0.5">
            {SERVICES.map((x) => (
              <option key={x.code} value={x.code}>{x.label}</option>
            ))}
          </select>
          {!testMode && <span className="text-red-600">LIVE: buys real labels billed to Zales</span>}
        </div>
      )}
      {note && (
        <div className={`rounded border p-2 text-sm ${note.kind === "ok" ? "border-emerald-300 bg-emerald-50 text-emerald-800" : "border-red-300 bg-red-50 text-red-700"}`}>
          {note.text}
        </div>
      )}

      {tab === "labeled" && !!shown.length && (
        <div className="text-xs text-gray-500">With Automation on, these are shipped and invoiced on OrderStream for you. Void cancels the UPS label.</div>
      )}
      {err && <div className="rounded border border-red-300 bg-red-50 p-2 text-sm text-red-700">{err}</div>}

      {tab === "shipped" && !!shippedDays.length && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <button onClick={() => setDay(shippedDays[lastIdx + 1][0])} disabled={lastIdx < 0 || lastIdx >= shippedDays.length - 1} className="inline-flex items-center gap-1 rounded border border-blue-600 bg-blue-600 px-3 py-1 font-medium text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 disabled:shadow-none disabled:hover:bg-gray-100" title="Go to the previous (older) sync"><ChevronLeft size={14} /> Older</button>
          <SyncCalendar batches={shippedDays} value={visibleKeys[0] ?? null} onPickDay={(d) => setDay(`day:${d}`)} onPick={setDay} />
          <select value={view ?? ""} onChange={(e) => setDay(e.target.value)} className="rounded border px-2 py-1" title="Choose all syncs, a whole day, or one sync">
            <option value="all">All syncs (scroll through everything)</option>
            {dayGroups.map(([d, list]) => (
              <optgroup key={d} label={batchLabel(`${d}T12:00:00`).split(",").slice(0, 3).join(",")}>
                {list.length > 1 && <option value={`day:${d}`}>All {list.length} syncs that day ({list.reduce((a, [, n]) => a + n, 0)} orders)</option>}
                {list.map(([k, n]) => <option key={k} value={k}>{timeOnly(k)} sync ({n} order{n === 1 ? "" : "s"})</option>)}
              </optgroup>
            ))}
          </select>
          <button onClick={() => setDay(shippedDays[firstIdx - 1][0])} disabled={firstIdx <= 0} className="inline-flex items-center gap-1 rounded border border-blue-600 bg-blue-600 px-3 py-1 font-medium text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-gray-100 disabled:text-gray-400 disabled:shadow-none disabled:hover:bg-gray-100" title="Go to the next (newer) sync">Newer <ChevronRight size={14} /></button>
          <span className="text-gray-500">Showing {visibleKeys.length} of {shippedDays.length} sync{shippedDays.length === 1 ? "" : "s"}</span>
        </div>
      )}

      {rows.some((r) => r.qb_status === "failed" || r.qb_status === "needs_review") && (
        <div className="rounded border border-red-200 bg-red-50 p-2 text-sm text-red-700">
          {rows.filter((r) => r.qb_status === "failed" || r.qb_status === "needs_review").length} invoice(s) did not reach QuickBooks - see the QB badge on the order or Settings > OrderStream activity.
          {isAdmin && rows.some((r) => r.qb_status === "failed") && (
            <button onClick={retryQb} className="ml-2 inline-flex items-center gap-1 rounded border border-red-300 bg-white px-2 py-0.5 text-xs font-medium text-red-700 hover:bg-red-100">
              <RotateCcw size={12} /> Retry
            </button>
          )}
        </div>
      )}
      <div className="overflow-x-auto rounded border">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500">
            <tr>
              {tab === "new" && (
                <th className="w-8 p-2">
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={!selectable.length} title="Select all" />
                </th>
              )}
              <th className="p-2">PO</th>
              <th className="p-2">Order date</th>
              <th className="p-2">Items</th>
              <th className="p-2">Ship to</th>
              <th className="p-2">Ship method</th>
              <th className="p-2">Status</th>
              <th className="p-2">Tracking</th>
              <th className="p-2">Invoice</th>
            </tr>
          </thead>
          <tbody>
            {tableRows.map((r) => r.__header ? (
              <tr key={`batch-${r.key}`} className="border-t-2 border-blue-200 bg-blue-50">
                <td colSpan={8} className="p-2 text-sm">
                  <span className="font-medium">Synced {batchLabel(r.key)}</span>
                  <span className="ml-2 text-gray-600">{r.n} order{r.n === 1 ? "" : "s"} in this batch</span>
                  <span className="ml-3 text-xs">
                    {slipsFor(r.key).length ? slipsFor(r.key).map((f) => (
                      <button key={f.file_id} onClick={() => downloadSlip(f)} className="mr-3 inline-flex items-center gap-1 text-blue-700 hover:underline" title={`Fetched ${fmtTime(f.fetched_at)}`}>
                        <FileText size={12} /> Packing slip PDF
                      </button>
                    )) : (
                      <>
                        <span className="mr-2 text-gray-500">No packing slip came with this sync</span>
                        <button onClick={() => downloadSyncSlips(r.key)} className="inline-flex items-center gap-1 text-blue-700 hover:underline" title="Looks up each of this sync's POs in the stored slip files">
                          <FileText size={12} /> Find slips by PO
                        </button>
                      </>
                    )}
                  </span>
                </td>
              </tr>
            ) : (
              <Fragment key={r.order_id}>
              <tr
                className={`border-t align-top cursor-pointer hover:bg-gray-50 ${open.has(r.order_id) ? "bg-gray-50" : ""} ${r.printed_at && tab !== "shipped" ? "opacity-50" : ""}`}
                onClick={(e) => { if (!e.target.closest("button, a, input, select")) toggleOpen(r.order_id); }}
              >
                {tab === "new" && (
                  <td className="p-2">
                    {canLabel(r) && <input type="checkbox" checked={sel.has(r.order_id)} onChange={() => toggle(r.order_id)} />}
                  </td>
                )}
                <td className="p-2 font-medium">
                  <button onClick={() => toggleOpen(r.order_id)} className="text-blue-700 hover:underline" title="Click for order details">
                    {r.po_number}
                  </button>
                  <div className="text-xs font-normal text-gray-400">order {r.order_id}</div>
                  <button onClick={() => (r.tracking ? reprint(r) : printSlip(r))} className="mt-0.5 flex items-center gap-1 text-xs font-normal text-blue-600 hover:underline" title={r.tracking ? `Print the UPS label + Signet packing slip for PO ${r.po_number}` : `Print the Signet packing slip for PO ${r.po_number} (no label yet)`}>
                    <FileText size={12} /> {r.tracking ? "Print label + packing slip" : "Print packing slip"}
                  </button>
                  {r.printed_at && (
                    <div className="mt-0.5 inline-block rounded bg-gray-200 px-1.5 text-xs font-normal text-gray-700" title="Packet already printed. Use Reprint to print again.">
                      Printed {fmtTime(r.printed_at)}
                    </div>
                  )}
                  {mergeable.has(r.order_id) && (
                    <div className="mt-0.5 inline-block rounded bg-purple-100 px-1.5 text-xs font-normal text-purple-800" title="Same name and address as another open PO">
                      Mergeable: group {mergeable.get(r.order_id).n} ({mergeable.get(r.order_id).size} POs)
                    </div>
                  )}
                </td>
                <td className="p-2">{fmtDate(r.order_date)}</td>
                <td className="p-2">
                  {(r.items ?? []).map((i) => (
                    <div key={i.item_id}>
                      {i.vendor_sku} <span className="text-gray-500">x{i.qty}</span>
                    </div>
                  ))}
                </td>
                <td className="p-2">
                  {r.ship_to?.name}
                  <div className="text-xs text-gray-500">
                    {[r.ship_to?.city, r.ship_to?.state, r.ship_to?.zip].filter(Boolean).join(", ")}
                  </div>
                </td>
                <td className="p-2 text-xs">
                  {r.detail?.requested_method
                    ? <span className={/^ups ground$/i.test(r.detail.requested_method) ? "text-gray-700" : "rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900"}>{r.detail.requested_method}</span>
                    : <span className="text-gray-400">not loaded</span>}
                  {r.tracking && (() => {
                    const need = /signature required/i.test(r.detail?.requested_method || "");
                    if (r.ups_service == null) return <div className="text-[11px] text-gray-400">label: UPS not reported yet</div>;
                    const bad = need && !r.ups_sig;
                    return <div className={`text-[11px] ${bad ? "font-semibold text-red-700" : "text-green-700"}`}>label: {r.ups_service}{r.ups_sig ? ", signature" : ""}{bad ? " - MISSING SIGNATURE" : ""}</div>;
                  })()}
                </td>
                <td className="p-2">
                  <span className={`rounded border px-2 py-0.5 text-xs ${CHIP[r.status] ?? CHIP.new}`}>{r.status.replace("_", " ")}</span>
                  {r.error && <div className="mt-1 max-w-xs text-xs text-red-600">{r.error}</div>}
                  {r.status === "error" && (
                    <button onClick={() => retry(r)} className="mt-1 inline-flex items-center gap-1 text-xs text-blue-600 hover:underline">
                      <RotateCcw size={12} /> Retry
                    </button>
                  )}
                  {r.problems?.length > 0 && <div className="mt-1 max-w-xs text-xs text-amber-700">Check: {r.problems.join("; ")}</div>}
                </td>
                <td className="p-2">
                  {r.tracking}
                  {r.tracking && <TrackingProgress u={upsFor(r)} stalled={stallOf(r) > 0} />}
                  {(() => {
                    const u = upsFor(r); if (!u) return null;
                    const m = upsChipMeta(u); const st = stallOf(r);
                    return (
                      <div className="mt-1 flex flex-wrap gap-1 text-xs">
                        <span title={m.title} className={`rounded border px-1.5 py-0.5 ${m.cls}`}>{m.label}</span>
                        {st > 0 && <span title={m.title} className="rounded border border-red-300 bg-red-100 px-1.5 py-0.5 text-red-700">No movement {st}d</span>}
                      </div>
                    );
                  })()}
                  {r.status === "labeled" && (
                    <button onClick={() => reprint(r)} className="ml-2 inline-flex items-center gap-1 text-xs text-blue-600 hover:underline">
                      <Printer size={12} /> Reprint
                    </button>
                  )}
                  {r.status === "labeled" && (
                    <button onClick={() => voidLabel(r)} className="ml-2 inline-flex items-center gap-1 text-xs text-red-600 hover:underline">
                      <Ban size={12} /> Void
                    </button>
                  )}
                </td>
                <td className="p-2">
                  {r.invoice_number}
                  {r.qb_status && (
                    <div className={`mt-0.5 inline-block rounded border px-1.5 text-xs ${QB_CHIP[r.qb_status] ?? QB_CHIP.queued}`} title={[r.qb_attempts ? `${r.qb_attempts} tr${r.qb_attempts === 1 ? "y" : "ies"}` : "", r.qb_error].filter(Boolean).join(" - ")}>
                      {QB_LABEL[r.qb_status] ?? r.qb_status}
                    </div>
                  )}
                </td>
              </tr>
              {open.has(r.order_id) && (
                <tr className="border-t">
                  <td colSpan={tab === "new" ? 9 : 8} className="p-0"><OrderDetail r={r} /></td>
                </tr>
              )}
              </Fragment>
            ))}
            {!shown.length && !loading && (
              <tr>
                <td colSpan={9} className="p-6 text-center text-gray-500">
                  {{ new: "No new orders.", labeled: "Nothing waiting.", attention: "Nothing needs attention.", shipped: "Nothing shipped yet." }[tab]}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
