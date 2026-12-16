#!/usr/bin/env node
/*
 * Filey — WhatsApp bridge (QR pairing, local agent, no server).
 *
 * WHY A SEPARATE PROCESS
 * A QR session is a long-lived socket with rolling auth state, so it runs as a
 * sidecar the desktop app starts and outlives. It is dumb transport only: it
 * forwards each message to the LOCAL Filey agent (the app's own brain, over
 * stdin/stdout) and speaks the reply it gets back. No Supabase, no webhook
 * URL, no server — the agent, its memory and every tool run in the app.
 *
 * THE TRADE-OFF, STATED PLAINLY
 * This drives a real WhatsApp account through an unofficial library. It is
 * against WhatsApp's Terms of Service and the number CAN be banned. Use a
 * number you can afford to lose, and don't point it at bulk messaging — one
 * owner, one assistant, low volume.
 *
 * SETUP
 *   cd tools/wa-bridge && npm install && npm start
 *   → scan the QR with WhatsApp → Linked devices
 *
 * Auth state is written to the session dir the app passes (or ./auth here) —
 * that folder IS the login. Anyone holding it can message as you, so keep it
 * off shared drives and out of git.
 */
import crypto from "node:crypto";
import readline from "node:readline";
import { sendConfirmed } from "./delivery.mjs";
import { readVote } from "./poll.mjs";
import { ownerIdentity, phoneNumber } from "./identity.mjs";
import { bridgeLaunch } from "./launch.mjs";
import { whatsappClock } from "./clock.mjs";
import { mediaRequestOptions } from "./media.mjs";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
  normalizeMessageContent,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import QR from "qrcode";

// Pairing keys are private to this OS user on platforms with POSIX permissions.
process.umask(0o077);
const { stateDir, ownerNumber, checkMedia } = bridgeLaunch();
// Exercise the installed native dependencies without pairing, sockets, clock
// requests or access to an existing WhatsApp session.
if (checkMedia) {
  await (await import('./check-media.mjs')).checkMedia();
  process.exit(0);
}
// Self-chat arrives as append too. Only accept live entries from this process
// lifetime; synchronized history must never execute old business requests.
const clockReady = whatsappClock();
let messageClock;

/** One JSON object per line on stdout. The desktop app parses these to show
 *  the QR/state and to route messages to the local agent. Keep it one-line —
 *  the Rust side reads line by line. */
const emit = (obj) => console.log("FILEY " + JSON.stringify(obj));

/** Plain text out of the many shapes a WhatsApp message can arrive in. */
function textOf(m) {
  const c = normalizeMessageContent(m.message) ?? {};
  const text = (
    c.conversation ??
    c.extendedTextMessage?.text ??
    c.imageMessage?.caption ??
    c.videoMessage?.caption ??
    c.documentMessage?.caption ??
    ""
  );
  return typeof text === "string" ? text.trim() : "";
}

/** Replies arrive on stdin as `FILEY {"type":"reply","id":...,"text":...}`.
 *  Each outstanding message awaits its reply by id; anything else is ignored. */
const pending = new Map(); // id -> { resolve, timer, ackTimer, jid, timedOut }
/** One agent turn can be several LLM calls, and the desktop AI proxy allows
 *  180s per call — two minutes was short enough that a real piece of work
 *  (look up the customer, price the lines, draft the invoice) blew through it,
 *  and the answer that arrived afterwards was thrown away. */
const REPLY_TIMEOUT_MS = 240_000;
/** WhatsApp shows "typing…" the whole time the agent works, which reads as a person
 *  answering. A line every two seconds made each answer open with the same robotic
 *  notice, so only a task still running after this long gets one. */
const ACK_AFTER_MS = 15_000;
/** An attachment download shows no typing, so it is acknowledged quickly. */
const MEDIA_ACK_AFTER_MS = 2_000;
/** The app's replies open with this line (waFormat in src/lib/waAgent.ts); the
 *  bridge's own messages use the same bold heading and solid separator. */
const HEADER = "*Filey Agent*\n────────────";

/** The live socket (set in start()); the stdin `send` handler uses it for
 *  proactive owner notifications. */
let activeSock = null;
let connected = false;
let closing = false;
let qrGeneration = 0;

/** Message ids this bridge sent itself. In self-chat every outgoing message
 *  comes straight back through messages.upsert as fromMe on our own JID, so
 *  without this the agent answers its own replies forever.
 *  ponytail: bounded Set, oldest evicted — ids only need to survive the round
 *  trip (milliseconds). */
const sentIds = new Set();
const sentMessages = new Map();
// Bounded replay window across reconnects; provider re-delivery must not repeat a tool.
const receivedIds = new Set();
const typing = new Map();
const mediaDownloads = new Set();
/** The one approval poll a vote can answer: the latest, for 15 minutes (the app's approval
 *  window). The app approves its latest proposal on "yes", so an older poll must not count. */
let approvalPoll = null;
const POLL_TTL_MS = 15 * 60_000;

/** "yes"/"no" from the owner's vote on the open approval poll, else null. */
function approvalVote(m, update, sock) {
  const id = update?.pollCreationMessageKey?.id;
  const poll = approvalPoll;
  const secret = sentMessages.get(id)?.messageContextInfo?.messageSecret;
  if (!poll || poll.id !== id || !secret || !update.vote || Date.now() - poll.at > POLL_TTL_MS) return null;
  const mine = [sock.user?.id, sock.user?.lid];
  const choice = readVote(update.vote, {
    pollId: id, secret, creators: mine,
    voters: m.key.fromMe ? mine : [m.key.participant, m.key.remoteJid, m.key.participantAlt, m.key.remoteJidAlt],
  });
  if (choice) approvalPoll = null; // one answer per poll
  return choice;
}

// Several pending turns in the same chat share one heartbeat. Presence is
// best-effort and never blocks receipt, delivery, or the owner security gate.
function beginTyping(jid) {
  let activity = typing.get(jid);
  if (!activity) {
    activity = { count: 0, sending: false };
    const pulse = () => {
      if (!connected || !activeSock?.sendPresenceUpdate || activity.sending) return;
      activity.sending = true;
      void Promise.resolve().then(() => activeSock?.sendPresenceUpdate("composing", jid))
        .catch(() => {}).finally(() => { activity.sending = false; });
    };
    activity.timer = setInterval(pulse, 8_000);
    activity.timer.unref?.();
    typing.set(jid, activity);
    pulse();
  }
  activity.count++;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--activity.count > 0) return;
    clearInterval(activity.timer);
    typing.delete(jid);
    if (connected && activeSock?.sendPresenceUpdate)
      void Promise.resolve().then(() => activeSock?.sendPresenceUpdate("paused", jid)).catch(() => {});
  };
}
function remember(id, message) {
  if (!id) return;
  sentIds.add(id);
  if (message) sentMessages.set(id, message);
  if (sentIds.size > 200) {
    const oldest = sentIds.values().next().value;
    sentIds.delete(oldest);
    sentMessages.delete(oldest);
  }
}

/** Send on the live socket, remembering the id so our own message doesn't come
 *  back through messages.upsert as a new question. Never throws. */
async function sendTo(jid, text) {
  if (!jid || !text || !activeSock) return;
  try {
    await sendConfirmed(connected ? activeSock : null, { to: jid, text }, remember);
  } catch (e) {
    console.error("send failed:", e?.message);
  }
}

/** Acknowledgment flows back through Rust; writing stdin alone is not delivery. */
async function deliver(command) {
  try {
    // Empty replies deliberately release non-owner chats without sending anything.
    const skipped = command.type === "reply" && !command.text;
    const messageId = skipped ? null : await sendConfirmed(connected ? activeSock : null, command, remember);
    if (command.poll && messageId) approvalPoll = { id: messageId, at: Date.now() };
    if (command.requestId)
      emit({ type: "delivery", requestId: command.requestId, ok: true, messageId, skipped });
  } catch (e) {
    if (command.requestId)
      emit({
        type: "delivery",
        requestId: command.requestId,
        ok: false,
        error: e?.message || "WhatsApp did not confirm delivery.",
      });
    else console.error("send failed:", e?.message);
  }
}

function startStdinLoop() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  // Parent exit closes stdin. Do not leave a socket without the owner gate.
  rl.on("close", async () => {
    closing = true;
    connected = false;
    stopMediaDownloads();
    qrGeneration++;
    try { activeSock?.end?.(undefined); } catch { /* already closed */ }
    await credentialWrites;
    process.exit(0);
  });
  rl.on("line", (line) => {
    const prefix = "FILEY ";
    if (!line.startsWith(prefix)) return;
    let v;
    try {
      v = JSON.parse(line.slice(prefix.length));
    } catch {
      return;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    if (v.type === "reply") {
      const r = pending.get(v.id);
      if (r) {
        pending.delete(v.id);
        clearTimeout(r.timer);
        clearTimeout(r.ackTimer);
        r.stopTyping();
        // A late answer is still the answer: deliver it as its own message
        // instead of dropping it because a timer fired first.
        const reply = { ...v, to: r.jid, text: v.text ?? "" };
        if (r.timedOut) void deliver(reply);
        else r.resolve(reply);
      } else if (v.requestId) {
        emit({
          type: "delivery",
          requestId: v.requestId,
          ok: false,
          error:
            "This WhatsApp request expired. Check the conversation before trying again.",
        });
      }
    }
    // Liveness check from Filey's watchdog: an answer proves this event loop and
    // its pipes still run, which a "connected" status alone does not.
    if (v.type === "ping" && v.requestId) {
      emit({ type: "delivery", requestId: v.requestId, ok: true, messageId: null, skipped: true, connected });
    }
    if (v.type === "send") {
      // Proactive message to a specific JID (owner notifications). The desktop
      // app drives these after pairing; before that activeSock is null.
      void deliver(v);
    }
    if (v.type === "send_file") {
      // A PDF, photo or document the agent produced, delivered into the chat.
      // The app passes an absolute path; the file is read here so multi-MB
      // payloads never cross the stdin pipe.
      void deliver(v);
    }
  });
}

/** Send a message to the local agent and wait for its reply. Never throws.
 *  The entry survives its own timeout so a slow answer is still delivered. */
function askAgent(jid, event) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const entry = { resolve, jid, timedOut: false, stopTyping: beginTyping(jid) };
    entry.ackTimer = setTimeout(() => {
      if (pending.has(id)) void sendTo(jid, `${HEADER}\n\nStill working on this. I'll reply here as soon as it's done.`);
    }, ACK_AFTER_MS);
    entry.timer = setTimeout(() => {
      entry.timedOut = true;
      entry.stopTyping();
      // Stop holding this chat's turn, but keep the entry around a while: if
      // the app answers late, the reply handler sends it as its own message.
      setTimeout(() => pending.delete(id), 120_000).unref?.();
      resolve({
        to: jid,
        text: `${HEADER}\n\nThe app didn't answer in time — make sure Filey is open and the WhatsApp bridge is connected. I'll send the answer if it still lands.`,
      });
    }, REPLY_TIMEOUT_MS);
    pending.set(id, entry);
    emit({ ...event, id, chatJid: jid });
  });
}

async function downloadLimited(message, limit, signal) {
  signal.throwIfAborted();
  const content = normalizeMessageContent(message.message) ?? {};
  const media = content.documentMessage || content.imageMessage || content.audioMessage || content.videoMessage;
  const options = mediaRequestOptions(media);
  let stream;
  const abort = () => stream?.destroy(new Error("Attachment download stopped"));
  signal.addEventListener("abort", abort, { once: true });
  const chunks = [];
  let size = 0;
  try {
    stream = await downloadMediaMessage(message, "stream", { options: { ...options, signal } });
    if (signal.aborted) abort();
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new Error("Attachment exceeds its size limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally { signal.removeEventListener("abort", abort); stream?.destroy?.(); }
}

/** Media must not block the event loop's later /stop or text messages. Bound
 * concurrent downloads and show presence before the provider finishes them. */
async function forwardMedia(jid, socket, work) {
  if (mediaDownloads.size >= 3) {
    await sendTo(jid, `${HEADER}\n\nI'm receiving your earlier files. Wait for a reply before sending another.`);
    return;
  }
  const controller = new AbortController();
  mediaDownloads.add(controller);
  const stopTyping = beginTyping(jid);
  const ack = setTimeout(() => {
    if (!controller.signal.aborted && connected && socket === activeSock)
      void sendTo(jid, `${HEADER}\n\nReceiving your attachment — I'll send the result here. Keep Filey open while I work.`);
  }, MEDIA_ACK_AFTER_MS);
  const timeout = setTimeout(() => controller.abort(), 30_000);
  timeout.unref?.();
  try { await work(controller.signal); }
  catch {
    if (!controller.signal.aborted && connected && socket === activeSock)
      await sendTo(jid, `${HEADER}\n\nI couldn't download that file. Send it again as a document under 12 MB.`);
    else if (connected && socket === activeSock && !controller.signal.reason?.fileyStop)
      await sendTo(jid, `${HEADER}\n\nThat attachment took too long to download. Send it again or try a smaller file.`);
  } finally {
    clearTimeout(ack);
    clearTimeout(timeout);
    mediaDownloads.delete(controller);
    stopTyping();
  }
}

function stopMediaDownloads() {
  for (const controller of mediaDownloads) controller.abort({ fileyStop: true });
}

/** Reconnect ONCE per drop, on a fresh socket, with the dead one fully torn
 *  down first.
 *
 *  This used to call start() straight from the close handler. Nothing stopped
 *  the old socket, so every drop left another live socket behind, all sharing
 *  the same auth folder and all writing signal state: the phone ends up unable
 *  to decrypt what the stale session sends, and shows "Waiting for this
 *  message" where the reply should be. A flapping connection also meant the
 *  same incoming message was handled by several sockets at once. */
let reconnecting = false;
let backoffStep = 0;
let credentialWrites = Promise.resolve();
let startupStage = "pairing";

/** Safe support details only: provider exceptions may contain pairing material. */
function startupFailure(error) {
  const codes = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "ENOMEM", "ENOSPC", "EMFILE", "ENFILE", "EBUSY", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE", "ERR_INVALID_URL", "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ERR_WORKER_INIT_FAILED"];
  const names = ["TypeError", "RangeError", "ReferenceError", "SyntaxError", "Error"];
  const detail = codes.includes(error?.code) ? error.code : names.includes(error?.name) ? error.name : "Error";
  return { type: "status", state: "error", error: `WhatsApp bridge could not start (${startupStage}: ${detail}). Close Filey and reconnect.` };
}

function reconnect(dead) {
  if (closing) return;
  stopMediaDownloads();
  try {
    // Stop it answering and stop it re-entering here — but NOT `creds.update`.
    // Baileys flushes credential updates (prekey counters, identity state) as
    // it shuts down, and those are saved by that listener while the signal keys
    // are written straight to disk by the auth state. Dropping the listener
    // first loses the creds half, so the folder ends up with keys newer than
    // the creds that index them — after which the phone cannot decrypt what we
    // send and shows "Waiting for this message". End first, unsubscribe after.
    dead?.ev?.removeAllListeners?.("messages.upsert");
    dead?.ev?.removeAllListeners?.("connection.update");
    dead?.end?.(undefined);
  } catch {
    // already gone
  }
  if (activeSock === dead) activeSock = null;
  connected = false;
  if (reconnecting) return;
  reconnecting = true;
  const wait = Math.min(30_000, 2_000 * 2 ** backoffStep++);
  setTimeout(async () => {
    await credentialWrites;
    if (closing) return;
    dead?.ev?.removeAllListeners?.("creds.update");
    reconnecting = false;
    start().catch((e) => {
      emit(startupFailure(e));
      reconnect(activeSock);
    });
  }, wait);
}

/** WhatsApp turns away a client that reports an old Web version ("Connection Failure", before
 *  any QR), and the version Baileys ships with goes stale within weeks. Ask for the current one
 *  (WhatsApp Web first, then Baileys' own list); offline, Baileys' built-in version is used. */
let waVersion;
async function currentWaVersion() {
  if (waVersion) return waVersion;
  for (const latest of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    try {
      const { version, isLatest } = await latest({ timeout: 8000 });
      if (isLatest && Array.isArray(version) && version.length === 3) return (waVersion = version);
    } catch {
      // try the next source
    }
  }
  return undefined;
}

async function start() {
  if (closing) return;
  messageClock = await clockReady;
  if (closing) return;
  // The session folder IS the login, so it must survive app updates and live
  // somewhere writable. The desktop app passes its per-user data dir; a human
  // running this from the repo gets ./auth next to the script.
  const authDir = stateDir;
  // Never two sockets on one auth folder. Both would write signal state and the
  // phone would stop being able to decrypt us; one live socket is the whole
  // invariant this file has to hold.
  if (activeSock) {
    const old = activeSock;
    activeSock = null;
    try {
      old.ev?.removeAllListeners?.("messages.upsert");
      old.ev?.removeAllListeners?.("connection.update");
      old.end?.(undefined);
    } catch {
      // already gone
    }
  }
  startupStage = "pairing";
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  if (closing) return;
  // Signal keys and credentials belong to the same session. A reconnect must
  // wait for both, not just creds.json, before opening the replacement socket.
  const writeKeys = state.keys.set;
  const persist = (write) => {
    const result = credentialWrites.then(write);
    credentialWrites = result.catch(() => {
      closing = true;
      connected = false;
      emit({ type: "status", state: "error", error: "WhatsApp could not save its pairing. Check free disk space, then reconnect." });
      activeSock?.end?.(undefined);
    });
    return result;
  };
  state.keys.set = (data) => persist(() => writeKeys(data));
  startupStage = "version";
  const version = await currentWaVersion();
  if (closing) return;
  startupStage = "socket";
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    // WhatsApp asks for the original payload when a receiving device could
    // not decrypt it. Without this callback it stays "Waiting for message".
    getMessage: async (key) => sentMessages.get(key.id),
  });
  activeSock = sock;
  connected = false;
  startupStage = "listeners";

  sock.ev.on("creds.update", () => {
    void persist(saveCreds).catch(() => {});
  });

  sock.ev.on("connection.update", (u) => {
    if (closing || sock !== activeSock) return;
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      const generation = ++qrGeneration;
      // QR contents grant account access. Show them only in the pairing UI.
      QR.toDataURL(qr, { margin: 1, width: 320 })
        .then((dataUrl) => { if (!closing && generation === qrGeneration && activeSock === sock && !connected) emit({ type: "qr", dataUrl }); })
        .catch((e) => console.error("qr encode failed:", e.message));
    }
    if (connection === "open") {
      qrGeneration++;
      connected = true;
      backoffStep = 0;
      console.log(
        "\n✅ Paired. Message this number from your own WhatsApp and the agent answers.\n"
      );
      emit({ type: "status", state: "connected", me: sock.user?.id ?? null });
    }
    if (connection === "connecting") emit({ type: "status", state: "connecting" });
    if (connection === "close") {
      connected = false;
      // 401 (loggedOut) means the phone unlinked us — reconnecting would spin
      // forever, so stop and make the human re-scan.
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error(
          "Logged out on the phone. Delete the session dir and run again to re-pair."
        );
        emit({ type: "status", state: "logged_out" });
        process.exit(1);
        return;
      }
      if ([DisconnectReason.badSession, DisconnectReason.multideviceMismatch, DisconnectReason.forbidden, DisconnectReason.connectionReplaced].filter(Boolean).includes(code)) {
        emit({ type: "status", state: "error", error: "WhatsApp rejected this session. Close other Filey instances, then reconnect or re-pair in Integrations." });
        process.exit(1);
        return;
      }
      console.warn("Connection dropped — reconnecting…");
      emit({ type: "status", state: "reconnecting" });
      reconnect(sock);
    }
  });

  sock.ev.on("messages.upsert", async (event) => {
    if (!event || !Array.isArray(event.messages)) return;
    const { messages, type } = event;
    if (type !== "notify" && type !== "append") return;
    for (const m of messages) {
      if (closing || sock !== activeSock || !connected) return;
      if (!m?.key || typeof m.key.remoteJid !== "string" || typeof m.key.id !== "string" || !m.key.id) continue;
      if (m.key.remoteJid.endsWith("@g.us")) continue; // ignore group chats
      if (sentIds.has(m.key.id)) continue; // our own reply echoing back

      const identity = ownerIdentity(m.key, sock.user, ownerNumber);
      // Reject strangers before downloading audio, queuing a turn or sending
      // the bridge's automatic acknowledgement/timeout messages.
      if (!identity) continue;
      const { jid, phone } = identity;

      if (type === "append") {
        const timestamp = Number(m.messageTimestamp);
        if (!m.key.fromMe || phone !== phoneNumber(sock.user?.id) ||
            !Number.isFinite(timestamp) || timestamp < messageClock.startedAtSeconds ||
            timestamp > messageClock.nowSeconds() + 60) continue;
      }

      const text = textOf(m);
      // IDs protect current sends; the marker also protects restored self-chat
      // answers whose IDs are no longer in the bounded in-memory set.
      // Recognize old combining underlines too, so replies from before an
      // update cannot become new self-chat tasks.
      if (m.key.fromMe && text.split("\n", 1)[0].replace(/[\u0332*_\u26a1]/g, "").trim().toLowerCase() === "filey agent") continue;

      // WhatsApp may re-deliver a message using its phone JID and its LID.
      // Both are the same authenticated owner and must execute only once.
      const receivedId = `${phone}:${m.key.id}`;
      if (receivedIds.has(receivedId)) continue;
      receivedIds.add(receivedId);
      if (receivedIds.size > 1000) receivedIds.delete(receivedIds.values().next().value);

      const name = m.pushName ?? phone;

      const content = normalizeMessageContent(m.message) ?? {};
      if (content.pollUpdateMessage) {
        // A tap on the approval poll is the owner's typed "yes" or "no".
        const choice = approvalVote(m, content.pollUpdateMessage, sock);
        if (choice) void askAgent(jid, { type: "message", from: phone, text: choice, fromName: name }).then(deliver);
        continue;
      }
      // Answering in words closes the poll: a later tap must not approve what comes next.
      if (text || content.documentMessage || content.imageMessage || content.videoMessage || content.audioMessage) approvalPoll = null;
      if (!content.documentMessage && !content.imageMessage && !content.videoMessage && !content.audioMessage && ["/stop", "/new"].includes(text.toLowerCase()))
        stopMediaDownloads();
      const document = content.documentMessage || content.imageMessage || content.videoMessage;
      if (document) {
        // Only authenticated owner media is downloaded. Bound the stream even
        // when provider metadata is absent or incorrect.
        if (Number(document.fileLength) > 12 * 1024 * 1024) {
          await sendTo(jid, `${HEADER}\n\nSend a PDF or image smaller than 12 MB.`);
          continue;
        }
        void forwardMedia(jid, sock, async signal => {
          const bytes = await downloadLimited(m, 12 * 1024 * 1024, signal);
          if (signal.aborted || closing || !connected || sock !== activeSock) return;
          // eslint-disable-next-line no-control-regex -- Strip control bytes from an untrusted filename.
          const filename = String(document.fileName || (content.imageMessage ? "photo.jpg" : content.videoMessage ? "video.mp4" : "document.pdf")).split(/[\\/]/).pop().replace(/[\x00-\x1f]/g, "").slice(0, 160);
          void askAgent(jid, { type: "message", from: phone, text: text || "Tell me what is in this attachment.", fromName: name, attachment: {
            name: filename || "attachment", mimetype: document.mimetype || "application/octet-stream", b64: bytes.toString("base64"),
          } }).then(deliver);
        });
        continue;
      }
      if (!text) {
        // Voice notes are speech, not silence: hand the audio to the app for
        // transcription. The note registers a pending entry exactly like a
        // typed message — the app's reply arrives as `reply` against the same
        // id, and without that entry the reply was written to nobody and the
        // owner sat staring at a read bubble that never answered. Capped: a
        // 40-minute voice memo is not a prompt.
        const audio = normalizeMessageContent(m.message)?.audioMessage;
        if (audio) {
          if (Number(audio.fileLength) > 8 * 1024 * 1024 || Number(audio.seconds) > 300) {
            void sendTo(jid, `${HEADER}\n\nSend a voice note shorter than five minutes and smaller than 8 MB.`);
            continue;
          }
          void forwardMedia(jid, sock, async signal => {
            const buf = await downloadLimited(m, 8 * 1024 * 1024, signal);
            if (signal.aborted || closing || !connected || sock !== activeSock) return;
            if (buf && buf.length <= 8 * 1024 * 1024) {
              void askAgent(jid, {
                  type: "voice_note",
                  from: phone,
                  fromName: name,
                  b64: buf.toString("base64"),
                  mimetype: audio.mimetype || "audio/ogg; codecs=opus",
              }).then(deliver);
            } else {
              console.error("voice note too large, skipped");
            }
          });
        }
        continue;
      }

      // Don't hold the provider event loop while a model works. The desktop
      // serializes turns; the bridge still receives disconnects and new inputs.
      void askAgent(jid, { type: "message", from: phone, text, fromName: name }).then(deliver);
      // Sent on the CURRENT socket, not the one this message arrived on: a
      // reconnect during a long agent run would otherwise send on a dead
      // session, which the phone shows as "Waiting for this message".
    }
  });
}

startStdinLoop();
start().catch((e) => {
  emit(startupFailure(e));
  process.exit(1);
});
