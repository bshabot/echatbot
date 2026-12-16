// Chargeback reason and "how sure" the memo is. The reason defaults from the reference and is only STORED when a person
// picks one, so no upload can change it (neither column is in DED_DERIVED).
import { classifyRef } from "./signetRef.js";
import { r2 } from "./signetAp.js";

export const REASONS = {
  late_fee: "Late fee", return_reject: "Return or reject", price_variance: "Price variance", freight_fee: "Freight fee", pac: "PAC",
  ticket_error: "Ticket error", assay: "Assay test", ecom_return: ".com return", other: "Other", not_known: "Not known",
};
export const CONFIDENCE = { proven: "Proven", likely: "Likely", guess: "Guess" };

export function defaultReason(reference) {
  const c = classifyRef(reference);
  if (c.kind === "late" || c.kind === "zales_late") return "late_fee";
  if (c.kind === "qc") return "ticket_error";
  if (c.kind === "allowance") return "pac";
  if (c.fee === "FRT") return "freight_fee";
  return "not_known";
}
export const reasonOf = (d) => d?.reason || defaultReason(d?.reference);

/** [{ reason, label, count, total }], biggest first. */
export function totalsByReason(items) {
  const m = new Map();
  for (const d of items) {
    const k = reasonOf(d), t = m.get(k) || { reason: k, label: REASONS[k] || k, count: 0, total: 0 };
    t.count++; t.total = r2(t.total + Number(d.amount || 0));
    m.set(k, t);
  }
  return [...m.values()].sort((a, b) => b.total - a.total);
}
