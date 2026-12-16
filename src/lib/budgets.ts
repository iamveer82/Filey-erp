// Monthly budgets: a spending cap per expense category or cost center, set against
// what the month's expenses add up to.
//
// ponytail: one JSON setting ("budgets"), like fixed assets. Counts logged expenses
// only (amounts are in AED); add purchase invoices or payroll as sources when someone
// budgets for those.

import { tools, type Expense } from "./api";
import { r2 } from "./money";

export type BudgetKind = "category" | "cost_center";
/** One budget per kind + name; saving the same pair again replaces the amount. */
export interface Budget { kind: BudgetKind; name: string; monthly: number }
export interface BudgetRow extends Budget { spent: number; left: number; used_percent: number }

export const BUDGETS_KEY = "budgets";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const costCenterOf = (e: Pick<Expense, "details">) => String(e.details?.cost_center ?? "").trim();

/** Cost centers already used on expenses, for suggestions. */
export const costCenters = (expenses: Pick<Expense, "details">[]) =>
  [...new Map(expenses.map(costCenterOf).filter(Boolean).map((c) => [c.toLowerCase(), c])).values()].sort((a, b) => a.localeCompare(b));

/** `month` is YYYY-MM. */
export function budgetReport(budgets: Budget[], expenses: Expense[], month: string): BudgetRow[] {
  const inMonth = expenses.filter((e) => String(e.expense_date ?? "").slice(0, 7) === month);
  return budgets.map((b) => {
    const spent = r2(inMonth
      .filter((e) => same(b.kind === "category" ? e.category ?? "" : costCenterOf(e), b.name))
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0));
    return { ...b, spent, left: r2(b.monthly - spent), used_percent: Math.round((spent / b.monthly) * 100) };
  });
}

/** Checked and tidied, or an error in words the owner can act on. */
export function cleanBudget(input: { kind?: unknown; name?: unknown; monthly?: unknown }): Budget {
  const name = String(input.name ?? "").trim().slice(0, 100);
  const monthly = Number(input.monthly);
  if (!name) throw new Error("Choose a category or cost center for the budget.");
  if (!Number.isFinite(monthly) || monthly <= 0 || monthly >= 1e12 || monthly !== r2(monthly))
    throw new Error("Enter a monthly budget above zero, with at most two decimals.");
  return { kind: input.kind === "cost_center" ? "cost_center" : "category", name, monthly };
}

export async function loadBudgets(): Promise<Budget[]> {
  const row = (await tools.settings()).find((r) => r.key === BUDGETS_KEY);
  if (!row?.value) return [];
  let list: unknown;
  // Never answer "no budgets" for a list that failed to read: the next save would erase it.
  try { list = JSON.parse(row.value); } catch { throw new Error("The budgets list could not be read."); }
  if (!Array.isArray(list)) throw new Error("The budgets list could not be read.");
  return list as Budget[];
}

export async function saveBudget(input: { kind?: unknown; name?: unknown; monthly?: unknown }): Promise<Budget[]> {
  const budget = cleanBudget(input);
  const list = (await loadBudgets()).filter((b) => !(b.kind === budget.kind && same(b.name, budget.name)));
  const next = [...list, budget];
  await tools.setSetting(BUDGETS_KEY, JSON.stringify(next));
  return next;
}

export async function removeBudget(kind: BudgetKind, name: string): Promise<Budget[]> {
  const next = (await loadBudgets()).filter((b) => !(b.kind === kind && same(b.name, name)));
  await tools.setSetting(BUDGETS_KEY, JSON.stringify(next));
  return next;
}

/** Budgets this expense pushed past their limit, for a warning after saving. */
export function overAfter(rows: BudgetRow[], expense: Pick<Expense, "category" | "details">): BudgetRow[] {
  return rows.filter((r) => r.left < 0 && same(r.kind === "category" ? expense.category ?? "" : costCenterOf(expense), r.name));
}
