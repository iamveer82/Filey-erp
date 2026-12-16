import { useEffect, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, ExternalLink, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { customerMail, gmailThreadLink, type MailItem } from "../lib/customerMail";
import { errMsg, fmtDate } from "../lib/format";

/** Customer page: the latest emails to and from this customer, from the owner's Gmail. */
export default function CustomerEmails({ email }: { email?: string | null }) {
  const [mail, setMail] = useState<MailItem[] | null | undefined>(undefined);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = () => {
    if (!email) return;
    setLoading(true);
    setError("");
    customerMail(email).then(setMail).catch((e) => setError(errMsg(e))).finally(() => setLoading(false));
  };
  useEffect(load, [email]);

  if (!email) return <p className="text-sm text-muted-foreground">Add this customer's email address to see your emails with them.</p>;
  if (mail === null)
    return <p className="text-sm text-muted-foreground">Connect Gmail under <Link className="underline" to="/integrations">Integrations</Link> to see the emails you and this customer send each other.</p>;

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">From your Gmail · {email}</p>
        <button type="button" className="btn-ghost h-8 text-xs" onClick={load} disabled={loading}><RefreshCw size={13} /> {loading ? "Checking…" : "Refresh"}</button>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {mail && mail.length === 0 && <p className="text-sm text-muted-foreground">No emails with this customer in your Gmail.</p>}
      {mail && mail.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border bg-card">
          {mail.map((m) => (
            <li key={m.id} className="flex items-start gap-3 px-3 py-2.5">
              <span className="mt-0.5 text-muted-foreground" title={m.incoming ? "From the customer" : "Sent by you"}>
                {m.incoming ? <ArrowDownLeft size={15} aria-label="Received" /> : <ArrowUpRight size={15} aria-label="Sent" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-sm font-medium text-ink">{m.subject}</span>
                  {m.at && <span className="shrink-0 text-xs text-muted-foreground">{fmtDate(m.at.slice(0, 10))}</span>}
                </span>
                <span className="block truncate text-xs text-muted-foreground">{m.snippet}</span>
              </span>
              {m.thread && (
                <a href={gmailThreadLink(m.thread)} target="_blank" rel="noreferrer" className="btn-ghost h-8 shrink-0 text-xs" aria-label={`Open "${m.subject}" in Gmail to reply`}>
                  <ExternalLink size={13} /> Reply
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
