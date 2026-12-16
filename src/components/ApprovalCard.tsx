import { useEffect, useState } from "react";
import { ChevronRight, FileText } from "lucide-react";
import { FileySpinner } from "./FileySpinner";
import { describeApproval, expiresIn } from "../lib/approvalView";
import { cn } from "../lib/format";

/** One action waiting for the owner's OK, in the chat. A message shows as the reader will
 *  get it (who, the text, the file); anything else shows the figure, what it is for and the
 *  action. Two plain buttons; the top line opens every argument. */
export default function ApprovalCard({
  tool,
  args,
  expiresAt,
  from,
  busy,
  onApprove,
  onDecline,
}: {
  tool: string;
  args: Record<string, unknown>;
  /** When the request lapses (review queue, channel proposals). Omitted: no expiry. */
  expiresAt?: number;
  /** Which automation asked, for queued requests. */
  from?: string;
  busy?: boolean;
  onApprove: () => void;
  onDecline: () => void;
}) {
  const view = describeApproval(tool, args);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const expiry = expiresAt ? expiresIn(expiresAt, now) : null;
  const message = view.message;
  const toggle = (label: string, className: string) => (
    <button type="button" className={className} aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <span className="truncate">{label}</span>
      {message && expiry && <span className="shrink-0">{expiry}</span>}
      <ChevronRight size={16} className={cn("shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
    </button>
  );

  return (
    <section className="filey-approval-card" aria-label={message ? `${view.verb} message?` : "Approve action"}>
      {message ? (
        <>
          {toggle([message.to && `To ${message.to}`, message.via || view.action, from && `from ${from}`].filter(Boolean).join(" · "), "filey-approval-to")}
          {message.subject && <p className="filey-approval-subject">{message.subject}</p>}
          <p className="filey-approval-body">{message.body}</p>
        </>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-3">
            <p className="filey-approval-headline">{view.headline}</p>
            {expiry && <span className="shrink-0 text-xs text-muted-foreground">{expiry}</span>}
          </div>
          {(view.subtitle || from) && (
            <p className="mt-0.5 truncate text-sm text-muted-foreground">
              {[view.subtitle, from ? `from ${from}` : ""].filter(Boolean).join(" · ")}
            </p>
          )}
          {toggle(view.headline === view.action ? "Details" : view.action, "filey-approval-row")}
        </>
      )}
      {open && view.details.length > 0 && (
        <dl className="filey-approval-details">
          {view.details.map(([label, value]) => (
            <div key={label} className="flex gap-2">
              <dt className="shrink-0 capitalize text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {view.attachment && (
        <div className="filey-approval-file">
          <span className="filey-approval-file-icon"><FileText size={15} /></span>
          <span className="truncate">{view.attachment}</span>
        </div>
      )}
      <div className="filey-approval-actions">
        <button type="button" className="filey-approval-decline" disabled={busy} onClick={onDecline}>
          Not now
        </button>
        <button type="button" className="filey-approval-approve" disabled={busy} onClick={onApprove}>
          {busy ? <FileySpinner size={14} /> : null} {view.verb}
        </button>
      </div>
    </section>
  );
}
