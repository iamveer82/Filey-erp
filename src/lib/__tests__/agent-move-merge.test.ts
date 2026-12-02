import { beforeEach, expect, it, vi } from "vitest";
import { crm, erp, setCacheOrg } from "../api";
import { runTool } from "../aiTools";
import { setDataMode } from "../dataMode";
import { setAgentMode } from "../agentMode";
import { stockByLocation } from "../stockLocations";

vi.mock("../log", async original => ({ ...await original<typeof import("../log")>(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// The two tools, against the real local data layer.
beforeEach(() => {
  localStorage.clear();
  setDataMode("local");
  setCacheOrg("test-org", "test-user");
  setAgentMode("auto");
});
const yes = () => true;

it("move_stock moves units to a branch and back to main by name", async () => {
  await runTool("create_product", { name: "RC 20L", quantity: 10 }, yes);
  const id = (await erp.products()).find(x => x.name === "RC 20L")!.id;
  await erp.updateProduct(id, { warehouse: "Jebel Ali" });
  expect(await runTool("move_stock", { product: "RC 20L", qty: 4, to: "Deira shop" }, yes)).toMatchObject({ ok: true });
  expect(await runTool("move_stock", { product: "RC 20L", qty: 1, from: "deira shop", to: "jebel ali" }, yes))
    .toMatchObject({ message: "Moved 1 × RC 20L from deira shop to main." });
  const p = (await erp.products()).find(x => x.name === "RC 20L")!;
  const moves = (await erp.stockMovements())[String(p.id)];
  expect([...stockByLocation(p.quantity, moves)]).toEqual([["", 7], ["Deira shop", 3]]);
});

it("merge_customers merges by name and refuses an unknown or ambiguous name", async () => {
  await crm.createCustomer({ name: "Acme LLC" } as never);
  await crm.createCustomer({ name: "Acme L.L.C.", email: "buy@acme.ae" } as never);
  expect(await runTool("merge_customers", { keep: "Acme LLC", duplicate: "Nobody" }, yes))
    .toMatchObject({ error: expect.stringContaining('No customer named "Nobody"') });
  expect(await runTool("merge_customers", { keep: "Acme LLC", duplicate: "Acme L.L.C." }, yes))
    .toMatchObject({ ok: true, filled: ["email"] });
  expect((await crm.customers()).map(c => [c.name, c.email])).toEqual([["Acme LLC", "buy@acme.ae"]]);
});
