import { useEffect, useState } from "react";
import { Plus, Send, Trash2, Copy } from "lucide-react";
import { Badge, Field } from "../../components/ui";
import { SettingsPanel, SettingsSection } from "../../components/SettingsLayout";
import { useUI } from "../../lib/ui";
import { errMsg, fmtDate } from "../../lib/format";
import { isLocalMode } from "../../lib/dataMode";
import {
  WEBHOOK_EVENTS, WEBHOOK_FORMATS, addWebhook, deleteWebhook, guessFormat, listWebhooks, setWebhookActive, testWebhook,
  type WebhookEndpoint, type WebhookFormat,
} from "../../lib/webhooks";

const formatLabel = (f: string) => WEBHOOK_FORMATS.find(([id]) => id === f)?.[1].split(" for ")[0] ?? f;

/** Owner/admin setup for sending Filey events to another system. */
export default function WebhooksPanel() {
  const { toast, confirm } = useUI();
  const [rows, setRows] = useState<WebhookEndpoint[]>([]);
  const [error, setError] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["invoice.created"]);
  // Follows the pasted address until the user picks a format themselves.
  const [format, setFormat] = useState<WebhookFormat | null>(null);
  const shape = format ?? guessFormat(url);
  const [busy, setBusy] = useState(false);
  const local = isLocalMode();

  const load = () => listWebhooks().then((r) => { setRows(r); setError(""); }).catch((e) => setError(errMsg(e)));
  useEffect(() => { if (!local) void load(); }, [local]);

  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true);
    try { await work(); toast.success(done); await load(); }
    catch (e) { toast.error(errMsg(e)); }
    finally { setBusy(false); }
  };

  return (
    <SettingsPanel>
      <SettingsSection
        title="Webhooks"
        description="Post invoices, customers, payments and orders to a Slack, Teams, Discord or Google Chat channel, or send them to your own system, as they happen. Failed deliveries retry for about a day. You can also ask the agent, for example: post new payments to our Slack."
      >
        {local ? (
          <p className="text-[13px] text-muted-foreground">Webhooks are sent from the cloud. Switch this workspace to cloud mode to use them.</p>
        ) : (
          <>
            {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
            <fieldset disabled={busy} className="space-y-3">
              <Field label="Endpoint URL">
                <input className="input" aria-label="Webhook URL" placeholder="https://hooks.slack.com/services/…" value={url} onChange={(e) => setUrl(e.target.value)} />
              </Field>
              <Field label="Send as">
                <select aria-label="Message format" className="input" value={shape} onChange={(e) => setFormat(e.target.value as WebhookFormat)}>
                  {WEBHOOK_FORMATS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </Field>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {WEBHOOK_EVENTS.map(([id, label]) => (
                  <label key={id} className="flex items-center gap-2 text-[13px]">
                    <input
                      type="checkbox"
                      checked={events.includes(id)}
                      onChange={(e) => setEvents((ev) => e.target.checked ? [...ev, id] : ev.filter((x) => x !== id))}
                    />
                    {label} <code className="text-[11px] text-muted-foreground">{id}</code>
                  </label>
                ))}
              </div>
              <button className="btn-primary" onClick={() => run(async () => { await addWebhook(url, events, shape); setUrl(""); setFormat(null); }, "Webhook added.")}>
                <Plus size={15} /> Add webhook
              </button>
            </fieldset>
          </>
        )}
      </SettingsSection>

      {!local && rows.length > 0 && (
        <SettingsSection title="Endpoints" description="Your own systems can verify each request: X-Filey-Signature is sha256= followed by the hex HMAC-SHA256 of the raw body, keyed with the endpoint's signing secret.">
          <ul className="space-y-3">
            {rows.map((w) => (
              <li key={w.id} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-all text-[13px] font-medium text-foreground">{w.url}</span>
                  <Badge tone={w.active ? "success" : "neutral"}>{w.active ? "On" : "Paused"}</Badge>
                  {w.last_status != null && (
                    <Badge tone={w.last_status >= 200 && w.last_status < 300 ? "success" : "danger"}>
                      {w.last_status >= 200 && w.last_status < 300 ? "Delivered" : w.last_error || `HTTP ${w.last_status}`}
                    </Badge>
                  )}
                </div>
                <p className="mt-1 text-[12px] text-muted-foreground">
                  {formatLabel(w.format)} · {w.events.join(", ")}{w.last_sent_at ? ` · last attempt ${fmtDate(w.last_sent_at)}` : ""}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button className="btn-ghost" disabled={busy} onClick={() => navigator.clipboard.writeText(w.secret).then(() => toast.success("Signing secret copied."), () => toast.error("Could not copy."))}>
                    <Copy size={15} /> Copy signing secret
                  </button>
                  <button className="btn-ghost" disabled={busy || !w.active} onClick={() => run(() => testWebhook(w.id), "Test sent. It arrives within a minute.")}>
                    <Send size={15} /> Send test
                  </button>
                  <button className="btn-ghost" disabled={busy} onClick={() => run(() => setWebhookActive(w.id, !w.active), w.active ? "Webhook paused." : "Webhook resumed.")}>
                    {w.active ? "Pause" : "Resume"}
                  </button>
                  <button
                    className="btn-ghost text-danger"
                    disabled={busy}
                    onClick={async () => {
                      if (await confirm({ title: "Delete webhook", message: `Stop sending events to ${w.url}? Queued deliveries are dropped.`, confirmLabel: "Delete", danger: true }))
                        await run(() => deleteWebhook(w.id), "Webhook deleted.");
                    }}
                  >
                    <Trash2 size={15} /> Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </SettingsSection>
      )}
    </SettingsPanel>
  );
}
