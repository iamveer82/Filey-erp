// Filey's own screen for the agent: read the open section as text with every control
// numbered, then click, fill, choose or press a key by number. Computer use refuses Filey's
// own window, and a tool for every switch and button would never be finished, so this is
// how the agent reaches the parts of Filey no dedicated tool covers.
//
// Never part of the screen it sees: the agent's own chat, its approval cards. Never done from
// here: buttons that delete, send, pay, publish or sign out (the matching tool asks the owner
// first), and typing passwords, keys or card numbers.

const CONTROL = [
  "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "[contenteditable='']", "[contenteditable='true']",
  ...["button", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "checkbox", "switch", "radio", "combobox"]
    .map(role => `[role=${role}]`),
].join(",");
/** The agent's own surfaces: it must never read its chat back as "the screen" or click Approve. */
const AGENT_UI = "[data-agent-ui],.filey-approval-card";
const RISKY = /\b(?:delete|remove|discard|erase|wipe|reset|clear all|sign ?out|log ?out|disconnect|revoke|send|pay|submit|publish|post|approve|transfer|refund|void|deactivate|import|uninstall)\b/i;
const SECRET = /password|passcode|api ?key|secret|token|\bpin\b|\botp\b|card number|cvv|\biban\b/i;
const PAGE_SIZE = 60;
const KEYS = ["Enter", "Escape", "Tab", "ArrowDown", "ArrowUp"] as const;

/** Controls from the last read, so the next action can name one by its number. */
let numbered: Element[] = [];

// ponytail: jsdom has no layout, so tests skip the rectangle check; the attribute checks still apply.
const noLayout = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
function shown(el: Element): boolean {
  if (el.closest("[hidden],[inert],[aria-hidden='true']")) return false;
  return noLayout || (el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
}

const clean = (text: string | null | undefined, max = 80) => {
  const words = (text ?? "").replace(/\s+/g, " ").trim();
  return words.length > max ? `${words.slice(0, max - 1)}…` : words;
};

function labelOf(el: Element): string {
  const field = el as HTMLInputElement;
  const by = el.getAttribute("aria-labelledby");
  const labelled = by ? by.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").join(" ") : "";
  const typed = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? field.placeholder || field.name : "";
  return clean(el.getAttribute("aria-label") || labelled || field.labels?.[0]?.textContent || typed
    || (el as HTMLElement).innerText || el.textContent || el.getAttribute("title") || "");
}

function kindOf(el: Element): string {
  const role = el.getAttribute("role");
  if (role) return role;
  if (el.tagName === "A") return "link";
  if (el.tagName === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return type === "checkbox" || type === "radio" ? type : type === "submit" || type === "button" ? "button" : "input";
  }
  return (el as HTMLElement).isContentEditable ? "editor" : el.tagName.toLowerCase();
}

function stateOf(el: Element): string {
  const field = el as HTMLInputElement;
  const off = (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true" ? " (disabled)" : "";
  if (el instanceof HTMLSelectElement)
    return ` = "${clean(el.selectedOptions[0]?.text)}" (options: ${clean([...el.options].map(option => option.text).join(", "), 160)})${off}`;
  if (field.type === "checkbox" || field.type === "radio") return (field.checked ? " = on" : " = off") + off;
  const on = el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected");
  if (on) return (on === "true" ? " = on" : " = off") + off;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
    return (field.type === "password" ? " (password)" : ` = "${clean(field.value, 60)}"`) + off;
  return off;
}

function screenText(max = 1500): string {
  const root = document.querySelector("main") ?? document.body;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  let size = 0;
  for (let node = walker.nextNode(); node && size < max; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest(`${AGENT_UI},script,style,noscript`) || !shown(parent)) continue;
    const words = clean(node.textContent, 200);
    if (words) { parts.push(words); size += words.length + 1; }
  }
  return clean(parts.join(" "), max);
}

/** The open section as text, with every control numbered for the next action. */
export function readFileyScreen(offset = 0): Record<string, unknown> {
  numbered = [...document.querySelectorAll(CONTROL)].filter(el => !el.closest(AGENT_UI) && shown(el));
  const start = Math.max(0, Math.min(offset, numbered.length));
  const controls = numbered.slice(start, start + PAGE_SIZE)
    .map((el, at) => `[${start + at + 1}] ${kindOf(el)} "${labelOf(el)}"${stateOf(el)}`);
  const dialog = [...document.querySelectorAll("[role=dialog],[role=alertdialog]")].find(el => !el.closest(AGENT_UI) && shown(el));
  return {
    page: window.location.hash.replace(/^#\/?/, "") || "dashboard",
    title: clean(document.querySelector("main h1, h1")?.textContent) || document.title,
    ...(dialog ? { dialog: labelOf(dialog) || "open" } : {}),
    text: screenText(),
    controls: controls.join("\n") || "No controls on this screen.",
    ...(start + PAGE_SIZE < numbered.length ? { next_offset: start + PAGE_SIZE, total_controls: numbered.length } : {}),
  };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 350));

function press(el: HTMLElement) {
  el.scrollIntoView?.({ block: "center" });
  const init = { bubbles: true, cancelable: true, composed: true, button: 0 };
  const pointer = (type: string) => typeof PointerEvent === "function"
    ? new PointerEvent(type, { ...init, pointerType: "mouse" }) : new MouseEvent(type, init);
  // Menus and selects open on pointerdown; plain buttons act on click.
  el.dispatchEvent(pointer("pointerdown"));
  el.dispatchEvent(new MouseEvent("mousedown", init));
  el.focus?.();
  el.dispatchEvent(pointer("pointerup"));
  el.dispatchEvent(new MouseEvent("mouseup", init));
  el.click();
}

/** Sets a value the way typing does, so controlled (React) fields keep it. */
function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = Object.getPrototypeOf(el) as object;
  el.focus();
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  el.blur();
}

/** One action on the control numbered by the last read, then the screen as it is now. */
export async function actOnFileyScreen(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = String(args.action ?? "read");
  if (action === "read") return readFileyScreen(Math.max(0, Number(args.offset) || 0));
  const el = numbered[Number(args.index) - 1] as HTMLElement | undefined;
  if (!el || !el.isConnected || !shown(el) || el.closest(AGENT_UI))
    return { error: "That control is not on the screen any more. Read the screen again and use the new numbers.", retry_safe: true };
  const name = labelOf(el);
  const value = typeof args.value === "string" ? args.value : "";
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true")
    return { error: `"${name}" is disabled right now. Fill what it needs first.`, retry_safe: true };
  if (action === "click") {
    if (RISKY.test(name))
      return { error: `"${name}" deletes, sends, pays, publishes or signs out, so it needs the owner's approval: call sensitive_screen_action with control "${name}" (and index ${Number(args.index)}). The owner approves it first.`, retry_safe: false };
    press(el);
  } else if (action === "fill") {
    const field = el as HTMLInputElement;
    if (field.type === "password" || field.type === "file" || SECRET.test(name))
      return { error: "Passwords, keys, codes and card numbers are typed by the owner, not the agent.", retry_safe: false };
    if (field.type === "checkbox" || field.type === "radio") return { error: `"${name}" is a ${field.type}: click it instead.`, retry_safe: true };
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) setValue(el, value);
    else if (el.isContentEditable) {
      el.focus();
      document.execCommand("selectAll");
      document.execCommand("insertText", false, value);
    } else return { error: `"${name}" is not a text field. Click it, or read the screen for the field to fill.`, retry_safe: true };
  } else if (action === "choose") {
    if (!(el instanceof HTMLSelectElement))
      return { error: `"${name}" is not a list. Click it to open it, then click the option.`, retry_safe: true };
    const want = value.trim().toLowerCase();
    const options = [...el.options];
    const option = options.find(o => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want)
      ?? options.find(o => want && o.text.toLowerCase().includes(want));
    if (!option) return { error: `"${name}" has no option "${value}". Options: ${options.map(o => o.text.trim()).join(", ")}`, retry_safe: true };
    setValue(el, option.value);
  } else if (action === "key") {
    const key = String(args.key ?? "");
    if (!(KEYS as readonly string[]).includes(key)) return { error: `Press one of: ${KEYS.join(", ")}.`, retry_safe: true };
    el.focus();
    for (const type of ["keydown", "keyup"]) el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
  } else return { error: "Use read, click, fill, choose or key.", retry_safe: true };
  await settle();
  return { done: `${action} "${name}"`, ...readFileyScreen() };
}

const CONFIRM_WORDS = /^(?:confirm|yes|ok|continue)\b/i;

/** What filey_ui refuses (delete, send, pay, publish, approve, sign out…), run only after the
 *  owner approved this exact control. The control is found again by its exact label, so an
 *  approval given on WhatsApp still lands on the same button; Filey's own "Are you sure?" box
 *  that the click opens is answered as part of the same approved action. */
export async function approvedScreenAction(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const label = typeof args.control === "string" ? args.control.trim() : "";
  if (!label) return { error: "Name the control exactly as filey_ui read shows it.", retry_safe: true };
  readFileyScreen();
  const matches = numbered.filter(el => labelOf(el) === label);
  let el = numbered[Number(args.index) - 1] as HTMLElement | undefined;
  if (!el || labelOf(el) !== label) {
    if (matches.length !== 1)
      return { error: matches.length ? `${matches.length} controls are called "${label}". Read the screen and pass the index too.` : `No control called "${label}" is on this screen now. Open the right screen and read it again.`, retry_safe: true };
    el = matches[0] as HTMLElement;
  }
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true")
    return { error: `"${label}" is disabled right now.`, retry_safe: true };
  const action = String(args.action ?? "click");
  const value = typeof args.value === "string" ? args.value : "";
  if (action === "fill" || action === "choose") {
    const field = el as HTMLInputElement;
    if (field.type === "password" || field.type === "file" || SECRET.test(label))
      return { error: "Passwords, keys, codes and card numbers are typed by the owner, not the agent.", retry_safe: false };
    if (action === "choose" && el instanceof HTMLSelectElement) {
      const option = [...el.options].find(o => o.text.trim().toLowerCase() === value.trim().toLowerCase() || o.value === value);
      if (!option) return { error: `"${label}" has no option "${value}".`, retry_safe: true };
      setValue(el, option.value);
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) setValue(el, value);
    else return { error: `"${label}" is not a field that takes a value.`, retry_safe: true };
  } else if (action === "click") {
    const verb = RISKY.exec(label)?.[0];
    press(el);
    await settle();
    // The approval covered this action, so the app's own "Are you sure?" for it is answered too.
    const dialog = [...document.querySelectorAll("[role=alertdialog],[role=dialog]")]
      .filter(box => !box.closest(AGENT_UI) && !box.contains(el!) && shown(box)).pop();
    const sameVerb = verb ? new RegExp(`\\b${verb}\\b`, "i") : null;
    const yes = dialog && [...dialog.querySelectorAll("button")].find(button => shown(button)
      && ((sameVerb && sameVerb.test(labelOf(button))) || CONFIRM_WORDS.test(labelOf(button))));
    if (yes) press(yes as HTMLElement);
  } else return { error: "Use click, fill or choose.", retry_safe: true };
  await settle();
  return { done: `${action} "${label}" (approved by the owner)`, ...readFileyScreen() };
}
