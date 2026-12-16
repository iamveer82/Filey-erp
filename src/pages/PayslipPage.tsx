import { useCallback, useEffect, useRef, useState } from "react";
import { taxRegimeFor } from "../lib/taxRegimes";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Download, Save, Check } from "lucide-react";
import {
  hr,
  billing,
  tools,
  type Employee,
  type CompanyProfile,
  type Payroll,
} from "../lib/api";
import { companyCountry } from "../lib/companyCountry";
import {
  DEFAULT_INDIA_PAYROLL, INDIA_PAYROLL_KEY, PAYROLL_BREAKDOWN_KEY, breakdownKey, deductionLines, parseBreakdowns,
  parseIndiaPayroll, saveBreakdowns, statutoryDeductions, type DeductionBreakdown, type IndiaPayrollSettings,
} from "../lib/indiaPayroll";
import { aed, numInput, getDisplayCurrency, todayYmd } from "../lib/format";
import { downloadElementAsPdf } from "../lib/pdfTools";
import { PageHeader, ErrorBanner } from "../components/ui";
import { useUI } from "../lib/ui";

export default function PayslipPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { toast, confirm } = useUI();
  const ref = useRef<HTMLDivElement>(null);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [company, setCompany] = useState<CompanyProfile | null>(null);
  const [month, setMonth] = useState(() => todayYmd().slice(0, 7));
  /** This month's basic, when it differs from the saved monthly salary (unpaid leave, a raise, part month). */
  const [draftBasic, setBasic] = useState<number | null>(null);
  const [draftAllowances, setAllowances] = useState(0);
  const [draftDeductions, setDeductions] = useState(0);
  /** India: this month's PF / ESI / PT when typed by hand; unset = from the payroll settings. */
  const [draftStat, setDraftStat] = useState<{ pf?: number; esi?: number; pt?: number }>({});
  const [statSettings, setStatSettings] = useState<IndiaPayrollSettings>(DEFAULT_INDIA_PAYROLL);
  const [splits, setSplits] = useState<Record<string, DeductionBreakdown>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [payrollError, setPayrollError] = useState("");
  /** Payroll already recorded for this employee, so a period cannot be paid
   *  twice — runPayroll posts to the ledger, and a second run would double the
   *  expense and the cash credit with nothing to show it was a mistake. */
  const [payroll, setPayroll] = useState<Payroll[]>([]);
  const [saving, setSaving] = useState(false);
  const operation = useRef(false);
  const loadVersion = useRef(0);
  const historyVersion = useRef(0);

  const loadPayroll = useCallback(() => {
    const version = loadVersion.current;
    const history = ++historyVersion.current;
    const current = () => version === loadVersion.current && history === historyVersion.current;
    return hr.payroll()
      .then((rows) => { if (current()) { setPayroll(rows); setPayrollError(""); } })
      .catch(() => {
        if (current()) setPayrollError("Payroll history could not be checked. Refresh it before recording or downloading a payslip.");
      });
  }, []);

  useEffect(() => {
    const version = ++loadVersion.current;
    const current = () => version === loadVersion.current;
    setLoading(true);
    setEmployee(null);
    setCompany(null);
    setPayroll([]);
    setLoadError("");
    setPayrollError("");
    setBasic(null);
    setAllowances(0);
    setDeductions(0);
    setDraftStat({});
    Promise.all([
      hr.employees().then((list) => {
        if (current()) setEmployee(list.find((e) => e.id === Number(id)) ?? null);
      }),
      billing.getCompany().then((profile) => { if (current()) setCompany(profile); }).catch(() => {}),
      tools.settings().then((rows) => {
        if (!current()) return;
        setStatSettings(parseIndiaPayroll(rows.find((r) => r.key === INDIA_PAYROLL_KEY)?.value));
        setSplits(parseBreakdowns(rows.find((r) => r.key === PAYROLL_BREAKDOWN_KEY)?.value));
      }).catch(() => {}),
      loadPayroll(),
    ]).catch(() => { if (current()) setLoadError("Could not load this employee. Please reopen the payslip."); }).finally(() => { if (current()) setLoading(false); });
    return () => { if (current()) ++loadVersion.current; };
  }, [id, loadPayroll]);

  if (loading) return <div className="p-10 text-center text-muted-foreground">Loading…</div>;
  if (loadError) return <ErrorBanner message={loadError} />;
  if (!employee) return <div className="p-10 text-center text-muted-foreground">Employee not found.</div>;

  const recorded = payroll.find((p) => Number(p.employee_id) === employee.id && p.period === month);
  // A recorded period is a financial snapshot, independent of later salary edits.
  const basic = recorded?.basic ?? draftBasic ?? employee.salary ?? 0;
  const allowances = recorded?.allowances ?? draftAllowances;
  const india = !!company && companyCountry(company) === "IN";
  const auto = statutoryDeductions({ employeeId: employee.id, basic, gross: basic + allowances, month, settings: statSettings });
  const stat = india ? { pf: draftStat.pf ?? auto.pf, esi: draftStat.esi ?? auto.esi, pt: draftStat.pt ?? auto.pt } : { pf: 0, esi: 0, pt: 0 };
  const deductions = recorded?.deductions ?? Math.round((draftDeductions + stat.pf + stat.esi + stat.pt) * 100) / 100;
  const net = recorded?.net_pay ?? basic + allowances - deductions;
  const split: DeductionBreakdown | null = recorded ? splits[breakdownKey(employee.id, month)] ?? null
    : india && stat.pf + stat.esi + stat.pt > 0 ? { ...stat, other: draftDeductions } : null;
  const record = async () => {
    await hr.runPayroll(employee.id, month, basic, allowances, deductions);
    if (split) await saveBreakdowns({ [breakdownKey(employee.id, month)]: split }).then(() => setSplits((s) => ({ ...s, [breakdownKey(employee.id, month)]: split }))).catch(() => {});
  };
  const validPeriod = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  const periodLabel = validPeriod ? new Date(month + "-01T12:00:00").toLocaleDateString("en", {
    month: "long",
    year: "numeric",
  }) : "Select a month";

  const download = async () => {
    if (operation.current || payrollError || !validPeriod) return;
    const src = ref.current?.querySelector(".invoice-print") as HTMLElement | null;
    if (!src) {
      // Never leave the button doing nothing, and never open print for a download.
      toast.error("The payslip preview is not ready yet. Try again in a moment.");
      return;
    }
    operation.current = true;
    setSaving(true);
    // Capture from a full A4-width off-screen sheet, not the narrow preview
    // card. The exporter measures the node it is given and strips its
    // padding, so a card-sized node produced a card-sized page whose text
    // ran clipped into the right edge. Same content, real document geometry:
    // A4 width, the card's padding kept on an inner node the exporter never
    // touches.
    const holder = document.createElement("div");
    holder.setAttribute("aria-hidden", "true");
    holder.style.cssText =
      "position:fixed;left:-10000px;top:0;width:794px;background:#ffffff;";
    const sheet = document.createElement("div");
    sheet.setAttribute("data-pdf-single", "true");
    sheet.style.cssText =
      "width:794px;min-height:1123px;background:#ffffff;box-sizing:border-box;";
    const card = src.cloneNode(true) as HTMLElement;
    card.style.width = "100%";
    card.style.borderRadius = "0";
    card.style.border = "none";
    sheet.appendChild(card);
    holder.appendChild(sheet);
    document.body.appendChild(holder);
    try {
      const saved = await downloadElementAsPdf(
        sheet,
        `Payslip-${employee.name}-${month}`
      );
      // Generating a payslip IS recording it: the PDF only existed as a file
      // while the payroll history stayed empty and monthly payroll read zero.
      // Guarded by the same `recorded` lookup as the button, so a period can
      // never be posted twice.
      if (saved && !recorded) {
        try {
          await record();
          await loadPayroll();
          toast.success(`Payslip recorded for ${periodLabel}.`);
        } catch (e) {
          toast.error(
            e instanceof Error ? e.message : "PDF saved, but recording it failed."
          );
        }
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not export the payslip.");
    } finally {
      holder.remove();
      operation.current = false;
      setSaving(false);
    }
  };

  /** Save the payslip as a payroll record.
   *
   *  Downloading a PDF was the only thing this page did, so a payslip existed
   *  as a file and nowhere else: the employee's payroll history stayed empty,
   *  monthly payroll read zero, and the agent's list_payroll saw nothing. */
  const save = async () => {
    if (recorded || operation.current || payrollError || !validPeriod) return;
    operation.current = true;
    setSaving(true);
    try {
      const ok = await confirm({
        title: "Record this payslip?",
        message: `${employee.name} - ${periodLabel}, net ${aed(net)}. This posts the salary to your accounts as an expense paid from cash.`,
        confirmLabel: "Record payslip",
      });
      if (!ok) return;
      await record();
      await loadPayroll();
      toast.success(`Payslip recorded for ${periodLabel}.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not record the payslip.");
    } finally {
      operation.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="">
      <PageHeader
        title={`Payslip - ${employee.name}`}
        subtitle={periodLabel}
        action={
          <div className="flex flex-wrap gap-2">
            <button className="btn-ghost" onClick={() => nav("/people")}>
              <ArrowLeft size={15} /> Back
            </button>
            <button className="btn-ghost" aria-label="Download PDF" disabled={saving || !!payrollError || !validPeriod} onClick={() => void download()}>
              <Download size={15} /> PDF
            </button>
            <button
              className="btn-primary"
              aria-label={recorded ? "Saved payslip" : saving ? "Saving payslip…" : "Save payslip"}
              onClick={save}
              disabled={!!recorded || saving || !!payrollError || !validPeriod}
              title={
                recorded
                  ? "Already recorded for this month"
                  : "Save this payslip to payroll"
              }
            >
              {recorded ? <Check size={15} /> : <Save size={15} />}
              {recorded ? "Saved" : saving ? "Saving…" : "Save"}
            </button>
          </div>
        }
      />

      {payrollError && <div className="mb-4"><ErrorBanner message={payrollError} /><button className="btn-ghost mt-2" onClick={() => void loadPayroll()}>Refresh payroll history</button></div>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Left: editor */}
        <div className="space-y-4">
          <div className="card p-5 space-y-4">
            <div>
              <label htmlFor="payslip-month" className="label">Month</label>
              <input
                id="payslip-month"
                type="month"
                className="input"
                disabled={saving}
                value={month}
                onChange={(e) => { setMonth(e.target.value); setBasic(null); setAllowances(0); setDeductions(0); setDraftStat({}); }}
              />
            </div>
            <div>
              <label htmlFor="payslip-basic" className="label">Basic Salary ({getDisplayCurrency()})</label>
              <input
                id="payslip-basic"
                type="number"
                min="0"
                step="any"
                className="input"
                value={draftBasic === null ? basic || "" : draftBasic || ""}
                disabled={saving || !!recorded}
                onChange={(e) => setBasic(numInput(e.target.value))}
              />
              {!recorded && draftBasic !== null && draftBasic !== (employee.salary ?? 0) && (
                <p className="mt-1 text-xs text-muted-foreground">
                  This month only. The monthly salary stays {aed(employee.salary ?? 0)}.{" "}
                  <button type="button" className="underline" onClick={() => setBasic(null)}>Use monthly salary</button>
                </p>
              )}
            </div>
            <div>
              <label htmlFor="payslip-allowances" className="label">Allowances ({getDisplayCurrency()})</label>
              <input
                id="payslip-allowances"
                type="number"
                className="input"
                value={allowances || ""}
                disabled={saving || !!recorded}
                onChange={(e) => setAllowances(numInput(e.target.value))}
              />
            </div>
            <div>
              <label htmlFor="payslip-deductions" className="label">{india ? "Other deductions" : "Deductions"} ({getDisplayCurrency()})</label>
              <input
                id="payslip-deductions"
                type="number"
                className="input"
                value={(recorded ? split ? split.other ?? 0 : deductions : draftDeductions) || ""}
                disabled={saving || !!recorded}
                onChange={(e) => setDeductions(numInput(e.target.value))}
              />
            </div>
            {india && !recorded && (
              <div className="grid grid-cols-3 gap-2">
                {([["pf", "EPF"], ["esi", "ESI"], ["pt", "Professional tax"]] as const).map(([k, label]) => (
                  <div key={k}>
                    <label htmlFor={`payslip-${k}`} className="label">{label}</label>
                    <input id={`payslip-${k}`} type="number" min="0" className="input" value={stat[k] || ""} disabled={saving}
                      onChange={(e) => setDraftStat({ ...draftStat, [k]: numInput(e.target.value) })} />
                  </div>
                ))}
                <p className="col-span-3 text-xs text-muted-foreground">Worked out from the PF, ESI and PT settings under People → Run payroll. Change any amount for this month.</p>
              </div>
            )}
            <div className="border-t border-border pt-3 flex items-center justify-between">
              <span className="text-sm font-medium text-muted-foreground">Net Pay</span>
              <span className="text-lg font-semibold text-foreground tabular-nums">{aed(net)}</span>
            </div>
          </div>
        </div>

        {/* Right: live preview */}
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="text-[13px] text-muted-foreground mb-3">Preview</div>
          <div ref={ref}>
            <div
              className="invoice-print bg-white text-black rounded-xl border border-brand-200 p-6"
              data-pdf-single="true"
            >
              <div className="flex items-start justify-between mb-4">
                <div>
                  {company?.logo && (
                    <img src={company.logo} alt="" className="h-10 mb-2 object-contain" />
                  )}
                  <p className="font-semibold text-lg">{company?.name || "Company"}</p>
                  {company?.address && (
                    <p className="text-xs text-gray-500">{company.address}</p>
                  )}
                  {company?.trn && <p className="text-xs text-gray-500">{taxRegimeFor(company.currency, company.country_code).trnLabel}: {company.trn}</p>}
                </div>
                <div className="text-end">
                  <p className="font-semibold tracking-wide">PAYSLIP</p>
                  <p className="text-xs text-gray-500">{periodLabel}</p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1 text-sm border-t border-b border-gray-200 py-3 mb-3">
                <div><span className="text-gray-500">Employee: </span>{employee.name}</div>
                <div><span className="text-gray-500">Code: </span>{employee.employee_code || "—"}</div>
                <div><span className="text-gray-500">Department: </span>{employee.department || "—"}</div>
                <div><span className="text-gray-500">Position: </span>{employee.position || "—"}</div>
              </div>
              <table className="w-full text-sm">
                <tbody>
                  <tr className="border-b border-gray-100">
                    <td className="py-1.5">Basic Salary</td>
                    <td className="py-1.5 text-end tabular-nums">{aed(basic)}</td>
                  </tr>
                  <tr className="border-b border-gray-100">
                    <td className="py-1.5">Allowances</td>
                    <td className="py-1.5 text-end tabular-nums">{aed(allowances)}</td>
                  </tr>
                  {deductionLines(deductions, split).map(([label, value]) => (
                    <tr key={label} className="border-b border-gray-100">
                      <td className="py-1.5">{label}</td>
                      <td className="py-1.5 text-end tabular-nums">{aed(-value)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="font-semibold">
                    <td className="py-2">Net Pay</td>
                    <td className="py-2 text-end tabular-nums">{aed(net)}</td>
                  </tr>
                </tfoot>
              </table>
              <p className="text-[11px] text-gray-400 mt-6">
                Computer-generated payslip - no signature required.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
