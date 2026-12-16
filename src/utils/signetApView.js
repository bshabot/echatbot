// src/utils/signetApView.js
// Pure display helpers for the Signet AP page: date/money formatting, the plain-English run summary,
// the "Coming up" lines, and row grouping (chargebacks by PO + type, issues by payment run).
// No React, no I/O (unit-tested in test/signetApView.test.mjs).

import { REASONS, reasonOf } from "./signetReason.js";
import { r2, sum, daysBetween, DATA_START, isRepaymentRow, DEDUCTION_LABEL } from "./signetAp.js";
import { classifyRef } from "./signetRef.js";

export const fmtMoney = (n) => (n === "" || n == null ? "" : Number(n).toLocaleString("en-US", { style: "currency", currency: "USD" }));
const mdParts = (iso) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? [Number(iso.slice(5, 7)), Number(iso.slice(8, 10)), iso.slice(2, 4)] : null);
/** "2026-11-16" → "11/16" (mm/dd). */
export const fmtMd = (iso) => { const p = mdParts(iso); return p ? `${String(p[0]).padStart(2, "0")}/${String(p[1]).padStart(2, "0")}` : ""; };
/** "2026-12-11" → "12/11/26". */
export const fmtMdy = (iso) => { const p = mdParts(iso); return p ? `${p[0]}/${p[1]}/${p[2]}` : ""; };
/** "2026-12-07" → "Mon 12/7". */
export const fmtDowMd = (iso) => {
  const p = mdParts(iso);
  if (!p) return "";
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${iso.slice(0, 10)}T00:00:00Z`).getUTCDay()]} ${p[0]}/${p[1]}`;
};

/** "Signet data updated today, 9:02 AM" tail. at: ISO timestamp, now: Date. */
export function updatedText(at, now = new Date()) {
  if (!at) return "never";
  const d = new Date(at);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 864e5);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const when = diff === 0 ? "today" : diff === 1 ? "yesterday" : `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
  return `${when}, ${time}`;
}

/** "ketty.smith@x.com" → "Ketty"; "Kevin Lee" → "Kevin". */
export function firstName(s) {
  const t = String(s || "").split("@")[0].split(/[\s._-]+/)[0];
  return t ? t[0].toUpperCase() + t.slice(1).toLowerCase() : "";
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Run-row sentence: "2 invoices, all match. 1 chargeback." / "31 invoices. 21 match, 10 paid short. 18 chargebacks." */
export function runSentence(view) {
  const inv = view.clean.length + view.short.length + view.over.length + view.noMatch.length + view.unchecked.length;
  const parts = [];
  if (!view.qbChecked) {
    parts.push(plural(inv, "invoice") + (view.dropship.lines.length ? `, ${view.dropship.lines.length} dropship` : ""));
  } else {
    const bad = [];
    if (view.short.length) bad.push(`${view.short.length} paid short`);
    if (view.over.length) bad.push(`${view.over.length} paid more`);
    if (view.noMatch.length) bad.push(`${view.noMatch.length} not in QB`);
    const drop = view.dropship.lines.length ? `, ${view.dropship.lines.length} dropship` : "";
    parts.push(bad.length ? `${plural(inv, "invoice")}. ${view.clean.length} match, ${bad.join(", ")}${drop}` : `${plural(inv, "invoice")}, all match${drop}`);
  }
  if (view.deductions.length) parts.push(plural(view.deductions.length, "chargeback"));
  return parts.join(". ") + ".";
}

const TYPE_WORD = { price_variance: "price-variance", late: "late-delivery", qc: "quality", zales_late: "Zales late-delivery", allowance: "allowance", unknown: "freight/other" };

/** "1 repayment hidden (original chargeback is before 1/1/26)" */
export const hiddenText = (n) => `${plural(n, "repayment")} hidden (original chargeback is before ${fmtMdy(DATA_START)})`;

/** Page-level: RP lines in the loaded data with no linked deduction (original is before the data window). */
export function hiddenRepaymentsAll(rows, deductions) {
  const linked = new Set(deductions.map((d) => d.repayment_vim_invoice).filter(Boolean));
  const list = rows.filter((r) => isRepaymentRow(r) && !linked.has(r.vim_invoice));
  return { count: list.length, amount: sum(list, (r) => r.amount) };
}

/** The expanded run panel: label/amount rows, the total, and the "goes to ..." note. */
export function buildRunSummary(view) {
  const rows = [];
  const add = (label, amount) => rows.push({ label, amount });
  if (view.clean.length) add(`${plural(view.clean.length, "invoice")} paid in full`, view.cleanTotal);
  if (view.short.length) {
    const qb = sum(view.short, (x) => x.qb), got = sum(view.short, (x) => x.signet);
    add(`${plural(view.short.length, "invoice")} paid short (QuickBooks ${fmtMoney(qb)}, short ${fmtMoney(r2(qb - got))})`, got);
  }
  if (view.over.length) add(`${plural(view.over.length, "invoice")} paid more than QuickBooks`, sum(view.over, (x) => x.line.amount));
  if (view.noMatch.length) add(`${plural(view.noMatch.length, "invoice")} not in QuickBooks`, sum(view.noMatch, (l) => l.amount));
  if (view.unchecked.length) add(`${plural(view.unchecked.length, "invoice")} (not checked against QuickBooks)`, sum(view.unchecked, (l) => l.amount));
  if (view.dropship.lines.length) add(`${plural(view.dropship.lines.length, "dropship order")} (not checked against QuickBooks)`, view.dropship.total);
  // repayments are folded into the chargeback type they repay (net amount, signed)
  for (const t of view.byType || []) {
    const w = TYPE_WORD[t.type] || t.type;
    add(t.count ? `${plural(t.count, `${w} chargeback`)}${t.repaidCount ? " (net of repayments)" : ""}` : `Repaid earlier ${w} chargebacks`, t.net);
  }
  const shortTotal = view.short.length ? r2(sum(view.short, (x) => x.qb) - sum(view.short, (x) => x.signet)) : 0;
  const notes = [];
  if (shortTotal > 0) notes.push(`The ${fmtMoney(shortTotal)} short goes to Invoice issues.`);
  if (view.deductions.length) notes.push(`The ${view.deductions.length} ${view.deductions.length === 1 ? "chargeback goes" : "chargebacks go"} to Chargebacks.`);
  const hidden = view.hiddenRepayments || { count: 0, amount: 0 };
  // Hidden repayments are not listed but are still in the total; the note explains the difference.
  const hiddenNote = hidden.count ? `${hiddenText(hidden.count)}: ${fmtMoney(hidden.amount)}, still counted in the total` : "";
  return { rows, total: view.header.net_paid, note: notes.join(" "), hidden, hiddenNote };
}

/** "6 full, 0 chargeback, 1 repayment" for one expected run. */
export function runCounts(w) {
  return `${w.invoices.length} full, ${(w.chargebacks || []).length} chargeback, ${w.repayments.length} repayment`;
}

/** "Coming up" card: one line per expected run, plus pending chargebacks. */
export function comingUpLines(upcoming, { max = 4 } = {}) {
  const lines = [];
  if (upcoming.pastDue.count) lines.push({ label: `Past due · ${plural(upcoming.pastDue.count, "invoice")}`, amount: upcoming.pastDue.total, tone: "red" });
  for (const w of upcoming.weeks) {
    lines.push({ label: `${fmtDowMd(w.monday)} · ${runCounts(w)}`, amount: w.net });
  }
  const shown = lines.slice(0, max);
  const hidden = lines.length - shown.length;
  if (upcoming.anyRun.count) shown.push({ label: "Chargebacks not taken yet", amount: -upcoming.anyRun.total, tone: "muted" });
  return { lines: shown, hidden };
}

// ── grouping ───────────────────────────────────────────────────────────────
/** Chargebacks: one row per PO + type (25 late charges on one PO = one row). */
export function groupByPoType(items, getPo = (d) => d.po_number) {
  const m = new Map();
  for (const d of items) {
    const po = String(getPo(d) ?? "").trim();
    const k = `${po}|${d.type}`;
    if (!m.has(k)) m.set(k, { po, type: d.type, items: [] });
    m.get(k).items.push(d);
  }
  return [...m.values()].map((g) => ({ ...g, count: g.items.length, total: sum(g.items, (x) => x.amount) }))
    .sort((a, b) => b.total - a.total || a.po.localeCompare(b.po));
}

/** Chargebacks as one flat row per deduction (the "Line items" view), same row shape as groupByPoType. */
export function lineItemRows(items, dateOf = () => "") {
  return [...items]
    .sort((a, b) => (dateOf(b) || "").localeCompare(dateOf(a) || "") || b.amount - a.amount)
    .map((d) => ({ po: String(d.po_number ?? "").trim(), type: d.type, items: [d], count: 1, total: r2(d.amount) }));
}

// ── repayments coming: name the chargeback each one repays ──────────────────
const TYPE_SHORT = { late: "late", qc: "QC", price_variance: "CB", zales_late: "Zales late", allowance: "allowance", unknown: "other" };
const dedLabel = (d) => (d.po ? `PO ${d.po} ${TYPE_SHORT[d.type] || d.type}` : d.reference);

/** Open repayments (RP line not PAID yet) with the original chargeback they repay. rowsByVim: Map(vim → signet row). */
export function repaymentsComing(deductions, rowsByVim) {
  const out = [];
  for (const d of deductions) {
    if (d.status === "done" || !d.repayment_vim_invoice) continue;
    const rp = rowsByVim.get(d.repayment_vim_invoice);
    if (rp && rp.status === "PAID") continue;
    out.push({
      vim: d.vim_invoice, reference: d.reference, po: d.po_number || "", type: d.type, amount: rp ? rp.amount : d.amount,
      due: d.repayment_due_date || rp?.net_due_date || null, rpRef: rp?.vendor_invoice || null, posted: rowsByVim.get(d.vim_invoice)?.posting_date || null,
    });
  }
  return out.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || a.reference.localeCompare(b.reference));
}
export const repaymentLabel = dedLabel;

/** "Due 12/11/26 · PO 164710 late, PO 167896 late" (the Repayment coming card subtitle). */
export function repaymentsSubtitle(list, max = 3) {
  if (!list.length) return "none";
  const due = list.map((r) => r.due).filter(Boolean).sort()[0];
  const labels = [...new Set(list.map(dedLabel))];
  const shown = labels.slice(0, max).join(", ") + (labels.length > max ? `, +${labels.length - max} more` : "");
  return `${due ? `Due ${fmtMdy(due)}` : "Due date not set"} · ${shown}`;
}

/** Groups by PO + type for the Coming up card when there are many. */
export function repaymentsComingGroups(list) {
  const m = new Map();
  for (const r of list) {
    const k = `${r.po}|${r.type}`;
    if (!m.has(k)) m.set(k, { po: r.po, type: r.type, items: [] });
    m.get(k).items.push(r);
  }
  return [...m.values()].map((g) => ({ ...g, count: g.items.length, total: sum(g.items, (x) => x.amount), due: g.items.map((x) => x.due).filter(Boolean).sort()[0] || null, label: dedLabel({ po: g.po, type: g.type, reference: g.items[0].reference }) }))
    .sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || b.total - a.total);
}

/** Muted row line: "repayment of <reference> coming 12/11" (one chargeback) or a summary for a group. */
export function repaymentLine(items, rowsByVim) {
  const c = items.filter((d) => d.status !== "done" && d.repayment_vim_invoice && rowsByVim?.get(d.repayment_vim_invoice)?.status !== "PAID");
  if (!c.length) return "";
  const due = c.map((d) => d.repayment_due_date).filter(Boolean).sort()[0];
  const when = due ? ` coming ${fmtMd(due)}` : " coming";
  return c.length === 1 ? `repayment of ${c[0].reference}${when}` : `repayment of ${c.length} chargebacks${when}`;
}

/** "PO 164707 late · QC 141750 / 149920": the Disputed card subtitle. */
export function disputedSubtitle(items, max = 3) {
  const SHORT = { late: "late", qc: "QC", price_variance: "CB", zales_late: "Zales late", allowance: "allowance", unknown: "other" };
  const by = new Map();
  for (const d of items) {
    if (!by.has(d.type)) by.set(d.type, new Set());
    by.get(d.type).add(d.po_number || "no PO");
  }
  const parts = [...by].map(([t, pos]) => (t === "late" ? `PO ${[...pos].join(" / ")} late` : t === "qc" ? `QC ${[...pos].join(" / ")}` : `${SHORT[t]} ${[...pos].join(" / ")}`));
  return parts.slice(0, max).join(" · ") + (parts.length > max ? ` · +${parts.length - max} more` : "") || "none";
}

const cmpRef = (a, b) => (/^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : a.localeCompare(b));
const ISSUE_ORDER = ["paid_short", "amount_diff", "past_due", "missing", "not_in_qb"];

/** Issue rows for display: paid-short and not-in-QB lines from the same payment run become one row. */
export function groupIssues(issues, { grouped = true } = {}) {
  const slots = [], groups = new Map();
  for (const i of issues) {
    if (!grouped || (i.type !== "paid_short" && i.type !== "not_in_qb")) { slots.push([i]); continue; }
    const k = `${i.type}|${i.payNo || "unpaid"}`;
    if (!groups.has(k)) { groups.set(k, []); slots.push(groups.get(k)); }
    groups.get(k).push(i);
  }
  const rows = slots.map((items) => {
    const refs = items.map((x) => x.ref).sort(cmpRef);
    const num = (f) => { const v = items.filter((x) => x[f] != null); return v.length ? sum(v, (x) => x[f]) : null; };
    const pos = [...new Set(items.map((x) => x.po).filter(Boolean))];
    const dues = items.map((x) => x.due).filter(Boolean).sort();
    return {
      id: items.length === 1 ? items[0].key : `${items[0].type}|${items[0].payNo || "unpaid"}`,
      type: items[0].type, items, count: items.length, refs,
      refText: refs.length <= 3 ? refs.join(", ") : `${refs[0]} to ${refs[refs.length - 1]}`,
      po: pos.length === 1 ? pos[0] : "", qbAmount: num("qbAmount"), signetAmount: num("signetAmount"), diff: num("diff"),
      payDate: items[0].payDate || null, posted: items.map((x) => x.posted).filter(Boolean).sort()[0] || null, due: dues[0] || null, days: Math.max(...items.map((x) => x.days ?? 0)),
      level: items.some((x) => x.level === "red") ? "red" : items.some((x) => x.level === "yellow") ? "yellow" : "ok",
      paid: items.every((x) => x.paid),
      adjAmount: items[0].adjAmount ?? null, adjPaid: !!items[0].adjPaid, qbBalanceGap: items[0].qbBalanceGap || null,
    };
  });
  return rows.sort((a, b) => ISSUE_ORDER.indexOf(a.type) - ISSUE_ORDER.indexOf(b.type) || b.days - a.days || Math.abs(b.diff ?? 0) - Math.abs(a.diff ?? 0));
}

export { daysBetween };

// ── Chargebacks tab: "For" text, search, selection ─────────────────────────

/** Plain-words reason for a chargeback, from the reference (PO / SKU / line / date only where the reference carries them). Display only. */
export function forText(d) {
  const ref = String(d?.reference ?? "").trim();
  const cl = classifyRef(ref);
  const po = cl.po || d?.po_number || "", sku = cl.sku || d?.sku || "", line = cl.line || d?.line || "";
  const join = (parts) => parts.filter(Boolean).join(" ");
  if (d?.reason) return REASONS[d.reason] || d.reason;
  if (cl.kind === "price_variance") return "Reason not known";
  if (cl.kind === "late") {
    const p = join([po && `PO ${po}`, sku && `SKU ${sku}`]);
    const m = cl.date ? cl.date.match(/^\d{4}-(\d{2})-(\d{2})$/) : null;
    return `Late delivery${p ? `, ${p}` : ""}${m ? ` (due ${Number(m[1])}/${Number(m[2])})` : ""}`;
  }
  if (cl.kind === "qc") { const p = join([po && `PO ${po}`, line && `line ${line}`, sku && `SKU ${sku}`]); return `Quality${p ? `: ${p}` : ""}`; }
  if (cl.kind === "zales_late") return "Zales late";
  if (cl.kind === "allowance") return "Allowance";
  if (cl.fee === "FRT") return "Freight / routing fee";
  return "Unknown (see reference)";
}

const moneyForms = (a) => {
  const n = Number(a);
  if (a == null || a === "" || isNaN(n)) return [];
  return [String(a), n.toFixed(2), n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })];
};

/** Case-insensitive search text for one chargeback: reference, PO, type label, SKU, memo, "For" text, QB numbers, amount. */
export function searchText(d) {
  return [d.reference, d.po_number, DEDUCTION_LABEL[d.type], REASONS[reasonOf(d)], d.type, d.sku, d.note, forText(d), d.qb_cm_ref, d.qb_repayment_ref, d.linked_invoice, ...moneyForms(d.amount)]
    .filter((x) => x != null && x !== "").join(" ").toLowerCase();
}

/** Every space-separated word of q must appear ("lp 156489", "1072", "$1,072"). Empty query matches everything. */
export function matchesSearch(d, q) {
  const words = String(q || "").toLowerCase().replace(/\$/g, "").split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = searchText(d);
  return words.every((w) => hay.includes(w));
}
export const filterDeductions = (items, q) => (String(q || "").trim() ? items.filter((d) => matchesSearch(d, q)) : items);

const inQb = (d) => !!(d.qb_cm_ref || d.qb_txn_id);
export const isInQb = inQb;
/** How many of these are not in QuickBooks yet. */
export const notInQbCount = (items) => items.filter((d) => !inQb(d)).length;
/** Repaid tab (marked by hand, or older rows closed as repaid). Kept apart from Done and out of every total. */
export const isRepaid = (d) => d.status === "done" && (d.done_reason === "repaid" || d.done_reason === "history");
/** The confirm before "Mark done": { needsConfirm, message }. */
export function markDoneConfirm(items) {
  const n = notInQbCount(items);
  return { needsConfirm: n > 0, message: n > 0 ? `${n} of these ${n === 1 ? "is" : "are"} not in QuickBooks yet. Mark done anyway?` : "" };
}

/** Selection = Set of vim_invoice. Click on a group/row: select all of its items, or clear them if all are already selected. */
export function toggleItems(selected, items) {
  const next = new Set(selected);
  const all = items.length > 0 && items.every((d) => next.has(d.vim_invoice));
  for (const d of items) all ? next.delete(d.vim_invoice) : next.add(d.vim_invoice);
  return next;
}
/** "all" | "some" | "none" for a checkbox over these items. */
export function selectionState(selected, items) {
  const n = items.filter((d) => selected.has(d.vim_invoice)).length;
  return n === 0 ? "none" : n === items.length ? "all" : "some";
}
/** Drop selected ids that are no longer in the list (after a filter, status change or reload). */
export function pruneSelection(selected, visibleItems) {
  const ok = new Set(visibleItems.map((d) => d.vim_invoice));
  const next = new Set([...selected].filter((v) => ok.has(v)));
  return next.size === selected.size ? selected : next;
}

const DONE_WHY = { repaid: "repaid", added_to_qb: "added to QB", history: "old, repaid" };
/**
 * A status change a person makes on a chargeback: { patch, log } (log = from_value / to_value for signet_deduction_log).
 * to: "disputed" (from New, Disputed or Done: "we are contesting this back to Signet") | "new" (take a dispute back).
 * The QuickBooks fields are never touched. done_reason is cleared because the row is no longer closed.
 */
export function statusChange(item, to) {
  const from = item.status === "done" ? `done (${item.done_reason ? DONE_WHY[item.done_reason] || item.done_reason : "marked done"})` : item.status;
  if (to === "disputed") return { patch: { status: "disputed", done_reason: null }, log: { from_value: from, to_value: "disputed" } };
  if (to === "new") return { patch: { status: "new", done_reason: null }, log: { from_value: from, to_value: "new (dispute withdrawn)" } };
  throw new Error(`Unknown status ${to}`);
}

// ── row labels: Closed chip + "QB: number" line ─────────────────────────────
const CLOSED_WHY = { repaid: "Signet repaid this charge", added_to_qb: "Added to QuickBooks", history: "Old chargeback, repaid", manual: "Marked done by hand" };
/**
 * The status chip on a Done row: always the short text "Closed"; the reason(s) go in the tooltip.
 * paidOn(d) -> the date Signet paid the RP line (YYYY-MM-DD) so "repaid" names its date.
 * -> { text, title }
 */
export function closedInfo(items, paidOn = () => "") {
  const why = [];
  for (const d of items) {
    const base = CLOSED_WHY[d.done_reason || "manual"] || String(d.done_reason);
    const date = d.done_reason === "repaid" ? fmtMdy(paidOn(d)) : "";
    const t = date ? `${base} on ${date}` : base;
    if (!why.includes(t)) why.push(t);
  }
  return { text: "Closed", title: why.join("; ") };
}

/** The "QB: <number>" line under the Signet number. null when nothing is in QuickBooks; partial groups say "(2 of 3 in QB)". */
export function qbLineInfo(items) {
  const refs = [...new Set(items.map((d) => d.qb_cm_ref).filter(Boolean))];
  if (!refs.length) return null;
  const partial = items.length > 1 && items.filter((d) => d.qb_cm_ref || d.qb_txn_id).length < items.length;
  const inQb = items.filter((d) => d.qb_cm_ref || d.qb_txn_id).length;
  return {
    text: `QB: ${refs[0]}${refs.length > 1 ? ` +${refs.length - 1}` : ""}${partial ? ` (${inQb} of ${items.length} in QB)` : ""}`,
    title: `Credit memo${refs.length > 1 ? "s" : ""} in QuickBooks: ${refs.join(", ")}`,
    refs,
  };
}
