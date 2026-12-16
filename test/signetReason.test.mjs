import test from "node:test";
import assert from "node:assert/strict";
import { defaultReason, reasonOf, totalsByReason } from "../src/utils/signetReason.js";
import { planDeductionWrites, DED_DERIVED } from "../src/utils/signetAp.js";

test("default reason comes from the reference; a plain CB is not known", () => {
  assert.equal(defaultReason("LP164707SKU20608766260922"), "late_fee");
  assert.equal(defaultReason("ZALELATE123"), "late_fee");
  assert.equal(defaultReason("QC141750/10SKU20609567"), "ticket_error");
  assert.equal(defaultReason("PAC123"), "pac");
  assert.equal(defaultReason("CB01520871FRT"), "freight_fee");
  assert.equal(defaultReason("CB01520871"), "not_known");
});

test("a picked reason wins, and uploads never write reason or confidence", () => {
  assert.equal(reasonOf({ reference: "CB1", reason: "assay" }), "assay");
  assert.ok(!DED_DERIVED.includes("reason") && !DED_DERIVED.includes("memo_confidence"));
  const d = { vim_invoice: "1", reference: "CB1", type: "price_variance", amount: 9 };
  const plan = planDeductionWrites([d], [{ ...d, amount: 5, reason: "assay", memo_confidence: "guess" }]);
  assert.ok(plan.updates.every((u) => !("reason" in u) && !("memo_confidence" in u)));
});

test("totals by reason", () => {
  const t = totalsByReason([{ reference: "CB1", amount: 1.1 }, { reference: "CB2", amount: 2.2 }, { reference: "PAC1", amount: 10 }]);
  assert.deepEqual(t.map((x) => [x.reason, x.count, x.total]), [["pac", 1, 10], ["not_known", 2, 3.3]]);
});
