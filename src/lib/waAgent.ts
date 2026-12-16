// Filey's own agent, reachable over WhatsApp — same brain, memory and tools as
// the in-app chat, but driven entirely on-device (no server, no webhook).
//
// The WhatsApp bridge sidecar forwards each message here through the `wa-message`
// event; this runs the app's local agent and answers back through replyWa().
// Sensitive (money/outbound) tools go through a two-pass confirm: the first run
// denies them so the agent asks the user, and a "yes" reply re-runs with them
// allowed. Nothing leaves without approval.
import { aiReady } from "./ai";
import { agentCommand } from "./agentCommands";
import { log } from "./log";
import { serviceError } from "./serviceError";


import {
  bridgeState,
  getBridgeConfig,
  hasDesktop,
  onBridgeState,
  onWaMessage,
  onWaVoice,
  replyWa,
  sendWa,
  sendWaFile,
  sendWaPoll,
  type WaMessage,
  type WaVoice,
} from "./waBridge";
import { waLogAdd } from "./waLog";
import { whatsappContext } from "./agentSessions";
import { clearAgentProgress } from "./agentRunState";
import { stopAgentComputer } from "./agentComputer";
import { agentStorageScope, AGENT_STORAGE_EVENT } from "./agentStorage";
import { runRemoteAgentTurn, clearRemoteAgentTurns, clearRemoteAgentConversation, steerRemoteAgentTurn, approvalText, dropRemoteApprovals } from "./remoteAgentTurn";
import { answerDeskAsk, setPhoneAsk } from "./agentApprovals";

/** Every message Filey sends on WhatsApp opens with this line, so an answer is
 *  recognisable in a self-chat. WhatsApp has no native underline; a short
 *  box-drawing separator avoids the gaps between combining underlined letters. */
export const WA_HEADER = "*Filey Agent*\n────────────";

/** Put the header on a reply (once) — the model is asked for it, and this makes
 *  sure it is there, in the exact house style, even when the model forgets or
 *  styles it wrong. The first line counts as the header when its bare text
 *  (styling marks stripped) reads "filey agent". */
export function waFormat(text: string): string {
  const t = (text ?? "").trim();
  if (!t) return "";
  const [first, ...rest] = t.split("\n");
  const bare = first
    .replace(/[\u0332*_\u26a1]/g, "")
    .trim()
    .toLowerCase();
  const body = bare === "filey agent"
    ? rest.join("\n").trim().replace(/^─+[ \t]*(?:\r?\n|$)/, "").trim()
    : t;
  return body ? `${WA_HEADER}\n\n${body}` : WA_HEADER;
}

let started = false;

/** One agent run at a time. A message sent while a task runs joins that task
 *  (steering, as in Hermes); `/queue <task>`, voice notes and files wait their
 *  turn instead. A queued task gets its receipt at once and its answer as a new
 *  message, so the wait is not bound to the bridge's reply window.
 *  Bound the backlog and age out turns before they can perform late actions. */
let queue: Promise<void> = Promise.resolve();
let queued = 0;
const QUEUE_MAX = 10;
/** A queued task that waited longer than this is dropped with a note, never run late. */
const QUEUE_WAIT_MS = 15 * 60_000;
/** What `/queue` lists: the running task first, then the waiting ones in order. */
const line: { text: string; running?: boolean }[] = [];
const label = (text?: string) => {
  const words = (text || "[voice note]").replace(/\s+/g, " ").trim();
  return words.length > 60 ? `${words.slice(0, 57)}…` : words;
};
interface RunContext { deadline: number; signal: AbortSignal; deferred: boolean }
let generation = 0;
let activeRun: AbortController | null = null;
/** Bridge session of the request being answered right now (null when idle). */
let activeBridgeSession: string | null = null;

/** A run that never finishes used to wedge the queue forever: the message that
 *  hung was never answered, and every message after it — hours of them — was
 *  answered by nobody either. One LLM call can legitimately take minutes (the
 *  desktop AI proxy allows 180s per request and retries transient failures), so
 *  the cap is generous, but it is a cap. Stays under the sidecar's own reply
 *  timeout so the owner gets this line rather than the sidecar's. */
const RUN_TIMEOUT_MS = 200_000;

function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  fallback: T,
  abort: () => void,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
      const cancel = () => { cleanup(); reject(new DOMException("Stopped", "AbortError")); };
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener("abort", cancel); };
    const t = setTimeout(() => {
      cleanup();
      abort();
      resolve(fallback);
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const done = (v: T) => {
      cleanup();
      resolve(v);
    };
    p.then(done, (e) => {
      cleanup();
      reject(e);
    });
  });
}

/** Digits of the number part of a JID: "971501234567:12@s.whatsapp.net" and
 *  "971501234567" both come out as "971501234567". */
const num = (s: string | null | undefined) =>
  s?.includes("@") && !/^\d+(?::\d+)?@s\.whatsapp\.net$/.test(s)
    ? "" : (s ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

/** Is this sender the owner? Exact match against the paired account itself
 *  (self-chat) or the owner number explicitly set in
 *  Integrations — that last one is how a spare SIM can be the bot while the
 *  owner talks to it from their own phone. Exact, not substring: a shorter
 *  number that sits inside the owner's would otherwise pass as the owner. */
export function isOwnerNumber(
  me: string | null | undefined,
  _companyWa: string | null | undefined,
  from: string,
  ownerNumber?: string | null
): boolean {
  const f = num(from);
  if (!f) return false;
  return [me, ownerNumber].some((c) => !!num(c) && num(c) === f);
}

/** When a card from Filey's own chat was last asked here as a poll. The bridge counts a vote only
 *  on its latest poll, so a WhatsApp poll (or any typed message, which closes it) resets this. */
let deskPollAt = 0;
const POLL_MS = 15 * 60_000;
const VOTE_YES = /^(yes|y|ok|okay|approve|send( it)?|go ahead)[.!\s]*$/i;
const VOTE_NO = /^(no|n|cancel|not now|don.?t( send)?)[.!\s]*$/i;

/** Ask the owner on WhatsApp about a card waiting in Filey's own chat, so a tap there answers it. */
async function askDeskCardOnWhatsApp(question: string): Promise<void> {
  const scope = agentStorageScope();
  const st = await bridgeState().catch(() => null);
  if (!scope || !st || st.state !== "connected" || !st.sessionId) return;
  const owner = num(getBridgeConfig().ownerNumber) || num(st.me);
  if (!owner) return;
  const to = `${owner}@s.whatsapp.net`;
  // WhatsApp poll questions stop at 255 characters: a longer one goes in a message above it.
  const long = question.length > 250;
  try {
    if (long) await sendWa(to, waFormat(`Filey on your computer is asking:\n${question}`), st.sessionId);
    const poll = long ? "Approve this?" : question;
    if (!(await sendWaPoll(to, poll, st.sessionId)) || scope !== agentStorageScope()) return;
    deskPollAt = Date.now();
    dropRemoteApprovals(scope, "whatsapp");
    waLogAdd({ dir: "out", from: owner, text: `[Poll] ${poll} Yes / No` }, scope);
  } catch {
    log.warn("whatsapp", "couldn't ask the waiting approval on WhatsApp; it is still in Filey");
  }
}

async function isOwnerSender(from: string, session: string): Promise<boolean> {
  try {
    if (!session || !agentStorageScope()) return false;
    const { state, me, sessionId } = await bridgeState();
    if (state !== "connected" || sessionId !== session) return false;
    const { ownerNumber } = getBridgeConfig();
    return isOwnerNumber(me, null, from, ownerNumber);
  } catch {
    // offline / no profile — deny (the agent stays owner-only)
    return false;
  }
}

/** Mount the WhatsApp handler once at boot. Safe to call repeatedly. */
export function startWaAgent(): void {
  if (started || !hasDesktop) return;
  started = true;
  setPhoneAsk(question => void askDeskCardOnWhatsApp(question));
  let lastScope = agentStorageScope();
  window.addEventListener(AGENT_STORAGE_EVENT, () => {
    const scope = agentStorageScope();
    if (scope === lastScope) return;
    lastScope = scope;
    generation++;
    activeRun?.abort();
    clearRemoteAgentTurns(undefined, "whatsapp");
  });
  let lastBridgeSession: string | null | undefined;
  onBridgeState((state) => {
    const session = state.sessionId ?? null;
    // Before the first status event the only session we know is the one the
    // message in flight arrived on. Comparing against it means a bridge that
    // restarted between the send and the answer is still caught.
    const known = lastBridgeSession ?? activeBridgeSession;
    const replaced = !!known && session !== known;
    lastBridgeSession = session;
    // A reconnect inside the same bridge session is not a new conversation.
    // Aborting there silently dropped the answer to a message already in
    // flight and threw away an approval the owner was about to confirm — the
    // phone showed "Connected" while the task died unanswered. Only a new
    // session (or a connection that ended) invalidates outstanding work.
    const ended =
      session === null ||
      state.state === "logged_out" ||
      state.state === "error" ||
      state.state === "stopped";
    if (!replaced && !ended) return;
    generation++;
    activeRun?.abort();
    clearRemoteAgentTurns(undefined, "whatsapp");
  });

  onWaMessage((m) => {
    void enqueueOwner(m, (text, run) => handle({ ...m, text }, run), { steerable: !m.attachment });
  });
  window.addEventListener("filey:stop-agent-browser", () => {
    generation++; activeRun?.abort(); clearRemoteAgentTurns(undefined, "whatsapp");
  });

  // Voice notes: transcribe with the configured provider's Whisper endpoint,
  // then run the exact same handler the words would have taken as text.
  onWaVoice((v) => {
    void enqueueOwner({ ...v, text: "" }, (_text, run) => handleVoice(v, run));
  });
}

/** The bridge gives up on a message after 4 minutes and takes a late answer for
 *  2 more. Past that the owner has been told it went unanswered and a reply has
 *  nowhere to go. */
const WA_MESSAGE_EXPIRES_MS = 6 * 60_000;

/** A page that was stuck (a dialog left open behind a hidden window) receives
 *  its whole backlog at once when it wakes. Running an hours-old instruction
 *  then would act with nowhere to report it. No stamp means an older host:
 *  treat it as fresh. */
export function waMessageExpired(receivedAt: number | undefined, now = Date.now()): boolean {
  return typeof receivedAt === "number" && receivedAt > 0 && now - receivedAt > WA_MESSAGE_EXPIRES_MS;
}

/** Clear non-owner requests before they can wait behind a long owner run.
 *  A message with no id is a follow-up the last task never took in: it has no
 *  bridge reply waiting, so it is queued quietly and answered as a new message. */
async function enqueueOwner(
  m: Pick<WaMessage, "id" | "from" | "bridgeSession" | "receivedAt" | "chatJid" | "fromName"> & { text?: string },
  run: (text: string, ctx: RunContext) => Promise<void>,
  opts: { steerable?: boolean } = {}
) {
  const fresh = !!m.id;
  const ack = (text: string) => fresh ? replyWa(m.id, text, m.bridgeSession).catch(() => {}) : Promise.resolve();
  if (fresh && waMessageExpired(m.receivedAt)) {
    log.warn("whatsapp", "skipped a message that waited too long for Filey to answer");
    await ack("");
    return;
  }
  const scope = agentStorageScope();
  const epoch = generation;
  // Tell the owner why WhatsApp isn't answering instead of dropping into silence.
  // An empty reply (genuine non-owner) stays silent by design.
  const st = await bridgeState().catch(() => ({ state: "stopped" } as any));
  if (st.state !== "connected") {
    await ack(waFormat("WhatsApp isn't connected — open Integrations → Built-in connections, connect WhatsApp, then send again."));
    return;
  }
  if (!scope || !(await isOwnerSender(m.from, m.bridgeSession)) || scope !== agentStorageScope() || epoch !== generation) {
    await ack("");
    return;
  }
  // A Yes or No (a poll tap arrives as one) answers the card waiting in Filey's own chat first.
  const words = m.text?.trim() ?? "";
  const yes = VOTE_YES.test(words);
  if (yes || VOTE_NO.test(words)) {
    if (answerDeskAsk(yes)) {
      deskPollAt = 0;
      await ack(waFormat(yes ? "Approved. Filey is doing it on your computer now." : "No problem, I won't do it."));
      return;
    }
    if (deskPollAt && Date.now() - deskPollAt < POLL_MS) {
      deskPollAt = 0;
      await ack(waFormat("That one was already answered in Filey."));
      return;
    }
  }
  deskPollAt = 0;
  const owned = m.text ? agentCommand(m.text) : null;
  if (owned?.kind === "reply" && /^\/(memory|forget|persona|skills)\b/i.test(m.text!.trim())) {
    if (scope === agentStorageScope()) await ack(waFormat(owned.text));
    return;
  }
  const queueCommand = /^\/queue\b\s*([\s\S]*)$/i.exec(m.text?.trim() ?? "");
  if (queueCommand && !queueCommand[1].trim()) {
    let waiting = 0;
    await ack(waFormat(line.length
      ? line.map(task => task.running ? `Working on: ${task.text}` : `${++waiting}. ${task.text}`).join("\n")
        + "\n\nSend more while I work and I'll add it to the current task. /stop clears the whole line."
      : "Nothing is queued. Send a task, or /queue <task> to line one up after the current one."));
    return;
  }
  const command = m.text?.trim().toLowerCase();
  if (command && ["/help", "/status", "/stop", "/new"].includes(command)) {
    let stopWarning = "";
    if (command === "/stop" || command === "/new") {
      generation++;
      activeRun?.abort();
      line.length = 0;
      clearRemoteAgentTurns(undefined, "whatsapp");
      const stopEpoch = generation;
      try { await stopAgentComputer(`whatsapp:${m.from}`); }
      catch { stopWarning = "\nThe browser could not confirm it stopped. Open Filey and close the browser panel's tabs."; }
      if (scope !== agentStorageScope() || stopEpoch !== generation) {
        await ack("");
        return;
      }
    }
    if (command === "/new") {
      clearRemoteAgentConversation(scope, "whatsapp", m.from);
      if (scope) clearAgentProgress(`whatsapp:${m.from}`, scope);
      waLogAdd({ dir: "in", from: m.from, text: "/new", sessionStart: true }, scope);
    }
    const text = command === "/new" ? "New conversation started. I still have a short recap of our last chat, plus your saved preferences and skills."
      : command === "/stop" ? "WhatsApp tasks stopped, the queue cleared and pending approvals cleared. An action already submitted may have completed; check before repeating it."
      : command === "/status" ? `Filey is connected. AI ${aiReady() ? "is ready" : "needs setup in Settings"}. ${queued ? `${queued} task(s) running or queued; /queue lists them.` : "Nothing running."}`
      : "Send a task, question or voice note. Send more while I work and I'll add it to the current task; /queue <task> lines one up for after it and /queue lists the line. /status checks readiness, /stop cancels tasks and clears the queue, /new starts fresh context. /memory, /persona and /skills show what the agent keeps. When I need your OK I send a Yes/No poll; tap Yes to approve (or reply YES).";
    if (scope === agentStorageScope()) await ack(waFormat(text + stopWarning));
    return;
  }
  const text = queueCommand ? queueCommand[1].trim() : (m.text ?? "");
  // Steering: words sent while a task runs join it, so the agent changes course now
  // instead of answering after the old plan is done.
  if (fresh && !queueCommand && opts.steerable && queued > 0 && text.trim() && !text.trim().startsWith("/")
    && steerRemoteAgentTurn(scope, "whatsapp", m.from, text)) {
    waLogAdd({ dir: "in", from: m.from, name: m.fromName, text }, scope);
    await ack(waFormat("Got it, I'm adding that to the task I'm on."));
    return;
  }
  if (queued >= QUEUE_MAX) {
    await ack(waFormat(`Your queue is full (${QUEUE_MAX} tasks). Let these finish, or send /stop to clear them.`));
    return;
  }
  const ahead = queued;
  // Anything that cannot answer through the bridge right away is answered as a new message.
  const deferred = !fresh || ahead > 0;
  const acceptedAt = Date.now();
  const recipient = m.chatJid || `${m.from}@s.whatsapp.net`;
  const entry = { text: label(text) };
  line.push(entry);
  queued++;
  queue = queue
    .then(async () => {
      const at = line.indexOf(entry);
      if (at >= 0) line.splice(at, 1);
      if (scope !== agentStorageScope() || epoch !== generation) {
        // Visible evidence: without this the card showed "Received" and then
        // silence, which is indistinguishable from a broken connection.
        waLogAdd({ dir: "out", from: m.from, text: "Not run — the WhatsApp session changed after this message arrived." }, scope ?? undefined);
        if (!deferred) await replyWa(m.id, "", m.bridgeSession);
        return;
      }
      if (deferred && Date.now() - acceptedAt > QUEUE_WAIT_MS) {
        await sendWa(recipient, waFormat(`This queued task waited too long, so I didn't start it: "${entry.text}". Send it again if you still need it.`), m.bridgeSession);
        return;
      }
      const controller = new AbortController();
      const running = { text: entry.text, running: true };
      line.unshift(running);
      activeRun = controller;
      activeBridgeSession = m.bridgeSession;
      try { await run(text, { deadline: Date.now() + RUN_TIMEOUT_MS, signal: controller.signal, deferred }); }
      finally {
        const at = line.indexOf(running);
        if (at >= 0) line.splice(at, 1);
        if (activeRun === controller) activeRun = null;
        activeBridgeSession = null;
      }
    })
    .catch((e) => log.warn("whatsapp", "owner request failed", e))
    .finally(() => { queued--; });
  if (fresh && deferred)
    await ack(waFormat(`Queued${ahead > 1 ? ` behind ${ahead} tasks` : ""}. I'll start it when the current task is done and answer here. /queue shows the line, /stop clears it.`));
}

/** Transcribe one voice note and answer it. Falls back to a clear, honest
 *  line when no speech provider is configured — never silence. */
async function handleVoice(v: WaVoice, run: RunContext): Promise<void> {
  const { deadline, signal } = run;
  const scope = agentStorageScope();
  const epoch = generation;
  const recipient = v.chatJid || `${v.from}@s.whatsapp.net`;
  const release = (text: string) => run.deferred
    ? (text ? sendWa(recipient, text, v.bridgeSession).then(() => undefined) : Promise.resolve())
    : replyWa(v.id, text, v.bridgeSession);
  const st = await bridgeState().catch(() => ({ state: "stopped" } as any));
  if (st.state !== "connected") {
    await release(waFormat("WhatsApp isn't connected — open Integrations → Built-in connections, connect WhatsApp, then send again.")).catch(() => {});
    return;
  }
  if (!scope || !(await isOwnerSender(v.from, v.bridgeSession)) || scope !== agentStorageScope() || epoch !== generation || signal.aborted) {
    await release("");
    return;
  }
  waLogAdd({
    dir: "in",
    from: v.from,
    name: v.fromName,
    text: "[voice note]",
  }, scope);
  let transcript = "";
  try {
    const { transcribeAudio, sttAvailable } = await import("./voice");
    if (signal.aborted || scope !== agentStorageScope() || epoch !== generation) {
      await release("");
      return;
    }
    if (!sttAvailable()) {
      await release(
        waFormat(
          "I can't listen yet — voice needs an OpenAI or Groq key in Settings → AI Assistant. Type it out and I'm on it."
        )
      );
      return;
    }
    const bytes = Uint8Array.from(atob(v.b64), (c) => c.charCodeAt(0));
    transcript = await withTimeout(transcribeAudio(bytes, {
      mimetype: v.mimetype,
      filename: "note.ogg",
    }), Math.max(1, deadline - Date.now()), "", () => {}, signal);
    if (scope !== agentStorageScope() || epoch !== generation) {
      await release("");
      return;
    }
  } catch (e) {
    if (signal.aborted || scope !== agentStorageScope() || epoch !== generation) {
      await release("").catch(() => {});
      return;
    }
    log.warn("whatsapp", "voice transcription failed", e);
    await release(
      waFormat(
        "That voice note didn't come through clearly on my side. Send it as text and I'm on it."
      )
    );
    return;
  }
  if (!transcript) {
    await release(waFormat("That one came through silent — say it again?"));
    return;
  }
  log.info("whatsapp", "Owner voice note transcribed");
  // The spoken words are treated exactly like typed ones; `voice` flags the
  // reply path to also send a spoken version back.
  await handle(
    { id: v.id, bridgeSession: v.bridgeSession, from: v.from, text: transcript, fromName: v.fromName, chatJid: v.chatJid },
    { voice: true, deadline, signal, deferred: run.deferred }
  );
}

/** Answer one incoming message. Runs one at a time, off the queue. When
 *  `voice` is set (a voice note came in), the reply also goes back as a
 *  spoken voice note where TTS is available — talk in, talk out. A `deferred`
 *  task (queued, or a follow-up) already got its receipt: its answer goes out
 *  as a new message. */
async function handle(m: WaMessage, opts: { voice?: boolean; deadline?: number; signal?: AbortSignal; deferred?: boolean } = {}): Promise<void> {
  const scope = agentStorageScope();
  const epoch = generation;
  const deadline = opts.deadline ?? Date.now() + RUN_TIMEOUT_MS;
  const recipient = m.chatJid || `${m.from}@s.whatsapp.net`;
  const release = (text: string) => opts.deferred
    ? (text ? sendWa(recipient, text, m.bridgeSession).then(() => undefined) : Promise.resolve())
    : replyWa(m.id, text, m.bridgeSession);
  const answer = async (text: string) => {
    if (scope !== agentStorageScope() || epoch !== generation || opts.signal?.aborted) {
      await release("").catch(() => {});
      return false;
    }
    // Empty stays empty: that is the deliberate silence for a non-owner, and it
    // is what releases the sidecar's pending promise.
    const out = waFormat(text);
    try {
      await release(out);
      if (out && scope === agentStorageScope())
        waLogAdd(
          { dir: "out", from: m.from, name: m.fromName, text: out },
          scope ?? undefined
        );
      return scope === agentStorageScope() && epoch === generation;
    } catch (e) {
      // The bridge died between receiving the question and the answer. The
      // sidecar's pending entry will time out with its own line to the owner;
      // here it matters only that the failure is visible in the app log
      // instead of the reply vanishing into a resolved promise.
      log.error(
        "whatsapp",
        `reply to ${m.from} could not be delivered — bridge not running?`,
        e instanceof Error ? e.message : String(e)
      );
      return false;
    }
  };

  // The agent answers the OWNER only. Anyone else who happens to have the
  // business number gets silence: this agent can read the whole book —
  // customers, prices, revenue — and its approval gate is a "yes" in the same
  // chat, so a stranger could both read the data and approve their own invoice
  // edits. Silence rather than a refusal: a customer messaging the business
  // must not get an auto-reply at all.
  // ponytail: hard owner gate. A customer-facing mode needs its own read-only,
  // no-confirm tool set before it can be turned on.
  // The empty reply matters: it releases the sidecar's pending promise, which
  // would otherwise time out and send the customer a "didn't answer" line.
  if (!scope || !(await isOwnerSender(m.from, m.bridgeSession))) {
    // Silent to the sender, but never silent to the log: a wrong owner match is
    // indistinguishable from a broken bridge from the outside, and that cost a
    // long evening once.
    const me = await bridgeState()
      .then((s) => s.me)
      .catch(() => null);
    log.warn(
      "whatsapp",
      `ignored ${m.from} — not recognised as the owner`,
      `paired account: ${me ?? "unknown"}, owner number set: ${
        getBridgeConfig().ownerNumber || "none"
      }`
    );
    await answer("");
    return;
  }
  // Owner lookup is async: an account switch or /stop during it must not
  // start work or write the old request into a different workspace's log.
  if (scope !== agentStorageScope() || epoch !== generation || opts.signal?.aborted) {
    await release("").catch(() => {});
    return;
  }
  const priorContext = whatsappContext(m.from);
  waLogAdd({ dir: "in", from: m.from, name: m.fromName, text: m.text }, scope);
  log.info("whatsapp", "Owner request received");

  if (!aiReady()) {
    await answer(
      "Filey AI isn't configured yet — add an AI key in Settings → AI Assistant first."
    );
    return;
  }

  try {
    const attachments: File[] = [];
    if (m.attachment) {
      const { b64, mimetype, name } = m.attachment;
      if (typeof b64 !== "string" || b64.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
        throw new Error("The attachment is invalid or exceeds the 12 MB limit.");
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error("Send a file smaller than 12 MB.");
      // eslint-disable-next-line no-control-regex -- Strip control bytes from an untrusted filename.
      const filename = String(name || "attachment").split(/[\\/]/).pop()!.replace(/[\x00-\x1f]/g, "").slice(0, 160) || "attachment";
      attachments.push(new File([bytes], filename, { type: String(mimetype || "application/octet-stream") }));
    }
    const result = await runRemoteAgentTurn({
      scope, channel: "whatsapp", conversationId: m.from, text: m.text, attachments,
      context: priorContext, deadline, signal: opts.signal ?? new AbortController().signal,
      isCurrent: () => scope === agentStorageScope() && epoch === generation,
    });
    // Words that reached the task too late to change it run next, answered as new messages.
    if (scope === agentStorageScope() && epoch === generation && !opts.signal?.aborted)
      for (const words of result.leftover ?? []) {
        const followUp: WaMessage = { ...m, id: "", text: words, attachment: undefined, receivedAt: Date.now() };
        void enqueueOwner(followUp, (text, run) => handle({ ...followUp, text }, run));
      }
    const outputs = result.files;
    const reply = result.text;
    // Only this turn's outputs go back to the authenticated source chat. Paths
    // never come from a model-supplied recipient or arbitrary filesystem lookup.
    const deliveries: string[] = [];
    const seen = new Set<string>();
    for (const file of outputs) {
      if (scope !== agentStorageScope() || epoch !== generation || opts.signal?.aborted) break;
      if (!file.path) {
        deliveries.push(file.mediaJobId || file.videoJobId ? `${file.name} is waiting for you in Filey AI.` : `I couldn't attach ${file.name} here.`);
        continue;
      }
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      if (file.whatsappRecipients?.includes(recipient)) continue;
      if (Date.now() >= deadline - 10_000) { deliveries.push(`I ran out of time before sending ${file.name}. Ask again and I'll send it.`); continue; }
      try {
        const accepted = await sendWaFile(recipient, { path: file.path, filename: file.name }, m.bridgeSession);
        if (!accepted) throw new Error("No message ID was returned");
        (file.whatsappRecipients ??= []).push(recipient);
        deliveries.push(`Sent ${file.name}.`);
        if (scope === agentStorageScope() && epoch === generation)
          waLogAdd({ dir: "out", from: m.from, text: `[File] ${file.name}`, document: { key: accepted, filename: file.name, channel: "whatsapp", outcome: "accepted" } }, scope);
      } catch {
        deliveries.push(`I couldn't confirm ${file.name} went through. Check this chat before asking again; the file is still saved.`);
      }
    }
    // WhatsApp poll questions stop at 255 characters: a longer one goes in the text above the poll.
    const long = !!result.approval && result.approval.length > 250;
    const text = reply + (long ? `\n\n${result.approval}` : "") + (deliveries.length ? `\n\n${deliveries.join("\n")}` : "");
    if (!(await answer(text))) return;
    result.delivered(text);
    if (result.approval && scope === agentStorageScope() && epoch === generation && !opts.signal?.aborted) {
      const question = long ? "Approve this?" : result.approval;
      try {
        if (!(await sendWaPoll(recipient, question, m.bridgeSession))) throw new Error("No message ID was returned");
        deskPollAt = 0;
        waLogAdd({ dir: "out", from: m.from, text: `[Poll] ${question} Yes / No` }, scope);
      } catch {
        // A typed YES still approves when the poll can't be shown.
        await sendWa(recipient, waFormat(approvalText(result.approval)), m.bridgeSession).catch(() => {});
      }
    }

    // Spoken reply for spoken input: TTS → mp3 on disk → audio message.
    // Best-effort — the text answer above already stands on its own.
    if (opts.voice && scope === agentStorageScope() && epoch === generation && !opts.signal?.aborted && Date.now() < deadline) {
      try {
        const { ttsAvailable, textToSpeech } = await import("./voice");
        if (ttsAvailable()) {
          const mp3 = await withTimeout<Uint8Array | null>(textToSpeech(text), Math.max(1, deadline - Date.now()), null, () => {}, opts.signal);
          if (!mp3 || scope !== agentStorageScope() || epoch !== generation || opts.signal?.aborted || Date.now() >= deadline) return;
          const { deliverFile } = await import("./agentFiles");
          const saved = await deliverFile({ name: `filey-voice-${Date.now()}.mp3`, bytes: mp3 });
          if (saved.path) {
            if (scope !== agentStorageScope() || epoch !== generation || opts.signal?.aborted || Date.now() >= deadline) return;
            await sendWaFile(m.chatJid || `${m.from}@s.whatsapp.net`, {
              path: saved.path,
              filename: "filey-reply.mp3",
              mimetype: "audio/mpeg",
              caption: undefined,
            }, m.bridgeSession);
            waLogAdd(
              {
                dir: "out",
                from: m.from,
                name: m.fromName,
                text: "[voice reply]",
              },
              scope
            );
          }
        }
      } catch (e) {
        log.warn("whatsapp", "voice reply skipped", e);
      }
    }
  } catch (e) {
    if (scope !== agentStorageScope() || epoch !== generation) {
      waLogAdd({ dir: "out", from: m.from, text: "Stopped before answering — the WhatsApp session changed or the task was cancelled." }, scope ?? undefined);
      await release("").catch(() => {});
      return;
    }
    // Provider failures can echo credentials, SQL or response bodies. Only
    // return the existing user-facing translation over the messaging channel.
    const failure = await serviceError(e, "This task could not finish. Open Filey to check its status before retrying an action.");
    await answer(failure.message);
  }
}
