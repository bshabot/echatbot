import test from "node:test";
import assert from "node:assert/strict";
import { buildOverview, newSinceUpload, openPos, sinceUpload } from "../src/utils/signetOverview.js";

const line = (po_number, order_status = "ACKNOWLEDGED", order_qty = 2, unit_cost = 5) => ({ po_number, order_status, order_qty, unit_cost });
const inv = (po, amount, type = "Invoice") => ({ po, amount, type });

test("openPos: totals open lines by PO and skips complete or cancelled", () => {
  const open = openPos([line("1"), line("1", "ACKNOWLEDGED", 1), line("2", "COMPLETE"), line("3", "CANCELLED")], []);
  assert.deepEqual(open, [{ po_number: "1", total_amount: 15 }]);
});

test("openPos: no invoice keeps full value, over-invoiced is dropped, partly invoiced shows the remainder", () => {
  const open = openPos([line("1"), line("2"), line(" 3 ", "ACKNOWLEDGED", 10)], [inv("2", 12), inv(" 3", 20), inv("3 ", 5), inv("1", 99, "Credit Memo")]);
  assert.deepEqual(open, [{ po_number: "1", total_amount: 10 }, { po_number: "3", total_amount: 25 }]);
});

test("openPos: null without the QuickBooks list", () => {
  assert.equal(openPos([line("1")], null), null);
});

test("newSinceUpload: only lines first seen in the latest upload", () => {
  const rows = new Map([["a", { first_seen_at: "2026-12-16T10:00:00+00:00" }], ["b", { first_seen_at: "2026-12-09T10:00:00+00:00" }]]);
  const out = newSinceUpload([{ vim_invoice: "a" }, { vim_invoice: "b" }], rows, "2026-12-16T10:00:00+00:00");
  assert.deepEqual(out.map((d) => d.vim_invoice), ["a"]);
});

test("buildOverview: coming in is billed money only; open POs make the grand total", () => {
  const upcoming = { weeks: [{ monday: "2026-12-21", net: 100, invoices: [1], repayments: [] }], pastDue: { total: 10, count: 1 }, noDate: { total: 0, count: 0 }, anyRun: { total: 5 } };
  const base = { upcoming, missing: [{ amount: 20, days: 14 }], issues: [{ type: "paid_short", diff: -4 }, { type: "amount_diff", diff: 9 }], deductions: [{ status: "new", qb_cm_ref: "CB1", amount: 7 }], pos: [{ total_amount: "50" }] };
  const o = buildOverview(base);
  assert.equal(o.comingIn, 125);
  assert.equal(o.withOpenPos, 175);
  const noPos = buildOverview({ ...base, pos: null });
  assert.deepEqual([noPos.comingIn, noPos.withOpenPos], [125, null]);
  assert.deepEqual(o.lower, { total: 4, count: 1 });
  assert.equal(o.notProcessed.late, 1);
  assert.deepEqual(o.unknown, { total: 7, count: 1 });
  assert.equal(buildOverview({ ...base, missing: null }).comingIn, null);
});

test("sinceUpload: paid invoices only, new invoices and chargebacks, amount changes on seen lines, no dropship", () => {
  const up = "2026-12-14T19:00:00+00:00", old = "2026-12-01T00:00:00+00:00";
  const row = (vim_invoice, vendor_invoice, amount, first_seen_at = old, type = "INVOICE") => ({ vim_invoice, vendor_invoice, amount, first_seen_at, type });
  const rows = [row("1", "700001", 100), row("2", "611030315", 8), row("3", "CB01000001", 5, old, "CREDIT"), row("4", "700002", 40, up), row("5", "700003", 90), row("6", "CB01000002", 7, up, "CREDIT")];
  const paid = (vim_invoice, changed_at = up) => ({ vim_invoice, field: "status", old_value: "APPROVED", new_value: "PAID", changed_at });
  const changes = [paid("1"), paid("2"), paid("3"), paid("5", old), { vim_invoice: "5", field: "amount", old_value: "100", new_value: "90", changed_at: up }];
  const out = sinceUpload({ changes, rows, deductions: [{ vim_invoice: "6", reference: "CB01000002", amount: 7 }], uploadedAt: up });
  assert.deepEqual(out.map((g) => [g.key, g.count, g.total]), [["paid", 1, 100], ["invoices", 1, 40], ["chargebacks", 1, 7], ["amount", 1, -10]]);
  assert.deepEqual(sinceUpload({ changes: [], rows: [rows[0]], deductions: [], uploadedAt: up }), []);
});
