// The owner approves an Instagram DM by the name they read, so the chat must be with that person.
import { expect, it, vi } from "vitest";

const ig = vi.hoisted(() => ({
  threads: [{ id: "th1", with: "virendra.pvt", withId: "3060152934321118", updated: "2026-11-27" }],
  send: vi.fn(),
}));
vi.mock("../instagram", async (original) => ({
  ...(await original<typeof import("../instagram")>()),
  metaInstagram: async () => ({ id: "c1", ig_username: "gofiley" }),
  instagram: { threads: async () => ig.threads, messages: async () => [], send: ig.send },
}));

import { approvalQuestion, TOOLS } from "../aiTools";

it("asks the owner one plain Yes/No line that names who gets what", () => {
  expect(approvalQuestion("send_instagram_dm", { to: "virendra.pvt", recipient_id: "3060152934321118", text: "Hi" }))
    .toBe('Send "Hi" to virendra.pvt on Instagram?');
  // Without a name to show, the IDs stay visible.
  expect(approvalQuestion("send_instagram_dm", { recipient_id: "3060152934321118", text: "Hi" })).toContain("3060152934321118");
  expect(approvalQuestion("email_invoice", { id: 5 })).toBe("Email invoice (id: 5)?");
});

it("sends to the named chat only", async () => {
  const tool = TOOLS.find(t => t.name === "send_instagram_dm")!;
  ig.send.mockResolvedValue("m1");
  await expect(tool.run({ to: "virendra.pvt", thread_id: "th1", text: "Hi" })).resolves.toMatchObject({ ok: true, message_id: "m1" });
  expect(ig.send).toHaveBeenCalledWith("c1", "3060152934321118", "Hi");
  await expect(tool.run({ to: "someone.else", thread_id: "th1", text: "Hi" })).resolves.toMatchObject({ error: expect.stringContaining("not @someone.else") });
  // Someone with no chat yet goes through instagram.com (desktop only), never through another chat.
  await expect(tool.run({ to: "new.customer", text: "Hi" })).resolves.toMatchObject({ error: expect.stringContaining("instagram.com") });
  expect(ig.send).toHaveBeenCalledTimes(1);
});
