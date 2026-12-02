import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../realtime", () => ({ notifyDataChanged: vi.fn() }));
vi.mock("../supabase", async () => {
  const { localClient } = await import("../localdb");
  return { isConfigured: true, supabase: null, sb: () => localClient };
});

import { crm, setCacheOrg } from "../api";
import { localClient } from "../localdb";

const rows = async (table: string) => (await localClient.from(table).select("*")).data as any[];
const put = async (table: string, row: Record<string, unknown>) => {
  const { error } = await localClient.from(table).insert(row);
  if (error) throw new Error(`${table}: ${error.message}`);
};

beforeEach(async () => {
  localStorage.clear(); localStorage.setItem("filey_data_mode", "local");
  setCacheOrg(null); setCacheOrg("org", "alice");
  await put("crm_customers", { id: 1, name: "Acme LLC", email: "", phone: "+971500000001" });
  await put("crm_customers", { id: 2, name: "Acme L.L.C.", email: "buy@acme.ae", trn: "100200300400500" });
  await put("crm_customers", { id: 3, name: "Other Co" });
  await put("invoice_docs", { id: 10, number: "INV-1", customer_id: 2 });
  await put("invoice_docs", { id: 11, number: "INV-2", customer_id: 3 });
  await put("quotations", { id: 20, number: "Q-1", customer_id: 2 });
  await put("crm_people", { id: 30, name: "Sara", company_id: 2 });
  await put("crm_notes", { id: 40, target_type: "company", target_id: 2, body: "Called" });
  await put("crm_notes", { id: 41, target_type: "deal", target_id: 2, body: "Not a customer" });
  await put("advances", { id: 50, party_type: "customer", party_id: 2, amount: 100 });
  await put("advances", { id: 51, party_type: "supplier", party_id: 2, amount: 70 });
  await put("entity_links", { id: 60, from_type: "customer", from_id: 2, to_type: "invoice", to_id: 10 });
});

it("moves the duplicate's records to the kept customer, fills blanks, then deletes it", async () => {
  const result = await crm.mergeCustomers(1, 2);
  expect(result.filled.sort()).toEqual(["email", "trn"]);
  const customers = await rows("crm_customers");
  expect(customers.map((c) => c.id)).toEqual([1, 3]);
  expect(customers[0]).toMatchObject({ name: "Acme LLC", email: "buy@acme.ae", phone: "+971500000001", trn: "100200300400500" });
  expect((await rows("invoice_docs")).map((r) => [r.id, r.customer_id])).toEqual([[10, 1], [11, 3]]);
  expect((await rows("quotations"))[0].customer_id).toBe(1);
  expect((await rows("crm_people"))[0].company_id).toBe(1);
  expect((await rows("crm_notes")).map((r) => r.target_id)).toEqual([1, 2]);
  expect((await rows("advances")).map((r) => r.party_id)).toEqual([1, 2]);
  expect((await rows("entity_links"))[0].from_id).toBe(1);
});

it("refuses a merge into itself or with a missing customer and changes nothing", async () => {
  await expect(crm.mergeCustomers(1, 1)).rejects.toThrow("two different customers");
  await expect(crm.mergeCustomers(1, 99)).rejects.toThrow("not found");
  expect(await rows("crm_customers")).toHaveLength(3);
  expect((await rows("invoice_docs"))[0].customer_id).toBe(2);
});
