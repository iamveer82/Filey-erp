// Approval limits. The owner sets them; the database enforces them
// (supabase/2026-11-27-approval-limits.sql). This file only reads the state and
// asks for changes, so a stale or modified client cannot get around a limit.

import { sb } from "./supabase";
import { isLocalMode } from "./dataMode";
import { billing, getCacheOrg, getCacheScope } from "./api";
import { loadModuleAccess } from "./moduleAccess";
import { notifyDataChanged } from "./realtime";
import { getExchangeRates, type Rates } from "./exchange-rates";

export type ApprovalLimits = { purchase: number; expense: number };
/** `currency` is the one the limits are in; `rates` are AED per 1 unit, frozen when the owner saved. */
export type ApprovalState = ApprovalLimits & { currency: string; rates: Rates; admin: boolean; owner: boolean; ready: boolean };

const amount = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const code = (c: unknown) => (typeof c === "string" && c.trim() ? c.trim().toUpperCase() : "AED");
const positiveRates = (raw: unknown): Rates =>
  Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {})
    .filter(([k, v]) => /^[A-Z]{3}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0)) as Rates;

/** On a device-only workspace there is one person and nothing to approve.
 *  `ready` = the cloud workspace has the approval columns. */
export async function approvalState(): Promise<ApprovalState> {
  if (isLocalMode()) return { purchase: 0, expense: 0, currency: "AED", rates: {}, admin: true, owner: true, ready: false };
  const me = getCacheScope()?.split(":user:").slice(-1)[0];
  const [{ data, error }, access] = await Promise.all([
    sb().from("organizations").select("approval_limits,owner_id").eq("id", getCacheOrg()).maybeSingle(),
    loadModuleAccess().catch(() => ({ admin: false })),
  ]);
  const limits = (!error && data?.approval_limits) || {};
  // Limits saved before they carried a currency were compared in AED.
  const currency = limits.currency ? code(limits.currency)
    : await billing.getCompany().then(c => code(c?.currency), () => "AED");
  return {
    purchase: amount(limits.purchase),
    expense: amount(limits.expense),
    currency,
    rates: positiveRates(limits.rates),
    admin: access.admin,
    owner: !error && !!data && data.owner_id === me,
    ready: !error && !!data,
  };
}

/** Saves the limits in the company's currency, with today's rates for valuing other currencies. */
export async function setApprovalLimits(limits: ApprovalLimits): Promise<void> {
  for (const v of [limits.purchase, limits.expense])
    if (!Number.isFinite(v) || v < 0 || v > 999_999_999_999 || Number(v.toFixed(2)) !== v)
      throw new Error("Enter limits of zero or more, with at most two decimals.");
  const currency = code((await billing.getCompany(true)).currency);
  const rates = positiveRates(await getExchangeRates());
  if (currency !== "AED" && !rates[currency])
    throw new Error(`Filey has no exchange rate for ${currency} right now. Check the internet connection and try again.`);
  const { data, error } = await sb().from("organizations")
    .update({ approval_limits: { purchase: limits.purchase, expense: limits.expense, currency, rates } })
    .eq("id", getCacheOrg()).select("id");
  if (error) throw new Error(/approval_limits/.test(error.message)
    ? "Approval limits need the latest cloud database update." : error.message);
  if (!data?.length) throw new Error("Only the workspace owner can set approval limits.");
  notifyDataChanged();
}

const rateOf = (s: Pick<ApprovalState, "rates">, c: string) => (c === "AED" ? 1 : s.rates[c] > 0 ? s.rates[c] : null);

/** The database's filey_above_limit: same currency compares as it is; any other
 *  currency goes through the owner's saved rates; an unknown currency needs approval. */
export function aboveLimit(s: Pick<ApprovalState, "currency" | "rates">, limit: number, value: number, currency?: string | null): boolean {
  if (!(limit > 0)) return false;
  const doc = code(currency), lim = code(s.currency), n = Number(value) || 0;
  if (doc === lim) return n > limit;
  const docRate = rateOf(s, doc), limitRate = rateOf(s, lim);
  return docRate === null || limitRate === null || n * docRate > limit * limitRate;
}

export async function poApprovedAt(id: number): Promise<string | null> {
  if (isLocalMode()) return null;
  const { data, error } = await sb().from("purchase_orders").select("approved_at").eq("id", id).maybeSingle();
  return error ? null : (data?.approved_at ?? null);
}

export async function approvePurchaseOrder(id: number): Promise<string> {
  const { data, error } = await sb().from("purchase_orders")
    .update({ approved_at: new Date().toISOString() }).eq("id", id).select("approved_at").single();
  if (error) throw new Error(error.message);
  notifyDataChanged();
  return data.approved_at;
}
