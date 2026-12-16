import test from "node:test";
import assert from "node:assert/strict";
import { buildOverview, newSinceUpload, openPos } from "../src/utils/signetOverview.js";

test("openPos: totals open lines by PO and skips complete or cancelled", () => {
  const line = (po_number, order_status, order_qty = 2, unit_cost = 5) => ({ po_number, order_status, order_qty, unit_cost });
  const open = openPos([line("1", "ACKNOWLEDGED"), line("1", "ACKNOWLEDGED", 1), line("2", "COMPLETE"), line("3", "CANCELLED")]);
  assert.deepEqual(open, [{ po_number: "1", total_amount: 15 }]);
});

test("newSinceUpload: only lines first seen in the latest upload", () => {
  const rows = new Map([["a", { first_seen_at: "2026-12-16T10:00:00+00:00" }], ["b", { first_seen_at: "2026-12-09T10:00:00+00:00" }]]);
  const out = newSinceUpload([{ vim_invoice: "a" }, { vim_invoice: "b" }], rows, "2026-12-16T10:00:00+00:00");
  assert.deepEqual(out.map((d) => d.vim_invoice), ["a"]);
});

test("buildOverview: total adds runs, past due, unprocessed, open POs and takes off chargebacks", () => {
  const upcoming = { weeks: [{ monday: "2026-12-21", net: 100, invoices: [1], repayments: [] }], pastDue: { total: 10, count: 1 }, noDate: { total: 0, count: 0 }, anyRun: { total: 5 } };
  const base = { upcoming, missing: [{ amount: 20, days: 14 }], issues: [{ type: "paid_short", diff: -4 }, { type: "amount_diff", diff: 9 }], deductions: [{ status: "new", qb_cm_ref: "CB1", amount: 7 }], pos: [{ total_amount: "50" }] };
  const o = buildOverview(base);
  assert.equal(o.comingIn, 175);
  assert.deepEqual(o.lower, { total: 4, count: 1 });
  assert.equal(o.notProcessed.late, 1);
  assert.deepEqual(o.unknown, { total: 7, count: 1 });
  assert.equal(buildOverview({ ...base, missing: null }).comingIn, null);
});
