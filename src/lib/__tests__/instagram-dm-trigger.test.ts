import { expect, it } from "vitest";
import { draftProblems, newDraft, toInput, triggerSummary } from "../instagram";

it("builds a DM automation that needs keywords and never doubles as a comment rule", () => {
  const draft = { ...newDraft(), name: "Price", target: "dm" as const, keywords: ["price"], buttons: [], also_match_in_dms: true };
  const input = toInput(draft, true);
  expect(input).toMatchObject({ trigger_type: "dm", keywords: ["price"], platform_post_id: null, also_match_in_dms: false });
  expect(triggerSummary(input)).toBe("DMs · PRICE");
  expect(draftProblems({ ...draft, keywords: [] })).toContain("A DM automation needs at least one keyword.");
});

it("accepts a pasted website without https:// on a link button", () => {
  const draft = { ...newDraft(), name: "Price", target: "dm" as const, keywords: ["price"], buttons: [{ title: "Send me the link", url: " gofiley.com\u200b " }] };
  expect(draftProblems(draft)).toEqual([]);
  expect(toInput(draft, true).buttons).toEqual([{ title: "Send me the link", url: "https://gofiley.com" }]);
  expect(draftProblems({ ...draft, buttons: [{ title: "Shop", url: "my shop" }] })).toContain("Button “Shop” needs a web address, like https://gofiley.com.");
});
