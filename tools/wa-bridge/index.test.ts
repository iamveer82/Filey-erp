import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";

const transport = vi.hoisted(() => ({
  webVersion: vi.fn(),
  baileysVersion: vi.fn(),
  handlers: {} as Record<string, (event: any) => any>,
  line: (_line: string) => {},
  close: (_line: string) => {},
  end: vi.fn(),
  send: vi.fn(),
  presence: vi.fn(),
  clockOffset: 0,
  download: vi.fn(),
  readFile: vi.fn(),
  stat: vi.fn(),
  saveCreds: vi.fn(),
  writeKeys: vi.fn(),
  authLoad: vi.fn(),
  sockets: [] as any[],
  qr: vi.fn(),
  decryptVote: vi.fn(),
}));
vi.mock("node:readline", () => ({
  default: {
    createInterface: () => ({
      on: (event: string, cb: typeof transport.line) => {
        if (event === "line") transport.line = cb;
        if (event === "close") transport.close = cb;
      },
    }),
  },
}));
vi.mock("node:fs/promises", () => ({ default: { readFile: transport.readFile, stat: transport.stat } }));
vi.mock("@whiskeysockets/baileys", () => ({
  default: (options: any) => {
    transport.sockets.push(options);
    return ({
    user: { id: "971500000001:1@s.whatsapp.net", lid: "900000000001:1@lid" },
    sendMessage: transport.send,
    sendPresenceUpdate: transport.presence,
    ev: {
      on: (name: string, callback: (event: any) => any) => {
        transport.handlers[name] = callback;
      },
      removeAllListeners: vi.fn(),
    },
    end: transport.end,
    });
  },
  DisconnectReason: { loggedOut: 401 },
  useMultiFileAuthState: (...args: any[]) => transport.authLoad(...args),
  downloadMediaMessage: transport.download,
  normalizeMessageContent: (message: any) => message?.ephemeralMessage?.message || message,
  generateMessageIDV2: () => "outgoing-id",
  decryptPollVote: (...args: any[]) => transport.decryptVote(...args),
  jidNormalizedUser: (jid: string) => String(jid).replace(/:\d+@/, "@"),
  fetchLatestWaWebVersion: (...args: any[]) => transport.webVersion(...args),
  fetchLatestBaileysVersion: (...args: any[]) => transport.baileysVersion(...args),
}));
vi.mock("qrcode", () => ({ default: { toDataURL: transport.qr } }));
vi.mock("./launch.mjs", () => ({ bridgeLaunch: () => ({ stateDir: "fixture-auth", ownerNumber: "" }) }));
vi.mock("./clock.mjs", () => ({ whatsappClock: async () => ({
  startedAtSeconds: Math.floor(Date.now() / 1000) + transport.clockOffset,
  nowSeconds: () => Math.floor(Date.now() / 1000) + transport.clockOffset,
}) }));

let output: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  transport.handlers = {};
  transport.sockets = [];
  transport.clockOffset = 0;
  transport.presence.mockResolvedValue(undefined);
  transport.saveCreds.mockResolvedValue(undefined);
  transport.writeKeys.mockResolvedValue(undefined);
  transport.authLoad.mockImplementation(async () => ({ state: { keys: { set: transport.writeKeys } }, saveCreds: transport.saveCreds }));
  transport.qr.mockResolvedValue("data:image/png;base64,fixture");
  transport.webVersion.mockResolvedValue({ version: [2, 3000, 1056491763], isLatest: true });
  transport.baileysVersion.mockResolvedValue({ version: [2, 3000, 1043857760], isLatest: false });
  transport.send.mockResolvedValue({ key: { id: "accepted-id" } });
  transport.download.mockImplementation(async () => Readable.from([Buffer.from("voice")]));
  transport.stat.mockResolvedValue({ isFile: () => true, size: 3 });
  transport.readFile.mockResolvedValue(Buffer.from("pdf"));
  output = vi.spyOn(console, "log").mockImplementation(() => {});
  await import("./index.mjs");
  await vi.waitFor(() => expect(transport.handlers["connection.update"]).toBeDefined());
  transport.handlers["connection.update"]({ connection: "open" });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const emitted = (type: string) =>
  output.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith("FILEY "))
    .map((line) => JSON.parse(line.slice(6)))
    .filter((value) => value.type === type);
const command = (data: unknown) => transport.line(`FILEY ${JSON.stringify(data)}`);

it("tells WhatsApp its current Web version, so a fresh pairing gets a QR instead of Connection Failure", async () => {
  expect(transport.sockets[0].version).toEqual([2, 3000, 1056491763]);
  const startWith = async () => {
    vi.resetModules();
    transport.sockets = [];
    await import("./index.mjs");
    await vi.waitFor(() => expect(transport.sockets).toHaveLength(1));
    return transport.sockets[0];
  };
  // WhatsApp Web can't be read: Baileys' own list of the current version.
  transport.webVersion.mockResolvedValueOnce({ version: [2, 3000, 1], isLatest: false });
  transport.baileysVersion.mockResolvedValueOnce({ version: [2, 3000, 1056400000], isLatest: true });
  expect((await startWith()).version).toEqual([2, 3000, 1056400000]);
  // Offline: Baileys' built-in version, rather than not starting at all.
  transport.webVersion.mockRejectedValueOnce(new Error("offline"));
  expect("version" in (await startWith())).toBe(false);
});

it("reports only safe startup stage and known error codes, never exception contents", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  for (const [failure, expected] of [
    [Object.assign(new Error("private pairing content and path"), { code: "EACCES" }), "pairing: EACCES"],
    [Object.assign(new TypeError("private pairing content and path"), { code: "private-key-not-a-code" }), "pairing: TypeError"],
  ] as const) {
    vi.resetModules();
    output.mockClear();
    transport.authLoad.mockRejectedValueOnce(failure);
    await import("./index.mjs");
    await vi.waitFor(() => expect(emitted("status")).toEqual([
      { type: "status", state: "error", error: `WhatsApp bridge could not start (${expected}). Close Filey and reconnect.` },
    ]));
    expect(output.mock.calls.flat().join(" ")).not.toContain("private");
  }
  expect(exit).toHaveBeenCalledWith(1);
});

it("accepts fresh self-chat append messages once and delivers the owner's reply", async () => {
  const message = { key: { id: "append-self", fromMe: true, remoteJid: "900000000001@lid" },
    messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: "/status" } };
  await transport.handlers["messages.upsert"]({ type: "append", messages: [message] });
  const incoming = emitted("message")[0];
  expect(incoming).toMatchObject({ text: "/status", from: "971500000001", chatJid: "900000000001@lid" });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [message] });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    ...message, key: { ...message.key, remoteJid: "971500000001@s.whatsapp.net" },
  }] });
  expect(emitted("message")).toHaveLength(1);
  command({ type: "reply", id: incoming.id, text: "Filey is connected", requestId: "append-reply" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "append-reply", ok: true })));
  expect(transport.send).toHaveBeenCalledWith("900000000001@lid", { text: "Filey is connected" }, expect.any(Object));
});

it("sends approval polls and turns one tap on the latest poll into the owner's yes", async () => {
  const jid = "971500000001@s.whatsapp.net";
  const question = "Send \"Hi\" to virendra.pvt on Instagram?";
  transport.send.mockResolvedValueOnce({ key: { id: "poll-1" }, message: { messageContextInfo: { messageSecret: Buffer.alloc(32, 7) }, pollCreationMessageV3: {} } });
  command({ type: "send", to: jid, text: "", poll: question, requestId: "poll" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "poll", ok: true })));
  expect(transport.send).toHaveBeenCalledWith(jid, { poll: { name: question, values: ["Yes", "No"], selectableCount: 1 } }, expect.any(Object));
  transport.decryptVote.mockReturnValue({ selectedOptions: [createHash("sha256").update("Yes").digest()] });
  const vote = (id: string, poll: string) => ({ key: { id, remoteJid: jid },
    message: { pollUpdateMessage: { pollCreationMessageKey: { id: poll }, vote: { encPayload: "sealed", encIv: "iv" } } } });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [vote("tap-old", "older-poll")] });
  expect(emitted("message")).toEqual([]);
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [vote("tap", "poll-1")] });
  expect(emitted("message")).toEqual([expect.objectContaining({ type: "message", text: "yes", from: "971500000001" })]);
  expect(transport.decryptVote).toHaveBeenCalledWith({ encPayload: "sealed", encIv: "iv" }, expect.objectContaining({ pollMsgId: "poll-1", pollCreatorJid: "971500000001@s.whatsapp.net" }));
  // One answer per poll: changing the vote afterwards does nothing.
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [vote("tap-again", "poll-1")] });
  expect(emitted("message")).toHaveLength(1);
});

it("closes an open approval poll when the owner answers in words", async () => {
  const jid = "971500000001@s.whatsapp.net";
  transport.send.mockResolvedValueOnce({ key: { id: "poll-2" }, message: { messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } } });
  command({ type: "send", to: jid, text: "", poll: "Pay 50 AED?", requestId: "poll" });
  await vi.waitFor(() => expect(emitted("delivery")).toHaveLength(1));
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{ key: { id: "words", remoteJid: jid }, message: { conversation: "Actually wait" } }] });
  transport.decryptVote.mockReturnValue({ selectedOptions: [createHash("sha256").update("Yes").digest()] });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{ key: { id: "late-tap", remoteJid: jid },
    message: { pollUpdateMessage: { pollCreationMessageKey: { id: "poll-2" }, vote: {} } } }] });
  expect(emitted("message").map(m => m.text)).toEqual(["Actually wait"]);
});

it.each([-10800, 10800])("accepts new self-chat tasks with %s seconds of device clock skew while rejecting history", async offset => {
  vi.resetModules();
  transport.clockOffset = offset;
  await import("./index.mjs");
  await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
  transport.handlers["connection.update"]({ connection: "open" });
  const serverNow = Math.floor(Date.now() / 1000) + offset;
  const message = { key: { id: "fresh-task", fromMe: true, remoteJid: "971500000001@s.whatsapp.net" }, messageTimestamp: serverNow, message: { conversation: "Export my invoice PDF" } };
  await transport.handlers["messages.upsert"]({ type: "append", messages: [
    { ...message, key: { ...message.key, id: "old-task" }, messageTimestamp: serverNow - 60 },
    { ...message, key: { ...message.key, id: "future-task" }, messageTimestamp: serverNow + 3600 },
    message,
  ] });
  expect(emitted("message")).toHaveLength(1);
  expect(emitted("message")[0].text).toBe("Export my invoice PDF");
});

it("starts typing promptly, acknowledges a long task after fifteen seconds, and stops after the final reply", async () => {
  const jid = "971500000001@s.whatsapp.net";
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{ key: { id: "task", remoteJid: jid }, message: { conversation: "Export my invoice" } }] });
  await vi.waitFor(() => expect(transport.presence).toHaveBeenCalledWith("composing", jid));
  await vi.advanceTimersByTimeAsync(2000);
  expect(transport.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(13_000);
  expect(transport.send).toHaveBeenCalledWith(jid, { text: "*Filey Agent*\n────────────\n\nStill working on this. I'll reply here as soon as it's done." }, expect.any(Object));
  expect(transport.presence.mock.calls.filter(([state]) => state === "composing").length).toBeGreaterThanOrEqual(2);
  command({ type: "reply", id: emitted("message")[0].id, text: "Your PDF is ready", requestId: "done" });
  await vi.waitFor(() => expect(transport.presence).toHaveBeenLastCalledWith("paused", jid));
  const count = transport.presence.mock.calls.length;
  await vi.advanceTimersByTimeAsync(16_000);
  expect(transport.presence).toHaveBeenCalledTimes(count);
  expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "done", ok: true }));
});

it("shares typing across queued messages and releases it on timeout", async () => {
  const jid = "971500000001@s.whatsapp.net";
  await transport.handlers["messages.upsert"]({ type: "notify", messages: ["one", "two"].map(id => ({ key: { id, remoteJid: jid }, message: { conversation: "A task" } })) });
  command({ type: "reply", id: emitted("message")[0].id, text: "First done" });
  await vi.advanceTimersByTimeAsync(8000);
  expect(transport.presence).not.toHaveBeenCalledWith("paused", jid);
  await vi.advanceTimersByTimeAsync(240_000);
  expect(transport.presence).toHaveBeenLastCalledWith("paused", jid);
  const count = transport.presence.mock.calls.length;
  await vi.advanceTimersByTimeAsync(16_000);
  expect(transport.presence).toHaveBeenCalledTimes(count);
});

it("answers the desktop watchdog's ping without sending anything to WhatsApp", async () => {
  command({ type: "ping", requestId: "ping-1" });
  await vi.waitFor(() => expect(emitted("delivery")).toEqual([expect.objectContaining({ requestId: "ping-1", ok: true, skipped: true })]));
  expect(transport.send).not.toHaveBeenCalled();
});

it("ignores malformed protocol data without losing the next valid owner request", async () => {
  for (const value of [null, [], "unexpected", 1]) expect(() => command(value)).not.toThrow();
  for (const event of [null, {}, { type: "notify", messages: null }])
    await transport.handlers["messages.upsert"](event);
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [
    null, {}, { key: { remoteJid: 123, id: "bad-jid" } },
    { key: { remoteJid: "971500000001@s.whatsapp.net", id: "bad-text" }, message: { conversation: { text: "invalid" } } },
    { key: { remoteJid: "971500000001@s.whatsapp.net", id: "valid" }, message: { conversation: "/status" } },
  ] });
  expect(emitted("message")).toHaveLength(1);
  expect(emitted("message")[0]).toMatchObject({ text: "/status", from: "971500000001" });
});

it("does not execute synchronized history, missing dates, strangers or Filey's own replies", async () => {
  const timestamp = Math.floor(Date.now() / 1000);
  const message = { key: { id: "old-self", fromMe: true, remoteJid: "971500000001@s.whatsapp.net" },
    messageTimestamp: timestamp - 60, message: { conversation: "Send the invoice" } };
  const header = '*' + [...'Filey Agent'].map(c => c === ' ' ? c : c + '\u0332').join('') + '*';
  await transport.handlers["messages.upsert"]({ type: "append", messages: [
    message,
    { ...message, key: { ...message.key, id: "no-date" }, messageTimestamp: undefined },
    { ...message, key: { ...message.key, id: "future" }, messageTimestamp: timestamp + 3600 },
    { ...message, key: { ...message.key, id: "stranger", fromMe: false, remoteJid: "971500000099@s.whatsapp.net" }, messageTimestamp: timestamp },
    { ...message, key: { ...message.key, id: "other-chat", remoteJid: "971500000099@s.whatsapp.net" }, messageTimestamp: timestamp },
    { ...message, key: { ...message.key, id: "prior-reply" }, messageTimestamp: timestamp, message: { conversation: header + '\n\nYour invoice is ready' } },
    { ...message, key: { ...message.key, id: "current-reply" }, messageTimestamp: timestamp, message: { conversation: '*Filey Agent*\n────────────\n\nYour invoice is ready' } },
  ] });
  expect(emitted("message")).toHaveLength(0);
  expect(transport.send).not.toHaveBeenCalled();
  expect(transport.presence).not.toHaveBeenCalled();
});

it("forwards owner documents with captions and refuses stranger downloads", async () => {
  transport.download.mockImplementation(async () => Readable.from([Buffer.from("%PDF-test")]));
  const message = { key: { id: "pdf-1", remoteJid: "971500000001@s.whatsapp.net" }, message: { documentMessage: { directPath: "/v/test-document.enc", fileName: "../Invoice.pdf", mimetype: "application/pdf", caption: "Read this invoice" } } };
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [message] });
  await vi.waitFor(() => expect(emitted("message")).toHaveLength(1));
  expect(emitted("message")[0]).toMatchObject({ from: "971500000001", text: "Read this invoice", attachment: { name: "Invoice.pdf", mimetype: "application/pdf", b64: Buffer.from("%PDF-test").toString("base64") } });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{ ...message, key: { id: "stranger-file", remoteJid: "971599999999@s.whatsapp.net" } }] });
  expect(transport.download).toHaveBeenCalledOnce();
});

it("stops oversized media streams even when the provider omits the file length", async () => {
  const stream = Readable.from([Buffer.alloc(13 * 1024 * 1024)]);
  transport.download.mockResolvedValueOnce(stream);
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{ key: { id: "large-file", remoteJid: "971500000001@s.whatsapp.net" }, message: { documentMessage: { directPath: "/v/test-document.enc", fileName: "huge.pdf" } } }] });
  await vi.waitFor(() => expect(stream.destroyed).toBe(true));
  expect(emitted("message")).toHaveLength(0);
  expect(stream.destroyed).toBe(true);
  expect(transport.send).toHaveBeenCalledWith("971500000001@s.whatsapp.net", { text: expect.stringContaining("under 12 MB") }, expect.any(Object));
});

it("starts presence while receiving a file and lets /stop cancel it before execution", async () => {
  let finish!: (stream: Readable) => void;
  transport.download.mockImplementationOnce(() => new Promise<Readable>(resolve => { finish = resolve; }));
  const jid = "971500000001@s.whatsapp.net";
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "slow-file", remoteJid: jid }, message: { documentMessage: { directPath: "/v/test-document.enc", fileName: "invoice.pdf" } },
  }] });
  await vi.waitFor(() => expect(transport.presence).toHaveBeenCalledWith("composing", jid));
  await vi.advanceTimersByTimeAsync(2000);
  expect(transport.send).toHaveBeenCalledWith(jid, { text: expect.stringContaining("Receiving your attachment") }, expect.any(Object));
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "stop-download", remoteJid: jid }, message: { conversation: "/stop" },
  }] });
  expect(emitted("message")).toEqual([expect.objectContaining({ text: "/stop" })]);
  expect(transport.download.mock.calls[0][2].options.signal.aborted).toBe(true);
  const stream = Readable.from([Buffer.from("private file")]);
  finish(stream);
  await vi.waitFor(() => expect(stream.destroyed).toBe(true));
  expect(emitted("message")).toHaveLength(1);
});

it("bounds simultaneous owner downloads and releases every stream on stop", async () => {
  const streams = [0, 1, 2].map(() => new Readable({ read() {} }));
  streams.forEach(stream => transport.download.mockResolvedValueOnce(stream));
  const jid = "971500000001@s.whatsapp.net";
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [0, 1, 2, 3].map(id => ({
    key: { id: `burst-file-${id}`, remoteJid: jid }, message: { documentMessage: { directPath: "/v/test-document.enc", fileName: `${id}.pdf` } },
  })) });
  await vi.waitFor(() => expect(transport.download).toHaveBeenCalledTimes(3));
  expect(transport.send).toHaveBeenCalledWith(jid, { text: expect.stringContaining("receiving your earlier files") }, expect.any(Object));
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "stop-burst", remoteJid: jid }, message: { conversation: "/stop" },
  }] });
  await vi.waitFor(() => expect(streams.every(stream => stream.destroyed)).toBe(true));
  expect(emitted("message")).toEqual([expect.objectContaining({ text: "/stop" })]);
});

it("forwards owner videos with their bytes instead of only passing their captions", async () => {
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "owner-video", remoteJid: "971500000001@s.whatsapp.net" },
    message: { videoMessage: { directPath: "/v/test-video.enc", caption: "Inspect this video", mimetype: "video/mp4" } },
  }] });
  await vi.waitFor(() => expect(emitted("message")).toHaveLength(1));
  expect(emitted("message")[0]).toMatchObject({ text: "Inspect this video", attachment: { name: "video.mp4", mimetype: "video/mp4" } });
});

it("never leaks provider session material through delivery failures", async () => {
  transport.send.mockRejectedValueOnce(new Error("Authorization: fixture-secret; session key fixture-private"));
  command({ type: "send", to: "971500000001", text: "Result", requestId: "secret-error" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "secret-error", ok: false })));
  expect(JSON.stringify(emitted("delivery"))).not.toContain("fixture-secret");
  expect(JSON.stringify(emitted("delivery"))).not.toContain("fixture-private");
});

it("infers a generated PDF's media type and rejects oversized output before reading it", async () => {
  command({ type: "send_file", to: "971500000001", path: "/invoice.pdf", filename: "Invoice.pdf", requestId: "pdf-out" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "pdf-out", ok: true })));
  expect(transport.send).toHaveBeenCalledWith("971500000001@s.whatsapp.net", expect.objectContaining({ document: Buffer.from("pdf"), mimetype: "application/pdf", fileName: "Invoice.pdf" }), expect.any(Object));
  transport.readFile.mockClear();
  transport.stat.mockResolvedValueOnce({ isFile: () => true, size: 51 * 1024 * 1024 });
  command({ type: "send_file", to: "971500000001", path: "/large.pdf", requestId: "too-big" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "too-big", ok: false })));
  expect(transport.readFile).not.toHaveBeenCalled();
});

it("forwards a downloaded voice note with its sender, then confirms the reply", async () => {
  const message = {
    key: { id: "voice-1", remoteJid: "971500000001@s.whatsapp.net" },
    pushName: "Owner",
    message: { audioMessage: { directPath: "/v/test-audio.enc", mimetype: "audio/ogg" } },
  };
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [message] });
  await vi.waitFor(() => expect(emitted("voice_note")).toHaveLength(1));
  expect(transport.download).toHaveBeenCalledWith(message, "stream", { options: {
    timeout: 30_000, maxRedirects: 0, signal: expect.any(AbortSignal),
  } });
  const incoming = emitted("voice_note")[0];
  expect(incoming).toMatchObject({
    from: "971500000001",
    fromName: "Owner",
    b64: Buffer.from("voice").toString("base64"),
  });
  command({
    type: "reply",
    id: incoming.id,
    text: "Here is the answer",
    requestId: "r1",
  });
  await vi.waitFor(() =>
    expect(emitted("delivery")).toContainEqual({
      type: "delivery",
      requestId: "r1",
      ok: true,
      messageId: "accepted-id",
      skipped: false,
    })
  );
  expect(transport.send).toHaveBeenCalledWith("971500000001@s.whatsapp.net", {
    text: "Here is the answer",
  }, { messageId: "outgoing-id" });
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [message] });
  expect(transport.download).toHaveBeenCalledTimes(1);
});

it("reports file upload failure instead of acknowledging a pipe write as delivery", async () => {
  transport.send.mockRejectedValueOnce(new Error("upload failed"));
  command({
    type: "send_file",
    to: "971500000001",
    path: "/invoice.pdf",
    filename: "Invoice.pdf",
    mimetype: "application/pdf",
    requestId: "file",
  });
  await vi.waitFor(() =>
    expect(emitted("delivery")).toContainEqual({
      type: "delivery",
      requestId: "file",
      ok: false,
      error: "WhatsApp did not confirm acceptance. Check the chat before retrying.",
    })
  );
});

it("requires a provider message ID before reporting success", async () => {
  transport.send.mockResolvedValueOnce(undefined);
  command({ type: "send", to: "971500000001", text: "hello", requestId: "unconfirmed" });
  await vi.waitFor(() =>
    expect(emitted("delivery")[0]).toMatchObject({ requestId: "unconfirmed", ok: false })
  );
});

it("rejects attachment metadata that changes the download authority before making a request", async () => {
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "ssrf-file", remoteJid: "971500000001@s.whatsapp.net" },
    message: { documentMessage: { directPath: "@127.0.0.1/private", fileName: "document.pdf" } },
  }] });
  expect(transport.download).not.toHaveBeenCalled();
  expect(emitted("message")).toHaveLength(0);
});

it("aborts an attachment request that never produces a stream", async () => {
  let signal: AbortSignal | undefined;
  transport.download.mockImplementationOnce((_message, _type, options) => new Promise((_resolve, reject) => {
    signal = options.options.signal;
    signal!.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
  }));
  const incoming = transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "hung-file", remoteJid: "971500000001@s.whatsapp.net" },
    message: { documentMessage: { directPath: "/v/test-document.enc", fileName: "document.pdf" } },
  }] });
  await vi.waitFor(() => expect(signal).toBeDefined());
  await vi.advanceTimersByTimeAsync(30_000);
  await incoming;
  expect(signal?.aborted).toBe(true);
  expect(emitted("message")).toHaveLength(0);
});

it("never exposes provider session errors or private filesystem paths in delivery results", async () => {
  transport.send.mockRejectedValueOnce(new Error("private-session-material https://provider.invalid/private-token"));
  command({ type: "send", to: "971500000001", text: "hello", requestId: "private-provider" });
  await vi.waitFor(() => expect(emitted("delivery")).toHaveLength(1));
  transport.stat.mockRejectedValueOnce(new Error("private-path C:/Users/owner/private.pdf"));
  command({ type: "send_file", to: "971500000001", path: "/private.pdf", requestId: "private-path" });
  await vi.waitFor(() => expect(emitted("delivery")).toHaveLength(2));
  expect(emitted("delivery").every(event => event.ok === false)).toBe(true);
  expect(JSON.stringify(emitted("delivery"))).not.toMatch(/private-session-material|private-token|C:\/Users\/owner/);
});

it("reports disconnected sends and expired requests without sending", async () => {
  transport.handlers["connection.update"]({ connection: "close" });
  command({ type: "send", to: "971500000001", text: "hello", requestId: "offline" });
  command({ type: "reply", id: "expired", text: "hello", requestId: "late" });
  await vi.waitFor(() => expect(emitted("delivery")).toHaveLength(2));
  expect(emitted("delivery").every((item) => item.ok === false)).toBe(true);
  expect(transport.send).not.toHaveBeenCalled();
});

it("closes the phone socket when the desktop process closes its input pipe", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process-exit"); });
  await expect(async () => transport.close("")).rejects.toThrow("process-exit");
  expect(transport.end).toHaveBeenCalled();
  expect(exit).toHaveBeenCalledWith(0);
});

it("ignores its own self-chat echo even before WhatsApp resolves the send", async () => {
  transport.send.mockImplementationOnce(async () => {
    await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
      key: { id: "outgoing-id", fromMe: true, remoteJid: "971500000001@s.whatsapp.net" },
      message: { conversation: "This is the agent's own answer" },
    }] });
    return { key: { id: "outgoing-id" } };
  });
  command({ type: "send", to: "971500000001", text: "Answer", requestId: "self-send" });
  await vi.waitFor(() => expect(emitted("delivery")).toHaveLength(1));
  expect(emitted("message")).toHaveLength(0);
});

it("routes self-chat LIDs to the owner's phone identity and replies to the original JID", async () => {
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [{
    key: { id: "self-lid", fromMe: true, remoteJid: "900000000001@lid" },
    message: { ephemeralMessage: { message: { conversation: "Show unpaid invoices" } } },
  }] });
  const incoming = emitted("message")[0];
  expect(incoming).toMatchObject({ from: "971500000001", chatJid: "900000000001@lid", text: "Show unpaid invoices" });
  command({ type: "reply", id: incoming.id, text: "Done", requestId: "lid-reply" });
  await vi.waitFor(() => expect(transport.send).toHaveBeenCalledWith("900000000001@lid", { text: "Done" }, { messageId: "outgoing-id" }));
});

it("never acknowledges strangers, downloads their audio, or treats owner-to-customer text as commands", async () => {
  await transport.handlers["messages.upsert"]({ type: "notify", messages: [
    { key: { id: "stranger", remoteJid: "971500000099@s.whatsapp.net" }, message: { audioMessage: {} } },
    { key: { id: "spoof-lid", remoteJid: "971500000001@lid" }, message: { conversation: "Show secrets" } },
    { key: { id: "outgoing", fromMe: true, remoteJid: "999999999999@lid", senderPn: "971500000001@s.whatsapp.net" }, message: { conversation: "Hello customer" } },
  ] });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(emitted("message")).toHaveLength(0);
  expect(emitted("voice_note")).toHaveLength(0);
  expect(transport.download).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
});

it("finishes Signal key writes before reconnecting and ignores the old socket", async () => {
  let finish!: () => void;
  transport.writeKeys.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const writing = transport.sockets[0].auth.keys.set({ session: { fixture: {} } });
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  const oldMessage = transport.handlers["messages.upsert"];
  transport.handlers["connection.update"]({ connection: "close" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(transport.sockets).toHaveLength(1);
  finish();
  await writing;
  await vi.waitFor(() => expect(transport.sockets).toHaveLength(2));
  transport.handlers["connection.update"]({ connection: "open" });
  await oldMessage({ type: "notify", messages: [{ key: { id: "stale", remoteJid: "971500000001@s.whatsapp.net" }, message: { conversation: "stale request" } }] });
  expect(emitted("message")).toHaveLength(0);
});

it("keeps only the newest pairing QR and never restarts after desktop shutdown", async () => {
  transport.handlers["connection.update"]({ connection: "close" });
  await vi.advanceTimersByTimeAsync(2000);
  let oldQr!: (value: string) => void;
  transport.qr.mockImplementationOnce(() => new Promise(resolve => { oldQr = resolve; }));
  transport.handlers["connection.update"]({ qr: "old" });
  transport.handlers["connection.update"]({ qr: "new" });
  await vi.waitFor(() => expect(emitted("qr")).toHaveLength(1));
  oldQr("expired-code");
  await Promise.resolve();
  expect(emitted("qr")).toHaveLength(1);
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("process-exit"); });
  await expect(async () => transport.close("")).rejects.toThrow("process-exit");
  transport.handlers["connection.update"]({ connection: "close" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(transport.sockets).toHaveLength(2);
  expect(exit).toHaveBeenCalledWith(0);
});

it("uploads the PDF bytes, filename and caption and confirms its provider ID", async () => {
  command({ type: "send_file", to: "971500000001", path: "/invoice.pdf", filename: "INV-001.pdf", mimetype: "application/pdf", caption: "Your invoice", requestId: "pdf-success" });
  await vi.waitFor(() => expect(emitted("delivery")).toContainEqual(expect.objectContaining({ requestId: "pdf-success", ok: true, messageId: "accepted-id" })));
  expect(transport.send).toHaveBeenCalledWith("971500000001@s.whatsapp.net", {
    document: Buffer.from("pdf"), mimetype: "application/pdf", fileName: "INV-001.pdf", caption: "Your invoice",
  }, { messageId: "outgoing-id" });
});
