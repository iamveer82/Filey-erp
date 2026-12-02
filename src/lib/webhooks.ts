// Outgoing webhooks: the database queues, words, signs and delivers
// (supabase/2026-11-27-outgoing-webhooks.sql + webhook-chat-format.sql);
// this file manages endpoints.

import { sb } from "./supabase";

export const WEBHOOK_EVENTS = [
  ["invoice.created", "Invoice created"],
  ["invoice.updated", "Invoice changed (sent, paid, overdue, edited)"],
  ["customer.created", "Customer added"],
  ["customer.updated", "Customer changed"],
  ["payment.received", "Payment receipt recorded"],
  ["order.created", "Order created"],
] as const;

export const WEBHOOK_FORMATS = [
  ["json", "JSON for your own system, Zapier, Make or n8n"],
  ["slack", "Slack message"],
  ["teams", "Microsoft Teams message"],
  ["discord", "Discord message"],
  ["google_chat", "Google Chat message"],
] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number][0];

/** The format a pasted address almost certainly wants. */
export function guessFormat(url: string): WebhookFormat {
  const host = (() => { try { return new URL(url.trim()).hostname.toLowerCase(); } catch { return ""; } })();
  if (host === "hooks.slack.com") return "slack";
  if (host === "discord.com" || host === "discordapp.com") return "discord";
  if (host === "chat.googleapis.com") return "google_chat";
  if (/(^|\.)(webhook\.office\.com|logic\.azure\.com|powerplatform\.com|outlook\.office\.com)$/.test(host)) return "teams";
  return "json";
}

export interface WebhookEndpoint {
  id: number;
  url: string;
  events: string[];
  format: WebhookFormat;
  secret: string;
  active: boolean;
  last_status: number | null;
  last_error: string | null;
  last_sent_at: string | null;
}

const friendly = (e: { message: string; code?: string }) =>
  e.code === "42P01" || /webhook_endpoints|format/.test(e.message) && /does not exist|schema cache/.test(e.message)
    ? "Webhooks need the latest cloud database update."
    : /webhook_url_public/.test(e.message)
      ? "Use an https:// address on a public domain name."
      : e.message;

export async function listWebhooks(): Promise<WebhookEndpoint[]> {
  const { data, error } = await sb().from("webhook_endpoints").select("*").order("id");
  if (error) throw new Error(friendly(error));
  return data ?? [];
}

export async function addWebhook(url: string, events: string[], format: WebhookFormat = guessFormat(url)): Promise<WebhookEndpoint> {
  if (!/^https:\/\//i.test(url.trim())) throw new Error("Use an https:// address.");
  const known = new Set<string>(WEBHOOK_EVENTS.map(([id]) => id));
  if (!events.length || events.some((e) => !known.has(e))) throw new Error(`Pick events from: ${[...known].join(", ")}.`);
  if (!WEBHOOK_FORMATS.some(([id]) => id === format)) throw new Error("Unknown message format.");
  const { data, error } = await sb().from("webhook_endpoints").insert({ url: url.trim(), events, format }).select("*").single();
  if (error) throw new Error(friendly(error));
  return data;
}

export async function setWebhookActive(id: number, active: boolean): Promise<void> {
  const { error } = await sb().from("webhook_endpoints").update({ active }).eq("id", id);
  if (error) throw new Error(friendly(error));
}

export async function deleteWebhook(id: number): Promise<void> {
  const { error } = await sb().from("webhook_endpoints").delete().eq("id", id);
  if (error) throw new Error(friendly(error));
}

export async function testWebhook(id: number): Promise<void> {
  const { error } = await sb().rpc("filey_webhook_test", { p_id: id });
  if (error) throw new Error(friendly(error));
}
