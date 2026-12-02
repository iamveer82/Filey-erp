import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../realtime", () => ({ notifyDataChanged: vi.fn() }));
vi.mock("../supabase", async () => {
  const { localClient } = await import("../localdb");
  return { isConfigured: true, supabase: null, sb: () => localClient };
});

import { erp, setCacheOrg } from "../api";
import { localClient } from "../localdb";
import { stockByLocation } from "../stockLocations";

const rows = async (table: string) => (await localClient.from(table).select("*")).data as any[];

beforeEach(async () => {
  localStorage.clear(); localStorage.setItem("filey_data_mode", "local");
  setCacheOrg(null); setCacheOrg("org", "alice");
  await localClient.from("products").insert({ id: 1, name: "Widget", quantity: 10 });
});

it("moves stock between locations without changing the total", async () => {
  await erp.transferStock(1, 4, "", "Branch 2");
  await erp.transferStock(1, 1.5, "branch 2", "Van", "for delivery");
  const moves = await rows("stock_movements");
  expect(moves).toHaveLength(4);
  expect(moves.reduce((s, m) => s + Number(m.qty), 0)).toBe(0);
  expect(Number((await rows("products"))[0].quantity)).toBe(10);
  expect([...stockByLocation(10, moves)]).toEqual([["", 6], ["Branch 2", 2.5], ["Van", 1.5]]);
  expect(moves[3].note).toBe("for delivery · Moved from branch 2 to Van");
});

it("refuses to move more than a location holds, or to the same place", async () => {
  await erp.transferStock(1, 3, "", "Shop");
  await expect(erp.transferStock(1, 4, "Shop", "")).rejects.toThrow("Only 3 at Shop.");
  await expect(erp.transferStock(1, 1, "Shop", " shop ")).rejects.toThrow("two different locations");
  await expect(erp.transferStock(1, 0, "", "Shop")).rejects.toThrow("above zero");
  expect(await rows("stock_movements")).toHaveLength(2);
});
