// Approval limits. The owner sets them; the database enforces them
// (supabase/2026-11-27-approval-limits.sql). This file only reads the state and
// asks for changes, so a stale or modified client cannot get around a limit.

import { sb } from "./supabase";
import { isLocalMode } from "./dataMode";
import { getCacheOrg, getCacheScope } from "./api";
import { loadModuleAccess } from "./moduleAccess";
import { notifyDataChanged } from "./realtime";

export type ApprovalLimits = { purchase: number; expense: number };
export type ApprovalState = ApprovalLimits & { admin: boolean; owner: boolean; ready: boolean };

const amount = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** On a device-only workspace there is one person and nothing to approve.
 *  `ready` = the cloud workspace has the approval columns. */
export async function approvalState(): Promise<ApprovalState> {
  if (isLocalMode()) return { purchase: 0, expense: 0, admin: true, owner: true, ready: false };
  const me = getCacheScope()?.split(":user:").slice(-1)[0];
  const [{ data, error }, access] = await Promise.all([
    sb().from("organizations").select("approval_limits,owner_id").eq("id", getCacheOrg()).maybeSingle(),
    loadModuleAccess().catch(() => ({ admin: false })),
  ]);
  const limits = (!error && data?.approval_limits) || {};
  return {
    purchase: amount(limits.purchase),
    expense: amount(limits.expense),
    admin: access.admin,
    owner: !error && !!data && data.owner_id === me,
    ready: !error && !!data,
  };
}

export async function setApprovalLimits(limits: ApprovalLimits): Promise<void> {
  for (const v of [limits.purchase, limits.expense])
    if (!Number.isFinite(v) || v < 0 || v > 999_999_999_999 || Number(v.toFixed(2)) !== v)
      throw new Error("Enter limits of zero or more, with at most two decimals.");
  const { data, error } = await sb().from("organizations")
    .update({ approval_limits: { purchase: limits.purchase, expense: limits.expense } })
    .eq("id", getCacheOrg()).select("id");
  if (error) throw new Error(/approval_limits/.test(error.message)
    ? "Approval limits need the latest cloud database update." : error.message);
  if (!data?.length) throw new Error("Only the workspace owner can set approval limits.");
  notifyDataChanged();
}

/** Base-currency value of a purchase order, the way the database compares it. */
export const poValue = (po: { total?: number | null; fx_rate?: number | null }) =>
  (Number(po.total) || 0) * (Number(po.fx_rate) > 0 ? Number(po.fx_rate) : 1);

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
