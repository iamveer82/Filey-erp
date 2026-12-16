import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  scope: "local:org:user:owner" as string | null,
  message: (_m: { id: string; bridgeSession: string; from: string; text: string; chatJid?: string; attachment?: { name: string; mimetype: string; b64: string } }) => {},
  voice: (_m: { id: string; bridgeSession: string; from: string; b64: string }) => {},
  bridge: (_state: { state: string; sessionId?: string | null }) => {},
}));
const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  reply: vi.fn(),
  log: vi.fn(),
  transcribe: vi.fn(),
  sendFile: vi.fn(),
  setFiles: vi.fn(),
  endTurn: vi.fn(),
  clearProgress: vi.fn(),
  bridgeState: vi.fn(),
  ttsAvailable: vi.fn(),
  textToSpeech: vi.fn(),
  deliverFile: vi.fn(),
  forget: vi.fn(),
  sendWa: vi.fn(),
  sendPoll: vi.fn(),
}));
// Filey Agent (Hermes) answers channel turns; the fake keeps the old (messages, options) shape.
vi.mock("../fileyAgent", () => ({
  fileyAgentReply: (_chatId: string, text: string, ctx: unknown) => mocks.agent([{ role: "user", text }], ctx),
  forgetFileyAgentSession: mocks.forget,
  refreshIdleFileyAgentSession: () => false,
  chatRecap: () => "",
}));
vi.mock("../agentStorage", () => ({
  agentStorageScope: () => state.scope,
  AGENT_STORAGE_EVENT: "test:scope",
  readAgentStorage: (key: string) => localStorage.getItem(`${key}:${state.scope}`),
  writeAgentStorage: (key: string, value: string | null) => value === null ? localStorage.removeItem(`${key}:${state.scope}`) : localStorage.setItem(`${key}:${state.scope}`, value),
}));
vi.mock("../agentRunState", () => ({ clearAgentProgress: mocks.clearProgress }));
vi.mock("../ai", () => ({
  aiAgent: mocks.agent,
  aiReady: () => true,
  buildSystemPrompt: (s: string) => s,
  getPersona: () => ({}),
}));
vi.mock("../aiMemory", () => ({ AGENT_HABITS: "", memoryDigest: () => "" }));
vi.mock("../agentSkills", () => ({ skillsIndex: () => "" }));
vi.mock("../aiTools", () => ({ approvalQuestion: (name: string, args: unknown) => `${name} ${JSON.stringify(args)}?`, setTurnFiles: mocks.setFiles, endTurn: mocks.endTurn }));
vi.mock("../aiContext", () => ({ buildAiContext: async () => "" }));
vi.mock("../api", () => ({ billing: { getCompany: async () => null } }));
vi.mock("../waLog", () => ({ waLogAdd: mocks.log }));
vi.mock("../agentSessions", () => ({ whatsappContext: () => [] }));
vi.mock("../agentComputer", () => ({ stopAgentComputer: vi.fn(async () => {}) }));
vi.mock("../agentFiles", () => ({ deliverFile: mocks.deliverFile }));
vi.mock("../log", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../voice", () => ({
  sttAvailable: () => true,
  transcribeAudio: mocks.transcribe,
  ttsAvailable: mocks.ttsAvailable,
  textToSpeech: mocks.textToSpeech,
}));
vi.mock("../waBridge", () => ({
  hasDesktop: true,
  bridgeState: mocks.bridgeState,
  getBridgeConfig: () => ({ ownerNumber: "" }),
  replyWa: mocks.reply,
  sendWa: mocks.sendWa,
  sendWaFile: mocks.sendFile,
  sendWaPoll: mocks.sendPoll,
  onBridgeState: (callback: typeof state.bridge) => { state.bridge = callback; },
  onWaMessage: (callback: typeof state.message) => {
    state.message = callback;
  },
  onWaVoice: (callback: typeof state.voice) => {
    state.voice = callback;
  },
}));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  state.scope = "local:org:user:owner";
  mocks.agent.mockResolvedValue("Done");
  mocks.reply.mockResolvedValue(undefined);
  mocks.sendFile.mockResolvedValue("accepted-file-id");
  mocks.sendWa.mockResolvedValue("sent-id");
  mocks.sendPoll.mockResolvedValue("poll-id");
  mocks.bridgeState.mockReset().mockResolvedValue({ state: "connected", me: "971500000001@s.whatsapp.net", sessionId: "session-one" });
  mocks.ttsAvailable.mockReturnValue(false);
  mocks.deliverFile.mockReset().mockResolvedValue({ name: "reply.mp3", path: "C:/Exports/Filey AI/602f50ce-5d84-4f65-80c8-2b72e59d9e3a/reply.mp3" });
  mocks.endTurn.mockReset().mockReturnValue([]);
  const { startWaAgent } = await import("../waAgent");
  startWaAgent();
});
afterEach(() => vi.useRealTimers());

const send = (id: string, text: string) =>
  state.message({ id, bridgeSession: "session-one", from: "971500000001", text });
const answered = (id: string) =>
  vi.waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(id, expect.any(String), expect.any(String)));

it("lets Filey AI answer a greeting in its own words, not a canned line", async () => {
  send("greeting", "Hyy");
  await answered("greeting");
  expect(mocks.agent).toHaveBeenCalledTimes(1);
  expect(mocks.reply).not.toHaveBeenCalledWith("greeting", expect.stringContaining("Send me a task"), "session-one");
});

it("cancels active and queued work when the WhatsApp connection closes", async () => {
  let signal: AbortSignal | undefined;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    signal = opts.signal;
    return new Promise(() => {});
  });
  send("running", "Work on my file");
  await vi.waitFor(() => expect(signal).toBeDefined());
  send("queued", "Then send it");
  await new Promise(resolve => setTimeout(resolve, 10));
  state.bridge({ state: "stopped" });
  await answered("running");
  await answered("queued");
  expect(signal?.aborted).toBe(true);
  expect(mocks.agent).toHaveBeenCalledOnce();
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it("keeps answering through a reconnect inside the same bridge session", async () => {
  let release!: (text: string) => void;
  let signal: AbortSignal | undefined;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    signal = opts.signal;
    return new Promise<string>(resolve => { release = resolve; });
  });
  send("answering", "Prepare a summary");
  await vi.waitFor(() => expect(signal).toBeDefined());

  // WhatsApp reconnects constantly; the phone is still paired and the sidecar
  // keeps the same session, so the queued answer must survive it.
  state.bridge({ state: "reconnecting", sessionId: "session-one" });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(signal?.aborted).toBe(false);

  release("Here is the summary");
  await answered("answering");
  expect(mocks.reply).toHaveBeenCalledWith(
    "answering",
    expect.stringContaining("Here is the summary"),
    "session-one"
  );
});

it("cancels work when the bridge starts a different session", async () => {
  let signal: AbortSignal | undefined;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    signal = opts.signal;
    return new Promise(() => {});
  });
  send("replaced", "Work on my file");
  await vi.waitFor(() => expect(signal).toBeDefined());
  state.bridge({ state: "connected", sessionId: "session-two" });
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it("attaches an owner's document to a unique turn and returns its generated PDF to the original LID chat", async () => {
  const attachment = { name: "input.pdf", mimetype: "application/pdf", b64: btoa("%PDF-fixture") };
  mocks.endTurn.mockReturnValueOnce([{ name: "invoice.pdf", path: "C:/Exports/invoice.pdf" }]);
  state.message({ id: "pdf", bridgeSession: "session-one", from: "971500000001", chatJid: "900000000001@lid", text: "Compress this PDF", attachment });
  await answered("pdf");
  const turn = mocks.agent.mock.calls[0][1].turnId;
  expect(turn).toMatch(/^whatsapp-/);
  expect(mocks.setFiles).toHaveBeenCalledWith(turn, [expect.objectContaining({ name: "input.pdf", type: "application/pdf", size: 12 })], undefined);
  expect(mocks.sendFile).toHaveBeenCalledExactlyOnceWith("900000000001@lid", { path: "C:/Exports/invoice.pdf", filename: "invoice.pdf" }, "session-one");
  expect(mocks.reply).toHaveBeenCalledWith("pdf", expect.stringContaining("Sent invoice.pdf."), "session-one");
  expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ document: expect.objectContaining({ outcome: "accepted", key: "accepted-file-id" }) }), state.scope);
  expect(mocks.agent.mock.calls[0][1].signal.aborted).toBe(true);
});

it("reports an uncertain file send without retrying or logging a success", async () => {
  mocks.endTurn.mockReturnValueOnce([{ name: "report.pdf", path: "C:/Exports/report.pdf" }]);
  mocks.sendFile.mockRejectedValueOnce(new Error("Provider timeout"));
  send("file-failure", "Export my report");
  await answered("file-failure");
  expect(mocks.sendFile).toHaveBeenCalledOnce();
  expect(mocks.reply).toHaveBeenCalledWith("file-failure", expect.stringContaining("I couldn't confirm report.pdf went through"), "session-one");
  expect(mocks.log.mock.calls.some(([entry]) => entry.document?.outcome === "accepted")).toBe(false);
});

it("retains the original attachment for approval and refuses an approval carrying a replacement", async () => {
  const attachment = { name: "input.pdf", mimetype: "application/pdf", b64: btoa("%PDF-fixture") };
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    opts.confirm("run_file_tool", { tool_id: "compress" });
    return "Approve compression?";
  });
  state.message({ id: "attachment-proposal", bridgeSession: "session-one", from: "971500000001", text: "Compress", attachment });
  await answered("attachment-proposal");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("run_file_tool", { tool_id: "compress" })).toBe(true);
    opts.confirm("send_whatsapp_file", { file: "result.pdf", to: "971500000009" });
    return "Approve sending?";
  });
  send("attachment-yes", "YES");
  await answered("attachment-yes");
  expect(mocks.setFiles.mock.calls[1][1][0]).toBe(mocks.setFiles.mock.calls[0][1][0]);
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("send_whatsapp_file", { file: "result.pdf", to: "971500000009" })).toBe(false);
    return "Needs approval again";
  });
  state.message({ id: "replacement", bridgeSession: "session-one", from: "971500000001", text: "YES", attachment });
  await answered("replacement");
});

it("never forwards produced files after the account changes", async () => {
  mocks.agent.mockImplementationOnce(async () => { state.scope = "cloud:another:owner"; return "Done"; });
  mocks.endTurn.mockReturnValueOnce([{ name: "private.pdf", path: "C:/Exports/private.pdf" }]);
  send("changed", "Make a PDF");
  await answered("changed");
  expect(mocks.sendFile).not.toHaveBeenCalled();
  expect(mocks.reply).toHaveBeenCalledWith("changed", "", "session-one");
});

it("does not send the same output twice and keeps file references for an exact follow-up approval", async () => {
  const file = { name: "invoice.pdf", path: "C:/Exports/invoice.pdf", whatsappRecipients: ["971500000001@s.whatsapp.net"] };
  mocks.endTurn.mockReturnValueOnce([file]);
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("send_whatsapp_file", { file: "invoice.pdf", to: "971500000009" }); return "Approve the customer copy?"; });
  send("file-proposal", "Also send the invoice to my customer");
  await answered("file-proposal");
  expect(mocks.sendFile).not.toHaveBeenCalled();
  send("file-yes", "YES");
  await answered("file-yes");
  expect(mocks.setFiles.mock.calls[1][2]).toEqual([file]);
});

it("handles owner controls without model calls and stops active work before the next request", async () => {
  send("status", "/status");
  await answered("status");
  expect(mocks.agent).not.toHaveBeenCalled();
  let signal!: AbortSignal;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    signal = opts.signal;
    return new Promise(() => {});
  });
  send("long", "Prepare a report");
  await vi.waitFor(() => expect(signal).toBeDefined());
  send("stop", "/stop");
  await answered("stop");
  expect(signal.aborted).toBe(true);
  await answered("long");
  expect(mocks.reply).toHaveBeenCalledWith("long", "", "session-one");
  send("new", "/new");
  await answered("new");
  expect(mocks.clearProgress).toHaveBeenCalledWith("whatsapp:971500000001", state.scope);
  expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ sessionStart: true }), state.scope);
  send("next", "Hello again");
  await answered("next");
  expect(mocks.agent).toHaveBeenCalledTimes(2);
});

it("silences stranger voice notes before calling a transcription provider", async () => {
  state.voice({ id: "stranger", bridgeSession: "session-one", from: "971599999999", b64: "YQ==" });
  await answered("stranger");
  expect(mocks.reply).toHaveBeenCalledWith("stranger", "", "session-one");
  expect(mocks.transcribe).not.toHaveBeenCalled();
  expect(mocks.agent).not.toHaveBeenCalled();
});

it("requires a signed-in workspace and isolates history when the account changes", async () => {
  send("first", "private first account context");
  await answered("first");
  state.scope = null;
  send("signed-out", "show invoices");
  await answered("signed-out");
  expect(mocks.agent).toHaveBeenCalledTimes(1);
  state.scope = "local:other-org:user:other";
  send("other", "Show my overdue invoices");
  await answered("other");
  expect(JSON.stringify(mocks.agent.mock.calls[1][0])).not.toContain(
    "private first account context"
  );
});

it("consumes approval for exactly one matching call", async () => {
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "Approve invoice 5?";
  });
  send("proposal", "email invoice 5");
  await answered("proposal");
  // WhatsApp asks with a Yes/No poll under the reply instead of an approval block in the text.
  await vi.waitFor(() => expect(mocks.sendPoll).toHaveBeenCalledWith("971500000001@s.whatsapp.net", 'email_invoice {"id":5}?', "session-one"));
  expect(mocks.reply).toHaveBeenCalledWith("proposal", expect.not.stringContaining("Reply YES"), "session-one");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(true);
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    expect(opts.confirm("email_invoice", { id: 9 })).toBe(false);
    return "Approved action finished";
  });
  send("approval", "YES");
  await answered("approval");
});

it("asks a card waiting in Filey's own chat as a poll here, and a tap answers it there", async () => {
  const { askOnPhone } = await import("../agentApprovals");
  const pollSent = () => vi.waitFor(() => expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("[Poll]") }), expect.anything()));
  // An older WhatsApp proposal: the newer poll replaces it, so a later YES must not approve it.
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { id: 5 }); return "Approve?"; });
  send("older", "email invoice 5");
  await answered("older");
  mocks.log.mockClear();

  const settle = vi.fn();
  askOnPhone('Send "Hi" to Rennox on WhatsApp?', settle);
  await pollSent();
  expect(mocks.sendPoll).toHaveBeenLastCalledWith("971500000001@s.whatsapp.net", 'Send "Hi" to Rennox on WhatsApp?', "session-one");
  send("vote", "yes");
  await answered("vote");
  expect(settle).toHaveBeenCalledWith(true);
  expect(mocks.reply).toHaveBeenCalledWith("vote", expect.stringContaining("Approved"), "session-one");

  // Answered in the app first: a tap afterwards only says so, and never reaches the agent.
  mocks.log.mockClear();
  const withdraw = askOnPhone("Mark invoice paid?", settle);
  await pollSent();
  withdraw();
  send("late", "yes");
  await answered("late");
  expect(mocks.reply).toHaveBeenCalledWith("late", expect.stringContaining("already answered in Filey"), "session-one");
  expect(settle).toHaveBeenCalledOnce();
  expect(mocks.agent).toHaveBeenCalledOnce();

  // Nothing waits now: a YES is an ordinary message, and the older proposal is gone.
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "Nothing to approve.";
  });
  send("plain-yes", "YES");
  await answered("plain-yes");
});

it("falls back to a typed YES question when the approval poll cannot be sent", async () => {
  mocks.sendPoll.mockRejectedValueOnce(new Error("WhatsApp disconnected"));
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { id: 7 }); return ""; });
  send("poll-down", "email invoice 7");
  await vi.waitFor(() => expect(mocks.sendWa).toHaveBeenCalledWith("971500000001@s.whatsapp.net", expect.stringContaining('email_invoice {"id":7}?\nReply YES to approve'), "session-one"));
});

it("approves the same call even when the model reorders its arguments", async () => {
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    opts.confirm("send_whatsapp_file", { file: "signed.pdf", caption: "Signed", to: "971500000009" });
    return "Approve sending the signed copy?";
  });
  send("ordered-proposal", "send the signed copy");
  await answered("ordered-proposal");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(
      opts.confirm("send_whatsapp_file", { to: "971500000009", caption: "Signed", file: "signed.pdf" })
    ).toBe(true);
    return "Sent.";
  });
  send("ordered-yes", "YES");
  await answered("ordered-yes");
  expect(mocks.reply).toHaveBeenCalledWith("ordered-yes", expect.stringContaining("Sent."), "session-one");
});

it("clears outstanding approval across sign-out and sign-in to the same workspace", async () => {
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    opts.confirm("email_invoice", { id: 5 });
    return "Approve?";
  });
  send("proposal", "email invoice 5");
  await answered("proposal");
  state.scope = null;
  window.dispatchEvent(new Event("test:scope"));
  state.scope = "local:org:user:owner";
  window.dispatchEvent(new Event("test:scope"));
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "Please approve again";
  });
  send("new-session", "YES");
  await answered("new-session");
});

it("steers the running task with the owner's next message instead of queueing it", async () => {
  let ctx: { drainSteer?: () => string[] } | undefined;
  let release!: (text: string) => void;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    ctx = opts;
    return new Promise<string>(resolve => { release = resolve; });
  });
  send("first", "Prepare the monthly report");
  await vi.waitFor(() => expect(ctx).toBeDefined());
  send("steer", "only for March");
  await answered("steer");
  expect(mocks.reply).toHaveBeenCalledWith("steer", expect.stringContaining("adding that to the task"), "session-one");
  expect(ctx!.drainSteer!()).toEqual(["only for March"]);
  // A bare yes answers an approval, so it waits for its own turn instead of steering.
  send("yes", "yes");
  await answered("yes");
  expect(mocks.reply).toHaveBeenCalledWith("yes", expect.stringContaining("Queued"), "session-one");
  expect(ctx!.drainSteer!()).toEqual([]);
  release("Report ready");
  await answered("first");
  // The steer joined the first task; only the yes ran as a turn of its own.
  await vi.waitFor(() => expect(mocks.agent).toHaveBeenCalledTimes(2));
  expect(mocks.agent.mock.calls[1][0][0].text).toBe("yes");
});

it("queues /queue tasks with an instant receipt and answers them as new messages", async () => {
  let release!: (text: string) => void;
  mocks.agent.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
  send("first", "Prepare the monthly report");
  await vi.waitFor(() => expect(mocks.agent).toHaveBeenCalledOnce());
  send("later", "/queue Then email it to Ali");
  await answered("later");
  expect(mocks.reply).toHaveBeenCalledWith("later", expect.stringContaining("Queued"), "session-one");
  send("list", "/queue");
  await answered("list");
  expect(mocks.reply).toHaveBeenCalledWith("list", expect.stringMatching(/Working on: Prepare the monthly report\n1\. Then email it to Ali/), "session-one");
  mocks.agent.mockResolvedValueOnce("Emailed Ali");
  release("Report ready");
  await vi.waitFor(() => expect(mocks.sendWa).toHaveBeenCalledWith("971500000001@s.whatsapp.net", expect.stringContaining("Emailed Ali"), "session-one"));
  expect(mocks.agent.mock.calls[1][0][0].text).toContain("Then email it to Ali");
  expect(mocks.reply).not.toHaveBeenCalledWith("later", expect.stringContaining("Emailed Ali"), expect.any(String));
});

it("runs a steer the finished task never took in as the next task", async () => {
  let release!: (text: string) => void;
  mocks.agent.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
  send("first", "Prepare the monthly report");
  await vi.waitFor(() => expect(mocks.agent).toHaveBeenCalledOnce());
  send("late", "and add a chart");
  await answered("late");
  mocks.agent.mockResolvedValueOnce("Chart added");
  release("Report ready");
  await vi.waitFor(() => expect(mocks.sendWa).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("Chart added"), "session-one"));
  expect(mocks.agent.mock.calls[1][0][0].text).toContain("and add a chart");
});

it("drops queued tasks that waited too long instead of running them late", async () => {
  vi.useFakeTimers();
  mocks.agent.mockImplementation(() => new Promise(() => {}));
  send("slow-first", "long task");
  await vi.waitFor(() => expect(mocks.agent).toHaveBeenCalledTimes(1));
  for (let n = 1; n <= 5; n++) send(`queued-${n}`, `/queue task ${n}`);
  await vi.advanceTimersByTimeAsync(1_100_000);
  // Each hung run stops at its 200 s limit; the fifth queued task has waited past 15 minutes.
  expect(mocks.agent).toHaveBeenCalledTimes(5);
  expect(mocks.sendWa).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(`waited too long, so I didn't start it: "task 5"`), "session-one");
});

it("does not record delivery success when the bridge rejects a reply", async () => {
  mocks.reply.mockRejectedValueOnce(new Error("disconnected"));
  send("failed", "hello");
  await answered("failed");
  expect(mocks.log.mock.calls.some(([entry]) => entry.dir === "out")).toBe(false);
});

it("cannot approve a proposal whose delivery failed", async () => {
  mocks.reply.mockRejectedValueOnce(new Error("disconnected"));
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    opts.confirm("email_invoice", { id: 5 });
    return "Approve?";
  });
  send("lost-proposal", "email invoice 5");
  await answered("lost-proposal");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "Approve again";
  });
  send("yes", "YES");
  await answered("yes");
});

it("aborts a timed-out model run so later tools cannot keep executing", async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  mocks.agent.mockImplementationOnce((_messages, opts) => {
    signal = opts.signal;
    return new Promise(() => {});
  });
  send("slow", "long task");
  await vi.waitFor(() => expect(signal).toBeDefined());
  await vi.advanceTimersByTimeAsync(200_001);
  expect(signal?.aborted).toBe(true);
  expect(mocks.reply).toHaveBeenCalledWith(
    "slow",
    expect.stringContaining("stopped the agent"),
    "session-one"
  );
});

it("rejects requests from a prior native bridge session or a disconnected phone", async () => {
  state.message({ id: "old-session", bridgeSession: "session-old", from: "971500000001", text: "/new" });
  await answered("old-session");
  mocks.bridgeState.mockResolvedValueOnce({ state: "reconnecting", me: "971500000001@s.whatsapp.net", sessionId: "session-one" });
  send("disconnected", "List invoices");
  await answered("disconnected");
  expect(mocks.agent).not.toHaveBeenCalled();
  expect(mocks.clearProgress).not.toHaveBeenCalled();
  expect(mocks.reply).toHaveBeenCalledWith("old-session", "", "session-old");
  expect(mocks.reply).toHaveBeenCalledWith("disconnected", expect.stringContaining("isn't connected"), "session-one");
});

it("does not run a control whose owner lookup completed after stop", async () => {
  let finish!: (value: { state: string; me: string; sessionId: string }) => void;
  mocks.bridgeState.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  send("delayed-new", "/new");
  send("stop-now", "/stop");
  await answered("stop-now");
  finish({ state: "connected", me: "971500000001@s.whatsapp.net", sessionId: "session-one" });
  await answered("delayed-new");
  expect(mocks.clearProgress).not.toHaveBeenCalled();
  expect(mocks.reply).toHaveBeenCalledWith("delayed-new", "", "session-one");
});

it("does not read or log a task in a workspace changed during the second owner check", async () => {
  let finish!: (value: { state: string; me: string; sessionId: string }) => void;
  mocks.bridgeState.mockResolvedValueOnce({ state: "connected", me: "971500000001@s.whatsapp.net", sessionId: "session-one" });
  mocks.bridgeState.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  send("workspace-race", "Private task");
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  state.scope = "cloud:other-org:user:other";
  finish({ state: "connected", me: "971500000001@s.whatsapp.net", sessionId: "session-one" });
  await answered("workspace-race");
  expect(mocks.agent).not.toHaveBeenCalled();
  expect(mocks.log).not.toHaveBeenCalled();
  expect(mocks.reply).toHaveBeenCalledWith("workspace-race", "", "session-one");
});

it("stop releases a hanging spoken reply so new tasks can proceed", async () => {
  mocks.transcribe.mockResolvedValueOnce("Hello");
  mocks.ttsAvailable.mockReturnValueOnce(true);
  mocks.textToSpeech.mockImplementationOnce(() => new Promise(() => {}));
  state.voice({ id: "speaking", bridgeSession: "session-one", from: "971500000001", b64: "YQ==" });
  await vi.waitFor(() => expect(mocks.textToSpeech).toHaveBeenCalledOnce());
  send("stop-speech", "/stop");
  await answered("stop-speech");
  send("after-speech", "Hello again");
  await answered("after-speech");
  expect(mocks.agent).toHaveBeenCalledTimes(2);
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it("saves spoken replies through managed output delivery before sending the original session", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  mocks.transcribe.mockResolvedValueOnce("Tell me my totals");
  mocks.ttsAvailable.mockReturnValueOnce(true);
  mocks.textToSpeech.mockResolvedValueOnce(bytes);
  state.voice({ id: "voice-output", bridgeSession: "session-one", from: "971500000001", b64: "YQ==" });
  await vi.waitFor(() => expect(mocks.sendFile).toHaveBeenCalledOnce());
  expect(mocks.deliverFile).toHaveBeenCalledExactlyOnceWith({ name: expect.stringMatching(/^filey-voice-\d+\.mp3$/), bytes });
  expect(mocks.sendFile).toHaveBeenCalledExactlyOnceWith("971500000001@s.whatsapp.net", {
    path: "C:/Exports/Filey AI/602f50ce-5d84-4f65-80c8-2b72e59d9e3a/reply.mp3",
    filename: "filey-reply.mp3", mimetype: "audio/mpeg", caption: undefined,
  }, "session-one");
});

it("does not send a spoken file when stop arrives while managed output is saving", async () => {
  let saved!: (file: { name: string; path: string }) => void;
  mocks.transcribe.mockResolvedValueOnce("Tell me my totals");
  mocks.ttsAvailable.mockReturnValueOnce(true);
  mocks.textToSpeech.mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
  mocks.deliverFile.mockImplementationOnce(() => new Promise(resolve => { saved = resolve; }));
  state.voice({ id: "voice-save", bridgeSession: "session-one", from: "971500000001", b64: "YQ==" });
  await vi.waitFor(() => expect(saved).toBeTypeOf("function"));
  send("stop-save", "/stop");
  await answered("stop-save");
  saved({ name: "reply.mp3", path: "C:/Exports/Filey AI/602f50ce-5d84-4f65-80c8-2b72e59d9e3a/reply.mp3" });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(mocks.sendFile).not.toHaveBeenCalled();
});

it("does not forward raw provider failures or credentials to WhatsApp", async () => {
  mocks.agent.mockRejectedValueOnce(new Error("provider response: Authorization: Bearer secret-fixture; SQL SELECT private_data"));
  send("provider-error", "Prepare a summary");
  await answered("provider-error");
  expect(mocks.reply).toHaveBeenCalledWith("provider-error", expect.stringContaining("task could not finish"), "session-one");
  expect(JSON.stringify(mocks.reply.mock.calls)).not.toContain("secret-fixture");
});

const remoteTurn = (channel: "whatsapp" | "telegram", text: string) => ({
  scope: state.scope!, channel, conversationId: "971500000001", text,
  signal: new AbortController().signal, deadline: Date.now() + 200_000, isCurrent: () => true,
});

it("uses the same engine for Telegram while keeping channel approvals isolated", async () => {
  const { runRemoteAgentTurn } = await import("../remoteAgentTurn");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { id: 5 }); return "Approve invoice 5?"; });
  send("wa-channel-proposal", "Email invoice 5");
  await answered("wa-channel-proposal");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    expect(opts.agentId).toBe("telegram:971500000001");
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "No matching Telegram approval";
  });
  const telegram = await runRemoteAgentTurn(remoteTurn("telegram", "YES"));
  telegram.delivered();
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { expect(opts.confirm("email_invoice", { id: 5 })).toBe(true); return "Done"; });
  send("wa-channel-approval", "YES");
  await answered("wa-channel-approval");
});

it("restores delivered remote conversation history without restoring runtime approvals", async () => {
  const { runRemoteAgentTurn, clearRemoteAgentTurns, clearRemoteAgentConversation } = await import("../remoteAgentTurn");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { id: 5 }); return "Saved conversation result"; });
  const first = await runRemoteAgentTurn(remoteTurn("telegram", "Review private invoice 5"));
  first.delivered("Saved conversation result; delivery accepted");
  clearRemoteAgentTurns(state.scope!, "telegram");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => {
    // The engine session keeps the conversation; only the runtime approval is gone.
    expect(opts.confirm("email_invoice", { id: 5 })).toBe(false);
    return "Approval expired after restart";
  });
  const second = await runRemoteAgentTurn(remoteTurn("telegram", "YES"));
  second.delivered();
  expect(mocks.forget).not.toHaveBeenCalled();
  clearRemoteAgentConversation(state.scope!, "telegram", "971500000001");
  // A cleared conversation starts a fresh engine session too.
  expect(mocks.forget).toHaveBeenCalledWith("telegram:971500000001");
  const third = await runRemoteAgentTurn(remoteTurn("telegram", "Fresh context"));
  third.delivered();
  expect(JSON.stringify(mocks.agent.mock.calls[2][0])).not.toContain("Review private invoice 5");
});

it("never grants an oversized remote proposal or a proposal the transport did not accept", async () => {
  const { runRemoteAgentTurn } = await import("../remoteAgentTurn");
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { body: "x".repeat(3000) }); return "Review?"; });
  const large = await runRemoteAgentTurn(remoteTurn("telegram", "Send an email"));
  expect(large.text).toContain("too long to approve safely");
  large.delivered();
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { expect(opts.confirm("email_invoice", { body: "x".repeat(3000) })).toBe(false); return "Needs Filey"; });
  await runRemoteAgentTurn(remoteTurn("telegram", "YES"));
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { opts.confirm("email_invoice", { id: 9 }); return "Review invoice 9"; });
  await runRemoteAgentTurn(remoteTurn("telegram", "Send invoice 9")); // no delivered(): transport failed
  mocks.agent.mockImplementationOnce(async (_messages, opts) => { expect(opts.confirm("email_invoice", { id: 9 })).toBe(false); return "Please review again"; });
  await runRemoteAgentTurn(remoteTurn("telegram", "YES"));
});

it("rejects an already cancelled remote request before touching tool state", async () => {
  const { runRemoteAgentTurn } = await import("../remoteAgentTurn");
  const controller = new AbortController();
  controller.abort();
  await expect(runRemoteAgentTurn({ ...remoteTurn("telegram", "Export invoices"), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(mocks.agent).not.toHaveBeenCalled();
  expect(mocks.setFiles).not.toHaveBeenCalled();
});
