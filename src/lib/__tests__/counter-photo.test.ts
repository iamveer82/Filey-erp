// A photo at the till: the AI model names items from the shop's own list, and nothing else.
import { expect, it, vi } from "vitest";
import type { Product } from "../api";

const ai = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("../ai", () => ({ aiChat: ai.chat }));

import { identifyInPhoto, parsePhotoPicks } from "../counter";

const items = [
  { id: 1, name: "Panadol Extra 24s", sku: "PAN24", barcode: "6291100", quantity: 10, unit: "box" },
  { id: 2, name: "Pepsi 330ml can", sku: "PEP330", barcode: "", quantity: 0 },
  { id: 3, name: "Lays Salted 40g", sku: "LAY40", barcode: "4000123", quantity: 5 },
] as Product[];

it("sends the photo with the item list and returns only listed items", async () => {
  ai.chat.mockResolvedValue('```json\n{"items":[{"id":2,"qty":3},{"id":99,"qty":1}],"barcodes":[],"unknown":["Blue pen"]}\n```');
  const image = { mediaType: "image/jpeg", dataBase64: "eA==" };
  const found = await identifyInPhoto(image, items);
  const [[messages]] = ai.chat.mock.calls;
  expect(messages[0].images).toEqual([image]);
  expect(messages[0].text).toContain("2 | Pepsi 330ml can | PEP330 |  | ");
  // In-stock items come first in the list the model reads.
  expect(messages[0].text.indexOf("Panadol")).toBeLessThan(messages[0].text.indexOf("Pepsi"));
  expect(found).toEqual({ picks: [{ product: items[1], qty: 3 }], unknown: ["Blue pen"] });
});

it("adds an item from barcode digits the model read, and keeps quantities whole and sane", () => {
  const out = JSON.stringify({ items: [{ id: 1, qty: 0 }, { id: "1", qty: 2.7 }, { id: 3, qty: 500 }], barcodes: ["4000 123", "6291100", "000"] });
  expect(parsePhotoPicks(out, items).picks).toEqual([{ product: items[0], qty: 3 }, { product: items[2], qty: 99 }]);
  expect(parsePhotoPicks('{"barcodes":["6291100"]}', items).picks).toEqual([{ product: items[0], qty: 1 }]);
});

it("refuses output that is not JSON and drops junk in the unknown list", () => {
  expect(() => parsePhotoPicks("I see a can of soda.", items)).toThrow(/could not read the photo/);
  expect(parsePhotoPicks('{"items":"x","unknown":[1,"  Red mug  ",""]}', items)).toEqual({ picks: [], unknown: ["Red mug"] });
});
