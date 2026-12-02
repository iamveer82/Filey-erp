// The BACKUP Instagram route (Meta, lib/instagram.ts, is the main one), on the owner's Composio
// connection: the DM inbox (live chat), comment replies and keyword auto-replies, the ManyChat-style automation OpenReply (diwennee/openreply, MIT)
// does. Composio's Meta app is already approved, so the owner connects in one click instead of
// building a Meta app and waiting for App Review. Auto-replies run on this desktop: they work
// while Filey is open, the tray included.
//
// Instagram only allows a DM to someone who messaged the account first (24 h window). A
// comment rule therefore replies under the comment and tries the DM; a refused DM is logged,
// and the public reply can ask them to message a keyword, which a DM rule then answers.
import { tools } from "./api";
import { composioExecute, composioList } from "./composio";
import { agentStorageScope, readAgentStorage, writeAgentStorage } from "./agentStorage";
import { metaInstagram } from "./instagram";

export interface IgThread { id: string; with: string; withId?: string; updated: string; preview?: string }
export interface IgMessage { id: string; text: string; at: string; fromMe: boolean; fromId?: string; from?: string }
export interface IgPost { id: string; caption: string; at: string; permalink?: string; comments?: number }
export interface IgComment { id: string; text: string; at: string; fromId?: string; from?: string }
export interface IgAutoReply {
  id: string;
  /** dm: someone messages the account; comment: someone comments on a recent post. */
  on: "dm" | "comment";
  keywords: string[];
  /** The DM sent back ({{username}} works). */
  reply: string;
  /** comment rules: the reply posted under the comment. */
  publicReply?: string;
  active: boolean;
  sent?: number;
  createdAt: string;
}
export interface IgActivity { at: string; kind: "dm" | "comment"; who: string; text: string; ok: boolean; note?: string }

export const RULES_KEY = "instagram_auto_replies";
const STATE_KEY = "filey.instagram.autoreply";
const LOG_KEY = "filey.instagram.activity";

type Row = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const obj = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? value as Row : {});

/** Composio wraps Graph replies differently per tool: take the first list of records in it. */
export function recordsIn(value: unknown, depth = 0): Row[] {
  if (Array.isArray(value)) return value.filter((item): item is Row => !!item && typeof item === "object" && !Array.isArray(item));
  if (!value || typeof value !== "object" || depth > 4) return [];
  const row = value as Row;
  for (const key of ["data", "messages", "conversations", "comments", "media", "items", "results"]) {
    const found = recordsIn(row[key], depth + 1);
    if (found.length) return found;
  }
  for (const child of Object.values(row)) {
    const found = recordsIn(child, depth + 1);
    if (found.length) return found;
  }
  return [];
}

async function run(slug: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await composioExecute(slug, args);
  const error = typeof result.error === "string" ? result.error : result.error?.message;
  if (error || result.successful === false) throw new Error(error || "Instagram did not accept the request.");
  return result.data;
}

let connectedAt = 0;
let connected = false;
/** Is Instagram connected through Composio for this workspace? Cached for a minute. */
export async function instagramConnected(force = false): Promise<boolean> {
  if (!force && Date.now() - connectedAt < 60_000) return connected;
  const list = await composioList();
  connected = (list.items ?? []).some(item => item.toolkit?.slug === "instagram" && item.status === "ACTIVE");
  connectedAt = Date.now();
  return connected;
}

let me: { id: string; username: string } | null = null;
let meScope: string | null = null;
export async function myInstagram(): Promise<{ id: string; username: string }> {
  if (me && meScope === agentStorageScope()) return me;
  const data = obj(await run("INSTAGRAM_GET_USER_INFO", {}));
  const user = { ...obj(data.data), ...data };
  me = { id: str(user.id) || str(user.user_id), username: str(user.username) };
  meScope = agentStorageScope();
  return me;
}

export async function listThreads(): Promise<IgThread[]> {
  const mine = await myInstagram();
  const rows = recordsIn(await run("INSTAGRAM_LIST_ALL_CONVERSATIONS", { limit: 25 }));
  return rows.map(row => {
    const people = recordsIn(obj(row.participants)).concat(recordsIn(row.participants));
    const other = people.find(person => str(person.id) !== mine.id && str(person.username) !== mine.username);
    const last = recordsIn(obj(row.messages))[0];
    return {
      id: str(row.id),
      with: str(other?.username) || str(other?.name) || "Instagram user",
      withId: str(other?.id) || undefined,
      updated: str(row.updated_time) || str(row.updatedTime),
      preview: str(last?.message) || str(row.snippet) || undefined,
    };
  }).filter(thread => thread.id);
}

/** Oldest first, the way a chat reads. */
export async function listMessages(threadId: string): Promise<IgMessage[]> {
  const mine = await myInstagram();
  const rows = recordsIn(await run("INSTAGRAM_LIST_ALL_MESSAGES", { conversation_id: threadId, limit: 25 }));
  return rows.map(row => {
    const from = obj(row.from);
    const fromId = str(from.id);
    return {
      id: str(row.id),
      text: str(row.message) || str(row.text) || (row.attachments ? "[attachment]" : ""),
      at: str(row.created_time) || str(row.timestamp),
      fromMe: !!fromId && (fromId === mine.id || str(from.username) === mine.username),
      fromId: fromId || undefined,
      from: str(from.username) || undefined,
    };
  }).filter(message => message.id).sort((a, b) => a.at.localeCompare(b.at));
}

export async function sendDm(recipientId: string, text: string): Promise<string> {
  const words = text.trim();
  if (!recipientId || !words) throw new Error("Choose who to message and write the message.");
  if (words.length > 1000) throw new Error("Instagram messages are limited to 1,000 characters.");
  return str(obj(await run("INSTAGRAM_SEND_TEXT_MESSAGE", { recipient_id: recipientId, text: words })).message_id);
}

export async function markSeen(recipientId: string): Promise<void> {
  await run("INSTAGRAM_MARK_SEEN", { recipient_id: recipientId }).catch(() => undefined);
}

export async function recentPosts(limit = 6): Promise<IgPost[]> {
  return recordsIn(await run("INSTAGRAM_GET_USER_MEDIA", { limit })).map(row => ({
    id: str(row.id),
    caption: str(row.caption),
    at: str(row.timestamp),
    permalink: str(row.permalink) || undefined,
    comments: typeof row.comments_count === "number" ? row.comments_count : undefined,
  })).filter(post => post.id);
}

export async function postComments(postId: string): Promise<IgComment[]> {
  return recordsIn(await run("INSTAGRAM_GET_POST_COMMENTS", { ig_post_id: postId, limit: 50 })).map(row => {
    const from = obj(row.from);
    return { id: str(row.id), text: str(row.text) || str(row.message), at: str(row.timestamp),
      fromId: str(from.id) || undefined, from: str(from.username) || str(row.username) || undefined };
  }).filter(comment => comment.id);
}

export async function replyToComment(commentId: string, text: string): Promise<void> {
  if (!commentId || !text.trim()) throw new Error("Choose a comment and write the reply.");
  await run("INSTAGRAM_REPLY_TO_COMMENT", { ig_comment_id: commentId, message: text.trim() });
}

// ── Keyword rules ────────────────────────────────────────────────────────────

/** Same word however it was typed: case, Latin accents, Arabic letter forms and vowel marks,
 *  Arabic-Indic digits ("سعر", "سعـر" and "سِعر" all match). */
export function foldText(text: string): string {
  return text.toLowerCase().normalize("NFKD")
    .replace(/[̀-ًͯ-ٰٟـ‌-‏]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) % 16));
}

/** A keyword matches as a whole word or phrase; no keywords means every message. */
export function matchesKeywords(text: string, keywords: string[]): boolean {
  const words = keywords.map(foldText).map(word => word.trim()).filter(Boolean);
  if (!words.length) return true;
  const hay = ` ${foldText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `;
  return words.some(word => hay.includes(` ${word.split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `));
}

export function fillReply(template: string, username?: string): string {
  return template.replace(/\{\{\s*(?:username|first_name|name)\s*\}\}/gi, username ? `@${username}` : "").replace(/[ \t]+([,.!?])/g, "$1").trim();
}

export function parseRules(raw: string | undefined): IgAutoReply[] {
  try {
    const value: unknown = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value.filter((rule): rule is IgAutoReply =>
      !!rule && typeof rule === "object" && typeof rule.id === "string" && (rule.on === "dm" || rule.on === "comment")
      && Array.isArray(rule.keywords) && typeof rule.reply === "string") : [];
  } catch { return []; }
}

export async function loadAutoReplies(): Promise<IgAutoReply[]> {
  return parseRules((await tools.settings()).find(row => row.key === RULES_KEY)?.value);
}

/** Add or replace (same id) one rule. */
export async function saveAutoReply(input: Partial<IgAutoReply> & Pick<IgAutoReply, "on" | "reply">): Promise<IgAutoReply> {
  const keywords = [...new Set((input.keywords ?? []).map(word => String(word).trim()).filter(Boolean))].slice(0, 30);
  const reply = input.reply.trim();
  if (!reply) throw new Error("Write the reply this rule sends.");
  if (reply.length > 1000 || (input.publicReply ?? "").length > 300) throw new Error("Keep the DM under 1,000 characters and the comment reply under 300.");
  if (input.on === "comment" && !keywords.length) throw new Error("A comment rule needs at least one keyword, or it would answer every comment.");
  const rules = await loadAutoReplies();
  const old = rules.find(rule => rule.id === input.id);
  const rule: IgAutoReply = {
    id: old?.id ?? crypto.randomUUID(), on: input.on, keywords, reply,
    publicReply: input.on === "comment" ? (input.publicReply?.trim() || "Sent you a DM 📩") : undefined,
    active: input.active ?? old?.active ?? true, sent: old?.sent ?? 0, createdAt: old?.createdAt ?? new Date().toISOString(),
  };
  await tools.setSetting(RULES_KEY, JSON.stringify([rule, ...rules.filter(item => item.id !== rule.id)]));
  return rule;
}

export async function deleteAutoReply(id: string): Promise<void> {
  const rules = await loadAutoReplies();
  await tools.setSetting(RULES_KEY, JSON.stringify(rules.filter(rule => rule.id !== id)));
}

// ── The worker ───────────────────────────────────────────────────────────────

interface WorkerState { threads: Record<string, string>; lastSeen: Record<string, number>; comments: string[]; commentsAt: number; checkedAt?: number }
/** Graph times look like 2026-11-26T09:30:00+0000; Date.parse wants the offset as +00:00. */
export const igTime = (value: string) => Date.parse(value.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) || 0;
const readJson = <T,>(key: string, fallback: T): T => {
  try { return JSON.parse(readAgentStorage(key) || "null") ?? fallback; } catch { return fallback; }
};

export function instagramActivity(): IgActivity[] {
  return readJson<IgActivity[]>(LOG_KEY, []);
}
function logActivity(entry: IgActivity, scope: string) {
  try { writeAgentStorage(LOG_KEY, JSON.stringify([entry, ...instagramActivity()].slice(0, 60)), scope); } catch { /* log is best effort */ }
}

const COMMENT_EVERY_MS = 2 * 60_000;
let running = false;

/** One pass: answer new DMs and comments that match an active rule. The first pass only
 *  records what is already there, so turning rules on never answers old messages. */
export async function runInstagramAutoReplies(): Promise<void> {
  const scope = agentStorageScope();
  if (running || !scope) return;
  running = true;
  try {
    const rules = (await loadAutoReplies()).filter(rule => rule.active);
    if (!rules.length || !(await instagramConnected())) return;
    // Composio is the backup: with Meta connected, its webhook answers and these rules stay paused.
    if (await metaInstagram()) return;
    const state = readJson<WorkerState>(STATE_KEY, { threads: {}, lastSeen: {}, comments: [], commentsAt: 0 });
    const baseline = !state.checkedAt;
    const passStarted = Date.now();
    const sentBy = new Map<string, number>();
    const answer = async (rule: IgAutoReply, kind: IgActivity["kind"], who: string, act: () => Promise<string | void>) => {
      try {
        const note = await act();
        sentBy.set(rule.id, (sentBy.get(rule.id) ?? 0) + 1);
        logActivity({ at: new Date().toISOString(), kind, who, text: rule.reply, ok: true, note: note || undefined }, scope);
      } catch (error) {
        logActivity({ at: new Date().toISOString(), kind, who, text: rule.reply, ok: false, note: error instanceof Error ? error.message : String(error) }, scope);
      }
    };

    const dmRules = rules.filter(rule => rule.on === "dm");
    if (dmRules.length) {
      for (const thread of await listThreads()) {
        if (state.threads[thread.id] === thread.updated) continue;
        state.threads[thread.id] = thread.updated;
        const messages = await listMessages(thread.id);
        // A conversation new since the last pass is read from that pass on: its first message counts.
        const since = state.lastSeen[thread.id] ?? state.checkedAt ?? passStarted;
        const newest = messages[messages.length - 1];
        if (newest) state.lastSeen[thread.id] = Math.max(since, igTime(newest.at));
        if (baseline) continue;
        for (const message of messages.filter(m => !m.fromMe && igTime(m.at) > since)) {
          const to = message.fromId || thread.withId;
          const rule = dmRules.find(item => matchesKeywords(message.text, item.keywords));
          if (rule && to) await answer(rule, "dm", message.from || thread.with, () => sendDm(to, fillReply(rule.reply, message.from || thread.with)).then(() => undefined));
        }
      }
    }

    const commentRules = rules.filter(rule => rule.on === "comment");
    if (commentRules.length && Date.now() - state.commentsAt >= COMMENT_EVERY_MS) {
      state.commentsAt = Date.now();
      const mine = await myInstagram();
      const seen = new Set(state.comments);
      for (const post of await recentPosts(5)) {
        for (const comment of await postComments(post.id)) {
          if (seen.has(comment.id)) continue;
          seen.add(comment.id);
          if (baseline || comment.fromId === mine.id || comment.from === mine.username) continue;
          const rule = commentRules.find(item => matchesKeywords(comment.text, item.keywords));
          if (!rule) continue;
          await answer(rule, "comment", comment.from || "someone", async () => {
            if (rule.publicReply) await replyToComment(comment.id, fillReply(rule.publicReply, comment.from));
            if (!comment.fromId) return "Replied under the comment.";
            // Instagram refuses a DM to someone who has not messaged the account first.
            try { await sendDm(comment.fromId, fillReply(rule.reply, comment.from)); return "Replied and sent the DM."; }
            catch { return "Replied under the comment. Instagram did not allow the DM: they have not messaged you yet."; }
          });
        }
      }
      state.comments = [...seen].slice(-800);
    }

    state.checkedAt = passStarted;
    if (scope !== agentStorageScope()) return;
    writeAgentStorage(STATE_KEY, JSON.stringify(state), scope);
    if (sentBy.size) {
      const fresh = await loadAutoReplies();
      await tools.setSetting(RULES_KEY, JSON.stringify(fresh.map(rule => sentBy.has(rule.id) ? { ...rule, sent: (rule.sent ?? 0) + sentBy.get(rule.id)! } : rule)));
    }
  } finally {
    running = false;
  }
}

let started = false;
/** Desktop boot: check once a minute and on the always-on heartbeat (the tray keeps it going). */
export function startInstagramAutoReplies(heartbeatEvent: string): void {
  if (started || typeof window === "undefined") return;
  started = true;
  let last = 0;
  const tick = () => {
    if (Date.now() - last < 55_000) return;
    last = Date.now();
    void runInstagramAutoReplies().catch(error => console.warn("Instagram auto-replies skipped a round.", error));
  };
  window.addEventListener(heartbeatEvent, tick);
  setInterval(tick, 60_000);
  setTimeout(tick, 20_000);
}
