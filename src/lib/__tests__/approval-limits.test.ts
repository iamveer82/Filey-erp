import { describe, expect, it } from "vitest";
import { aboveLimit } from "../approvals";

// Same cases as supabase/tests/approval-limits.sql, so the badge in the app
// says what the database will do.
describe("aboveLimit", () => {
  const inr = { currency: "INR", rates: { INR: 0.0435, USD: 3.6725 } };

  it("compares an order in the limit's currency as it is", () => {
    expect(aboveLimit(inr, 100000, 2000000, "INR")).toBe(true);
    expect(aboveLimit(inr, 100000, 90000, "inr")).toBe(false);
  });

  it("values other currencies with the saved rates", () => {
    expect(aboveLimit(inr, 100000, 3000, "USD")).toBe(true); // Rs 253,276
    expect(aboveLimit(inr, 100000, 1000, "USD")).toBe(false); // Rs 84,425
    expect(aboveLimit({ currency: "USD", rates: { USD: 3.6725 } }, 1000, 5000, "AED")).toBe(true);
    expect(aboveLimit({ currency: "USD", rates: { USD: 3.6725 } }, 1000, 500, "USD")).toBe(false);
  });

  it("needs approval when a currency has no saved rate", () => {
    expect(aboveLimit(inr, 100000, 1, "KWD")).toBe(true);
    expect(aboveLimit({ currency: "AED", rates: {} }, 1000, 1, "USD")).toBe(true);
  });

  it("treats a missing currency as AED and no limit as no limit", () => {
    expect(aboveLimit({ currency: "", rates: {} }, 1000, 1500, null)).toBe(true);
    expect(aboveLimit(inr, 0, 99999999, "INR")).toBe(false);
  });
});
