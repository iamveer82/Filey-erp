import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ inserted: [] as unknown[] }));
vi.mock("../supabase", () => ({
  sb: () => ({
    from: () => ({
      insert: (row: unknown) => {
        db.inserted.push(row);
        return { select: () => ({ single: async () => ({ data: { id: 7, ...(row as object) }, error: null }) }) };
      },
    }),
  }),
}));

import { addWebhook, guessFormat } from "../webhooks";

describe("webhooks", () => {
  it("picks the chat format from the pasted address", () => {
    expect(guessFormat("https://hooks.slack.com/services/T0/B0/x")).toBe("slack");
    expect(guessFormat("https://discord.com/api/webhooks/1/abc")).toBe("discord");
    expect(guessFormat("https://chat.googleapis.com/v1/spaces/AAA/messages?key=k")).toBe("google_chat");
    expect(guessFormat("https://prod-12.westus.logic.azure.com:443/workflows/abc")).toBe("teams");
    expect(guessFormat("https://acme.webhook.office.com/webhookb2/x")).toBe("teams");
    expect(guessFormat("https://example.com/filey")).toBe("json");
    expect(guessFormat("not a url")).toBe("json");
  });

  it("saves the guessed format and refuses unknown events or plain http", async () => {
    const hook = await addWebhook(" https://hooks.slack.com/services/T0/B0/x ", ["payment.received"]);
    expect(hook).toMatchObject({ id: 7, format: "slack" });
    expect(db.inserted[0]).toEqual({ url: "https://hooks.slack.com/services/T0/B0/x", events: ["payment.received"], format: "slack" });
    await expect(addWebhook("https://example.com/x", ["invoice.paid"])).rejects.toThrow("Pick events from");
    await expect(addWebhook("http://example.com/x", ["order.created"])).rejects.toThrow("https://");
    expect(db.inserted).toHaveLength(1);
  });
});
