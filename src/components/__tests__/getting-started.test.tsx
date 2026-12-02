import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import GettingStarted, { gettingStartedSteps } from "../GettingStarted";

afterEach(cleanup);

describe("getting started", () => {
  it("marks steps done from the data and links the rest", () => {
    const steps = gettingStartedSteps({ name: "Gulf Trading", address: "Dubai", country_code: "AE" }, 0, 0);
    expect(steps.map((s) => s.done)).toEqual([true, false, false]);
    expect(gettingStartedSteps({ name: "My Company", address: "x", country_code: "AE" }, 1, 1)[0].done).toBe(false);
    render(<MemoryRouter><GettingStarted steps={steps} storageKey="gs-test" /></MemoryRouter>);
    expect(screen.getByText("1 of 3 done")).toBeTruthy();
    expect(screen.getByRole("link", { name: /first customer/ }).getAttribute("href")).toBe("/customers?new=1");
  });

  it("hides when everything is done or when dismissed, and stays hidden", () => {
    const done = gettingStartedSteps({ name: "A", address: "B", country_code: "AE" }, 2, 3);
    const { container } = render(<MemoryRouter><GettingStarted steps={done} storageKey="gs-done" /></MemoryRouter>);
    expect(container.textContent).toBe("");
    const open = gettingStartedSteps(null, 0, 0);
    const first = render(<MemoryRouter><GettingStarted steps={open} storageKey="gs-hide" /></MemoryRouter>);
    fireEvent.click(first.getByLabelText("Hide getting started"));
    expect(first.container.textContent).toBe("");
    first.unmount();
    const again = render(<MemoryRouter><GettingStarted steps={open} storageKey="gs-hide" /></MemoryRouter>);
    expect(again.container.textContent).toBe("");
  });
});
