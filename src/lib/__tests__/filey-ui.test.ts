import { afterEach, expect, it, vi } from "vitest";
import { actOnFileyScreen, approvedScreenAction, readFileyScreen } from "../fileyUi";

afterEach(() => { document.body.innerHTML = ""; });

function screen() {
  const saved = vi.fn();
  const changed = vi.fn();
  document.body.innerHTML = `
    <main>
      <h1>Settings</h1>
      <p>Company details and numbering.</p>
      <label for="name">Company name</label><input id="name" value="Old Co">
      <select aria-label="Currency"><option value="AED">AED</option><option value="USD">US Dollar</option></select>
      <button id="save">Save</button>
      <button>Delete company</button>
      <input type="password" aria-label="Password">
      <div hidden><button>Hidden thing</button></div>
    </main>
    <div data-agent-ui><button>Approve</button><textarea aria-label="Message Filey AI"></textarea></div>
    <section class="filey-approval-card"><button>Approve</button></section>`;
  document.getElementById("save")!.addEventListener("click", saved);
  document.querySelector("select")!.addEventListener("change", changed);
  return { saved, changed };
}

it("numbers the screen's own controls and leaves out hidden ones and the agent's chat", () => {
  screen();
  const read = readFileyScreen();
  expect(read.title).toBe("Settings");
  expect(read.text).toContain("Company details and numbering.");
  expect(read.controls).toBe([
    '[1] input "Company name" = "Old Co"',
    '[2] select "Currency" = "AED" (options: AED, US Dollar)',
    '[3] button "Save"',
    '[4] button "Delete company"',
    '[5] input "Password" (password)',
  ].join("\n"));
  expect(String(read.controls)).not.toContain("Approve");
  expect(String(read.text)).not.toContain("Message Filey AI");
});

it("fills, chooses and clicks by number, then returns the screen after", async () => {
  const { saved, changed } = screen();
  readFileyScreen();
  const filled = await actOnFileyScreen({ action: "fill", index: 1, value: "Dune Trading" });
  expect((document.getElementById("name") as HTMLInputElement).value).toBe("Dune Trading");
  expect(filled.controls).toContain('[1] input "Company name" = "Dune Trading"');
  await actOnFileyScreen({ action: "choose", index: 2, value: "us dollar" });
  expect(document.querySelector("select")!.value).toBe("USD");
  expect(changed).toHaveBeenCalled();
  const clicked = await actOnFileyScreen({ action: "click", index: 3 });
  expect(saved).toHaveBeenCalledOnce();
  expect(clicked.done).toBe('click "Save"');
});

it("refuses destructive buttons, secret fields and stale numbers", async () => {
  screen();
  readFileyScreen();
  expect(await actOnFileyScreen({ action: "click", index: 4 })).toMatchObject({ retry_safe: false, error: expect.stringContaining("sensitive_screen_action") });
  expect(await actOnFileyScreen({ action: "fill", index: 5, value: "hunter2" })).toMatchObject({ error: expect.stringContaining("typed by the owner") });
  expect((document.querySelector("input[type=password]") as HTMLInputElement).value).toBe("");
  document.body.innerHTML = "<main><button>New</button></main>";
  expect(await actOnFileyScreen({ action: "click", index: 1 })).toMatchObject({ retry_safe: true, error: expect.stringContaining("Read the screen again") });
});

it("after the owner approves, clicks a refused button and answers Filey's own confirm box", async () => {
  screen();
  const deleted = vi.fn();
  document.querySelector("main button:nth-of-type(2)")!.addEventListener("click", () => {
    const box = document.createElement("div");
    box.setAttribute("role", "alertdialog");
    box.innerHTML = "<p>Delete this company?</p><button>Cancel</button><button>Delete</button>";
    box.querySelectorAll("button")[1].addEventListener("click", () => { deleted(); box.remove(); });
    document.body.append(box);
  });
  readFileyScreen();
  const result = await approvedScreenAction({ control: "Delete company" });
  expect(deleted).toHaveBeenCalledOnce();
  expect(result.done).toBe('click "Delete company" (approved by the owner)');
  expect(document.querySelector("[role=alertdialog]")).toBeNull();
});

it("approved actions still need one exact control and never type secrets", async () => {
  screen();
  document.querySelector("main")!.insertAdjacentHTML("beforeend", "<button>Save</button>");
  expect(await approvedScreenAction({ control: "Save" })).toMatchObject({ error: expect.stringContaining("2 controls") });
  expect(await approvedScreenAction({ control: "Nothing here" })).toMatchObject({ error: expect.stringContaining("No control") });
  expect(await approvedScreenAction({ control: "Password", action: "fill", value: "x" })).toMatchObject({ retry_safe: false });
  // The agent's own Approve button is never reachable, approved or not.
  expect(await approvedScreenAction({ control: "Approve" })).toMatchObject({ error: expect.stringContaining("No control") });
});
