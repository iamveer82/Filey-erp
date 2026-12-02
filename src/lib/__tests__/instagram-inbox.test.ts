import { beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ settings: new Map<string, string>(), local: new Map<string, string>() }));
const ig = vi.hoisted(() => ({
  threads: [] as unknown[],
  messages: {} as Record<string, unknown[]>,
  media: [] as unknown[],
  comments: {} as Record<string, unknown[]>,
  sent: [] as Record<string, unknown>[],
  replies: [] as Record<string, unknown>[],
  refuseDm: false,
}));
vi.mock("../api", () => ({
  tools: {
    settings: async () => [...store.settings].map(([key, value]) => ({ key, value })),
    setSetting: async (key: string, value: string) => { store.settings.set(key, value); },
  },
}));
vi.mock("../agentStorage", () => ({
  agentStorageScope: () => "local:org:user:owner",
  readAgentStorage: (key: string) => store.local.get(key) ?? null,
  writeAgentStorage: (key: string, value: string) => { store.local.set(key, value); },
}));
const meta = vi.hoisted(() => ({ connection: null as null | { id: string } }));
vi.mock("../instagram", () => ({ metaInstagram: async () => meta.connection }));
vi.mock("../composio", () => ({
  composioList: async () => ({ items: [{ id: "ca_1", status: "ACTIVE", toolkit: { slug: "instagram" } }] }),
  composioExecute: async (slug: string, args: Record<string, unknown>) => {
    if (slug === "INSTAGRAM_GET_USER_INFO") return { successful: true, data: { id: "me1", username: "dune.store" } };
    if (slug === "INSTAGRAM_LIST_ALL_CONVERSATIONS") return { successful: true, data: { data: ig.threads } };
    if (slug === "INSTAGRAM_LIST_ALL_MESSAGES") return { successful: true, data: { data: ig.messages[String(args.conversation_id)] ?? [] } };
    if (slug === "INSTAGRAM_GET_USER_MEDIA") return { successful: true, data: { data: ig.media } };
    if (slug === "INSTAGRAM_GET_POST_COMMENTS") return { successful: true, data: { data: ig.comments[String(args.ig_post_id)] ?? [] } };
    if (slug === "INSTAGRAM_SEND_TEXT_MESSAGE") {
      if (ig.refuseDm) return { successful: false, error: "outside of allowed window" };
      ig.sent.push(args);
      return { successful: true, data: { message_id: `m${ig.sent.length}` } };
    }
    if (slug === "INSTAGRAM_REPLY_TO_COMMENT") { ig.replies.push(args); return { successful: true, data: { id: "c", success: true } }; }
    return { successful: true, data: {} };
  },
}));

import { foldText, matchesKeywords, recordsIn, runInstagramAutoReplies, saveAutoReply, listMessages, instagramActivity } from "../instagramInbox";

const thread = (id: string, updated: string, who = "ali") =>
  ({ id, updated_time: updated, participants: { data: [{ id: `${who}-id`, username: who }, { id: "me1", username: "dune.store" }] } });
const message = (id: string, at: string, text: string, from = "ali") =>
  ({ id, created_time: at, message: text, from: from === "me" ? { id: "me1", username: "dune.store" } : { id: `${from}-id`, username: from } });

beforeEach(() => {
  store.settings.clear(); store.local.clear();
  Object.assign(ig, { threads: [], messages: {}, media: [], comments: {}, sent: [], replies: [], refuseDm: false });
  meta.connection = null;
});

it("matches keywords as words however they were typed, Arabic included", () => {
  expect(matchesKeywords("What's the PRICE?", ["price"])).toBe(true);
  expect(matchesKeywords("priceless", ["price"])).toBe(false);
  expect(matchesKeywords("كم السِّعـر؟", ["سعر", "السعر"])).toBe(true);
  expect(foldText("إطار ٣")).toBe("اطار 3");
  expect(matchesKeywords("send the price list", ["price list"])).toBe(true);
  expect(matchesKeywords("anything", [])).toBe(true);
});

it("finds Composio's records however deep they are wrapped, and reads a chat oldest first", async () => {
  expect(recordsIn({ data: { data: [{ id: "1" }] } })).toEqual([{ id: "1" }]);
  expect(recordsIn({ response_data: { messages: { data: [{ id: "2" }] } } })).toEqual([{ id: "2" }]);
  ig.messages.t1 = [message("b", "2026-11-26T10:05:00+0000", "second", "me"), message("a", "2026-11-26T10:00:00+0000", "first")];
  const chat = await listMessages("t1");
  expect(chat.map(m => [m.text, m.fromMe])).toEqual([["first", false], ["second", true]]);
});

it("answers only DMs that arrive after rules are on, including a brand-new chat's first message", async () => {
  await saveAutoReply({ on: "dm", keywords: ["price"], reply: "Hi {{username}}, prices: filey.link/p" });
  ig.threads = [thread("t1", "2026-11-26T10:00:00+0000")];
  ig.messages.t1 = [message("old", "2026-11-26T10:00:00+0000", "price?")];
  await runInstagramAutoReplies(); // first pass: only looks
  expect(ig.sent).toEqual([]);

  const soon = new Date(Date.now() + 60_000).toISOString();
  ig.threads = [thread("t1", soon), thread("t2", soon, "sara")];
  ig.messages.t1 = [...ig.messages.t1, message("new", soon, "PRICE please")];
  ig.messages.t2 = [message("first", soon, "what is the price", "sara")];
  await runInstagramAutoReplies();
  expect(ig.sent).toEqual([
    { recipient_id: "ali-id", text: "Hi @ali, prices: filey.link/p" },
    { recipient_id: "sara-id", text: "Hi @sara, prices: filey.link/p" },
  ]);
  const rules = JSON.parse(store.settings.get("instagram_auto_replies")!);
  expect(rules[0].sent).toBe(2);

  await runInstagramAutoReplies(); // nothing new: nothing sent twice
  expect(ig.sent).toHaveLength(2);
});

it("replies under a matching comment and logs a DM Instagram refused", async () => {
  await saveAutoReply({ on: "comment", keywords: ["link"], reply: "Here it is: filey.link/x", publicReply: "Check your DMs {{username}}" });
  ig.media = [{ id: "p1", caption: "New stock", timestamp: "2026-11-26T09:00:00+0000" }];
  ig.comments.p1 = [{ id: "c-old", text: "link", from: { id: "x-id", username: "x" } }];
  await runInstagramAutoReplies();
  expect(ig.replies).toEqual([]);

  // Comments are checked every 2 minutes.
  const state = JSON.parse(store.local.get("filey.instagram.autoreply")!);
  store.local.set("filey.instagram.autoreply", JSON.stringify({ ...state, commentsAt: 0 }));
  ig.refuseDm = true;
  ig.comments.p1 = [...ig.comments.p1, { id: "c-new", text: "LINK pls", from: { id: "sara-id", username: "sara" } },
    { id: "c-mine", text: "link in bio", from: { id: "me1", username: "dune.store" } }];
  await runInstagramAutoReplies();
  expect(ig.replies).toEqual([{ ig_comment_id: "c-new", message: "Check your DMs @sara" }]);
  expect(instagramActivity()[0]).toMatchObject({ ok: true, who: "sara", note: expect.stringContaining("did not allow the DM") });
});

it("refuses a comment rule with no keywords", async () => {
  await expect(saveAutoReply({ on: "comment", keywords: [], reply: "hi" })).rejects.toThrow("needs at least one keyword");
});

it("keeps the Composio backup rules paused while Meta is connected", async () => {
  await saveAutoReply({ on: "dm", keywords: ["price"], reply: "Prices: filey.link/p" });
  meta.connection = { id: "meta-1" };
  ig.threads = [thread("t1", new Date().toISOString())];
  ig.messages.t1 = [message("m", new Date().toISOString(), "price")];
  await runInstagramAutoReplies();
  await runInstagramAutoReplies();
  expect(ig.sent).toEqual([]);
  expect(store.local.has("filey.instagram.autoreply")).toBe(false);
});
