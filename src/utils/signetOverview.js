// Pure numbers for the Signet AP Overview tab. No I/O. Dropship is left out on purpose (it gets its own screen).
import { sum, r2, isDropship, isBillableInvoice } from "./signetAp.js";
import { isInQb } from "./signetApView.js";

/**
 * Open POs from the PO scrape (signet_pos_latest lines): any status but COMPLETE or CANCEL, order_qty x unit_cost, less what
 * QuickBooks has already invoiced on that PO (Signet leaves shipped POs ACKNOWLEDGED). Invoices carry shipping and price over
 * PO cost, so a remainder of 0 or less drops the PO. Returns null without the QuickBooks list.
 */
export function openPos(lines, invoices) {
  if (!invoices) return null;
  const key = (v) => String(v ?? "").trim();
  const add = (m, k, v) => m.set(k, r2((m.get(k) || 0) + v));
  const value = new Map(), billed = new Map();
  for (const l of lines || []) {
    if (/complete|cancel/i.test(l.order_status || "")) continue;
    add(value, key(l.po_number), (Number(l.order_qty) || 0) * (Number(l.unit_cost) || 0));
  }
  for (const q of invoices) if ((q.type || "Invoice") === "Invoice" && key(q.po)) add(billed, key(q.po), Number(q.amount) || 0);
  return [...value].map(([po_number, v]) => ({ po_number, total_amount: r2(v - (billed.get(po_number) || 0)) })).filter((p) => p.total_amount > 0);
}

/** Chargebacks whose Signet line first appeared in the latest upload (uploadedAt = max last_seen_at). */
export function newSinceUpload(deductions, rowsByVim, uploadedAt) {
  if (!uploadedAt) return [];
  const t = Date.parse(uploadedAt);
  return deductions.filter((d) => Date.parse(rowsByVim.get(d.vim_invoice)?.first_seen_at) >= t);
}

/**
 * What the latest upload changed, from signet_ap_changes plus lines first seen in it. Dropship is left out.
 * -> only the groups that have something: [{ key, count, total, lines: [{ vim, ref, amount }] }]. total for "amount" is the net change.
 */
export function sinceUpload({ changes, rows, deductions, uploadedAt }) {
  if (!uploadedAt) return [];
  const t = Date.parse(uploadedAt);
  const byVim = new Map(rows.map((r) => [r.vim_invoice, r]));
  const latest = (changes || []).filter((c) => Date.parse(c.changed_at) >= t && byVim.has(c.vim_invoice) && !isDropship(byVim.get(c.vim_invoice)));
  const line = (r, amount = r.amount) => ({ vim: r.vim_invoice, ref: r.vendor_invoice, amount: r2(amount) });
  const paid = latest.filter((c) => c.field === "status" && c.old_value === "APPROVED" && c.new_value === "PAID")
    .map((c) => byVim.get(c.vim_invoice)).filter((r) => r.type !== "CREDIT").map((r) => line(r));
  const added = rows.filter((r) => Date.parse(r.first_seen_at) >= t && isBillableInvoice(r)).map((r) => line(r));
  const chargebacks = newSinceUpload(deductions, byVim, uploadedAt).map((d) => ({ vim: d.vim_invoice, ref: d.reference, amount: r2(d.amount) }));
  const amount = latest.filter((c) => c.field === "amount" && Date.parse(byVim.get(c.vim_invoice).first_seen_at) < t)
    .map((c) => line(byVim.get(c.vim_invoice), Number(c.new_value) - Number(c.old_value)));
  return [["paid", paid], ["invoices", added], ["chargebacks", chargebacks], ["amount", amount]]
    .filter(([, lines]) => lines.length)
    .map(([key, lines]) => ({ key, lines, count: lines.length, total: sum(lines, (l) => l.amount) }));
}

/** missing: buildMissingFromSignet(...) or null without QuickBooks. issues: the OPEN invoice issues. */
export function buildOverview({ upcoming, missing, issues, deductions, pos }) {
  const notTaken = upcoming.anyRun.total;
  const runs = upcoming.weeks.map((w) => ({ monday: w.monday, amount: w.net, count: w.invoices.length + w.repayments.length }));
  const approved = r2(sum(runs, (x) => x.amount) + upcoming.pastDue.total + upcoming.noDate.total);
  const notProcessed = missing ? { total: sum(missing, (m) => m.amount), count: missing.length, late: missing.filter((m) => m.days > 13).length } : null;
  const open = pos ? { total: sum(pos, (p) => p.total_amount), count: pos.length } : null;
  const lower = issues.filter((i) => (i.type === "paid_short" || i.type === "amount_diff") && i.diff < 0);
  const unknown = deductions.filter((d) => d.status === "new" && isInQb(d));
  const comingIn = notProcessed ? r2(approved - notTaken + notProcessed.total) : null;
  return {
    runs, approved, notTaken, pastDue: upcoming.pastDue, noDate: upcoming.noDate, notProcessed, open,
    comingIn, // billed money only; null without QuickBooks
    withOpenPos: comingIn != null && open ? r2(comingIn + open.total) : null,
    lower: missing ? { total: r2(-sum(lower, (i) => i.diff)), count: lower.length } : null,
    unknown: { total: sum(unknown, (d) => d.amount), count: unknown.length },
  };
}
