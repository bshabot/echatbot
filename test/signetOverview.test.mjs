import test from "node:test";
import assert from "node:assert/strict";
import { buildOverview, newSinceUpload, openPos } from "../src/utils/signetOverview.js";

test("openPos: drops billed, shipped and duplicate POs", () => {
  const pos = [{ po_number: "1" }, { po_number: "2" }, { po_number: "3" }, { po_number: "4", marked_shipped_at: "2026-01-01" }, { po_number: "3" }];
  const open = openPos(pos, { signet: [{ po_number: "1", type: "INVOICE" }], qb: [{ po: "2" }] });
  assert.deepEqual(open.map((p) => p.po_number), ["3"]);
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
