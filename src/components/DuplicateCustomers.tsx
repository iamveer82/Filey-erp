import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Copy } from "lucide-react";
import { crm, type CrmCustomer } from "../lib/api";
import { findDuplicates } from "../lib/marketing";
import { useUI } from "../lib/ui";
import { errMsg } from "../lib/format";

const label = (c: CrmCustomer) => c.company || c.name;

/** Customers that look like the same business, with a merge the user steers:
 *  they pick the record to keep, the rest fold into it. */
export default function DuplicateCustomers({ customers, onMerged }: { customers: CrmCustomer[]; onMerged: () => void }) {
  const { toast, confirm } = useUI();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const groups = findDuplicates(customers.map((customer) => ({ customer })));
  if (!groups.length) return null;

  const merge = async (keep: CrmCustomer, others: CrmCustomer[]) => {
    const many = others.length > 1;
    const ok = await confirm({
      title: "Merge customers",
      message: `Keep "${label(keep)}" and merge ${others.map((o) => `"${label(o)}"`).join(", ")} into it? `
        + `Invoices, quotes, orders, deals, contacts, notes and advances move to "${label(keep)}", `
        + `empty details are filled in from the other record${many ? "s" : ""}, and ${many ? "those records are" : "that record is"} deleted. This can't be undone.`,
      confirmLabel: "Merge",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      for (const o of others) await crm.mergeCustomers(keep.id, o.id);
      toast.success(`Merged into ${label(keep)}.`);
    } catch (e) {
      toast.error(`Merge stopped: ${errMsg(e)} Run it again to finish.`);
    } finally {
      setBusy(false);
      onMerged();
    }
  };

  return (
    <div className="mt-4 rounded-xl border border-border bg-card p-4">
      <p className="flex items-center gap-2 text-sm font-medium text-ink">
        <Copy size={15} className="text-brand-400" />
        {groups.length} possible duplicate{groups.length > 1 ? "s" : ""}
      </p>
      <p className="mt-0.5 text-[12.5px] text-brand-500">
        Same business on more than one record. Pick the one to keep and the others merge into it.
      </p>
      <ul className="mt-3 space-y-3">
        {groups.slice(0, 8).map((g) => (
          <li key={`${g.reason}-${g.key}`} className="text-[12.5px]">
            <span className="text-brand-500">{g.reason}:</span>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
              {g.leads.map(({ customer: c }) => (
                <span key={c.id} className="inline-flex items-center gap-2">
                  <button className="text-ink underline underline-offset-2 cursor-pointer" onClick={() => nav(`/customers/${c.id}`)}>
                    {label(c)}
                  </button>
                  <button
                    className="btn-ghost h-7 px-2 text-[12px]"
                    disabled={busy}
                    onClick={() => merge(c, g.leads.map((l) => l.customer).filter((o) => o.id !== c.id))}
                  >
                    Keep this one
                  </button>
                </span>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
