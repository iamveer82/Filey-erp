import { describe, expect, it } from "vitest";
import { knownLocations, stockByLocation } from "../stockLocations";

describe("stock by location", () => {
  it("keeps the total and gives main whatever the others do not hold", () => {
    const moves = [
      { type: "purchase", qty: 10, ref: "PO 1" },
      { type: "transfer", qty: -4, ref: null },
      { type: "transfer", qty: 4, ref: "Branch 2" },
      { type: "transfer", qty: -1, ref: "branch 2" },
      { type: "transfer", qty: 1, ref: "Van" },
      { type: "sale", qty: -2, ref: "Invoice 7" },
    ];
    const held = stockByLocation(8, moves);
    expect([...held]).toEqual([["", 4], ["Branch 2", 3], ["Van", 1]]);
    expect([...held.values()].reduce((a, b) => a + b, 0)).toBe(8);
  });

  it("drops a location once it is empty and lists names once", () => {
    const moves = [
      { type: "transfer", qty: -2, ref: "" },
      { type: "transfer", qty: 2, ref: "Shop" },
      { type: "transfer", qty: -2, ref: "SHOP" },
      { type: "transfer", qty: 2, ref: null },
    ];
    expect([...stockByLocation(5, moves)]).toEqual([["", 5]]);
    expect(knownLocations({ 1: moves, 2: [{ type: "transfer", qty: 1, ref: "Annex" }] })).toEqual(["Annex", "Shop"]);
  });
});
