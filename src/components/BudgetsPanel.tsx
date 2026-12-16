import { useEffect, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import { ErrorBanner, Field } from "./ui";
import { SelectMenu } from "./ui-menu";
import { useUI } from "../lib/ui";
import { fin, type Expense } from "../lib/api";
import { aed, errMsg, numInput, todayYmd } from "../lib/format";
import { EXPENSE_CATEGORIES } from "../lib/expenseDetails";
import { budgetReport, costCenters, loadBudgets, removeBudget, saveBudget, type Budget, type BudgetKind } from "../lib/budgets";

/** Accounting → Budgets: a monthly cap per expense category or cost center, and how much
 *  of it the month's expenses have used. */
export default function BudgetsPanel() {
  const { toast } = useUI();
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [month, setMonth] = useState(todayYmd().slice(0, 7));
  const [kind, setKind] = useState<BudgetKind>("category");
  const [name, setName] = useState("");
  const [monthly, setMonthly] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([loadBudgets(), fin.expenses()])
      .then(([b, e]) => { setBudgets(b); setExpenses(e); setError(""); })
      .catch((e) => setError(errMsg(e)))
      .finally(() => setLoading(false));
  }, []);

  const rows = useMemo(() => budgetReport(budgets, expenses, month), [budgets, expenses, month]);
  const suggestions = kind === "category" ? EXPENSE_CATEGORIES : costCenters(expenses);
  const total = (pick: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + pick(r), 0);

  const act = async (work: () => Promise<Budget[]>, done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setBudgets(await work());
      toast.success(done);
      return true;
    } catch (e) {
      toast.error(errMsg(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (await act(() => saveBudget({ kind, name, monthly }), `Budget for ${name.trim()} saved.`)) { setName(""); setMonthly(0); }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-muted">
          {rows.length === 0
            ? "Set how much each category or cost center may spend in a month. Expenses count against it."
            : `Budgeted ${aed(total((r) => r.monthly))} · spent ${aed(total((r) => r.spent))} · ${rows.filter((r) => r.left < 0).length} over`}
        </p>
        <Field label="Month">
          <input type="month" aria-label="Budget month" className="input" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        </Field>
      </div>

      {error && <div className="mb-4"><ErrorBanner message={error} /></div>}

      {loading ? null : rows.length > 0 && (
        <div className="mb-6 overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full min-w-[560px] text-sm">
            <thead><tr className="border-b border-border text-start text-[11px] uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-2 font-medium">Budget</th>
              <th className="px-3 py-2 text-end font-medium">Monthly</th>
              <th className="px-3 py-2 text-end font-medium">Spent</th>
              <th className="px-3 py-2 text-end font-medium">Left</th>
              <th className="px-3 py-2 font-medium">Used</th>
              <th className="w-10" />
            </tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={`${r.kind}:${r.name}`} className="border-b border-border last:border-0">
                <td className="px-3 py-2"><span className="font-medium text-ink">{r.name}</span> <span className="ms-1 text-xs text-muted">{r.kind === "category" ? "Category" : "Cost center"}</span></td>
                <td className="px-3 py-2 text-end tabular-nums">{aed(r.monthly)}</td>
                <td className="px-3 py-2 text-end tabular-nums">{aed(r.spent)}</td>
                <td className={`px-3 py-2 text-end tabular-nums ${r.left < 0 ? "text-danger" : ""}`}>{aed(r.left)}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${r.name} budget used`} aria-valuenow={r.used_percent} aria-valuemin={0} aria-valuemax={100}>
                      <div className={`h-full ${r.left < 0 ? "bg-danger" : r.used_percent >= 80 ? "bg-warning" : "bg-primary"}`} style={{ width: `${Math.min(100, r.used_percent)}%` }} />
                    </div>
                    <span className="text-xs tabular-nums text-muted">{r.used_percent}%</span>
                  </div>
                </td>
                <td className="px-1">
                  <button type="button" className="btn-ghost h-8 w-8 !p-0" aria-label={`Remove ${r.name} budget`} disabled={busy}
                    onClick={() => void act(() => removeBudget(r.kind, r.name), `Budget for ${r.name} removed.`)}><Trash2 size={14} /></button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      <fieldset disabled={busy || loading || !!error} className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:grid-cols-[160px_minmax(0,1fr)_160px_auto] sm:items-end">
        <Field label="Budget for">
          <SelectMenu ariaLabel="Budget for" value={kind} onChange={(v) => { setKind(v as BudgetKind); setName(""); }}
            options={[{ value: "category", label: "Category" }, { value: "cost_center", label: "Cost center" }]} />
        </Field>
        <Field label={kind === "category" ? "Category" : "Cost center"}>
          <input aria-label="Budget name" className="input" list="budget-names" maxLength={100} value={name} onChange={(e) => setName(e.target.value)}
            placeholder={kind === "category" ? "e.g. Marketing" : "e.g. Dubai branch"} />
          <datalist id="budget-names">{suggestions.map((s) => <option key={s} value={s} />)}</datalist>
        </Field>
        <Field label="Per month (AED)">
          <input type="number" min={0} step="0.01" aria-label="Monthly budget" className="input" value={monthly || ""} onChange={(e) => setMonthly(numInput(e.target.value))} />
        </Field>
        <button type="button" className="btn-primary" onClick={() => void add()}>Save budget</button>
      </fieldset>
    </div>
  );
}
