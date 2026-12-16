// Instagram's API refuses a DM 24 hours after the person last wrote. The agent then sends
// the same approved DM from instagram.com in Filey's browser, by itself, and only ever once.
import { beforeEach, expect, it, vi } from "vitest";

const browser = vi.hoisted(() => ({ pages: {} as Record<string, string>, calls: [] as Record<string, unknown>[] }));
const ig = vi.hoisted(() => ({
  threads: [{ id: "th1", with: "virendra.pvt", withId: "3060152934321118", updated: "2026-11-27" }],
  send: vi.fn(),
  browserSend: vi.fn(),
  fakeBrowser: false,
}));
vi.mock("../instagramBrowserSend", async (original) => {
  const real = await original<typeof import("../instagramBrowserSend")>();
  return { ...real, sendInstagramDmInBrowser: (...args: Parameters<typeof real.sendInstagramDmInBrowser>) =>
    ig.fakeBrowser ? ig.browserSend(...args) : real.sendInstagramDmInBrowser(...args) };
});
vi.mock("../desktopBrowser", async (original) => ({
  ...(await original<typeof import("../desktopBrowser")>()),
  desktopBrowserSupported: () => true,
  desktopBrowserCommand: async (args: Record<string, unknown>) => {
    browser.calls.push(args);
    const page = browser.pages[String(args.action)] ?? browser.pages.read ?? "";
    return { tabs: [], tab: { id: "t1" }, page };
  },
}));
vi.mock("../instagram", async (original) => ({
  ...(await original<typeof import("../instagram")>()),
  metaInstagram: async () => ({ id: "c1", ig_username: "gofiley" }),
  instagram: { threads: async () => ig.threads, messages: async () => [], send: ig.send },
}));

import { approvalQuestion, TOOLS } from "../aiTools";
import { findControl, sendInstagramDmInBrowser } from "../instagramBrowserSend";

const PROFILE = '# virendra.pvt\n[1] link "Home"\n[2] link "Messages"\n[3] button "Follow"\n[4] button "Message"';
const CHAT = '[1] link "Home"\ngofiley\n[2] button "New message"\nvirendra.pvt\nhi\n[9] textbox "Message"';
const actions = () => browser.calls.map(c => c.action);

beforeEach(() => {
  browser.calls = [];
  browser.pages = { open: PROFILE, read: PROFILE, click: CHAT, type: CHAT.replace('textbox "Message"', 'textbox "Message" = "Hi there"'), press: `${CHAT.replace('\n[9]', '\nHi there\n[9]')}` };
  ig.send.mockReset();
  ig.browserSend.mockReset().mockResolvedValue({ ok: true, message: "Sent from instagram.com" });
  ig.fakeBrowser = false;
});

it("reads numbered controls by role and name", () => {
  expect(findControl(PROFILE, /^button$/, /^Message$/)).toBe(4);
  expect(findControl(PROFILE, /^textbox$/, /^Message/)).toBe(0);
});

it("sends one DM from instagram.com and confirms it in the chat", async () => {
  const sent = await sendInstagramDmInBrowser("@virendra.pvt", "Hi there", "gofiley");
  expect(sent.ok).toBe(true);
  expect(browser.calls[0]).toMatchObject({ action: "open", url: "https://www.instagram.com/virendra.pvt/" });
  expect(browser.calls).toContainEqual(expect.objectContaining({ action: "click", element: 4 }));
  expect(browser.calls).toContainEqual(expect.objectContaining({ action: "type", element: 9, text: "Hi there" }));
  expect(actions().filter(a => a === "press")).toEqual(["press"]);
});

it("reports, never resends, when Enter left the message in the box", async () => {
  browser.pages.press = browser.pages.type;
  browser.pages.wait = browser.pages.type;
  const sent = await sendInstagramDmInBrowser("virendra.pvt", "Hi there", "gofiley");
  expect(sent).toMatchObject({ ok: false, message: expect.stringContaining("could not see the message") });
  expect(actions().filter(a => a === "press")).toEqual(["press"]);
});

it("asks for a sign-in, or the right account, before typing anything", async () => {
  browser.pages.open = browser.pages.read = '[1] textbox "Phone number, username, or email"\n[2] button "Log in"';
  expect(await sendInstagramDmInBrowser("virendra.pvt", "Hi", "gofiley")).toMatchObject({ ok: false, message: expect.stringContaining("Sign in to Instagram as @gofiley") });
  browser.pages.open = browser.pages.read = PROFILE;
  browser.pages.click = CHAT.replace("gofiley", "someone.else");
  expect(await sendInstagramDmInBrowser("virendra.pvt", "Hi", "gofiley")).toMatchObject({ ok: false, message: expect.stringContaining("different Instagram account") });
  expect(actions()).not.toContain("type");
});

it("asks the owner one plain Yes/No line that names who gets what", () => {
  expect(approvalQuestion("send_instagram_dm", { to: "virendra.pvt", recipient_id: "3060152934321118", text: "Hi" }))
    .toBe('Send "Hi" to virendra.pvt on Instagram?');
  // Without a name to show, the IDs stay visible.
  expect(approvalQuestion("send_instagram_dm", { recipient_id: "3060152934321118", text: "Hi" })).toContain("3060152934321118");
  expect(approvalQuestion("email_invoice", { id: 5 })).toBe("Email invoice (id: 5)?");
});

it("falls back to the browser past the 24-hour window, and refuses a chat with someone else", async () => {
  const tool = TOOLS.find(t => t.name === "send_instagram_dm")!;
  ig.send.mockRejectedValue(new Error("Instagram only allows a reply within 24 hours of their last message."));
  ig.fakeBrowser = true;
  const spy = ig.browserSend;
  await expect(tool.run({ to: "virendra.pvt", thread_id: "th1", text: "Hi" })).resolves.toMatchObject({ ok: true, via: "instagram.com in Filey's browser" });
  expect(spy).toHaveBeenCalledWith("virendra.pvt", "Hi", "gofiley", undefined);
  spy.mockClear();
  await expect(tool.run({ to: "someone.else", thread_id: "th1", text: "Hi" })).resolves.toMatchObject({ error: expect.stringContaining("not @someone.else") });
  // A name alone (someone who never wrote in) goes straight to instagram.com.
  await expect(tool.run({ to: "new.customer", text: "Hi" })).resolves.toMatchObject({ ok: true });
  expect(spy).toHaveBeenCalledWith("new.customer", "Hi", "gofiley", undefined);
  expect(ig.send).toHaveBeenCalledTimes(1);
});
