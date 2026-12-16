import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import AgentChat from "../AgentChat";
import { runTool } from "../../lib/aiTools";
import * as aiTools from "../../lib/aiTools";
import { setDataMode } from "../../lib/dataMode";
import * as ai from "../../lib/ai";
import { gateFor, getAgentMode } from "../../lib/agentMode";
import { isCapabilityEnabled, setCapabilityEnabled } from "../../lib/capabilities";
import { billing, setCacheOrg } from "../../lib/api";
import * as computer from "../../lib/computerUse";
import { loadChats, saveChats, type Chat } from "../../lib/aiChats";
import * as voice from "../../lib/voice";
import { agentStorageScope, readAgentStorage, writeAgentStorage } from "../../lib/agentStorage";
import { answerDeskAsk, setPhoneAsk } from "../../lib/agentApprovals";

vi.mock("../../lib/aiContext", () => ({ buildAiContext: async () => "" }));
// The chat screen consumes one AgentEvent stream whichever engine writes it. On the desktop
// that is Filey Agent (Hermes, a separate process); here the in-browser engine stands in.
vi.mock("../../lib/agentTurn", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../lib/agentTurn")>();
  return { ...original, runAgentTurn: original.builtInAgentTurn };
});
vi.mock("../../components/BloubBot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/BloubBot")>()),
  default: () => null,
}));
vi.mock("../../components/AutomationsDrawer", () => ({ default: () => null }));
vi.mock("../../components/SkillsDrawer", () => ({ default: () => null }));
beforeEach(() => {
  localStorage.clear();
  setDataMode("local");
  setCacheOrg("test-org", "test-user");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps phone Enter for a new line and sends using the arrow, with a compact copy action", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollTo");
  const scrollPage = vi.spyOn(Element.prototype, "scrollIntoView");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(pointer: coarse)", media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Your draft is ready." };
    return "Your draft is ready.";
  });
  const { container } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const conversation = container.querySelector(".filey-conversation-scroll")!;
  Object.defineProperty(conversation, "scrollHeight", { value: 2400 });
  const input = screen.getByRole("textbox", { name: "Message Filey AI" });
  fireEvent.change(input, { target: { value: "Prepare a draft" } });
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  expect(stream).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Your draft is ready.");
  expect(stream).toHaveBeenCalledOnce();
  await waitFor(() => expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 2400 })));
  expect(scroll.mock.contexts.every(target => target === conversation)).toBe(true);
  expect(scrollPage).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Copy reply" })).not.toHaveTextContent("Copy");
  fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
  expect(screen.getByRole("menuitem", { name: "Coin wallet" })).toBeInTheDocument();
});

it("keeps the composer outside the conversation scroller so messages scroll behind it", () => {
  const { container } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const scroller = container.querySelector<HTMLElement>(".filey-conversation-scroll");
  const composer = container.querySelector<HTMLElement>(".filey-composer-dock");
  const chat = container.querySelector<HTMLElement>(".filey-chat");
  expect(scroller).not.toBeNull();
  expect(composer).not.toBeNull();
  expect(scroller).not.toContainElement(composer);
  expect(composer!.parentElement).toBe(chat);
});

it("keeps the draft and offers the wallet when Coin cannot cover the request", async () => {
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield await Promise.reject(new Error("Insufficient credit. Add Coin to continue."));
    return "";
  });
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const input = screen.getByRole("textbox", { name: "Message Filey AI" });
  fireEvent.change(input, { target: { value: "Prepare my invoice" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Insufficient credit. Add Coin to continue.");
  expect(screen.getByRole("link", { name: "Add Coin" }))
    .toHaveAttribute("href", "/settings?section=credits");
  expect(input).toHaveValue("Prepare my invoice");
  expect(stream).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
});

it("follows large streamed updates, preserves a reader's position on completion, and lets them jump back", async () => {
  let nextChunk!: () => void;
  let finish!: () => void;
  const next = new Promise<void>(resolve => { nextChunk = resolve; });
  const done = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "First part." };
    await next;
    yield { type: "text" as const, text: "More detail." };
    await done;
    return "Completed reply.";
  });
  const scroll = vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, options: ScrollToOptions | number) {
    if (typeof options === "object") this.scrollTop = Math.max(0, (options.top ?? 0) - this.clientHeight);
  });
  const { container } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const conversation = container.querySelector(".filey-conversation-scroll")!;
  let height = 2400;
  Object.defineProperties(conversation, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 600 },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Explain this" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("First part.");
  await waitFor(() => expect(scroll).toHaveBeenCalledWith({ top: 2400, behavior: "instant" }));
  height = 4000;
  await act(async () => { nextChunk(); });
  await waitFor(() => expect(scroll).toHaveBeenCalledWith({ top: 4000, behavior: "instant" }));
  conversation.scrollTop = 600;
  fireEvent.scroll(conversation);
  expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeInTheDocument();
  scroll.mockClear();
  await act(async () => { finish(); });
  await screen.findByText("Completed reply.");
  await act(async () => { await new Promise(requestAnimationFrame); });
  expect(scroll).not.toHaveBeenCalled();
  expect(conversation.scrollTop).toBe(600);
  fireEvent.click(screen.getByRole("button", { name: "Jump to latest message" }));
  expect(scroll).toHaveBeenLastCalledWith({ top: 4000, behavior: "instant" });
  expect(screen.queryByRole("button", { name: "Jump to latest message" })).not.toBeInTheDocument();
});

it("keeps drafts and cumulative attachments with their own conversation and releases image previews", async () => {
  const created: string[] = [];
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => { const url = `blob:preview-${created.length}`; created.push(url); return url; };
    static revokeObjectURL = revoke;
  });
  saveChats([
    { id: "invoices", title: "Review invoices", turns: [{ role: "user", text: "Review invoices" }], createdAt: 1, updatedAt: 2 },
    { id: "marketing", title: "Marketing ideas", turns: [{ role: "user", text: "Marketing ideas" }], createdAt: 1, updatedAt: 1 },
  ] satisfies Chat[]);
  const { container, unmount } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const openChat = (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Chat history" }));
    fireEvent.click(within(screen.getByRole("complementary", { name: "Chat history" })).getByRole("button", { name }));
  };
  openChat("Review invoices");
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Review these files" } });
  const first = new File(["one"], "one.pdf", { type: "application/pdf" });
  const second = new File(["two"], "two.pdf", { type: "application/pdf" });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [first] } });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [second] } });
  fireEvent.paste(screen.getByRole("textbox", { name: "Message Filey AI" }), {
    clipboardData: { files: [new File(["image"], "screen.png", { type: "image/png" })] },
  });
  for (const name of ["one.pdf", "two.pdf", "screen.png"]) expect(screen.getByText(name)).toBeInTheDocument();
  openChat("Marketing ideas");
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("");
  expect(screen.queryByText("one.pdf")).not.toBeInTheDocument();
  openChat("Review invoices");
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("Review these files");
  for (const name of ["one.pdf", "two.pdf", "screen.png"]) expect(screen.getByText(name)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("");
  expect(screen.queryByText("screen.png")).not.toBeInTheDocument();
  fireEvent.paste(screen.getByRole("textbox", { name: "Message Filey AI" }), {
    clipboardData: { files: [new File(["last"], "last.png", { type: "image/png" })] },
  });
  unmount();
  for (const url of created) expect(revoke).toHaveBeenCalledWith(url);
});

it("restores the composed message and attached files after a failed run so the user can retry", async () => {
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream")
    .mockImplementationOnce(async function* () { yield* []; throw new Error("Connection interrupted"); })
    .mockImplementationOnce(async function* () { yield* []; return "Retry completed."; });
  const { container } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Review this PDF" } });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["pdf"], "draft.pdf", { type: "application/pdf" })] } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Connection interrupted");
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("Review this PDF");
  expect(screen.getByRole("button", { name: "Remove draft.pdf" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Retry completed.");
  expect(stream).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: "Remove draft.pdf" })).not.toBeInTheDocument();
  expect(screen.queryByText("Connection interrupted")).not.toBeInTheDocument();
});

it("appends dictation to the draft and stops late dictation from entering another chat", () => {
  vi.spyOn(voice, "speechRecognitionSupported").mockReturnValue(true);
  let callbacks!: Parameters<typeof voice.startDictation>[0];
  const stop = vi.fn();
  vi.spyOn(voice, "startDictation").mockImplementation(handlers => { callbacks = handlers; return { stop }; });
  const { unmount } = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Existing draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
  act(() => callbacks.onFinal("spoken words"));
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("Existing draft spoken words");
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(stop).toHaveBeenCalledOnce();
  act(() => callbacks.onFinal("late result"));
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
  unmount();
  expect(stop).toHaveBeenCalledTimes(2);
});

it("clears scoped drafts and attachments and stops dictation when the account changes", () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:workspace-preview";
    static revokeObjectURL = revoke;
  });
  vi.spyOn(voice, "speechRecognitionSupported").mockReturnValue(true);
  let callbacks!: Parameters<typeof voice.startDictation>[0];
  const stop = vi.fn();
  vi.spyOn(voice, "startDictation").mockImplementation(handlers => { callbacks = handlers; return { stop }; });
  const { container } = render(<MemoryRouter initialEntries={[{
    pathname: "/agent", state: { draft: "Private workspace draft", draftScope: agentStorageScope() },
  }]}><AgentChat /></MemoryRouter>);
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("Private workspace draft");
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["image"], "private.png", { type: "image/png" })] },
  });
  fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
  act(() => { setCacheOrg("other-org", "other-user"); });
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Remove private.png" })).not.toBeInTheDocument();
  expect(stop).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith("blob:workspace-preview");
  act(() => callbacks.onFinal("Late private words"));
  expect(screen.getByRole("textbox", { name: "Message Filey AI" })).toHaveValue("");
});

it("prefills an integration handoff as an editable draft without running the agent", () => {
  const run = vi.spyOn(ai, "aiAgentStream");
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: "/agent",
          state: { draft: "Prepare an Instagram caption for review." },
        },
      ]}
    >
      <AgentChat />
    </MemoryRouter>
  );
  expect(
    screen.getByDisplayValue("Prepare an Instagram caption for review.")
  ).toBeInTheDocument();
  expect(run).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "Add Coin to AI wallet" })).toHaveAttribute("href", "/settings?section=credits");
});

it("opens inline chat history, filters saved conversations and collapses with Escape", async () => {
  saveChats([
    { id: "invoices", title: "Review invoices", turns: [{ role: "user", text: "Review invoices" }], createdAt: 1, updatedAt: 2 },
    { id: "marketing", title: "Marketing ideas", turns: [{ role: "user", text: "Marketing ideas" }], createdAt: 1, updatedAt: 1 },
  ] satisfies Chat[]);
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const toggle = screen.getByRole("button", { name: "Chat history" });
  fireEvent.click(toggle);
  const history = screen.getByRole("complementary", { name: "Chat history" });
  expect(screen.queryByRole("dialog", { name: "Chat history" })).not.toBeInTheDocument();
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(within(history).getByRole("button", { name: "Review invoices" })).toBeInTheDocument();
  fireEvent.change(within(history).getByRole("searchbox", { name: "Search chats" }), { target: { value: "marketing" } });
  expect(within(history).queryByRole("button", { name: "Review invoices" })).not.toBeInTheDocument();
  fireEvent.click(within(history).getByRole("button", { name: "Marketing ideas" }));
  expect(screen.queryByRole("complementary", { name: "Chat history" })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Marketing ideas");
  fireEvent.click(toggle);
  fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search chats" }), { key: "Escape" });
  expect(screen.queryByRole("complementary", { name: "Chat history" })).not.toBeInTheDocument();
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await waitFor(() => expect(toggle).toHaveFocus());
});

it("opens the memory dialog and closes it with Escape", async () => {
  render(
    <MemoryRouter>
      <AgentChat />
    </MemoryRouter>
  );
  for (const name of ["Agent memory"]) {
    if (name === "Agent memory") {
      fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Memory" }));
    } else fireEvent.click(screen.getByRole("button", { name }));
    const dialog = screen.getByRole("dialog", { name });
    expect(
      within(dialog).getByRole("button", { name: "Close dialog" })
    ).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await act(async () => {});
    expect(screen.queryByRole("dialog", { name })).not.toBeInTheDocument();
  }
});

it("settles an earlier approval safely when another sensitive action requests approval", async () => {
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  let first!: ReturnType<typeof runTool>, second!: ReturnType<typeof runTool>;
  await act(async () => { first = runTool("mark_invoice_paid", { invoice_number: "FIRST-NO-RECORD" }); });
  await screen.findByRole("region", { name: "Approve action" });
  await act(async () => { second = runTool("mark_invoice_paid", { invoice_number: "SECOND-NO-RECORD" }); });
  await expect(first).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
  const dialog = screen.getByRole("region", { name: "Approve action" });
  expect(dialog).toHaveTextContent("SECOND-NO-RECORD");
  fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
  await expect(second).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
});

it("requires a fresh click when a pending pointer gesture's approval is replaced", async () => {
  const read = vi.spyOn(billing, "listDocs").mockResolvedValue([
    { id: 2, number: "SECOND-INVOICE" },
  ] as Awaited<ReturnType<typeof billing.listDocs>>);
  const write = vi.spyOn(billing, "setStatus").mockResolvedValue(undefined);
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  let first!: ReturnType<typeof runTool>, second!: ReturnType<typeof runTool>;
  await act(async () => { first = runTool("mark_invoice_paid", { invoice_number: "FIRST-INVOICE" }); });
  const firstAllow = within(await screen.findByRole("region", { name: "Approve action" })).getByRole("button", { name: "Approve" });
  fireEvent.pointerDown(firstAllow, { pointerId: 1, button: 0 });
  await act(async () => { second = runTool("mark_invoice_paid", { invoice_number: "SECOND-INVOICE" }); });
  await expect(first).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
  const dialog = screen.getByRole("region", { name: "Approve action" });
  const secondAllow = within(dialog).getByRole("button", { name: "Approve" });
  expect(secondAllow).not.toBe(firstAllow);
  expect(firstAllow.isConnected).toBe(false);
  fireEvent.pointerUp(firstAllow, { pointerId: 1, button: 0 });
  fireEvent.click(firstAllow);
  await act(async () => {});
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(dialog).toHaveTextContent("SECOND-INVOICE");
  fireEvent.click(secondAllow);
  await expect(second).resolves.toEqual({ ok: true, message: "SECOND-INVOICE marked paid." });
  expect(write).toHaveBeenCalledExactlyOnceWith(2, "paid");
});

it("ignores an old approval callback while its replacement is waiting to render", async () => {
  const read = vi.spyOn(billing, "listDocs").mockResolvedValue([
    { id: 2, number: "SECOND-INVOICE" },
  ] as Awaited<ReturnType<typeof billing.listDocs>>);
  const write = vi.spyOn(billing, "setStatus").mockResolvedValue(undefined);
  const register = aiTools.setToolConfirm;
  let requests = 0;
  vi.spyOn(aiTools, "setToolConfirm").mockImplementation(handler => register((...args) => {
    requests++;
    return handler(...args);
  }));
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  let first!: ReturnType<typeof runTool>, second!: ReturnType<typeof runTool>;
  await act(async () => { first = runTool("mark_invoice_paid", { invoice_number: "FIRST-INVOICE" }); });
  const firstAllow = within(await screen.findByRole("region", { name: "Approve action" })).getByRole("button", { name: "Approve" });
  await act(async () => {
    second = runTool("mark_invoice_paid", { invoice_number: "SECOND-INVOICE" });
    // React batches this replacement. The displayed button still has A's
    // callback while the synchronous pending ref already belongs to B.
    for (let tick = 0; tick < 30 && requests < 2; tick++) await Promise.resolve();
    expect(requests).toBe(2);
    expect(screen.getByRole("region", { name: "Approve action" })).toHaveTextContent("FIRST-INVOICE");
    fireEvent.click(firstAllow);
  });
  await expect(first).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  const replacement = screen.getByRole("region", { name: "Approve action" });
  expect(replacement).toHaveTextContent("SECOND-INVOICE");
  fireEvent.click(within(replacement).getByRole("button", { name: "Approve" }));
  await expect(second).resolves.toEqual({ ok: true, message: "SECOND-INVOICE marked paid." });
  expect(write).toHaveBeenCalledExactlyOnceWith(2, "paid");
});

it("takes a reply typed under a waiting card as a change to it, or as yes or no", async () => {
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  const reply = async (text: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await act(async () => {});
  };
  let result!: ReturnType<typeof runTool>;
  await act(async () => { result = runTool("mark_invoice_paid", { invoice_number: "NO-RECORD" }); });
  await screen.findByRole("region", { name: "Approve action" });
  await reply("Use INV-2 instead");
  await expect(result).resolves.toMatchObject({ not_done: true, owner_wants: "Use INV-2 instead" });
  expect(screen.queryByRole("region", { name: "Approve action" })).not.toBeInTheDocument();
  expect(screen.getByText("Use INV-2 instead")).toBeInTheDocument();
  await act(async () => { result = runTool("mark_invoice_paid", { invoice_number: "NO-RECORD" }); });
  await screen.findByRole("region", { name: "Approve action" });
  await reply("no");
  await expect(result).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
});

it("asks a waiting card on the phone too, and a Yes there approves it here", async () => {
  const asked: string[] = [];
  setPhoneAsk(question => asked.push(question));
  try {
    render(<MemoryRouter><AgentChat /></MemoryRouter>);
    let result!: ReturnType<typeof runTool>;
    await act(async () => { result = runTool("mark_invoice_paid", { invoice_number: "NO-RECORD" }); });
    await screen.findByRole("region", { name: "Approve action" });
    expect(asked).toEqual([expect.stringContaining("NO-RECORD")]);
    await act(async () => { expect(answerDeskAsk(false)).toBe(true); });
    await expect(result).resolves.toMatchObject({ error: "Cancelled — the user did not approve this action." });
    expect(screen.queryByRole("region", { name: "Approve action" })).not.toBeInTheDocument();
    // Answered in the app: a later tap on the phone has nothing left to settle.
    await act(async () => { result = runTool("mark_invoice_paid", { invoice_number: "NO-RECORD" }); });
    fireEvent.click(within(await screen.findByRole("region", { name: "Approve action" })).getByRole("button", { name: "Not now" }));
    await result;
    expect(answerDeskAsk(true)).toBe(false);
  } finally {
    setPhoneAsk(null);
  }
});

it("denies a waiting sensitive tool when the approval dialog is closed", async () => {
  render(
    <MemoryRouter>
      <AgentChat />
    </MemoryRouter>
  );
  let result!: ReturnType<typeof runTool>;
  await act(async () => {
    // The gate resolves before any data lookup or write; no invoice is created.
    result = runTool("mark_invoice_paid", { invoice_number: "NO-RECORD" });
  });
  const dialog = await screen.findByRole("region", { name: "Approve action" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
  await expect(result).resolves.toMatchObject({
    error: "Cancelled — the user did not approve this action.",
  });
  expect(
    screen.queryByRole("region", { name: "Approve action" })
  ).not.toBeInTheDocument();
});

it("preserves access on opening and reflects an explicit approval-mode change in the workspace", () => {
  setCapabilityEnabled("crm", false);
  render(
    <MemoryRouter>
      <AgentChat />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole("button", { name: "Agent access" }));
  expect(screen.getByRole("radio", { name: /Approve for me/ })).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("button", { name: "Manage action groups" }));
  const dialog = within(screen.getByRole("dialog", { name: "Agent access" }));
  expect(dialog.getByRole("radio", { name: "Accept edits" })).toBeChecked();
  expect(
    dialog.getByRole("switch", { name: "Customers & CRM disabled" })
  ).not.toBeChecked();
  expect(isCapabilityEnabled("crm")).toBe(false);
  const optionalComputers = dialog.getByRole("switch", { name: "Agent computers (optional) disabled" });
  expect(optionalComputers).not.toBeChecked();
  fireEvent.click(optionalComputers);
  expect(isCapabilityEnabled("agent_computers")).toBe(true);
  fireEvent.click(dialog.getByRole("switch", { name: "Agent computers (optional) enabled" }));
  expect(isCapabilityEnabled("agent_computers")).toBe(false);
  expect(gateFor("mark_invoice_paid", true)).toBe("ask");
  fireEvent.click(dialog.getByRole("radio", { name: "Manual" }));
  fireEvent.click(dialog.getByRole("button", { name: "Done" }));
  expect(getAgentMode()).toBe("manual");
  expect(screen.getByRole("button", { name: "Agent access" })).toHaveTextContent(
    "Ask for approval"
  );
  expect(screen.getByRole("button", { name: "Agent access" })).toHaveAttribute("title",
    "Ask for approval");
  expect(isCapabilityEnabled("crm")).toBe(false);
});

it("keeps the chat minimal and sends only the user's composed message", async () => {
  const enable = vi.spyOn(computer, "enableComputerUse");
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Looking up invoices." };
    return "No unpaid invoices found in this test.";
  });
  render(
    <MemoryRouter>
      <AgentChat />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
  expect(screen.getByRole("menuitem", { name: "AI settings" })).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("button", { name: "Find unpaid invoices" })).not.toBeInTheDocument();
  expect(screen.queryByText("Open AI settings")).not.toBeInTheDocument();
  expect(screen.queryByText("Choose a model")).not.toBeInTheDocument();
  const input = screen.getByRole("textbox", { name: "Message Filey AI" });
  expect(input).toHaveValue("");
  fireEvent.change(input, { target: { value: "Who owes me money?" } });
  expect(input).toHaveValue("Who owes me money?");
  expect(stream).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(stream).not.toHaveBeenCalled();
  expect(input).toHaveValue("Who owes me money?");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  expect(stream).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({ role: "user", text: "Who owes me money?" }),
    ]),
    expect.any(Object)
  );
  expect(
    await screen.findByText("No unpaid invoices found in this test.")
  ).toBeInTheDocument();
  expect(enable).not.toHaveBeenCalled();
});

it("starts desktop computer access automatically for an approved task without an enable switch", async () => {
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  vi.spyOn(computer, "computerUseSupported").mockReturnValue(true);
  const enable = vi.spyOn(computer, "enableComputerUse").mockResolvedValue(42);
  const disable = vi.spyOn(computer, "disableComputerUse").mockResolvedValue();
  let session!: () => Promise<number>;
  vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* (_messages, options) {
    session = options!.computerSession!;
    expect(await session()).toBe(42);
    expect(await session()).toBe(42);
    yield { type: "text", text: "Computer task checked." };
    return "Computer task complete.";
  });
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(screen.queryByRole("button", { name: "Enable for 5 minutes" })).not.toBeInTheDocument();
  await act(async () => {});
  expect(enable).not.toHaveBeenCalled();
  disable.mockClear(); // Selecting a conversation revokes the previous browser grant.
  expect(screen.queryByText("Computer access")).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Open my browser" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Computer task complete.");
  expect(enable).toHaveBeenCalledOnce();
  expect(enable.mock.calls.every(args => args.length === 0)).toBe(true);
  // Access ends with the task: the overlay and Filey's cursor do not stay on screen.
  expect(disable).toHaveBeenCalledWith(42);
  await expect(session()).rejects.toMatchObject({ name: "AbortError" });
  cleanup();
  expect(disable).toHaveBeenCalled();
});

it("keeps action receipts without tool traces in chat and passes results to follow-ups", async () => {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi
    .spyOn(ai, "aiAutonomousStream")
    .mockImplementation(async function* () {
      yield {
        type: "plan" as const,
        steps: [{ step: "Review invoices", status: "in_progress" as const }],
      };
      yield { type: "tool_call" as const, id: "read-1", name: "list_invoices", args: { internal_field: "private-argument" } };
      await done;
      yield {
        type: "tool_result" as const,
        id: "read-1",
        name: "list_invoices",
        result: { count: 0, internal_result: "private-result" },
      };
      yield { type: "plan" as const, steps: [{ step: "Review invoices", status: "completed" as const }] };
      yield {
        type: "done" as const,
        text: "Review finished.",
        reason: "finished" as const,
      };
      return "Review finished.";
    });
  render(
    <MemoryRouter>
      <AgentChat />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add to message" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Autonomous mode" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), {
    target: { value: "Review invoices" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect((await screen.findAllByRole("status", { name: "Thinking" })).length).toBeGreaterThan(0);
  expect(screen.queryByText(/Working/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop generating" })).toBeInTheDocument();
  for (const technical of ["list_invoices", "list invoices", "private-argument", "private-result"])
    expect(screen.queryByText(new RegExp(technical))).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Actions this turn")).not.toBeInTheDocument();
  await act(async () => { finish(); });
  expect(await screen.findByText("Review finished.")).toBeInTheDocument();
  for (const technical of ["list_invoices", "list invoices", "private-argument", "private-result"])
    expect(screen.queryByText(new RegExp(technical))).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Task progress")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Actions this turn")).not.toBeInTheDocument();
  const receipt = loadChats().flatMap(chat => chat.turns).find(turn => turn.text === "Review finished.")?.run;
  expect(receipt).toMatchObject({ actions: [{ id: "read-1", name: "list_invoices", status: "completed" }], outcome: "finished" });
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), {
    target: { value: "Continue" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(stream.mock.calls[1][1]?.history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "assistant", text: "Review finished." }),
    ])
  );
});

it("passes the chosen effort into the agent and remembers it for this workspace", async () => {
  ai.setAiConfig({ provider: "openai", model: "gpt-5.2", baseUrl: "https://api.openai.com/v1", apiKey: "test" });
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Ready." }; return "Ready.";
  });
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "Reasoning effort: Default" })).toHaveAttribute("title", "gpt-5.2 · Default effort");
  fireEvent.click(screen.getByRole("button", { name: "Reasoning effort: Default" }));
  fireEvent.change(screen.getByRole("slider", { name: "Reasoning effort" }), { target: { value: "4" } });
  expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "Extra high");
  fireEvent.keyDown(screen.getByRole("slider"), { key: "Escape" });
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Review this draft." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalled());
  expect(stream.mock.calls[0][1]?.effort).toBe("xhigh");
  expect(stream.mock.calls[0][1]).not.toHaveProperty("reasoningEnabled");
});

it("starts Filey AI with reasoning on at low effort and ignores an old managed effort choice", async () => {
  writeAgentStorage("filey.agent.effort", "high");
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Thoughtful reply." }; return "Thoughtful reply.";
  });
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "Filey AI effort: Low" })).toHaveAttribute("title", "Filey AI · Low reasoning");
  expect(screen.queryByRole("button", { name: /Reasoning effort/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/filey-ai|DeepSeek|deepseek-flash/);
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Quick answer." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Thoughtful reply.");
  expect(stream.mock.calls[0][1]).toMatchObject({ reasoningEnabled: true, effort: "low" });
});

it("turns Filey AI reasoning on and off for later turns and remembers only this workspace's choice", async () => {
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Managed reply." }; return "Managed reply.";
  });
  const view = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(openManagedReasoning()).toHaveAttribute("aria-checked", "true");
  closeManagedEffort();
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Review this draft." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Managed reply.");
  expect(stream.mock.calls[0][1]).toMatchObject({ reasoningEnabled: true, effort: "low" });
  view.unmount();
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "Filey AI effort: Low" })).toBeInTheDocument();
  act(() => { setCacheOrg("other-org", "test-user"); });
  expect(screen.getByRole("button", { name: "Filey AI effort: Low" })).toBeInTheDocument();
  act(() => { setCacheOrg("test-org", "test-user"); });
  expect(screen.getByRole("button", { name: "Filey AI effort: Low" })).toBeInTheDocument();
  fireEvent.click(openManagedReasoning());
  closeManagedEffort();
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Quick follow-up." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Filey AI effort: Fast" })).not.toBeDisabled());
  expect(stream.mock.calls[1][1]?.reasoningEnabled).toBe(false);
});

it("keeps the current reasoning selection fixed during a running task", async () => {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () {
    yield { type: "text" as const, text: "Working." }; await done; return "Done.";
  });
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  openManagedReasoning();
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Check this." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Working.");
  const reasoning = screen.getByRole("switch", { name: "Reasoning" });
  expect(reasoning).toBeDisabled();
  fireEvent.click(reasoning);
  act(() => { ai.setFileyAiReasoning(false, agentStorageScope()!); });
  expect(reasoning).toHaveAttribute("aria-checked", "true");
  expect(stream.mock.calls[0][1]?.reasoningEnabled).toBe(true);
  await act(async () => { finish(); });
  expect(await screen.findByText("Done.")).toBeInTheDocument();
  expect(screen.getByRole("switch", { name: "Reasoning" })).not.toBeDisabled();
  expect(screen.getByRole("switch", { name: "Reasoning" })).toHaveAttribute("aria-checked", "false");
});

function openManagedEffort() {
  const trigger = screen.getByRole("button", { name: /^Filey AI effort:/ });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return screen.getByRole("slider", { name: "Filey AI effort" });
}

function openManagedReasoning() {
  openManagedEffort();
  if (!screen.queryByRole("switch", { name: "Reasoning" })) fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
  return screen.getByRole("switch", { name: "Reasoning" });
}

function closeManagedEffort() {
  fireEvent.keyDown(screen.getByRole("slider", { name: "Filey AI effort" }), { key: "Escape" });
}

it("uses the managed slider effort without overwriting the user's own provider effort", async () => {
  writeAgentStorage("filey.agent.effort", "xhigh");
  vi.spyOn(ai, "aiReady").mockReturnValue(true);
  const stream = vi.spyOn(ai, "aiAgentStream").mockImplementation(async function* () { yield { type: "text" as const, text: "Checked." }; return "Checked."; });
  const view = render(<MemoryRouter><AgentChat /></MemoryRouter>);
  fireEvent.change(openManagedEffort(), { target: { value: "2" } });
  expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "High reasoning");
  closeManagedEffort();
  fireEvent.change(screen.getByRole("textbox", { name: "Message Filey AI" }), { target: { value: "Check the invoice." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Checked.");
  expect(stream.mock.calls[0][1]).toMatchObject({ reasoningEnabled: true, effort: "high" });
  expect(ai.getFileyAiEffort()).toBe("high");
  expect(readAgentStorage("filey.agent.effort")).toBe("xhigh");
  view.unmount();
  render(<MemoryRouter><AgentChat /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "Filey AI effort: High" })).toBeInTheDocument();
  act(() => { setCacheOrg("other-org", "test-user"); });
  expect(ai.getFileyAiEffort()).toBe("low");
  expect(screen.getByRole("button", { name: "Filey AI effort: Low" })).toBeInTheDocument();
  act(() => { setCacheOrg("test-org", "test-user"); });
  expect(screen.getByRole("button", { name: "Filey AI effort: High" })).toBeInTheDocument();
  fireEvent.change(openManagedEffort(), { target: { value: "0" } });
  expect(ai.getFileyAiReasoning()).toBe(false);
  expect(ai.getFileyAiEffort()).toBe("high");
});
