import { describe, expect, it } from "vitest";
import { budgetReport, cleanBudget, costCenters, overAfter, type Budget } from "../budgets";
import type { Expense } from "../api";

const ex = (id: number, category: string, amount: number, date: string, cost_center?: string) =>
  ({ id, category, amount, expense_date: date, details: cost_center ? { cost_center } : null }) as unknown as Expense;

describe("budgets", () => {
  const expenses = [
    ex(1, "Marketing", 600, "2026-12-02"),
    ex(2, "marketing", 500, "2026-12-20", "Dubai branch"),
    ex(3, "Marketing", 900, "2026-11-30"),
    ex(4, "Rent", 3000, "2026-12-01", "dubai branch"),
  ];
  const budgets: Budget[] = [
    { kind: "category", name: "Marketing", monthly: 1000 },
    { kind: "cost_center", name: "Dubai Branch", monthly: 5000 },
  ];

  it("counts only the month's expenses, matching names without case", () => {
    const [marketing, dubai] = budgetReport(budgets, expenses, "2026-12");
    expect(marketing).toMatchObject({ spent: 1100, left: -100, used_percent: 110 });
    expect(dubai).toMatchObject({ spent: 3500, left: 1500, used_percent: 70 });
  });

  it("names the budgets an expense pushed over", () => {
    const rows = budgetReport(budgets, expenses, "2026-12");
    expect(overAfter(rows, { category: "Marketing", details: null }).map(r => r.name)).toEqual(["Marketing"]);
    expect(overAfter(rows, { category: "Rent", details: null })).toEqual([]);
  });

  it("checks what the owner enters", () => {
    expect(cleanBudget({ kind: "cost_center", name: "  Projects ", monthly: 250.5 })).toEqual({ kind: "cost_center", name: "Projects", monthly: 250.5 });
    expect(() => cleanBudget({ name: "", monthly: 10 })).toThrow(/category or cost center/);
    expect(() => cleanBudget({ name: "Rent", monthly: 0 })).toThrow(/above zero/);
    expect(() => cleanBudget({ name: "Rent", monthly: 1.234 })).toThrow(/two decimals/);
  });

  it("lists cost centers once each", () => {
    expect(costCenters(expenses)).toEqual(["dubai branch"]);
  });
});
