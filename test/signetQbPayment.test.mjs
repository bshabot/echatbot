import test from "node:test";
import assert from "node:assert/strict";
import {
  planPayment, allocateCredits, buildPaymentPayload, isRunPosted, creditRefFor, creditRefsToLookUp, idempotencyKeyForPayment,
  paymentDryRunState, connectorSupportsCredits, savedFieldsAfterPayment, PAYMENT_DEFAULTS, defaultPaymentMemo,
} from "../src/utils/signetQbPayment.js";
import { derivePaymentRuns } from "../src/utils/signetAp.js";

const NO = "5100123456";
const inv = (vim, ref, amount) => ({ vim_invoice: vim, vendor_invoice: ref, amount, type: "INVOICE", status: "PAID", sap_payment_no: NO, payment_date: "2026-11-16" });
const cred = (vim, ref, amount) => ({ vim_invoice: vim, vendor_invoice: ref, amount, type: "CREDIT", status: "PAID", sap_payment_no: NO, payment_date: "2026-11-16" });
const qbOf = (...pairs) => new Map(pairs.map(([num, amount]) => [num, { num, amount }]));
const runOf = (lines, extra = {}) => ({ ...derivePaymentRuns(lines)[0], ...extra });
const ded = (vim, reference, amount, extra = {}) => ({ vim_invoice: vim, reference, amount, qb_cm_ref: null, qb_txn_id: null, ...extra });
const cm = (total, remaining = total, txn = "C-1") => ({ txn_id: txn, total_amount: String(total), credit_remaining: String(remaining) });
const plan = (lines, o = {}) => planPayment({ run: runOf(lines), lines, deductions: [], qbByNum: new Map(), ...o });
const codes = (p) => p.blockers.map((b) => b.code);

test("balanced run is ready and the payload applies every invoice", () => {
  const lines = [inv("1", "692001", 1000), inv("2", "692002", 500.5)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000], ["692002", 500.5]) });
  assert.equal(p.status, "ready", JSON.stringify(p.blockers));
  assert.equal(p.cash, 1500.5);
  assert.deepEqual(p.payload, {
    customer: PAYMENT_DEFAULTS.customer, txn_date: "2026-11-16", ref_number: NO, amount: "1500.50",
    memo: `Signet SAP payment ${NO}`, payment_method: "Wire", deposit_to: "Chase Checking",
    applied_to: [{ invoice_ref: "692001", amount: "1000.00" }, { invoice_ref: "692002", amount: "500.50" }],
  });
});

test("chargebacks are applied as credit memos; cash = invoices - credits", () => {
  const lines = [inv("1", "692001", 1000), inv("2", "692002", 500), cred("3", "CB01520871", 300)];
  const p = plan(lines, {
    qbByNum: qbOf(["692001", 1000], ["692002", 500]), deductions: [ded("3", "CB01520871", 300)], cmByRef: new Map([["CB01520871", cm(300)]]),
  });
  assert.equal(p.status, "ready", JSON.stringify(p.blockers));
  assert.equal(p.cash, 1200);
  assert.equal(p.payload.amount, "1200.00");
  assert.deepEqual(p.payload.applied_to[0], { invoice_ref: "692001", amount: "1000.00", credits: [{ credit_ref: "CB01520871", amount: "300.00" }] });
  assert.equal(p.payload.applied_to[1].credits, undefined);
});

test("off by a cent is blocked with the difference", () => {
  const lines = [inv("1", "692001", 1000), inv("2", "692002", 500)];
  const run = { ...runOf(lines), net_paid: 1500.01 };
  const p = planPayment({ run, lines, qbByNum: qbOf(["692001", 1000], ["692002", 500]) });
  assert.equal(p.status, "blocked");
  assert.deepEqual(codes(p), ["total-mismatch"]);
  assert.match(p.blockers[0].text, /\$0\.01/);
  assert.equal(p.payload, null);
});

test("a chargeback not in QuickBooks blocks the run and lists it", () => {
  const lines = [inv("1", "692001", 1000), cred("3", "CB01520871", 300), cred("4", "CB01520872", 20)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000]), deductions: [ded("3", "CB01520871", 300, { qb_cm_ref: "CB01520871" }), ded("4", "CB01520872", 20)] });
  assert.equal(p.status, "blocked");
  const b = p.blockers.find((x) => x.code === "chargeback-not-in-qb");
  assert.equal(b.text, "1 chargeback not in QuickBooks yet — add them first");
  assert.deepEqual(b.items, ["CB01520872"]);
});

test("after a QB lookup a saved CM# that QuickBooks doesn't have is still missing; an unsaved one that exists is found", () => {
  const lines = [inv("1", "692001", 1000), cred("3", "CB01520871", 300), cred("4", "CB01520872", 20)];
  const deductions = [ded("3", "CB01520871", 300, { qb_cm_ref: "CB01520871" }), ded("4", "CB01520872", 20)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000]), deductions, cmByRef: new Map([["CB01520872", cm(20, 20, "C-2")]]) });
  assert.deepEqual(p.blockers.find((x) => x.code === "chargeback-not-in-qb").items, ["CB01520871"]);
  assert.equal(p.credits.find((c) => c.ref === "CB01520872").txn_id, "C-2");
});

test("credit memo amount mismatch or already used is blocked", () => {
  const lines = [inv("1", "692001", 1000), cred("3", "CB01520871", 300)];
  const base = { qbByNum: qbOf(["692001", 1000]), deductions: [ded("3", "CB01520871", 300)] };
  assert.ok(codes(plan(lines, { ...base, cmByRef: new Map([["CB01520871", cm(250)]]) })).includes("chargeback-amount"));
  assert.ok(codes(plan(lines, { ...base, cmByRef: new Map([["CB01520871", cm(300, 100)]]) })).includes("chargeback-amount"));
});

test("an unmatched invoice blocks; a different amount blocks; Mark-matched link is honoured", () => {
  const lines = [inv("1", "692001", 1000), inv("2", "692002", 500)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000]) });
  assert.ok(codes(p).includes("invoice-no-match"));
  assert.deepEqual(p.blockers.find((b) => b.code === "invoice-no-match").items, ["692002"]);
  assert.ok(codes(plan(lines, { qbByNum: qbOf(["692001", 1000], ["692002", 500.2]) })).includes("amount-differs"));
  const ok = plan(lines, { qbByNum: qbOf(["692001", 1000], ["Q-77", 500.03]), linked: new Map([["692002", "Q-77"]]) });
  assert.equal(ok.status, "ready");
  assert.deepEqual(ok.payload.applied_to.map((a) => a.invoice_ref), ["692001", "Q-77"]);
});

test("QuickBooks not loaded blocks", () => {
  const lines = [inv("1", "692001", 1000)];
  assert.deepEqual(codes(planPayment({ run: runOf(lines), lines, qbByNum: null })), ["qb-not-loaded"]);
});

test("an already posted run is never planned again", () => {
  const lines = [inv("1", "692001", 1000)];
  for (const extra of [{ status: "posted" }, { qb_txn_id: "P-1" }, { qb_payment_ref: NO }]) {
    const p = planPayment({ run: runOf(lines, extra), lines, qbByNum: qbOf(["692001", 1000]) });
    assert.equal(p.status, "posted");
    assert.equal(p.payload, null);
    assert.equal(isRunPosted(extra), true);
  }
  assert.equal(isRunPosted({ status: "new" }), false);
});

test("RP repayment and dropship lines stay as unapplied cash", () => {
  const lines = [inv("1", "692001", 1000), inv("2", "CB01520871RP", 300), inv("3", "612345678", 40)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000]) });
  assert.equal(p.status, "ready", JSON.stringify(p.blockers));
  assert.equal(p.unappliedCash, 340);
  assert.equal(p.cash, 1340);
  assert.equal(p.payload.amount, "1340.00");
  assert.equal(p.payload.applied_to.length, 1);
  assert.equal(p.repayments.length, 1);
  assert.equal(p.dropship.length, 1);
});

test("a deduction-only run (nothing to apply the credit to) is blocked", () => {
  const lines = [inv("1", "CB01520871RP", 300), cred("3", "CB01520872", 100)];
  const p = plan(lines, { qbByNum: new Map(), deductions: [ded("3", "CB01520872", 100, { qb_cm_ref: "CB01520872" })] });
  assert.equal(p.status, "blocked");
  assert.ok(codes(p).includes("credits-no-invoice"));
  assert.equal(p.payload, null);
});

test("no payment number / date / unpaid lines block", () => {
  const lines = [{ ...inv("1", "692001", 1000), status: "APPROVED" }];
  const p = planPayment({ run: { sap_payment_no: "", payment_date: null, net_paid: 1000 }, lines, qbByNum: qbOf(["692001", 1000]) });
  for (const c of ["no-payment-no", "no-date", "not-paid"]) assert.ok(codes(p).includes(c), c);
});

test("credits are spread over invoices in cents without drift", () => {
  const { applications, unplaced } = allocateCredits(
    [{ ref: "A", amount: 100 }, { ref: "B", amount: 50.1 }],
    [{ ref: "C1", amount: 120.05 }, { ref: "C2", amount: 10 }],
  );
  assert.equal(unplaced, 0);
  assert.deepEqual(applications[0].credits, [{ credit_ref: "C1", amount: 100 }]);
  assert.deepEqual(applications[1].credits, [{ credit_ref: "C1", amount: 20.05 }, { credit_ref: "C2", amount: 10 }]);
  assert.equal(allocateCredits([{ ref: "A", amount: 5 }], [{ ref: "C", amount: 7 }]).unplaced, 200);
});

test("payload: amounts are 2dp strings, defaults editable, ref = SAP Payment#, key = pay:<no>", () => {
  const lines = [inv("1", "692001", 1000)];
  const p = plan(lines, { qbByNum: qbOf(["692001", 1000]) });
  const edited = buildPaymentPayload(p, { payment_method: "Check", deposit_to: "Savings", memo: "x" });
  assert.equal(edited.payment_method, "Check");
  assert.equal(edited.deposit_to, "Savings");
  assert.equal(edited.memo, "x");
  assert.equal(edited.ref_number, NO);
  assert.equal(idempotencyKeyForPayment(NO), `pay:${NO}`);
  assert.equal(defaultPaymentMemo(NO), `Signet SAP payment ${NO}`);
  assert.equal(buildPaymentPayload(p, { payment_method: "", deposit_to: "" }).deposit_to, undefined);
});

test("credit memo lookup refs: saved CM# wins, else a Signet ref that fits, else none", () => {
  assert.equal(creditRefFor({ qb_cm_ref: "X1", reference: "CB01520871" }), "X1");
  assert.equal(creditRefFor({ reference: "CB01520871" }), "CB01520871");
  assert.equal(creditRefFor({ reference: "LP156490SKU1234" }), "");
  const lines = [cred("3", "CB01520871", 1), cred("4", "LP156490SKU1234", 1), inv("5", "692001", 1)];
  assert.deepEqual(creditRefsToLookUp(lines, []), ["CB01520871"]);
});

test("dry run answer: duplicate, unchecked, old connector, invalid, clear", () => {
  const p = { sap_payment_no: NO, credits: [{ ref: "CB1" }] };
  const ok = { valid: true, errors: [], duplicate_check: { checked: true, found: [] }, credit_memos: { CB1: {} } };
  assert.equal(paymentDryRunState(ok, p).state, "clear");
  assert.equal(paymentDryRunState({ ...ok, duplicate_check: { checked: true, found: [{ ref_number: NO }] } }, p).state, "duplicate");
  assert.equal(paymentDryRunState({ ...ok, duplicate_check: { checked: false, found: [], error: "boom" } }, p).state, "unchecked");
  assert.equal(paymentDryRunState({ ...ok, credit_memos: undefined }, p).state, "old");
  assert.equal(paymentDryRunState({ ...ok, credit_memos: undefined }, { ...p, credits: [] }).state, "clear");
  assert.equal(paymentDryRunState({ ...ok, valid: false, errors: ["invoice 1 is already paid"] }, p).state, "invalid");
  assert.equal(paymentDryRunState(null, p).state, "unchecked");
  assert.equal(connectorSupportsCredits({ credit_memos: {} }), true);
  assert.equal(connectorSupportsCredits({}), false);
});

test("saved fields lock the run", () => {
  const f = savedFieldsAfterPayment({ ref: NO, txnId: "P-9", amount: 1200, who: "kevin@x.com", at: "2026-12-02T10:00:00Z" });
  assert.deepEqual(f, { status: "posted", qb_txn_id: "P-9", qb_payment_ref: NO, qb_payment_amount: 1200, approved_by: "kevin@x.com", approved_at: "2026-12-02T10:00:00Z" });
});

// ── payments already in QuickBooks ──
import { matchRunPayments, seenText, runInvoiceRefs } from "../src/utils/signetQbPayment.js";
const qp = (ref, amount, apps, extra = {}) => ({ txn_id: `P-${ref}`, ref_number: ref, txn_date: "2026-11-16", amount: String(amount), unused_amount: "0.00", applied_to: apps.map(([r, a]) => ({ txn_type: "Invoice", invoice_ref: r, amount: String(a) })), ...extra });
const mlines = [inv("1", "692001", 1000), inv("2", "692002", 500), inv("3", "692003", 250), cred("4", "CB01520871", 100), inv("5", "CB01520871RP", 100), inv("6", "612345678", 40)];
const mrun = { sap_payment_no: NO, payment_date: "2026-11-16", net_paid: 1790 };
const match = (qbPayments, o = {}) => matchRunPayments({ run: mrun, lines: mlines, qbPayments, ...o });

test("only plain invoices count (no credits, RP, dropship); Mark-matched number is used", () => {
  assert.deepEqual(runInvoiceRefs(mlines), ["692001", "692002", "692003"]);
  assert.deepEqual(runInvoiceRefs(mlines, new Map([["692002", "Q-2"]])), ["692001", "Q-2", "692003"]);
});

test("recorded: every invoice applied by a QB payment", () => {
  const m = match([qp("11 16", 1790, [["692001", 1000], ["692002", 500], ["692003", 250]])]);
  assert.equal(m.status, "recorded");
  assert.equal(m.covered.length, 3);
  assert.equal(m.diff, 0);
  assert.equal(seenText(m), "In QB: payment 11 16 $1,790.00 (applies to 3 of 3 invoices)");
});

test("recorded across two payments, and a different amount is shown", () => {
  const m = match([qp("a", 1200, [["692001", 1000], ["692002", 200]]), qp("b", 600, [["692002", 300], ["692003", 250]])]);
  assert.equal(m.status, "recorded");
  assert.match(seenText(m), /applies to 3 of 3/);
  const d = match([qp("11 16", 1800.5, [["692001", 1000], ["692002", 500], ["692003", 250]])]);
  assert.equal(d.diff, 10.5);
  assert.match(seenText(d), /\$10\.50 more than Signet paid/);
});

test("partly: some invoices applied", () => {
  const m = match([qp("11 16", 1500, [["692001", 1000], ["692002", 500]])]);
  assert.equal(m.status, "partly");
  assert.deepEqual(m.missing, ["692003"]);
  assert.match(seenText(m), /^Partly in QB: 2 of 3 invoices/);
});

test("none: unrelated payments and a payment with nothing applied (unused cash) are ignored", () => {
  const m = match([qp("9/8/26", 500, [["999999", 500]]), qp("2009", 700, [], { unused_amount: "700.00" })]);
  assert.equal(m.status, "none");
  assert.equal(seenText(m), "");
  assert.equal(match([]).status, "none");
});

test("a payment numbered like the SAP Payment# counts even with no invoices applied (partly) and blocks posting", () => {
  const m = match([qp(NO, 1790, [])]);
  assert.equal(m.status, "partly");
  assert.equal(m.refMatch, true);
  assert.match(seenText(m), /none of these invoices are applied/);
  const p = planPayment({ run: mrun, lines: mlines, qbByNum: new Map(), seen: m });
  assert.equal(p.status, "blocked");
  assert.ok(codes(p).includes("partly-in-qb"));
});

test("ref = SAP Payment# with most invoices applied is recorded", () => {
  const m = matchRunPayments({ run: mrun, lines: [...mlines, inv("7", "692004", 10), inv("8", "692005", 10)], qbPayments: [qp(NO, 1, [["692001", 1], ["692002", 1], ["692003", 1], ["692004", 1]])] });
  assert.equal(m.status, "recorded"); // 4 of 5 = 80%
});

test("applied invoices that are not in the Signet run are listed", () => {
  const m = match([qp("11 16", 1790, [["692001", 1000], ["692002", 500], ["692003", 250], ["692777", 80]])]);
  assert.deepEqual(m.extras, [{ ref: "692777", amount: 80, payment_ref: "11 16" }]);
});

test("not loaded: unknown, and posting is blocked (can't rule out a duplicate)", () => {
  assert.equal(matchRunPayments({ run: mrun, lines: mlines, qbPayments: null }).status, "unknown");
  const p = planPayment({ run: mrun, lines: mlines, qbByNum: new Map(), seen: null });
  assert.ok(codes(p).includes("qb-payments-not-loaded"));
});

test("a recorded run is blocked with 'Already in QuickBooks as payment <ref>'", () => {
  const lines = [inv("1", "692001", 1000)];
  const m = matchRunPayments({ run: runOf(lines), lines, qbPayments: [qp("11 16", 1000, [["692001", 1000]])] });
  const p = planPayment({ run: runOf(lines), lines, qbByNum: qbOf(["692001", 1000]), seen: m });
  assert.equal(p.status, "in-qb");
  assert.equal(p.payload, null);
  assert.equal(p.blockers[0].text, "Already in QuickBooks as payment 11 16.");
  // nothing found in QB: the run can be posted
  const ok = planPayment({ run: runOf(lines), lines, qbByNum: qbOf(["692001", 1000]), seen: matchRunPayments({ run: runOf(lines), lines, qbPayments: [] }) });
  assert.equal(ok.status, "ready");
});
