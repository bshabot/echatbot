import test from "node:test";
import assert from "node:assert/strict";
import { parseSlip, linesIn } from "../src/utils/label4x6.js";

const it = (s, x, y) => ({ s, x, y });
const slip = [
  it("BILL TO:", 25, 77), it("Chantel Channer Nunes", 60, 77), it("38 Arbor Meadow Dr", 60, 85), it("Sicklerville, NJ 08081", 60, 93), it("US", 60, 101),
  it("ORD#:", 245, 78), it("10001345491097", 280, 78),
  it("SHIP TO:", 382, 77), it("Chantel Channer Nunes", 420, 77), it("38 Arbor Meadow Dr", 420, 85),
  it("B2740R-GP/6", 60, 150), it("$21.33", 440, 150), it("$21.33", 505, 150),
  it("Order Date: 12/15/2026", 300, 440),
];

test("parseSlip reads order number, date, prices and addresses", () => {
  const s = parseSlip(slip);
  assert.equal(s.ord, "10001345491097");
  assert.equal(s.date, "12/15/2026");
  assert.deepEqual(s.priceRows, [{ unit: "$21.33", ext: "$21.33" }]);
  assert.equal(s.bill[0], "Chantel Channer Nunes");
  assert.equal(s.ship[1], "38 Arbor Meadow Dr");
});

test("parseSlip returns one price row per item line", () => {
  const two = [...slip, it("$25.00", 440, 190), it("$25.00", 505, 190)];
  assert.equal(parseSlip(two).priceRows.length, 2);
});

test("linesIn groups items on the same row", () => {
  assert.deepEqual(linesIn(slip, 10, 60, 220, 125)[0], "BILL TO: Chantel Channer Nunes");
});
