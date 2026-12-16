import { clearLog } from "./log";
import { readDeviceValue, writeDeviceValue } from "./deviceStorage";
import { defaultTaxRate, validateCountry, taxIdError } from "./taxRegimes";
import { validateWorkItem, type WorkInput, type WorkItem } from "./workItems";
import { invoke } from "@tauri-apps/api/core";
import { sb, isConfigured, supabase, invokeFn } from "./supabase";
import { isLocalMode, assertWorkspaceCurrent, setWorkspaceTransition } from "./dataMode";
import { applyRoundOff, r2, isPostedInvoiceStatus } from "./money";
import { isCreditNote, readEInvoiceParty } from "./einvoice";
import { fillMissingInvoiceSeller, invoiceSellerMatchesCompany } from "./invoiceSeller";
import { customerPhoneE164 } from "./companyCountry";
import {
  splitItemMeta,
  mergeItemMeta,
  docLineAmount,
  docTotals as lineAwareTotals,
  netByTaxCategory,
} from "./docItems";
import { getExchangeRates, docAmountInAed, unratedCurrency } from "./exchange-rates";
import { allocateDocumentNumber } from "./documentNumbers";
import { generateRecurringInvoice } from "./recurrenceGeneration";
import { checkFreeInvoiceCap } from "./license";
import { localYmd, todayYmd } from "./format";
import {
  ENTITY_LABEL,
  ENTITY_LABEL_COL,
  ENTITY_TABLE,
  isEntityType,
  type EntityType,
  type LinkedRecord,
} from "./links";
import { notifyDataChanged } from "./realtime";
import { log } from "./log";
import { localClient, withLocalTransaction } from "./localdb";
import { sameLocation, stockByLocation } from "./stockLocations";
import { loadModuleAccess } from "./moduleAccess";
import { validateExpense, type ExpenseDetails } from "./expenseDetails";
import { localWorkspaceOwner } from "./localAuth";
import { withTeamAttachments, validateTeamAttachments, type TeamAttachment } from "./teamAttachments";

/** A confirmed rejection, unlike an unacknowledged stocktake response. */
export class StocktakeChangedError extends Error {
  constructor(message = "Stock changed after this count was opened. Reload stock and review the physical count before posting again.") {
    super(message);
    this.name = "StocktakeChangedError";
  }
}

// ===== Types =====
export interface Product {
  id: number;
  sku: string;
  name: string;
  description?: string;
  category?: string;
  unit_price: number;
  cost_price: number;
  quantity: number;
  reorder_level: number;
  unit?: string;
  batch_number?: string;
  expiry_date?: string;
  barcode?: string;
  warehouse?: string;
  is_serialized?: boolean;
  custom_fields?: Record<string, string>;
  supplier_id?: number;
  shared?: boolean;
  created_at: string;
}
export interface Order {
  id: number;
  order_number: string;
  customer_name: string;
  customer_id?: number;
  status: string;
  total: number;
  shared?: boolean;
  created_at: string;
}
export interface OrderItem {
  id?: number;
  order_id?: number;
  product_id?: number;
  quantity: number;
  unit_price: number;
}
export interface ErpSummary {
  total_products: number;
  low_stock: number;
  inventory_value: number;
  open_orders: number;
  unpaid_invoices: number;
}
export interface Employee {
  id: number;
  employee_code: string;
  name: string;
  email?: string;
  phone?: string;
  department?: string;
  position?: string;
  salary: number;
  hire_date?: string;
  status: string;
  // --- UAE WPS payroll (only needed to file a salary file) ---
  /** MOHRE labour card / personal number, 14 digits. */
  labour_card_no?: string;
  /** Salary account IBAN — where WPS pays them. */
  iban?: string;
  /** Receiving bank's routing code, 9 digits. */
  bank_routing_code?: string;
}
export interface Attendance {
  id: number;
  employee_id: number;
  employee_name: string;
  date: string;
  check_in?: string;
  check_out?: string;
  status: string;
}
export interface Payroll {
  id: number;
  employee_id: number;
  employee_name: string;
  period: string;
  basic: number;
  allowances: number;
  deductions: number;
  net_pay: number;
  status: string;
  /** Date the salary actually went out. Null while status is 'pending'. */
  paid_on?: string | null;
  created_at?: string;
}
export interface HrSummary {
  headcount: number;
  present_today: number;
  on_leave: number;
  monthly_payroll: number;
}
export interface Account {
  id: number;
  code: string;
  name: string;
  account_type: string;
  balance: number;
}
export interface Expense {
  id: number;
  category: string;
  description?: string;
  amount: number;
  expense_date: string;
  account_id?: number;
  details?: ExpenseDetails | null;
}
export interface Txn {
  id: number;
  account_id: number;
  account_name: string;
  txn_type: string;
  amount: number;
  description?: string;
  txn_date: string;
  /** Set when a bank reconciliation confirmed this entry against a statement. */
  reconciled_at?: string | null;
}
export interface FinanceReport {
  total_assets: number;
  total_liabilities: number;
  total_equity: number;
  total_revenue: number;
  total_expenses: number;
  net_profit: number;
  cash_position: number;
}
export interface VatReturn {
  from: string;
  to: string;
  rate: number;               // standard VAT rate % applied (UAE = 5)
  standardSupplyNet: number;  // FTA box 1: standard-rated supplies (net)
  outputVat: number;          // FTA box 1 / 12: output tax due
  zeroRatedNet: number;       // FTA box 4: zero-rated supplies (net, no VAT)
  exemptNet: number;          // FTA box 5: exempt supplies (net, no VAT)
  reverseChargeNet: number;   // FTA box 3: supplies under reverse charge (net)
  standardExpenseNet: number; // FTA box 9: standard-rated expenses (net)
  inputVat: number;           // FTA box 9 / 13: recoverable input tax
  netVatDue: number;          // FTA box 14: net VAT payable (+) or refundable (-)
}
export interface User {
  id: number;
  username: string;
  full_name: string;
  role: string;
  active: boolean;
  created_at: string;
}
export interface Setting {
  key: string;
  value: string;
}
export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  entity: string;
  details?: string;
  /** before->after diff from log_audit(): {field:{old,new}} for updates,
   *  {_created|_deleted: row} for inserts/deletes. Null for manual logAction. */
  changes?: Record<string, unknown> | null;
  created_at: string;
}

export interface Lead {
  id: number;
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  source?: string;
  status: string;
  est_value: number;
  owner?: string;
  converted_company_id?: number | null;
  converted_person_id?: number | null;
  converted_deal_id?: number | null;
  created_at: string;
}
export interface CrmCustomer {
  id: number;
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  phone_e164?: string;
  address?: string;
  trn?: string;
  // --- UAE e-invoice: buyer location (entered once per customer) ---
  city?: string;
  country_subdivision?: string; // emirate (ISO 3166-2:AE)
  country_code?: string;        // default AE
  segment?: string;
  /** Credit ceiling in AED — UI warns when outstanding exceeds it. */
  credit_limit?: number;
  /** Balance carried in from before Filey: + = they owe you, − = you owe them. */
  opening_balance?: number;
  custom_fields?: Record<string, string>;
  /** Per-customer bank details (BankInfo shape: bank_name, account_number, …). */
  bank_details?: Record<string, string>;
  shared?: boolean;
  created_at: string;
}
export interface EmailOptOut {
  id: number;
  email: string;
  reason: "unsubscribed" | "bounced" | "manual";
  created_at?: string;
}

export interface CampaignRecipient {
  customer_id: number;
  name: string;
  email: string;
  /** pending → sent | failed | skipped (opted out, or no address). */
  status: "pending" | "sent" | "failed" | "skipped";
  error?: string;
  sent_at?: string;
}

export interface Campaign {
  id: number;
  name: string;
  subject: string;
  body_html: string;
  status: "draft" | "sending" | "sent" | "paused";
  /** How the list was picked, kept so a past send can be explained. */
  audience: { filter?: string; min_score?: number };
  recipients: CampaignRecipient[];
  sent_count: number;
  failed_count: number;
  sent_at?: string;
  created_at?: string;
  updated_at?: string;
}

/** Anything a note, task or activity can be attached to. Stored as
 *  (target_type, target_id) so one timeline query serves every record type. */
export type CrmTargetType =
  | "company"
  | "person"
  | "deal"
  | "lead"
  | "invoice"
  | "employee";

/** A contact at a company. `company_id` points at crm_customers, which is the
 *  company/account object. */
export interface Person {
  id: number;
  company_id?: number | null;
  name: string;
  title?: string;
  email?: string;
  phone?: string;
  phone_e164?: string;
  linkedin?: string;
  telegram?: string;
  notes?: string;
  owner?: string;
  is_primary?: boolean;
  custom_fields?: Record<string, unknown>;
  created_at: string;
}
export interface CrmNote {
  id: number;
  target_type: CrmTargetType;
  target_id: number;
  body: string;
  author?: string;
  pinned?: boolean;
  created_at: string;
  updated_at?: string;
}
export interface CrmTask {
  id: number;
  target_type?: CrmTargetType | null;
  target_id?: number | null;
  title: string;
  body?: string;
  due_date?: string;
  /** open | in_progress | done | cancelled */
  status: string;
  priority?: string;
  assignee?: string;
  completed_at?: string | null;
  created_at: string;
  updated_at?: string;
}
export interface Opportunity {
  id: number;
  quotation_id?: number | null;
  invoice_id?: number | null;
  title: string;
  /** Display name, kept in step with customer_id for back-compat. */
  customer_name: string;
  customer_id?: number | null;
  person_id?: number | null;
  pipeline?: string;
  stage: string;
  value: number;
  probability: number;
  owner?: string;
  expected_close?: string;
  close_reason?: string;
  closed_at?: string | null;
  created_at: string;
  /** Set by the set_updated_at trigger on every write — the "last touched"
   *  signal the pipeline health check uses to spot a stalled deal. */
  updated_at?: string;
}
export interface Activity {
  id: number;
  kind: string;
  subject: string;
  related_to?: string;
  target_type?: CrmTargetType | null;
  target_id?: number | null;
  due_date?: string;
  done: boolean;
  created_at: string;
}
export interface CrmSummary {
  open_leads: number;
  pipeline_value: number;
  won_value: number;
  conversion_rate: number;
  activities_due: number;
}

export interface InvoiceItem {
  id?: number;
  product_id?: number;
  description: string;
  qty: number;
  unit_price: number;
  unit?: string;
  custom?: Record<string, string>;
  /** UAE e-invoice tax category code (S/Z/E/O/AE) — see lib/einvoice.ts. */
  tax_category?: string;
}
export interface InvoiceDocSummary {
  public_shared?: boolean;
  invoice_type_code?: string;
  id: number;
  customer_id?: number | null;
  quotation_id?: number | null;
  /** Authoring user — distinguishes my invoices from team-shared ones. */
  user_id?: string;
  number: string;
  customer_name: string;
  status: string;
  template: string;
  total: number;
  /** Computed from saved line metadata; signed for credit notes. Net includes
   * round-off so net_total + tax_total equals total. Absent in legacy caches. */
  net_total?: number;
  tax_total?: number;
  currency?: string;
  paid?: number;
  balance?: number;
  issue_date?: string;
  due_date?: string;
  shared?: boolean;
  /** Member user-ids this invoice is explicitly shared with. */
  shared_with?: string[] | null;
  updated_at: string;
  unit_price_formula?: { a: string; b?: string } | null;
  /** VAT rate (%) applied to this document — used by statement engine. */
  tax_rate?: number;
  /** AED per unit of `currency`, frozen when the document was first saved.
   *  Aggregates convert with this so a total never mixes currencies. */
  fx_rate?: number | null;
  /** Net turnover per UAE tax category (S/Z/E/O/AE) — feeds VAT 201 boxes 4/5,
   *  which the ledger cannot supply because those lines carry no VAT. */
  net_by_tax_category?: Record<string, number>;
}
export interface InvoicePayment {
  id: number;
  invoice_id: number;
  amount: number;
  method?: string;
  note?: string;
  paid_at: string;
}
export interface InvoiceDoc {
  public_shared?: boolean;
  /** Amount of customer advance credit applied in this document's currency. */
  advance_applied?: number;
  einvoice?: import("./einvoice").EInvoiceDetails;
  original_invoice_number?: string | null;
  original_invoice_date?: string | null;
  aed_exchange_rate?: number | null;
  /** Frozen jurisdiction; changing currency never changes tax treatment. */
  tax_country_code?: string;
  id: number;
  number: string;
  status: string;
  doc_type?: string;
  template: string;
  accent: string;
  currency: string;
  doc_title?: string;
  seller_name: string;
  seller_address?: string;
  seller_trn?: string;
  seller_email?: string;
  seller_phone?: string;
  logo?: string;
  customer_id?: number | null;
  customer_name: string;
  customer_address?: string;
  customer_trn?: string;
  customer_email?: string;
  issue_date?: string;
  due_date?: string;
  notes?: string;
  terms?: string;
  po_number?: string;
  /** Buyer PO date (Vyapar parity; optional). */
  po_date?: string;
  /** UAE VAT: date goods/services were supplied, when ≠ invoice date. */
  date_of_supply?: string;
  /** Payment-terms preset id (e.g. "net30") — drives due_date autofill. */
  payment_terms?: string;
  /** Round the grand total to a whole currency unit (Vyapar parity). */
  round_off?: boolean;
  tax_rate: number;
  discount: number;
  quotation_id?: number;
  // --- UAE e-invoice (Peppol PINT-AE) mandatory fields; see lib/einvoice.ts ---
  invoice_type_code?: string;      // 380 tax invoice, 381 tax credit note, 81 commercial credit note, …
  transaction_type?: string;       // 8-flag bitstring, see TRANSACTION_TYPE_FLAGS
  payment_means_code?: string;     // UN/ECE 4461
  buyer_city?: string;
  buyer_country_subdivision?: string; // emirate (ISO 3166-2:AE)
  buyer_country_code?: string;        // default AE
  // Seller identity snapshot (autofilled from CompanyProfile at creation).
  seller_city?: string;
  seller_country_subdivision?: string; // emirate
  seller_legal_id?: string;            // trade-license / EID / passport no.
  seller_legal_id_type?: string;       // TL / EID / PAS / CD
  created_at: string;
  updated_at: string;
  items: InvoiceItem[];
  custom_columns?: { key: string; label: string }[];
  stamp?: { data: string; x: number; y: number; opacity?: number; color?: string; cropTop?: number; cropRight?: number; cropBottom?: number; cropLeft?: number };
  signature?: { data: string; x: number; y: number; opacity?: number; color?: string; cropTop?: number; cropRight?: number; cropBottom?: number; cropLeft?: number };
  show_stamp?: boolean;
  show_logo?: boolean;
  show_signature?: boolean;
  unit_price_formula?: { a: string; b: string } | null;
  /** FX rate frozen at save: AED per 1 unit of `currency` (null/absent for AED). */
  fx_rate?: number | null;
}
export type InvoiceDocInput = Omit<
  InvoiceDoc,
  "id" | "created_at" | "updated_at"
> & { id?: number };
export interface CompanyProfile {
  einvoice?: import("./einvoice").EInvoiceParty | null;
  country_code?: string;
  name: string;
  business_type?: string;
  address?: string;
  city?: string;
  zip?: string;
  trn?: string;
  vat_number?: string;
  tax_type?: string;
  // --- UAE e-invoice: seller legal registration + location (entered once) ---
  legal_id?: string;            // trade-license / EID / passport / cabinet-decision no.
  legal_id_type?: string;       // TL / EID / PAS / CD
  country_subdivision?: string; // emirate (ISO 3166-2:AE)
  email?: string;
  phone?: string;
  website?: string;
  currency?: string;
  default_tax_rate?: number;
  logo?: string;
  default_accent: string;
  default_template: string;
  // --- UAE WPS payroll: the employer half of a salary file ---
  /** MOHRE establishment ID, 13 digits. */
  mol_establishment_id?: string;
  /** Paying bank's routing code, 9 digits. */
  wps_bank_code?: string;
  /** Business WhatsApp number in E.164 — the one customers message, which is
   *  often not the same as `phone`. */
  whatsapp?: string;
}

// ===================================================================
//  Offline-first hybrid layer
//  - Reads: fetch from Supabase when online, mirror into a local cache;
//    serve the cache when offline / unconfigured.
//  - Writes: run against Supabase when online; when offline, single-row
//    ops are queued in a local outbox and replayed on reconnect.
// ===================================================================

const hasTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const onLine = () =>
  typeof navigator === "undefined" ? true : navigator.onLine;

let activeCacheOrg = "default";
let cacheIdentity = 0;
/** Scope the local read-cache to an organization. Call whenever the
 *  signed-in user's org changes (login, org switch, sign-out). */
export function setCacheOrg(orgId?: string | null, userId?: string): void {
  const next = `${orgId?.trim() || "default"}${userId ? `:user:${userId}` : ""}`;
  if (next === activeCacheOrg) return;
  clearLog();
  activeCacheOrg = next;
  cacheIdentity++;
  if (typeof window !== "undefined") window.dispatchEvent(new Event("filey:agent-storage"));
}

/** A consumer must not use an anonymous/default cache for account data. */
export function getCacheScope(): string | null {
  return activeCacheOrg.includes(":user:") ? activeCacheOrg : null;
}

/** Account/workspace transitions invalidate pending work even when the user
 * returns to the same scope before an asynchronous operation finishes. */
export function getCacheIdentity(): number {
  return cacheIdentity;
}

/** The selected organization, excluding the temporary sign-in cache. */
export function getCacheOrg(): string | null {
  const scope = getCacheScope();
  const org = scope?.slice(0, scope.lastIndexOf(":user:"));
  return org && org !== "default" ? org : null;
}

async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    if (hasTauri) {
      const v = await invoke<string | null>("cache_get", { key });
      return v ? (JSON.parse(v) as T) : null;
    }
    const v = await readDeviceValue("cache:" + key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value);
  try {
    if (hasTauri) await invoke("cache_set", { key, value: json });
    else await writeDeviceValue("cache:" + key, json);
  } catch {
    /* cache is best-effort */
  }
}

/** Cache entries carry the moment they were stored so a read can tell whether
 *  they predate a write made in this session. */
type CacheEnvelope<T> = { __t: number; v: T };

async function cacheRead<T>(key: string): Promise<CacheEnvelope<T> | null> {
  const raw = await cacheGet<unknown>(key);
  if (raw == null) return null;
  if (typeof raw === "object" && raw !== null && "__t" in raw)
    return raw as CacheEnvelope<T>;
  // Written before entries were stamped: still a usable offline fallback, but
  // never fresh enough to serve without going to the server first.
  return { __t: 0, v: raw as T };
}

let cacheClock = 0;
const cacheStamp = () => cacheClock = Math.max(Date.now(), cacheClock + 1);
const cacheWrite = (key: string, value: unknown): Promise<void> =>
  cacheSet(key, { __t: cacheStamp(), v: value } satisfies CacheEnvelope<unknown>);

/** When the last mutation happened. A cached list stored before this can't be
 *  trusted to show it, so those reads go to the server instead of serving. */
let lastWriteAt = 0;
let lastAnyWriteAt = 0;
const tableWrites = new Map<string, number>();
function markWrite(tables?: readonly string[]): void {
  lastAnyWriteAt = cacheStamp();
  if (tables?.length) for (const table of tables) tableWrites.set(table, lastAnyWriteAt);
  else lastWriteAt = lastAnyWriteAt;
}
const readRevision = (tables?: readonly string[]) => tables
  ? Math.max(lastWriteAt, ...tables.map(table => tableWrites.get(table) ?? 0))
  : lastAnyWriteAt;

const fetching = new Map<string, Promise<unknown>>();
class SupersededRead extends Error {}

/** Share one cloud read between mounted pages, header widgets and refreshes.
 * A save or identity change prevents an older response from becoming current. */
function fetchCached<T>(k: string, run: () => Promise<T>, tables?: readonly string[]): Promise<T> {
  const identity = cacheIdentity, revision = readRevision(tables);
  const requestKey = `${identity}:${revision}:${k}`;
  const pending = fetching.get(requestKey);
  if (pending) return pending as Promise<T>;
  const request = (async () => {
    await flushOutbox();
    if (identity !== cacheIdentity || isLocalMode()) throw new SupersededRead();
    const fresh = await run();
    assertWorkspaceCurrent();
    if (identity !== cacheIdentity || revision !== readRevision(tables) || isLocalMode()) throw new SupersededRead();
    await cacheWrite(k, fresh);
    if (identity !== cacheIdentity || revision !== readRevision(tables) || isLocalMode()) throw new SupersededRead();
    return fresh;
  })();
  fetching.set(requestKey, request);
  void request.finally(() => fetching.delete(requestKey)).catch(() => {});
  return request;
}

/** Background refresh behind a served cache hit. One per key at a time; the
 *  UI is only nudged when the data actually changed, so this can't loop. */
const revalidating = new Set<string>();
function revalidate<T>(k: string, run: () => Promise<T>, tables?: readonly string[]): void {
  if (revalidating.has(k)) return;
  revalidating.add(k);
  void (async () => {
    try {
      const prev = await cacheRead<T>(k);
      const fresh = await fetchCached(k, run, tables);
      if (JSON.stringify(prev?.v) !== JSON.stringify(fresh)) notifyDataChanged(tables);
    } catch {
      /* keep serving the cached copy */
    } finally {
      revalidating.delete(k);
    }
  })();
}

type OutboxOp =
  | { k: "insert"; t: string; row: Record<string, unknown> }
  | { k: "update"; t: string; id: number; row: Record<string, unknown> }
  | { k: "delete"; t: string; id: number };

export async function pendingCloudWrites(): Promise<{ id: number; op: string }[]> {
  try {
    if (hasTauri)
      return await invoke<{ id: number; op: string }[]>("outbox_list");
    return JSON.parse((await readDeviceValue("outbox")) || "[]");
  } catch {
    return [];
  }
}

async function outboxRemove(id: number): Promise<void> {
  try {
    if (hasTauri) {
      await invoke("outbox_remove", { entryId: id });
    } else {
      const a = JSON.parse((await readDeviceValue("outbox")) || "[]");
      await writeDeviceValue(
        "outbox",
        JSON.stringify(a.filter((e: { id: number }) => e.id !== id))
      );
    }
  } catch {
    /* ignore */
  }
}

let flushing = false;
export async function flushOutbox(): Promise<void> {
  if (isLocalMode()) return; // local mode writes are committed directly, no outbox
  if (flushing || !isConfigured || !onLine() || !getCacheScope() || !supabase) return;
  flushing = true;
  const identity = cacheIdentity;
  try {
    const list = await pendingCloudWrites();
    if (!list.length) return;
    // A restored account has a temporary default scope while its profile loads.
    // Verify the real destination before replaying a previous workspace's saves.
    const { data: auth, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) throw sessionError;
    if (!auth.session) return;
    const { data: orgId, error: orgError } = await supabase.rpc("current_org");
    if (orgError) throw orgError;
    assertWorkspaceCurrent();
    if (identity !== cacheIdentity || isLocalMode()
      || activeCacheOrg !== `${orgId || "default"}:user:${auth.session.user.id}`) return;
    for (const entry of list) {
      // The previous network request may have completed after a storage switch.
      // Never replay a queued cloud save through the local client or a new account.
      assertWorkspaceCurrent();
      if (isLocalMode() || identity !== cacheIdentity) break;
      let op: OutboxOp & { _workspace?: string };
      try {
        op = JSON.parse(entry.op);
      } catch {
        // Unreadable legacy entries have no provable owner. Preserve for recovery.
        continue;
      }
      // Older unscoped entries cannot safely be attributed to the current account.
      // Keep them available for explicit recovery instead of replaying into another company.
      if (!op || typeof op !== "object" || op._workspace !== activeCacheOrg
        || !["insert", "update", "delete"].includes(op.k)) continue;
      try {
        const table = sb().from(op.t);
        const mutation = op.k === "insert" ? table.insert(op.row)
          : op.k === "update" ? table.update(op.row).eq("id", op.id)
          : table.delete().eq("id", op.id);
        const { data, error } = await mutation.select("id");
        if (error) throw error;
        // RLS can filter every row without an error. Keep unconfirmed edits recoverable.
        if (!Array.isArray(data) || data.length !== 1 || data[0]?.id == null
          || (op.k !== "insert" && String(data[0].id) !== String(op.id))) {
          throw new Error("Queued save was not confirmed");
        }
        await outboxRemove(entry.id);
      } catch {
        // Preserve both the failed edit and dependent operations for recovery.
        log.warn("outbox", "Queued cloud save was not confirmed; remaining changes were retained.");
        break;
      }
    }
  } finally {
    flushing = false;
    if (typeof window !== "undefined") window.dispatchEvent(new Event("filey:outbox-change"));
  }
}

if (typeof window !== "undefined") {
  for (const event of ["filey:cloud-change", "filey:remote-update"])
    window.addEventListener(event, event => markWrite((event as CustomEvent<{ tables?: string[] }>).detail?.tables));
  for (const event of ["focus", "online"])
    window.addEventListener(event, () => markWrite());
  window.addEventListener("online", () => {
    flushOutbox().catch((e) => console.error("Failed to flush outbox:", e));
  });
}

/** Read-through cache. Online → fetch + mirror; else → cached snapshot. */
async function readCached<T>(
  key: string,
  run: () => Promise<T>,
  empty: T,
  tables?: readonly string[],
  retry = true,
  fresh = false
): Promise<T> {
  assertWorkspaceCurrent();
  const identity = cacheIdentity, local = isLocalMode();
  const current = () => {
    assertWorkspaceCurrent();
    if (identity !== cacheIdentity || local !== isLocalMode()) throw new Error("Your workspace changed. Reopen this section.");
  };
  if (local) {
    const data = await run(); // local store is the source of truth
    current();
    return data;
  }
  // Membership itself is loaded by a separate RPC, never this cache. Staff
  // always read through RLS: unrestricted modules do not grant admin row access.
  const access = await loadModuleAccess();
  current();
  if (!access.admin || fresh) {
    const data = await run();
    current();
    return data;
  }
  // Namespace the local cache by the active organization so data from
  // one org never bleeds into another on a shared device.
  const k = `${activeCacheOrg}:${key}`;
  if (!isConfigured) return (await cacheRead<T>(k))?.v ?? empty;

  const hit = await cacheRead<T>(k);
  current();
  if (!onLine()) return hit?.v ?? empty;

  // Stale-while-revalidate. This used to await the network on every read even
  // with a perfectly good local copy in hand, so opening the app in cloud mode
  // paid a full round trip per list before anything appeared. Serve the copy
  // and refresh behind it — but only when it provably post-dates every write
  // made this session, or a user could save something and not see it.
  if (hit && hit.__t > readRevision(tables)) {
    if (Date.now() - hit.__t > 15_000) revalidate(k, run, tables);
    return hit.v;
  }

  try {
    return await fetchCached(k, run, tables);
  } catch (error) {
    current();
    if (error instanceof SupersededRead) {
      if (retry) return readCached(key, run, empty, tables, false);
      throw new Error("Data changed while loading. Please try again.");
    }
    if (!hit) throw error; // A failed first load is not an empty business.
    console.warn("Could not refresh data; displaying the saved snapshot");
    return hit.v;
  }
}

function offlineError(): never {
  throw new Error(
    "You're offline. This change needs a connection — it will not be saved."
  );
}

function workspaceGuard(): () => void {
  const identity = cacheIdentity, local = isLocalMode();
  return () => {
    assertWorkspaceCurrent();
    if (identity !== cacheIdentity || local !== isLocalMode())
      throw new Error("Your workspace changed. Reopen this section before saving.");
  };
}

/** Cloud saves require connectivity; local saves commit directly to the device. */
async function write<T>(
  _op: OutboxOp,
  run: () => Promise<T>,
  _offlineResult: T
): Promise<T> {
  const checkWorkspace = workspaceGuard();
  assertWorkspaceCurrent();
  if (!isLocalMode()) {
    if (!isConfigured) throw new Error("Cloud storage is not configured.");
    if (!onLine()) return offlineError();
    await flushOutbox();
  }
  checkWorkspace();
  const result = await run();
  // A read started during the save may have cached the previous rows.
  markWrite([_op.t]);
  notifyDataChanged([_op.t]);
  return result;
}

/** Many-row write in ONE round trip.
 *
 *  A CSV import used to call the single-row create per row, and each of those
 *  reloads the whole collection, re-serialises it, rewrites the sync journal
 *  and fires a local-write event. Measured on this store: 4000 rows in one
 *  call is ~13ms; the same rows one at a time is ~400x more per row, which is
 *  the import sitting there frozen.
 *
 *  Cloud batches require connectivity, so an unsaved import cannot appear successful. */
async function writeMany<T>(
  _ops: OutboxOp[],
  run: () => Promise<T>,
  _offlineResult: T
): Promise<T> {
  const checkWorkspace = workspaceGuard();
  assertWorkspaceCurrent();
  if (!isLocalMode()) {
    if (!isConfigured) throw new Error("Cloud storage is not configured.");
    if (!onLine()) return offlineError();
    await flushOutbox();
  }
  checkWorkspace();
  const result = await run();
  const tables = [...new Set(_ops.map(op => op.t))];
  markWrite(tables);
  notifyDataChanged(tables);
  return result;
}

/** Multi-step / read-modify-write op — requires a live connection. */
async function online<T>(run: () => Promise<T>, mutates = true): Promise<T> {
  const checkWorkspace = workspaceGuard();
  // Most callers mutate. Read-only callers opt out so live reloads cannot
  // trigger another reload indefinitely.
  if (mutates) markWrite();
  assertWorkspaceCurrent();
  if (!isLocalMode()) {
    if (!isConfigured) throw new Error("Cloud storage is not configured.");
    if (!onLine()) offlineError();
    await flushOutbox();
  }
  checkWorkspace();
  const result = await run();
  // Invalidate snapshots that were fetched while this operation was saving.
  if (mutates) { markWrite(); notifyDataChanged(); }
  return result;
}

type WorkflowResult = { id: number; payment_id?: number | null; removed?: number };
type PendingWorkflow = { request: string; payload: Record<string, any>; activeUntil?: number; owner?: string; preflightChecked?: boolean };
const workflowRenderer = crypto.randomUUID();
const invoiceOutcomes = new WeakMap<object, "rejected" | "unconfirmed">();
export function invoiceSaveOutcome(error: unknown): "rejected" | "unconfirmed" | undefined {
  return error && typeof error === "object" ? invoiceOutcomes.get(error) : undefined;
}
function markInvoiceOutcome(error: unknown, outcome: "rejected" | "unconfirmed"): unknown {
  if (error && typeof error === "object") invoiceOutcomes.set(error, outcome);
  return error;
}
async function readWorkflowRegistry(client: any, key: string, checkScope: () => void) {
  const found = await client.from("local_business_workflow_pending").select("*").eq("registry_key", key).maybeSingle();
  if (found.error) throw found.error;
  const raw = found.data ? null : await readDeviceValue(key); checkScope();
  let rows: Record<string, PendingWorkflow>;
  try { rows = found.data ? structuredClone(found.data.requests) : (raw ? JSON.parse(raw) : {}); } catch { throw new Error("Pending saves could not be read. Reopen Filey before retrying."); }
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw new Error("Pending saves could not be read. Reopen Filey before retrying.");
  await compactPendingWorkflowKeys(rows);
  checkScope();
  return { record: found.data, rows };
}
async function workflowRegistry<T>(key: string, checkScope: () => void, change: (rows: Record<string, PendingWorkflow>) => T): Promise<T> {
  return withLocalTransaction(async client => {
    checkScope();
    // Preserve requests created before the CAS-backed registry was introduced.
    const { record, rows } = await readWorkflowRegistry(client, key, checkScope);
    const value = change(rows);
    if (record) await sUpdate("local_business_workflow_pending", record.id, { requests: rows }, client);
    else await sInsert("local_business_workflow_pending", { registry_key: key, requests: rows }, client);
    checkScope();
    return value;
  }, { retrySafe: true });
}
function canonicalWorkflow(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalWorkflow);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined).map(key => [key, canonicalWorkflow(value[key])]));
  return value;
}
/** Keep document images out of durable request identities. The reviewed payload
 * remains intact; only its identity is stored as a bounded cryptographic digest. */
async function workflowFingerprint(serialized: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
function isLegacyWorkflowFingerprint(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("{")) return false;
  try { return JSON.stringify(canonicalWorkflow(JSON.parse(value))) === value; }
  catch { return false; }
}
/** Old registries embedded the complete canonical JSON in every object key.
 * Migrate identities inside the same CAS commit, preserving request UUIDs and
 * active ownership so an unacknowledged action can still recover its receipt. */
async function compactPendingWorkflowKeys(rows: Record<string, PendingWorkflow>): Promise<void> {
  for (const [key, pending] of Object.entries(rows)) {
    if (!pending || typeof pending.request !== "string") continue;
    const start = key.indexOf(":"), second = key.indexOf(":", start + 1);
    const suffix = `:${pending.request}`;
    if (start < 0 || second < 0 || !key.endsWith(suffix)) continue;
    const fingerprint = key.slice(second + 1, -suffix.length);
    if (!isLegacyWorkflowFingerprint(fingerprint)) continue;
    const compact = `${key.slice(0, second + 1)}${await workflowFingerprint(fingerprint)}${suffix}`;
    if (rows[compact] && JSON.stringify(canonicalWorkflow(rows[compact])) !== JSON.stringify(canonicalWorkflow(pending)))
      throw new Error("Pending saves have conflicting request identities. Your saved records were not changed.");
    rows[compact] = pending;
    delete rows[key];
  }
}
async function compactLocalWorkflowReceipts(client: any, scope: string | null): Promise<any[]> {
  const receipts = await sList<any>("local_business_workflow_requests", undefined, "*", client);
  for (const receipt of receipts) {
    if (!String(receipt.request_key).startsWith(`${scope}:`) || !isLegacyWorkflowFingerprint(receipt.fingerprint)) continue;
    receipt.fingerprint = await workflowFingerprint(receipt.fingerprint);
    await sUpdate("local_business_workflow_requests", receipt.id, { fingerprint: receipt.fingerprint }, client);
  }
  return receipts;
}

/** Compare authored invoice fields, including every ordered line. Database
 * identities/defaults are not user changes; unknown authored fields are kept. */
export function invoiceSaveIntentMatches(expected: Partial<InvoiceDocInput>, actual: Partial<InvoiceDocInput>): boolean {
  const matches = (a: any, b: any): boolean => {
    if (a == null) return b == null;
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, index) => matches(value, b[index]));
    if (typeof a === "object") return !!b && typeof b === "object" && !Array.isArray(b) && Object.entries(a)
      .filter(([, value]) => value !== undefined).every(([key, value]) => matches(value, b[key]));
    return a === b;
  };
  const ignore = new Set(["id", "number", "user_id", "org_id", "created_at", "updated_at", "sync_revision", "shared", "shared_with"]);
  const header = (doc: Partial<InvoiceDocInput>) => Object.fromEntries(Object.entries(doc).filter(([key]) => key !== "items" && !ignore.has(key)));
  const lines = (items: InvoiceDocInput["items"]) => items.map(item => Object.fromEntries(Object.entries(item)
    .filter(([key]) => !["id", "invoice_id", "position", "user_id", "org_id", "created_at", "updated_at", "sync_revision"].includes(key))));
  const equal = (a: unknown, b: unknown) => JSON.stringify(canonicalWorkflow(a)) === JSON.stringify(canonicalWorkflow(b));
  // Missing calculation metadata means ordinary quantity pricing, not permission
  // to accept an extra formula/manual amount that silently changes the total.
  return equal(expected.unit_price_formula ?? null, actual.unit_price_formula ?? null) &&
    equal(expected.custom_columns ?? [], actual.custom_columns ?? []) &&
    Number(expected.tax_rate ?? 0) === Number(actual.tax_rate ?? 0) && Number(expected.discount ?? 0) === Number(actual.discount ?? 0) &&
    Number(expected.advance_applied ?? 0) === Number(actual.advance_applied ?? 0) &&
    (expected.doc_type === "purchase") === (actual.doc_type === "purchase") && (expected.invoice_type_code || "380") === (actual.invoice_type_code || "380") &&
    Boolean(expected.round_off) === Boolean(actual.round_off) && matches(header(expected), header(actual)) &&
    (expected.items === undefined || !!actual.items && matches(lines(expected.items), lines(actual.items)) && expected.items.every((item, index) =>
      equal(item.custom ?? {}, actual.items![index].custom ?? {}) && (item.tax_category || "S") === (actual.items![index].tax_category || "S")));
}
export type PendingInvoiceSave = { requestId: string; input: InvoiceDocInput; active: boolean };
async function pendingInvoiceSaves(): Promise<PendingInvoiceSave[]> {
  const checkScope = workspaceGuard(), key = `business-workflow:${isLocalMode() ? "local" : "cloud"}:${activeCacheOrg}`;
  const { rows } = await readWorkflowRegistry(localClient, key, checkScope);
  return Object.entries(rows).filter(([key]) => key.startsWith("invoice:save:")).map(([, pending]) => {
    if (!pending || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(pending.request) ||
      !pending.payload?.header || !Array.isArray(pending.payload.items)) throw new Error("Pending invoice saves could not be read. Reopen Filey before retrying.");
    return { requestId: pending.request, input: { ...pending.payload.header, ...(pending.payload.id ? { id: pending.payload.id } : {}), items: pending.payload.items } as InvoiceDocInput,
      active: !!pending.activeUntil && pending.activeUntil > Date.now() };
  });
}
async function verifyPendingInvoiceSaves(doc: InvoiceDoc): Promise<string[]> {
  const checkScope = workspaceGuard(), local = isLocalMode(), scope = activeCacheOrg;
  const key = `business-workflow:${local ? "local" : "cloud"}:${scope}`;
  const { rows } = await readWorkflowRegistry(localClient, key, checkScope);
  const verified: string[] = [];
  for (const [entryKey, pending] of Object.entries(rows)) {
    if (!entryKey.startsWith("invoice:save:") || pending.activeUntil && pending.activeUntil > Date.now()) continue;
    const payload = pending.payload;
    if (!payload?.header || !Array.isArray(payload.items) || payload.header.number !== doc.number ||
      payload.id != null && Number(payload.id) !== doc.id || !invoiceSaveIntentMatches({ ...payload.header, items: payload.items }, doc)) continue;
    const receipt = local
      ? await localClient.from("local_business_workflow_requests").select("*").eq("request_key", `${scope}:${pending.request}`).maybeSingle()
      : await sb().from("business_workflow_requests").select("action,payload,result").eq("user_id", getCacheScope()?.split(":user:").slice(-1)[0])
          .eq("org_id", getCacheOrg()).eq("request_id", pending.request).maybeSingle();
    checkScope();
    if (receipt.error) throw receipt.error;
    if (!receipt.data || Number(receipt.data.result?.id) !== doc.id) continue;
    if (local) {
      const fingerprint = isLegacyWorkflowFingerprint(receipt.data.fingerprint) ? await workflowFingerprint(receipt.data.fingerprint) : receipt.data.fingerprint;
      if (fingerprint !== entryKey.slice("invoice:save:".length, -(pending.request.length + 1))) continue;
    } else if (receipt.data.action !== "invoice:save" || JSON.stringify(canonicalWorkflow(receipt.data.payload)) !== JSON.stringify(canonicalWorkflow(payload))) continue;
    checkScope();
    const reconciled = await workflowRegistry(key, checkScope, current => {
      const held = current[entryKey];
      if (held && !(held.activeUntil && held.activeUntil > Date.now()) && JSON.stringify(canonicalWorkflow(held.payload)) === JSON.stringify(canonicalWorkflow(payload))) {
        delete current[entryKey]; return true;
      }
      return false;
    }).catch(() => {
      // Exact fresh contents plus the matching committed receipt prove this
      // save independently of whether local bookkeeping can be cleaned up.
      checkScope();
      console.warn("The saved invoice was verified, but its local recovery marker could not be cleared.");
      return true;
    });
    if (reconciled) verified.push(pending.request);
  }
  return verified;
}
/** A lost acknowledgement retains the same request and reviewed FX snapshot.
 * Independent active calls have distinct identities. Only an unconfirmed retry
 * reuses its receipt; callers can also supply an explicit request identity. */
/** Back-off before each automatic re-send of an idempotent workflow request (tests shorten it). */
export const workflowRetry = { delaysMs: [1500, 4000] };
/** Failures where the database rolled back or never ran the call: statement/lock timeout,
 *  serialization or deadlock abort, pool timeout, dropped connection, browser network error. */
function transientWorkflowError(error: { code?: string; message?: string }): boolean {
  const code = error.code ?? "";
  return ["57014", "55P03", "40001", "40P01", "PGRST003"].includes(code) || /^08/.test(code) ||
    (!code && /failed to fetch|load failed|networkerror|fetch failed|network request failed/i.test(error.message ?? ""));
}

async function businessWorkflow(kind: "invoice" | "po" | "order" | "journal" | "advance" | "stock", action: string,
  payload: Record<string, any>, localRun: (client: any, payload: Record<string, any>) => Promise<WorkflowResult>, requestId?: string,
  requested?: Record<string, any>, preflight?: () => Promise<void>): Promise<WorkflowResult> {
  const checkScope = workspaceGuard(), scope = activeCacheOrg, local = isLocalMode();
  const capturedOrg = getCacheOrg(), capturedActor = getCacheScope()?.split(":user:").slice(-1)[0];
  const normalize = (actual: Record<string, any>) => {
    const value = { ...actual }; delete value.rates;
    if (requested?.header) {
      value.header = { ...value.header };
      if (!requested.header.fx_rate) delete value.header.fx_rate;
      if (!requested.header.tax_country_code) delete value.header.tax_country_code;
    }
    return value;
  };
  const logical = normalize(requested ?? payload);
  const serialized = JSON.stringify(canonicalWorkflow(logical));
  let fingerprint = await workflowFingerprint(serialized);
  const storedKey = `business-workflow:${local ? "local" : "cloud"}:${scope}`;
  const prefix = `${kind}:${action}:${fingerprint}:`;
  let pending: PendingWorkflow | undefined;
  let durableId = "";
  let replaying = false;
  let freshRequest = false;
  let dispatched = false;
  try {
    checkScope();
    pending = await workflowRegistry(storedKey, checkScope, rows => {
      // Simultaneous equal deltas/payments can be distinct intentional actions.
      // Only an inactive unconfirmed request is a retry; active calls keep their
      // own identity unless the caller explicitly supplies the same request ID.
      if (!requestId && Object.entries(rows).some(([key, value]) => key.startsWith(prefix) && value?.owner !== workflowRenderer && value?.activeUntil && value.activeUntil > Date.now()))
        throw new Error("An unconfirmed action is still active in another window. Reopen that window or retry after five minutes to recover its receipt.");
      const prior = Object.entries(rows).find(([key, value]) => value && (requestId
        ? key.startsWith(`${kind}:${action}:`) && value.request === requestId
        : key.startsWith(prefix) && !(value.activeUntil && value.activeUntil > Date.now())));
      replaying = !!prior;
      // Only an identity allocated here is provably new. An explicit request ID
      // can refer to an older committed action even if its local marker is gone.
      freshRequest = !prior && !requestId;
      const value: PendingWorkflow = prior?.[1] ?? { request: requestId || crypto.randomUUID(), payload: JSON.parse(JSON.stringify(payload)) };
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.request) || !value.payload || typeof value.payload !== "object")
        throw new Error("Pending saves could not be read. Reopen Filey before retrying.");
      const previousLogical = normalize(value.payload);
      const exactReplay = !!prior && !!requestId && JSON.stringify(canonicalWorkflow(value.payload)) === JSON.stringify(canonicalWorkflow(payload));
      if (JSON.stringify(canonicalWorkflow(previousLogical)) !== serialized && !exactReplay) throw new Error("Pending changes differ from this request. Reopen the document before retrying.");
      if (!prior && Object.keys(rows).length >= 64) throw new Error("Review the pending document actions before starting more. Reopen and retry any unconfirmed save or payment.");
      // Replaying the frozen payload retains the original logical fingerprint,
      // even when the first attempt inferred country/FX fields before saving.
      if (exactReplay) fingerprint = prior![0].slice(`${kind}:${action}:`.length, -(value.request.length + 1));
      durableId = prior?.[0] ?? prefix + value.request;
      rows[durableId] = value;
      value.activeUntil = Date.now() + 5 * 60_000; value.owner = workflowRenderer;
      return value;
    });
    checkScope();
    let result: WorkflowResult;
    if (local) {
      dispatched = true;
      result = await withLocalTransaction(async client => {
        checkScope();
        const receiptKey = `${scope}:${pending!.request}`;
        const receipts = await compactLocalWorkflowReceipts(client, scope);
        checkScope();
        const previous = receipts.find(receipt => receipt.request_key === receiptKey);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new Error("This request was already used for different changes.");
          return previous.result as WorkflowResult;
        }
        await assertLocalWorkflowAuthority(kind, action, pending!.payload, client, capturedActor);
        const output = await localRun(client, pending!.payload);
        checkScope();
        await sInsert("local_business_workflow_requests", { request_key: receiptKey, fingerprint, result: output }, client);
        return output;
      });
    } else {
      if (!capturedOrg || !capturedActor) throw new Error("Reconnect your workspace account before saving.");
      // A save whose acknowledgement was lost may itself have consumed the
      // last allowed invoice. Recover its receipt before repeating that cap
      // check, while a never-dispatched request must still pass the preflight.
      if (preflight && !pending.preflightChecked) {
        try { await preflight(); checkScope(); }
        catch (error) {
          if (!replaying) await workflowRegistry(storedKey, checkScope, rows => { delete rows[durableId]; }).catch(() => {});
          throw markInvoiceOutcome(error, replaying ? "unconfirmed" : "rejected");
        }
        await workflowRegistry(storedKey, checkScope, rows => { rows[durableId].preflightChecked = true; });
      }
      checkScope();
      dispatched = true;
      const send = () => sb().rpc(kind === "order" ? "filey_order_workflow" : kind === "journal" ? "filey_journal_workflow" : kind === "advance" ? "filey_advance_workflow" : kind === "stock" ? "filey_stock_workflow" : "filey_business_workflow", {
        ...(kind === "invoice" || kind === "po" ? { p_kind: kind } : {}), p_action: action, p_payload: pending!.payload,
        p_request: pending!.request, p_actor: capturedActor, p_org: capturedOrg,
      });
      // The server returns the stored receipt for a committed request ID, so re-sending the same
      // request is idempotent. Re-send only when the call rolled back or never ran: a starved
      // database times out (57014) long before the 45 ms the save itself takes.
      let { data, error } = await send();
      for (const wait of workflowRetry.delaysMs) {
        if (!error || !transientWorkflowError(error)) break;
        await new Promise(resolve => setTimeout(resolve, wait));
        checkScope();
        ({ data, error } = await send());
      }
      checkScope();
      if (error) {
        // A SQL rejection rolled back. Transport failures may arrive after a
        // commit and retain the exact reviewed payload/FX for reconciliation.
        const rejected = !replaying && ((/^[0-9A-Z]{5}$/.test(error.code ?? "") && !/^08/.test(error.code) && !["40003", "57014"].includes(error.code)) || ["PGRST202", "PGRST204"].includes(error.code));
        if (rejected)
          await workflowRegistry(storedKey, checkScope, rows => { delete rows[durableId]; });
        if (["PGRST202", "42883"].includes(error.code)) throw markInvoiceOutcome(new Error(`This workflow needs the latest cloud database update.${rejected ? " Nothing was posted." : " The earlier save still needs verification."}`), rejected ? "rejected" : "unconfirmed");
        throw markInvoiceOutcome(error, rejected ? "rejected" : "unconfirmed");
      }
      result = data as WorkflowResult;
    }
    checkScope();
    const validId = (value: unknown) => (typeof value === "number" || typeof value === "string") && String(value).trim() !== "" && Number.isSafeInteger(Number(value)) && Number(value) > 0;
    if (!result || !validId(result.id) || (payload.id != null && Number(result.id) !== Number(payload.id)) ||
      (["payment-add", "payment-remove"].includes(action) && !validId(result.payment_id)) ||
      (result.payment_id != null && (!validId(result.payment_id) || (payload.payment_id != null && Number(result.payment_id) !== Number(payload.payment_id)))))
      throw new Error("The action could not be confirmed. Reopen it and retry to recover the same receipt.");
    try { await workflowRegistry(storedKey, checkScope, rows => { delete rows[durableId]; }); }
    catch {
      // The validated server/native acknowledgement already confirms the save.
      // A device bookkeeping failure must not turn that into a failed invoice
      // or payment. Keep its exact marker for later receipt recovery instead.
      checkScope();
      console.warn("The action was saved, but its local recovery marker could not be cleared.");
    }
    return { ...result, id: Number(result.id), ...(result.payment_id == null ? {} : { payment_id: Number(result.payment_id) }) };
  } catch (error) {
    if (freshRequest && !dispatched) {
      // Quota/CAS/preflight persistence errors can occur before the first RPC.
      // Nothing for this newly allocated identity could have been committed.
      if (durableId) await workflowRegistry(storedKey, checkScope, rows => { delete rows[durableId]; }).catch(() => {});
      throw markInvoiceOutcome(error, "rejected");
    }
    throw error;
  } finally {
    if (pending) await workflowRegistry(storedKey, checkScope, rows => {
      const row = rows[durableId]; if (row?.owner === workflowRenderer) { delete row.activeUntil; delete row.owner; }
    }).catch(() => {});
  }
}

/** app_settings keys that hold whole document collections and have their own loaders
 *  (lib/letters.ts, lib/packagingLists.ts); tools.settings() leaves them out. */
const DOCUMENT_STORE_KEYS = ["letters", "packaging_lists"];

// ---- generic Supabase helpers ----
async function sList<T>(
  table: string,
  order?: { col: string; asc: boolean; nullsFirst?: boolean }[],
  select = "*",
  client: any = null,
  limit = Infinity,
  /** Cloud-only row filter (the local shim has no not/in); callers re-check rows locally. */
  remoteFilter?: (q: any) => any
): Promise<T[]> {
  if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new Error("Invalid row limit.");
  const rows: T[] = [];
  const remote = client != null || !isLocalMode();
  for (let offset = 0; offset < limit; offset += 500) {
    const take = Math.min(500, limit - offset);
    let q: any = (client ?? sb()).from(table).select(select);
    if (remote && remoteFilter) q = remoteFilter(q);
    for (const o of order ?? []) {
      // Offline IDs are random. "Newest first" must sort by creation time;
      // keep id as the stable tie-breaker used by pagination.
      if (o.col === "id" && !o.asc && !(order ?? []).some(entry => entry.col === "created_at"))
        q = q.order("created_at", { ascending: false });
      q = q.order(o.col, { ascending: o.asc, ...(o.nullsFirst !== undefined ? { nullsFirst: o.nullsFirst } : {}) });
    }
    if (remote) {
      if (!(order ?? []).some(o => o.col === "id")) q = q.order("id", { ascending: true });
      q = q.range(offset, offset + take - 1);
    }
    const { data, error } = await q;
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!remote || (data ?? []).length < take) return rows.slice(0, limit);
  }
  return rows;
}
/** Child rows belonging to one parent, filtered by the server.
 *
 *  Every caller of this used to sList() the whole child table and throw away
 *  all but one parent's rows in JavaScript, so opening a single invoice, quote
 *  or PO transferred every line item in the database. */
async function sChildren<T>(
  table: string,
  fk: string,
  // string too, not just a parent id — the same server-side narrowing applies
  // to a date column (attendance for one day) as to a foreign key.
  id: number | string,
  order?: { col: string; asc: boolean }[],
  client: any = null
): Promise<T[]> {
  const rows: T[] = [];
  const remote = !isLocalMode();
  for (let offset = 0; ; offset += 500) {
    let q: any = (client ?? sb()).from(table).select("*").eq(fk, id);
    for (const o of order ?? []) q = q.order(o.col, { ascending: o.asc });
    if (remote) {
      if (!(order ?? []).some(o => o.col === "id")) q = q.order("id", { ascending: true });
      q = q.range(offset, offset + 499);
    }
    const { data, error } = await q;
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!remote || (data ?? []).length < 500) return rows;
  }
}

async function sInsert(
  table: string,
  row: Record<string, unknown>,
  client: any = null
): Promise<number> {
  const { data, error } = await (client ?? sb())
    .from(table)
    .insert(row)
    .select("id")
    .single();
  if (error) throw error;
  return (data as { id: number }).id;
}
/** Quotes and POs share the same header/line save contract. */
async function saveDocumentLines(
  table: "quotations" | "purchase_orders", itemTable: string, fk: string,
  row: Record<string, unknown>, items: Record<string, unknown>[], id?: number, transaction: any = null
): Promise<number> {
  if (items.length > 500) throw new Error("A document supports at most 500 lines.");
  const mode = isLocalMode(), scope = activeCacheOrg;
  const checkScope = () => { assertWorkspaceCurrent(); if (mode !== isLocalMode() || scope !== activeCacheOrg) throw new Error("Workspace changed. Reopen the document before saving."); };
  if (!isLocalMode()) {
    const { data, error } = await sb().rpc("filey_save_document", { p_table: table, p_header: row, p_items: items, p_id: id || null });
    if (error) throw error;
    if ((typeof data !== "number" && typeof data !== "string") || String(data).trim() === ""
      || !Number.isSafeInteger(Number(data)) || Number(data) <= 0 || (id && Number(data) !== id))
      throw new Error("The document save could not be confirmed. Check the existing document before trying again.");
    return Number(data);
  }
  const save = async (client: any) => {
    checkScope();
    const stale = id ? await sChildren<{ id: number }>(itemTable, fk, id, undefined, client) : [];
    const docId = id || await sInsert(table, row, client);
    await sInsertMany(itemTable, items.map((item, position) => ({ ...item, [fk]: docId, position })), client);
    if (id) await sUpdate(table, id, row, client);
    await sDeleteMany(itemTable, stale.map((line) => line.id), client);
    checkScope();
    return docId;
  };
  return transaction ? save(transaction) : withLocalTransaction(save);
}

/** Rows per round trip. A 5000-row import in one request is a body big enough
 *  to time out against PostgREST, and the matching delete filter would blow
 *  past the URL length limit — the continuous sync chunks its deletes at 100
 *  for exactly that reason. Chunked, the import is still one write per chunk
 *  instead of one per row, which is where the win actually came from. */
const BULK_CHUNK = 500;
const chunked = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/** Insert an array of rows. All-or-nothing per chunk, like Postgres — callers
 *  that need to know WHICH row was bad retry the slow way on failure. */
async function sInsertMany(
  table: string,
  rows: Record<string, unknown>[],
  client: any = null
): Promise<number[]> {
  if (!rows.length) return [];
  const ids: number[] = [];
  for (const part of chunked(rows, BULK_CHUNK)) {
    const { data, error } = await (client ?? sb())
      .from(table)
      .insert(part)
      .select("id");
    // Earlier chunks are already committed, so the count rides on the error: a
    // caller that retries row by row must start after them or it writes the
    // successful rows a second time.
    if (error) throw Object.assign(new Error(error.message), { inserted: ids.length });
    for (const r of (data ?? []) as { id: number }[]) ids.push(r.id);
  }
  return ids;
}

/** How many rows a failed bulk insert had already written. */
export const insertedBefore = (e: unknown): number =>
  typeof (e as { inserted?: unknown })?.inserted === "number"
    ? (e as { inserted: number }).inserted
    : 0;
async function sUpdate(
  table: string,
  id: number,
  patch: Record<string, unknown>,
  client: any = null
): Promise<void> {
  const { data, error } = await (client ?? sb()).from(table).update(patch).eq("id", id).select("id").single();
  if (error) throw error;
  if (!data) throw new Error("Record not found or access denied. Refresh before trying again.");
}
async function sDelete(table: string, id: number, client: any = null): Promise<void> {
  const { error } = await (client ?? sb()).from(table).delete().eq("id", id);
  if (error) throw error;
}
/** Delete many ids in one statement. Selecting 200 rows and deleting them one
 *  at a time rewrote the whole collection 200 times. */
async function sDeleteMany(
  table: string,
  ids: number[],
  client: any = null
): Promise<void> {
  if (!ids.length) return;
  // 100, not BULK_CHUNK: this filter rides in the URL, and that is the size
  // the continuous sync settled on for the same reason.
  for (const part of chunked(ids, 100)) {
    const { error } = await (client ?? sb()).from(table).delete().in("id", part);
    if (error) throw error;
  }
}

/** Org/team data lives ONLY in the cloud. In local mode sb() is the on-device
 *  shim, so team management must talk to the real supabase-js client (signed
 *  in via the sync card). Cloud mode: same client as everything else. */
function cdb(): any {
  if (isLocalMode()) {
    if (!supabase) throw new Error("Cloud isn't configured in this build.");
    return supabase;
  }
  return sb();
}

/** Toggle a record's org-sharing. Shared rows are visible (read-only) to
 *  the whole org; private rows only to their owner + org admins. */
export const shareRecord = (table: string, id: number, shared: boolean) =>
  write(
    { k: "update", t: table, id, row: { shared } },
    () => sUpdate(table, id, { shared }),
    undefined
  );

/** Share a parent doc and cascade the flag to its line items. */
async function shareWithItems(
  parent: string,
  itemsTable: string,
  fk: string,
  id: number,
  shared: boolean
): Promise<void> {
  await sUpdate(parent, id, { shared });
  const { error } = await sb()
    .from(itemsTable)
    .update({ shared })
    .eq(fk, id);
  if (error) throw error;
}

/** Public links are explicit publication, separate from read-only team access. */
function setPublicDocumentLink(type: "invoice" | "quotation" | "purchase_order" | "receipt", id: number, enabled: boolean): Promise<string | null> {
  const checkScope = workspaceGuard(), org = getCacheOrg();
  if (isLocalMode()) return Promise.reject(new Error("Public links need Cloud mode — they don't work offline."));
  if (!org || !Number.isSafeInteger(id) || id <= 0) return Promise.reject(new Error("Open a saved document in your cloud workspace before sharing."));
  return online(async () => {
    checkScope();
    const client = sb();
    const { data, error } = await client.rpc("filey_set_public_document_link", {
      p_type: type, p_id: id, p_enabled: enabled, p_expected_org: org,
    });
    checkScope();
    if (error) throw error;
    if (enabled && (typeof data !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data)))
      throw new Error("The public link could not be confirmed. Reopen the document and try again.");
    return enabled ? data as string : null;
  });
}

/** Read a jsonb column that the cloud returns already parsed and the local
 *  SQLite shim returns as TEXT. Falls back rather than throwing — a malformed
 *  recipients blob should show an empty campaign, not break the whole page. */
function parseJsonCol<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    console.error("Could not parse JSON column; using fallback");
    return fallback;
  }
}

const clean = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined)
  ) as Record<string, unknown>;

export type StockMovementType = "sale" | "purchase" | "order" | "in" | "out" | "adjust" | "transfer";

/** One row per stock quantity change. qty is signed: positive = in, negative = out. */
export interface StockMovement {
  id: number;
  product_id: number;
  qty: number;
  type: StockMovementType;
  ref?: string | null;
  note?: string | null;
  moved_at: string; // ISO
  created_at: string;
}

/** Where a stock change came from — logged alongside the quantity write so
 *  every product has a full movement history ("why is stock 47?"). */
type StockCtx = {
  type: StockMovementType;
  ref?: string;
  note?: string;
  date?: string; // yyyy-mm-dd; defaults to now
  workflow_kind?: string; workflow_id?: number; cost_before?: number;
};

/** Weighted-average unit cost after folding a receipt into current stock.
 *  First stock (or unpriced product) takes the receipt cost as-is. */
export function nextAvgCost(
  onHand: number,
  oldCost: number,
  recvQty: number,
  unitCost: number
): number {
  const next =
    oldCost > 0 && onHand > 0
      ? (onHand * oldCost + recvQty * unitCost) / (onHand + recvQty)
      : unitCost;
  return Math.round(next * 100) / 100;
}

/** Fold a goods receipt into products.cost_price (moving average), so COGS
 *  and stock valuation track what the stock actually cost. Call BEFORE the
 *  quantity is incremented — onHand must be the pre-receipt quantity.
 *  Invoice transactions require the cost write to succeed with the receipt. */
async function applyMovingAverageCost(
  productId: number,
  recvQty: number,
  unitCost: number,
  client: any = null,
): Promise<number | undefined> {
  if (!productId || !(recvQty > 0)) return;
  try {
    const db = client ?? sb();
    const { data, error } = await db
      .from("products")
      .select("quantity,cost_price")
      .eq("id", productId)
      .single();
    if (error) throw error;
    const onHand = Math.max(0, Number(data?.quantity) || 0);
    const oldCost = Number(data?.cost_price) || 0;
    const next = unitCost > 0 ? nextAvgCost(onHand, oldCost, recvQty, unitCost) : oldCost;
    if (next !== oldCost) {
      const updated = await db.from("products").update({ cost_price: next }).eq("id", productId);
      if (updated.error) throw updated.error;
    }
    return oldCost;
  } catch (e) {
    if (client && isLocalMode()) throw e;
    console.warn("Moving-average cost update failed", e);
  }
}

async function adjustProductStock(
  productId: number,
  delta: number,
  ctx?: StockCtx,
  client: any = null,
): Promise<void> {
  if (!Number.isInteger(productId) || productId <= 0 || !Number.isFinite(delta))
    throw new Error("Choose a product and enter a finite stock quantity.");
  if (delta === 0) return;
  const db = client ?? sb();
  const apply = async () => {
    if (!(client && isLocalMode())) {
      const { error } = await db.rpc("adjust_product_stock", {
        p_id: productId,
        p_delta: delta,
      });
      if (!error) return;
      if (isLocalMode() || !["PGRST202", "42883"].includes(error.code)) throw new Error(error.message);
    }
    // Local transactions stage this delta; the missing-cloud-RPC fallback is stepwise.
    const { data: row, error: fe } = await db
      .from("products")
      .select("quantity,user_id,org_id")
      .eq("id", productId)
      .single();
    if (fe) throw new Error(`Could not read product stock: ${fe.message}`);
    if (isLocalMode() && row && !localRowOwnedByActor(row)) throw new Error("Open cloud mode to change stock owned by another workspace author.");
    // NOT clamped at zero. Clamping loses the overshoot, and every stock move
    // here has a reverse: selling 5 from a stock of 3 clamped to 0, then
    // reverting that invoice added 5 back and left 5 on hand where 3 had been.
    // Overselling invented inventory, silently, and the stock_movements ledger
    // (which records the true -5/+5) stopped agreeing with the product row.
    // Negative stock is information — it says you owe units — so record it.
    const next = (Number(row?.quantity) || 0) + delta;
    const { error: ue } = await db
      .from("products")
      .update({ quantity: next })
      .eq("id", productId);
    if (ue) throw new Error(`Could not update product stock: ${ue.message}`);
  };
  await apply();
  // A scoped local transaction keeps the movement and quantity inseparable.
  try {
    await sInsert("stock_movements", {
      product_id: productId,
      qty: delta,
      type: ctx?.type ?? "adjust",
      ref: ctx?.ref?.trim() || null,
      note: ctx?.note?.trim() || null,
      workflow_kind: ctx?.workflow_kind ?? null, workflow_id: ctx?.workflow_id ?? null, cost_before: ctx?.cost_before ?? null,
      moved_at: ctx?.date
        ? new Date(`${ctx.date}T12:00:00`).toISOString()
        : new Date().toISOString(),
    }, client);
  } catch (e) {
    if (client && isLocalMode()) throw e;
    console.warn("stock movement log failed", e);
  }
}

/** New invoices this month. Cloud usage is workspace-wide, including deleted
 *  invoices, and never downloads invoice contents just to count them. */
export async function invoicesThisMonth(): Promise<number> {
  if (!isLocalMode()) {
    const { data, error } = await sb().rpc("filey_invoice_usage");
    if (error) throw error;
    if (!Number.isSafeInteger(data) || data < 0) throw new Error("Invoice usage could not be loaded.");
    return data;
  }
  const rows = await sList<{ created_at?: string }>("invoice_docs");
  const start = new Date();
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  return rows.filter((r) => r.created_at && new Date(r.created_at) >= start).length;
}

async function adjustAccountBalance(
  accountId: number,
  delta: number,
  client: any = null,
): Promise<void> {
  if (!accountId || delta === 0) return;
  const db = client ?? sb();
  if (!(client && isLocalMode())) {
    const { error } = await db.rpc("adjust_account_balance", {
      p_id: accountId,
      p_delta: delta,
    });
    if (!error) return;
    if (isLocalMode() || !["PGRST202", "42883"].includes(error.code))
      throw new Error(error.message);
  }
  const { data: row, error: fe } = await db
    .from("accounts")
    .select("balance")
    .eq("id", accountId)
    .single();
  if (fe) throw new Error(`Account balance RPC failed and fallback fetch failed: ${fe.message}`);
  const next = (Number(row?.balance) || 0) + delta;
  const { error: ue } = await db.from("accounts").update({ balance: next }).eq("id", accountId);
  if (ue) throw new Error(`Account balance RPC failed and fallback update failed: ${ue.message}`);
}

// ===== ERP Core =====

/** Legacy shape of the pre-table `stock_issues` JSON app-setting. Only used
 *  by migrateLegacyStockIssues; new code reads/writes stock_movements rows. */
interface LegacyStockIssue {
  qty: number;
  invoice: string;
  note?: string;
  date: string; // ISO
  type?: "in" | "out" | "adjust";
}

/** One-time move of the legacy stock_issues JSON blob into stock_movements
 *  rows. Runs lazily on first movement read; deletes the setting after so it
 *  never runs twice. (Two devices racing this could duplicate history rows —
 *  accepted: single-user desktop, and movements are informational.) */
async function migrateLegacyStockIssues(): Promise<void> {
  const { data } = await sb()
    .from("app_settings")
    .select("id,value")
    .eq("key", "stock_issues")
    .maybeSingle();
  const row = data as { id?: number; value?: string } | null;
  if (!row?.id || !row.value) return;
  try {
    const map = JSON.parse(row.value) as Record<string, LegacyStockIssue[]>;
    for (const [pid, list] of Object.entries(map)) {
      for (const h of list ?? []) {
        const t = h.type ?? "out";
        const qty =
          t === "out"
            ? -Math.abs(Number(h.qty) || 0)
            : t === "in"
              ? Math.abs(Number(h.qty) || 0)
              : Number(h.qty) || 0;
        if (!qty) continue;
        await sInsert("stock_movements", {
          product_id: Number(pid),
          qty,
          type: t,
          ref: h.invoice || null,
          note: h.note || null,
          moved_at: h.date || new Date().toISOString(),
        });
      }
    }
    await sDelete("app_settings", row.id);
  } catch (e) {
    console.warn("Legacy stock_issues migration failed", e);
  }
}

export const erp = {
  products: (options?: { fresh?: boolean }) =>
    readCached<Product[]>(
      "erp_products",
      () => sList<Product>("products", [{ col: "name", asc: true }]),
      [], ["products"], true, options?.fresh === true
    ),
  createProduct: (input: Omit<Product, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "products", row }, () =>
      sInsert("products", row), -1
    );
  },
  /** Import path: every row in one write. See writeMany. */
  createProducts: (inputs: Omit<Product, "id" | "created_at">[]) => {
    const rows = inputs.map((i) => clean(i as Record<string, unknown>));
    return writeMany(
      rows.map((row) => ({ k: "insert" as const, t: "products", row })),
      () => sInsertMany("products", rows),
      []
    );
  },
  updateStock: (productId: number, delta: number, note?: string) =>
    online(async () => {
      if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isFinite(delta) || delta !== Number(delta.toFixed(3))) throw new Error("Choose a product and enter a quantity with at most three decimals.");
      await businessWorkflow("stock", "adjust", { id: productId, delta, type: "adjust", note: note ?? "Manual stock update" }, async client => {
        await adjustProductStock(productId, delta, { type: "adjust", note: note ?? "Manual stock update" }, client);
        return { id: productId };
      });
    }),
  /** Record a manual stock entry: applies the delta to the product's stock
   *  atomically and logs a movement row. "out" subtracts qty, "in" adds qty,
   *  "adjust" applies qty as a signed delta. */
  recordStockEntry: (
    productId: number,
    type: "in" | "out" | "adjust",
    qty: number,
    reference: string,
    note?: string,
    date?: string // yyyy-mm-dd; defaults to now
  ) =>
    online(async () => {
      const q =
        type === "adjust" ? Number(qty) : Math.abs(Number(qty));
      if (!["in", "out", "adjust"].includes(type) || !Number.isFinite(q) || q !== Number(q.toFixed(3)) || !Number.isInteger(productId) || productId <= 0)
        throw new Error("Choose a product and enter a finite stock quantity.");
      if (q === 0) return;
      const delta = type === "out" ? -q : q;
      await businessWorkflow("stock", "adjust", clean({ id: productId, delta, type, ref: reference, note, date }), async client => {
        await adjustProductStock(productId, delta, { type, ref: reference, note, date }, client);
        return { id: productId };
      });
    }),
  /** Move units between locations. The total on hand does not change; see
   *  stockLocations.ts for how the two transfer rows encode the locations. */
  transferStock: (productId: number, qty: number, from: string, to: string, note?: string) =>
    online(async () => {
      const q = Number(qty), src = from.trim(), dst = to.trim();
      if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isFinite(q) || q <= 0 || q !== Number(q.toFixed(3)))
        throw new Error("Choose a product and enter a quantity above zero with at most three decimals.");
      if (sameLocation(src, dst)) throw new Error("Pick two different locations.");
      if (src.length > 60 || dst.length > 60) throw new Error("Keep location names under 60 characters.");
      const run = async (client: any) => {
        const { data: row, error } = await client.from("products").select("quantity,user_id,org_id").eq("id", productId).single();
        if (error || !row) throw new Error("Product not found or stock access denied.");
        if (isLocalMode() && !localRowOwnedByActor(row)) throw new Error("Open cloud mode to move stock owned by another workspace author.");
        const moves = await sChildren<StockMovement>("stock_movements", "product_id", productId, undefined, client);
        const held = stockByLocation(Number(row.quantity) || 0, moves);
        const key = [...held.keys()].find((k) => sameLocation(k, src)) ?? src;
        const there = held.get(key) ?? 0;
        if (q > there) throw new Error(`Only ${there} at ${src || "the main location"}.`);
        const at = new Date().toISOString();
        const text = (note?.trim() ? `${note.trim()} · ` : "") + `Moved from ${src || "main"} to ${dst || "main"}`;
        await sInsertMany("stock_movements", [
          { product_id: productId, qty: -q, type: "transfer", ref: key || null, note: text, moved_at: at },
          { product_id: productId, qty: q, type: "transfer", ref: dst || null, note: text, moved_at: at },
        ], client);
      };
      // One insert statement in the cloud, one local transaction on device:
      // the two rows land together or not at all.
      if (isLocalMode()) await withLocalTransaction(run);
      else await run(sb());
    }),
  /** An absolute physical count with a durable request receipt. Retrying the
   *  same request confirms its result instead of applying its delta again. */
  recordStocktake: (productId: number, counted: number, expected: number, requestId: string): Promise<number> =>
    online(async () => {
      const checkWorkspace = workspaceGuard();
      const quantityValid = (n: number) => Number.isFinite(n) && Math.abs(n) < 100000000000
        && Number(n.toFixed(3)) === n;
      if (!Number.isSafeInteger(productId) || productId <= 0 || !quantityValid(counted)
        || counted < 0 || !quantityValid(expected)
        || typeof requestId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId))
        throw new Error("Enter a valid physical quantity with at most 3 decimal places.");
      const delta = Number((counted - expected).toFixed(3));
      if (!quantityValid(delta))
        throw new Error("Enter a valid physical quantity with at most 3 decimal places.");
      const client = sb(); // Enforce the active device owner before using its transaction client.
      if (!isLocalMode()) {
        const { data, error } = await client.rpc("filey_record_stocktake", {
          p_id: productId, p_counted: counted, p_expected: expected, p_request: requestId,
        });
        checkWorkspace();
        if (error) {
          if (["PGRST202", "42883"].includes(error.code))
            throw new Error("Stocktake posting needs the latest cloud database update. Your count was not posted.");
          if (error.code === "40001") throw new StocktakeChangedError(error.message);
          throw new Error(error.message || "Stocktake could not be confirmed. Retry the same count request.");
        }
        if ((typeof data !== "number" && typeof data !== "string") || String(data).trim() === ""
          || !Number.isFinite(Number(data)) || Number(data) !== counted)
          throw new Error("Stocktake could not be confirmed. Retry the same count request.");
        return Number(data);
      }
      // Device receipts deliberately stay local; they are not pending cloud
      // writes. The device workspace/account is part of the request key.
      const receiptId = `${activeCacheOrg}:${requestId.toLowerCase()}`;
      const result = await withLocalTransaction(async transaction => {
        checkWorkspace();
        const { data: product, error: readError } = await transaction.from("products")
          .select("quantity").eq("id", productId).single();
        if (readError) throw new Error("Product not found or stock access denied.");
        checkWorkspace();
        const { data: receipt, error: receiptError } = await transaction.from("local_stocktake_requests")
          .select("*").eq("id", receiptId).maybeSingle();
        if (receiptError) throw new Error(receiptError.message);
        if (receipt) {
          if (receipt.product_id !== productId || receipt.expected_quantity !== expected || receipt.counted_quantity !== counted)
            throw new Error("This stocktake request was already used for a different count.");
          checkWorkspace();
          return counted;
        }
        const quantity = Number(product.quantity ?? 0);
        if (!Number.isFinite(quantity)) throw new Error("Product stock could not be read. Reload stock before posting a count.");
        if (quantity !== expected) throw new StocktakeChangedError();
        await sUpdate("products", productId, { quantity: counted }, transaction);
        if (delta !== 0) await sInsert("stock_movements", {
          product_id: productId, qty: delta, type: "adjust", ref: "Stocktake",
          note: `Counted ${counted}, book ${expected}`, moved_at: new Date().toISOString(),
        }, transaction);
        await sInsert("local_stocktake_requests", {
          id: receiptId, product_id: productId, expected_quantity: expected, counted_quantity: counted,
        }, transaction);
        checkWorkspace();
        return counted;
      });
      checkWorkspace();
      return result;
    }),
  /** All stock movements, keyed by product id, oldest first (one read). */
  stockMovements: () =>
    online(async () => {
      await migrateLegacyStockIssues();
      const rows = await sList<StockMovement>("stock_movements", [
        { col: "moved_at", asc: true },
      ]);
      const map: Record<string, StockMovement[]> = {};
      for (const m of rows) (map[String(m.product_id)] ??= []).push(m);
      return map;
    }, false),
  updateProduct: (
    productId: number,
    patch: Partial<Omit<Product, "id" | "created_at">>
  ) => {
    const row = clean(patch as Record<string, unknown>);
    return write({ k: "update", t: "products", id: productId, row }, () =>
      sUpdate("products", productId, row), undefined
    );
  },
  deleteProduct: (productId: number) =>
    write({ k: "delete", t: "products", id: productId }, () =>
      sDelete("products", productId), undefined
    ),
  /** Bulk-select delete: one statement for the whole selection. */
  deleteProducts: (productIds: number[]) =>
    writeMany(
      productIds.map((id) => ({ k: "delete" as const, t: "products", id })),
      () => sDeleteMany("products", productIds),
      undefined
    ),
  orders: () =>
    readCached<Order[]>(
      "erp_orders",
      () => sList<Order>("orders", [{ col: "id", asc: false }]),
      [], ["orders"]
    ),
  createOrder: (orderNumber: string, customerName: string, total: number) =>
    online(async () => (await businessWorkflow("order", "save", { header: { order_number: orderNumber, customer_name: customerName, status: "draft", total }, items: [] },
      (client, payload) => localOrderWorkflow("save", payload, client))).id),
  createOrderWithItems: (
    orderNumber: string, customerName: string,
    lines: { product_id: number; quantity: number; unit_price: number }[], total: number, customerId?: number
  ) => online(async () => (await businessWorkflow("order", "save", {
      header: { order_number: orderNumber, customer_name: customerName, customer_id: customerId ?? null, status: "draft", total }, items: lines },
      (client, payload) => localOrderWorkflow("save", payload, client))).id),
  setOrderStatus: (orderId: number, status: string) =>
    online(async () => { await businessWorkflow("order", "status", { id: orderId, status },
      (client, payload) => localOrderWorkflow("status", payload, client)); }),
  /** Fetch an order plus its line items (for editing). */
  getOrder: (orderId: number) =>
    online(async () => {
      const { data: order, error } = await sb()
        .from("orders")
        .select("*")
        .eq("id", orderId)
        .single();
      if (error) throw error;
      const { data: items, error: ie } = await sb()
        .from("order_items")
        .select("*")
        .eq("order_id", orderId);
      if (ie) throw ie;
      return {
        ...(order as Order),
        items: (items ?? []) as OrderItem[],
      };
    }, false),
  /** Update an order header + replace its line items, re-adjusting stock by
   *  the net delta (old qty restored, new qty removed) atomically per product. */
  updateOrder: (
    orderId: number, patch: { customer_name?: string; status?: string; total: number; customer_id?: number | null },
    lines: { product_id: number; quantity: number; unit_price: number }[]
  ) => online(async () => { await businessWorkflow("order", "save", { id: orderId, header: clean(patch), items: lines },
    (client, payload) => localOrderWorkflow("save", payload, client)); }),
  /** Deleting an order restores its reservation in the same commit. */
  deleteOrder: (orderId: number) => online(async () => { await businessWorkflow("order", "delete", { id: orderId },
    (client, payload) => localOrderWorkflow("delete", payload, client)); }),
  shareOrder: (orderId: number, shared: boolean) =>
    online(() =>
      shareWithItems("orders", "order_items", "order_id", orderId, shared)
    ),
  summary: () =>
    readCached<ErpSummary>(
      "erp_summary",
      async () => {
        const [products, orders, docs] = await Promise.all([
          sList<Product>("products"),
          sList<Order>("orders"),
          billing.listDocs(),
        ]);
        // Convert before summing: a $1,000 invoice added straight onto a
        // AED 1,000 one produces 2,000 of no currency at all.
        const rates = await getExchangeRates().catch(() => ({}));
        const unpaid = docs
          .filter((d) => isPostedStatus(d.status) && d.status !== "paid")
          .reduce(
            (s, d) =>
              s +
              docAmountInAed(
                d.balance ?? 0,
                d.currency,
                d.fx_rate,
                rates
              ),
            0
          );
        return {
          total_products: products.length,
          low_stock: products.filter((p) => p.quantity <= p.reorder_level)
            .length,
          inventory_value: products.reduce(
            (s, p) => s + p.quantity * p.cost_price,
            0
          ),
          open_orders: orders.filter((o) =>
            ["draft", "confirmed"].includes(o.status)
          ).length,
          unpaid_invoices: unpaid,
        };
      },
      {
        total_products: 0,
        low_stock: 0,
        inventory_value: 0,
        open_orders: 0,
        unpaid_invoices: 0,
      }, ["products", "orders", "invoice_docs", "invoice_doc_items", "invoice_payments"]
    ),
};

// ===== HR =====
const pendingPayrollRuns = new Set<string>();
export const hr = {
  employees: () =>
    readCached<Employee[]>(
      "hr_employees",
      () => sList<Employee>("employees", [{ col: "name", asc: true }]),
      []
    ),
  createEmployee: (input: Omit<Employee, "id" | "status">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "employees", row }, () =>
      sInsert("employees", row), -1
    );
  },
  updateEmployee: (employeeId: number, input: Partial<Employee>) => {
    const row = clean(input as Record<string, unknown>);
    return write(
      { k: "update", t: "employees", id: employeeId, row },
      () => sUpdate("employees", employeeId, row),
      undefined
    );
  },
  setEmployeeStatus: (employeeId: number, status: string) =>
    write(
      { k: "update", t: "employees", id: employeeId, row: { status } },
      () => sUpdate("employees", employeeId, { status }),
      undefined
    ),
  deleteEmployee: (employeeId: number) =>
    write({ k: "delete", t: "employees", id: employeeId }, () =>
      sDelete("employees", employeeId), undefined
    ),
  attendance: () =>
    readCached<Attendance[]>(
      "hr_attendance",
      async () => {
        const rows = await sList<any>(
          "attendance",
          [
            { col: "date", asc: false },
            { col: "id", asc: false },
          ],
          "*, employees(name)"
        );
        return rows.map((r) => ({
          id: r.id,
          employee_id: r.employee_id,
          employee_name: r.employees?.name ?? "—",
          date: r.date,
          check_in: r.check_in ?? undefined,
          check_out: r.check_out ?? undefined,
          status: r.status,
        })) as Attendance[];
      },
      []
    ),
  markAttendance: (
    employeeId: number,
    date: string,
    status: string,
    checkIn?: string,
    checkOut?: string
  ) => {
    const row = {
      employee_id: employeeId,
      date,
      status,
      check_in: checkIn ?? null,
      check_out: checkOut ?? null,
    };
    return write({ k: "insert", t: "attendance", row }, () =>
      sInsert("attendance", row), -1
    );
  },
  payroll: () =>
    readCached<Payroll[]>(
      "hr_payroll",
      async () => {
        const rows = await sList<any>(
          "payroll",
          [{ col: "id", asc: false }],
          "*, employees(name)"
        );
        return rows.map((r) => ({
          id: r.id,
          employee_id: r.employee_id,
          employee_name: r.employees?.name ?? "—",
          period: r.period,
          basic: r.basic,
          allowances: r.allowances,
          deductions: r.deductions,
          net_pay: r.net_pay,
          status: r.status,
          paid_on: r.paid_on ?? null,
          created_at: r.created_at,
        })) as Payroll[];
      },
      []
    ),
  /** Mark a payroll run paid (or back to pending), stamping the date it went
   *  out. `status` alone couldn't answer "when was this salary paid?". */
  setPayrollPaid: (payrollId: number, paid: boolean, paidOn?: string) => {
    const row = {
      status: paid ? "paid" : "pending",
      paid_on: paid ? paidOn || localYmd(new Date()) : null,
    };
    return write(
      { k: "update", t: "payroll", id: payrollId, row },
      () => sUpdate("payroll", payrollId, row),
      undefined
    );
  },
  runPayroll: (
    employeeId: number,
    period: string,
    basic: number,
    allowances: number,
    deductions: number,
    accountId?: number | null,
  ) => {
    const net = r2(basic + allowances - deductions);
    const row = {
      employee_id: employeeId,
      period: period.trim(),
      basic,
      allowances,
      deductions,
      net_pay: net,
      status: "pending",
    };
    return online(async () => {
      const checkWorkspace = workspaceGuard();
      if (
        !Number.isSafeInteger(employeeId) ||
        employeeId <= 0 ||
        !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(row.period) ||
        [basic, allowances, deductions].some((value) => !Number.isFinite(value) || value < 0 || value >= 1e12 || r2(value) !== value) ||
        net < 0 || net >= 1e12 ||
        (accountId != null && (!Number.isSafeInteger(accountId) || accountId <= 0))
      )
        throw new Error("Choose an employee, a YYYY-MM period, and non-negative pay amounts with at most 2 decimal places.");
      const key = `${activeCacheOrg}:${employeeId}:${row.period}`;
      if (pendingPayrollRuns.has(key))
        throw new Error("Payroll for this employee and period is already being recorded.");
      pendingPayrollRuns.add(key);
      try {
        if (!isLocalMode()) {
          const scope = getCacheScope(), org = getCacheOrg();
          const actor = scope?.slice(scope.lastIndexOf(":user:") + 6);
          if (!org || !actor) throw new Error("Reconnect your workspace account before recording payroll.");
          const { data, error } = await sb().rpc("filey_run_payroll", {
            p_employee: employeeId, p_period: row.period, p_basic: basic,
            p_allowances: allowances, p_deductions: deductions,
            p_account: accountId ?? null, p_date: todayYmd(), p_org: org, p_actor: actor,
          });
          checkWorkspace();
          if (error) {
            if (["PGRST202", "42883"].includes(error.code))
              throw new Error("Payroll posting needs the latest cloud database update. Nothing was posted.");
            throw new Error(error.message || "Payroll could not be confirmed. Check the existing payslips before trying again.");
          }
          if ((typeof data !== "number" && typeof data !== "string") || String(data).trim() === ""
            || !Number.isSafeInteger(Number(data)) || Number(data) <= 0)
            throw new Error("Payroll could not be confirmed. Check the existing payslips before trying again.");
          return Number(data);
        }
        const record = async (client: any) => {
          checkWorkspace();
          const employee = await client.from("employees").select("id").eq("id", employeeId).single();
          checkWorkspace();
          if (employee.error) throw employee.error;
          const existing = await client
            .from("payroll")
            .select("id")
            .eq("employee_id", employeeId)
            .eq("period", row.period)
            .maybeSingle();
          if (existing.error) throw existing.error;
          if (existing.data)
            throw new Error(
              "Payroll is already recorded for this employee and period. Open the existing payslip instead.",
            );
          const targetId = accountId ?? (await findOrCreatePayrollAccount(client));
          const account = await client
            .from("accounts")
            .select("account_type")
            .eq("id", targetId)
            .single();
          if (account.error) throw account.error;
          if (account.data?.account_type !== "expense")
            throw new Error("Choose an expense account for payroll.");
          const id = await sInsert("payroll", row, client);
          const today = todayYmd();
          const ref = `Payroll ${id}`;
          if (net > 0) {
            await sInsert(
              "transactions",
              {
                account_id: targetId,
                txn_type: "debit",
                amount: net,
                description: `Payroll ${period}`,
                ref,
                source: "payroll",
                txn_date: today,
              },
              client,
            );
            await adjustAccountBalance(targetId, ledgerDelta("expense", "debit", net), client);
            // Contra leg — salaries paid from Cash/Bank (keeps the ledger balanced).
            const cashId = await findOrCreateCashAccount(client);
            if (cashId > 0) {
              await sInsert(
                "transactions",
                {
                  account_id: cashId,
                  txn_type: "credit",
                  amount: net,
                  description: `Payroll ${period} — paid`,
                  ref,
                  source: "payroll",
                  txn_date: today,
                },
                client,
              );
              await adjustAccountBalance(cashId, ledgerDelta("asset", "credit", net), client);
            }
          }
          return id;
        };
        sb(); // Enforce the signed-in device owner before using its transaction client.
        return await withLocalTransaction(record);
      } finally {
        pendingPayrollRuns.delete(key);
      }
    });
  },
  markPayrollPaid: (payrollId: number) =>
    write(
      { k: "update", t: "payroll", id: payrollId, row: { status: "paid" } },
      () => sUpdate("payroll", payrollId, { status: "paid" }),
      undefined
    ),
  summary: () =>
    readCached<HrSummary>(
      "hr_summary",
      async () => {
        const today = todayYmd();
        const [emps, att, pay] = await Promise.all([
          sList<Employee>("employees"),
          // Only today's rows. This used to read the whole attendance table —
          // every employee for every day since the company started — and then
          // throw all but today away in JS, purely to show two counters.
          sChildren<{ date: string; status: string }>("attendance", "date", today),
          sList<{ net_pay: number; status: string }>("payroll"),
        ]);
        const active = emps.filter((e) => e.status === "active");
        return {
          headcount: active.length,
          present_today: att.filter((a) => a.status === "present").length,
          on_leave: att.filter((a) => a.status === "leave").length,
          monthly_payroll: pay
            .filter((p) => p.status !== "paid")
            .reduce((s, p) => s + p.net_pay, 0),
        };
      },
      { headcount: 0, present_today: 0, on_leave: 0, monthly_payroll: 0 }
    ),
};

// ===== Finance =====
/** AED-equivalent of a document amount. `fxRate` is AED per 1 unit of the doc
 *  currency (frozen at save from lib/exchange-rates). AED docs and unknown rates
 *  pass through unchanged. */
export function aedEquivalent(
  amount: number,
  currency?: string | null,
  fxRate?: number | null
): number {
  if (!currency || currency === "AED") return amount;
  return fxRate && fxRate > 0 ? amount * fxRate : amount;
}

/** Compute the core UAE FTA VAT 201 figures from ledger transactions.
 *  Output/Input VAT come straight from the VAT account postings (already
 *  tax-category-aware — only standard-rated "S" lines post VAT; reversals on
 *  un-finalize net out). Net supply/expense amounts are derived from the tax at
 *  the standard rate — exact under the single-rate UAE regime. Zero-rated and
 *  exempt supplies (boxes 4–5) carry no VAT and aren't derivable here; a later
 *  pass can add them from invoice line tax_category. */
export function computeVatReturn(
  txns: Pick<Txn, "account_name" | "txn_type" | "amount" | "txn_date">[],
  ratePct: number,
  from?: string,
  to?: string,
  /** Issued sales invoices for the same period. Boxes 4/5 (zero-rated and
   *  exempt supplies) report net turnover that carries no VAT at all, so it
   *  leaves no trace in the tax accounts the ledger boxes are derived from —
   *  it has to come off the invoice lines. Omit and those boxes read zero. */
  invoices?: Pick<
    InvoiceDocSummary,
    "status" | "issue_date" | "net_by_tax_category"
  >[]
): VatReturn {
  const inRange = (d: string) => (!from || d >= from) && (!to || d <= to);
  let zeroRatedNet = 0;
  let exemptNet = 0;
  let reverseChargeNet = 0;
  for (const inv of invoices ?? []) {
    // A draft has not been issued to the customer, so it is not yet a supply.
    if (inv.status === "draft") continue;
    if (!inv.issue_date || !inRange(inv.issue_date)) continue;
    const byCat = inv.net_by_tax_category ?? {};
    zeroRatedNet += byCat.Z ?? 0;
    exemptNet += byCat.E ?? 0;
    reverseChargeNet += byCat.AE ?? 0;
  }
  let outputVat = 0;
  let inputVat = 0;
  for (const t of txns) {
    if (!t.txn_date || !inRange(t.txn_date)) continue;
    const amt = Number(t.amount) || 0;
    if (/output vat/i.test(t.account_name)) {
      // liability: a credit raises tax owed, a debit (reversal) lowers it
      outputVat += t.txn_type === "credit" ? amt : -amt;
    } else if (/input vat/i.test(t.account_name)) {
      // asset: a debit raises recoverable tax, a credit (reversal) lowers it
      inputVat += t.txn_type === "debit" ? amt : -amt;
    }
  }
  const rate = ratePct > 0 ? ratePct : 5;
  const r = rate / 100;
  return {
    from: from ?? "",
    to: to ?? "",
    rate,
    standardSupplyNet: r ? outputVat / r : 0,
    outputVat,
    zeroRatedNet: r2(zeroRatedNet),
    exemptNet: r2(exemptNet),
    reverseChargeNet: r2(reverseChargeNet),
    standardExpenseNet: r ? inputVat / r : 0,
    inputVat,
    netVatDue: outputVat - inputVat,
  };
}

export interface TrialBalanceRow {
  code: string;
  name: string;
  type: string;
  debit: number;
  credit: number;
}
export interface TrialBalance {
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  balanced: boolean;
}

/** Trial balance: every account on its normal side (asset/expense = debit,
 *  liability/equity/revenue = credit); a negative balance flips sides. Debit and
 *  credit totals match when the books balance. */
export function computeTrialBalance(accounts: Account[]): TrialBalance {
  const rows: TrialBalanceRow[] = [];
  let totalDebit = 0;
  let totalCredit = 0;
  for (const a of accounts) {
    const debitNormal = a.account_type === "asset" || a.account_type === "expense";
    const bal = Number(a.balance) || 0;
    let debit = 0;
    let credit = 0;
    if (debitNormal) {
      if (bal >= 0) debit = bal;
      else credit = -bal;
    } else {
      if (bal >= 0) credit = bal;
      else debit = -bal;
    }
    if (debit === 0 && credit === 0) continue;
    rows.push({ code: a.code, name: a.name, type: a.account_type, debit, credit });
    totalDebit += debit;
    totalCredit += credit;
  }
  return { rows, totalDebit, totalCredit, balanced: Math.abs(totalDebit - totalCredit) < 0.01 };
}

export interface BalanceSheetLine {
  code: string;
  name: string;
  amount: number;
}
export interface BalanceSheet {
  assets: BalanceSheetLine[];
  liabilities: BalanceSheetLine[];
  equity: BalanceSheetLine[];
  totalAssets: number;
  totalLiabilities: number;
  netProfit: number;
  totalEquity: number;
  balanced: boolean;
}

/** Balance sheet from account balances. Current-period profit (revenue −
 *  expense, since this ledger doesn't post closing entries) is folded into
 *  equity so Assets = Liabilities + Equity holds. */
export function computeBalanceSheet(accounts: Account[]): BalanceSheet {
  const pick = (t: string): BalanceSheetLine[] =>
    accounts
      .filter((a) => a.account_type === t)
      .map((a) => ({ code: a.code, name: a.name, amount: Number(a.balance) || 0 }));
  const sum = (xs: BalanceSheetLine[]) => xs.reduce((s, x) => s + x.amount, 0);
  const assets = pick("asset");
  const liabilities = pick("liability");
  const equityAccts = pick("equity");
  const netProfit = sum(pick("revenue")) - sum(pick("expense"));
  const totalAssets = sum(assets);
  const totalLiabilities = sum(liabilities);
  const totalEquity = sum(equityAccts) + netProfit;
  return {
    assets,
    liabilities,
    equity: [...equityAccts, { code: "", name: "Net profit (current period)", amount: netProfit }],
    totalAssets,
    totalLiabilities,
    netProfit,
    totalEquity,
    balanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
  };
}

export interface CashSummary {
  inflow: number;
  outflow: number;
  net: number;
}
/** Direct cash movement over a period: debits to cash/bank accounts are
 *  inflows, credits are outflows. A simplified statement — not the categorised
 *  operating/investing/financing breakdown. */
export function computeCashSummary(
  txns: Pick<Txn, "account_name" | "txn_type" | "amount" | "txn_date">[],
  from?: string,
  to?: string
): CashSummary {
  const inRange = (d: string) => (!from || d >= from) && (!to || d <= to);
  let inflow = 0;
  let outflow = 0;
  for (const t of txns) {
    if (!t.txn_date || !inRange(t.txn_date)) continue;
    if (!/cash|bank/i.test(t.account_name)) continue;
    const amt = Number(t.amount) || 0;
    if (t.txn_type === "debit") inflow += amt;
    else outflow += amt;
  }
  return { inflow, outflow, net: inflow - outflow };
}

export const fin = {
  accounts: () =>
    readCached<Account[]>(
      "fin_accounts",
      () => sList<Account>("accounts", [{ col: "code", asc: true }]),
      []
    ),
  createAccount: (input: Omit<Account, "id">) => {
    if (!["asset", "liability", "equity", "revenue", "expense"].includes(input.account_type) || !Number.isFinite(Number(input.balance)) || Math.abs(Number(input.balance)) >= 1e12 || !input.name?.trim()) throw new Error("Enter a named account with a valid type and finite opening balance.");
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "accounts", row }, () =>
      sInsert("accounts", row), -1
    );
  },
  updateAccount: (id: number, input: Partial<Omit<Account, "id">>) =>
    online(async () => { await businessWorkflow("journal", "account-update", { id, header: clean(input) },
      (client, payload) => localJournalWorkflow("account-update", payload, client)); }),
  deleteAccount: (id: number) =>
    online(async () => { await businessWorkflow("journal", "account-delete", { id },
      (client, payload) => localJournalWorkflow("account-delete", payload, client)); }),
  expenses: () =>
    readCached<Expense[]>(
      "fin_expenses",
      () =>
        sList<Expense>("expenses", [{ col: "expense_date", asc: false }]),
      []
    ),
  createExpense: (
    category: string,
    description: string | null,
    amount: number,
    expenseDate: string,
    accountId: number | null,
    details?: ExpenseDetails | null
  ) => {
    const row = {
      category,
      description,
      amount,
      expense_date: expenseDate,
      account_id: accountId,
      ...(details ? { details } : {}),
    };
    return online(async () => {
      validateExpense(category, amount, expenseDate, details);
      if (!isLocalMode()) {
        const { data, error } = await sb().rpc("filey_record_expense", { p_expense: row });
        if (error) throw new Error(["PGRST202", "42883", "42703"].includes(error.code) ? "Expense storage needs the latest database update. Apply the expense-entry migration before saving." : error.message);
        if ((typeof data !== "number" && typeof data !== "string") || String(data).trim() === ""
          || !Number.isSafeInteger(Number(data)) || Number(data) <= 0)
          throw new Error("Expense save could not be confirmed. Check your expenses before trying again.");
        return Number(data);
      }
      return withLocalTransaction(async client => {
      if (details?.submission_id) {
        const existing = (await sList<Expense>("expenses", undefined, "*", client)).find(expense => expense.details?.submission_id === details.submission_id);
        if (existing) {
          if (existing.amount !== amount || existing.category !== category || existing.expense_date !== expenseDate || JSON.stringify(existing.details) !== JSON.stringify(details))
            throw new Error("This expense was already saved. Open it from Purchase to review the saved details.");
          return existing.id;
        }
      }
      if (details?.receipt) {
        const file = await client.from("user_files").select("id").eq("id", details.receipt.id).single();
        if (file.error || !file.data) throw new Error("The receipt could not be found. Attach it again before saving.");
      }
      const targetId = accountId ?? (await findOrCreateExpenseAccount(client));
      const cashId = details?.payment_account_id ?? await findOrCreateCashAccount(client);
      for (const [id, type] of [[targetId, "expense"], [cashId, "asset"]] as const) {
        const account = await client.from("accounts").select("account_type").eq("id", id).single();
        if (account.error || account.data?.account_type !== type) throw new Error(`Choose a valid ${type === "expense" ? "expense" : "cash or bank"} account.`);
      }
      const id = await sInsert("expenses", { ...row, account_id: targetId }, client);
      const ref = `Expense ${id}`;
        await sInsert("transactions", {
          account_id: targetId,
          txn_type: "debit",
          amount,
          description: description ?? category,
          ref,
          source: "expense",
          txn_date: expenseDate,
        }, client);
        await adjustAccountBalance(targetId, ledgerDelta("expense", "debit", amount), client);
        // Contra leg — expense assumed paid from Cash/Bank, so the books stay
        // balanced (debit Expense, credit Cash). On-credit spend → manual AP entry.
          await sInsert("transactions", {
            account_id: cashId,
            txn_type: "credit",
            amount,
            description: `${description ?? category} — paid`,
            ref,
            source: "expense",
            txn_date: expenseDate,
          }, client);
          await adjustAccountBalance(cashId, ledgerDelta("asset", "credit", amount), client);
      return id;
      });
    });
  },
  getExpense: (id: number) => online(async () => {
    const { data, error } = await sb().from("expenses").select("*").eq("id", id).single();
    if (error) throw error;
    return data as Expense;
  }, false),
  deleteExpense: (expenseId: number) =>
    online(async () => {
      if (!isLocalMode()) {
        const { error } = await sb().rpc("filey_delete_expense", { p_id: expenseId });
        if (error) throw error;
        return;
      }
      await withLocalTransaction(async client => {
        const expense = await client.from("expenses").select("id").eq("id", expenseId).single();
        if (expense.error) throw expense.error;
        const { data, error } = await client.from("transactions").select("*").eq("source", "expense").eq("ref", `Expense ${expenseId}`);
        if (error) throw error;
        await reverseTransactions(data as InvoiceTxn[], client);
        await sDelete("expenses", expenseId, client);
      });
    }),
  transactions: () =>
    readCached<Txn[]>(
      "fin_transactions",
      async () => {
        const rows = await sList<any>(
          "transactions",
          [{ col: "txn_date", asc: false }],
          "*, accounts(name)"
        );
        // The local shim is schemaless — no embedded join — so resolve
        // account names from the accounts table when the join came back empty.
        const names = new Map<number, string>();
        if (rows.some((r) => r.account_id != null && !r.accounts?.name)) {
          const accts = await sList<any>("accounts");
          for (const a of accts) names.set(a.id, a.name);
        }
        return rows.map((r) => ({
          id: r.id,
          account_id: r.account_id,
          account_name: r.accounts?.name ?? names.get(r.account_id) ?? "—",
          txn_type: r.txn_type,
          amount: r.amount,
          description: r.description ?? undefined,
          txn_date: r.txn_date,
          reconciled_at: r.reconciled_at ?? null,
        })) as Txn[];
      },
      []
    ),
  /** Stamp book entries as reconciled against a bank statement. Per-id loop —
   *  the local shim has no .in() filter, and lists are tens of rows. */
  markReconciled: (ids: number[]) =>
    online(async () => {
      const at = new Date().toISOString();
      for (const id of ids)
        await sUpdate("transactions", id, { reconciled_at: at });
    }),
  postTransaction: (
    accountId: number,
    txnType: string,
    amount: number,
    description: string | null,
    txnDate = todayYmd()
  ) => {
    const row = {
      account_id: accountId,
      txn_type: txnType,
      amount,
      description,
      txn_date: txnDate,
    };
    return online(async () => {
      const date = new Date(`${txnDate}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(txnDate) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== txnDate)
        throw new Error("Enter a valid journal date.");
      if (!Number.isSafeInteger(accountId) || accountId <= 0 || !["debit", "credit"].includes(txnType) || !Number.isFinite(amount) || amount <= 0 || amount !== r2(amount))
        throw new Error("Choose an account, debit or credit, and a positive amount with at most two decimals.");
      return (await businessWorkflow("journal", "post", row,
        (client, payload) => localJournalWorkflow("post", payload, client))).id;
    });
  },
  /** India TDS: a payment row saved for the kept-back amount settles the invoice but
   *  posts it to Cash & Bank, where no money moved. This journal moves it out: into
   *  "TDS Credit (Form 26AS)" for a sale (claimed against income tax), or into
   *  "TDS Deducted (to deposit)" for a purchase (owed to the government). Account names
   *  avoid "receivable"/"payable" so the AR and AP lookups never pick them. `reverse`
   *  undoes the move when that payment row is removed. */
  moveTds: (amount: number, purchase: boolean, date: string, note: string, reverse = false) =>
    online(async () => {
      if (!Number.isFinite(amount) || amount <= 0 || amount !== r2(amount)) throw new Error("Enter a positive TDS amount with at most two decimals.");
      // The payment workflow posts to the first Cash & Bank account by id; move it from the same one.
      const accounts = await sList<any>("accounts", [{ col: "id", asc: true }]);
      const cash = accounts.find((a) => a.account_type === "asset" && /cash|bank/i.test(a.name) && (!isLocalMode() || localRowOwnedByActor(a)));
      if (!cash) throw new Error("No Cash & Bank account to move the TDS out of.");
      const tdsId = await (purchase
        ? findOrCreateAccount("liability", "2160", "TDS Deducted (to deposit)", /tds deducted|tds to deposit/i)
        : findOrCreateAccount("asset", "1260", "TDS Credit (Form 26AS)", /tds credit|26as/i));
      // Sale: the cash never arrived (credit Cash). Purchase: it never left (debit Cash).
      const cashSide = purchase !== reverse ? "debit" : "credit";
      await fin.postTransaction(cash.id, cashSide, amount, `${note}: TDS ${reverse ? "move reversed" : "kept back, not cash"}`, date);
      await fin.postTransaction(tdsId, cashSide === "debit" ? "credit" : "debit", amount, note, date);
    }),
  /** Fixed assets. `depreciation` expenses a period's wear against "Accumulated
   *  Depreciation", a contra-asset that carries a credit balance so the asset's cost
   *  stays visible. `purchase` puts the cost on the books out of Cash & Bank. `only`
   *  posts one side, to finish a pair that was cut off halfway. Names avoid the words
   *  "expense", "cash" and "stock" so the general lookups never pick these accounts. */
  postFixedAsset: (kind: "depreciation" | "purchase", amount: number, date: string, note: string, only?: "debit" | "credit") =>
    online(async () => {
      if (!Number.isFinite(amount) || amount <= 0 || amount !== r2(amount)) throw new Error("Enter a positive amount with at most two decimals.");
      let debit: number, credit: number;
      if (kind === "depreciation") {
        debit = await findOrCreateAccount("expense", "5400", "Depreciation", /depreciation/i);
        credit = await findOrCreateAccount("asset", "1590", "Accumulated Depreciation", /accumulated depreciation/i);
      } else {
        const accounts = await sList<any>("accounts", [{ col: "id", asc: true }]);
        const cash = accounts.find((a) => a.account_type === "asset" && /cash|bank/i.test(a.name) && (!isLocalMode() || localRowOwnedByActor(a)));
        if (!cash) throw new Error("No Cash & Bank account to pay for the asset from.");
        debit = await findOrCreateAccount("asset", "1500", "Fixed Assets", /^fixed assets?$/i);
        credit = cash.id;
      }
      if (only !== "credit") await fin.postTransaction(debit, "debit", amount, note, date);
      if (only !== "debit") await fin.postTransaction(credit, "credit", amount, note, date);
    }),
  updateTransaction: (
    id: number,
    patch: Partial<Pick<Txn, "description" | "txn_date">>
  ) =>
    write(
      { k: "update", t: "transactions", id, row: patch as Record<string, unknown> },
      () => sUpdate("transactions", id, patch as Record<string, unknown>),
      undefined
    ),
  deleteTransaction: (id: number) =>
    online(async () => { await businessWorkflow("journal", "delete", { id },
      (client, payload) => localJournalWorkflow("delete", payload, client)); }),
  /** Source-linked duplicate recovery preserves all equal manual entries and opening balances. */
  repairLedger: () => online(async () => {
    const result = await businessWorkflow("journal", "repair", {},
      (client, payload) => localJournalWorkflow("repair", payload, client));
    return { removed: result.removed || 0 };
  }),
  report: () =>
    readCached<FinanceReport>(
      "fin_report",
      async () => {
        const accts = await sList<Account>("accounts");
        const sumType = (t: string) =>
          accts
            .filter((a) => a.account_type === t)
            .reduce((s, a) => s + a.balance, 0);
        const revenue = sumType("revenue");
        const expenses = sumType("expense");
        const assets = sumType("asset");
        return {
          total_assets: assets,
          total_liabilities: sumType("liability"),
          total_equity: sumType("equity"),
          total_revenue: revenue,
          total_expenses: expenses,
          net_profit: revenue - expenses,
          cash_position: accts
            .filter(
              (a) =>
                a.account_type === "asset" &&
                /cash|bank/i.test(a.name)
            )
            .reduce((s, a) => s + a.balance, 0),
        };
      },
      {
        total_assets: 0,
        total_liabilities: 0,
        total_equity: 0,
        total_revenue: 0,
        total_expenses: 0,
        net_profit: 0,
        cash_position: 0,
      }
    ),
};

// ===== Tools =====
export const tools = {
  users: () =>
    readCached<User[]>(
      "tools_users",
      () => sList<User>("app_users", [{ col: "id", asc: true }]),
      []
    ),
  createUser: (username: string, fullName: string, role: string) => {
    const row = { username, full_name: fullName, role, active: true };
    return write({ k: "insert", t: "app_users", row }, () =>
      sInsert("app_users", row), -1
    );
  },
  toggleUser: (userId: number) =>
    online(async () => {
      const { data, error } = await sb()
        .from("app_users")
        .select("active")
        .eq("id", userId)
        .single();
      if (error) throw error;
      await sUpdate("app_users", userId, {
        active: !(data as { active: boolean }).active,
      });
    }),
  settings: () =>
    readCached<Setting[]>(
      "tools_settings",
      async () => {
        const rows = await sList<Setting>("app_settings", [{ col: "key", asc: true }], "key,value", null, Infinity,
          // Document stores with their own loaders carry page artwork (letters were 6.8 MB);
          // pulling them on every settings read starved the cloud database.
          q => q.not("key", "in", `(${DOCUMENT_STORE_KEYS.join(",")})`));
        return rows.filter(row => !DOCUMENT_STORE_KEYS.includes(row.key));
      },
      [], ["app_settings"]
    ),
  setSetting: (key: string, value: string) =>
    online(async () => {
      const checkWorkspace = workspaceGuard();
      const { data, error } = await sb()
        .from("app_settings")
        .select("id")
        .eq("key", key)
        .maybeSingle();
      if (error) throw error;
      checkWorkspace();
      const row = data as { id?: number } | null;
      if (row?.id) await sUpdate("app_settings", row.id, { value });
      else await sInsert("app_settings", { key, value });
    }),
  auditLog: (limit = 200) =>
    online(async () => {
      const { data, error } = await sb()
        .from("audit_log")
        .select("*")
        .order("id", { ascending: false })
        .limit(limit);
      if (error) throw error;
      return (data ?? []) as AuditEntry[];
    }, false),
  logAction: (
    actor: string,
    action: string,
    entity: string,
    details: string | null
  ) => {
    const row = { actor, action, entity, details };
    return write({ k: "insert", t: "audit_log", row }, () =>
      sInsert("audit_log", row).then(() => undefined),
      undefined
    );
  },
};

// ===== CRM =====
const STAGE_PROB: Record<string, number> = {
  qualification: 20,
  proposal: 45,
  negotiation: 70,
  won: 100,
  lost: 0,
};

/** Resolve a deal's stored display name back to a customer row.
 *
 *  Deals were created with `company || name` as their only link, so match on
 *  either field. Returns null when nothing matches OR when several customers
 *  share the name — an ambiguous link is worse than none, because the wrong
 *  company would silently inherit the deal's value in every forecast. */
export function matchCustomerId(
  displayName: string | null | undefined,
  customers: Pick<CrmCustomer, "id" | "name" | "company">[]
): number | null {
  const key = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
  const target = key(displayName);
  if (!target) return null;
  const hits = customers.filter(
    (c) => key(c.company) === target || key(c.name) === target
  );
  return hits.length === 1 ? hits[0].id : null;
}

const CRM_TABLES = new Set(["crm_customers", "crm_people", "crm_leads", "crm_opportunities", "crm_tasks", "crm_notes", "crm_activities"]);

/** The new CRM editor needs acknowledged writes, including an error if RLS
 *  or a concurrent deletion means an update matched no row. */
export async function persistCrmRecord(table: string, patch: Record<string, unknown>, id?: number, expectedUpdatedAt?: string | null): Promise<number> {
  if (!CRM_TABLES.has(table)) throw new Error("Unsupported CRM object.");
  const result = await online(async () => {
    const row = clean(patch);
    delete row.id; delete row.user_id; delete row.org_id; delete row.created_at;
    row.updated_at = new Date().toISOString();
    if (id == null) return sInsert(table, row);
    let query = sb().from(table).update(row).eq("id", id);
    if (expectedUpdatedAt !== undefined) query = expectedUpdatedAt === null ? query.is("updated_at", null) : query.eq("updated_at", expectedUpdatedAt);
    const { data, error } = await query.select("id").single();
    if (expectedUpdatedAt !== undefined && (error?.code === "PGRST116" || (!error && !data))) throw new Error("Record changed or is unavailable. Refresh it before retrying.");
    if (error) throw error;
    if (!data) throw new Error("Record no longer exists or you do not have permission to edit it.");
    return Number(data.id);
  });
  markWrite();
  notifyDataChanged();
  return result;
}

export async function removeCrmRecord(table: string, id: number): Promise<void> {
  if (!CRM_TABLES.has(table)) throw new Error("Unsupported CRM object.");
  await online(async () => {
    if (isLocalMode()) {
      const { data, error } = await sb().from(table).select("id").eq("id", id).single();
      if (error || !data) throw new Error("Record no longer exists.");
      await sDelete(table, id);
    } else {
      const { data, error } = await sb().from(table).delete().eq("id", id).select("id").single();
      if (error) throw error;
      if (!data) throw new Error("Record no longer exists or you do not have permission to delete it.");
    }
  });
  markWrite();
  notifyDataChanged();
}

export async function importCrmRecords(table: string, rows: Record<string, unknown>[]): Promise<void> {
  if (!CRM_TABLES.has(table) || rows.length === 0 || rows.length > 500) throw new Error("Import between 1 and 500 CRM records at a time.");
  await online(async () => {
    const { error } = await sb().from(table).insert(rows.map((input) => {
      const row = clean(input);
      delete row.id; delete row.user_id; delete row.org_id;
      return row;
    }));
    if (error) throw error;
  });
  markWrite();
  notifyDataChanged();
}

const leadConversions = new Map<string, Promise<number>>();
async function convertLead(leadId: number): Promise<number> {
  const key = `${cacheIdentity}:${isLocalMode()}:${leadId}`;
  const running = leadConversions.get(key);
  if (running) return running;
  const run = online(async () => {
    if (!isLocalMode()) {
      const { data, error } = await sb().rpc("filey_convert_lead", { p_lead_id: leadId });
      if (error) throw error;
      return Number(data);
    }
    const checkWorkspace = workspaceGuard();
    sb(); // Preserve the device owner's sign-in gate before staging its records.
    const result = await withLocalTransaction(async client => {
      checkWorkspace();
      const { data, error } = await client.from("crm_leads").select("*").eq("id", leadId).single();
      if (error) throw error;
      checkWorkspace();
      const lead = data as Lead;
      if (lead.converted_deal_id) return lead.converted_deal_id;
      if (lead.status === "converted") throw new Error("This lead was already converted. Find its company and deal in CRM.");
      const companyId = await sInsert("crm_customers", { name: lead.name, company: lead.company || lead.name, email: lead.email || null, phone: lead.phone || null, segment: "Converted lead" }, client);
      const personId = await sInsert("crm_people", { company_id: companyId, name: lead.name, email: lead.email || null, phone: lead.phone || null, owner: lead.owner || null, is_primary: true }, client);
      const dealId = await sInsert("crm_opportunities", { title: `${lead.company || lead.name} — new opportunity`, customer_name: lead.company || lead.name, customer_id: companyId, person_id: personId, stage: "qualification", value: lead.est_value || 0, probability: 20, owner: lead.owner || null }, client);
      await sUpdate("crm_leads", leadId, { status: "converted", converted_company_id: companyId, converted_person_id: personId, converted_deal_id: dealId }, client);
      checkWorkspace();
      return dealId;
    });
    checkWorkspace();
    return result;
  });
  leadConversions.set(key, run);
  try { const id = await run; markWrite(); notifyDataChanged(); return id; }
  finally { leadConversions.delete(key); }
}

export const crm = {
  leads: () =>
    readCached<Lead[]>(
      "crm_leads",
      () => sList<Lead>("crm_leads", [{ col: "id", asc: false }]),
      []
    ),
  createLead: (input: Omit<Lead, "id" | "status" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_leads", row }, () =>
      sInsert("crm_leads", row), -1
    );
  },
  setLeadStatus: (leadId: number, status: string) =>
    write(
      { k: "update", t: "crm_leads", id: leadId, row: { status } },
      () => sUpdate("crm_leads", leadId, { status }),
      undefined
    ),
  deleteLead: (leadId: number) =>
    write({ k: "delete", t: "crm_leads", id: leadId }, () =>
      sDelete("crm_leads", leadId), undefined
    ),
  convertLead,
  customers: () =>
    readCached<CrmCustomer[]>(
      "crm_customers",
      () =>
        sList<CrmCustomer>("crm_customers", [{ col: "name", asc: true }]),
      [], ["crm_customers"]
    ),
  createCustomer: (input: Omit<CrmCustomer, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_customers", row }, () =>
      sInsert("crm_customers", row), -1
    );
  },
  /** Import path: every row in one write. See writeMany. */
  createCustomers: (inputs: Omit<CrmCustomer, "id" | "created_at">[]) => {
    const rows = inputs.map((i) => clean(i as Record<string, unknown>));
    return writeMany(
      rows.map((row) => ({ k: "insert" as const, t: "crm_customers", row })),
      () => sInsertMany("crm_customers", rows),
      []
    );
  },
  updateCustomer: (
    id: number,
    patch: Partial<Omit<CrmCustomer, "id" | "created_at">>
  ) => {
    const row = clean(patch as Record<string, unknown>);
    return write({ k: "update", t: "crm_customers", id, row }, () =>
      sUpdate("crm_customers", id, row), undefined
    );
  },
  deleteCustomer: (customerId: number) =>
    write({ k: "delete", t: "crm_customers", id: customerId }, () =>
      sDelete("crm_customers", customerId), undefined
    ),
  /** Fold a duplicate customer into the one being kept: every invoice, quote,
   *  order, deal, contact, note, advance and link moves over, blank fields on
   *  the kept record are filled from the duplicate, then the duplicate goes.
   *  Re-running after a cloud failure finishes the job: moved rows stay moved. */
  mergeCustomers: (keepId: number, dropId: number) =>
    online(async () => {
      if (!Number.isSafeInteger(keepId) || !Number.isSafeInteger(dropId) || keepId <= 0 || dropId <= 0 || keepId === dropId)
        throw new Error("Pick two different customers to merge.");
      const run = async (client: any) => {
        const read = async (id: number) => {
          const { data, error } = await client.from("crm_customers").select("*").eq("id", id).single();
          if (error || !data) throw new Error("Customer not found or access denied.");
          return data as Record<string, unknown>;
        };
        const keep = await read(keepId), drop = await read(dropId);
        const move = async (table: string, col: string, typeCol?: string, types?: string[]) => {
          let q = client.from(table).update({ [col]: keepId }).eq(col, dropId);
          if (typeCol) q = q.in(typeCol, types);
          const { error } = await q;
          if (error) throw new Error(`Could not move ${table.replace(/_/g, " ")}: ${error.message}`);
        };
        for (const t of ["invoice_docs", "quotations", "orders", "follow_ups", "crm_opportunities", "work_items"])
          await move(t, "customer_id");
        await move("crm_people", "company_id");
        await move("crm_leads", "converted_company_id");
        for (const t of ["crm_notes", "crm_tasks", "crm_activities"])
          await move(t, "target_id", "target_type", ["company", "customer"]);
        for (const t of ["email_messages", "call_logs"]) await move(t, "entity_id", "entity_type", ["customer"]);
        await move("advances", "party_id", "party_type", ["customer"]);
        await move("entity_links", "from_id", "from_type", ["customer"]);
        await move("entity_links", "to_id", "to_type", ["customer"]);
        const blank = (v: unknown) => v == null || (typeof v === "string" && !v.trim());
        const fill: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(drop))
          if (!["id", "user_id", "org_id", "created_at", "updated_at"].includes(k) && blank(keep[k]) && !blank(v)) fill[k] = v;
        if (Object.keys(fill).length) await sUpdate("crm_customers", keepId, fill, client);
        await sDelete("crm_customers", dropId, client);
        return { kept: keepId, filled: Object.keys(fill) };
      };
      return isLocalMode() ? withLocalTransaction(run) : run(sb());
    }),
  /** Addresses that must never receive a campaign. Read on every send. */
  optOuts: () =>
    readCached<EmailOptOut[]>(
      "email_optouts",
      () => sList<EmailOptOut>("email_optouts", [{ col: "id", asc: false }]),
      []
    ),
  /** The same list, for the send path. No cache and no empty fallback: a read
   *  that fails must not look like "nobody has unsubscribed", so the error
   *  travels and the campaign stops instead of mailing the whole opt-out list. */
  optOutsStrict: () =>
    sList<EmailOptOut>("email_optouts", [{ col: "id", asc: false }]),
  addOptOut: (email: string, reason: EmailOptOut["reason"] = "manual") => {
    const row = clean({ email: email.trim().toLowerCase(), reason });
    return write({ k: "insert", t: "email_optouts", row }, () =>
      sInsert("email_optouts", row), -1
    );
  },
  /** Only for an address added by mistake — an unsubscribe is not undoable by
   *  the business, and the UI does not offer it for those. */
  removeOptOut: (id: number) =>
    write({ k: "delete", t: "email_optouts", id }, () =>
      sDelete("email_optouts", id), undefined
    ),
  campaigns: () =>
    readCached<Campaign[]>(
      "campaigns",
      async () => {
        const rows = await sList<Record<string, unknown>>("campaigns", [
          { col: "id", asc: false },
        ]);
        // The local SQLite shim stores jsonb columns as TEXT, so both shapes
        // have to be tolerated on read.
        return rows.map((r) => ({
          ...(r as unknown as Campaign),
          audience: parseJsonCol(r.audience, {}),
          recipients: parseJsonCol(r.recipients, [] as CampaignRecipient[]),
        }));
      },
      []
    ),
  createCampaign: (input: {
    name: string;
    subject: string;
    body_html: string;
    audience: Campaign["audience"];
    recipients: CampaignRecipient[];
  }) => {
    const row = clean({
      name: input.name,
      subject: input.subject,
      body_html: input.body_html,
      status: "draft",
      audience: JSON.stringify(input.audience),
      recipients: JSON.stringify(input.recipients),
    });
    return write({ k: "insert", t: "campaigns", row }, () =>
      sInsert("campaigns", row), -1
    );
  },
  updateCampaign: (id: number, patch: Partial<Campaign>) => {
    const row = clean({
      ...patch,
      ...(patch.audience ? { audience: JSON.stringify(patch.audience) } : {}),
      ...(patch.recipients ? { recipients: JSON.stringify(patch.recipients) } : {}),
    } as Record<string, unknown>);
    return write({ k: "update", t: "campaigns", id, row }, () =>
      sUpdate("campaigns", id, row), undefined
    );
  },
  deleteCampaign: (id: number) =>
    write({ k: "delete", t: "campaigns", id }, () =>
      sDelete("campaigns", id), undefined
    ),
  opportunities: () =>
    readCached<Opportunity[]>(
      "crm_opps",
      () =>
        sList<Opportunity>("crm_opportunities", [
          { col: "id", asc: false },
        ]),
      []
    ),
  createOpportunity: (input: Omit<Opportunity, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_opportunities", row }, () =>
      sInsert("crm_opportunities", row), -1
    );
  },
  /**
   * Move a deal to another stage, closing the loop trycompai closes on every
   * deal: won/lost stamps closed_at + close_reason (both real columns since
   * 2026-07-26-crm-objects.sql), reopening clears them, and every move leaves a
   * kind:"stage_change" activity on the deal so the timeline answers "when did
   * this stall?" without guessing. `reason` is optional and free-text — the
   * win/loss report groups by exactly what was typed.
   */
  setOppStage: async (oppId: number, stage: string, opts?: { reason?: string }) => {
    const patch: Record<string, unknown> = {
      stage,
      probability: STAGE_PROB[stage] ?? 30,
    };
    // Read the current row first: only a move INTO a closing stage stamps the
    // close fields, and only a move OUT of one clears them.
    const { data } = await sb()
      .from("crm_opportunities")
      .select("stage,title")
      .eq("id", oppId)
      .maybeSingle();
    const from = ((data as { stage?: string } | null)?.stage ?? "").toLowerCase();
    const title =
      (data as { title?: string } | null)?.title || "Untitled deal";
    if (!from)
      throw new Error(`Deal ${oppId} not found — it may have been deleted.`);

    const target = stage.toLowerCase();
    if (["won", "lost"].includes(target)) {
      patch.closed_at = new Date().toISOString();
      // Only sent when given — re-closing without a reason must not wipe one.
      const reason = opts?.reason?.trim();
      if (reason) patch.close_reason = reason;
    } else if (["won", "lost"].includes(from)) {
      patch.closed_at = null;
      patch.close_reason = null;
    }

    await write(
      { k: "update", t: "crm_opportunities", id: oppId, row: patch },
      () => sUpdate("crm_opportunities", oppId, patch as never),
      undefined
    );

    // Best-effort trail: a failed activity insert must never roll back the
    // stage move itself.
    if (target !== from) {
      try {
        await crm.createActivity({
          kind: "stage_change",
          subject:
            `${title}: ${from || "new"} → ${target}` +
            (opts?.reason?.trim() ? ` (${opts.reason.trim()})` : ""),
          target_type: "deal",
          target_id: oppId,
        } as Omit<Activity, "id" | "done" | "created_at">);
      } catch {
        /* trail is advisory */
      }
    }
  },
  deleteOpportunity: (oppId: number) =>
    write({ k: "delete", t: "crm_opportunities", id: oppId }, () =>
      sDelete("crm_opportunities", oppId), undefined
    ),
  activities: () =>
    readCached<Activity[]>(
      "crm_activities",
      () =>
        sList<Activity>("crm_activities", [
          { col: "done", asc: true },
          { col: "due_date", asc: true },
          { col: "id", asc: false },
        ]),
      []
    ),
  createActivity: (input: Omit<Activity, "id" | "done" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_activities", row }, () =>
      sInsert("crm_activities", row), -1
    );
  },
  toggleActivity: (activityId: number) =>
    online(async () => {
      const { data, error } = await sb()
        .from("crm_activities")
        .select("done")
        .eq("id", activityId)
        .single();
      if (error) throw error;
      await sUpdate("crm_activities", activityId, {
        done: !(data as { done: boolean }).done,
      });
    }),
  summary: () =>
    readCached<CrmSummary>(
      "crm_summary",
      async () => {
        const [leads, opps, acts] = await Promise.all([
          sList<Lead>("crm_leads"),
          sList<Opportunity>("crm_opportunities"),
          sList<Activity>("crm_activities"),
        ]);
        const converted = leads.filter(
          (l) => l.status === "converted"
        ).length;
        return {
          open_leads: leads.filter(
            (l) => !["converted", "lost"].includes(l.status)
          ).length,
          pipeline_value: opps
            .filter((o) => !["won", "lost"].includes(o.stage))
            .reduce((s, o) => s + o.value, 0),
          won_value: opps
            .filter((o) => o.stage === "won")
            .reduce((s, o) => s + o.value, 0),
          conversion_rate: leads.length
            ? (converted / leads.length) * 100
            : 0,
          activities_due: acts.filter((a) => !a.done).length,
        };
      },
      {
        open_leads: 0,
        pipeline_value: 0,
        won_value: 0,
        conversion_rate: 0,
        activities_due: 0,
      }
    ),

  // ---------- people (contacts at a company) ----------
  people: () =>
    readCached<Person[]>(
      "crm_people",
      () => sList<Person>("crm_people", [{ col: "name", asc: true }]),
      []
    ),
  createPerson: (input: Omit<Person, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_people", row }, () =>
      sInsert("crm_people", row), -1
    );
  },
  updatePerson: (personId: number, patch: Partial<Person>) => {
    const row = clean(patch as Record<string, unknown>);
    return write(
      { k: "update", t: "crm_people", id: personId, row },
      () => sUpdate("crm_people", personId, row),
      undefined
    );
  },
  deletePerson: (personId: number) =>
    write({ k: "delete", t: "crm_people", id: personId }, () =>
      sDelete("crm_people", personId), undefined
    ),

  // ---------- notes (attach to any record) ----------
  notes: () =>
    readCached<CrmNote[]>(
      "crm_notes",
      () => sList<CrmNote>("crm_notes", [{ col: "id", asc: false }]),
      []
    ),
  addNote: (input: Omit<CrmNote, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "crm_notes", row }, () =>
      sInsert("crm_notes", row), -1
    );
  },
  updateNote: (noteId: number, patch: Partial<CrmNote>) => {
    const row = clean(patch as Record<string, unknown>);
    return write(
      { k: "update", t: "crm_notes", id: noteId, row },
      () => sUpdate("crm_notes", noteId, row),
      undefined
    );
  },
  deleteNote: (noteId: number) =>
    write({ k: "delete", t: "crm_notes", id: noteId }, () =>
      sDelete("crm_notes", noteId), undefined
    ),

  // ---------- tasks ----------
  tasks: () =>
    readCached<CrmTask[]>(
      "crm_tasks",
      () => sList<CrmTask>("crm_tasks", [{ col: "id", asc: false }]),
      []
    ),
  addTask: (input: Omit<CrmTask, "id" | "created_at" | "status"> & { status?: string }) => {
    const row = clean({ status: "open", ...input } as Record<string, unknown>);
    return write({ k: "insert", t: "crm_tasks", row }, () =>
      sInsert("crm_tasks", row), -1
    );
  },
  updateTask: (taskId: number, patch: Partial<CrmTask>) => {
    const row = clean(patch as Record<string, unknown>);
    return write(
      { k: "update", t: "crm_tasks", id: taskId, row },
      () => sUpdate("crm_tasks", taskId, row),
      undefined
    );
  },
  /** Flip a task between done and open, stamping completed_at to match. */
  setTaskDone: (taskId: number, done: boolean) => {
    const row = {
      status: done ? "done" : "open",
      completed_at: done ? new Date().toISOString() : null,
    };
    return write(
      { k: "update", t: "crm_tasks", id: taskId, row },
      () => sUpdate("crm_tasks", taskId, row),
      undefined
    );
  },
  deleteTask: (taskId: number) =>
    write({ k: "delete", t: "crm_tasks", id: taskId }, () =>
      sDelete("crm_tasks", taskId), undefined
    ),

  /** Link deals to companies and promote merged contact names to real people.
   *  Mirrors the backfill in supabase/2026-07-26-crm-objects.sql for local
   *  mode, where that SQL never runs. Idempotent — only touches rows that are
   *  still unlinked, so it is safe to call on every load. */
  backfillLinks: () =>
    online(async () => {
      const [customers, opps, people] = await Promise.all([
        sList<CrmCustomer>("crm_customers"),
        sList<Opportunity>("crm_opportunities"),
        sList<Person>("crm_people"),
      ]);

      let linked = 0;
      for (const o of opps) {
        if (o.customer_id != null) continue;
        const id = matchCustomerId(o.customer_name, customers);
        if (id == null) continue;
        await sUpdate("crm_opportunities", o.id, { customer_id: id });
        linked++;
      }

      let promoted = 0;
      for (const c of customers) {
        const name = (c.name ?? "").trim();
        const company = (c.company ?? "").trim();
        if (!name || !company) continue;
        if (name.toLowerCase() === company.toLowerCase()) continue;
        const exists = people.some(
          (p) =>
            p.company_id === c.id &&
            (p.name ?? "").trim().toLowerCase() === name.toLowerCase()
        );
        if (exists) continue;
        await sInsert("crm_people", {
          company_id: c.id,
          name,
          email: c.email ?? null,
          phone: c.phone ?? null,
          phone_e164: c.phone_e164 ?? null,
          is_primary: true,
        });
        promoted++;
      }
      return { linked, promoted };
    }),
};

// ===== Follow-ups / reminders =====
export type FollowUpRepeat = "none" | "daily" | "weekly" | "monthly";

export interface FollowUp {
  id: number;
  customer_id?: number | null;
  /** Set when the reminder is about a supplier instead of a customer — the two
   *  are mutually exclusive, and the Follow-ups page splits its sections on
   *  this. Unlinked reminders (neither id) count as customer-side. */
  supplier_id?: number | null;
  /** Display name of whichever party the row points at, customer or supplier. */
  customer_name?: string;
  title: string;
  due_date: string; // YYYY-MM-DD
  done: boolean;
  /** Recurrence — completing a repeating item spawns the next occurrence. */
  repeat?: FollowUpRepeat;
  created_at: string;
}

/** Next due date for a repeating follow-up (date-only math, UTC — no TZ drift). */
export function nextFollowUpDate(due: string, repeat: FollowUpRepeat): string {
  const [y, m, d] = due.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (repeat === "daily") dt.setUTCDate(dt.getUTCDate() + 1);
  else if (repeat === "weekly") dt.setUTCDate(dt.getUTCDate() + 7);
  else {
    // Monthly clamps to the target month's length (Jan 31 → Feb 28/29).
    const day = dt.getUTCDate();
    dt.setUTCDate(1);
    dt.setUTCMonth(dt.getUTCMonth() + 1);
    const max = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    dt.setUTCDate(Math.min(day, max));
  }
  return dt.toISOString().slice(0, 10);
}

const todayISO = () => todayYmd();

export const followups = {
  list: (customerId?: number) =>
    readCached<FollowUp[]>(
      customerId != null ? `follow_ups:${customerId}` : "follow_ups",
      async () => {
        let q = sb().from("follow_ups").select("*");
        if (customerId != null) q = q.eq("customer_id", customerId);
        const { data, error } = await q
          .order("done", { ascending: true })
          .order("due_date", { ascending: true });
        if (error) throw error;
        return (data ?? []) as FollowUp[];
      },
      []
    ),
  /** Open (not done) items due today or overdue — used for reminders. */
  due: async (): Promise<FollowUp[]> => {
    if (!isConfigured) return [];
    const { data } = await sb()
      .from("follow_ups")
      .select("*")
      .eq("done", false)
      .lte("due_date", todayISO())
      .order("due_date", { ascending: true });
    return (data ?? []) as FollowUp[];
  },
  create: (input: {
    title: string;
    due_date: string;
    customer_id?: number | null;
    supplier_id?: number | null;
    customer_name?: string;
    repeat?: FollowUpRepeat;
  }) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "follow_ups", row }, () =>
      sInsert("follow_ups", row), -1
    );
  },
  /** Mark done; a repeating item also spawns its next occurrence. */
  complete: async (f: FollowUp): Promise<void> => {
    await followups.update(f.id, { done: true });
    if (f.repeat && f.repeat !== "none")
      await followups.create({
        title: f.title,
        due_date: nextFollowUpDate(f.due_date, f.repeat),
        customer_id: f.customer_id ?? null,
        customer_name: f.customer_name || "",
        repeat: f.repeat,
      });
  },
  update: (id: number, patch: Partial<FollowUp>) => {
    const row = clean(patch as Record<string, unknown>);
    return write({ k: "update", t: "follow_ups", id, row }, () =>
      sUpdate("follow_ups", id, row), undefined
    );
  },
  remove: (id: number) =>
    write({ k: "delete", t: "follow_ups", id }, () =>
      sDelete("follow_ups", id), undefined
    ),
};

// ===== Billing / Invoicing =====
function docTotal(
  d: {
    invoice_type_code?: string;
    tax_rate: number;
    discount: number;
    unit_price_formula?: { a: string; b?: string } | null;
    round_off?: boolean | null;
  },
  items: {
    qty: number;
    unit_price: number;
    custom?: Record<string, string> | null;
  }[]
) {
  return (isCreditNote(d.invoice_type_code) ? -1 : 1) * applyRoundOff(
    lineAwareTotals(
      docLineItems(items) as any,
      d.discount,
      d.tax_rate,
      d.unit_price_formula
    ),
    !!d.round_off
  ).total;
}

function docLineItems(
  items: { qty: number; unit_price: number; custom?: Record<string, string> | null }[]
) {
  return items.map((it) => {
    const { calcMode, amount, itemFormula, discount, tax } = splitItemMeta(it.custom);
    return { ...it, calcMode, amount, itemFormula, discount, tax };
  });
}

/** Net (ex-VAT, after discount), VAT amount and gross — used to split the ledger
 *  so revenue/inventory exclude VAT and the tax sits in its own account.
 *  Line-aware (per-line discount/tax from item meta) + round-off: the signed
 *  rounding adjustment lands in `net` so net + tax always equals gross. */
function docTotals(
  d: {
    tax_rate: number;
    discount: number;
    unit_price_formula?: { a: string; b?: string } | null;
    round_off?: boolean | null;
  },
  items: { qty: number; unit_price: number; custom?: Record<string, string> | null }[]
) {
  const t = applyRoundOff(
    lineAwareTotals(docLineItems(items) as any, d.discount, d.tax_rate, d.unit_price_formula),
    !!d.round_off
  );
  return { net: Math.round((t.total - t.tax) * 100) / 100, tax: t.tax, total: t.total };
}

/** Generic account lookup / auto-create. */
async function findOrCreateAccount(
  type: string,
  code: string,
  name: string,
  pattern: RegExp,
  client: any = null
): Promise<number> {
  const { data, error } = await (client ?? sb())
    .from("accounts")
    .select("id,name,user_id,org_id")
    .eq("account_type", type);
  if (error) throw error;
  const list = (data as { id: number; name: string }[] | null) ?? [];
  // Match by name pattern only — no "first account of this type" fallback. That
  // fallback let e.g. the AP lookup grab an "Output VAT" liability (and vice
  // versa); a dedicated account is created instead when nothing matches.
  const acct = list.find((a) => pattern.test(a.name) && (!isLocalMode() || localRowOwnedByActor(a)));
  if (acct) return acct.id;
  return sInsert("accounts", { code, name, account_type: type, balance: 0 }, client);
}

async function findOrCreateOutputVatAccount(client: any = null): Promise<number> {
  // Named without "Payable" so the AP pattern can't claim it.
  return findOrCreateAccount("liability", "2100", "Output VAT", /output vat|vat on sales|sales vat/i, client);
}
async function findOrCreateInputVatAccount(client: any = null): Promise<number> {
  return findOrCreateAccount(
    "asset",
    "1250",
    "Input VAT",
    /input vat|vat on purchases|purchase vat|vat recoverable/i, client
  );
}

async function findOrCreateSalesAccount(client: any = null): Promise<number> {
  return findOrCreateAccount("revenue", "4000", "Sales Revenue", /sales|revenue|income/i, client);
}
async function findOrCreateArAccount(client: any = null): Promise<number> {
  return findOrCreateAccount(
    "asset",
    "1200",
    "Accounts Receivable",
    /\b(receivable|debtors|ar)\b/i, client
  );
}
async function findOrCreateCashAccount(client: any = null): Promise<number> {
  return findOrCreateAccount(
    "asset",
    "1000",
    "Cash & Bank",
    /cash|bank/i, client
  );
}

/** Where the difference goes when a foreign invoice settles at a rate other
 *  than the one it was raised at. Held as an expense account carrying both
 *  directions: a loss adds to it, a gain nets against it. Only ever created
 *  when a difference actually arises, so a business billing in pegged dollars
 *  never sees it. */
async function findOrCreateFxAccount(client: any = null): Promise<number> {
  return findOrCreateAccount(
    "expense",
    "5900",
    "Foreign Exchange Gain/Loss",
    /foreign exchange|fx gain|exchange (gain|loss)/i, client
  );
}

async function findOrCreateExpenseAccount(client: any = null): Promise<number> {
  return findOrCreateAccount("expense", "5000", "Operating Expenses", /operating|expense|general/i, client);
}

async function findOrCreatePayrollAccount(client: any = null): Promise<number> {
  return findOrCreateAccount("expense", "5200", "Salaries & Wages", /\b(salar(?:y|ies)|payroll|wages?)\b/i, client);
}

/** The signed change a posting makes to an account's (natural-positive) balance.
 *  Assets & expenses grow on a debit; liabilities, revenue & equity grow on a
 *  credit. Every ledger posting and reversal goes through this so balances stay
 *  consistent with how the Reports page sums them by type. */
function ledgerDelta(type: string, txnType: string, amount: number): number {
  const debitPositive = type === "asset" || type === "expense";
  const increases = debitPositive ? txnType === "debit" : txnType === "credit";
  return increases ? amount : -amount;
}

/** Reverse every accounting transaction linked to an invoice/PO and restore the
 *  account balances. Type-aware, so it exactly undoes each posting (an earlier
 *  fixed-sign version double-counted asset/expense legs). Used before re-posting
 *  or when a document is reverted to draft / deleted. */
type InvoiceTxn = {
  id: number; account_id: number | null; txn_type: string; amount: number | string;
  invoice_id?: number | null; source?: string | null; ref?: string | null;
  description?: string; txn_date?: string;
};

async function reverseTransactions(txns: InvoiceTxn[], client: any = null): Promise<void> {
  if (!txns.length) return;
  const accts = await sList<Account>("accounts", undefined, "*", client);
  const typeById = new Map(accts.map((a) => [a.id, a.account_type]));
  for (const t of txns) {
    const delta = t.account_id
      ? -ledgerDelta(typeById.get(t.account_id) ?? "asset", t.txn_type, Number(t.amount))
      : 0;
    if (t.account_id) {
      await adjustAccountBalance(t.account_id, delta, client);
    }
    try {
      await sDelete("transactions", t.id, client);
    } catch (error) {
      if (t.account_id) await adjustAccountBalance(t.account_id, -delta, client);
      throw error;
    }
  }
}

async function reverseInvoiceTransactions(
  invoiceId: number | undefined,
  ref: string,
  includePayments = false,
  client: any = null,
): Promise<number> {
  // Match by BOTH keys. Postings made before invoice_id was tracked carry only
  // a ref; reversing by either key keeps re-finalize from leaving orphan rows
  // that pile up (the "8 invoices → 15 entries" bug). Dedup by row id so a row
  // matched on both keys isn't reversed twice.
  const rows = new Map<number, InvoiceTxn>();
  const db = client ?? sb();
  const byRef = await db.from("transactions").select("*").eq("ref", ref);
  if (byRef.error) throw byRef.error;
  for (const t of (byRef.data ?? []) as InvoiceTxn[]) {
    if (!t.invoice_id || t.invoice_id === invoiceId) rows.set(t.id, t);
  }
  if (invoiceId) {
    const byId = await db
      .from("transactions")
      .select("*")
      .eq("invoice_id", invoiceId);
    if (byId.error) throw byId.error;
    for (const t of (byId.data ?? []) as InvoiceTxn[]) rows.set(t.id, t);
  }
  if ([...rows.values()].some(row => !row.invoice_id && row.ref === ref) && invoiceId && (await sList<any>("invoice_docs", undefined, "*", client)).filter(row => `${row.doc_type === "purchase" ? "Bill" : "Invoice"} ${row.number}` === ref).length > 1) throw new Error("Historic document references overlap. Reconcile the ledger before changing this document.");
  const txns = [...rows.values()].filter((t) => includePayments ||
    (t.source !== "payment" && !/ Payment(?: #\d+)?$/.test(t.ref ?? "")));
  await reverseTransactions(txns, client);
  return txns.length;
}

/** Undo a document's Inventory (and, for sales, Orders) footprint. A sales
 *  invoice decremented stock (restore by +qty) and has a linked SO; a purchase
 *  invoice incremented stock (restore by -qty) and has no order. */
async function reverseInvoiceOrderAndStock(
  number: string, items: { product_id?: number; qty: number; unit_price: number }[],
  isPurchase = false, client: any = null, invoiceId?: number,
) {
  const ref = `${isPurchase ? "Bill" : "Invoice"} ${number}`;
  const docs = await sList<any>("invoice_docs", undefined, "*", client);
  const legacyAmbiguous = docs.filter(row => `${row.doc_type === "purchase" ? "Bill" : "Invoice"} ${row.number}` === ref).length > 1;
  const stock = await client.from("stock_movements").select("*"); if (stock.error) throw stock.error;
  const all: any[] = stock.data || [];
  let movements = all.filter(row => row.workflow_kind === "invoice" && Number(row.workflow_id) === invoiceId);
  if (!movements.length) {
    movements = all.filter(row => !row.workflow_kind && row.ref === ref);
    if (movements.length && legacyAmbiguous) throw new Error("Historic document references overlap. Reconcile stock before changing this document.");
  }
  if (!isPurchase) {
    const orders = await sList<any>("orders", undefined, "*", client);
    for (const order of orders.filter(row => Number(row.invoice_id) === invoiceId || (!row.invoice_id && row.order_number === `SO-${number}`))) {
      if (!order.invoice_id && (legacyAmbiguous || (await sChildren<any>("order_items", "order_id", order.id, undefined, client)).length))
        throw new Error("The historic order cannot be safely attributed to this invoice. Reconcile the link first.");
      await sDelete("orders", order.id, client);
    }
  }
  const net = new Map<number, number>();
  for (const m of movements) net.set(Number(m.product_id), (net.get(Number(m.product_id)) || 0) + Number(m.qty));
  if (!movements.length) for (const item of items) if (item.product_id) net.set(item.product_id, (net.get(item.product_id) || 0) + Math.abs(Number(item.qty)) * (isPurchase ? 1 : -1));
  for (const [productId, qty] of net) if (qty) {
    if (isPurchase && qty > 0) await restoreLocalReceiptCost("invoice", Number(invoiceId), productId, all, client);
    await adjustProductStock(productId, -qty, { type: isPurchase ? "purchase" : "sale", ref,
      workflow_kind: "invoice", workflow_id: invoiceId, note: "Posting reversed" }, client);
  }
}

/** Mirror a finalized invoice into Orders, Inventory and Accounting.
 *  Reverses any previous posting first, so re-finalizing or editing an already
 *  posted invoice keeps the three modules in sync. */
/**
 * Statuses that mean "this invoice is live and belongs in Orders, Inventory and
 * the ledger". Only "draft" is unposted. Testing for "sent" alone meant that
 * collecting payment — which moves the invoice to "paid" — reversed the very
 * postings the sale had created, emptying the books for work already invoiced.
 */
export const isPostedStatus = isPostedInvoiceStatus;

async function propagateInvoice(
  doc: Record<string, unknown>,
  items: {
    product_id?: number;
    qty: number;
    unit_price: number;
    // Carries per-line meta (calc mode, manual amount, formula, per-line
    // tax/discount) so the linked order total matches the invoice exactly.
    custom?: Record<string, string> | null;
  }[],
  client: any = null,
) {
  try {
    const id = Number(doc.id ?? 0);
    const number = String(doc.number ?? "").trim();
    if (!number) return;
    const isPurchase = doc.doc_type === "purchase";
    const ref = `${isPurchase ? "Bill" : "Invoice"} ${number}`;
    const source = isPurchase ? "purchase_invoice" : "invoice";

    // 1) Reverse any previous posting for this document. Only touch stock/orders
    //    if a prior posting actually existed (else first finalize would net to 0).
    const prior = await reverseInvoiceTransactions(id || undefined, ref, false, client);
    if (prior > 0) await reverseInvoiceOrderAndStock(number, isCreditNote(String(doc.invoice_type_code ?? "")) ? [] : items, isPurchase, client, id);

    const { tax: taxDoc, total: totalDoc } = docTotals(
      {
        tax_rate: Number(doc.tax_rate ?? 0),
        discount: Number(doc.discount ?? 0),
        // Both of these were missing, so the ledger recomputed the document from
        // a different formula than the document itself uses: round-off left the
        // posted total up to 0.50 away from the printed one (AR never cleared,
        // because payments settle against the rounded figure), and a doc-level
        // unit-price formula was ignored entirely in favour of qty × price.
        unit_price_formula:
          (doc.unit_price_formula as { a: string; b?: string } | null) ?? null,
        round_off: !!doc.round_off,
      },
      items
    );
    // The ledger is kept in ONE currency. A document written in dollars must be
    // posted at its dirham value or the trial balance stops balancing against
    // reality, the P&L reports dollars as dirhams, and the VAT return — which
    // is derived from the tax accounts — under-reports by the exchange rate.
    // The document's own frozen rate is the one that applied on the date of
    // supply, which is what the FTA asks for.
    const ledgerRates = await getExchangeRates().catch(() => ({}));
    if (unratedCurrency(doc.currency as string, doc.fx_rate as number, ledgerRates)) throw new Error("Set a valid exchange rate before posting this currency.");
    const toBase = (v: number) =>
      r2(docAmountInAed(v, doc.currency as string, doc.fx_rate as number, ledgerRates));
    const tax = toBase(taxDoc);
    const total = toBase(totalDoc);
    const net = r2(total - tax);
    const txnDate = (doc.issue_date as string) || todayYmd();

    if (isCreditNote(String(doc.invoice_type_code ?? ""))) {
      if (isPurchase) throw new Error("Supplier credit notes need the supplier credit workflow.");
      // Credit notes reverse the financial amount. Physical returns need an
      // explicit stock adjustment; a price correction must never add inventory.
      const postings = [
        { account: await findOrCreateSalesAccount(client), kind: "revenue", side: "debit", amount: net, label: "Sales credit" },
        { account: await findOrCreateArAccount(client), kind: "asset", side: "credit", amount: total, label: "Customer credit" },
      ];
      if (tax > 0) postings.push({ account: await findOrCreateOutputVatAccount(client), kind: "liability", side: "debit", amount: tax, label: "VAT credit" });
      for (const posting of postings) {
        if (posting.amount <= 0) continue;
        await sInsert("transactions", { account_id: posting.account, txn_type: posting.side,
          amount: posting.amount, description: `${ref} — ${posting.label}`, ref, source,
          invoice_id: id || null, txn_date: txnDate }, client);
        await adjustAccountBalance(posting.account, ledgerDelta(posting.kind, posting.side, posting.amount), client);
      }
      return;
    }

    if (isPurchase) {
      // Purchase invoice (supplier bill): stock IN, debit Purchases, credit AP.
      // products.cost_price is held in the base currency, so a bill in USD has
      // to be converted before it touches the moving average — otherwise a
      // $10 part is booked as costing 10 dirhams and every margin, COGS figure
      // and stock valuation downstream is wrong by the exchange rate.
      for (const it of items) {
        if (!it.product_id || !it.qty) continue;
        const qty = Math.abs(Number(it.qty));
        // Moving average first — needs the pre-receipt on-hand quantity.
        const costBefore = await applyMovingAverageCost(it.product_id, qty, toBase(Number(it.unit_price) || 0), client);
        await adjustProductStock(it.product_id, qty, { type: "purchase", ref, workflow_kind: "invoice", workflow_id: id, cost_before: costBefore }, client);
      }
      if (total > 0) {
        const inventoryId = await findOrCreateInventoryAccount(client);
        const apId = await findOrCreateApAccount(client);
        // debit Inventory (net, ex-VAT)
        if (inventoryId > 0) {
          await sInsert("transactions", {
            account_id: inventoryId,
            txn_type: "debit",
            amount: net,
            description: `${ref} — Inventory`,
            ref,
            source,
            invoice_id: id || null,
            txn_date: txnDate,
          }, client);
          await adjustAccountBalance(inventoryId, ledgerDelta("asset", "debit", net), client);
        }
        // debit Input VAT (recoverable) for the tax portion
        if (tax > 0) {
          const vatId = await findOrCreateInputVatAccount(client);
          if (vatId > 0) {
            await sInsert("transactions", {
              account_id: vatId,
              txn_type: "debit",
              amount: tax,
              description: `${ref} — Input VAT`,
              ref,
              source,
              invoice_id: id || null,
              txn_date: txnDate,
            }, client);
            await adjustAccountBalance(vatId, ledgerDelta("asset", "debit", tax), client);
          }
        }
        // credit Accounts Payable (gross — what we owe the supplier)
        if (apId > 0) {
          await sInsert("transactions", {
            account_id: apId,
            txn_type: "credit",
            amount: total,
            description: `${ref} — Accounts Payable`,
            ref,
            source,
            invoice_id: id || null,
            txn_date: txnDate,
          }, client);
          await adjustAccountBalance(apId, ledgerDelta("liability", "credit", total), client);
        }
      }
      return;
    }

    // Sales invoice: linked sales order + stock OUT + debit AR / credit Sales.
    await sInsert("orders", {
      order_number: `SO-${number}`,
      customer_name: doc.customer_name ?? "—",
      customer_id: (doc.customer_id as number | undefined) ?? null,
      status: "completed", invoice_id: id || null,
      total,
    }, client);
    for (const it of items) {
      if (!it.product_id || !it.qty) continue;
      await adjustProductStock(it.product_id, -Math.abs(Number(it.qty)), {
        type: "sale",
        ref, workflow_kind: "invoice", workflow_id: id,
      }, client);
    }
    // COGS: relieve Inventory at cost and book the cost of the sale. Only
    // product-linked lines have a cost; free-text lines are skipped. Tagged with
    // this invoice's ref/id so it reverses with the rest on revert.
    {
      const products = await sList<Product>("products", undefined, "*", client);
      const costById = new Map(products.map((p) => [p.id, Number(p.cost_price) || 0]));
      let cogs = 0;
      for (const it of items) {
        if (!it.product_id || !it.qty) continue;
        cogs += (costById.get(it.product_id) ?? 0) * Math.abs(Number(it.qty));
      }
      cogs = Math.round(cogs * 100) / 100;
      if (cogs > 0) {
        const cogsId = await findOrCreateCogsAccount(client);
        const invId = await findOrCreateInventoryAccount(client);
        if (cogsId > 0) {
          await sInsert("transactions", {
            account_id: cogsId,
            txn_type: "debit",
            amount: cogs,
            description: `${ref} — Cost of Goods Sold`,
            ref,
            source,
            invoice_id: id || null,
            txn_date: txnDate,
          }, client);
          await adjustAccountBalance(cogsId, ledgerDelta("expense", "debit", cogs), client);
        }
        if (invId > 0) {
          await sInsert("transactions", {
            account_id: invId,
            txn_type: "credit",
            amount: cogs,
            description: `${ref} — Inventory (COGS)`,
            ref,
            source,
            invoice_id: id || null,
            txn_date: txnDate,
          }, client);
          await adjustAccountBalance(invId, ledgerDelta("asset", "credit", cogs), client);
        }
      }
    }
    if (total > 0) {
      const revenueId = await findOrCreateSalesAccount(client);
      const arId = await findOrCreateArAccount(client);
      // credit Sales Revenue (net, ex-VAT)
      if (revenueId > 0) {
        await sInsert("transactions", {
          account_id: revenueId,
          txn_type: "credit",
          amount: net,
          description: `${ref} — Sales Revenue`,
          ref,
          source,
          invoice_id: id || null,
          txn_date: txnDate,
        }, client);
        await adjustAccountBalance(revenueId, ledgerDelta("revenue", "credit", net), client);
      }
      // credit Output VAT (liability owed to the tax authority)
      if (tax > 0) {
        const vatId = await findOrCreateOutputVatAccount(client);
        if (vatId > 0) {
          await sInsert("transactions", {
            account_id: vatId,
            txn_type: "credit",
            amount: tax,
            description: `${ref} — Output VAT`,
            ref,
            source,
            invoice_id: id || null,
            txn_date: txnDate,
          }, client);
          await adjustAccountBalance(vatId, ledgerDelta("liability", "credit", tax), client);
        }
      }
      // debit Accounts Receivable (gross — what the customer owes)
      if (arId > 0) {
        await sInsert("transactions", {
          account_id: arId,
          txn_type: "debit",
          amount: total,
          description: `${ref} — Accounts Receivable`,
          ref,
          source,
          invoice_id: id || null,
          txn_date: txnDate,
        }, client);
        await adjustAccountBalance(arId, ledgerDelta("asset", "debit", total), client);
      }
    }
  } catch (e) {
    console.error("Invoice propagation failed:", e);
    throw e;
  }
}

/** Remove an invoice's footprint from Orders, Inventory and Accounting. */
async function unpropagateInvoice(
  doc: Record<string, unknown>,
  items: { product_id?: number; qty: number; unit_price: number }[],
  client: any = null,
) {
  try {
    const id = Number(doc.id ?? 0);
    const number = String(doc.number ?? "").trim();
    if (!number) return;
    const isPurchase = doc.doc_type === "purchase";
    const ref = `${isPurchase ? "Bill" : "Invoice"} ${number}`;
    const prior = await reverseInvoiceTransactions(id || undefined, ref, false, client);
    if (prior > 0 || isPostedStatus(doc.status)) await reverseInvoiceOrderAndStock(number, isCreditNote(String(doc.invoice_type_code ?? "")) ? [] : items, isPurchase, client, id);
  } catch (e) {
    console.error("Invoice unpropagation failed:", e);
    throw e;
  }
}

async function findOrCreateApAccount(client: any = null): Promise<number> {
  return findOrCreateAccount(
    "liability",
    "2000",
    "Accounts Payable",
    /\b(payable|creditors|ap)\b/i, client
  );
}
/** Inventory as a balance-sheet asset — stock you've bought to resell. The cost
 *  sits here until the goods are sold (then it becomes COGS). */
async function findOrCreateInventoryAccount(client: any = null): Promise<number> {
  return findOrCreateAccount("asset", "1300", "Inventory", /inventory|stock/i, client);
}
async function findOrCreateCogsAccount(client: any = null): Promise<number> {
  return findOrCreateAccount("expense", "5050", "Cost of Goods Sold", /cost of goods|cogs/i, client);
}

function purchaseTotals(doc: Pick<PurchaseOrder, "discount" | "tax_rate" | "unit_price_formula">, items: PoItem[]) {
  return lineAwareTotals(items.map(it => ({
    ...splitItemMeta(it.custom), description: it.description,
    qty: Number(it.quantity), unit_price: Number(it.unit_cost),
  })), Number(doc.discount ?? 0), Number(doc.tax_rate ?? 0), doc.unit_price_formula);
}

/** Recalculate from saved lines: older PO totals sometimes excluded VAT.
 * This keeps Inventory net, Input VAT separate and Accounts Payable gross. */
async function propagatePurchase(doc: Record<string, unknown>, client: any = null) {
  try {
    const number = String(doc.po_number ?? "").trim();
    if (!number) return;
    const ref = `PO ${number}`;
    const items = await sChildren<PoItem>("purchase_order_items", "po_id", Number(doc.id), undefined, client);
    const totals = purchaseTotals(doc as unknown as PurchaseOrder, items);
    const rates = await getExchangeRates().catch(() => ({}));
    const toBase = (value: number) => r2(docAmountInAed(value, doc.currency as string, doc.fx_rate as number, rates));
    const gross = toBase(totals.total);
    const tax = toBase(totals.tax);
    const net = r2(gross - tax);
    await reversePurchaseTransactions(Number(doc.id), ref, client);
    if (gross <= 0) return;
    const txnDate =
      (doc.order_date as string) || todayYmd();
    const inventoryId = await findOrCreateInventoryAccount(client);
    const apId = await findOrCreateApAccount(client);
    // debit Inventory (net, ex-VAT)
    if (inventoryId > 0) {
      await sInsert("transactions", {
        account_id: inventoryId,
        txn_type: "debit",
        amount: net,
        description: `${ref} — Inventory`,
        ref,
        source: "purchase", po_id: Number(doc.id),
        txn_date: txnDate,
      }, client);
      await adjustAccountBalance(inventoryId, ledgerDelta("asset", "debit", net), client);
    }
    // debit Input VAT (recoverable) for the tax portion
    if (tax > 0) {
      const vatId = await findOrCreateInputVatAccount(client);
      if (vatId > 0) {
        await sInsert("transactions", {
          account_id: vatId,
          txn_type: "debit",
          amount: tax,
          description: `${ref} — Input VAT`,
          ref,
          source: "purchase", po_id: Number(doc.id),
          txn_date: txnDate,
        }, client);
        await adjustAccountBalance(vatId, ledgerDelta("asset", "debit", tax), client);
      }
    }
    // credit Accounts Payable (gross — net + recoverable VAT)
    if (apId > 0) {
      await sInsert("transactions", {
        account_id: apId,
        txn_type: "credit",
        amount: gross,
        description: `${ref} — Accounts Payable`,
        ref,
        source: "purchase", po_id: Number(doc.id),
        txn_date: txnDate,
      }, client);
      await adjustAccountBalance(apId, ledgerDelta("liability", "credit", gross), client);
    }
  } catch (e) {
    console.error("Purchase propagation failed:", e);
    throw e;
  }
}

/** Remove a purchase order's accounting footprint (reverted to draft/deleted). */
async function unpropagatePurchase(doc: Record<string, unknown>, client: any = null) {
  try {
    const number = String(doc.po_number ?? "").trim();
    if (!number) return;
    await reversePurchaseTransactions(Number(doc.id), `PO ${number}`, client);
  } catch (e) {
    console.error("Purchase unpropagation failed:", e);
    throw e;
  }
}

/** A purchase order is "done" (posts to accounting) once received/completed. */
const PO_DONE = (status: unknown) =>
  status === "received" || status === "completed";

// Untagged historic device rows already live in the selected account partition.
// Explicit organization tags must match before taking part in a private pool.
function localRowInCurrentOrg(row: Record<string, any>): boolean {
  // The device's own label, "default" included: older device copies were tagged with it.
  const scope = getCacheScope();
  return row.org_id == null || row.org_id === (scope ? scope.slice(0, scope.lastIndexOf(":user:")) : getCacheOrg());
}
function localRowOwnedByActor(row: Record<string, any>, actor = getCacheScope()?.split(":user:").slice(-1)[0]): boolean {
  return localRowInCurrentOrg(row) && (row.user_id == null || row.user_id === actor);
}
function assertLocalCreditPools(rows: Record<string, any>[], partyType: string, partyId: number): void {
  const balances = new Map<string, number>(), actor = getCacheScope()?.split(":user:").slice(-1)[0] || "legacy";
  for (const row of rows) if (localRowInCurrentOrg(row) && row.party_type === partyType && Number(row.party_id) === Number(partyId)) {
    const owner = String(row.user_id || actor);
    balances.set(owner, (balances.get(owner) || 0) + Number(row.amount));
  }
  if ([...balances.values()].some(balance => balance < -.005))
    throw new Error("Imported credit contains an overdrawn author pool. Open cloud mode to reconcile the allocations before spending or reducing deposits.");
}
/** Offline edits cannot borrow an administrator's cloud authority. Imported
 * multi-author records are retained, but must be changed through cloud RLS. */
async function assertLocalWorkflowAuthority(kind: string, action: string, payload: Record<string, any>, client: any, actor?: string): Promise<void> {
  const assertOwner = (row: Record<string, any>) => {
    if (!localRowOwnedByActor(row, actor)) throw new Error("This record belongs to another workspace author. Open cloud mode to change it with verified permissions.");
  };
  let id = Number(payload.id) || 0;
  if ((kind === "invoice" || kind === "po") && action === "payment-remove") {
    const payment = await client.from(kind === "po" ? "po_payments" : "invoice_payments").select("*").eq("id", payload.payment_id).single();
    if (payment.error) throw payment.error;
    assertOwner(payment.data); id = Number(payment.data[kind === "po" ? "po_id" : "invoice_id"]);
  }
  const table = ({ invoice: "invoice_docs", po: "purchase_orders", order: "orders", advance: "advances", stock: "products" } as Record<string, string>)[kind];
  if (table && id) {
    const parent = await client.from(table).select("*").eq("id", id).single();
    if (parent.error) throw parent.error; assertOwner(parent.data);
    const child = ({ invoice: ["invoice_doc_items", "invoice_id"], po: ["purchase_order_items", "po_id"], order: ["order_items", "order_id"] } as Record<string, string[]>)[kind];
    if (child) for (const row of await sChildren<any>(child[0], child[1], id, undefined, client)) assertOwner(row);
  }
  if (kind === "journal" && action === "post") {
    const account = await client.from("accounts").select("*").eq("id", payload.account_id).single();
    if (account.error) throw account.error; assertOwner(account.data);
  }
  if (payload.header?.user_id || payload.header?.org_id) assertOwner(payload.header);
}
async function allocateLocalAdvance(doc: Record<string, any>, amount: number, client: any, previous: Record<string, any> | null = null): Promise<void> {
  if (!localRowInCurrentOrg(doc)) throw new Error("Invoice not found in this workspace.");
  if (!Number.isFinite(amount) || amount < 0) throw new Error("Enter a valid advance allocation.");
  const tag = `applied:inv#${doc.id}`;
  const scopedRows = (await sList<any>("advances", undefined, "*", client)).filter(localRowInCurrentOrg);
  if (scopedRows.some(row => row.note === tag && !localRowOwnedByActor(row)))
    throw new Error("This allocation was created by another workspace author. Open cloud mode to reconcile it before changing credit.");
  const rows = scopedRows.filter(row => localRowOwnedByActor(row));
  const base = r2(amount * (doc.currency === "AED" || !doc.currency ? 1 : Number(doc.fx_rate)));
  const retain = previous != null && Number(previous.customer_id) === Number(doc.customer_id) &&
    String(previous.currency || "AED") === String(doc.currency || "AED") && Number(previous.fx_rate || 0) === Number(doc.fx_rate || 0) &&
    Number(previous.advance_applied || 0) === amount && rows.some(row => row.note === tag && row.party_type === "customer" &&
      Number(row.party_id) === Number(doc.customer_id) && Number(row.amount) === -base);
  const items = await sChildren<any>("invoice_doc_items", "invoice_id", doc.id, undefined, client);
  if (amount > 0 && amount > docTotal({ ...doc, tax_rate: Number(doc.tax_rate || 0), discount: Number(doc.discount || 0) }, items) + .005) throw new Error("Advance allocation cannot exceed this invoice total.");
  if (amount > 0) {
    if (!retain) assertLocalCreditPools(scopedRows, "customer", Number(doc.customer_id));
    if (!doc.customer_id || doc.doc_type === "purchase" || isCreditNote(doc.invoice_type_code)) throw new Error("Choose the customer before applying advance credit.");
    const fx = doc.currency === "AED" || !doc.currency ? 1 : Number(doc.fx_rate);
    if (!Number.isFinite(fx) || fx <= 0) throw new Error("Set a valid exchange rate before applying advance credit.");
    const available = rows.filter(row => row.party_type === "customer" && Number(row.party_id) === Number(doc.customer_id) && row.note !== tag)
      .reduce((sum, row) => sum + Number(row.amount), 0);
    const base = r2(amount * fx);
    if (!retain && base > available + .005) throw new Error("Insufficient customer advance credit. Refresh the available balance.");
  }
  const ledger = (await sChildren<InvoiceTxn>("transactions", "invoice_id", doc.id, undefined, client)).filter(localRowInCurrentOrg);
  await reverseTransactions(ledger.filter(txn => txn.source === "advance_allocation"), client);
  if (!retain) for (const row of rows) if (row.note === tag) await sDelete("advances", row.id, client);
  if (!retain && amount > 0) await sInsert("advances", { party_type: "customer", party_id: doc.customer_id, party_name: doc.customer_name || "",
    amount: -r2(amount * (doc.currency === "AED" || !doc.currency ? 1 : Number(doc.fx_rate))), note: tag, paid_at: todayYmd(), org_id: getCacheOrg() }, client);
  if (amount > 0 && isPostedStatus(doc.status)) {
    const base = r2(amount * (doc.currency === "AED" || !doc.currency ? 1 : Number(doc.fx_rate)));
    const deposits = await findOrCreateAccount("liability", "2200", "Customer Advances", /customer advances|customer deposits/i, client);
    const ar = await findOrCreateArAccount(client);
    for (const [id, type, side] of [[deposits, "liability", "debit"], [ar, "asset", "credit"]]) {
      await sInsert("transactions", { account_id: id, txn_type: side, amount: base, description: "Customer advance applied", ref: tag,
        source: "advance_allocation", invoice_id: doc.id, txn_date: doc.issue_date || todayYmd() }, client);
      await adjustAccountBalance(Number(id), ledgerDelta(String(type), String(side), base), client);
    }
  }
}

async function localAdvanceWorkflow(action: string, payload: Record<string, any>, client: any): Promise<WorkflowResult> {
  let id = Number(payload.id) || 0;
  const old = id ? await client.from("advances").select("*").eq("id", id).single() : null; if (old?.error) throw old.error;
  if (old?.data && !localRowInCurrentOrg(old.data)) throw new Error("Advance not found in this workspace.");
  if (old?.data && (Number(old.data.amount) < 0 || String(old.data.note || "").startsWith("applied:"))) throw new Error("Change the linked invoice to update an applied advance.");
  const row = { ...old?.data, ...payload.header };
  if (!["customer", "supplier"].includes(row.party_type) || !Number.isSafeInteger(Number(row.party_id)) || Number(row.party_id) <= 0 ||
    !Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0 || Number(row.amount) !== r2(Number(row.amount)) ||
    String(row.note || "").startsWith("applied:") || !row.paid_at || Number.isNaN(Date.parse(row.paid_at)))
    throw new Error("Choose a party, a positive advance amount and valid date.");
  const party = await client.from(row.party_type === "customer" ? "crm_customers" : "suppliers").select("id").eq("id", row.party_id).single(); if (party.error) throw party.error;
  if (old?.data) {
    const scopedRows = (await sList<any>("advances", undefined, "*", client)).filter(localRowInCurrentOrg);
    const reduction = Number(old.data.amount) - (action === "delete" ? 0 : Number(row.amount));
    if (reduction > 0) assertLocalCreditPools(scopedRows, row.party_type, Number(row.party_id));
    const rows = scopedRows.filter(value => localRowOwnedByActor(value));
    const available = rows.filter(value => value.party_type === row.party_type && Number(value.party_id) === Number(row.party_id)).reduce((sum, value) => sum + Number(value.amount), 0);
    if (reduction > 0 && available - reduction < -.005) throw new Error("This advance is already allocated. Release the invoice allocation before reducing it.");
    const txns = (await sList<any>("transactions", undefined, "*", client)).filter(txn => Number(txn.advance_id) === id);
    await reverseTransactions(txns, client);
  }
  if (action === "delete") await sDelete("advances", id, client);
  else {
    const posted = action === "add" || Boolean(old?.data?.accounting_posted);
    if (!id) id = await sInsert("advances", { ...row, accounting_posted: posted, org_id: getCacheOrg() }, client);
    else await sUpdate("advances", id, { amount: row.amount, note: row.note, paid_at: row.paid_at }, client);
    if (posted) {
      const customer = row.party_type === "customer";
      const account = await findOrCreateAccount(customer ? "liability" : "asset", customer ? "2200" : "1260",
        customer ? "Customer Advances" : "Supplier Advances", customer ? /customer advances|customer deposits/i : /supplier advances|supplier prepayments/i, client);
      const cash = await findOrCreateCashAccount(client);
      for (const [target, type, side] of [[account, customer ? "liability" : "asset", customer ? "credit" : "debit"], [cash, "asset", customer ? "debit" : "credit"]]) {
        await sInsert("transactions", { account_id: target, txn_type: side, amount: row.amount, description: `Advance #${id}`, ref: `Advance #${id}`,
          source: "advance", advance_id: id, txn_date: row.paid_at }, client);
        await adjustAccountBalance(Number(target), ledgerDelta(String(type), String(side), Number(row.amount)), client);
      }
    }
  }
  return { id };
}

async function localJournalWorkflow(action: string, payload: Record<string, any>, client: any): Promise<WorkflowResult> {
  const id = Number(payload.id) || 0;
  if (action === "post") {
    const account = await client.from("accounts").select("*").eq("id", payload.account_id).single(); if (account.error) throw account.error;
    const journal = await sInsert("transactions", payload, client);
    await adjustAccountBalance(payload.account_id, ledgerDelta(account.data.account_type, payload.txn_type, payload.amount), client);
    return { id: journal };
  }
  if (action === "delete") {
    const txn = await client.from("transactions").select("*").eq("id", id).single(); if (txn.error) throw txn.error;
    if (txn.data.invoice_id || txn.data.po_id || txn.data.advance_id || txn.data.source || txn.data.ref) throw new Error("Change the source document or payment to reverse these linked postings together.");
    await reverseTransactions([txn.data], client); return { id };
  }
  if (action.startsWith("account-")) {
    const account = await client.from("accounts").select("*").eq("id", id).single(); if (account.error) throw account.error;
    const txns = await sChildren<any>("transactions", "account_id", id, undefined, client);
    if (action === "account-delete") {
      const expenses = await sChildren<any>("expenses", "account_id", id, undefined, client);
      if (Number(account.data.balance) !== 0 || txns.length || expenses.length) throw new Error("An account with a balance or activity must be retained for the audit trail.");
      await sDelete("accounts", id, client);
    } else {
      const patch = payload.header;
      if ((patch.account_type != null && !["asset", "liability", "equity", "revenue", "expense"].includes(patch.account_type)) || (patch.balance != null && (!Number.isFinite(Number(patch.balance)) || Math.abs(Number(patch.balance)) >= 1e12))) throw new Error("Enter a valid account type and finite balance.");
      if (txns.length && ((patch.account_type && patch.account_type !== account.data.account_type) || (patch.balance != null && Number(patch.balance) !== Number(account.data.balance))))
        throw new Error("An active account type and balance are maintained by its journal. Record an adjustment instead.");
      await sUpdate("accounts", id, patch, client);
    }
    return { id };
  }
  const txns = await sList<any>("transactions", [{ col: "id", asc: true }], "*", client), seen = new Set<string>(), dupes: any[] = [];
  for (const txn of txns) {
    if (!txn.source || !txn.ref || !(txn.invoice_id || txn.po_id || txn.advance_id || txn.workflow_payment_id) || (txn.source === "payment" && !txn.workflow_payment_id) || !localRowInCurrentOrg(txn)) continue;
    const key = JSON.stringify([txn.org_id, txn.user_id, txn.invoice_id, txn.po_id, txn.advance_id, txn.workflow_payment_id, txn.ref, txn.source, txn.account_id, txn.txn_type, Number(txn.amount), txn.description, txn.txn_date]);
    if (seen.has(key)) dupes.push(txn); else seen.add(key);
  }
  await reverseTransactions(dupes, client);
  return { id: 1, removed: dupes.length };
}

async function reversePurchaseTransactions(id: number, ref: string, client: any): Promise<void> {
  const rows = await sList<InvoiceTxn & { po_id?: number }>("transactions", undefined, "*", client);
  const legacy = rows.filter(row => !row.po_id && !row.invoice_id && row.ref === ref && row.source !== "payment");
  if (legacy.length && (await sList<any>("purchase_orders", undefined, "*", client)).filter(row => `PO ${row.po_number}` === ref).length > 1)
    throw new Error("Historic document references overlap. Reconcile the ledger before changing this document.");
  await reverseTransactions(rows.filter(row => (Number(row.po_id) === id || legacy.includes(row)) && row.source !== "payment"), client);
}
async function restoreLocalReceiptCost(kind: string, id: number, product: number, movements: any[], client: any): Promise<void> {
  const first = movements.findIndex(row => Number(row.product_id) === product && row.workflow_kind === kind && Number(row.workflow_id) === id && Number(row.qty) > 0 && row.cost_before != null);
  if (first < 0) throw new Error("This historic receipt needs cost reconciliation before reversal.");
  if (movements.slice(first + 1).some(row => Number(row.product_id) === product && Number(row.qty) !== 0 && (row.workflow_kind !== kind || Number(row.workflow_id) !== id)))
    throw new Error("Later stock movements use this receipt's cost. Reconcile them before reversing it.");
  await sUpdate("products", product, { cost_price: Number(movements[first].cost_before) }, client);
}
async function changeLocalPurchaseStock(doc: Record<string, any>, items: PoItem[], receive: boolean, client: any): Promise<void> {
  const ref = `PO ${doc.po_number}`;
  // Device IDs are random; the persisted journal array preserves insertion
  // order. Sorting by IDs would miss a later movement half of the time.
  const stock = await client.from("stock_movements").select("*"); if (stock.error) throw stock.error;
  const all: any[] = stock.data || [];
  if (doc.stock_received) {
    const movements = all.filter(row => row.workflow_kind === "po" && Number(row.workflow_id) === Number(doc.id));
    const legacy = all.filter(row => !row.workflow_kind && row.ref === ref);
    if (legacy.length && (await sList<any>("purchase_orders", undefined, "*", client)).filter(row => `PO ${row.po_number}` === ref).length > 1)
      throw new Error("Historic document references overlap. Reconcile stock before changing this document.");
    const footprint = new Map<number, number>();
    for (const row of movements.length ? movements : legacy) footprint.set(Number(row.product_id), (footprint.get(Number(row.product_id)) || 0) + Number(row.qty));
    if (!movements.length && !legacy.length) for (const it of items) if (it.product_id) footprint.set(it.product_id, (footprint.get(it.product_id) || 0) + Number(it.quantity));
    for (const [id, qty] of footprint) if (qty) {
      if (qty > 0) await restoreLocalReceiptCost("po", Number(doc.id), id, all, client);
      await adjustProductStock(id, -qty, { type: "purchase", ref, workflow_kind: "po", workflow_id: Number(doc.id), note: "Purchase receipt reversed" }, client);
    }
  }
  if (receive) {
    const rates = await getExchangeRates().catch(() => ({}));
    if (unratedCurrency(doc.currency, doc.fx_rate, rates)) throw new Error("Set a valid exchange rate before receiving this currency.");
    for (const it of items) if (it.product_id) {
      const qty = Number(it.quantity);
      const costBefore = await applyMovingAverageCost(it.product_id, qty, docAmountInAed(Number(it.unit_cost), doc.currency, doc.fx_rate, rates), client);
      await adjustProductStock(it.product_id, qty, { type: "purchase", ref, workflow_kind: "po", workflow_id: Number(doc.id), cost_before: costBefore }, client);
    }
  }
  await sUpdate("purchase_orders", doc.id, { stock_received: receive }, client);
}

async function localPurchasePayment(doc: Record<string, any>, amount: number, method: string | null, paidAt: string,
  rates: Record<string, number>, client: any): Promise<number> {
  if (!PO_DONE(doc.status)) throw new Error("Receive this purchase order before recording a payment. Use a supplier advance for prepayments.");
  if (!Number.isFinite(amount) || amount <= 0 || !paidAt || Number.isNaN(Date.parse(paidAt))) throw new Error("Enter a positive payment amount and valid date.");
  if (unratedCurrency(doc.currency, doc.fx_rate, rates)) throw new Error("Set a valid exchange rate before recording a payment.");
  const payment = await sInsert("po_payments", { po_id: doc.id, amount, method, paid_at: paidAt }, client);
  const base = r2(docAmountInAed(amount, doc.currency, doc.fx_rate, rates));
  const spot = unratedCurrency(doc.currency, null, rates) ? base : r2(docAmountInAed(amount, doc.currency, null, rates));
  const ref = `PO payment #${payment}`;
  const entries = [
    { id: await findOrCreateCashAccount(client), type: "asset", side: "credit", amount: spot },
    { id: await findOrCreateApAccount(client), type: "liability", side: "debit", amount: base },
  ];
  if (Math.abs(spot - base) >= .01) entries.push({ id: await findOrCreateFxAccount(client), type: "expense", side: spot > base ? "debit" : "credit", amount: Math.abs(spot - base) });
  for (const entry of entries) {
    await sInsert("transactions", { account_id: entry.id, txn_type: entry.side, amount: entry.amount, description: ref,
      source: "payment", ref, po_id: doc.id, workflow_payment_id: payment, txn_date: paidAt }, client);
    await adjustAccountBalance(entry.id, ledgerDelta(entry.type, entry.side, entry.amount), client);
  }
  return payment;
}

async function localOrderWorkflow(action: string, payload: Record<string, any>, client: any): Promise<WorkflowResult> {
  let id = Number(payload.id) || 0;
  const old = id ? await client.from("orders").select("*").eq("id", id).single() : null;
  if (old?.error) throw old.error;
  if (old?.data?.invoice_id) throw new Error("Change the linked invoice to update this generated order.");
  const oldItems = id ? await sChildren<OrderItem>("order_items", "order_id", id, undefined, client) : [];
  const items: OrderItem[] = action === "save" ? payload.items : oldItems;
  if (!Array.isArray(items) || items.length > 500 || items.some(item => !Number.isInteger(Number(item.product_id)) || Number(item.product_id) <= 0 ||
    !Number.isFinite(Number(item.quantity)) || Number(item.quantity) < 0 || !Number.isFinite(Number(item.unit_price)) || Number(item.unit_price) < 0))
    throw new Error("Choose valid order products, quantities and prices (at most 500 lines).");
  const header = payload.header || {};
  const status = action === "delete" ? "cancelled" : action === "status" ? payload.status : header.status || old?.data?.status || "draft";
  if (!["draft", "pending", "processing", "completed", "cancelled", "canceled", "shipped", "delivered", "confirmed"].includes(status)) throw new Error("Choose a valid order status.");
  const total = items.length ? r2(items.reduce((sum, item) => sum + r2(Number(item.quantity) * Number(item.unit_price)), 0)) : Number(header.total || 0);
  if (!Number.isFinite(total) || total < 0) throw new Error("Enter a valid order total.");
  if (!id) id = await sInsert("orders", { ...header, status, total }, client);
  const previous = new Map<number, number>();
  const movements = (await sList<any>("stock_movements", undefined, "*", client)).filter(row => row.ref === `Order #${id}`);
  for (const row of movements) previous.set(Number(row.product_id), (previous.get(Number(row.product_id)) || 0) - Number(row.qty));
  if (!movements.length) for (const item of oldItems) if (item.product_id) previous.set(item.product_id, (previous.get(item.product_id) || 0) + Number(item.quantity));
  const next = new Map<number, number>();
  if (!["cancelled", "canceled"].includes(status)) for (const item of items) if (item.product_id) next.set(Number(item.product_id), (next.get(Number(item.product_id)) || 0) + Number(item.quantity));
  for (const product of new Set([...previous.keys(), ...next.keys()])) await adjustProductStock(product,
    (previous.get(product) || 0) - (next.get(product) || 0), { type: "order", ref: `Order #${id}` }, client);
  if (action === "delete") { await sDeleteMany("order_items", oldItems.map(item => item.id!), client); await sDelete("orders", id, client); }
  else if (action === "status") await sUpdate("orders", id, { status }, client);
  else {
    await sUpdate("orders", id, { ...header, status, total }, client);
    await sDeleteMany("order_items", oldItems.map(item => item.id!), client);
    await sInsertMany("order_items", items.map(item => ({ order_id: id, product_id: item.product_id, quantity: item.quantity, unit_price: item.unit_price })), client);
  }
  return { id };
}

export const billing = {
  listDocs: (docType: "sales" | "purchase" = "sales", fresh = false) =>
    readCached<InvoiceDocSummary[]>(
      `billing_docs:${docType}`,
      async () => {
        // Ask for the summary columns only. `select("*")` pulled all 36 of
        // them, and invoice_docs carries `logo` — a base64 data URL — so
        // rendering a list of numbers and totals shipped an embedded image per
        // invoice, plus notes, terms, addresses and the stamp/signature blobs.
        // (The local shim ignores the column list and returns whole rows, which
        // costs nothing there; this is purely for the cloud round trip.)
        const DOC_COLS =
          "id,user_id,number,customer_id,quotation_id,customer_name,status,template,currency,fx_rate,issue_date,due_date," +
          "shared,shared_with,updated_at,tax_rate,discount,round_off,unit_price_formula,doc_type,invoice_type_code";
        const [allDocs, items, payments] = await Promise.all([
          // A purchase list can be filtered server-side. A sales list can't:
          // doc_type is null on legacy rows and those count as sales, which
          // PostgREST's neq would exclude — and the shim has no or(). Narrow
          // rows make the client-side pass cheap either way.
          docType === "purchase"
            ? sList<any>(
                "invoice_docs",
                [
                  { col: "issue_date", asc: false, nullsFirst: false },
                  { col: "id", asc: false },
                ],
                DOC_COLS
              ).then((rows) => rows.filter((d) => d.doc_type === "purchase"))
            : sList<any>(
                "invoice_docs",
                [
                  { col: "issue_date", asc: false, nullsFirst: false },
                  { col: "id", asc: false },
                ],
                DOC_COLS
              ),
          sList<any>(
            "invoice_doc_items",
            undefined,
            "invoice_id,qty,unit_price,custom,tax_category"
          ),
          sList<any>("invoice_payments", undefined, "invoice_id,amount"),
        ]);
        // Only explicit "purchase" rows are purchase invoices; everything else
        // (including legacy rows whose doc_type held a title) is a sales doc.
        const docs = allDocs.filter(
          (d) => (d.doc_type === "purchase" ? "purchase" : "sales") === docType
        );
        const byDoc = new Map<number, any[]>();
        for (const it of items) {
          const a = byDoc.get(it.invoice_id) ?? [];
          a.push(it);
          byDoc.set(it.invoice_id, a);
        }
        const paidByDoc = new Map<number, number>();
        for (const p of payments)
          paidByDoc.set(
            p.invoice_id,
            (paidByDoc.get(p.invoice_id) ?? 0) + Number(p.amount)
          );
        return docs.map((d) => {
          const docLines = byDoc.get(d.id) ?? [];
          const computed = docTotals(d, docLines);
          const sign = isCreditNote(d.invoice_type_code) ? -1 : 1;
          const total = sign * computed.total || 0;
          const paid = paidByDoc.get(d.id) ?? 0;
          return {
            id: d.id,
            number: d.number,
            invoice_type_code: d.invoice_type_code,
            customer_id: d.customer_id,
            quotation_id: d.quotation_id,
            customer_name: d.customer_name,
            status: d.status,
            template: d.template,
            total,
            net_total: sign * computed.net || 0,
            tax_total: sign * computed.tax || 0,
            currency: d.currency ?? "AED",
            // The rate frozen when this document was saved. Without it every
            // list total has to guess at today's rate, and last quarter's
            // figures move every time the market does.
            fx_rate: d.fx_rate ?? undefined,
            paid,
            balance: Math.max(0, total - paid),
            issue_date: d.issue_date ?? undefined,
            due_date: d.due_date ?? undefined,
            shared: d.shared ?? undefined,
            public_shared: d.public_shared === true,
            updated_at: d.updated_at,
            tax_rate: d.tax_rate ?? undefined,
            net_by_tax_category: Object.fromEntries(Object.entries(netByTaxCategory(
              docLineItems(docLines) as never,
              d.discount,
              d.unit_price_formula
            )).map(([category, amount]) => [category, amount * (isCreditNote(d.invoice_type_code) ? -1 : 1)])),
          };
        }) as InvoiceDocSummary[];
      },
      [], ["invoice_docs", "invoice_doc_items", "invoice_payments"], true, fresh
    ),
  // Full invoices feed editable forms, exports and agent writes. A stale list
  // can refresh in place; a stale detail snapshot could overwrite remote edits.
  // Local mode still reads its device store directly, without a network call.
  getDoc: (docId: number, fresh = true) =>
    readCached<InvoiceDoc>(
      `invoice_doc:${docId}`,
      async () => {
        const { data: d, error } = await sb()
          .from("invoice_docs")
          .select("*")
          .eq("id", docId)
          .single();
        if (error) throw error;
        // Filter server-side. This used to pull every item row in the database
        // and discard all but one document's worth in JavaScript, so opening a
        // single invoice cost a full-table transfer.
        const { data: itemRows, error: itemErr } = await sb()
          .from("invoice_doc_items")
          .select("*")
          .eq("invoice_id", docId)
          .order("position", { ascending: true })
          .order("id", { ascending: true });
        if (itemErr) throw itemErr;
        const items = (itemRows ?? []) as any[];
        return {
          ...(d as InvoiceDoc),
          items: items
            // The query above already filtered on invoice_id server-side, so
            // this is belt-and-braces — but with === it was a liability: an id
            // that came back as a string would match nothing, silently yield an
            // empty item list, and saveDoc would then persist that emptiness.
            // eslint-disable-next-line eqeqeq
            .filter((i) => i.invoice_id == docId)
            .map((i) => ({
              id: i.id,
              description: i.description,
              qty: i.qty,
              unit_price: i.unit_price,
              unit: i.unit || undefined,
              custom: (i.custom as Record<string, string>) || undefined,
              product_id: i.product_id ?? undefined,
              tax_category: i.tax_category || undefined,
            })),
        } as InvoiceDoc;
      },
      null as unknown as InvoiceDoc, undefined, true, fresh
    ),
  pendingInvoiceSaves,
  verifyPendingInvoiceSaves,
  readPendingInvoiceSave: async (requestId: string): Promise<InvoiceDoc | null> => {
    const checkScope = workspaceGuard(), local = isLocalMode(), scope = activeCacheOrg;
    const pending = (await pendingInvoiceSaves()).find(save => save.requestId === requestId);
    checkScope();
    if (!pending || pending.active) return null;
    const receipt = local
      ? await localClient.from("local_business_workflow_requests").select("*").eq("request_key", `${scope}:${requestId}`).maybeSingle()
      : await sb().from("business_workflow_requests").select("action,result").eq("user_id", getCacheScope()?.split(":user:").slice(-1)[0])
          .eq("org_id", getCacheOrg()).eq("request_id", requestId).maybeSingle();
    checkScope();
    if (receipt.error) throw receipt.error;
    const id = Number(receipt.data?.result?.id);
    if (!receipt.data || !Number.isSafeInteger(id) || id <= 0 || !local && receipt.data.action !== "invoice:save") return null;
    const doc = await billing.getDoc(id, true);
    checkScope();
    return (await verifyPendingInvoiceSaves(doc)).includes(requestId) ? doc : null;
  },
  retryInvoiceSave: async (requestId: string): Promise<number> => {
    const checkScope = workspaceGuard();
    const pending = (await pendingInvoiceSaves()).find(save => save.requestId === requestId);
    checkScope();
    if (!pending) throw new Error("This pending invoice save is no longer available in this workspace. Read the invoice before starting another save.");
    if (pending.active) throw new Error("This invoice save is still active. Wait for its result before retrying.");
    return billing.saveDoc(pending.input, requestId);
  },
  saveDoc: (input: InvoiceDocInput, requestId?: string) => {
    let preparing = true;
    return online(async () => {
      const checkScope = workspaceGuard();
      const { items, id, ...docFields } = input;
      if (items.length > 500) throw new Error("A document supports at most 500 lines.");
      if (items.some((item) => !Number.isFinite(Number(item.qty)) || Number(item.qty) < 0 ||
        !Number.isFinite(Number(item.unit_price)) || Number(item.unit_price) < 0))
        throw new Error("Invoice quantities and prices must be finite, non-negative numbers.");
      const row = clean(docFields as Record<string, unknown>);
      if (!id && !row.tax_country_code) {
        const company = await billing.getCompany();
        if (company.country_code) row.tax_country_code = company.country_code;
      }
      validateCountry(row.tax_country_code as string | undefined, row.template as string | undefined);
      if (isCreditNote(String(row.invoice_type_code ?? "")) && isPostedStatus(row.status) && row.doc_type === "purchase") throw new Error("Keep supplier credit notes as drafts until the supplier credit workflow is connected.");
      if (isCreditNote(String(row.invoice_type_code ?? "")) && isPostedStatus(row.status) && (row.einvoice as InvoiceDoc["einvoice"])?.credit_reason !== "VD" && (!row.original_invoice_number || !row.original_invoice_date)) throw new Error("Add the original invoice number and date before posting a credit note.");
      // Freeze the FX rate (AED per unit) the first time a non-AED invoice is
      // saved, so its AED-equivalent doesn't drift with live rates afterward.
      // Best-effort + cached (lib/exchange-rates); never blocks the save.
      const cur = String(row.currency ?? "AED");
      if (cur !== "AED" && !row.fx_rate) {
        try {
          const rates = await getExchangeRates();
          if (rates[cur] > 0) row.fx_rate = rates[cur];
        } catch (e) {
          console.warn("FX freeze skipped:", e);
        }
      }
      const storedItems = items.map((it, position) => clean({ description: it.description, qty: it.qty, unit_price: it.unit_price,
        unit: it.unit || null, custom: it.custom || null, tax_category: it.tax_category || null, position, product_id: it.product_id ?? null }));
      const requested = { id: id || null, header: clean(docFields as Record<string, unknown>), items: storedItems };
      checkScope();
      if (!isLocalMode()) {
        preparing = false;
        const output = await businessWorkflow("invoice", "save", { id: id || null, header: row, items: storedItems }, async () => { throw new Error("Cloud workflow is required."); }, requestId, requested,
          id ? undefined : () => checkFreeInvoiceCap(invoicesThisMonth));
        return output.id;
      }
      const persist = async (client: any, reviewed: Record<string, any>) => {
        const row = structuredClone(reviewed.header), items = reviewed.items as InvoiceDocInput["items"];
        let docId: number;
        // Ids of the lines this save replaces. They are NOT deleted here: this
        // used to wipe every item first and re-insert after, with no transaction
        // between, so anything that made the insert fail — a column the cloud DB
        // hadn't migrated yet, a check constraint, a dropped connection — left
        // the invoice permanently empty and showing a zero total. The delete is
        // deferred until the replacements are safely written.
        let staleItemIds: number[] = [];
        let previousDoc: Record<string, unknown> | null = null;
        let previousItems: any[] = [];
        if (id && id > 0) {
          const previous = await client.from("invoice_docs").select("*").eq("id", id).single();
          if (previous.error) throw previous.error;
          previousDoc = previous.data;
          const receipts = await sChildren<InvoicePayment>("invoice_payments", "invoice_id", id, undefined, client);
          if (receipts.length && (String(row.currency || "AED") !== String(previousDoc?.currency || "AED") ||
            Number(row.fx_rate || 0) !== Number(previousDoc?.fx_rate || 0) || (row.doc_type === "purchase") !== (previousDoc?.doc_type === "purchase") || !isPostedStatus(row.status)))
            throw new Error("Remove the recorded payments before changing currency, document type or unposting.");
          if (isPostedStatus(previousDoc?.status) && isCreditNote(String(previousDoc?.invoice_type_code ?? "")) !== isCreditNote(String(row.invoice_type_code ?? "")))
            throw new Error("Create a separate credit note to correct a posted invoice.");
          if (row.einvoice || (previousDoc?.einvoice as { uuid?: string } | undefined)?.uuid) row.einvoice = { ...((row.einvoice ?? previousDoc?.einvoice) as object),
            uuid: (previousDoc?.einvoice as { uuid?: string } | undefined)?.uuid || crypto.randomUUID() };
          const { data: existing, error } = await client
            .from("invoice_doc_items")
            .select("*")
            .eq("invoice_id", id);
          if (error) throw error;
          staleItemIds = ((existing ?? []) as { id: number }[]).map((r) => r.id);
          previousItems = existing ?? [];
          docId = id;
        } else {
          await checkFreeInvoiceCap(invoicesThisMonth);
          if (row.einvoice) row.einvoice = { ...(row.einvoice as object), uuid: crypto.randomUUID() };
          docId = await sInsert("invoice_docs", row, client);
        }

          if (items.length) {
            await sInsertMany(
              "invoice_doc_items",
              items.map((it, i) => ({
                invoice_id: docId,
                description: it.description,
                qty: it.qty,
                unit_price: it.unit_price,
                unit: it.unit || undefined,
                custom: it.custom || undefined,
                tax_category: it.tax_category || undefined,
                position: i,
                product_id: it.product_id ?? null,
              })),
              client,
            );
            // Throwing here now costs the user nothing: the previous lines are
            // still in the table, so the invoice survives a failed save intact.
          }
          if (previousDoc) await sUpdate("invoice_docs", docId, row, client);
          // Replacements are in. Retiring the old lines by id (rather than by
          // invoice_id) is what keeps the ones just written.
          if (staleItemIds.length) {
            const { error } = await client.from("invoice_doc_items").delete().in("id", staleItemIds);
            if (error) throw error;
          }
          return { docId, previousDoc, previousItems };

      };
      const saveAndPost = async (client: any, reviewed: Record<string, any>) => {
        const { docId, previousDoc, previousItems } = await persist(client, reviewed);
        const row = reviewed.header, items = reviewed.items;
        // Keep the invoice, its lines, stock and ledger in the same local commit.
        // Reverse the PREVIOUS quantities and number before posting an edit.
        if (previousDoc) await unpropagateInvoice(previousDoc, previousItems, client);
        const docRow: Record<string, unknown> = { ...row, id: docId };
        if (isPostedStatus(docRow.status)) {
          await propagateInvoice(docRow, items, client);
        } else {
          await unpropagateInvoice(docRow, items, client);
        }
        await allocateLocalAdvance(docRow, Number(row.advance_applied) || 0, client, previousDoc);
        return { id: docId };
      };
      preparing = false;
      return (await businessWorkflow("invoice", "save", { id: id || null, header: row, items: storedItems }, saveAndPost, requestId, requested)).id;
    }).catch(error => { if (preparing) markInvoiceOutcome(error, "rejected"); throw error; });
  },
  // Appearance edits must not replace lines or reverse/repost stock and payments.
  updateAppearance: (docId: number, patch: Partial<Pick<InvoiceDoc, "template" | "show_logo" | "show_stamp" | "show_signature" | "stamp" | "signature"> & { show_bank?: boolean }>) =>
    online(async () => {
      const allowed = ["template", "show_logo", "show_stamp", "show_signature", "show_bank", "stamp", "signature"];
      const fields = Object.fromEntries(Object.entries(patch).filter(([key, value]) => allowed.includes(key) && value !== undefined));
      if (!Object.keys(fields).length) throw new Error("Choose an appearance change first.");
      await sUpdate("invoice_docs", docId, fields);
    }),
  deleteDoc: (docId: number, requestId?: string) =>
    online(async () => {
      await businessWorkflow("invoice", "delete", { id: docId }, async client => {
      const { data: doc, error } = await client
        .from("invoice_docs")
        .select("*")
        .eq("id", docId)
        .single();
      if (error) throw error;
      const items = await sChildren<any>("invoice_doc_items", "invoice_id", docId, undefined, client);
      await unpropagateInvoice(
        doc as Record<string, unknown>,
        items
          .map((i) => ({
            product_id: i.product_id ?? undefined,
            qty: i.qty,
            unit_price: i.unit_price,
          }))
      , client);
      // Reverse receipts while the foreign key still identifies their invoice.
      await reverseInvoiceTransactions(docId, `Invoice ${doc.number} Payment`, true, client);
      // Restore any advance credit this invoice had consumed — otherwise the
      // negative `applied:inv#<id>` ledger row outlives the invoice and the
      // customer's credit stays reduced by a document that no longer exists.
      const advs = await sList<any>("advances", undefined, "*", client);
      for (const a of advs) if (a.note === `applied:inv#${docId}`) await sDelete("advances", a.id, client);
      // Local storage has no FK cascades; explicitly clean child rows in both modes.
      for (const table of ["invoice_payments", "invoice_doc_items"]) {
        const { error: childError } = await client.from(table).delete().eq("invoice_id", docId);
        if (childError) throw childError;
      }
      await sDelete("invoice_docs", docId, client);
      return { id: docId };
      }, requestId);
    }),
  setStatus: (docId: number, status: string, requestId?: string) =>
    online(
      async () => {
        const change = async (client: any) => {
          const { data: doc, error } = await client
            .from("invoice_docs")
            .select("*")
            .eq("id", docId)
            .single();
          if (error) throw error;
          const items = await sChildren<any>("invoice_doc_items", "invoice_id", docId, undefined, client);
          if (isPostedStatus(status) && isCreditNote(doc.invoice_type_code)) {
            if (doc.doc_type === "purchase") throw new Error("Supplier credit notes must remain drafts until the supplier credit workflow is connected.");
            if (doc.einvoice?.credit_reason !== "VD" && (!doc.original_invoice_number || !doc.original_invoice_date)) throw new Error("Add the original invoice number and date before posting a credit note.");
          }
          if (!isPostedStatus(status) && (await sChildren<InvoicePayment>("invoice_payments", "invoice_id", docId, undefined, client)).length)
            throw new Error("Remove the recorded payments before unposting this document.");
          const cancelled = ["cancelled", "canceled"].includes(status);
          await sUpdate("invoice_docs", docId, { status, ...(cancelled ? { advance_applied: 0 } : {}) }, client);
          if (cancelled) await allocateLocalAdvance({ ...doc, status, advance_applied: 0 }, 0, client, doc);
          if (isPostedStatus(status) === isPostedStatus(doc.status)) return { id: docId };
          const docItems = items
            .map((i) => ({
              product_id: i.product_id ?? undefined,
              qty: i.qty,
              unit_price: i.unit_price,
              custom: i.custom ?? undefined, // keep meta so the order total matches
              tax_category: i.tax_category ?? undefined,
            }));
          if (isPostedStatus(status)) {
            await propagateInvoice(doc as Record<string, unknown>, docItems, client);
            await allocateLocalAdvance({ ...doc, status }, Number(doc.advance_applied) || 0, client, doc);
          } else {
            await unpropagateInvoice(doc as Record<string, unknown>, docItems, client);
          }
          return { id: docId };
        };
        await businessWorkflow("invoice", "status", { id: docId, status }, change, requestId);
      }
    ),
  shareDoc: (docId: number, shared: boolean) =>
    online(() =>
      shareWithItems(
        "invoice_docs",
        "invoice_doc_items",
        "invoice_id",
        docId,
        shared
      )
    ),
  /** Team-share an invoice: with the whole org (all=true) or specific
   *  members (replaces shared_with). Server validates author/admin. */
  shareWithMembers: (docId: number, all: boolean, userIds: string[]) =>
    online(async () => {
      const { data, error } = await sb().rpc("share_invoice", {
        p_id: docId,
        p_all: all,
        p_user_ids: JSON.parse(JSON.stringify(userIds ?? [])),
      });
      if (error) throw error;
      if (!data?.ok) throw new Error("Sharing was not saved. Check your permissions and selected members.");
    }),
  /** The invoice's current team-visibility state (author/admin reads directly). */
  sharingState: (docId: number) =>
    online(async () => {
      const { data, error } = await sb()
        .from("invoice_docs")
        .select("shared, shared_with, user_id")
        .eq("id", docId)
        .single();
      if (error) throw error;
      return data as { shared: boolean; shared_with: string[] | null; user_id: string };
    }, false),
  /** Explicitly enable a customer link without changing team visibility. */
  publicLink: async (docId: number): Promise<string> => (await setPublicDocumentLink("invoice", docId, true))!,
  revokePublicLink: async (docId: number): Promise<void> => { await setPublicDocumentLink("invoice", docId, false); },
  // ----- payments -----
  /** Complete dated payment history for reporting; consumers must join to the
   * relevant sales/purchase invoices before aggregating or converting currency. */
  allPayments: () =>
    readCached<InvoicePayment[]>(
      "invoice_payments:all",
      () => sList<InvoicePayment>("invoice_payments", [{ col: "paid_at", asc: false }]),
      []
    ),
  payments: (invoiceId: number) =>
    online(async () => {
      const { data, error } = await sb()
        .from("invoice_payments")
        .select("*")
        .eq("invoice_id", invoiceId)
        .order("paid_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as InvoicePayment[];
    }, false),
  addPayment: (
    invoiceId: number,
    amount: number,
    method: string | null,
    paidAt: string,
    requestId?: string
  ) =>
    online(async () => {
      const checkScope = workspaceGuard();
      if (!Number.isFinite(amount) || amount <= 0 || amount >= 1e12 || amount !== r2(amount)) throw new Error("Enter a positive payment amount with at most two decimals.");
      if (!paidAt || Number.isNaN(Date.parse(paidAt))) throw new Error("Enter a valid payment date.");
      const payRates = await getExchangeRates().catch(() => ({}));
      checkScope();
      if (!isLocalMode()) {
        return (await businessWorkflow("invoice", "payment-add", { id: invoiceId, amount, method: method ?? null, paid_at: paidAt, rates: payRates }, async () => { throw new Error("Cloud workflow is required."); }, requestId)).payment_id!;
      }
      const record = async (client: any, reviewed: Record<string, any>) => {
        const recordRates = reviewed.rates as Record<string, number>;
        // Validate and read before inserting: a missing/inaccessible invoice must
        // never leave an orphan payment behind or turn a failed read into 'paid'.
        const [{ data: doc, error: docError }, items, pays] = await Promise.all([
          client.from("invoice_docs").select("*").eq("id", invoiceId).single(),
          sChildren<any>("invoice_doc_items", "invoice_id", invoiceId, undefined, client),
          sChildren<InvoicePayment>("invoice_payments", "invoice_id", invoiceId, undefined, client),
        ]);
        if (docError) throw docError;
        if (!doc) throw new Error("Invoice not found or access denied.");
        const docRow = doc as InvoiceDoc;
        if (isCreditNote(docRow.invoice_type_code)) throw new Error("A credit note reduces the customer balance. It cannot receive an invoice payment.");
        if (!isPostedStatus(docRow.status))
          throw new Error(
            "Finalize this invoice before recording a payment. Use an advance for a prepayment.",
          );
        const isPurchase = docRow.doc_type === "purchase";
        const total = docTotal(docRow, items);
        const paid = pays.reduce((sum, payment) => sum + Number(payment.amount), amount + Number(docRow.advance_applied || 0));
        const { data: pay, error: paymentError } = await client
          .from("invoice_payments")
          .insert({
            invoice_id: invoiceId,
            amount,
            method: method ?? null,
            paid_at: paidAt,
          })
          .select("id")
          .single();
        if (paymentError) throw paymentError;
        const paymentId = (pay as { id: number } | null)?.id;
        if (!paymentId) throw new Error("Payment could not be confirmed.");

        // Auto-mark the invoice paid once the balance is cleared.
        const status = paid >= total - 0.005 ? "paid" : docRow.status === "paid" ? "sent" : docRow.status;
        if (status !== docRow.status) await sUpdate("invoice_docs", invoiceId, { status }, client);

        // Customer receipts debit Cash and credit AR. Supplier bill payments
        // credit Cash and debit AP; paying a supplier must never increase cash.
        // The payment is entered in the INVOICE's currency, and the ledger is in
        // the base one. Posting face value credited AR by 500 against a debit of
        // 1,836 for the same $500 — so the receivable never cleared however much
        // the customer paid, and cash was understated by the exchange rate.
        const docCurrency = (docRow as { currency?: string } | null)?.currency;
        const docFx = (docRow as { fx_rate?: number } | null)?.fx_rate;
        // AR was raised at the rate on the date of supply, so it must be RELIEVED
        // at that same rate or the receivable never reaches zero.
        if (unratedCurrency(docCurrency, docFx, recordRates)) throw new Error("Set a valid exchange rate before recording a payment.");
        const amountBase = r2(docAmountInAed(amount, docCurrency, docFx, recordRates));
        // Cash, though, is worth what it was worth on the day it arrived. When
        // those differ the gap is a real gain or loss, not a rounding artefact —
        // it posts to Foreign Exchange Gain/Loss so the books still balance.
        // Pegged currencies produce zero here and no account is ever created.
        // …but only when a spot rate actually exists. Without one, converting
        // "spot" passes the raw number through, which would read as a loss the
        // size of the whole invoice. No rate means no opinion: settle at the
        // document's own rate and post no difference.
        const amountSpot = unratedCurrency(docCurrency, null, recordRates)
          ? amountBase
          : r2(docAmountInAed(amount, docCurrency, null, recordRates));
        const fxDiff = Number((amountSpot - amountBase).toFixed(2));
        const ref = `Invoice payment #${paymentId}`;
        const cashId = await findOrCreateCashAccount(client);
        const arId = await (isPurchase ? findOrCreateApAccount(client) : findOrCreateArAccount(client));
        if (cashId > 0) {
          await sInsert(
            "transactions",
            {
              account_id: cashId,
              txn_type: isPurchase ? "credit" : "debit",
              amount: amountSpot,
              description: `${ref} — Cash/Bank`,
              ref,
              source: "payment",
              invoice_id: invoiceId,
              txn_date: paidAt,
            },
            client,
          );
          await adjustAccountBalance(
            cashId,
            ledgerDelta("asset", isPurchase ? "credit" : "debit", amountSpot),
            client,
          );
        }
        if (Math.abs(fxDiff) >= 0.01) {
          // Cash came in worth more than the receivable (gain, credit) or less
          // (loss, debit). Either way this is the entry that keeps debits and
          // credits equal once the two legs are valued at different rates.
          const fxId = await findOrCreateFxAccount(client);
          if (fxId > 0) {
            const gain = isPurchase ? fxDiff < 0 : fxDiff > 0;
            await sInsert(
              "transactions",
              {
                account_id: fxId,
                txn_type: gain ? "credit" : "debit",
                amount: Math.abs(fxDiff),
                description: `${ref} — exchange ${gain ? "gain" : "loss"}`,
                ref,
                source: "payment",
                invoice_id: invoiceId,
                txn_date: paidAt,
              },
              client,
            );
            await adjustAccountBalance(
              fxId,
              ledgerDelta("expense", gain ? "credit" : "debit", Math.abs(fxDiff)),
              client,
            );
          }
        }
        if (arId > 0) {
          await sInsert(
            "transactions",
            {
              account_id: arId,
              txn_type: isPurchase ? "debit" : "credit",
              amount: amountBase,
              description: `${ref} — ${isPurchase ? "AP" : "AR"} reduction`,
              ref,
              source: "payment",
              invoice_id: invoiceId,
              txn_date: paidAt,
            },
            client,
          );
          await adjustAccountBalance(
            arId,
            ledgerDelta(isPurchase ? "liability" : "asset", isPurchase ? "debit" : "credit", amountBase),
            client,
          );
        }
        return { id: invoiceId, payment_id: paymentId };
      };
      return (await businessWorkflow("invoice", "payment-add", { id: invoiceId, amount, method: method ?? null, paid_at: paidAt, rates: payRates }, record, requestId)).payment_id!;
    }),
  removePayment: (id: number, requestId?: string) =>
    online(async () => {
      const remove = async (client: any) => {
        const { data: p, error } = await client
          .from("invoice_payments")
          .select("*")
          .eq("id", id)
          .single();
        if (error) throw error;
        const invoiceId = (p as { invoice_id?: number } | null)?.invoice_id;
        if (invoiceId) {
          // Reverse the accounting entries for this payment.
          const { data: doc, error: docError } = await client
            .from("invoice_docs")
            .select("*")
            .eq("id", invoiceId)
            .single();
          if (docError) throw docError;
          const docMeta = doc as InvoiceDoc;
          const txns = await sChildren<InvoiceTxn>(
            "transactions",
            "invoice_id",
            invoiceId,
            undefined,
            client,
          );
          let selected = txns.filter((t) => t.ref === `Invoice payment #${id}`);
          if (!selected.length) {
            // Older versions gave every receipt the same ref. Recover each receipt's
            // cash / optional FX / AR bundle, never the invoice's sale or COGS legs.
            const legacy = txns
              .filter((t) => t.source === "payment" && / Payment$/.test(t.ref ?? ""))
              .sort((a, b) => a.id - b.id);
            const bundles: InvoiceTxn[][] = [];
            let bundle: InvoiceTxn[] = [];
            for (const t of legacy) {
              bundle.push(t);
              if (/— (?:AR|AP) reduction$/.test(t.description ?? "")) {
                bundles.push(bundle);
                bundle = [];
              }
            }
            const baseAmount = docAmountInAed(
              Number(p.amount),
              docMeta.currency,
              docMeta.fx_rate,
              await getExchangeRates().catch(() => ({})),
            );
            const matches = bundles.filter(
              (b) =>
                b.every((t) => t.txn_date?.slice(0, 10) === String(p.paid_at).slice(0, 10)) &&
                Math.abs(Number(b[b.length - 1].amount) - baseAmount) < 0.005,
            );
            const signature = (b: InvoiceTxn[]) =>
              JSON.stringify(b.map((t) => [t.account_id, t.txn_type, Number(t.amount)]));
            if (
              legacy.length &&
              (!matches.length || matches.some((b) => signature(b) !== signature(matches[0])))
            ) {
              throw new Error(
                "This older payment cannot be matched safely to its ledger entries. Reconcile it before deleting it.",
              );
            }
            selected = matches[0] ?? [];
          }
          await reverseTransactions(selected, client);
          await sDelete("invoice_payments", id, client);
          // If the invoice was fully paid, move it back to sent.
          if (docMeta.status === "paid") {
            const remaining = await sChildren<InvoicePayment>(
              "invoice_payments",
              "invoice_id",
              invoiceId,
              undefined,
              client,
            );
            const items = await sChildren<any>(
              "invoice_doc_items",
              "invoice_id",
              invoiceId,
              undefined,
              client,
            );
            if (
              remaining.reduce((sum, r) => sum + Number(r.amount), Number(docMeta.advance_applied || 0)) <
              docTotal(docMeta, items) - 0.005
            )
              await sUpdate("invoice_docs", invoiceId, { status: "sent" }, client);
          }
        } else {
          await sDelete("invoice_payments", id, client);
        }
        return { id: invoiceId || id, payment_id: id };
      };
      await businessWorkflow("invoice", "payment-remove", { payment_id: id }, remove, requestId);
    }),
  getCompany: (fresh = false) =>
    readCached<CompanyProfile>(
      "company_profile",
      async () => {
        // One row per org; RLS scopes the read to the caller's org.
        const { data, error } = await sb()
          .from("company_profile")
          .select("*")
          .maybeSingle();
        if (error) throw error;
        if (data) {
          // Keep every column the row has. A hand-listed whitelist here silently
          // dropped fields as the table grew (legal_id / emirate came back blank
          // after a save). Only the row identity is stripped — saveCompany sends
          // this object straight back as an update.
          const { id: _id, org_id: _org, user_id: _uid, created_at: _ca,
            updated_at: _ua, ...rest } = data as Record<string, unknown>;
          const c = rest as unknown as CompanyProfile;
          return {
            ...c,
            trn: c.trn || c.vat_number,
            tax_type: c.tax_type ?? "VAT",
            currency: c.currency ?? "AED",
            default_tax_rate:
              c.tax_type === "None" ? 0 : defaultTaxRate(c.currency ?? "AED", c.default_tax_rate == null ? undefined : Number(c.default_tax_rate), c.country_code),
          };
        }
        return {
          name: "My Company",
          address: "",
          trn: "",
          email: "",
          phone: "",
          tax_type: "VAT",
          currency: "AED",
          default_tax_rate: 5,
          default_accent: "#222222",
          default_template: "minimal",
        };
      },
      {
        name: "My Company",
        tax_type: "VAT",
        currency: "AED",
        default_tax_rate: 5,
        default_accent: "#222222",
        default_template: "minimal",
      }, ["company_profile"], true, fresh
    ),
  saveCompany: async (input: CompanyProfile) => {
    const checkWorkspace = workspaceGuard(), scope = activeCacheOrg;
    checkWorkspace();
    validateCountry(input.country_code);
    const taxError = taxIdError(input.trn, input.country_code);
    if (taxError) throw new Error(taxError);
    if (input.default_tax_rate != null && (!Number.isFinite(input.default_tax_rate) || input.default_tax_rate < 0 || input.default_tax_rate > 100)) throw new Error("Default tax rate must be between 0 and 100.");
    if (!isConfigured) throw new Error("Cloud storage is not configured.");
    // Local mode writes straight to the on-device store — no network required.
    if (!isLocalMode() && !onLine())
      throw new Error(
        "You're offline. Company details need a connection to save."
      );
    await flushOutbox();
    checkWorkspace();
    const client = sb();
    const row = clean(input as unknown as Record<string, unknown>);
    // One profile per org. Update the existing row if present, else insert
    // (org_id/user_id fill from defaults). RLS permits writes for org
    // owners/admins only — so verify the write actually touched a row and
    // surface a clear reason instead of silently "succeeding".
    const { data, error: selErr } = await client
      .from("company_profile")
      .select("id")
      .maybeSingle();
    checkWorkspace();
    if (selErr) throw selErr;
    if (data) {
      const { data: updated, error } = await client
        .from("company_profile")
        .update(row)
        .eq("id", (data as { id: number }).id)
        .select("id");
      checkWorkspace();
      if (error) throw error;
      if (!updated || updated.length === 0)
        throw new Error(
          "You don't have permission to edit company details — only an organization owner or admin can. (Switch to your own workspace, or ask an admin.)"
        );
    } else {
      const { error } = await client
        .from("company_profile")
        .insert(row)
        .select("id")
        .single();
      checkWorkspace();
      if (error) throw error;
    }
    markWrite();
    await cacheWrite(`${scope}:company_profile`, input);
    checkWorkspace();
    notifyDataChanged();
  },
};

// ===== Quoting =====
export interface QuotationItem {
  id?: number;
  product: string;
  product_id?: number;
  sku?: string;
  qty: number;
  rate: number;
  discount: number; // percent
  tax: number; // percent
  unit?: string;
  custom?: Record<string, string>;
}
export interface QuotationSummary {
  public_shared?: boolean;
  id: number;
  customer_id?: number | null;
  number: string;
  customer_name: string;
  status: string;
  template: string;
  total: number;
  /** The quote's own currency — not the company's. */
  currency?: string;
  /** AED per unit of `currency`, frozen when the quote was saved. */
  fx_rate?: number | null;
  quote_date?: string;
  valid_until?: string;
  shared?: boolean;
  updated_at: string;
}
/** Set when the customer accepted and signed through the shared link. */
export interface QuoteAcceptance { name: string; signature: string; signed_at: string; ip?: string; user_agent?: string; doc_hash?: string }
export interface QuotationDoc {
  public_shared?: boolean;
  acceptance?: QuoteAcceptance | null;
  /** Frozen jurisdiction; changing currency never changes tax treatment. */
  tax_country_code?: string;
  id: number;
  number: string;
  status: string;
  template: string;
  accent: string;
  currency: string;
  fx_rate?: number | null;
  quote_date?: string;
  valid_until?: string;
  sales_person?: string;
  customer_id?: number;
  customer_name: string;
  customer_address?: string;
  customer_trn?: string;
  customer_email?: string;
  terms?: string;
  notes?: string;
  doc_title?: string;
  custom_columns?: { key: string; label: string }[];
  unit_price_formula?: { a: string; b: string } | null;
  discount?: number;
  tax_rate?: number;
  /** Round the grand total to a whole unit of currency, as invoices can. */
  round_off?: boolean;
  shared?: boolean;
  share_token?: string;
  logo?: string;
  seller_name?: string;
  seller_address?: string;
  seller_trn?: string;
  seller_email?: string;
  seller_phone?: string;
  created_at: string;
  updated_at: string;
  items: QuotationItem[];
  show_stamp?: boolean;
  show_logo?: boolean;
  show_signature?: boolean;
  show_bank?: boolean;
}
export type QuotationInput = Omit<
  QuotationDoc,
  "id" | "created_at" | "updated_at"
> & { id?: number };
export interface QuoteTemplate {
  id: number;
  name: string;
  base_template: string;
  created_at: string;
}
export interface ToolRun {
  id: number;
  tool: string;
  tool_name: string;
  file_name: string;
  storage_paths?: string[];
  size_bytes?: number;
  created_at: string;
}

// ===== RECURRING INVOICES (#17) =====
export interface Recurrence {
  id: number;
  base_invoice_id: number;
  interval: "weekly" | "monthly" | "yearly";
  next_run: string;
  last_run?: string | null;
  active: boolean;
}

// All-UTC so the YYYY-MM-DD in == YYYY-MM-DD out (mixing local Date with
// toISOString() shifts a day in UTC-negative zones). Month/year steps clamp
// to the target month's last day, so Jan 31 +1mo = Feb 28/29, not Mar 3.
export function addInterval(dateISO: string, interval: string): string {
  const d = new Date(dateISO + "T00:00:00Z");
  if (interval === "weekly") {
    d.setUTCDate(d.getUTCDate() + 7);
  } else {
    const day = d.getUTCDate();
    d.setUTCDate(1); // avoid overflow while we shift the month/year
    if (interval === "yearly") d.setUTCFullYear(d.getUTCFullYear() + 1);
    else d.setUTCMonth(d.getUTCMonth() + 1);
    const lastDay = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
    ).getUTCDate();
    d.setUTCDate(Math.min(day, lastDay));
  }
  return d.toISOString().slice(0, 10);
}

export const recurrences = {
  list: () =>
    online(async () => {
      const { data, error } = await sb()
        .from("invoice_recurrence")
        .select("*")
        .order("next_run", { ascending: true });
      if (error) throw error;
      return (data ?? []) as Recurrence[];
    }, false),
  create: (baseInvoiceId: number, interval: Recurrence["interval"]) =>
    online(() =>
      sInsert("invoice_recurrence", {
        base_invoice_id: baseInvoiceId,
        interval,
        next_run: addInterval(todayISO(), interval),
      })
    ),
  cancel: (id: number) =>
    online(async () => {
      await sUpdate("invoice_recurrence", id, { active: false });
    }),
  /** Generate any invoices whose recurrence is due; returns how many were created. */
  generateDue: () =>
    online(async () => {
      const checkScope = workspaceGuard();
      const { data, error } = await sb().from("invoice_recurrence").select("*").eq("active", true);
      if (error) throw error;
      checkScope();
      // The recurrence RPC uses a UTC calendar day, including Dubai midnight.
      const today = new Date().toISOString().slice(0, 10);
      const due = ((data ?? []) as Recurrence[]).filter(r => r.next_run <= today);
      let made = 0;
      let attempted = false;
      try {
        for (const r of due) {
          let next = addInterval(r.next_run, r.interval);
          while (next <= today) next = addInterval(next, r.interval);
          checkScope();
          if (!attempted) { markWrite(); attempted = true; }
          if (await generateRecurringInvoice(r.id, r.next_run, today, next)) made++;
          checkScope();
        }
      } finally {
        // A false result can retire a schedule, and a failed response may follow
        // a committed invoice. Refresh after either, but never for an empty scan.
        if (attempted) { markWrite(); notifyDataChanged(); }
      }
      return made;
    }, false),
};

const quoteTotal = (items: QuotationItem[], doc: QuotationDoc) =>
  applyRoundOff(lineAwareTotals(items.map(it => ({
    ...splitItemMeta(it.custom), description: it.product, qty: it.qty, unit_price: it.rate,
    discount: it.discount, tax: it.tax,
  })), doc.discount ?? 0, doc.tax_rate ?? 0, doc.unit_price_formula), !!doc.round_off).total;

/** One quotation line, converted for an invoice. Returns the money fields only
 *  — the caller owns identity and position.
 *
 *  A quotation line can be a manual amount or a formula, both of which live in
 *  the item's `custom` jsonb. Recomputing qty × rate on conversion therefore
 *  produced an invoice that disagreed with the quote the customer signed. The
 *  accepted figure is pinned as a manual amount instead, and `unit_price` is
 *  back-derived so a per-unit price still prints sensibly. */
function convertedLine(
  it: { qty: number; rate: number; discount?: number; tax?: number; custom?: Record<string, string> | null },
  formula?: { a: string; b: string } | null
): { unit_price: number; custom: Record<string, string> | undefined } {
  const { custom, calcMode, amount, itemFormula } = splitItemMeta(it.custom);
  const line = docLineAmount(
    {
      description: "",
      qty: Number(it.qty) || 0,
      unit_price: Number(it.rate) || 0,
      custom,
      calcMode,
      amount,
      itemFormula,
      discount: Number(it.discount || 0),
      tax: Number(it.tax || 0),
    },
    formula
  );
  const qty = Number(it.qty) || 0;
  return {
    unit_price: qty ? r2(line / qty) : line,
    custom: mergeItemMeta({ custom, calcMode: "manual", amount: line, tax: Number(it.tax || 0) }),
  };
}

export const quotes = {
  listDocs: () =>
    readCached<QuotationSummary[]>(
      "quotation_docs",
      async () => {
        const [docs, items] = await Promise.all([
          sList<any>("quotations", [
            { col: "quote_date", asc: false },
            { col: "id", asc: false },
          ]),
          sList<any>("quotation_items"),
        ]);
        const byDoc = new Map<number, any[]>();
        for (const it of items) {
          const a = byDoc.get(it.quotation_id) ?? [];
          a.push(it);
          byDoc.set(it.quotation_id, a);
        }
        return docs.map((d) => ({
          id: d.id,
          number: d.number,
          customer_id: d.customer_id,
          customer_name: d.customer_name,
          status: d.status,
          template: d.template,
          shared: d.shared ?? false,
          public_shared: d.public_shared === true,
          total: quoteTotal(byDoc.get(d.id) ?? [], d),
          // The list used to render every quote's total in the COMPANY's
          // currency, so a quote written in dollars was displayed as dirhams
          // at the same number.
          currency: d.currency ?? "AED",
          fx_rate: d.fx_rate ?? undefined,
          quote_date: d.quote_date ?? undefined,
          valid_until: d.valid_until ?? undefined,
          updated_at: d.updated_at,
        })) as QuotationSummary[];
      },
      []
    ),
  getDoc: (docId: number) =>
    readCached<QuotationDoc>(
      `quotation_doc:${docId}`,
      async () => {
        const { data: d, error } = await sb()
          .from("quotations")
          .select("*")
          .eq("id", docId)
          .single();
        if (error) throw error;
        const items = await sChildren<any>("quotation_items", "quotation_id", docId, [
          { col: "position", asc: true },
          { col: "id", asc: true },
        ]);
        return {
          ...(d as QuotationDoc),
          custom_columns: Array.isArray(d.custom_columns) ? d.custom_columns : [],
          unit_price_formula: d.unit_price_formula || null,
          items: items
            .map((i) => ({
              id: i.id,
              product: i.product,
              sku: i.sku ?? undefined,
              product_id: i.product_id ?? undefined,
              qty: i.qty,
              rate: i.rate,
              discount: i.discount,
              tax: i.tax,
              unit: i.unit ?? undefined,
              custom: (i.custom as Record<string, string>) ?? undefined,
            })),
        } as QuotationDoc;
      },
      null as unknown as QuotationDoc
    ),
  saveDoc: (input: QuotationInput) =>
    online(async () => {
      const local = isLocalMode(), scope = activeCacheOrg;
      const { items, id, ...docFields } = input;
      const row = clean(docFields as Record<string, unknown>);
      if (!id && !row.tax_country_code) {
        const company = await billing.getCompany();
        if (company.country_code) row.tax_country_code = company.country_code;
      }
      validateCountry(row.tax_country_code as string | undefined, row.template as string | undefined);
      if (row.currency !== "AED" && !row.fx_rate) {
        if (id) {
          const { data: saved, error } = await sb().from("quotations").select("currency,fx_rate").eq("id", id).single();
          if (error) throw error;
          if (saved?.currency === row.currency && Number(saved.fx_rate) > 0) row.fx_rate = saved.fx_rate;
        }
      }
      if (row.currency !== "AED" && !row.fx_rate) {
        const rates = await getExchangeRates();
        if (rates[String(row.currency)] > 0) row.fx_rate = rates[String(row.currency)];
      }
      if (local !== isLocalMode() || scope !== activeCacheOrg) throw new Error("Workspace changed. Reopen the quotation before saving.");
      const docId = await saveDocumentLines("quotations", "quotation_items", "quotation_id", row,
        items.map(it => ({
          product: it.product, sku: it.sku ?? null, product_id: it.product_id ?? null,
          qty: it.qty, rate: it.rate, discount: it.discount, tax: it.tax,
          unit: it.unit ?? null, custom: it.custom ?? null,
        })), id);
      return docId;
    }),
  deleteDoc: (docId: number) =>
    write({ k: "delete", t: "quotations", id: docId }, () =>
      sDelete("quotations", docId), undefined
    ),
  /** Bulk-select delete: one statement for the whole selection. */
  deleteDocs: (docIds: number[]) =>
    writeMany(
      docIds.map((id) => ({ k: "delete" as const, t: "quotations", id })),
      () => sDeleteMany("quotations", docIds),
      undefined
    ),
  setStatus: (docId: number, status: string) =>
    write(
      { k: "update", t: "quotations", id: docId, row: { status } },
      () => sUpdate("quotations", docId, { status }),
      undefined
    ),
  shareDoc: (docId: number, shared: boolean) =>
    online(() =>
      shareWithItems(
        "quotations",
        "quotation_items",
        "quotation_id",
        docId,
        shared
      )
    ),
  publicLink: async (docId: number): Promise<string> => (await setPublicDocumentLink("quotation", docId, true))!,
  revokePublicLink: async (docId: number): Promise<void> => { await setPublicDocumentLink("quotation", docId, false); },
  convertToInvoice: (quotationId: number) =>
    online(async () => {
      if (!Number.isSafeInteger(quotationId) || quotationId <= 0) throw new Error("Choose a saved quotation.");
      const client = sb(), local = isLocalMode(), checkScope = workspaceGuard();
      // Reopening an already converted quote must not consume another number.
      // Keep the check inside convert too: a second caller can finish while
      // this caller is reserving its own number.
      const linked = await client.from("invoice_docs").select("id").eq("quotation_id", quotationId).order("id", { ascending: true }).limit(1).maybeSingle();
      checkScope();
      if (linked.error) throw linked.error;
      if (linked.data) return Number(linked.data.id);
      const company = await billing.getCompany(true);
      const { loadDocFormats } = await import("./numberFormat");
      const formats = await loadDocFormats();
      // Number allocation owns its own local commit. Reserve before opening
      // the document transaction to avoid nesting the device write queue.
      const numbers = await sList<{ number: string }>("invoice_docs", undefined, "number");
      checkScope();
      const reservedNumber = await allocateDocumentNumber("invoice", numbers.map(row => row.number), formats);
      checkScope();
      const convert = async (tx: { from: (table: string) => any }) => {
        checkScope();
        const { data: q, error } = await tx.from("quotations").select("*").eq("id", quotationId).single();
        if (error || !q) throw error || new Error("Quotation not found.");
        const existing = await sChildren<{ id: number }>("invoice_docs", "quotation_id", quotationId, [{ col: "id", asc: true }], tx);
        if (existing.length) return existing[0].id;
        const qd = q as QuotationDoc;
        const items = await sChildren<any>("quotation_items", "quotation_id", quotationId, [{ col: "position", asc: true }], tx);
        if (!items.length || items.length > 500) throw new Error("A quotation needs between 1 and 500 lines before conversion.");
        let buyer: CrmCustomer | null = null;
        if (qd.customer_id) {
          const savedBuyer = await tx.from("crm_customers").select("*").eq("id", qd.customer_id).maybeSingle();
          if (savedBuyer.error) throw savedBuyer.error;
          buyer = savedBuyer.data as CrmCustomer | null;
          // A manually named tax entity must not acquire another entity's routing ID.
          if (buyer && (qd.customer_trn?.trim() && buyer.trn?.trim() && qd.customer_trn.trim() !== buyer.trn.trim()
            || qd.customer_name.trim() && ![buyer.company, buyer.name].some(name => name?.trim().toLowerCase() === qd.customer_name.trim().toLowerCase()))) buyer = null;
        }
        const due = new Date(); due.setDate(due.getDate() + 30);
        const snapshot = {
          ...(buyer ? { buyer_city: buyer.city, buyer_country_subdivision: buyer.country_subdivision, buyer_country_code: buyer.country_code,
            einvoice: { buyer: { ...readEInvoiceParty(buyer.custom_fields?.einvoice_identity),
              phone: buyer.phone?.trim() ? buyer.phone : customerPhoneE164(buyer.phone_e164 || "") || "" } } } : {}),
          number: reservedNumber,
          status: "draft", doc_type: "invoice", quotation_id: quotationId,
          template: qd.template || company.default_template || "minimal",
          accent: qd.accent || company.default_accent || "#0A0A0A",
          currency: qd.currency, fx_rate: qd.fx_rate ?? null, tax_country_code: qd.tax_country_code,
          seller_name: qd.seller_name || company.name, seller_address: qd.seller_address ?? null,
          seller_trn: qd.seller_trn ?? null, seller_email: qd.seller_email ?? null,
          seller_phone: qd.seller_phone ?? null, logo: qd.logo ?? null,
          customer_id: qd.customer_id ?? null, customer_name: qd.customer_name,
          customer_address: qd.customer_address ?? buyer?.address ?? null, customer_trn: qd.customer_trn ?? buyer?.trn ?? null,
          customer_email: qd.customer_email ?? buyer?.email ?? null, issue_date: todayYmd(), due_date: localYmd(due),
          notes: qd.notes ?? null, terms: qd.terms ?? null, tax_rate: qd.tax_rate ?? 0,
          discount: qd.discount ?? 0, round_off: qd.round_off ?? false,
          custom_columns: qd.custom_columns ?? [], show_stamp: qd.show_stamp ?? false,
          show_signature: qd.show_signature ?? false,
        };
        const header = invoiceSellerMatchesCompany(snapshot, company)
          ? fillMissingInvoiceSeller(snapshot, company) : snapshot;
        for (const key of ["seller_address", "seller_trn", "seller_email", "seller_phone"] as const)
          if (typeof snapshot[key] === "string") header[key] = snapshot[key];
        const lines = items.map((it, position) => ({
          product_id: it.product_id ?? null,
          description: it.sku ? `${it.product} (${it.sku})` : it.product,
          qty: it.qty, unit: it.unit ?? null, ...convertedLine(it, qd.unit_price_formula), position,
        }));
        checkScope();
        await checkFreeInvoiceCap(invoicesThisMonth);
        checkScope();
        if (!local) {
          const { data, error: conversionError } = await client.rpc("filey_convert_quotation", {
            p_id: quotationId, p_header: header, p_items: lines,
            p_updated_at: (q as { updated_at?: string }).updated_at ?? null,
          });
          checkScope();
          if (conversionError?.code === "PGRST202") throw new Error("Cloud quotation conversion needs the CRM sales workflow database update. Ask your administrator to apply the 2026-09-12 migration, then retry.");
          if (conversionError) throw conversionError;
          if (!Number.isSafeInteger(Number(data)) || Number(data) <= 0) throw new Error("The conversion result could not be confirmed. Refresh sales documents before retrying.");
          return Number(data);
        }
        const id = await sInsert("invoice_docs", clean(header), tx);
        await sInsertMany("invoice_doc_items", lines.map(line => ({ ...line, invoice_id: id })), tx);
        await sUpdate("quotations", quotationId, { status: "accepted" }, tx);
        checkScope();
        return id;
      };
      return local ? withLocalTransaction(convert) : convert(client);
    }),
};

export const quoteTemplates = {
  list: () =>
    readCached<QuoteTemplate[]>(
      "quotation_templates",
      () =>
        sList<QuoteTemplate>("quotation_templates", [
          { col: "id", asc: false },
        ]),
      []
    ),
  create: (name: string, baseTemplate: string) => {
    const row = { name, base_template: baseTemplate };
    return write({ k: "insert", t: "quotation_templates", row }, () =>
      sInsert("quotation_templates", row), -1
    );
  },
  remove: (id: number) =>
    write({ k: "delete", t: "quotation_templates", id }, () =>
      sDelete("quotation_templates", id), undefined
    ),
};

// ===== Suppliers =====
export interface Supplier {
  id: number;
  name: string;
  contact_person?: string;
  email?: string;
  phone?: string;
  address?: string;
  tax_id?: string;
  notes?: string;
  /** Optional saved location and electronic identity, matching customer metadata. */
  custom_fields?: Record<string, string>;
  /** Per-supplier bank details (BankInfo shape: bank_name, account_number, …). */
  bank_details?: Record<string, string>;
  shared?: boolean;
  created_at: string;
}

export const suppliers = {
  list: () =>
    readCached<Supplier[]>(
      "suppliers",
      () => sList<Supplier>("suppliers", [{ col: "name", asc: true }]),
      []
    ),
  create: (input: Omit<Supplier, "id" | "created_at">) => {
    const row = clean(input as Record<string, unknown>);
    return write({ k: "insert", t: "suppliers", row }, () =>
      sInsert("suppliers", row), -1
    );
  },
  update: (id: number, patch: Partial<Omit<Supplier, "id" | "created_at">>) => {
    const row = clean(patch as Record<string, unknown>);
    return write(
      { k: "update", t: "suppliers", id, row },
      () => sUpdate("suppliers", id, row),
      undefined
    );
  },
  remove: (id: number) =>
    write({ k: "delete", t: "suppliers", id }, () =>
      sDelete("suppliers", id), undefined
    ),
};

// ===== Purchase Orders =====
export interface PoItem {
  id?: number;
  product_id?: number;
  description: string;
  quantity: number;
  unit_cost: number;
  unit?: string;
  custom?: Record<string, string>;
}

export interface PoPayment {
  id: number;
  po_id: number;
  amount: number;
  method?: string;
  paid_at: string;
}
export interface PoSummary {
  public_shared?: boolean;
  /** AED per document currency unit, frozen when saved. */
  fx_rate?: number | null;
  id: number;
  po_number: string;
  supplier_id?: number;
  supplier_name: string;
  status: string;
  template?: string;
  currency?: string;
  total: number;
  /** Exact breakdown computed from the saved PO lines; absent in legacy caches. */
  net_total?: number;
  tax_total?: number;
  /** Number of line items on the PO (from purchase_order_items). */
  items_count: number;
  order_date: string;
  expected_date?: string;
  shared?: boolean;
  updated_at: string;
  /** VAT rate (%) applied to this PO — used by statement engine. */
  tax_rate?: number;
}
export interface PurchaseOrder {
  public_shared?: boolean;
  /** AED per document currency unit, frozen when saved. */
  fx_rate?: number | null;
  /** Frozen jurisdiction; changing currency never changes tax treatment. */
  tax_country_code?: string;
  id: number;
  po_number: string;
  supplier_id?: number;
  supplier_name?: string;
  supplier_address?: string;
  supplier_trn?: string;
  supplier_email?: string;
  supplier_phone?: string;
  status: string;
  template: string;
  accent: string;
  currency: string;
  total: number;
  order_date: string;
  expected_date?: string;
  notes?: string;
  terms?: string;
  doc_title?: string;
  custom_columns?: { key: string; label: string }[];
  unit_price_formula?: { a: string; b: string } | null;
  discount?: number;
  tax_rate?: number;
  shared?: boolean;
  share_token?: string;
  logo?: string;
  seller_name?: string;
  seller_address?: string;
  seller_trn?: string;
  seller_email?: string;
  seller_phone?: string;
  show_stamp?: boolean;
  show_logo?: boolean;
  show_signature?: boolean;
  created_at: string;
  updated_at: string;
  items: PoItem[];
}
export type PoInput = Omit<
  PurchaseOrder,
  "id" | "created_at" | "updated_at"
> & { id?: number; };

export const pos = {
  /** Create draft POs for every product at/below its reorder level, grouped
   *  by supplier (products without one share a single supplier-less draft).
   *  Returns the created PO numbers. */
  createDraftsFromLowStock: () =>
    online(async () => {
      const checkScope = workspaceGuard();
      const [products, sups, existing] = await Promise.all([
        sList<Product>("products"),
        sList<Supplier>("suppliers"),
        sList<{ po_number?: string }>("purchase_orders"),
      ]);
      const low = products.filter(
        (p) => p.reorder_level > 0 && p.quantity <= p.reorder_level
      );
      if (!low.length) return [] as string[];
      const company = await billing.getCompany().catch(() => null);
      checkScope();
      const bySupplier = new Map<number, Product[]>();
      for (const p of low) {
        const sid = p.supplier_id ?? 0;
        const group = bySupplier.get(sid) ?? [];
        group.push(p);
        bySupplier.set(sid, group);
      }
      const supById = new Map(sups.map((s) => [s.id, s]));
      const existingNums = existing.map((r) => r.po_number ?? "").filter(Boolean);
      const created: string[] = [];
      for (const [sid, prods] of bySupplier) {
        const sup = supById.get(sid);
        // ponytail: refill to 2× reorder level — a draft the user edits anyway.
        const items = prods.map((p) => ({
          product_id: p.id,
          description: p.name,
          quantity: Math.max(1, p.reorder_level * 2 - p.quantity),
          unit_cost: Number(p.cost_price) || 0,
          unit: p.unit,
        }));
        checkScope();
        const num = await allocateDocumentNumber("purchase_order", existingNums);
        checkScope();
        existingNums.push(num);
        await pos.save({
          po_number: num,
          status: "draft",
          doc_title: "Purchase Order",
          template: company?.default_template || "minimal",
          accent: company?.default_accent || "#222222",
          currency: company?.currency || "AED",
          seller_name: company?.name || "",
          seller_address: company?.address,
          seller_trn: company?.trn,
          seller_email: company?.email,
          seller_phone: company?.phone,
          supplier_id: sid || undefined,
          supplier_name: sup?.name ?? "",
          supplier_address: sup?.address ?? "",
          supplier_email: sup?.email ?? "",
          supplier_phone: sup?.phone ?? "",
          supplier_trn: sup?.tax_id ?? "",
          order_date: todayYmd(),
          notes: "Auto-created from low stock",
          total: items.reduce((s, it) => s + it.quantity * it.unit_cost, 0),
          items,
        } as PoInput);
        created.push(num);
      }
      return created;
    }),
  list: () =>
    readCached<PoSummary[]>(
      "purchase_orders",
      async () => {
        const [rows, supRows, itemRows] = await Promise.all([
          sList<any>("purchase_orders", [
            { col: "order_date", asc: false },
            { col: "id", asc: false },
          ]),
          sList<Supplier>("suppliers"),
          sList<PoItem & { po_id: number | string }>(
            "purchase_order_items", undefined, "po_id,description,quantity,unit_cost,custom"
          ),
        ]);
        const byId = new Map(supRows.map((s) => [s.id, s]));
        const itemsByPo = new Map<number, PoItem[]>();
        for (const it of itemRows) {
          const k = Number(it.po_id);
          const group = itemsByPo.get(k) ?? [];
          group.push(it);
          itemsByPo.set(k, group);
        }
        return rows.map((r) => {
          const computed = purchaseTotals(r, itemsByPo.get(Number(r.id)) ?? []);
          return {
            id: r.id,
            po_number: r.po_number,
            supplier_id: r.supplier_id ?? undefined,
            supplier_name: r.supplier_name ?? byId.get(r.supplier_id)?.name ?? "—",
            status: r.status,
            template: r.template ?? "uae",
            currency: r.currency ?? "AED",
            fx_rate: r.fx_rate,
            total: computed.total,
            net_total: r2(computed.total - computed.tax),
            tax_total: computed.tax,
            items_count: itemsByPo.get(Number(r.id))?.length ?? 0,
            order_date: r.order_date,
            expected_date: r.expected_date ?? undefined,
            shared: r.shared ?? false,
            public_shared: r.public_shared === true,
            updated_at: r.updated_at,
            tax_rate: r.tax_rate ?? undefined,
          };
        }) as PoSummary[];
      },
      []
    ),
  get: (poId: number) =>
    readCached<PurchaseOrder>(
      `purchase_order:${poId}`,
      async () => {
        const { data, error } = await sb()
          .from("purchase_orders")
          .select("*")
          .eq("id", poId)
          .single();
        if (error) throw error;
        const items = await sChildren<any>("purchase_order_items", "po_id", poId, [
          { col: "position", asc: true },
        ]);
        const filtered = items
          .map((i) => ({
            id: i.id,
            product_id: i.product_id ?? undefined,
            description: i.description,
            quantity: Number(i.quantity),
            unit_cost: Number(i.unit_cost),
            unit: i.unit ?? undefined,
            custom: (i.custom as Record<string, string>) ?? undefined,
          }));
        const d = data as PurchaseOrder;
        return {
          ...(d as PurchaseOrder),
          custom_columns: Array.isArray(d.custom_columns) ? d.custom_columns : [],
          unit_price_formula: d.unit_price_formula || null,
          id: d.id,
          po_number: d.po_number,
          supplier_id: d.supplier_id ?? undefined,
          status: d.status,
          total: purchaseTotals(d, filtered).total,
          order_date: d.order_date,
          expected_date: d.expected_date ?? undefined,
          notes: d.notes ?? undefined,
          created_at: d.created_at,
          updated_at: d.updated_at,
          items: filtered,
        };
      },
      null as unknown as PurchaseOrder
    ),
  save: (input: PoInput, requestId?: string) =>
    online(async () => {
      const checkScope = workspaceGuard();
      const { items, id, ...fields } = input;
      const total = purchaseTotals(input, items).total;
      const row = clean({ ...fields, total } as Record<string, unknown>);
      if (row.currency !== "AED" && !row.fx_rate) {
        const rates = await getExchangeRates().catch(() => ({} as Record<string, number>));
        if (rates[String(row.currency)] > 0) row.fx_rate = rates[String(row.currency)];
      }
      if (!id && !row.tax_country_code) {
        const company = await billing.getCompany();
        if (company.country_code) row.tax_country_code = company.country_code;
      }
      validateCountry(row.tax_country_code as string | undefined, row.template as string | undefined);
      const storedItems = items.map(it => ({
          product_id: it.product_id ?? null, description: it.description, quantity: it.quantity,
          unit_cost: it.unit_cost, unit: it.unit ?? null, custom: it.custom ?? null,
        }));
      checkScope();
      return (await businessWorkflow("po", "save", { id: id || null, header: row, items: storedItems }, async (client, reviewed) => {
        const row = reviewed.header, storedItems = reviewed.items;
        if (id) {
          const old = await client.from("purchase_orders").select("*").eq("id", id).single(); if (old.error) throw old.error;
          const existingPayments = await sChildren<PoPayment>("po_payments", "po_id", id, undefined, client);
          if (existingPayments.length && ((row.currency || "AED") !== (old.data.currency || "AED") || Number(row.fx_rate || 0) !== Number(old.data.fx_rate || 0) || !PO_DONE(row.status))) throw new Error("Remove the recorded payments before changing currency or unposting.");
          const oldItems = await sChildren<PoItem>("purchase_order_items", "po_id", id, undefined, client);
          await unpropagatePurchase(old.data, client);
          await changeLocalPurchaseStock(old.data, oldItems, false, client);
        }
        const poId = await saveDocumentLines("purchase_orders", "purchase_order_items", "po_id", row, storedItems, id, client);
        const saved = { ...row, id: poId, stock_received: false };
        if (PO_DONE(row.status)) {
          await changeLocalPurchaseStock(saved, storedItems, true, client);
          await propagatePurchase(saved, client);
        }
        return { id: poId };
      }, requestId, { id: id || null, header: clean({ ...fields, total }), items: storedItems })).id;
    }),
  setStatus: (poId: number, status: string, requestId?: string) =>
    online(async () => {
      await businessWorkflow("po", "status", { id: poId, status }, async client => {
        const { data: doc, error } = await client
          .from("purchase_orders")
          .select("*")
          .eq("id", poId)
          .single();
        if (error) throw error;
        if (!PO_DONE(status) && (await sChildren<PoPayment>("po_payments", "po_id", poId, undefined, client)).length) throw new Error("Remove the recorded payments before unposting this document.");
        await sUpdate("purchase_orders", poId, { status }, client);
        const po = { ...(doc as Record<string, unknown>), status };
        if (PO_DONE(status) !== PO_DONE(doc.status)) {
          const items = await sChildren<PoItem>("purchase_order_items", "po_id", poId, undefined, client);
          await changeLocalPurchaseStock(doc, items, PO_DONE(status), client);
          if (PO_DONE(status)) await propagatePurchase(po, client);
          else await unpropagatePurchase(po, client);
        }
        return { id: poId };
      }, requestId);
    }),
  shareDoc: (poId: number, shared: boolean) =>
    online(() =>
      shareWithItems(
        "purchase_orders",
        "purchase_order_items",
        "po_id",
        poId,
        shared
      )
    ),
  publicLink: async (poId: number): Promise<string> => (await setPublicDocumentLink("purchase_order", poId, true))!,
  revokePublicLink: async (poId: number): Promise<void> => { await setPublicDocumentLink("purchase_order", poId, false); },
  /** Receive items into stock: increments products.quantity by each line. */
  receive: (poId: number, requestId?: string) =>
    online(async () => {
      const checkScope = workspaceGuard();
      const rates = await getExchangeRates().catch(() => ({}));
      checkScope();
      await businessWorkflow("po", "receive", { id: poId, rates }, async client => {
        const doc = await client.from("purchase_orders").select("*").eq("id", poId).single(); if (doc.error) throw doc.error;
        if (!PO_DONE(doc.data.status)) {
          const items = await sChildren<PoItem>("purchase_order_items", "po_id", poId, undefined, client);
          await changeLocalPurchaseStock(doc.data, items, true, client);
          await sUpdate("purchase_orders", poId, { status: "received", stock_received: true }, client);
          await propagatePurchase({ ...doc.data, status: "received" }, client);
        }
        return { id: poId };
      }, requestId);
    }),
  remove: (poId: number) =>
    online(async () => {
      await businessWorkflow("po", "delete", { id: poId }, async client => {
        const doc = await client.from("purchase_orders").select("*").eq("id", poId).single(); if (doc.error) throw doc.error;
        const items = await sChildren<PoItem>("purchase_order_items", "po_id", poId, undefined, client);
        await unpropagatePurchase(doc.data, client);
        await changeLocalPurchaseStock(doc.data, items, false, client);
        const payments = await sChildren<PoPayment>("po_payments", "po_id", poId, undefined, client);
        const ledger = await sList<InvoiceTxn & { po_id?: number }>("transactions", undefined, "*", client);
        await reverseTransactions(ledger.filter(txn => Number(txn.po_id) === poId && txn.source === "payment"), client);
        await sDeleteMany("po_payments", payments.map(p => p.id), client);
        await sDeleteMany("purchase_order_items", items.map(it => Number(it.id)), client);
        await sDelete("purchase_orders", poId, client);
        return { id: poId };
      });
    }),
  /* ---- payments ---- */
  /** All PO payments in one query — dashboard aggregates payable per PO. */
  allPayments: () =>
    readCached<{ po_id: number; amount: number }[]>(
      "po_payments:all",
      async () => {
        const data = await sList<{ po_id: number | string; amount: number | string }>("po_payments", undefined, "id,po_id,amount");
        return data.map(
          (p) => ({ po_id: Number(p.po_id), amount: Number(p.amount) || 0 })
        );
      },
      []
    ),
  payments: (poId: number) =>
    readCached<PoPayment[]>(
      `po_payments:${poId}`,
      async () => {
        const { data, error } = await sb()
          .from("po_payments")
          .select("*")
          .eq("po_id", poId)
          .order("paid_at", { ascending: false });
        if (error) throw error;
        return (
          (data ?? []) as {
            id: number;
            po_id: number;
            amount: number | string;
            method?: string | null;
            paid_at: string;
          }[]
        ).map((p) => ({
          id: p.id,
          po_id: p.po_id,
          amount: Number(p.amount),
          method: p.method ?? undefined,
          paid_at: p.paid_at,
        })) as PoPayment[];
      },
      []
    ),
  addPayment: (poId: number, amount: number, method?: string | null, paidAt?: string, requestId?: string) =>
    online(async () => {
      const checkScope = workspaceGuard();
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a payment amount greater than zero.");
      const date = paidAt || todayYmd();
      if (Number.isNaN(Date.parse(date))) throw new Error("Enter a valid payment date.");
      const rates = await getExchangeRates().catch(() => ({}));
      checkScope();
      const result = await businessWorkflow("po", "payment-add", { id: poId, amount, method: method || null, paid_at: date, rates }, async (client, reviewed) => {
        const doc = await client.from("purchase_orders").select("*").eq("id", poId).single(); if (doc.error) throw doc.error;
        return { id: poId, payment_id: await localPurchasePayment(doc.data, amount, method || null, date, reviewed.rates, client) };
      }, requestId);
      return result.payment_id!;
    }),
  removePayment: (paymentId: number, requestId?: string) =>
    online(async () => {
      await businessWorkflow("po", "payment-remove", { payment_id: paymentId }, async client => {
        const pay = await client.from("po_payments").select("*").eq("id", paymentId).single(); if (pay.error) throw pay.error;
        const rows = await sList<InvoiceTxn>("transactions", undefined, "*", client);
        await reverseTransactions(rows.filter(txn => txn.ref === `PO payment #${paymentId}` && txn.source === "payment"), client);
        await sDelete("po_payments", paymentId, client);
        return { id: Number(pay.data.po_id), payment_id: paymentId };
      }, requestId);
    }),
};

// ===== Advances (party-level prepayment credit) =====
// A standalone credit ledger keyed by party, not tied to any one invoice/PO:
// money a customer paid up front, or money paid to a supplier in advance. The
// balance is shown on the party's detail card and netted against what they owe.
export interface Advance {
  id: number;
  party_type: "customer" | "supplier";
  party_id: number;
  party_name: string;
  amount: number;
  note?: string;
  paid_at: string;
  created_at: string;
}

export const advances = {
  list: () =>
    readCached<Advance[]>(
      "advances",
      () => sList<Advance>("advances", [{ col: "paid_at", asc: false }]),
      []
    ),
  forParty: (partyType: "customer" | "supplier", partyId: number, invoiceId?: number) =>
    readCached<Advance[]>(
      `advances:${partyType}:${partyId}:${invoiceId || "own"}`,
      async () => {
        const current = workspaceGuard(), local = isLocalMode();
        let owner = getCacheScope()?.split(":user:").slice(-1)[0];
        if (invoiceId) {
          const parent = await sb().from("invoice_docs").select("user_id,org_id,customer_id").eq("id", invoiceId).single();
          current(); if (parent.error) throw parent.error;
          if (!parent.data || (local ? !localRowInCurrentOrg(parent.data) : parent.data.org_id !== getCacheOrg()) || Number(parent.data.customer_id) !== Number(partyId))
            throw new Error("The invoice customer or workspace changed. Reopen this invoice.");
          owner = parent.data.user_id || owner;
          if (local && !localRowOwnedByActor(parent.data)) throw new Error("Open cloud mode to check credit for another workspace author.");
        }
        if (!local) {
          const access = await loadModuleAccess(); current();
          const actor = getCacheScope()?.split(":user:").slice(-1)[0];
          if (!owner || owner !== actor && !access.admin) throw new Error("Invoice advance access denied.");
        }
        current();
        let query = sb().from("advances").select("*").eq("party_type", partyType).eq("party_id", partyId);
        if (!local) query = query.eq("user_id", owner).eq("org_id", getCacheOrg());
        const { data, error } = await query.order("paid_at", { ascending: false });
        current(); if (error) throw error;
        if (local) assertLocalCreditPools(data || [], partyType, partyId);
        return (local ? (data || []).filter((row: Record<string, any>) => localRowOwnedByActor(row, owner)) : data || []) as Advance[];
      }, []
    ),
  add: (input: {
    party_type: "customer" | "supplier";
    party_id: number;
    party_name: string;
    amount: number;
    note?: string;
    paid_at?: string;
  }) => {
    const row = {
      party_type: input.party_type,
      party_id: input.party_id,
      party_name: input.party_name,
      amount: input.amount,
      note: input.note || null,
      paid_at: input.paid_at || todayYmd(),
    };
    return online(async () => (await businessWorkflow("advance", "add", { header: row },
      (client, payload) => localAdvanceWorkflow("add", payload, client))).id);
  },
  remove: (id: number) => online(async () => { await businessWorkflow("advance", "delete", { id },
    (client, payload) => localAdvanceWorkflow("delete", payload, client)); }),
  update: (id: number, patch: Partial<Pick<Advance, "amount" | "note" | "paid_at">>) =>
    online(async () => { await businessWorkflow("advance", "update", { id, header: clean(patch) },
      (client, payload) => localAdvanceWorkflow("update", payload, client)); }),
  /** Apply (consume) advance credit against a specific invoice. Idempotent per
   *  invoice id: replaces any prior consumption for that invoice, so re-saving
   *  with a new amount rebalances cleanly. Stored as a NEGATIVE ledger entry so
   *  the party's credit balance (sum of entries) drops by the applied amount.
   *  Pass amount 0 to clear. */
  applyToInvoice: (
    partyId: number,
    partyName: string,
    invoiceId: number,
    amount: number
  ) =>
    online(async () => {
      await businessWorkflow("invoice", "advance", { id: invoiceId, amount, party_id: partyId }, async client => {
        const invoice = await client.from("invoice_docs").select("*").eq("id", invoiceId).single(); if (invoice.error) throw invoice.error;
        if (Number(invoice.data.customer_id) !== Number(partyId)) throw new Error("The customer changed. Reopen this invoice before allocating credit.");
        await allocateLocalAdvance({ ...invoice.data, customer_name: partyName }, amount, client, invoice.data);
        await sUpdate("invoice_docs", invoiceId, { advance_applied: amount }, client);
        return { id: invoiceId };
      });
    }),
  /** Net advance credit currently available for a customer (sum of all their
   *  ledger entries — positive deposits minus negative consumptions). */
  creditFor: async (partyId: number): Promise<number> => {
    const rows = await advances.forParty("customer", partyId);
    return rows.reduce((s, a) => s + Number(a.amount), 0);
  },
  /** Credit applicable to ONE invoice: the customer's net credit with this
   *  invoice's own prior consumption added back, so editing the applied amount
   *  rebalances against the right pool. Pass invoiceId undefined for a new doc. */
  creditForInvoice: async (
    partyId: number,
    invoiceId?: number
  ): Promise<number> => {
    const rows = await advances.forParty("customer", partyId, invoiceId);
    // `tag &&` is load-bearing. A deposit entered without a note is stored with
    // note = null, and on a NEW invoice there is no id, so the tag was null
    // too — `a.note === tag` matched every plain deposit and excluded it. The
    // editor asked how much credit was available before the invoice had been
    // saved and was told zero, however much the customer had on account.
    const tag = invoiceId ? `applied:inv#${invoiceId}` : null;
    return rows.reduce(
      (s, a) => s + (tag && a.note === tag ? 0 : Number(a.amount)),
      0
    );
  },
};

// ===== Payment Receipts =====
export interface ReceiptSummary {
  public_shared?: boolean;
  id: number;
  number: string;
  customer_name: string;
  status: string;
  template: string;
  amount: number;
  currency?: string;
  payment_date: string;
  payment_method?: string;
  shared?: boolean;
  updated_at: string;
}

export interface ReceiptDoc {
  public_shared?: boolean;
  tax_country_code?: string;
  id: number;
  number: string;
  status: string;
  template: string;
  accent: string;
  currency: string;
  logo?: string;
  seller_name?: string;
  seller_address?: string;
  seller_trn?: string;
  seller_email?: string;
  seller_phone?: string;
  customer_name: string;
  customer_address?: string;
  customer_trn?: string;
  customer_email?: string;
  issue_date?: string;
  due_date?: string;
  notes?: string;
  terms?: string;
  tax_rate?: number;
  discount?: number;
  amount: number;
  amount_words?: string;
  payment_method?: string;
  ref_number?: string;
  for_description?: string;
  show_stamp?: boolean;
  show_logo?: boolean;
  show_signature?: boolean;
  stamp?: Record<string, unknown> | null;
  signature?: Record<string, unknown> | null;
  shared?: boolean;
  share_token?: string;
  created_at: string;
  updated_at: string;
}

export type ReceiptInput = Omit<ReceiptDoc, "id" | "created_at" | "updated_at"> & { id?: number };

export const receipts = {
  list: () =>
    readCached<ReceiptSummary[]>(
      "payment_receipts",
      async () => {
        const rows = await sList<any>("payment_receipts", [
          { col: "issue_date", asc: false },
          { col: "id", asc: false },
        ]);
        return rows.map((r) => ({
          id: r.id,
          number: r.number,
          customer_name: r.customer_name,
          status: r.status,
          template: r.template,
          amount: Number(r.amount),
          payment_date: r.issue_date,
          currency: r.currency,
          payment_method: r.payment_method,
          shared: r.shared ?? false,
          public_shared: r.public_shared === true,
          updated_at: r.updated_at,
        })) as ReceiptSummary[];
      },
      []
    ),
  get: (id: number) =>
    readCached<ReceiptDoc>(
      `payment_receipt:${id}`,
      async () => {
        const { data, error } = await sb()
          .from("payment_receipts")
          .select("*")
          .eq("id", id)
          .single();
        if (error) throw error;
        return { ...(data as ReceiptDoc) };
      },
      null as unknown as ReceiptDoc
    ),
  save: (input: ReceiptInput) =>
    online(async () => {
      const { id, ...fields } = input;
      const row = clean(fields as Record<string, unknown>);
      if (!id && !row.tax_country_code) {
        const company = await billing.getCompany();
        if (company.country_code) row.tax_country_code = company.country_code;
      }
      validateCountry(row.tax_country_code as string | undefined, row.template as string | undefined);
      if (id && id > 0) {
        await sUpdate("payment_receipts", id, row);
        return id;
      }
      return sInsert("payment_receipts", row);
    }),
  delete: (id: number) =>
    write({ k: "delete", t: "payment_receipts", id }, () =>
      sDelete("payment_receipts", id), undefined
    ),
  setStatus: (id: number, status: string) =>
    write(
      { k: "update", t: "payment_receipts", id, row: { status } },
      () => sUpdate("payment_receipts", id, { status }),
      undefined
    ),
  shareDoc: (id: number, shared: boolean) =>
    write(
      { k: "update", t: "payment_receipts", id, row: { shared } },
      () => sUpdate("payment_receipts", id, { shared }),
      undefined
    ),
  publicLink: async (id: number): Promise<string> => (await setPublicDocumentLink("receipt", id, true))!,
  revokePublicLink: async (id: number): Promise<void> => { await setPublicDocumentLink("receipt", id, false); },
};

/* tool_runs is an append-only log: one row every time a tool runs, forever.
 * list()/rename()/remove() had no callers anywhere — PdfTools only writes, via
 * log() and setPaths(). list() in particular read the entire table with no
 * limit, so it would have grown into the slowest query in the app while never
 * rendering anything. Deleted rather than paginated; add a bounded read back
 * when something actually displays this history. */
export const toolRuns = {
  log: (tool: string, toolName: string, fileName: string) => {
    const row = { tool, tool_name: toolName, file_name: fileName };
    return write({ k: "insert", t: "tool_runs", row }, () =>
      sInsert("tool_runs", row), -1
    );
  },
  setPaths: (id: number, paths: string[], sizeBytes = 0) =>
    write(
      {
        k: "update",
        t: "tool_runs",
        id,
        row: { storage_paths: paths, size_bytes: sizeBytes },
      },
      () =>
        sUpdate("tool_runs", id, {
          storage_paths: paths,
          size_bytes: sizeBytes,
        }),
      undefined
    ),
};

// ===== Organizations / RBAC =====
export interface Organization {
  id: string;
  name: string;
  owner_id: string;
  created_at: string;
}
export interface OrgMember {
  id: number;
  org_id: string;
  user_id: string;
  role: string;
  name: string;
  email: string;
  modules?: string[] | null;
  avatar?: string | null;
  avatar_override?: string | null;
}
export interface Invitation {
  id: string;
  org_id: string;
  email: string;
  role: string;
  modules?: string[] | null;
  status: string;
  created_at: string;
  expires_at: string;
  email_status: "not_sent" | "sending" | "accepted" | "failed" | "unknown";
  last_sent_at?: string | null;
  email_error?: string | null;
  workspace_name?: string;
}
export interface TeamWorkspace { id: string; name: string; role: string }
export interface TeamJoinRequest {
  id: string; org_id: string; workspace_name: string; incoming: boolean;
  name: string | null; email: string; status: 'pending' | 'approved' | 'declined' | 'canceled' | 'expired';
  created_at: string; expires_at: string;
}
export interface TeamConnections {
  code: string; workspace_id: string | null; workspace_name: string | null; requests: TeamJoinRequest[];
}

// ===== Company message board =====
export interface OrgMessage {
  id: number;
  user_id: string;
  body: string;
  attachments?: TeamAttachment[];
  recipient_id?: string | null;
  author: string;
  author_avatar?: string | null;
  parent_id?: number | null;
  /** Which channel it was posted in. Rows predating channels read "general". */
  channel: string;
  created_at: string;
}

export const messages = {
  /** Page conversations rather than truncating replies away from their parent. */
  page: async (channel: string, before?: number, recipient?: string): Promise<{ rows: OrgMessage[]; next: number | null }> => {
    if (isLocalMode()) {
      const rows = (await sList<OrgMessage>("org_messages", [{ col: "id", asc: false }]))
        .filter(m => !m.recipient_id && (m.channel ?? "general") === channel);
      const activity = new Map<number,number>();
      rows.forEach(m => activity.set(m.parent_id || m.id, Math.max(activity.get(m.parent_id || m.id) || 0,m.id)));
      const roots = rows.filter(m => !m.parent_id && (before == null || activity.get(m.id)! < before)).sort((a,b) => activity.get(b.id)!-activity.get(a.id)!).slice(0,30);
      const ids = new Set(roots.map(m => m.id));
      return {rows:rows.filter(m => ids.has(m.id) || ids.has(m.parent_id ?? -1)).map(localMessage),next:roots.length === 30 ? activity.get(roots[roots.length-1].id)! : null};
    }
    const [{data,error},members] = await Promise.all([
      recipient ? cdb().rpc("filey_direct_message_page",{p_person:recipient,p_before:before??null,p_limit:30}) : cdb().rpc("filey_message_page",{p_channel:channel,p_before:before ?? null,p_limit:30}), org.members(),
    ]);
    if (error) throw error;
    const people = new Map(members.map(m => [m.user_id,m]));
    return {rows:(data.rows as OrgMessage[]).map(m => ({...m,author:people.get(m.user_id)?.name||"Team member",author_avatar:people.get(m.user_id)?.avatar})),next:data.next};
  },
  thread: async (channel: string, id: number, recipient?: string): Promise<OrgMessage[]> => {
    if (!Number.isSafeInteger(id) || id <= 0) return [];
    const checkWorkspace = workspaceGuard();
    if (isLocalMode()) {
      const rows = (await sList<OrgMessage>("org_messages")).filter(m => !m.recipient_id && (m.channel ?? "general") === channel);
      checkWorkspace();
      const target = rows.find(m => m.id === id);
      if (!target) return [];
      const root = target.parent_id || target.id;
      return rows.filter(m => m.id === root || m.parent_id === root).map(localMessage);
    }
    const inConversation = (m: OrgMessage) => recipient ? !!m.recipient_id && (m.user_id === recipient || m.recipient_id === recipient) : !m.recipient_id;
    const client = cdb();
    const query = (root: number) => client.from("org_messages").select("*").eq("channel",channel).or(`id.eq.${root},parent_id.eq.${root}`).order("id");
    const [{data,error},members] = await Promise.all([
      query(id),org.members(),
    ]);
    if (error) throw error;
    checkWorkspace();
    let rows = ((data ?? []) as OrgMessage[]).filter(inConversation);
    const target = rows.find(m => m.id === id);
    if (!target) return [];
    if (target.parent_id) {
      const parent = await query(target.parent_id);
      if (parent.error) throw parent.error;
      checkWorkspace();
      rows = ((parent.data ?? []) as OrgMessage[]).filter(inConversation);
    }
    const people = new Map(members.map(m => [m.user_id,m]));
    return rows.map(m => ({...m,author:people.get(m.user_id)?.name||"Team member",author_avatar:people.get(m.user_id)?.avatar}));
  },
  unread: async (): Promise<Record<string,number>> => {
    if (isLocalMode()) return {};
    const {data,error} = await cdb().rpc("filey_unread_channels");
    if (error) throw error;
    return Object.fromEntries((data ?? []).map((r: {channel:string;unread:number}) => [r.channel,Number(r.unread)]));
  },
  unreadDirect: async (): Promise<Record<string,number>> => {
    if (isLocalMode()) return {};
    const {data,error}=await cdb().rpc('filey_unread_direct_messages');
    if(error)throw error;
    return Object.fromEntries((data??[]).map((r:{person:string;unread:number})=>[r.person,Number(r.unread)]));
  },
  markRead: async (channel: string, last: number, recipient?: string) => {
    if (isLocalMode()) return;
    const {error} = recipient ? await cdb().rpc('filey_mark_direct_read',{p_person:recipient,p_last:last}) : await cdb().rpc("filey_mark_channel_read",{p_channel:channel,p_last:last});
    if (error) throw error;
  },
  /** Messages in one channel, or every channel when omitted. */
  list: (channel?: string) =>
    readCached<OrgMessage[]>(
      channel ? `org_messages:${channel}` : "org_messages",
      async () => {
        const [rows, profs] = await Promise.all([
          sList<any>("org_messages", [{ col: "id", asc: false }]),
          sList<any>("profiles"),
        ]);
        const byId = new Map(profs.map((p) => [p.id, p]));
        // Filter before the 200 cap, not after — otherwise a busy channel
        // pushes a quiet one off the end and it looks empty.
        const mine = channel
          ? rows.filter((r) => !r.recipient_id && (r.channel ?? "general") === channel)
          : rows;
        return mine.slice(0, 200).map((r) => ({
          id: r.id,
          user_id: r.user_id ?? (isLocalMode() ? localWorkspaceOwner() || "local-user" : ""),
          body: r.body,
          attachments: r.attachments ?? [],
          recipient_id: r.recipient_id ?? null,
          author: byId.get(r.user_id)?.name ?? "Team member",
          parent_id: r.parent_id ?? null,
          channel: r.channel ?? "general",
          created_at: r.created_at,
        })) as OrgMessage[];
      },
      []
    ),
  post: async (body: string, parentId?: number | null, channel = "general", files: File[] = [], recipient?: string) => {
    if ((!body.trim() && !files.length) || body.trim().length > 10000) throw new Error("Messages must contain 1 to 10,000 characters or an attachment.");
    validateTeamAttachments(files);
    if (recipient && (isLocalMode() || !/^[a-f0-9-]{36}$/i.test(recipient))) throw new Error('Open a cloud workspace and choose a teammate.');
    if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(channel)) throw new Error("Invalid channel name.");
    if (parentId && isLocalMode()) {
      const parents = await sList<OrgMessage>("org_messages");
      if (!parents.some(m => m.id === parentId && !m.parent_id && (m.channel ?? "general") === channel)) throw new Error("Reply must belong to this channel.");
    }
    const row: Record<string, unknown> = { body:body.trim(), channel };
    if(recipient)row.recipient_id=recipient;
    if (parentId) row.parent_id = parentId;
    if (files.length) {
      const check=workspaceGuard();
      return withTeamAttachments(files, async attachments => {
        row.attachments=attachments;
        await write({k:"insert",t:"org_messages",row},()=>sInsert("org_messages",row).then(()=>undefined),undefined);
      },check);
    }
    return write({ k: "insert", t: "org_messages", row }, () =>
      sInsert("org_messages", row).then(() => undefined), undefined
    );
  },
  remove: (id: number) =>
    write({ k: "delete", t: "org_messages", id }, () =>
      sDelete("org_messages", id), undefined
    ),
};

function localMessage(message: OrgMessage): OrgMessage {
  return {...message,user_id:message.user_id || localWorkspaceOwner() || "local-user",author:message.author || "You",channel:message.channel || "general"};
}

// ===== Notifications (per-user inbox) =====
export interface Notification {
  id: number;
  actor: string;
  kind: string;
  body: string;
  link?: string;
  read: boolean;
  created_at: string;
}

export const notifs = {
  list: () =>
    online(async () => {
      const { data, error } = await sb()
        .from("notifications")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return (data ?? []) as Notification[];
    }, false),
  markRead: (id: number) =>
    online(async () => {
      const { error } = await sb()
        .from("notifications")
        .update({ read: true })
        .eq("id", id);
      if (error) throw error;
    }),
  markAllRead: () =>
    online(async () => {
      const { error } = await sb()
        .from("notifications")
        .update({ read: true })
        .eq("read", false);
      if (error) throw error;
    }),
};

export const org = {
  connections: () => online(async () => {
    const {data,error} = await cdb().rpc('filey_team_connections');
    if (error) throw new Error('Could not load team connections. Please try again.');
    return data as TeamConnections;
  }, false),
  linkCode: (orgId: string) => online(async () => {
    const {error} = await cdb().rpc('filey_link_team_code', {p_org_id:orgId});
    if (error) throw new Error('Could not link your code. Check your workspace access and try again.');
  }),
  requestJoin: (code: string) => online(async () => {
    const {data,error} = await cdb().rpc('filey_request_team_join', {p_code:code.trim().toUpperCase()});
    if (error) throw new Error('Could not request access. Check your connection and verify your email, then try again.');
    if (data?.error) throw new Error(data.error);
    if (!data?.id) throw new Error('Your request could not be confirmed. Please try again.');
  }),
  reviewJoin: (id: string, orgId: string, approve: boolean, role = 'staff', modules: string[] | null = ['team']) => online(async () => {
    const {error} = await cdb().rpc('filey_review_team_join', {p_id:id,p_org_id:orgId,p_approve:approve,p_role:role,p_modules:modules});
    if (error) throw new Error('Could not update this request. Refresh your team and try again.');
  }),
  cancelJoin: (id: string) => online(async () => {
    const {error} = await cdb().rpc('filey_cancel_team_join', {p_id:id});
    if (error) throw new Error('Could not cancel this request. Please try again.');
  }),
  get: () =>
    readCached<Organization | null>(
      "organization",
      async () => {
        const {data:id,error:orgError} = await cdb().rpc("current_org");
        if (orgError) throw orgError;
        if (!id || id === "default") return null;
        const {data,error} = await cdb().from("organizations").select("*").eq("id",id).maybeSingle();
        if (error) throw error;
        return data as Organization | null;
      },
      null
    ),
  members: () =>
    readCached<OrgMember[]>(
      "org_members",
      async () => {
        const {data,error} = await cdb().rpc("filey_team_members");
        if (error) throw error;
        return (data ?? []) as OrgMember[];
      },
      []
    ),
  /** Create a new organization; returns its id. */
  create: (name: string) =>
    online(async () => {
      const {data,error} = await cdb().rpc("filey_create_workspace",{p_name:name});
      if (error) throw error;
      return data as string;
    }),
  workspaces: () => online(async () => {
    const {data,error} = await cdb().rpc("filey_workspaces");
    if (error) throw error;
    return (data ?? []) as TeamWorkspace[];
  },false),
  switchWorkspace: (id: string) => online(async () => {
    const client = cdb();
    setWorkspaceTransition(true);
    try {
      const {error} = await client.rpc("filey_switch_workspace",{p_id:id});
      if (error) throw error;
    } finally { setWorkspaceTransition(false); }
  }),
  setRole: (memberId: number, role: string) =>
    write(
      { k: "update", t: "org_members", id: memberId, row: { role } },
      () => sUpdate("org_members", memberId, { role }, cdb()),
      undefined
    ),
  setMemberModules: (memberId: number, modules: string[] | null) =>
    write(
      { k: "update", t: "org_members", id: memberId, row: { modules } },
      () => sUpdate("org_members", memberId, { modules }, cdb()),
      undefined
    ),
  setMemberAvatar: (memberId: number, orgId: string, avatar: string | null) =>
    online(async () => {
      const { error } = await cdb().rpc("filey_set_member_avatar", { p_member_id: memberId, p_org_id: orgId, p_avatar: avatar });
      if (error) throw new Error("Could not save the team avatar. Please try again.");
    }),
  remove: (memberId: number) =>
    write({ k: "delete", t: "org_members", id: memberId }, () =>
      sDelete("org_members", memberId, cdb()), undefined
    ),
  // ----- invitations -----
  invites: () =>
    readCached<Invitation[]>(
      "invitations",
      async () => {
        const {data:id,error:orgError} = await cdb().rpc("current_org");
        if (orgError) throw orgError;
        const {data,error} = await cdb().from("invitations").select("*").eq("org_id",id).eq("status","pending").order("created_at",{ascending:false});
        if (error) throw error;
        return (data ?? []) as Invitation[];
      },
      []
    ),
  invite: (email: string, role: string, modules: string[] | null) =>
    online(() => sendTeamInvitation({email:email.trim().toLowerCase(),role,modules})),
  resendInvite: (id: string, resend: boolean) => online(() => sendTeamInvitation({invite:id,resend})),
  revokeInvite: (id: string) =>
    online(async () => {
      const { error } = await cdb().rpc("filey_revoke_invitation",{p_id:id});
      if (error) throw error;
    }),
  /** Pending invitations addressed to the signed-in user's email. */
  myInvites: () =>
    online(async () => {
      const {data,error} = await cdb().rpc("filey_my_invitations");
      if (error) throw error;
      return (data ?? []) as Invitation[];
    }, false),
  acceptInvite: (id: string) =>
    online(async () => {
      const client = cdb();
      setWorkspaceTransition(true);
      try {
        const { error } = await client.rpc("accept_invitation", { invite: id });
        if (error) throw error;
      } finally { setWorkspaceTransition(false); }
    }),
};

async function sendTeamInvitation(body: Record<string,unknown>): Promise<{id:string;status:string;error?:string}> {
  // Provider idempotency is handled by the invitation's persistent attempt id.
  const {data,error} = await invokeFn(cdb(),"team-invite",{body},0);
  if (error) {
    const response = (error as {context?:Response}).context;
    const detail = response ? await response.json().catch(() => null) : null;
    throw new Error(detail?.error || (error as Error).message || "Could not prepare invitation.");
  }
  const result = data as {id:string;status:string;error?:string};
  if (!result?.id) throw new Error(result?.error || "Could not prepare invitation.");
  return result;
}

/* ===== Links =====
 *
 * The bidirectional graph. Everything else in this file models one module's
 * records; this models the edges between them, so a purchase order can point
 * at the invoice it produced and that invoice shows the PO without a second
 * row being stored.
 *
 * Reads resolve each edge to a real label by querying the target table, which
 * is why renaming a customer keeps its links intact — the edge holds an id,
 * not a name like crm_activities.related_to does.
 */
export const links = {
  /** Every link touching this record, in both directions, newest first. */
  for: (type: EntityType, id: number) =>
    readCached<LinkedRecord[]>(
      `entity_links:${type}:${id}`,
      async () => {
        const [out, inc] = await Promise.all([
          sb()
            .from("entity_links")
            .select("*")
            .eq("from_type", type)
            .eq("from_id", id),
          sb()
            .from("entity_links")
            .select("*")
            .eq("to_type", type)
            .eq("to_id", id),
        ]);
        // A read that FAILED is not evidence there are no links. Swallowing the
        // error rendered "nothing linked here", and readCached would then store
        // that empty list as this record’s truth. Throw instead — readCached
        // falls back to the last good copy.
        if (out.error) throw out.error;
        if (inc.error) throw inc.error;
        const rows = [
          ...((out.data ?? []) as any[]).map((r) => ({ r, direction: "outgoing" as const })),
          ...((inc.data ?? []) as any[]).map((r) => ({ r, direction: "incoming" as const })),
        ];
        if (!rows.length) return [];

        // Resolve labels one table at a time rather than one row at a time —
        // a record with twenty links should cost a handful of queries, not
        // twenty. Unknown types are dropped instead of rendering a blank chip.
        const wanted = new Map<EntityType, Set<number>>();
        for (const { r, direction } of rows) {
          const t = (direction === "outgoing" ? r.to_type : r.from_type) as string;
          if (!isEntityType(t)) continue;
          const rid = Number(direction === "outgoing" ? r.to_id : r.from_id);
          (wanted.get(t) ?? wanted.set(t, new Set()).get(t)!).add(rid);
        }
        const labels = new Map<string, string>();
        await Promise.all(
          [...wanted].map(async ([t, ids]) => {
            const col = ENTITY_LABEL_COL[t];
            const { data } = await sb()
              .from(ENTITY_TABLE[t])
              .select(`id, ${col}`)
              .in("id", [...ids]);
            for (const row of (data ?? []) as any[])
              labels.set(`${t}:${row.id}`, String(row[col] ?? "").trim());
          })
        );

        return rows
          .map(({ r, direction }) => {
            const t = (direction === "outgoing" ? r.to_type : r.from_type) as string;
            if (!isEntityType(t)) return null;
            const rid = Number(direction === "outgoing" ? r.to_id : r.from_id);
            return {
              linkId: r.id,
              type: t,
              id: rid,
              // A deleted target still has an edge; say so rather than render
              // an empty chip the user cannot act on.
              label: labels.get(`${t}:${rid}`) || `${ENTITY_LABEL[t]} #${rid}`,
              kind: r.kind ?? "related",
              note: r.note ?? undefined,
              direction,
              created_at: r.created_at,
            } as LinkedRecord;
          })
          .filter((x): x is LinkedRecord => x !== null)
          .sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at));
      },
      []
    ),

  add: (
    from: { type: EntityType; id: number },
    to: { type: EntityType; id: number },
    opts: { kind?: string; note?: string } = {}
  ) => {
    const row = {
      from_type: from.type,
      from_id: from.id,
      to_type: to.type,
      to_id: to.id,
      kind: opts.kind ?? "related",
      note: opts.note ?? null,
    };
    return write({ k: "insert", t: "entity_links", row }, async () => {
      // Re-linking the same pair must be a no-op, not a second edge or a
      // constraint error. Postgres has a unique index for this, but the
      // offline shim has neither that nor upsert's onConflict — so the check
      // is done here, where both modes get it.
      const { data: dupe, error: dupeError } = await sb()
        .from("entity_links")
        .select("id")
        .eq("from_type", row.from_type)
        .eq("from_id", row.from_id)
        .eq("to_type", row.to_type)
        .eq("to_id", row.to_id)
        .eq("kind", row.kind);
      // A failed check read as "no duplicate" and fell through to the insert.
      // Offline that is the only guard there is — the shim has no unique index —
      // so one failed read left a second identical edge on the graph.
      if (dupeError) throw dupeError;
      const existing = ((dupe ?? []) as { id: number }[])[0];
      if (existing) return existing.id;

      const { data, error } = await sb()
        .from("entity_links")
        .insert(row)
        .select("id")
        .maybeSingle();
      if (error) throw error;
      return (data as { id: number } | null)?.id ?? -1;
    }, -1);
  },

  remove: (linkId: number) =>
    write({ k: "delete", t: "entity_links", id: linkId }, () =>
      sDelete("entity_links", linkId), undefined
    ),

  /** Records of one type matching a search term — what the picker offers. */
  search: async (type: EntityType, term: string, limit = 8) => {
    const col = ENTITY_LABEL_COL[type];
    let q = sb().from(ENTITY_TABLE[type]).select(`id, ${col}`).limit(limit);
    if (term.trim()) q = q.ilike(col, `%${term.trim()}%`);
    const { data, error } = await q;
    // "Nothing found" and "the search broke" look identical to someone staring
    // at an empty picker. The caller catches this and can say which it was.
    if (error) throw error;
    return ((data ?? []) as any[]).map((r) => ({
      id: Number(r.id),
      label: String(r[col] ?? "").trim() || `#${r.id}`,
    }));
  },
};

/* ===== Team comms =====
 *
 * Chat channels, a record of email actually sent, and call logs. The email and
 * call tables carry the same (entity_type, entity_id) pair the link graph uses,
 * so a customer's page can show its own correspondence without a join table
 * per module.
 */

export interface OrgChannel {
  id: number;
  name: string;
  purpose?: string | null;
  created_at: string;
}

export const channels = {
  list: () =>
    readCached<OrgChannel[]>(
      "org_channels",
      () => sList<OrgChannel>("org_channels", [{ col: "name", asc: true }]),
      []
    ),
  /** Create a channel. Names are lowercased and stripped so #Sales and
   *  #sales are the same room rather than two half-empty ones. */
  create: async (name: string, purpose?: string) => {
    const clean = name.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, "-").replace(/^-+|-+$/g, "");
    // Rejects rather than throwing synchronously: this reads as async, and a
    // caller's .catch() would never see a sync throw.
    if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(clean)) throw new Error("Use a channel name of 1 to 80 letters or numbers.");
    const row = { name: clean, purpose: purpose?.trim() || null, shared: true };
    return write({ k: "insert", t: "org_channels", row }, async () => {
      const existing = await sList<OrgChannel>("org_channels");
      const dupe = existing.find((c) => c.name === clean);
      if (dupe) return dupe.id;
      return sInsert("org_channels", row);
    }, -1);
  },
  remove: (id: number) =>
    write({ k: "delete", t: "org_channels", id }, () =>
      sDelete("org_channels", id), undefined
    ),
};

export interface EmailMessage {
  id: number;
  to_email: string;
  to_name?: string | null;
  subject: string;
  body?: string | null;
  entity_type?: string | null;
  entity_id?: number | null;
  status: string;
  error?: string | null;
  sent_at: string;
}

export const emailLog = {
  /** Everything sent, newest first. */
  list: (limit = 100) =>
    readCached<EmailMessage[]>(
      `email_messages:recent:${limit}`,
      () => sList<EmailMessage>("email_messages", [{ col: "sent_at", asc: false }], "*", null, limit),
      [], ["email_messages"]
    ),
  /** Correspondence about one record — what a customer page shows. */
  forEntity: (entityType: string, entityId: number) =>
    readCached<EmailMessage[]>(
      `email_messages:${entityType}:${entityId}`,
      async () => {
        const { data } = await sb()
          .from("email_messages")
          .select("*")
          .eq("entity_type", entityType)
          .eq("entity_id", entityId)
          .order("sent_at", { ascending: false });
        return (data ?? []) as EmailMessage[];
      },
      []
    ),
  /** Record a send. Called by the email path itself, so history accrues
   *  without every caller remembering to log. */
  record: (input: {
    to_email: string;
    to_name?: string;
    subject: string;
    body?: string;
    entity_type?: string;
    entity_id?: number;
    status?: "sent" | "failed";
    error?: string;
  }) => {
    const row = {
      to_email: input.to_email,
      to_name: input.to_name ?? null,
      subject: input.subject ?? "",
      body: input.body ?? null,
      entity_type: input.entity_type ?? null,
      entity_id: input.entity_id ?? null,
      status: input.status ?? "sent",
      error: input.error ?? null,
    };
    return write({ k: "insert", t: "email_messages", row }, () =>
      sInsert("email_messages", row), -1
    );
  },
};

export interface CallLog {
  id: number;
  direction: "outgoing" | "incoming" | "missed";
  contact_name?: string | null;
  contact_phone?: string | null;
  entity_type?: string | null;
  entity_id?: number | null;
  started_at: string;
  duration_secs: number;
  outcome?: string | null;
  notes?: string | null;
}

export const callLog = {
  list: (limit = 100) =>
    readCached<CallLog[]>(
      `call_logs:recent:${limit}`,
      () => sList<CallLog>("call_logs", [{ col: "started_at", asc: false }], "*", null, limit),
      [], ["call_logs"]
    ),
  forEntity: (entityType: string, entityId: number) =>
    readCached<CallLog[]>(
      `call_logs:${entityType}:${entityId}`,
      async () => {
        const { data } = await sb()
          .from("call_logs")
          .select("*")
          .eq("entity_type", entityType)
          .eq("entity_id", entityId)
          .order("started_at", { ascending: false });
        return (data ?? []) as CallLog[];
      },
      []
    ),
  add: (input: {
    direction?: "outgoing" | "incoming" | "missed";
    contact_name?: string;
    contact_phone?: string;
    entity_type?: string;
    entity_id?: number;
    started_at?: string;
    duration_secs?: number;
    outcome?: string;
    notes?: string;
  }) => {
    const row = {
      direction: input.direction ?? "outgoing",
      contact_name: input.contact_name ?? null,
      contact_phone: input.contact_phone ?? null,
      entity_type: input.entity_type ?? null,
      entity_id: input.entity_id ?? null,
      started_at: input.started_at ?? new Date().toISOString(),
      duration_secs: Math.max(0, Math.round(input.duration_secs ?? 0)),
      outcome: input.outcome ?? null,
      notes: input.notes ?? null,
    };
    return write({ k: "insert", t: "call_logs", row }, () =>
      sInsert("call_logs", row), -1
    );
  },
  remove: (id: number) =>
    write({ k: "delete", t: "call_logs", id }, () =>
      sDelete("call_logs", id), undefined
    ),
};


/** Project delivery and customer service share the same acknowledged, versioned record. */
export const work = {
  list: () => readCached<WorkItem[]>("work_items", () => sList<WorkItem>("work_items", [{ col: "updated_at", asc: false }]), []),
  save: async (input: WorkInput, id?: number, revision?: number): Promise<number> => {
    const row = validateWorkItem(input);
    const result = await online(async () => {
      for (const [table, linkedId] of [["crm_customers", row.customer_id], ["invoice_docs", row.invoice_id]] as const) {
        if (linkedId === null) continue;
        const { data, error } = await sb().from(table).select("id").eq("id", linkedId).single();
        if (error || !data) throw new Error("A linked customer or invoice is unavailable. Reload and select it again.");
      }
      const updated_at = new Date().toISOString();
      if (id === undefined) return sInsert("work_items", { ...row, revision: 1, updated_at });
      if (!Number.isSafeInteger(revision) || revision! < 1) throw new Error("Reload this record before saving.");
      const { data, error } = await sb().from("work_items").update({ ...row, revision: revision! + 1, updated_at }).eq("id", id).eq("revision", revision).eq("kind", row.kind).select("id").single();
      if (error || !data) throw new Error("This record changed or access was removed. Close and reopen it before applying your edits.");
      return Number(data.id);
    });
    markWrite(); notifyDataChanged();
    return result;
  },
};
