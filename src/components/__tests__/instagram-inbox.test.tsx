import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const ig = vi.hoisted(() => ({ connected: true, send: vi.fn(), save: vi.fn() }));
vi.mock("../../lib/instagramInbox", () => ({
  igTime: (value: string) => Date.parse(value) || 0,
  instagramConnected: async () => ig.connected,
  listThreads: async () => [{ id: "t1", with: "ali", withId: "ali-id", updated: "2026-11-26T10:00:00Z", preview: "price?" }],
  listMessages: async () => [{ id: "m1", text: "price?", at: "2026-11-26T10:00:00Z", fromMe: false, fromId: "ali-id", from: "ali" }],
  markSeen: async () => undefined,
  sendDm: ig.send,
  loadAutoReplies: async () => [],
  saveAutoReply: ig.save,
  deleteAutoReply: async () => undefined,
  instagramActivity: () => [],
}));
const meta = vi.hoisted(() => ({ connection: null as null | { id: string; ig_username: string }, send: vi.fn() }));
vi.mock("../../lib/instagram", () => ({
  metaInstagram: async () => meta.connection,
  instagram: {
    threads: async () => [{ id: "mt1", with: "sara", withId: "sara-id", updated: "2026-11-26T11:00:00Z", preview: "hi" }],
    messages: async () => [{ id: "mm1", text: "is it in stock?", at: "2026-11-26T11:00:00Z", fromMe: false, fromId: "sara-id", from: "sara" }],
    send: meta.send,
  },
}));
vi.mock("../../lib/ui", () => ({ useUI: () => ({ toast: { success: vi.fn(), error: vi.fn() }, confirm: async () => true }) }));
vi.mock("../InstagramDmPanel", () => ({ default: () => <p>Meta panel</p> }));

import InstagramHub from "../InstagramInbox";

const show = () => render(<MemoryRouter><InstagramHub /></MemoryRouter>);
afterEach(cleanup);
beforeEach(() => { meta.connection = null; meta.send.mockReset().mockResolvedValue("mid"); ig.connected = true; ig.send.mockReset().mockResolvedValue("mid"); ig.save.mockReset().mockResolvedValue({}); });

it("offers Meta first and Composio as the backup when nothing is connected", async () => {
  ig.connected = false;
  show();
  expect(await screen.findByRole("button", { name: "Connect Instagram" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Use the Composio backup" })).toHaveAttribute("href", "/integrations/app/instagram");
});

it("uses the Meta connection for the inbox when there is one", async () => {
  meta.connection = { id: "meta-1", ig_username: "dune.store" };
  show();
  expect(await screen.findByText(/Live · @dune.store · Meta/)).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: /@sara/ }));
  fireEvent.change(await screen.findByLabelText("Message sara"), { target: { value: "Yes, in stock" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(meta.send).toHaveBeenCalledWith("meta-1", "sara-id", "Yes, in stock"));
  expect(ig.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("tab", { name: "Backup auto-replies (Composio)" }));
  expect(await screen.findByText(/backup rules stay paused/)).toBeInTheDocument();
});

it("shows the live inbox and sends a reply in the open chat", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: /@ali/ }));
  expect(await screen.findByRole("region", { name: "Chat with ali" })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Message ali"), { target: { value: "AED 45 each" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(ig.send).toHaveBeenCalledWith("ali-id", "AED 45 each"));
});

it("turns on a keyword auto-reply", async () => {
  show();
  fireEvent.click(await screen.findByRole("tab", { name: "Backup auto-replies (Composio)" }));
  fireEvent.click(await screen.findByRole("button", { name: /New auto-reply/ }));
  fireEvent.change(screen.getByLabelText(/containing any of these words/), { target: { value: "price, سعر" } });
  fireEvent.change(screen.getByLabelText(/they get this DM/), { target: { value: "Our prices: filey.link/p" } });
  fireEvent.click(screen.getByRole("button", { name: /Turn on/ }));
  await waitFor(() => expect(ig.save).toHaveBeenCalledWith(expect.objectContaining({ on: "dm", keywords: ["price", " سعر"], reply: "Our prices: filey.link/p" })));
});
