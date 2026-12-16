// A customer opening a shared quotation can accept and sign it there.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const quote = (status: string, valid_until = "2999-01-01") => ({
  doc_type: "quotation",
  doc: { number: "Q-7", currency: "AED", template: "minimal", status, valid_until, due_date: valid_until, seller_name: "Seller", customer_name: "Buyer" },
  items: [{ description: "Panels", qty: 2, unit_price: 50 }],
});
let shared: unknown;
const rpc = vi.fn(async (name: string, _args?: Record<string, unknown>) => name === "get_shared_doc" ? { data: shared, error: null } : { data: { status: "accepted" }, error: null });

vi.mock("../../lib/supabase", () => ({
  supabase: { rpc: (name: string, args: Record<string, unknown>) => rpc(name, args) },
  invokeFn: async () => ({ data: null, error: null }),
  isConfigured: true,
  cloudConfigured: true,
  sb: () => ({}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null }));

import PortalView from "../PortalView";

describe("signing a shared quotation", () => {
  afterEach(cleanup);
  beforeEach(() => {
    rpc.mockClear();
    window.location.hash = "#/portal/tok-9";
    HTMLCanvasElement.prototype.getContext = (() => ({ beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} })) as never;
    HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,AAAA";
    HTMLCanvasElement.prototype.setPointerCapture = () => {};
  });

  it("needs a name, a drawn signature and the tick, then records it", async () => {
    shared = quote("sent");
    render(<PortalView />);
    const button = await screen.findByRole("button", { name: /Accept and sign/ });
    expect(button).toHaveProperty("disabled", true);

    fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Aisha Khan" } });
    const pad = screen.getByLabelText("Draw your signature here");
    fireEvent.pointerDown(pad, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(pad, { clientX: 40, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(pad, { pointerId: 1 });
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(button).toHaveProperty("disabled", false);

    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText(/Thank you, Aisha Khan/)).toBeTruthy());
    expect(rpc).toHaveBeenCalledWith("accept_shared_quote", { p_token: "tok-9", p_name: "Aisha Khan", p_signature: "data:image/png;base64,AAAA" });
    expect(screen.queryByRole("button", { name: /Accept and sign/ })).toBeNull();
  });

  it("shows no sign box on an accepted or expired quotation", async () => {
    shared = quote("accepted");
    render(<PortalView />);
    await screen.findByText("This quotation has been accepted.");
    expect(screen.queryByRole("button", { name: /Accept and sign/ })).toBeNull();
    cleanup();

    shared = quote("sent", "2020-01-01");
    render(<PortalView />);
    await screen.findByText(/This quotation has expired/);
    expect(screen.queryByRole("button", { name: /Accept and sign/ })).toBeNull();
  });
});
