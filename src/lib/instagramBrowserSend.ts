import { desktopBrowserCommand, desktopBrowserSupported, type DesktopBrowserResult } from "./desktopBrowser";

/** `[n] role "name"` lines of a browser read: the number of the first control that matches. */
export function findControl(page: string, role: RegExp, name: RegExp): number {
  for (const line of page.split("\n")) {
    const match = /^\[(\d+)\] (\S+) "(.*?)"/.exec(line);
    if (match && role.test(match[2]) && name.test(match[3])) return Number(match[1]);
  }
  return 0;
}

/** How often the text shows on the page outside input fields: a typed draft is not a sent message. */
const times = (page: string, text: string) =>
  page.split("\n").filter(line => !/^\[\d+\] textbox /.test(line)).join("\n").split(text).length - 1;

/** Instagram's API refuses a DM more than 24 hours after the person's last message;
 *  instagram.com has no such window. Sends ONE already-approved DM through the owner's
 *  own sign-in in Filey's browser, reading the page as text (no vision model). Never
 *  retries a send whose result it could not see. */
export async function sendInstagramDmInBrowser(
  username: string, text: string, account?: string, signal?: AbortSignal,
): Promise<{ ok: boolean; message: string }> {
  const stop = (message: string) => ({ ok: false, message });
  if (!desktopBrowserSupported())
    return stop("Instagram only allows API replies within 24 hours of their last message. Open Filey on Windows to send it from instagram.com instead.");
  const handle = username.replace(/^@/, "").trim();
  if (!/^[a-z0-9._]{1,30}$/i.test(handle)) return stop("Use the person's Instagram username.");
  const run = (args: Record<string, unknown>) => desktopBrowserCommand(args, signal);
  const settle = async (tab: string, result?: DesktopBrowserResult) => {
    for (let i = 0; i < 12; i++) {
      if (result && !result.loading && result.page) return result.page;
      if (i) await run({ action: "wait", tab_id: tab, ms: 1000 });
      result = await run({ action: "read", tab_id: tab });
    }
    return result?.page ?? "";
  };

  const opened = await run({ action: "open", url: `https://www.instagram.com/${handle}/` });
  const tab = opened.tab?.id;
  if (!tab) return stop("Filey's browser did not open Instagram. Nothing was sent.");
  let page = await settle(tab);
  const login = (p: string) => findControl(p, /^(textbox|button)$/, /^(Phone number, username, or email|Log in)$/i) > 0;
  if (login(page))
    return stop(`Sign in to Instagram${account ? ` as @${account}` : ""} in Filey's browser panel once, then ask again. Nothing was sent.`);
  const message = findControl(page, /^(button|link)$/, /^Message$/i);
  if (!message) return stop(`Instagram did not show a Message button on @${handle}'s profile. Nothing was sent.`);

  page = await settle(tab, await run({ action: "click", tab_id: tab, element: message }));
  // The first visit to the inbox can ask about notifications; that prompt is harmless to close.
  const notNow = findControl(page, /^button$/, /^Not Now$/i);
  if (notNow) page = await settle(tab, await run({ action: "click", tab_id: tab, element: notNow }));
  let box = findControl(page, /^textbox$/, /^Message/i);
  for (let i = 0; !box && i < 5; i++) {
    page = await settle(tab, await run({ action: "wait", tab_id: tab, ms: 1000 }));
    box = findControl(page, /^textbox$/, /^Message/i);
  }
  if (!box) return stop(`The chat with @${handle} did not open on instagram.com. Nothing was sent.`);
  // The inbox header names the signed-in account: never send from a different one.
  if (account && !page.slice(0, 4000).toLowerCase().includes(account.toLowerCase()))
    return stop(`Filey's browser is signed in to a different Instagram account. Sign in as @${account} there, then ask again. Nothing was sent.`);

  // The page reads whitespace-collapsed and long names cut short: match on the start.
  const probe = text.replace(/\s+/g, " ").trim().slice(0, 60);
  const before = times(page, probe);
  page = await settle(tab, await run({ action: "type", tab_id: tab, element: box, text }));
  box = findControl(page, /^textbox$/, /^Message/i);
  if (!box) return stop("The message box closed before sending. Nothing was sent.");
  page = await settle(tab, await run({ action: "press", tab_id: tab, key: "Enter" }));
  // From here a second attempt could send twice: report, never retry.
  for (let i = 0; i < 4 && times(page, probe) <= before; i++)
    page = await settle(tab, await run({ action: "wait", tab_id: tab, ms: 1000 }));
  if (/couldn.t send|failed to send|not sent/i.test(page))
    return stop(`Instagram says the message to @${handle} did not send. Check the chat in Filey's browser before trying again.`);
  const draft = page.split("\n").find(line => /^\[\d+\] textbox "Message/i.test(line));
  if (times(page, probe) <= before || draft?.includes(`= "${probe}`))
    return stop(`I pressed send but could not see the message in the chat with @${handle}. Check Filey's browser before trying again.`);
  return { ok: true, message: `Sent from instagram.com in Filey's browser (Instagram's API only allows replies within 24 hours of their last message).` };
}
