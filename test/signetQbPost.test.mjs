import test from "node:test";
import assert from "node:assert/strict";
import {
  qbNumberFor, buildCreditMemoPayload, buildRepaymentSoPayload, alreadyPostedMessage, duplicateState,
  idempotencyKeyFor, savedFieldsAfterCreate, txnIdOf, repaymentEligibility, TOO_LONG_MSG, NO_PO_NOTE,
  memoEditPlan, memoEditError, memoEditSaved, withSignetRef, memoPrefillForEdit, signetRefTag, autoEligible, autoSkipReason, autoCmNumber, planAutoPost, runAutoPost, groupSkipped, AUTO_CAP, autoPromptText,
} from "../src/utils/signetQbPost.js";

const CB = { vim_invoice: "9001", reference: "CB01520871", po_number: "156490", amount: 1072.26 };
const LP = { vim_invoice: "9002", reference: "LP156490SKU1234", po_number: "156490", amount: 50 };

test("CM# stays exactly as Signet writes it when it fits", () => {
  const n = qbNumberFor("CB01520871");
  assert.equal(n.number, "CB01520871");
  assert.equal(n.fits, true);
  assert.equal(n.message, "");
});

test("too-long number is blocked and gets a suggestion (last 11 chars)", () => {
  const n = qbNumberFor("LP156490SKU1234");
  assert.equal(n.fits, false);
  assert.equal(n.number, "");
  assert.equal(n.message, TOO_LONG_MSG);
  assert.equal(n.suggestion, "156490SKU1234".slice(-11));
  assert.equal(n.suggestion.length, 11);
});

test("trailing RP is trimmed when that fits in 11", () => {
  assert.equal(qbNumberFor("CB01520871RP").suggestion, "CB01520871");
  assert.equal(qbNumberFor("CB01520871RP").fits, false);
});

test("credit memo for CB01520871: exact payload", () => {
  const r = buildCreditMemoPayload(CB, "Price variance");
  assert.equal(r.ok, true);
  assert.deepEqual(r.payload, {
    customer: "Zales Corporation   -ZALES",
    ref_number: "CB01520871",
    po_number: "156490",
    memo: "Price variance | Signet ref CB01520871",
    lines: [
      { item: "Chargebacks", amount: "1072.26", description: "Price variance | Signet ref CB01520871" }, // line 1: description == memo
      { item: "Chargebacks", amount: "0.00", description: "Signet ref CB01520871" }, // line 2: reference only
    ],
  });
  assert.equal(r.payload.dry_run, undefined); // the caller decides dry-run, the builder never sends false
  assert.match(r.preview.text, /Credit memo CB01520871/);
  assert.match(r.preview.text, /Line 1: Chargebacks, \$1,072\.26, Price variance \| Signet ref CB01520871/);
  assert.match(r.preview.text, /Line 2: Chargebacks, \$0\.00, Signet ref CB01520871/);
  assert.match(r.preview.text, /PO #: 156490/);
});

test("amount is always positive on the credit memo", () => {
  assert.equal(buildCreditMemoPayload({ ...CB, amount: -1072.26 }, "x").payload.lines[0].amount, "1072.26");
});

test("memo is optional: default is just the Signet ref; typed keeps the old format", () => {
  for (const m of ["", "   ", undefined]) {
    const r = buildCreditMemoPayload(CB, m);
    assert.equal(r.ok, true);
    assert.equal(r.payload.memo, "Signet ref CB01520871");
    assert.match(r.preview.text, /Memo: Signet ref CB01520871$/m);
  }
  assert.equal(buildCreditMemoPayload(CB, "Price variance").payload.memo, "Price variance | Signet ref CB01520871");
});

test("zero amount is rejected", () => {
  assert.equal(buildCreditMemoPayload({ ...CB, amount: 0 }, "x").ok, false);
});

test("LP reference is blocked until a short number is typed; duplicate check uses what was typed", () => {
  const blocked = buildCreditMemoPayload(LP, "Late");
  assert.equal(blocked.ok, false);
  assert.ok(blocked.errors.includes(TOO_LONG_MSG));
  assert.equal(blocked.tooLong, true);
  const typed = buildCreditMemoPayload(LP, "Late", { number: blocked.suggestion });
  assert.equal(typed.ok, true);
  assert.equal(typed.payload.ref_number, blocked.suggestion);
  assert.equal(typed.payload.memo, "Late | Signet ref LP156490SKU1234");
  assert.equal(idempotencyKeyFor("cm", typed.payload.ref_number), `cm:${blocked.suggestion}`);
  const stillLong = buildCreditMemoPayload(LP, "Late", { number: "WAYTOOLONGNUMBER" });
  assert.equal(stillLong.ok, false);
});

test("no PO: reference left empty and the preview says so", () => {
  const r = buildCreditMemoPayload({ ...CB, po_number: null }, "x");
  assert.equal(r.ok, true);
  assert.equal("po_number" in r.payload, false);
  assert.ok(r.preview.text.includes(NO_PO_NOTE));
});

test("one credit memo per chargeback: each builds its own payload", () => {
  const a = buildCreditMemoPayload(CB, "m"), b = buildCreditMemoPayload({ ...CB, reference: "CB01520999", amount: 5 }, "m");
  assert.notEqual(a.payload.ref_number, b.payload.ref_number);
  assert.equal(b.payload.lines.length, 2);
});

const RP = { vendor_invoice: "CB01520871RP", amount: 1072.26, status: "PAID", payment_date: "2026-11-10" };
test("repayment sales order: shape, number rule, memo", () => {
  const blocked = buildRepaymentSoPayload(CB, RP); // 12 chars: blocked until a number is entered
  assert.equal(blocked.ok, false);
  assert.equal(blocked.suggestion, "CB01520871"); // RP trimmed, fits
  const r = buildRepaymentSoPayload(CB, RP, { number: blocked.suggestion });
  assert.equal(r.ok, true);
  assert.equal(r.payload.ref_number, "CB01520871");
  assert.equal(r.payload.po_number, "156490");
  assert.equal(r.payload.memo, "Repayment of CB01520871 (CB01520871RP)");
  assert.deepEqual(r.payload.lines, [
    { item: "Chargebacks", amount: "1072.26", description: "Repayment of CB01520871 (CB01520871RP)" },
    { item: "Chargebacks", amount: "0.00", description: "Signet ref CB01520871RP" },
  ]);
  assert.match(r.preview.text, /Sales order/);
});

test("repayment blocked when RP is not paid", () => {
  assert.equal(buildRepaymentSoPayload(CB, { ...RP, status: "APPROVED" }).ok, false);
});

test("repayment SO number too long and no override", () => {
  const r = buildRepaymentSoPayload(LP, { ...RP, vendor_invoice: "LP156490SKU1234RP" });
  assert.equal(r.ok, false);
  assert.ok(r.errors.includes(TOO_LONG_MSG));
});

test("local idempotency: already-posted rows are refused", () => {
  assert.equal(alreadyPostedMessage(CB, "cm"), "");
  assert.match(alreadyPostedMessage({ ...CB, qb_txn_id: "T1", qb_cm_ref: "CB01520871" }, "cm"), /Already added to QuickBooks as CB01520871/);
  assert.match(alreadyPostedMessage({ ...CB, qb_repayment_txn_id: "T2" }, "so"), /already added/);
  assert.equal(alreadyPostedMessage({ ...CB, qb_txn_id: "T1" }, "so"), "");
});

test("duplicate check results", () => {
  assert.equal(duplicateState({ checked: true, found: [] }).state, "clear");
  assert.equal(duplicateState({ checked: true, found: [{ txn_id: "A" }] }, "credit memo", "X").state, "duplicate");
  assert.equal(duplicateState({ checked: true, found: [], error: "down" }).state, "unchecked");
  assert.equal(duplicateState(null).state, "unchecked");
  assert.equal(duplicateState({ checked: false, found: [] }).state, "unchecked");
});

test("saved fields after create", () => {
  const cm = savedFieldsAfterCreate("cm", { number: "CB01520871", txnId: "T9", who: "a@b.c", at: "2026-11-24T00:00:00Z" });
  assert.deepEqual(cm, { qb_cm_ref: "CB01520871", qb_txn_id: "T9", qb_posted_by: "a@b.c", qb_posted_at: "2026-11-24T00:00:00Z" });
  assert.ok(!("status" in cm) && !("done_reason" in cm)); // posting must not move the row to Done
  assert.deepEqual(savedFieldsAfterCreate("so", { number: "S1", txnId: "T8" }), { qb_repayment_ref: "S1", qb_repayment_txn_id: "T8" });
  assert.equal(txnIdOf({ txn_id: "T9" }), "T9");
  assert.equal(txnIdOf(null), "");
});

test("repayment eligibility", () => {
  assert.equal(repaymentEligibility({ ...CB, qb_txn_id: "T1" }, RP).ok, true);
  assert.equal(repaymentEligibility(CB, RP).ok, false);
  assert.equal(repaymentEligibility({ ...CB, qb_txn_id: "T1" }, { ...RP, status: "APPROVED" }).ok, false);
  assert.equal(repaymentEligibility({ ...CB, qb_txn_id: "T1", qb_repayment_txn_id: "S" }, RP).ok, false);
  assert.equal(repaymentEligibility({ ...CB, qb_txn_id: "T1" }, null).ok, false);
});

// ── auto-post ──
const ded = (o) => ({ status: "new", amount: 100, type: "price_variance", reference: "CB01520871", po_number: "156490", ...o });
const LPD = (o) => ded({ type: "late", reference: "LP156489SKU12345678", po_number: "156489", ...o });

test("auto eligibility: CB price variance and LP late only", () => {
  assert.equal(autoEligible(ded()), true);
  assert.equal(autoEligible(LPD()), true);
  assert.equal(autoEligible(ded({ type: "qc", reference: "QC156490/1SKU123" })), false);
  assert.equal(autoEligible(ded({ type: "zales_late", reference: "ZALELATE123" })), false);
  assert.equal(autoEligible(ded({ type: "allowance", reference: "PAC123" })), false);
  assert.equal(autoEligible(ded({ type: "unknown", reference: "CB01520871FRT" })), false);
  assert.equal(autoEligible(ded({ type: "unknown", reference: "WHATEVER" })), false);
  assert.match(autoSkipReason(ded({ type: "qc", reference: "QC156490/1" })), /QC/);
});

test("auto: CB with a suffix or too long is not auto-posted", () => {
  assert.match(autoSkipReason(ded({ reference: "CB01520871FRT" })), /suffix|review/i);
  assert.match(autoSkipReason(ded({ reference: "CB015208712345" })), /too long/i);
  assert.match(autoSkipReason(ded({ reference: "156490/1QCCB", type: "qc" })), /QC/);
});

test("auto: no-PO LP, bad PO, amount, status, already posted, window", () => {
  assert.match(autoSkipReason(LPD({ po_number: null, reference: "LPSKU" })), /6-digit PO/);
  assert.match(autoSkipReason(LPD({ po_number: "12345", reference: "LP12345SKU12345678" })), /6-digit PO/);
  assert.match(autoSkipReason(ded({ amount: 0 })), /not more than 0/);
  assert.equal(autoEligible(ded({ status: "done" })), false);
  assert.equal(autoEligible(ded({ status: "disputed" })), false);
  assert.equal(autoEligible(ded({ qb_cm_ref: "CB01520871" })), false);
  assert.equal(autoEligible(ded({ qb_txn_id: "T1" })), false);
  const old = { postedOn: () => "2025-12-31" }, ok = { postedOn: () => "2026-01-01" };
  assert.match(autoSkipReason(ded(), old), /data start/);
  assert.equal(autoEligible(ded(), ok), true);
  assert.equal(autoEligible(ded(), { postedOn: () => null }), false);
});

test("autoCmNumber: CB untouched, LP counter, cap on length", () => {
  assert.deepEqual(autoCmNumber(ded()), { number: "CB01520871" });
  assert.deepEqual(autoCmNumber(LPD()), { number: "LP156489-1" });
  assert.deepEqual(autoCmNumber(LPD(), new Set(["LP156489-1"])), { number: "LP156489-2" });
  assert.deepEqual(autoCmNumber(LPD(), ["lp156489-1", "LP156489-2"]), { number: "LP156489-3" });
  assert.deepEqual(autoCmNumber(LPD(), new Set(["LP156490-1"])), { number: "LP156489-1" }); // other PO's counter is separate
  assert.equal(autoCmNumber(LPD()).number.length, 10);
  const full = new Set(Array.from({ length: 99 }, (_, i) => `LP156489-${i + 1}`));
  assert.equal(autoCmNumber(LPD(), full).number, undefined);
  assert.match(autoCmNumber(LPD(), full).skip, /No free short number/);
  assert.match(autoCmNumber(ded(), new Set(["CB01520871"])).skip, /already used/);
});

test("planAutoPost: batches, reserves LP numbers, skips, reasons", () => {
  const list = [
    ded({ vim_invoice: "1" }),
    LPD({ vim_invoice: "2", amount: 20.5 }),
    LPD({ vim_invoice: "3", reference: "LP156489SKU99999999", amount: 10 }),
    ded({ vim_invoice: "4", type: "qc", reference: "QC1/2" }),
    ded({ vim_invoice: "5", status: "done" }),
    ded({ vim_invoice: "6", reference: "CB01520999", qb_cm_ref: "CB01520999" }),
    ded({ vim_invoice: "7", reference: "CB01520871FRT", type: "unknown" }),
  ];
  const p = planAutoPost(list, ["LP156489-1"]);
  assert.deepEqual(p.toPost.map((x) => x.number), ["CB01520871", "LP156489-2", "LP156489-3"]);
  assert.equal(p.total, 130.5);
  assert.equal(p.skipped.length, 2); // QC + FRT; done and already-posted are not candidates
  assert.equal(p.waiting, 0);
  const g = groupSkipped(p.skipped);
  assert.equal(g.reduce((a, x) => a + x.count, 0), 2);
});

test("planAutoPost: cap leaves the rest waiting", () => {
  const list = Array.from({ length: 5 }, (_, i) => ded({ vim_invoice: String(i), reference: `CB0000000${i}` }));
  const p = planAutoPost(list, [], { cap: 3 });
  assert.equal(p.toPost.length, 3);
  assert.equal(p.waiting, 2);
  assert.equal(AUTO_CAP, 50);
  assert.equal(planAutoPost(list, []).toPost.length, 5);
});

test("planAutoPost: window option applies", () => {
  const p = planAutoPost([ded({ vim_invoice: "1" })], [], { postedOn: () => "2025-06-01" });
  assert.equal(p.toPost.length, 0);
  assert.match(p.skipped[0].reason, /data start/);
});

test("runAutoPost stops at the first failure or unknown and attempts nothing after", async () => {
  const items = ["a", "b", "c", "d"].map((n) => ({ number: n }));
  const seen = [];
  const r = await runAutoPost(items, async (e) => { seen.push(e.number); return e.number === "b" ? { unknown: true, message: "check QB" } : { ok: true }; });
  assert.deepEqual(seen, ["a", "b"]);
  assert.equal(r.posted.length, 1);
  assert.equal(r.stoppedAt.entry.number, "b");
  assert.equal(r.stoppedAt.result.unknown, true);
  assert.deepEqual(r.notAttempted.map((x) => x.number), ["c", "d"]);
  const ok = await runAutoPost(items, async () => ({ ok: true }));
  assert.equal(ok.posted.length, 4);
  assert.equal(ok.stoppedAt, null);
  const thrown = await runAutoPost(items, async () => undefined);
  assert.equal(thrown.stoppedAt.entry.number, "a");
});

test("runAutoPost: a skip (CM# already in QB) does not stop the batch", async () => {
  const items = ["a", "b", "c"].map((n) => ({ number: n }));
  const r = await runAutoPost(items, async (e) => (e.number === "b" ? { skip: true, message: "exists" } : { ok: true }));
  assert.equal(r.posted.length, 2);
  assert.equal(r.skippedLater.length, 1);
  assert.equal(r.stoppedAt, null);
});

test("autoPromptText: 3 CB + 2 LP eligible, 1 QC skipped", () => {
  const list = [
    ded({ vim_invoice: "1", reference: "CB01520871", amount: 1072.26 }),
    ded({ vim_invoice: "2", reference: "CB01520872", amount: 10 }),
    ded({ vim_invoice: "3", reference: "CB01520873", amount: 20 }),
    LPD({ vim_invoice: "4", amount: 5 }),
    LPD({ vim_invoice: "5", reference: "LP156489SKU99999999", amount: 2.5 }),
    ded({ vim_invoice: "6", type: "qc", reference: "QC156490/1SKU123" }),
  ];
  const t = autoPromptText(planAutoPost(list, []));
  assert.equal(t.title, "Post 5 chargebacks to QuickBooks? ($1,109.76)");
  assert.equal(t.willPost, "Will post as credit memos: CB01520871, CB01520872, CB01520873, LP156489-1, LP156489-2.");
  assert.deepEqual(t.review, ["1 for review, not posted: QC chargeback, reviewed by hand (QC156490/1SKU123)"]);
  assert.equal(t.waiting, "");
  assert.equal(autoPromptText(planAutoPost([ded()], [])).title, "Post 1 chargeback to QuickBooks? ($100.00)");
  const big = planAutoPost(Array.from({ length: 7 }, (_, i) => ded({ vim_invoice: String(i), reference: `CB0000000${i}` })), [], { cap: 6 });
  const bt = autoPromptText(big);
  assert.match(bt.willPost, /and 1 more\.$/);
  assert.match(bt.waiting, /1 more are waiting/);
});

test("after posting, the row is still eligible-looking for the list but never re-planned", () => {
  const posted = { ...ded({ vim_invoice: "1" }), ...savedFieldsAfterCreate("cm", { number: "CB01520871", txnId: "T1", who: "a", at: "x" }) };
  assert.equal(posted.status, "new"); // stays active
  const p = planAutoPost([posted, ded({ vim_invoice: "2", reference: "CB01520872" })], []);
  assert.deepEqual(p.toPost.map((x) => x.number), ["CB01520872"]); // already in QB: excluded from further posting
  assert.equal(p.skipped.length, 0);
});

test("memo and description are always the same text on new credit memos and repayment SOs", () => {
  for (const m of ["", "Price variance"]) {
    const r = buildCreditMemoPayload(CB, m);
    assert.equal(r.payload.lines[0].description, r.payload.memo);
  }
  assert.equal(buildCreditMemoPayload(CB, "").payload.lines[0].description, "Signet ref CB01520871");
  const so = buildRepaymentSoPayload(CB, RP, { number: "CB01520871" });
  assert.equal(so.payload.lines[0].description, so.payload.memo);
});

test("memoEditPlan: Memo and Description are the same new text", () => {
  const p = memoEditPlan("Signet ref CB01520871", "  Price variance - PO 156490 ");
  assert.deepEqual(p, { ok: true, errors: [], memo: "Price variance - PO 156490", description: "Price variance - PO 156490", changed: true });
  assert.equal(memoEditPlan("same", " same ").changed, false);
  assert.equal(memoEditPlan("x", "  ").ok, false);
  assert.equal(memoEditPlan("x", "a".repeat(4096)).ok, false);
  assert.equal(memoEditPlan("x", "a".repeat(4095)).ok, true);
});

test("memoEditError: connector too old, missing, conflict, other", () => {
  assert.equal(memoEditError({ status: 404, detail: "Not Found" }).kind, "old");
  assert.match(memoEditError({ status: 404, detail: "Not Found" }).message, /0\.13\.0/);
  assert.equal(memoEditError({ status: 404, detail: "credit memo 5 not found in QuickBooks" }).kind, "missing");
  assert.equal(memoEditError({ status: 409, detail: { message: "changed since the preview; nothing was written" } }).kind, "conflict");
  assert.equal(memoEditError({ status: 502, message: "QB API 502 ..." }).message, "QB API 502 ...");
});

test("memoEditSaved: local memo = the text, with a log line", () => {
  const s = memoEditSaved({ vim_invoice: "9", note: "old" }, " new text ", { who: "a@b.c", at: "T" });
  assert.deepEqual(s.patch, { note: "new text", updated_at: "T" });
  assert.deepEqual(s.log, { vim_invoice: "9", who: "a@b.c", at: "T", from_value: "memo: old", to_value: "qb memo updated: new text" });
});

test("memoEditPlan sends exactly the text, no Signet ref suffix, and refuses empty", () => {
  const p = memoEditPlan("Price variance | Signet ref CB01520871", "Price variance");
  assert.equal(p.memo, "Price variance");
  assert.equal(p.description, "Price variance");
  assert.equal(p.changed, true);
  assert.ok(!/Signet ref/.test(p.memo));
  const empty = memoEditPlan("old memo in QB", "");
  assert.equal(empty.ok, false);
  assert.match(empty.errors[0], /empty/);
  assert.equal(memoEditPlan("old", "   ").ok, false);
  assert.equal(memoEditPlan("Price variance", "Price variance").changed, false); // typed text already in QuickBooks
});

test("withSignetRef: append once, never duplicate, never invent from empty", () => {
  assert.equal(withSignetRef("Price variance", "CB01520871"), "Price variance | Signet ref CB01520871");
  assert.equal(withSignetRef("Price variance | Signet ref CB01520871", "CB01520871"), "Price variance | Signet ref CB01520871");
  assert.equal(withSignetRef("see signet ref cb01520871 here", "CB01520871"), "see signet ref cb01520871 here");
  assert.equal(withSignetRef("Signet ref CB01520871", "CB01520871"), "Signet ref CB01520871");
  assert.equal(withSignetRef("  ", "CB01520871"), "");
  assert.equal(withSignetRef("text", ""), "text");
  assert.equal(signetRefTag(" CB1 "), "Signet ref CB1");
  // a different ref's tag does not count
  assert.equal(withSignetRef("Signet ref CB99", "CB1"), "Signet ref CB99 | Signet ref CB1");
});

test("memoPrefillForEdit: backfill for rows already in QB", () => {
  assert.equal(memoPrefillForEdit("Price variance", "CB01520871"), "Price variance | Signet ref CB01520871");
  assert.equal(memoPrefillForEdit("", "CB01520871"), "Signet ref CB01520871");
  assert.equal(memoPrefillForEdit(null, "CB01520871"), "Signet ref CB01520871");
  assert.equal(memoPrefillForEdit("Price variance | Signet ref CB01520871", "CB01520871"), "Price variance | Signet ref CB01520871");
});

test("memoEditPlan with a ref: appends, no duplicate, empty still refused", () => {
  const a = memoEditPlan("old", "Price variance - PO 156490", "CB01520871");
  assert.equal(a.memo, "Price variance - PO 156490 | Signet ref CB01520871");
  assert.equal(a.description, a.memo);
  const b = memoEditPlan("old", "Price variance, Signet ref CB01520871", "CB01520871");
  assert.equal(b.memo, "Price variance, Signet ref CB01520871");
  const e = memoEditPlan("old", "   ", "CB01520871");
  assert.equal(e.ok, false);
  assert.equal(e.memo, "");
  assert.equal(memoEditPlan("Price variance | Signet ref CB01520871", "Price variance", "CB01520871").changed, false);
});

test("create then save: the page memo equals the memo that went to QuickBooks", () => {
  for (const [typed, want] of [["Price variance", "Price variance | Signet ref CB01520871"], ["", "Signet ref CB01520871"]]) {
    const payload = buildCreditMemoPayload(CB, typed).payload;
    const f = savedFieldsAfterCreate("cm", { number: "CB01520871", txnId: "T1", who: "a", at: "x", memo: payload.memo });
    assert.equal(f.note, want);
    assert.equal(f.note, payload.memo);
    assert.equal(payload.lines[0].description, f.note);
  }
  assert.ok(!("note" in savedFieldsAfterCreate("so", { number: "S1", txnId: "T", memo: "Repayment of X (Y)" }))); // repayment memo does not overwrite the page memo
  assert.ok(!("note" in savedFieldsAfterCreate("cm", { number: "N", txnId: "T" })));
});

test("two lines: line 2 is the same item at 0.00 with the Signet ref, per type", () => {
  const cm = buildCreditMemoPayload(CB, "Price variance").payload;
  assert.equal(cm.lines.length, 2);
  assert.equal(cm.lines[1].item, cm.lines[0].item);
  assert.equal(cm.lines[1].amount, "0.00");
  assert.deepEqual(Object.keys(cm.lines[1]).sort(), ["amount", "description", "item"]); // no quantity / rate
  assert.equal(cm.lines[0].description, cm.memo); // memo == line-1 description
  // long LP reference: the FULL reference on line 2 (the CM# is a typed short number)
  const lp = buildCreditMemoPayload({ ...LP, reference: "LP156489SKU20610440260817" }, "Late", { number: "LP156489-1" }).payload;
  assert.equal(lp.ref_number, "LP156489-1");
  assert.equal(lp.lines[1].description, "Signet ref LP156489SKU20610440260817");
  assert.equal(lp.lines[0].description, "Late | Signet ref LP156489SKU20610440260817");
  // repayment: the repayment reference on line 2, memo + line 1 keep "Repayment of ..."
  const so = buildRepaymentSoPayload(CB, RP, { number: "CB01520871" });
  assert.equal(so.payload.lines[1].description, "Signet ref CB01520871RP");
  assert.equal(so.payload.lines[1].amount, "0.00");
  assert.equal(so.payload.memo, "Repayment of CB01520871 (CB01520871RP)");
  assert.equal(so.payload.lines[0].description, so.payload.memo);
  assert.match(so.preview.text, /Line 2: Chargebacks, \$0\.00, Signet ref CB01520871RP/);
  // the total is still just line 1
  assert.equal(so.preview.amount, 1072.26);
});
