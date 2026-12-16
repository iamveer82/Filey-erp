import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTool, setToolConfirm, approvalArgs, redactArgs } from "../aiTools";
import { isOwnerNumber, waMessageExpired } from "../waAgent";
import { setDataMode } from "../dataMode";
import { markRevision } from "../agentApprovals";

/* The WhatsApp path routes sensitive-tool approval over chat instead of the
 * in-app modal, via a per-run `confirm` override on runTool. These pin that the
 * override — not the global handler — is what decides, in both directions. */

beforeEach(() => {
  localStorage.clear();
  setDataMode("local");
});
afterEach(() => setToolConfirm(() => false));

describe("runTool confirm override", () => {
  it("shows intended computer and browser input for approval while masking it in logs", () => {
    for (const [name, field] of [
      ["computer_use", "text"],
      ["agent_computer", "text"],
      ["agent_computer", "url"],
      ["browser", "value"],
    ]) {
      const args = {
        action: "type",
        [field]: "Hello from Filey",
        credentials: { api_key: "private" },
      };
      expect(approvalArgs(name, args)).toEqual({
        ...args,
        credentials: "********",
      });
      expect(redactArgs(name, args)[field]).toBe("********");
      expect(args.credentials.api_key).toBe("private");
    }
  });
  it("masks credentials in arrays and nested arrays without changing their shape", () => {
    const input = { rows: [[{ api_key: "private" }]], tokens: ["first-private", "second-private"] };
    expect(redactArgs("http_fetch", input)).toEqual({ rows: [[{ api_key: "********" }]], tokens: "********" });
    expect(input.rows[0][0].api_key).toBe("private");
  });
  it("cancels while waiting for approval and never performs the late-approved action", async () => {
    const controller = new AbortController();
    let approve!: (value: boolean) => void;
    const result = runTool(
      "mark_invoice_paid",
      { invoice_number: "T-1" },
      () =>
        new Promise<boolean>((resolve) => {
          approve = resolve;
        }),
      true,
      undefined,
      controller.signal
    );
    await vi.waitFor(() => expect(approve).toBeTypeOf("function"));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    approve(true);
  });
  it("denies a sensitive tool when the override says no, even if the global says yes", async () => {
    setToolConfirm(() => true);
    const r = await runTool("mark_invoice_paid", { invoice_number: "T-1" }, () => false);
    // A plain "Not now" gets one friendly line back, not a paragraph about what was refused.
    expect(r).toMatchObject({ error: "Cancelled — the user did not approve this action.", retry_safe: false, reply: expect.stringContaining("one short, friendly line") });
  });

  it("hands the change the owner typed back to the agent instead of a refusal", async () => {
    const r = await runTool("mark_invoice_paid", { invoice_number: "T-1" }, (_name, args) => { markRevision(args, "Use T-2 instead"); return false; });
    expect(r).toMatchObject({ not_done: true, owner_wants: "Use T-2 instead" });
  });

  it("lets a sensitive tool run when the override says yes, even if the global says no", async () => {
    setToolConfirm(() => false);
    const r = await runTool("mark_invoice_paid", { invoice_number: "T-1" }, () => true);
    // Not "Cancelled" — the gate let it through; the tool then reports its own
    // outcome (here "no invoice matching", which is fine).
    expect(r).not.toMatchObject({ error: "Cancelled — the user did not approve this action." });
  });
});

/* Who counts as the owner decides who can drive the whole agent over WhatsApp,
 * so the match is exact on the number part of the JID — never a substring. */
describe("isOwnerNumber", () => {
  const ME = "971501234567:12@s.whatsapp.net";

  it("matches the paired number, device suffix and all", () => {
    expect(isOwnerNumber(ME, null, "971501234567@s.whatsapp.net")).toBe(true);
    expect(isOwnerNumber(ME, null, "971501234567")).toBe(true);
  });

  it("does not grant agent control from a company contact field or unresolved LID", () => {
    expect(isOwnerNumber(null, "+971 50 765 4321", "971507654321")).toBe(false);
    expect(isOwnerNumber(ME, null, "971501234567@lid")).toBe(false);
  });

  it("rejects a number that is merely a substring of the owner's", () => {
    expect(isOwnerNumber(ME, null, "5012345")).toBe(false);
    expect(isOwnerNumber(ME, null, "97150123456")).toBe(false);
  });

  it("matches the owner number set in Integrations (spare SIM as the bot)", () => {
    const bot = "971509999999:3@s.whatsapp.net";
    expect(isOwnerNumber(bot, null, "971501234567", "+971 50 123 4567")).toBe(true);
    expect(isOwnerNumber(bot, null, "971505555555", "+971 50 123 4567")).toBe(false);
    expect(isOwnerNumber(bot, null, "971501234567", "")).toBe(false);
  });

  it("rejects strangers, and empty input", () => {
    expect(isOwnerNumber(ME, "971507654321", "971509999999")).toBe(false);
    expect(isOwnerNumber(ME, null, "")).toBe(false);
    expect(isOwnerNumber(null, null, "971501234567")).toBe(false);
  });
});

describe("runTool owner-only gate", () => {
  it("denies an owner-only tool to a non-owner, regardless of confirm", async () => {
    const r = await runTool("run_shell", { command: "echo hi" }, () => true, false);
    expect(r).toEqual({
      error: `"run_shell" is owner-only — only the business owner can run it.`,
    });
  });

  it("lets an owner past the gate (blocked only at the desktop boundary)", async () => {
    const r = await runTool("run_shell", { command: "echo hi" }, () => true, true);
    expect(r).not.toEqual({
      error: `"run_shell" is owner-only — only the business owner can run it.`,
    });
  });
});

/* A page stuck behind a dialog gets its WhatsApp backlog all at once on waking.
 * Old instructions must not run then: the bridge no longer accepts their reply. */
describe("waMessageExpired", () => {
  const NOW = 1_800_000_000_000;

  it("keeps a message the bridge is still waiting on", () => {
    expect(waMessageExpired(NOW - 5_000, NOW)).toBe(false);
    expect(waMessageExpired(NOW - 5 * 60_000, NOW)).toBe(false);
  });

  it("drops a message older than the bridge accepts a reply for", () => {
    expect(waMessageExpired(NOW - 7 * 60_000, NOW)).toBe(true);
    expect(waMessageExpired(NOW - 5 * 3_600_000, NOW)).toBe(true);
  });

  it("treats a message with no stamp as fresh", () => {
    expect(waMessageExpired(undefined, NOW)).toBe(false);
    expect(waMessageExpired(0, NOW)).toBe(false);
  });
});
