// Instagram API with Unified Login — OAuth start + callback. New Meta apps can no longer use
// Business Login for Instagram: the person logs in with Instagram OR Facebook through Facebook
// Login for Business with our configuration (IG_CONFIG_ID), and we get one Business Integration
// System User token covering every Instagram account they shared. All calls go to
// graph.facebook.com with the Instagram account ID in the path.
//
// Public by necessity: Meta and the user's browser both land here without a
// Supabase JWT. Trust comes from the `state` row written by the start action
// and from Meta's own signed code exchange; nothing is accepted from the URL
// except `state`, `code` and Meta's `error` field.
//
//   supabase functions deploy instagram-auth --no-verify-jwt
//
// Secrets:
//   IG_APP_ID        the Meta app ID (not an "Instagram app ID")
//   IG_APP_SECRET    Meta app secret — REQUIRED; also used to verify webhooks
//   IG_CONFIG_ID     the Facebook Login for Business configuration (Use cases → Instagram API →
//                    API setup with Unified login); not a secret
//   IG_FUNCTION_BASE optional override, defaults to <project>.functions.supabase.co
//
// Register this exact redirect_uri in the Meta app:
//   https://<project>.functions.supabase.co/instagram-auth?action=callback

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GRAPH_VERSION = Deno.env.get("IG_GRAPH_VERSION") ?? "v27.0";
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
/** Events instagram-webhook handles; story replies and mentions arrive as messages. */
const WEBHOOK_FIELDS = "comments,live_comments,messages,messaging_postbacks";

const html = (title: string, heading: string, body: string, ok: boolean) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #faf9f7; color: #1c1917; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
  main { max-width: 30rem; background: #fff; border: 1px solid #e7e5e4; border-radius: 16px;
         padding: 28px 26px; box-shadow: 0 12px 40px rgba(0,0,0,.06); }
  .mark { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center;
          background: ${ok ? "#ecfdf5" : "#fef2f2"}; color: ${ok ? "#047857" : "#b91c1c"};
          font-size: 22px; font-weight: 700; margin-bottom: 14px; }
  h1 { font-size: 17px; margin: 0 0 8px; }
  p { margin: 0; color: #57534e; }
  a { color: #0369a1; }
  code { background: #f5f5f4; border-radius: 6px; padding: 1px 5px; font-size: 12px; }
</style></head><body><main>
<div class="mark">${ok ? "&check;" : "!"}</div><h1>${escapeHtml(heading)}</h1><p>${body}</p>
</main></body></html>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );

const env = (name: string): string => (Deno.env.get(name) ?? "").trim();

const functionBase = (): string => {
  const override = env("IG_FUNCTION_BASE");
  if (override) return override.replace(/\/$/, "");
  // <ref>.supabase.co → <ref>.functions.supabase.co
  return env("SUPABASE_URL").replace(".supabase.co", ".functions.supabase.co").replace(/\/$/, "");
};

Deno.serve(async (req) => {
  if (req.method !== "GET") return new Response("method", { status: 405 });
  const url = new URL(req.url);
  const appId = env("IG_APP_ID");
  const appSecret = env("IG_APP_SECRET");
  const configId = env("IG_CONFIG_ID");
  if (!appId || !appSecret || !configId)
    return html("Not configured", "Instagram isn't configured yet",
      "The Filey server is missing the Instagram app credentials. Ask the Filey administrator to set <code>IG_APP_ID</code>, <code>IG_APP_SECRET</code> and <code>IG_CONFIG_ID</code>, or use Settings → Integrations to report it.",
      false);

  const redirectUri = `${functionBase()}/instagram-auth?action=callback`;
  const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  if (url.searchParams.get("action") === "start") {
    const state = url.searchParams.get("state") ?? "";
    const { data } = await supa
      .from("ig_oauth_states")
      .select("state")
      .eq("state", state)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (!data)
      return html("Link expired", "That connect link expired",
        "It only works for 15 minutes. Go back to Filey and press <strong>Connect Instagram</strong> again.", false);
    const authorize = new URL("https://www.facebook.com/dialog/oauth");
    authorize.searchParams.set("client_id", appId);
    authorize.searchParams.set("config_id", configId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("override_default_response_type", "true");
    // Always offer both doors: log in with Instagram or with Facebook.
    authorize.searchParams.set("prompt", "login");
    authorize.searchParams.set("state", state);
    return Response.redirect(authorize.toString(), 302);
  }

  if (url.searchParams.get("action") === "callback") {
    // Meta shows "User cancelled" in the URL; don't touch the DB for that.
    const metaError = url.searchParams.get("error");
    if (metaError)
      return html("Connection cancelled", "Connection cancelled",
        "You didn't approve access, so nothing was connected. You can try again from Filey any time.", false);

    const state = (url.searchParams.get("state") ?? "").trim();
    const code = (url.searchParams.get("code") ?? "").trim();
    const { data: stateRow } = await supa
      .from("ig_oauth_states")
      .select("state, org_id, user_id")
      .eq("state", state)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (!stateRow)
      return html("Link expired", "That connect link expired",
        "Go back to Filey and press <strong>Connect Instagram</strong> again.", false);

    // Code → Business Integration System User token (server to server, Meta app secret).
    const tokenUrl = new URL(`${GRAPH}/oauth/access_token`);
    tokenUrl.searchParams.set("client_id", appId);
    tokenUrl.searchParams.set("client_secret", appSecret);
    tokenUrl.searchParams.set("redirect_uri", redirectUri);
    tokenUrl.searchParams.set("code", code);
    const tokenRes = await fetch(tokenUrl, { redirect: "error" });
    const tokenBody = await tokenRes.json().catch(() => null) as Record<string, unknown> | null;
    const token = typeof tokenBody?.access_token === "string" ? tokenBody.access_token : "";
    if (!tokenRes.ok || !token)
      return html("Connection failed", "Meta didn't approve the connection",
        "The authorization code was refused. Press <strong>Connect Instagram</strong> in Filey and try again.", false);
    // The configuration's tokens never expire unless Meta says otherwise.
    const expiresIn = Number(tokenBody?.expires_in) || 0;
    const expiresAt = expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

    // With this token /me is the business's system user: the accounts they shared are listed here.
    const accountsRes = await fetch(
      `${GRAPH}/me/assigned_instagram_accounts?fields=id,username&access_token=${encodeURIComponent(token)}`,
      { redirect: "error" }
    );
    const accountsBody = await accountsRes.json().catch(() => null) as { data?: Record<string, unknown>[] } | null;
    const accounts = (accountsBody?.data ?? [])
      .map((row) => ({ id: String(row.id ?? ""), username: typeof row.username === "string" ? row.username : "" }))
      .filter((row) => /^\d{5,30}$/.test(row.id));
    await supa.from("ig_oauth_states").delete().eq("state", state); // single-use either way
    if (!accountsRes.ok || !accounts.length)
      return html("Connection failed", "No Instagram account was shared",
        "Meta accepted the login, but no Instagram account came with it. Connect again and pick your Instagram <strong>professional</strong> account (Business or Creator) when Meta asks which assets to share.", false);

    const linked: string[] = [];
    const deaf: string[] = [];
    for (const account of accounts) {
      const { error: upsertError } = await supa.from("ig_connections").upsert(
        {
          org_id: stateRow.org_id,
          ig_user_id: account.id,
          ig_username: account.username,
          account_type: "UNIFIED",
          access_token: token,
          token_expires_at: expiresAt,
          connected_by: stateRow.user_id,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "ig_user_id" }
      );
      if (upsertError) continue;
      linked.push(account.username || account.id);
      // Without this Meta delivers no webhooks for the account: comments, DMs and button taps
      // would never reach instagram-webhook.
      const subRes = await fetch(
        `${GRAPH}/${account.id}/subscribed_apps?subscribed_fields=${WEBHOOK_FIELDS}&access_token=${encodeURIComponent(token)}`,
        { method: "POST", redirect: "error" }
      );
      const subBody = await subRes.json().catch(() => null) as Record<string, unknown> | null;
      if (!subRes.ok || subBody?.success !== true) deaf.push(account.username || account.id);
    }
    const username = linked.join(", @");
    if (!linked.length)
      return html("Connection failed", "Couldn't save the connection",
        "The database refused the row. Try again, or ask the Filey administrator to check <code>ig_connections</code>.", false);
    if (deaf.length)
      return html("Almost connected", "Instagram is linked, but not listening yet",
        `<strong>@${escapeHtml(deaf.join(", @"))}</strong> was saved, but Instagram refused to send its comments and messages to Filey. Press <strong>Connect Instagram</strong> again in Filey.`, false);

    return html("Instagram connected", "Instagram is connected",
      `<strong>@${escapeHtml(username)}</strong> is linked to Filey. Return to Filey — the Instagram DM tab will refresh by itself in a few seconds.`,
      true);
  }

  return new Response("not found", { status: 404 });
});
