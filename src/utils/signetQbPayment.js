// "Approve and post": one QuickBooks ReceivePayment per Signet SAP Payment#.
// Pure planning only (no network). The connector's dry run is the final word on whether each QB invoice is
// still open; this module decides everything that can be decided from Signet data + what QB already told us.
//
// How a run maps to ONE QB payment:
//   - every plain invoice line  -> applied to the QB invoice with that number, at what Signet PAID
//   - every deduction (CREDIT)  -> applied as a credit memo (the chargeback's CM#) against those invoices
//   - RP repayments + dropship  -> cash that stays an unapplied payment amount (Ezra's current practice)
//   - payment amount (cash)     =  sum(invoices) - sum(credit memos) + repayments + dropship  = Signet "net paid"
import { QB_SALES_ORDER_CUSTOMER, toQbAmount } from "./qbClient.js";
import { classifyRef, repaymentOf } from "./signetRef.js";
import { qbNumberFor } from "./signetQbPost.js";
import { TOL } from "./signetQbMatch.js";

export const PAYMENT_DEFAULTS = {
  customer: QB_SALES_ORDER_CUSTOMER,
  payment_method: "Wire", // what every recent Zales payment in QuickBooks uses
  deposit_to: "Chase Checking", // ditto
};
export const QB_PAYMENT_REF_MAX = 20; // QuickBooks ReceivePayment RefNumber limit

const clean = (v) => (v == null ? "" : String(v).trim());
const cents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => c / 100;
const r2 = (n) => Math.round(n * 100) / 100;
const isCredit = (l) => l.type === "CREDIT";
const money = (n) => Number(n).toLocaleString("en-US", { style: "currency", currency: "USD" });

export const idempotencyKeyForPayment = (sapPaymentNo) => `pay:${clean(sapPaymentNo)}`;
export const defaultPaymentMemo = (sapPaymentNo) => `Signet SAP payment ${clean(sapPaymentNo)}`;

/** Already in QuickBooks (or already approved here)? */
export function isRunPosted(run) {
  const r = run || {};
  return r.status === "posted" || !!clean(r.qb_txn_id) || !!clean(r.qb_payment_ref);
}

/** The CM# to look up in QuickBooks for a deduction: the saved one, else the Signet reference if it fits. */
export function creditRefFor(deduction) {
  const d = deduction || {};
  const saved = clean(d.qb_cm_ref);
  if (saved) return saved;
  const q = qbNumberFor(d.reference);
  return q.fits ? q.number : "";
}

/** Every CM# the dialog should look up in QuickBooks before planning. */
export function creditRefsToLookUp(lines, deductions) {
  const byVim = new Map((deductions || []).map((d) => [d.vim_invoice, d]));
  const out = new Set();
  for (const l of lines || []) {
    if (!isCredit(l)) continue;
    const ref = creditRefFor(byVim.get(l.vim_invoice) || { reference: l.vendor_invoice });
    if (ref) out.add(ref);
  }
  return [...out];
}

/**
 * Spread the credit memos over the invoices (cents, no rounding drift). Invoices in the order given; a credit
 * is used up before the next starts; no invoice gets more credit than its own amount.
 * invoices: [{ref, amount}], credits: [{ref, amount}] -> { applications: [{invoice_ref, amount, credits:[{credit_ref, amount}]}], unplaced (cents) }
 */
export function allocateCredits(invoices, credits) {
  const apps = invoices.map((i) => ({ invoice_ref: i.ref, amount: i.amount, credits: [], room: cents(i.amount) }));
  let unplaced = 0;
  for (const c of credits) {
    let left = cents(c.amount);
    for (const a of apps) {
      if (left <= 0) break;
      if (a.room <= 0) continue;
      const take = Math.min(left, a.room);
      const prev = a.credits.find((x) => x.credit_ref === c.ref);
      if (prev) prev.amount = fromCents(cents(prev.amount) + take);
      else a.credits.push({ credit_ref: c.ref, amount: fromCents(take) });
      a.room -= take; left -= take;
    }
    unplaced += left;
  }
  return { applications: apps.map((a) => ({ invoice_ref: a.invoice_ref, amount: a.amount, credits: a.credits })), unplaced };
}

// ── payments Ezra (or this page) already entered in QuickBooks ──────────────────────────────────────────────
// GET /payments gives every payment with applied_to[{invoice_ref, amount, txn_type,...}]. A Signet run is "in QB" when
// QuickBooks payments are applied to its invoices (Vendor Invoice# == QB invoice ref, or the Mark-matched QB number).
export const RECORDED_SHARE = 0.8; // with a payment numbered like the SAP Payment#, this share of the invoices counts as recorded
const isInvoiceApp = (a) => !a.txn_type || /invoice/i.test(a.txn_type);

/** The QB invoice numbers a run would apply to (plain invoices only: no credits, RP repayments or dropship). */
export function runInvoiceRefs(lines, linked = new Map()) {
  const out = [];
  for (const l of lines || []) {
    if (isCredit(l)) continue;
    const c = classifyRef(l.vendor_invoice);
    if (repaymentOf(l.vendor_invoice) || c.kind === "dropship") continue;
    out.push(linked.get(l.vendor_invoice) || l.vendor_invoice);
  }
  return [...new Set(out)];
}

/**
 * Compare one Signet run with the QB payments already entered.
 *   qbPayments: GET /payments rows, or null when they were not loaded -> { status: "unknown" }.
 * status: "recorded" (all the run's invoices are applied in QB, or the payment has the SAP Payment# as its number and
 *         >= 80% are), "partly" (some applied, or a payment carries this number), "none".
 * Payments with nothing applied (unused cash) only matter when their number equals the SAP Payment#.
 */
export function matchRunPayments({ run, lines, qbPayments, linked = new Map() }) {
  if (!qbPayments) return { status: "unknown", payment: null, payments: [], refMatch: false, covered: [], missing: [], total: 0, extras: [], appliedAmount: 0, qbAmount: null, diff: null };
  const no = clean(run?.sap_payment_no);
  const refs = runInvoiceRefs(lines, linked);
  const inRun = new Set(refs);
  const allNums = new Set((lines || []).flatMap((l) => [l.vendor_invoice, linked.get(l.vendor_invoice)]).filter(Boolean));
  const cands = [];
  for (const p of qbPayments) {
    const apps = (p.applied_to || []).filter(isInvoiceApp);
    const hit = apps.filter((a) => inRun.has(a.invoice_ref));
    const refMatch = !!no && clean(p.ref_number) === no;
    if (!hit.length && !refMatch) continue;
    cands.push({ p, apps, hit, refMatch });
  }
  cands.sort((a, b) => b.hit.length - a.hit.length || Number(b.refMatch) - Number(a.refMatch) || String(b.p.txn_date).localeCompare(String(a.p.txn_date)));
  const covered = new Set();
  let appliedC = 0;
  const seenInv = new Set();
  for (const c of cands) for (const a of c.hit) {
    covered.add(a.invoice_ref);
    if (!seenInv.has(a.invoice_ref)) { seenInv.add(a.invoice_ref); appliedC += cents(a.amount); }
  }
  const refMatch = cands.some((c) => c.refMatch);
  const total = refs.length;
  const share = total ? covered.size / total : 0;
  let status = "none";
  if (cands.length) status = (total > 0 && covered.size === total) || (refMatch && share >= RECORDED_SHARE) ? "recorded" : "partly";
  const primary = cands[0]?.p || null;
  const extras = [];
  for (const c of cands) for (const a of c.apps) if (!allNums.has(a.invoice_ref)) extras.push({ ref: a.invoice_ref, amount: Number(a.amount), payment_ref: c.p.ref_number });
  const qbAmount = primary ? r2(Number(primary.amount)) : null;
  const net = r2(Number(run?.net_paid) || 0);
  return {
    status, payment: primary, payments: cands.map((c) => c.p), refMatch, total, covered: refs.filter((r) => covered.has(r)), missing: refs.filter((r) => !covered.has(r)),
    extras, appliedAmount: fromCents(appliedC), qbAmount, diff: qbAmount == null ? null : r2(qbAmount - net),
  };
}

/** The small line under a run on the Payments tab ("" when QuickBooks has nothing for it). */
export function seenText(m) {
  if (!m || m.status === "none" || m.status === "unknown") return "";
  const label = m.payment?.ref_number ? m.payment.ref_number : m.payment?.txn_date || "no number";
  const diff = m.diff != null && Math.abs(m.diff) >= 0.005 ? `, ${money(Math.abs(m.diff))} ${m.diff > 0 ? "more" : "less"} than Signet paid` : "";
  if (m.status === "recorded") return `In QB: payment ${label} ${money(m.qbAmount)} (applies to ${m.covered.length} of ${m.total} invoices)${diff}`;
  return m.covered.length || m.total === 0
    ? `Partly in QB: ${m.covered.length} of ${m.total} invoices (payment ${label} ${money(m.qbAmount)})${diff}`
    : `Partly in QB: payment ${label} ${money(m.qbAmount)} has this number but none of these invoices are applied`;
}

/**
 * Plan the QB payment for one run.
 *   run: signet_payment_runs row. lines: this run's signet_ap_rows. deductions: signet_deductions rows.
 *   qbByNum: Map(QB invoice number -> {num, amount}) or null when QuickBooks was not pulled / doesn't cover this run.
 *   linked: Map(Signet vendor_invoice -> QB invoice number) from "Mark matched".
 *   cmByRef: Map(CM# -> {txn_id, total_amount, credit_remaining}) from a QB lookup, or null if not looked up yet
 *            (then only saved qb_cm_ref values count as "in QuickBooks" and amounts are not checked).
 *   defaults: payment method / deposit account / customer / memo overrides.
 * Returns { status: "ready" | "blocked" | "posted", blockers: [{code, text, items}], ... } and, when ready, `payload`
 * (the exact body for POST /payments minus dry_run).
 */
export function planPayment({ run, lines, deductions = [], qbByNum, linked = new Map(), cmByRef = null, defaults = {}, seen }) {
  const blockers = [];
  const block = (code, text, items = []) => blockers.push({ code, text, items });
  const no = clean(run?.sap_payment_no);
  const out = {
    sap_payment_no: no, payment_date: run?.payment_date || null, net_paid: r2(Number(run?.net_paid) || 0),
    invoices: [], credits: [], repayments: [], dropship: [], applications: [], cash: 0, gap: null,
    invoiceTotal: 0, creditTotal: 0, unappliedCash: 0, blockers, status: "blocked", payload: null, seen: seen || null,
  };

  if (isRunPosted(run)) {
    out.status = "posted";
    block("posted", `Already posted to QuickBooks${clean(run.qb_payment_ref) ? ` as ${clean(run.qb_payment_ref)}` : ""}.`);
    return out;
  }
  // Payments already in QuickBooks (seen === undefined: not asked; null: could not be loaded, so we can't rule out a duplicate)
  if (seen === null || seen?.status === "unknown") block("qb-payments-not-loaded", "QuickBooks payments could not be loaded, so we can't rule out that this one is already entered. Reload from QuickBooks and try again.");
  else if (seen?.status === "recorded") {
    out.status = "in-qb"; out.seen = seen;
    block("already-in-qb", `Already in QuickBooks as payment ${seen.payment?.ref_number || seen.payment?.txn_date || ""}`.trim() + ".");
    return out;
  } else if (seen?.status === "partly") {
    out.seen = seen;
    block("partly-in-qb", `${seen.covered.length} of ${seen.total} invoices are already applied in QuickBooks (payment ${seen.payment?.ref_number || seen.payment?.txn_date || "no number"}). Fix it in QuickBooks first, then reload.`, seen.covered);
  }
  if (!no) block("no-payment-no", "This run has no SAP Payment#.");
  else if (no.length > QB_PAYMENT_REF_MAX) block("ref-too-long", `SAP Payment# ${no} is longer than QuickBooks allows for a payment (max ${QB_PAYMENT_REF_MAX}).`);
  if (!run?.payment_date) block("no-date", "This run has no Payment Date.");
  const notPaid = (lines || []).filter((l) => !isCredit(l) && l.status && String(l.status).toUpperCase() !== "PAID");
  if (notPaid.length) block("not-paid", `${notPaid.length} line${notPaid.length === 1 ? " is" : "s are"} not PAID in Signet.`, notPaid.map((l) => l.vendor_invoice));
  if (!(lines || []).length) block("no-lines", "No lines saved for this run.");
  if (!qbByNum) {
    block("qb-not-loaded", "QuickBooks invoices are not loaded for this run (integration off, not reachable, or the QuickBooks pull starts after this run's invoices).");
    return finish(out, defaults);
  }

  const dedByVim = new Map((deductions || []).map((x) => [x.vim_invoice, x]));
  const unmatched = [], differ = [];
  for (const l of lines || []) {
    if (isCredit(l)) continue;
    const amount = r2(Number(l.amount));
    const c = classifyRef(l.vendor_invoice);
    if (repaymentOf(l.vendor_invoice)) { out.repayments.push({ line: l, amount }); continue; }
    if (c.kind === "dropship") { out.dropship.push({ line: l, amount }); continue; }
    const linkedNum = linked.get(l.vendor_invoice);
    const q = (linkedNum && qbByNum.get(linkedNum)) || qbByNum.get(l.vendor_invoice);
    if (!q) { unmatched.push(l); continue; }
    if (Math.abs(r2(amount - q.amount)) > TOL) { differ.push({ line: l, qb: q.amount, signet: amount, diff: r2(amount - q.amount) }); continue; }
    out.invoices.push({ line: l, ref: q.num, amount, qb: q.amount });
  }
  if (unmatched.length) block("invoice-no-match", `${unmatched.length} invoice${unmatched.length === 1 ? "" : "s"} not in QuickBooks`, unmatched.map((l) => l.vendor_invoice));
  if (differ.length) {
    block("amount-differs", `${differ.length} invoice${differ.length === 1 ? "" : "s"} paid at a different amount than QuickBooks (more than ${money(TOL)})`,
      differ.map((x) => `${x.line.vendor_invoice}: Signet ${money(x.signet)}, QB ${money(x.qb)}`));
  }

  // chargebacks -> credit memos
  const missingCb = [], cbProblems = [];
  for (const l of lines || []) {
    if (!isCredit(l)) continue;
    const amount = r2(Math.abs(Number(l.amount)));
    const ded = dedByVim.get(l.vim_invoice) || null;
    const ref = creditRefFor(ded || { reference: l.vendor_invoice });
    const cm = ref && cmByRef ? cmByRef.get(ref) : null;
    const inQb = cmByRef ? !!cm : !!clean(ded?.qb_cm_ref);
    if (!ref || !inQb) { missingCb.push(l.vendor_invoice || ref); continue; }
    if (cm) {
      const total = r2(Math.abs(Number(cm.total_amount)));
      if (Number.isFinite(total) && Math.abs(r2(total - amount)) > TOL) cbProblems.push(`${ref}: Signet ${money(amount)}, credit memo ${money(total)}`);
      else if (cm.credit_remaining != null && cents(cm.credit_remaining) < cents(amount)) cbProblems.push(`${ref}: only ${money(cm.credit_remaining)} of the credit memo is left to apply`);
    }
    out.credits.push({ line: l, ref, amount, txn_id: cm?.txn_id || ded?.qb_txn_id || null });
  }
  if (missingCb.length) block("chargeback-not-in-qb", `${missingCb.length} chargeback${missingCb.length === 1 ? "" : "s"} not in QuickBooks yet — add them first`, missingCb);
  if (cbProblems.length) block("chargeback-amount", "Chargeback amount does not fit its QuickBooks credit memo", cbProblems);

  out.invoiceTotal = r2(out.invoices.reduce((a, x) => a + x.amount, 0));
  out.creditTotal = r2(out.credits.reduce((a, x) => a + x.amount, 0));
  const rp = r2(out.repayments.reduce((a, x) => a + x.amount, 0));
  const ds = r2(out.dropship.reduce((a, x) => a + x.amount, 0));
  out.unappliedCash = r2(rp + ds);
  out.cash = r2(out.invoiceTotal - out.creditTotal + out.unappliedCash);
  out.gap = r2(out.net_paid - out.cash);
  if (Math.abs(out.gap) >= 0.005) block("total-mismatch", `What we would apply (${money(out.cash)}) is ${money(Math.abs(out.gap))} ${out.gap > 0 ? "less" : "more"} than Signet's net paid (${money(out.net_paid)})`);
  if (out.credits.length && !out.invoices.length) block("credits-no-invoice", "Chargebacks can only be applied against invoices, and this run has none");
  else if (out.creditTotal > out.invoiceTotal + 0.005) block("credits-exceed-invoices", `Chargebacks (${money(out.creditTotal)}) are more than the invoices they would be applied to (${money(out.invoiceTotal)})`);
  if (!(out.net_paid > 0)) block("no-cash", "Net paid is not above 0, so there is no payment to receive.");

  return finish(out, defaults);
}

function finish(out, defaults) {
  const { applications } = allocateCredits(
    [...out.invoices].sort((a, b) => b.amount - a.amount || String(a.ref).localeCompare(String(b.ref))).map((x) => ({ ref: x.ref, amount: x.amount })),
    out.credits.map((x) => ({ ref: x.ref, amount: x.amount })),
  );
  out.applications = applications;
  out.status = out.blockers.length ? "blocked" : "ready";
  if (out.status === "ready") out.payload = buildPaymentPayload(out, defaults);
  return out;
}

/** Body for POST /payments (without dry_run). Amounts are 2-decimal strings. */
export function buildPaymentPayload(plan, opts = {}) {
  const d = { ...PAYMENT_DEFAULTS, ...opts };
  const p = {
    customer: d.customer,
    txn_date: plan.payment_date,
    ref_number: plan.sap_payment_no,
    amount: toQbAmount(plan.cash),
    memo: clean(d.memo) || defaultPaymentMemo(plan.sap_payment_no),
    applied_to: (plan.applications || []).map((a) => ({
      invoice_ref: a.invoice_ref, amount: toQbAmount(a.amount),
      ...(a.credits.length ? { credits: a.credits.map((c) => ({ credit_ref: c.credit_ref, amount: toQbAmount(c.amount) })) } : {}),
    })),
  };
  if (clean(d.payment_method)) p.payment_method = clean(d.payment_method);
  if (clean(d.deposit_to)) p.deposit_to = clean(d.deposit_to);
  return p;
}

/**
 * Can the connector do credit memos in a payment (>= 0.13.2)? Its dry run always carries a `credit_memos` object.
 * Only matters when the payment uses credits; an older connector would silently ignore them.
 */
export function connectorSupportsCredits(dryRunResult) {
  return !!dryRunResult && typeof dryRunResult.credit_memos === "object" && dryRunResult.credit_memos !== null;
}

/** Read the dry run: { state: "clear"|"duplicate"|"invalid"|"old"|"unchecked", message }. Only "clear" allows the Post click. */
export function paymentDryRunState(res, plan) {
  if (!res) return { state: "unchecked", message: "The dry run has not run." };
  if (res.skipped) return { state: "unchecked", message: "QuickBooks integration is off in Settings." };
  const check = res.duplicate_check;
  if (!check || check.error || check.checked === false) {
    return { state: "unchecked", message: `Couldn't check QuickBooks for an existing payment ${plan?.sap_payment_no || ""}${check?.error ? `: ${check.error}` : ""}.`.replace(" .", ".") };
  }
  if ((check.found || []).length) {
    return { state: "duplicate", message: `QuickBooks already has a payment with number ${plan?.sap_payment_no}. Nothing will be created.` };
  }
  if (plan?.credits?.length && !connectorSupportsCredits(res)) {
    return { state: "old", message: "The QuickBooks connector is too old to apply credit memos in a payment (needs 0.13.2). Update it first." };
  }
  if (!res.valid) return { state: "invalid", message: (res.errors || []).join("; ") || "QuickBooks rejected the preview." };
  return { state: "clear", message: "No payment with this number exists in QuickBooks (dry run)." };
}

/** What gets saved on signet_payment_runs after QuickBooks created the payment. status 'posted' locks the run. */
export function savedFieldsAfterPayment({ ref, txnId, amount, who, at }) {
  return {
    status: "posted", qb_txn_id: txnId || null, qb_payment_ref: ref, qb_payment_amount: amount,
    approved_by: who || null, approved_at: at,
  };
}

/** One-line description of what was posted (shown in the dialog and the page alert). */
export function paymentLogText(plan, ref) {
  return `payment ${ref} posted to QuickBooks: ${money(plan.cash)} cash, ${plan.applications.length} invoice${plan.applications.length === 1 ? "" : "s"}, ${plan.credits.length} credit memo${plan.credits.length === 1 ? "" : "s"}`;
}
