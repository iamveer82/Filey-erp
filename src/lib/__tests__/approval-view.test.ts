import { expect, it } from "vitest";
import { describeApproval, expiresIn } from "../approvalView";

it("leads with the amount, says who it is for, and names the action", () => {
  const view = describeApproval("record_invoice_payment", { invoice_number: "INV-0023", amount: 640, currency: "AED", method: "cash" });
  expect(view.headline).toMatch(/640\.00/);
  expect(view.headline).toMatch(/AED/);
  expect(view.subtitle).toBe("INV-0023");
  expect(view.action).toBe("Record invoice payment");
  expect(view.details).toEqual([["invoice number", "INV-0023"], ["amount", "640"], ["currency", "AED"], ["method", "cash"]]);
});

it("without an amount, the action is the headline and the recipient the subtitle", () => {
  const view = describeApproval("send_whatsapp", { to: "+971500000001", text: "Your invoice is attached" });
  expect(view.headline).toBe("Send whatsapp");
  expect(view.subtitle).toBe("+971500000001");
});

it("counts down to expiry and stops once it lapses", () => {
  const now = Date.parse("2026-10-23T10:00:00Z");
  expect(expiresIn(now + 8 * 60_000, now)).toBe("Expires in 8 min");
  expect(expiresIn(now + 5 * 3_600_000, now)).toBe("Expires in 5 h");
  expect(expiresIn(now + 3 * 86_400_000, now)).toBe("Expires in 3 days");
  expect(expiresIn(now - 1, now)).toBeNull();
});

it("shows a message as its reader gets it, with the file and a Send button", () => {
  const view = describeApproval("send_to_channel", { channel: "email", to: "jenn@example.test", subject: "Your offer", text: "Hi Jenn,\n\nCongratulations!", file: "offers/Jenn-package-details.pdf" });
  expect(view.message).toEqual({ to: "jenn@example.test", via: "Email", subject: "Your offer", body: "Hi Jenn,\n\nCongratulations!" });
  expect(view.attachment).toBe("Jenn-package-details.pdf");
  expect(view.verb).toBe("Send");
  expect(describeApproval("send_whatsapp", { to: "+971500000001", text: "Hi" }).message?.via).toBe("WhatsApp");
  // No text to show: the usual card, still with the file and Send.
  const invoice = describeApproval("email_invoice", { invoice_number: "INV-9" });
  expect(invoice).toMatchObject({ verb: "Send", attachment: "INV-9.pdf" });
  expect(invoice.message).toBeUndefined();
  // Not a message, whatever its arguments are called.
  const payment = describeApproval("record_invoice_payment", { amount: 5, note: "cash" });
  expect([payment.verb, payment.message, payment.attachment]).toEqual(["Approve", undefined, undefined]);
});
