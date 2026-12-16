// WhatsApp bridge (QR-paired session) — frontend side.
//
// The session itself runs as a sidecar the Rust layer supervises; this module
// only starts it, watches it, and remembers whether to start with the app.
// Desktop only: there is no session to run in a browser.
//
// LOCAL AGENT: no webhook anymore. Incoming WhatsApp messages arrive on the
// `wa-message` event and the app's own agent answers through replyWa(). The
// brain, memory and tools all live in this app — nothing is sent to a server.
import { invoke } from "@tauri-apps/api/core";
import { log } from "./log";
import { requireModuleAccess } from "./moduleAccess";
import { listen } from "@tauri-apps/api/event";
import { getCacheScope } from "./api";
import { agentStorageScope, AGENT_STORAGE_EVENT } from "./agentStorage";
import { notifyOwner } from "./alwaysOn";

export const hasDesktop =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface BridgeState {
  /** stopped | starting | connecting | connected | reconnecting | logged_out | error */
  state: string;
  /** PNG data URL of the pairing QR, only while it is scannable. */
  qr?: string | null;
  error?: string | null;
  /** The paired JID once connected (owner's own chat in self-chat mode). */
  me?: string | null;
  /** Native supervisor generation; never reused after a restart or re-pair. */
  sessionId?: string | null;
}

const AUTO_KEY = "filey.wa_bridge.auto";
const OWNER_KEY = "filey.wa_bridge.owner";
const ACCOUNT_KEY = "filey.wa_bridge.account";

/** Pairing belongs to an account and organization across its storage modes. */
function accountScope(): string | null {
  return agentStorageScope() ? getCacheScope() : null;
}

function boundAccount(): string {
  const account = accountScope();
  if (!account) throw new Error("Sign in to Filey before connecting WhatsApp.");
  const bound = localStorage.getItem(ACCOUNT_KEY);
  if (bound !== account)
    throw new Error(
      bound
        ? "WhatsApp belongs to another Filey account. Use Re-pair in Integrations to connect your own phone."
        : "Connect WhatsApp once in Integrations to link the existing pairing to this Filey account."
    );
  return account;
}

function visibleState(state: BridgeState): BridgeState {
  try {
    boundAccount();
    return state;
  } catch (e) {
    return { state: "stopped", error: e instanceof Error ? e.message : String(e) };
  }
}

export interface BridgeConfig {
  /** Start with the app, so WhatsApp is simply live after launch. */
  autoStart: boolean;
  /** The number the agent takes orders from, when it isn't the paired account
   *  itself — pair a spare SIM as the bot and this is your own phone. Empty
   *  means self-chat only. */
  ownerNumber: string;
}

export function getBridgeConfig(): BridgeConfig {
  const account = accountScope();
  const suffix = account ? `:${encodeURIComponent(account)}` : "";
  return {
    autoStart:
      !!account &&
      localStorage.getItem(ACCOUNT_KEY) === account &&
      (localStorage.getItem(AUTO_KEY + suffix) ?? localStorage.getItem(AUTO_KEY)) !== "0",
    ownerNumber: account ? (localStorage.getItem(OWNER_KEY + suffix) ?? "") : "",
  };
}

export function setBridgeConfig(c: Partial<BridgeConfig>): BridgeConfig {
  const account = accountScope();
  if (!account) throw new Error("Sign in to Filey before changing WhatsApp preferences.");
  const owner = c.ownerNumber?.trim();
  if (owner && (!/^\+?[\d ()-]+$/.test(owner) || !/^\d{7,15}$/.test(owner.replace(/\D/g, ""))))
    throw new Error("Enter your full phone number, including the country code.");
  const suffix = `:${encodeURIComponent(account)}`;
  if (c.autoStart !== undefined)
    localStorage.setItem(AUTO_KEY + suffix, c.autoStart ? "1" : "0");
  if (c.ownerNumber !== undefined)
    localStorage.setItem(OWNER_KEY + suffix, (owner ?? "").replace(/\D/g, ""));
  return getBridgeConfig();
}

export async function bridgeState(): Promise<BridgeState> {
  if (!hasDesktop) return { state: "stopped" };
  try {
    return visibleState(await invoke<BridgeState>("wa_bridge_state"));
  } catch (e) {
    return {
      state: "error",
      error: `Could not read WhatsApp connection status: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export async function startBridge(): Promise<BridgeState> {
  if (!hasDesktop) throw new Error("The WhatsApp bridge runs in the desktop app only.");
  const account = accountScope();
  if (!account) throw new Error("Sign in to Filey before connecting WhatsApp.");
  await requireModuleAccess("integrations");
  if (account !== accountScope()) throw new Error("Workspace changed before connecting WhatsApp.");
  const previous = localStorage.getItem(ACCOUNT_KEY);
  if (previous && previous !== account) boundAccount();
  const state = await invoke<BridgeState>("wa_bridge_start", { ownerNumber: getBridgeConfig().ownerNumber });
  if (account !== accountScope()) {
    await stopBridge();
    throw new Error(
      "Your Filey account changed while connecting WhatsApp. Connect again in Integrations."
    );
  }
  localStorage.setItem(ACCOUNT_KEY, account);
  return state;
}

/** Wipe the pairing and start again (next start shows a QR). The way out of a
 *  session the phone can no longer decrypt — see wa_bridge_reset. */
export async function resetBridge(): Promise<BridgeState> {
  if (!hasDesktop) throw new Error("The WhatsApp bridge runs in the desktop app only.");
  const account = accountScope();
  if (!account) throw new Error("Sign in to Filey before connecting WhatsApp.");
  await requireModuleAccess("integrations");
  if (account !== accountScope()) throw new Error("Workspace changed before pairing WhatsApp.");
  const state = await invoke<BridgeState>("wa_bridge_reset", { ownerNumber: getBridgeConfig().ownerNumber });
  if (account !== accountScope()) {
    await stopBridge();
    throw new Error(
      "Your Filey account changed while pairing WhatsApp. Connect again in Integrations."
    );
  }
  localStorage.setItem(ACCOUNT_KEY, account);
  return state;
}

export async function stopBridge(): Promise<void> {
  if (!hasDesktop) return;
  await invoke("wa_bridge_stop");
}

/** Live state pushed from the supervisor (QR arriving, connection opening). */
export function onBridgeState(cb: (s: BridgeState) => void): () => void {
  if (!hasDesktop) return () => {};
  const un = listen<BridgeState>("wa-bridge", (e) => cb(visibleState(e.payload)));
  return () => void un.then((f) => f()).catch(() => {});
}

/** Incoming WhatsApp message (routed from the sidecar through Rust). */
export interface WaMessage {
  id: string;
  bridgeSession: string;
  /** Epoch ms when the desktop host read it from the bridge. */
  receivedAt?: number;
  from: string;
  text: string;
  fromName?: string;
  chatJid?: string;
  attachment?: { name: string; mimetype: string; b64: string };
}

export function onWaMessage(cb: (m: WaMessage) => void): () => void {
  if (!hasDesktop) return () => void 0;
  const un = listen<WaMessage>("wa-message", (e) => cb(e.payload));
  return () => void un.then((f) => f()).catch(() => {});
}

/** A voice note the owner sent — audio arrives base64; the app transcribes it
 *  and feeds the words to the agent exactly like a typed message. */
export interface WaVoice {
  id: string;
  bridgeSession: string;
  receivedAt?: number;
  from: string;
  text: string; // unused for voice (kept for shape parity)
  fromName?: string;
  chatJid?: string;
  b64: string;
  mimetype?: string;
}

export function onWaVoice(cb: (v: WaVoice) => void): () => void {
  if (!hasDesktop) return () => void 0;
  const un = listen<WaVoice>("wa-voice", (e) => cb(e.payload));
  return () => void un.then((f) => f()).catch(() => {});
}

/** Answer an incoming message — this is the local agent's reply channel. */
export async function replyWa(id: string, text: string, sessionId: string): Promise<void> {
  if (!hasDesktop) throw new Error("The WhatsApp bridge runs in the desktop app only.");
  if (!sessionId) throw new Error("This WhatsApp request has expired. Send it again after reconnecting.");
  const account = boundAccount();
  const scope = agentStorageScope();
  await requireModuleAccess("integrations");
  if (account !== boundAccount() || scope !== agentStorageScope()) throw new Error("Workspace changed before sending WhatsApp.");
  await invoke("wa_bridge_reply", { id, text, sessionId });
}

async function connectedSession(expected?: string): Promise<string> {
  const state = await bridgeState();
  if (state.state !== "connected" || !state.sessionId || (expected && expected !== state.sessionId))
    throw new Error("WhatsApp disconnected or restarted. Reconnect before sending.");
  return state.sessionId;
}

/** Send a proactive message to a specific JID (owner notifications). */
export async function sendWa(to: string, text: string, expectedSessionId?: string): Promise<string> {
  if (!hasDesktop) throw new Error("The WhatsApp bridge runs in the desktop app only.");
  const account = boundAccount();
  const scope = agentStorageScope();
  const sessionId = await connectedSession(expectedSessionId);
  await requireModuleAccess("integrations");
  if (account !== boundAccount() || scope !== agentStorageScope()) throw new Error("Workspace changed before sending WhatsApp.");
  return await invoke<string>("wa_bridge_send", { to, text, sessionId });
}

/** Ask the owner Yes or No as a WhatsApp poll. Their vote comes back as a "yes" or "no"
 *  message, and only on the latest poll, within 15 minutes. */
export async function sendWaPoll(to: string, question: string, expectedSessionId?: string): Promise<string> {
  if (!hasDesktop) throw new Error("The WhatsApp bridge runs in the desktop app only.");
  const account = boundAccount();
  const scope = agentStorageScope();
  const sessionId = await connectedSession(expectedSessionId);
  await requireModuleAccess("integrations");
  if (account !== boundAccount() || scope !== agentStorageScope()) throw new Error("Workspace changed before sending WhatsApp.");
  return await invoke<string>("wa_bridge_send", { to, text: "", poll: question, sessionId });
}

/** Send a file (PDF, photo, document) to a JID. The desktop sidecar reads it
 *  off disk and uploads it — images go as photos, everything else as
 *  documents. Throws when the bridge is down or the file is missing. */
export async function sendWaFile(
  to: string,
  file: { path: string; filename: string; mimetype?: string; caption?: string },
  expectedSessionId?: string
): Promise<string> {
  if (!hasDesktop)
    throw new Error("Sending files over WhatsApp runs in the desktop app only.");
  const account = boundAccount();
  const scope = agentStorageScope();
  const sessionId = await connectedSession(expectedSessionId);
  await requireModuleAccess("integrations");
  if (account !== boundAccount() || scope !== agentStorageScope()) throw new Error("Workspace changed before sending WhatsApp.");
  return await invoke<string>("wa_bridge_send_file", {
    to,
    path: file.path,
    filename: file.filename,
    mimetype: file.mimetype ?? "",
    caption: file.caption ?? "",
    sessionId,
  });
}

/** Called once at boot: if the owner asked for it, bring WhatsApp up in the
 *  background so the app simply has a live channel after launch. Silent by
 *  design — a failure here must never block startup. */
let watchingAccount = false;
let lastAccount: string | null | undefined;
let autoQueue = Promise.resolve();

/** The supervisor reports "stopped" only when the sidecar exits on its own (a crash,
 *  a killed process); a stop Filey asked for detaches first and reports nothing.
 *  WhatsApp then stayed down until the next launch, and messages got no answer. */
let restarts = 0;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
export function restartDelay(attempt: number): number {
  return Math.min(60_000, 3_000 * 2 ** attempt);
}
/** A sidecar can also freeze while still reporting "connected" (a blocked pipe):
 *  messages then reach nobody. One missed ping can be a busy moment; two in a row
 *  restart it. */
let missedPings = 0;
export async function checkBridgeAlive(ping = (sessionId: string) => invoke("wa_bridge_ping", { sessionId })): Promise<"ok" | "missed" | "restart" | "idle"> {
  const s = await bridgeState();
  if (s.state !== "connected" || !s.sessionId) { missedPings = 0; return "idle"; }
  try {
    await ping(s.sessionId);
    missedPings = 0;
    return "ok";
  } catch {
    // A replaced session or a disconnect during the ping is not a freeze.
    const now = await bridgeState();
    if (now.state !== "connected" || now.sessionId !== s.sessionId) { missedPings = 0; return "idle"; }
    return ++missedPings >= 2 ? "restart" : "missed";
  }
}

/** What to tell the owner when WhatsApp ends in a state only they can fix: the phone
 *  unlinked Filey, or WhatsApp rejected the session. Null for every other state. */
export function disconnectNotice(s: BridgeState): { title: string; body: string } | null {
  if (s.state === "logged_out")
    return { title: "WhatsApp is disconnected", body: "Your phone unlinked Filey. Open Integrations in Filey and pair WhatsApp again." };
  if (s.state === "error")
    return { title: "WhatsApp is disconnected", body: s.error || "Open Integrations in Filey and reconnect WhatsApp." };
  return null;
}

function watchForCrash(): void {
  setInterval(() => {
    const account = accountScope();
    if (!account || localStorage.getItem(ACCOUNT_KEY) !== account) return;
    void checkBridgeAlive().then((result) => {
      if (result !== "restart" || account !== accountScope()) return;
      missedPings = 0;
      log.warn("whatsapp", "bridge stopped answering, restarting");
      return invoke<BridgeState>("wa_bridge_start", { ownerNumber: getBridgeConfig().ownerNumber });
    }).catch((e) => log.warn("whatsapp", "bridge watchdog failed", e));
  }, 60_000);
  let told = "";
  onBridgeState((s) => {
    if (s.state === "connected") { restarts = 0; told = ""; }
    // Nothing restarts these two by itself, and the tray keeps saying "agent on".
    const notice = disconnectNotice(s);
    if (notice && told !== s.state) {
      told = s.state;
      void notifyOwner(notice.title, notice.body);
    }
    if (s.state !== "stopped" || restartTimer) return;
    const account = accountScope();
    if (!account || !getBridgeConfig().autoStart || localStorage.getItem(ACCOUNT_KEY) !== account) return;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (account !== accountScope()) return;
      log.warn("whatsapp", "bridge stopped unexpectedly, restarting");
      void invoke<BridgeState>("wa_bridge_start", { ownerNumber: getBridgeConfig().ownerNumber })
        .catch((e) => log.warn("whatsapp", "bridge restart failed", e));
    }, restartDelay(restarts++));
  });
}

export async function autoStartBridge(): Promise<void> {
  if (!hasDesktop) return;
  if (!watchingAccount) {
    watchingAccount = true;
    window.addEventListener(AGENT_STORAGE_EVENT, () => void autoStartBridge());
    window.addEventListener("storage", () => void autoStartBridge());
    watchForCrash();
  }
  const account = accountScope();
  if (account === lastAccount) return autoQueue;
  const previous = lastAccount;
  lastAccount = account;
  autoQueue = autoQueue
    .then(async () => {
      if (account !== accountScope()) return;
      if (
        (previous && previous !== account) ||
        (localStorage.getItem(ACCOUNT_KEY) &&
          localStorage.getItem(ACCOUNT_KEY) !== account)
      )
        await stopBridge();
      if (!account || !getBridgeConfig().autoStart || account !== accountScope()) return;
      // Auto-start resumes a binding; it never claims an unbound pairing.
      boundAccount();
      await requireModuleAccess("integrations");
      if (account !== accountScope()) return;
      await invoke<BridgeState>("wa_bridge_start", { ownerNumber: getBridgeConfig().ownerNumber });
      if (account !== accountScope()) await stopBridge();
    })
    .catch((e) => log.warn("whatsapp", "bridge auto-start failed", e));
  return autoQueue;
}
