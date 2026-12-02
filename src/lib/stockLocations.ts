// Stock per location (warehouse, branch, van, shelf).
//
// products.quantity stays the one total every sale, purchase and count already
// uses. A transfer writes two stock_movements rows of type "transfer" (-q at the
// source, +q at the destination) whose `ref` names the location the row touches,
// empty = the product's main location. The ledger still sums to the total, and
// the main location holds whatever the other locations don't.
// ponytail: location lives in `ref`, so no cloud migration; give stock_movements
// a real location column if sales or purchases ever need to pick a location.

export const MAIN = "";

type Move = { type: string; qty: number; ref?: string | null };

const r3 = (n: number) => Number(n.toFixed(3));

/** Same place, ignoring case and spacing. */
export const sameLocation = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();

/** Units at each location: main first, then the others that hold stock. */
export function stockByLocation(onHand: number, moves: Move[]): Map<string, number> {
  const others = new Map<string, number>();
  for (const m of moves) {
    const at = m.type === "transfer" ? (m.ref ?? "").trim() : MAIN;
    if (!at) continue;
    const key = [...others.keys()].find((k) => sameLocation(k, at)) ?? at;
    others.set(key, r3((others.get(key) ?? 0) + Number(m.qty || 0)));
  }
  for (const [k, v] of others) if (v === 0) others.delete(k);
  const away = [...others.values()].reduce((s, v) => s + v, 0);
  return new Map([[MAIN, r3((Number(onHand) || 0) - away)], ...others]);
}

/** Every location name used for any product, for pickers. */
export function knownLocations(byProduct: Record<string, Move[]>): string[] {
  const names: string[] = [];
  for (const moves of Object.values(byProduct))
    for (const m of moves) {
      const at = m.type === "transfer" ? (m.ref ?? "").trim() : "";
      if (at && !names.some((n) => sameLocation(n, at))) names.push(at);
    }
  return names.sort((a, b) => a.localeCompare(b));
}
