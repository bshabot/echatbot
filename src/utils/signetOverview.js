// Pure numbers for the Signet AP Overview tab. No I/O. Dropship is left out on purpose (it gets its own screen).
import { sum, r2 } from "./signetAp.js";
import { isInQb } from "./signetApView.js";

/** Open POs from the PO scrape (signet_pos_latest lines): any status but COMPLETE or CANCEL, order_qty x unit_cost. */
export function openPos(lines) {
  const m = new Map();
  for (const l of lines || []) {
    if (/complete|cancel/i.test(l.order_status || "")) continue;
    const k = String(l.po_number ?? "").trim();
    m.set(k, r2((m.get(k) || 0) + (Number(l.order_qty) || 0) * (Number(l.unit_cost) || 0)));
  }
  return [...m].map(([po_number, total_amount]) => ({ po_number, total_amount }));
}

/** Chargebacks whose Signet line first appeared in the latest upload (uploadedAt = max last_seen_at). */
export function newSinceUpload(deductions, rowsByVim, uploadedAt) {
  if (!uploadedAt) return [];
  const t = Date.parse(uploadedAt);
  return deductions.filter((d) => Date.parse(rowsByVim.get(d.vim_invoice)?.first_seen_at) >= t);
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
  return {
    runs, approved, notTaken, pastDue: upcoming.pastDue, noDate: upcoming.noDate, notProcessed, open,
    // only a complete number is shown: without QuickBooks or the PO list the total would read low
    comingIn: notProcessed && open ? r2(approved - notTaken + notProcessed.total + open.total) : null,
    lower: missing ? { total: r2(-sum(lower, (i) => i.diff)), count: lower.length } : null,
    unknown: { total: sum(unknown, (d) => d.amount), count: unknown.length },
  };
}
