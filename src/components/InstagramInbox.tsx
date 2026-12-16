import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { MessageCircle, Plus, RefreshCw, Send, Trash2, Zap } from "lucide-react";
import { useUI } from "../lib/ui";
import { cn, errMsg } from "../lib/format";
import { Badge, EmptyState, ErrorBanner, Switch } from "./ui";
import {
  deleteAutoReply, igTime, instagramActivity, instagramConnected, listMessages, listThreads, loadAutoReplies, markSeen,
  saveAutoReply, sendDm, type IgAutoReply, type IgMessage, type IgThread,
} from "../lib/instagramInbox";
import { instagram, metaInstagram, type IgConnection } from "../lib/instagram";

const InstagramDmPanel = lazy(() => import("./InstagramDmPanel"));
type View = "inbox" | "automations" | "backup";

const when = (value: string) => {
  const at = igTime(value);
  if (!at) return "";
  const date = new Date(at);
  return Date.now() - at < 86_400_000 ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString();
};

/** Where the inbox reads and sends: Filey's Meta app first, Composio as the backup. */
interface InboxSource {
  label: string;
  threads: () => Promise<IgThread[]>;
  messages: (threadId: string) => Promise<IgMessage[]>;
  send: (recipientId: string, text: string) => Promise<unknown>;
  seen?: (recipientId: string) => Promise<void>;
}
const metaSource = (c: IgConnection): InboxSource => ({
  label: `@${c.ig_username} · Meta`,
  threads: () => instagram.threads(c.id),
  messages: (threadId) => instagram.messages(c.id, threadId),
  send: (to, text) => instagram.send(c.id, to, text),
});
const composioSource: InboxSource = { label: "Composio (backup)", threads: listThreads, messages: listMessages, send: sendDm, seen: markSeen };

/** Marketing → Instagram DMs. Meta is the main route: Filey's own Meta app runs automations on the
 *  server (instant, true comment-to-DM, works with Filey closed) and serves the inbox. Composio is the
 *  backup while Meta is not connected: same inbox, and keyword rules that run on this desktop. */
export default function InstagramHub() {
  const [meta, setMeta] = useState<IgConnection | null | undefined>(undefined);
  const [composio, setComposio] = useState<boolean | null>(null);
  const [view, setView] = useState<View>("inbox");
  const [error, setError] = useState("");
  const check = useCallback((force = false) => {
    setError("");
    metaInstagram(force).then(setMeta).catch(() => setMeta(null));
    instagramConnected(force).then(setComposio).catch(e => { setComposio(false); setError(errMsg(e)); });
  }, []);
  useEffect(() => {
    check();
    const onFocus = () => check(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [check]);

  // One object per connection: a new source each render re-ran the inbox loads in a loop.
  const source = useMemo(() => meta ? metaSource(meta) : composio ? composioSource : null, [meta, composio]);
  const checking = meta === undefined || (!meta && composio === null);
  return <div className="space-y-4">
    <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Instagram">
      {([["inbox", "Inbox"], ["automations", "Automations"], ["backup", "Backup auto-replies (Composio)"]] as const).map(([id, label]) =>
        <button key={id} type="button" role="tab" aria-selected={view === id}
          className={cn("rounded-full px-3 py-1 text-sm", view === id ? "bg-foreground text-background" : "text-muted-foreground hover:bg-hover")}
          onClick={() => setView(id)}>{label}</button>)}
    </div>
    {error && view !== "automations" && <ErrorBanner message={error} />}
    {view === "automations" ? <Suspense fallback={<p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>}><InstagramDmPanel /></Suspense>
      : checking ? <p className="py-16 text-center text-sm text-muted-foreground">Checking Instagram…</p>
      : view === "backup" ? (meta
          ? <p className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground">Instagram is connected through Meta, so automations run there (Automations tab). The Composio backup rules stay paused so nobody gets two answers.</p>
          : composio ? <AutoReplies /> : <ConnectCard onCheck={() => check(true)} onMeta={() => setView("automations")} />)
      : source ? <Inbox key={source.label} source={source} />
      : <ConnectCard onCheck={() => check(true)} onMeta={() => setView("automations")} />}
  </div>;
}

function ConnectCard({ onCheck, onMeta }: { onCheck: () => void; onMeta: () => void }) {
  return <div className="rounded-2xl border border-border bg-card p-6">
    <span className="grid h-11 w-11 place-items-center rounded-xl bg-[linear-gradient(45deg,#f9ce34,#ee2a7b,#6228d7)] text-white"><MessageCircle size={20} /></span>
    <h2 className="mt-4 text-xl font-semibold text-foreground">Your Instagram DMs, live in Filey</h2>
    <p className="mt-1 max-w-xl text-sm text-muted-foreground">Read and answer Instagram chats here, let automations answer comments and DMs for you, and ask Filey Agent to handle them.</p>
    <div className="mt-5 flex flex-wrap items-center gap-3">
      <button type="button" className="btn-primary" onClick={onMeta}>Connect Instagram</button>
      <Link className="btn-ghost" to="/integrations/app/instagram">Use the Composio backup</Link>
      <button type="button" className="btn-ghost" onClick={onCheck}>I've connected it, check again</button>
    </div>
    <p className="mt-2 text-xs text-muted-foreground">Needs an Instagram Business or Creator account. The backup works while Filey's Meta connection is not available to you yet.</p>
  </div>;
}

function Inbox({ source }: { source: InboxSource }) {
  const { toast } = useUI();
  const [threads, setThreads] = useState<IgThread[] | null>(null);
  const [open, setOpen] = useState<IgThread | null>(null);
  const [messages, setMessages] = useState<IgMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

  const loadThreads = useCallback(async () => {
    try { setThreads(await source.threads()); setError(""); }
    catch (e) { setError(errMsg(e)); setThreads(prev => prev ?? []); }
  }, [source]);
  const loadMessages = useCallback(async (thread: IgThread) => {
    try { setMessages(await source.messages(thread.id)); }
    catch (e) { setError(errMsg(e)); }
  }, [source]);

  // Live: the list every 30 s and the open chat every 10 s, only while Filey is on screen. Each
  // refresh is one Composio call, so nothing polls while the window is hidden.
  useEffect(() => {
    void loadThreads();
    const timer = setInterval(() => { if (visible()) void loadThreads(); }, 30_000);
    return () => clearInterval(timer);
  }, [loadThreads]);
  useEffect(() => {
    if (!open) return;
    void loadMessages(open);
    if (open.withId) void source.seen?.(open.withId);
    const timer = setInterval(() => { if (visible()) void loadMessages(open); }, 10_000);
    return () => clearInterval(timer);
  }, [open, loadMessages, source]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [messages.length]);

  const send = async () => {
    const to = open?.withId || messages.find(m => !m.fromMe)?.fromId;
    if (!open || !to || !draft.trim()) return;
    setSending(true);
    try {
      await source.send(to, draft);
      setDraft("");
      await loadMessages(open);
    } catch (e) { toast.error(errMsg(e)); }
    finally { setSending(false); }
  };

  if (threads === null) return <p className="py-16 text-center text-sm text-muted-foreground">Loading chats…</p>;
  return <div className="space-y-3">
    {error && <ErrorBanner message={error} />}
    <div className="grid min-h-[480px] overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-[300px_1fr]">
      <div className={cn("border-border md:border-e", open && "hidden md:block")}>
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground"><span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" /> Live · {source.label}</span>
          <button type="button" className="btn-ghost h-8 text-xs" onClick={() => { void loadThreads(); }}><RefreshCw size={13} /> Refresh</button>
        </div>
        {!threads.length
          ? <EmptyState icon={MessageCircle} title="No chats yet" description="New Instagram messages show up here within seconds." />
          : <ul className="divide-y divide-border">
              {threads.map(thread => <li key={thread.id}>
                <button type="button" onClick={() => setOpen(thread)}
                  className={cn("w-full px-4 py-3 text-start hover:bg-hover", open?.id === thread.id && "bg-hover")}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-foreground">@{thread.with}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{when(thread.updated)}</span>
                  </span>
                  {thread.preview && <span className="block truncate text-xs text-muted-foreground">{thread.preview}</span>}
                </button>
              </li>)}
            </ul>}
      </div>
      {open ? <section className="flex min-h-[480px] flex-col" aria-label={`Chat with ${open.with}`}>
        <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <button type="button" className="btn-ghost h-8 text-xs md:hidden" onClick={() => setOpen(null)}>Back</button>
          <span className="font-medium text-foreground">@{open.with}</span>
        </div>
        <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {messages.map(message => <div key={message.id} className={cn("flex", message.fromMe ? "justify-end" : "justify-start")}>
            <p className={cn("max-w-[75%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm",
              message.fromMe ? "bg-foreground text-background" : "bg-hover text-foreground")}>
              {message.text}
              <span className="mt-0.5 block text-[10px] opacity-60">{when(message.at)}</span>
            </p>
          </div>)}
          <div ref={end} />
        </div>
        <form className="flex items-end gap-2 border-t border-border p-3" onSubmit={e => { e.preventDefault(); void send(); }}>
          <textarea aria-label={`Message ${open.with}`} rows={1} value={draft} maxLength={1000} placeholder="Message…"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
            className="min-h-[38px] flex-1 resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          <button type="submit" className="btn-primary" disabled={sending || !draft.trim()}><Send size={14} /> {sending ? "Sending…" : "Send"}</button>
        </form>
      </section>
        : <div className="hidden place-items-center p-8 text-sm text-muted-foreground md:grid">Choose a chat to read and reply.</div>}
    </div>
  </div>;
}

function AutoReplies() {
  const { toast, confirm } = useUI();
  const [rules, setRules] = useState<IgAutoReply[] | null>(null);
  const [form, setForm] = useState<{ on: "dm" | "comment"; keywords: string; reply: string; publicReply: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(() => { loadAutoReplies().then(setRules).catch(e => { setError(errMsg(e)); setRules([]); }); }, []);
  useEffect(load, [load]);

  const act = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try { await work(); toast.success(done); load(); }
    catch (e) { toast.error(errMsg(e)); }
    finally { setBusy(""); }
  };
  const save = () => form && act("save", async () => {
    await saveAutoReply({ on: form.on, keywords: form.keywords.split(","), reply: form.reply, publicReply: form.publicReply });
    setForm(null);
  }, "Auto-reply is on.");
  const activity = instagramActivity();

  if (rules === null) return <p className="py-16 text-center text-sm text-muted-foreground">Loading auto-replies…</p>;
  return <div className="space-y-4">
    {error && <ErrorBanner message={error} />}
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-sm text-muted-foreground">Rules answer new DMs and comments on your recent posts. They run on this computer while Filey is open, in the tray too.</p>
      <button type="button" className="btn-primary ms-auto" onClick={() => setForm({ on: "dm", keywords: "", reply: "", publicReply: "" })}><Plus size={15} /> New auto-reply</button>
    </div>

    {form && <form className="space-y-3 rounded-2xl border border-border bg-card p-4" onSubmit={e => { e.preventDefault(); void save(); }}>
      <label className="block text-sm font-medium text-foreground">When someone
        <select className="input mt-1" value={form.on} onChange={e => setForm({ ...form, on: e.target.value as "dm" | "comment" })}>
          <option value="dm">sends a DM</option>
          <option value="comment">comments on a recent post</option>
        </select>
      </label>
      <label className="block text-sm font-medium text-foreground">containing any of these words (comma separated{form.on === "dm" ? ", empty = every DM" : ""})
        <input className="input mt-1" value={form.keywords} placeholder="price, سعر, link" onChange={e => setForm({ ...form, keywords: e.target.value })} />
      </label>
      {form.on === "comment" && <label className="block text-sm font-medium text-foreground">reply under the comment
        <input className="input mt-1" value={form.publicReply} maxLength={300} placeholder="Sent you a DM 📩 (or: DM us PRICE and we'll send it)" onChange={e => setForm({ ...form, publicReply: e.target.value })} />
      </label>}
      <label className="block text-sm font-medium text-foreground">they get this DM ({"{{username}}"} works)
        <textarea className="input mt-1 min-h-[80px]" value={form.reply} maxLength={1000} onChange={e => setForm({ ...form, reply: e.target.value })} />
      </label>
      {form.on === "comment" && <p className="text-xs text-muted-foreground">Instagram only lets you DM people who messaged you first, so for new people only the comment reply goes out.</p>}
      <div className="flex gap-2">
        <button type="submit" className="btn-primary" disabled={busy === "save" || !form.reply.trim()}><Zap size={14} /> {busy === "save" ? "Saving…" : "Turn on"}</button>
        <button type="button" className="btn-ghost" onClick={() => setForm(null)}>Cancel</button>
      </div>
    </form>}

    {!rules.length && !form
      ? <div className="rounded-2xl border border-border bg-card"><EmptyState icon={Zap} title="No auto-replies yet"
          description="Example: when someone DMs “price”, send your price list. When someone comments “link” on a post, reply under it." /></div>
      : <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
          {rules.map(rule => <li key={rule.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">
                {rule.on === "dm" ? "DM" : "Comment"} {rule.keywords.length ? `contains “${rule.keywords.join("”, “")}”` : "(any message)"}
              </p>
              <p className="truncate text-xs text-muted-foreground">→ {rule.reply}</p>
            </div>
            <Badge tone="info">{rule.sent ?? 0} sent</Badge>
            <Switch checked={rule.active} label={rule.active ? "Pause this auto-reply" : "Turn this auto-reply on"} busy={busy === rule.id} disabled={!!busy}
              onChange={next => { void act(rule.id, () => saveAutoReply({ ...rule, active: next }), next ? "Auto-reply is on." : "Auto-reply paused."); }} />
            <button type="button" aria-label="Delete this auto-reply" className="text-muted-foreground hover:text-danger" disabled={!!busy}
              onClick={async () => {
                if (await confirm({ title: "Delete auto-reply", message: "Delete this auto-reply rule?", confirmLabel: "Delete", danger: true }))
                  void act(`del-${rule.id}`, () => deleteAutoReply(rule.id), "Deleted.");
              }}><Trash2 size={15} /></button>
          </li>)}
        </ul>}

    {!!activity.length && <div className="rounded-2xl border border-border bg-card">
      <p className="border-b border-border px-4 py-2.5 text-sm font-medium text-foreground">Recent auto-replies</p>
      <ul className="divide-y divide-border">
        {activity.slice(0, 15).map((item, at) => <li key={at} className="flex items-center gap-3 px-4 py-2 text-sm">
          <Badge tone={item.ok ? "success" : "danger"}>{item.ok ? "Sent" : "Failed"}</Badge>
          <span className="min-w-0 flex-1 truncate">@{item.who} · {item.kind === "dm" ? "DM" : "comment"}{item.note ? ` · ${item.note}` : ""}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
        </li>)}
      </ul>
    </div>}
  </div>;
}
