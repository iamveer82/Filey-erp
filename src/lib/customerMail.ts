// A customer's email conversation, read from the owner's Gmail (connected under
// Integrations, through Composio). Sending already goes through send_gmail /
// email_invoice; this is the other half, so replies show up in Filey.
//
// ponytail: reads only. Replying opens the thread in Gmail (or the agent drafts one
// with its email tools); an in-app reply box waits until owners ask for it.

import { composioExecute } from "./composio";
import { gmailConnected } from "./paymentWatch";

export interface MailItem {
  id: string;
  thread: string;
  from: string;
  subject: string;
  snippet: string;
  /** ISO time, or "" when Gmail gave none. */
  at: string;
  /** Sent by the customer, not to them. */
  incoming: boolean;
}

const EMAIL = /^[^\s@()"<>,;:]+@[^\s@()"<>,;:]+\.[^\s@()"<>,;:]+$/;
const text = (v: unknown) => (typeof v === "string" ? v : "");
const iso = (v: unknown) => {
  const n = Number(v);
  const d = Number.isFinite(n) && n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : new Date(text(v));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
};

/** Gmail search for mail from or to this address. Refuses anything that is not one plain address. */
export function mailQuery(address: string): string {
  const a = address.trim().toLowerCase();
  if (!EMAIL.test(a)) throw new Error("This customer has no valid email address.");
  return `from:${a} OR to:${a}`;
}

/** Newest first, from what GMAIL_FETCH_EMAILS returned. */
export function mailFromGmail(data: unknown, address: string): MailItem[] {
  const root = (data ?? {}) as Record<string, unknown>;
  const list = (root.messages ?? (root.response_data as Record<string, unknown> | undefined)?.messages ?? []) as Record<string, unknown>[];
  if (!Array.isArray(list)) return [];
  const me = address.trim().toLowerCase();
  return list
    .map((m) => {
      const preview = (m.preview ?? {}) as Record<string, unknown>;
      const from = text(m.sender ?? m.from);
      return {
        id: text(m.messageId ?? m.id),
        thread: text(m.threadId ?? m.thread_id),
        from,
        subject: text(m.subject ?? preview.subject) || "(no subject)",
        snippet: (text(preview.body ?? m.snippet ?? m.messageText)).replace(/\s+/g, " ").trim().slice(0, 300),
        at: iso(m.messageTimestamp ?? m.internalDate ?? m.date),
        incoming: from.toLowerCase().includes(me),
      };
    })
    .filter((m) => m.id)
    .sort((a, b) => b.at.localeCompare(a.at));
}

export const gmailThreadLink = (thread: string) => `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(thread)}`;

/** null = Gmail is not connected. */
export async function customerMail(address: string, max = 10): Promise<MailItem[] | null> {
  const query = mailQuery(address);
  if (!(await gmailConnected())) return null;
  const res = await composioExecute("GMAIL_FETCH_EMAILS", { query, max_results: Math.min(Math.max(1, max), 25), include_payload: false });
  if (res.error) throw new Error(typeof res.error === "string" ? res.error : res.error.message);
  return mailFromGmail(res.data, address);
}
