import { describe, expect, it } from "vitest";
import { gmailThreadLink, mailFromGmail, mailQuery } from "../customerMail";

describe("customer mail", () => {
  it("searches one plain address only", () => {
    expect(mailQuery(" Sales@Buyer.ae ")).toBe("from:sales@buyer.ae OR to:sales@buyer.ae");
    expect(() => mailQuery("a@b.c OR in:anywhere")).toThrow(/valid email/);
    expect(() => mailQuery("")).toThrow(/valid email/);
  });

  it("reads Composio's Gmail messages, newest first, marking the customer's own", () => {
    const data = { response_data: { messages: [
      { messageId: "m1", threadId: "t1", sender: "Me <me@seller.ae>", subject: "Quote Q-7", preview: { body: "Please find  the quote" }, messageTimestamp: "2026-12-01T10:00:00Z" },
      { messageId: "m2", threadId: "t1", sender: "Aisha <sales@buyer.ae>", subject: "Re: Quote Q-7", messageText: "Looks good", messageTimestamp: "2026-12-02T09:00:00Z" },
      { subject: "no id, dropped" },
    ] } };
    const mail = mailFromGmail(data, "sales@buyer.ae");
    expect(mail.map((m) => [m.id, m.incoming])).toEqual([["m2", true], ["m1", false]]);
    expect(mail[1].snippet).toBe("Please find the quote");
    expect(gmailThreadLink("t1")).toBe("https://mail.google.com/mail/u/0/#all/t1");
  });
});
