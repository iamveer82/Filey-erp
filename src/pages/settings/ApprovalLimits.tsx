import { useEffect, useState } from "react";
import { Field } from "../../components/ui";
import { SettingsSection } from "../../components/SettingsLayout";
import { useUI } from "../../lib/ui";
import { errMsg, numInput } from "../../lib/format";
import { approvalState, setApprovalLimits, type ApprovalState } from "../../lib/approvals";

/** Owner-set limits above which a purchase order or expense needs an owner or admin. */
export default function ApprovalLimits() {
  const { toast } = useUI();
  const [state, setState] = useState<ApprovalState | null>(null);
  const [purchase, setPurchase] = useState(0);
  const [expense, setExpense] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    approvalState().then((s) => { setState(s); setPurchase(s.purchase); setExpense(s.expense); }).catch(() => {});
  }, []);
  if (!state?.ready) return null;

  const save = async () => {
    setBusy(true);
    try {
      await setApprovalLimits({ purchase, expense });
      setState(await approvalState());
      toast.success("Approval limits saved.");
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Approval limits"
      description={`Above these amounts (in ${state.currency}, your company currency) a purchase order needs an owner or admin to approve it before it is sent, and only an owner or admin can record the expense. Orders and expenses in other currencies are converted at the rates of the day you save. Leave at 0 for no limit.`}
    >
      <fieldset disabled={busy || !state.owner} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={`Purchase orders above (${state.currency})`}>
          <input type="number" min={0} aria-label="Purchase approval limit" className="input" value={purchase || ""} placeholder="No limit" onChange={(e) => setPurchase(numInput(e.target.value))} />
        </Field>
        <Field label={`Expenses above (${state.currency})`}>
          <input type="number" min={0} aria-label="Expense approval limit" className="input" value={expense || ""} placeholder="No limit" onChange={(e) => setExpense(numInput(e.target.value))} />
        </Field>
      </fieldset>
      {state.owner ? (
        <button className="btn-primary" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save limits"}</button>
      ) : (
        <p className="text-[13px] text-muted-foreground">Only the workspace owner can change these.</p>
      )}
    </SettingsSection>
  );
}
