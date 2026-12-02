import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, Circle, X } from "lucide-react";

type Step = { done: boolean; label: string; hint: string; to: string };

/** First-run steps from an empty workspace to a first invoice. Each step is
 *  done when the data says so, not when it is clicked. */
export function gettingStartedSteps(company: { name?: string; address?: string; country_code?: string } | null,
  customers: number, invoices: number): Step[] {
  return [
    {
      done: !!company?.name?.trim() && company.name.trim() !== "My Company" && !!company.address?.trim() && !!company.country_code,
      label: "Add your company details",
      hint: "Name, address, country and tax ID print on every document.",
      to: "/settings?section=company",
    },
    { done: customers > 0, label: "Add your first customer", hint: "Or import them from a CSV.", to: "/customers?new=1" },
    { done: invoices > 0, label: "Create your first invoice", hint: "Tax, totals and numbering are filled in for you.", to: "/invoicing?new=1" },
  ];
}

export default function GettingStarted({ steps, storageKey }: { steps: Step[]; storageKey: string }) {
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(storageKey) === "1"; } catch { return false; }
  });
  const left = steps.filter((s) => !s.done).length;
  if (hidden || !left) return null;
  const dismiss = () => {
    setHidden(true);
    try { localStorage.setItem(storageKey, "1"); } catch { /* the card just comes back next time */ }
  };
  return (
    <section aria-label="Get started" className="mb-4 rounded-xl border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-ink">Get started</p>
          <p className="mt-0.5 text-[12.5px] text-brand-500">{steps.length - left} of {steps.length} done</p>
        </div>
        <button className="btn-ghost h-8 w-8 p-0" aria-label="Hide getting started" onClick={dismiss}><X size={15} /></button>
      </div>
      <ol className="mt-3 grid gap-2 sm:grid-cols-3">
        {steps.map((s) => (
          <li key={s.label}>
            <Link to={s.to} className="flex h-full gap-2.5 rounded-lg border border-border p-3 hover:bg-hover">
              {s.done
                ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-success" aria-label="Done" />
                : <Circle size={16} className="mt-0.5 shrink-0 text-brand-400" aria-label="To do" />}
              <span>
                <span className={`block text-[13px] font-medium ${s.done ? "text-brand-500 line-through" : "text-ink"}`}>{s.label}</span>
                <span className="block text-[12px] text-brand-500">{s.hint}</span>
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}
