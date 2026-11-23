// Integrations proxy — Composio and Zernio on FILEY's keys.
//
// Why a proxy at all: a platform API key cannot ship inside the desktop app.
// The binary is on the customer's machine, so anything baked into it can be
// read out of it, and then it is our Composio bill and our Zernio credits being
// spent by whoever extracted it. The key stays here, as a Supabase secret, and
// the app calls this function with the user's own session — the same shape as
// send-email and RESEND_API_KEY.
//
// Isolation: Composio identifies a customer's connected accounts by user_id, so
// every call passes the caller's Supabase user id. One platform key, one entity
// per customer, and nobody can reach anyone else's Gmail by asking nicely.
//
// Bring-your-own-key still works and bypasses this entirely (see lib/composio,
// lib/zernio) — that path is for offline installs and self-hosters.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { mfaAllowed, MFA_REQUIRED } from "../_shared/mfa.ts";
import { connectionSummary, integrationAllowed, integrationEntity } from "../_shared/integration-access.ts";
import { cachedCatalog } from "../_shared/catalog-cache.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { BillingRequestError, readBillingBody } from "../_shared/billing-request.ts";
import { composioAuthConfig, composioConnectLink, composioIdentifier, createdComposioAuthConfig } from "../_shared/composio-connect.ts";

const COMPOSIO_BASE = "https://backend.composio.dev/api/v3";
const ZERNIO_BASE = "https://zernio.com/api/v1";

// Actions that cost real money get a daily ceiling per user. Reads are free.
// A social post is a public, permanent artefact and a tool execution can send
// email or move data — the free tier gets enough to evaluate the product, not
// enough to run a spam operation on our account.
const FREE_DAILY_ACTIONS = 25;
const PAID_DAILY_ACTIONS = 2000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

/** Actions that spend money or leave something behind. */
const BILLABLE = new Set([
  "composio_execute",
  "composio_connect",
  "composio_trigger_enable",
  "zernio_create_post",
  "zernio_delete_post",
]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let requestBody: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(await readBillingBody(req, 1_048_576));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    requestBody = value as Record<string, unknown>;
  } catch (error) {
    return error instanceof BillingRequestError
      ? json({ error: "Integration requests must be no larger than 1 MiB." }, 413)
      : json({ error: "Invalid JSON integration request." }, 400);
  }
  try {
    const { provider, action, payload, expected_org_id } = requestBody;
    if (typeof action !== "string" || !/^[a-z_]{1,64}$/.test(action))
      return json({ error: "Choose a valid integration action." }, 400);
    if (payload != null && (typeof payload !== "object" || Array.isArray(payload)))
      return json({ error: "Integration arguments must be an object." }, 400);
    const argumentsBody = (payload ?? {}) as Record<string, unknown>;
    const op = `${provider}_${action}`;

    if (typeof provider !== "string" || !["composio", "zernio"].includes(provider)) return json({ error: "Unknown integration provider" }, 400);
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ error: "Sign in to use integrations." }, 401);
    const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: auth, error: authError } = await supa.auth.getUser(jwt);
    if (authError || !auth.user) return json({ error: "Session expired. Sign in again." }, 401);
    if (!mfaAllowed(auth.user, jwt)) return json(MFA_REQUIRED, 403);
    // Older clients omit intent. Updated clients bind the workspace reviewed
    // before dispatch; a cross-tab switch must never retarget a mutation.
    if (expected_org_id !== undefined &&
      (typeof expected_org_id !== "string" || !expected_org_id || expected_org_id.length > 200))
      return json({ error: "Workspace changed. Reopen Integrations before continuing." }, 409);
    const userId = auth.user.id;
    const { data: profile, error: profileError } = await supa.from("profiles").select("org_id").eq("id",userId).maybeSingle();
    if (profileError || !profile?.org_id) return json({error:"Workspace access could not be verified."},403);
    if (expected_org_id !== undefined && expected_org_id !== profile.org_id)
      return json({ error: "Workspace changed. Reopen Integrations before continuing." }, 409);
    const { data: member, error: memberError } = await supa.from("org_members").select("role,modules").eq("org_id",profile.org_id).eq("user_id",userId).maybeSingle();
    if (memberError || !integrationAllowed(member,provider)) return json({error:"Your role does not have access to this integration."},403);
    const entity = await integrationEntity(profile.org_id,userId);

    // A cloud user can bring their own key (integration_keys, service-role
    // readable only). When they have, this call spends their credits, not
    // ours — so it skips the platform's daily ceiling entirely, the same way
    // the desktop's own-key path bypasses this function altogether.
    const { data: ownRow, error: keyError } = await supa
      .from("integration_keys")
      .select("api_key")
      .eq("user_id", userId)
      .eq("provider", provider)
      .maybeSingle();
    if (keyError) return json({ error: "Could not load your integration settings. Please try again." }, 503);
    const ownKey = (ownRow?.api_key as string | undefined)?.trim() || "";

    if (action === "status" && !argumentsBody.connected_account_id) return json({
      configured: !!ownKey || !!Deno.env.get(provider === "composio" ? "COMPOSIO_API_KEY" : "ZERNIO_API_KEY"),
    });
    if (BILLABLE.has(op) && !ownKey) {
      // Same tier resolution as send-email: the org's plan decides the ceiling.
      let paid = false;
      const licensees = [userId];
      const orgId = profile.org_id as string;
      if (orgId && orgId !== "default") {
        const { data: org } = await supa
          .from("organizations")
          .select("plan, plan_status, owner_id")
          .eq("id", orgId)
          .maybeSingle();
        const plan = org?.plan as string | undefined;
        const status = org?.plan_status as string | undefined;
        paid =
          !!plan &&
          plan !== "free" &&
          (status === "active" || status === "trialing" || status === "past_due");
        if (typeof org?.owner_id === "string" && org.owner_id !== userId) licensees.push(org.owner_id);
      }
      // Freedom is a one-time licence, not an org plan. It counts as paid for
      // its buyer and, as with cloud access (filey_org_owner_licensed), for
      // everyone in the buyer's workspace. A failed read leaves the free ceiling.
      if (!paid) {
        const { data: licence } = await supa
          .from("licenses")
          .select("id")
          .in("user_id", licensees)
          .eq("status", "active")
          .limit(1)
          .maybeSingle();
        paid = !!licence;
      }
      const limit = paid ? PAID_DAILY_ACTIONS : FREE_DAILY_ACTIONS;
      // Reserve before the provider call. Counting past audit rows lets
      // simultaneous calls overspend and fails open when that read fails.
      if (!await rateLimit(supa, userId, "integration_action", limit, 86400))
        return json(
          {
            error: `Daily integration limit reached (${limit}/day).${
              paid ? "" : " Upgrade your plan for more."
            }`,
          },
          429
        );
    }

    const result =
      provider === "composio" && APP_EVENT_ACTIONS.has(action)
        ? await appEvents(action, argumentsBody, { supa, userId, orgId: profile.org_id as string, entity, ownKey })
        : provider === "composio"
        ? await composio(action, argumentsBody, entity, ownKey)
        : provider === "zernio"
          ? await zernio(action, argumentsBody, ownKey)
          : { status: 400, body: { error: "Unknown integration provider" } };

    if (BILLABLE.has(op) && !ownKey && result.status < 400) {
      await supa.from("audit_log").insert({
        user_id: userId,
        actor: "user",
        action: "integration_action",
        entity: op,
        details: null,
      });
    }
    return json(result.body, result.status);
  } catch {
    return json({ error: "Integrations are temporarily unavailable. Check whether your action completed before trying again." }, 500);
  }
});

interface Result {
  status: number;
  body: unknown;
}

async function callJson(
  url: string,
  init: RequestInit,
  missing: string
): Promise<Result> {
  const res = await fetch(url, { ...init, redirect: "error" });
  if (!res.ok)
    return {
      status: res.status,
      body: { error: missing },
    };
  const body = await res.json().catch(() => ({}));
  return { status: 200, body };
}

async function composio(
  action: string,
  payload: Record<string, unknown>,
  userId: string,
  ownKey = ""
): Promise<Result> {
  const key = ownKey || Deno.env.get("COMPOSIO_API_KEY");
  if (!key)
    return { status: 503, body: { error: "Integrations aren't configured yet." } };
  const headers = { "x-api-key": key, "Content-Type": "application/json" };

  if (action === "list") {
    const cursor = typeof payload.cursor === "string" ? payload.cursor : "";
    const result = await callJson(
      // Scoped to the caller: without user_id this would return every
      // customer's connections on the platform account.
      `${COMPOSIO_BASE}/connected_accounts?limit=100&user_ids=${encodeURIComponent(userId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      { headers },
      "Could not list connections"
    );
    if (result.status >= 400) return result;
    const body = result.body as {items?:Record<string,unknown>[];next_cursor?:string};
    if (!Array.isArray(body.items)) return {status:502,body:{error:"Invalid connection list."}};
    try { return {status:200,body:{items:body.items.map(account => connectionSummary(account,userId)),next_cursor:body.next_cursor}}; }
    catch { return {status:403,body:{error:"Connection ownership could not be verified."}}; }
  }

  if (action === "status") {
    const id = String(payload.connected_account_id ?? "");
    if (!id) return { status: 400, body: { error: "connected_account_id required" } };
    const result = await callJson(
      `${COMPOSIO_BASE}/connected_accounts/${encodeURIComponent(id)}`,
      { headers },
      "Could not read connection status"
    );
    if (result.status >= 400) return result;
    try { return {status:200,body:connectionSummary(result.body as Record<string,unknown>,userId)}; }
    catch { return {status:403,body:{error:"Connection belongs to a different workspace."}}; }
  }

  if (action === "connect") {
    const toolkit = typeof payload.toolkit === "string" ? payload.toolkit.toLowerCase() : "";
    if (!composioIdentifier(toolkit)) return { status: 400, body: { error: "Choose a valid app to connect." } };
    // Re-use an enabled auth config for this toolkit, creating a managed one
    // the first time a customer asks for it.
    const found = await callJson(
      `${COMPOSIO_BASE}/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}&limit=1`,
      { headers },
      "Could not read auth configs"
    );
    if (found.status >= 400) return found;
    let acId: string | null;
    try { acId = composioAuthConfig(found.body, toolkit); }
    catch { return { status: 502, body: { error: "Could not verify the app authorization configuration." } }; }
    if (!acId) {
      const made = await callJson(
        `${COMPOSIO_BASE}/auth_configs`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            toolkit: { slug: toolkit },
            auth_config: { type: "use_composio_managed_auth" },
          }),
        },
        "Could not create an auth config"
      );
      if (made.status >= 400) return made;
      try { acId = createdComposioAuthConfig(made.body, toolkit); }
      catch { return { status: 502, body: { error: "Could not verify the app authorization configuration." } }; }
    }
    if (!acId) return { status: 502, body: { error: "No auth config for that app" } };
    const linked = await callJson(
      `${COMPOSIO_BASE}/connected_accounts/link`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ auth_config_id: acId, user_id: userId }),
      },
      "Could not start the connection"
    );
    if (linked.status >= 400) return linked;
    try { return { status: 200, body: composioConnectLink(linked.body) }; }
    catch { return { status: 502, body: { error: "Could not verify the app sign-in link. Try connecting again." } }; }
  }

  if (action === "execute") {
    const tool = String(payload.tool_slug ?? "");
    if (!tool) return { status: 400, body: { error: "tool_slug required" } };
    return callJson(
      `${COMPOSIO_BASE}/tools/execute/${encodeURIComponent(tool)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          arguments: payload.arguments ?? {},
          user_id: userId,
        }),
      },
      "The app rejected that action"
    );
  }

  if (action === "toolkits") {
    // The full catalogue, so a customer can connect the app they actually use
    // rather than only the ones we thought to list.
    const q = String(payload.query ?? "").trim();
    const n = Number(payload.limit ?? 20);
    if (q.length > 200 || !Number.isInteger(n) || n < 1 || n > 100)
      return { status: 400, body: { error: "Use a search under 201 characters and a limit from 1 to 100." } };
    const url = `${COMPOSIO_BASE}/toolkits?limit=${n}${q ? `&search=${encodeURIComponent(q)}` : ""}`;
    return cachedCatalog(url, key, () => callJson(url, { headers }, "Could not search apps"));
  }

  if (action === "tools") {
    // What can this customer actually do right now — the tools belonging to the
    // apps they have connected.
    const toolkits = String(payload.toolkits ?? "");
    const n = Number(payload.limit ?? 40);
    if (toolkits.length > 500 || !Number.isInteger(n) || n < 1 || n > 100)
      return { status: 400, body: { error: "Invalid toolkit filter or limit (1–100)." } };
    const q = toolkits ? `&toolkit_slug=${encodeURIComponent(toolkits)}` : "";
    const url = `${COMPOSIO_BASE}/tools?limit=${n}${q}`;
    return cachedCatalog(url, key, () => callJson(url, { headers }, "Could not list tools"));
  }

  return { status: 400, body: { error: "Unknown Composio action" } };
}

// ---------------------------------------------------------------------------
// Live app events (Composio triggers). Composio delivers each event to the
// `composio-webhook` function; app_triggers records who turned which one on,
// which is how that function knows whose event it is.
// ---------------------------------------------------------------------------

/** Triggers are documented on v3.1; v3 is frozen. The rest of this file still uses v3. */
const COMPOSIO_TRIGGERS_BASE = "https://backend.composio.dev/api/v3.1";
const APP_EVENT_ACTIONS = new Set(["trigger_types", "trigger_enable", "trigger_disable", "trigger_list", "events"]);
/** Per person: enough for every app they use, not enough to flood the project. */
const MAX_TRIGGERS_PER_USER = 25;

interface AppEventContext {
  // deno-lint-ignore no-explicit-any
  supa: any;
  userId: string;
  orgId: string;
  entity: string;
  ownKey: string;
}

const triggerSlug = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z0-9_]{1,120}$/.test(value) ? value.toUpperCase() : "";

async function appEvents(action: string, payload: Record<string, unknown>, ctx: AppEventContext): Promise<Result> {
  const { supa, userId, orgId, entity } = ctx;

  if (action === "trigger_list") {
    const { data, error } = await supa.from("app_triggers")
      .select("id,toolkit,trigger_slug,connected_account_id,config,created_at")
      .eq("org_id", orgId).eq("user_id", userId).order("created_at", { ascending: false });
    if (error) return { status: 503, body: { error: "Could not load your app events. Try again." } };
    return { status: 200, body: { items: data ?? [] } };
  }

  if (action === "events") {
    const since = Number(payload.since ?? 0);
    const limit = Number(payload.limit ?? 50);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
      return { status: 400, body: { error: "Use a whole-number position and a limit from 1 to 100." } };
    let query = supa.from("app_events").select("id,toolkit,trigger_slug,data,received_at")
      .eq("org_id", orgId).eq("user_id", userId).gt("id", since);
    if (typeof payload.toolkit === "string" && composioIdentifier(payload.toolkit)) query = query.eq("toolkit", payload.toolkit.toLowerCase());
    const { data, error } = await query.order("id", { ascending: false }).limit(limit);
    if (error) return { status: 503, body: { error: "Could not load app events. Try again." } };
    return { status: 200, body: { items: data ?? [] } };
  }

  // Events are delivered to Filey's Composio project. A customer's own key is a
  // different project, whose deliveries would never reach this webhook.
  if (ctx.ownKey)
    return { status: 409, body: { error: "Live app events run on Filey's Composio connection. Remove your own Composio key in Integrations to use them." } };
  const key = Deno.env.get("COMPOSIO_API_KEY");
  if (!key) return { status: 503, body: { error: "Integrations aren't configured yet." } };
  const headers = { "x-api-key": key, "Content-Type": "application/json" };

  if (action === "trigger_types") {
    const toolkit = typeof payload.toolkit === "string" ? payload.toolkit.toLowerCase() : "";
    if (!composioIdentifier(toolkit)) return { status: 400, body: { error: "Choose a valid app." } };
    const url = `${COMPOSIO_TRIGGERS_BASE}/triggers_types?toolkit_slugs=${encodeURIComponent(toolkit)}&limit=50`;
    const found = await cachedCatalog(url, key, () => callJson(url, { headers }, "Could not list this app's events"));
    if (found.status >= 400) return found;
    const items = ((found.body as { items?: Record<string, unknown>[] }).items ?? []).map((item) => ({
      slug: item.slug, name: item.name, description: item.description, instructions: item.instructions, config: item.config ?? {},
    }));
    return { status: 200, body: { items } };
  }

  if (action === "trigger_enable") {
    const slug = triggerSlug(payload.slug);
    const accountId = String(payload.connected_account_id ?? "");
    const config = payload.config ?? {};
    if (!slug || !composioIdentifier(accountId)) return { status: 400, body: { error: "Choose an event and a connected app." } };
    if (typeof config !== "object" || Array.isArray(config) || JSON.stringify(config).length > 8_000)
      return { status: 400, body: { error: "The event settings are not valid." } };
    // The connected account must be this person's, in this workspace, and signed in.
    const account = await callJson(`${COMPOSIO_BASE}/connected_accounts/${encodeURIComponent(accountId)}`, { headers }, "Could not read that connection");
    if (account.status >= 400) return account;
    let summary: { status?: unknown; toolkit?: { slug?: string } };
    try { summary = connectionSummary(account.body as Record<string, unknown>, entity); }
    catch { return { status: 403, body: { error: "That connection belongs to a different workspace." } }; }
    if (String(summary.status ?? "").toUpperCase() !== "ACTIVE") return { status: 409, body: { error: "Connect the app again before turning on its events." } };
    const toolkit = String(summary.toolkit?.slug ?? "").toLowerCase();
    if (!composioIdentifier(toolkit)) return { status: 502, body: { error: "Could not tell which app this connection is." } };
    const { count, error: countError } = await supa.from("app_triggers").select("id", { count: "exact", head: true })
      .eq("org_id", orgId).eq("user_id", userId);
    if (countError) return { status: 503, body: { error: "Could not check your app events. Try again." } };
    if ((count ?? 0) >= MAX_TRIGGERS_PER_USER) return { status: 409, body: { error: `You have ${MAX_TRIGGERS_PER_USER} app events on. Turn one off first.` } };

    const made = await callJson(`${COMPOSIO_TRIGGERS_BASE}/trigger_instances/${encodeURIComponent(slug)}/upsert`, {
      method: "POST", headers, body: JSON.stringify({ user_id: entity, connected_account_id: accountId, trigger_config: config }),
    }, "The app did not accept that event. Check its settings.");
    if (made.status >= 400) return made;
    const triggerId = (made.body as { trigger_id?: unknown }).trigger_id;
    if (typeof triggerId !== "string" || !composioIdentifier(triggerId)) return { status: 502, body: { error: "The app returned an invalid event id." } };
    const { error } = await supa.from("app_triggers").upsert({
      id: triggerId, org_id: orgId, user_id: userId, entity, toolkit, trigger_slug: slug, connected_account_id: accountId, config,
    }, { onConflict: "id" });
    if (error) {
      // Unrecorded, its events could never be matched to an owner: take it back down.
      await fetch(`${COMPOSIO_TRIGGERS_BASE}/trigger_instances/manage/${encodeURIComponent(triggerId)}`, { method: "DELETE", headers, redirect: "error" }).catch(() => {});
      return { status: 503, body: { error: "Could not save the event. Nothing was turned on; try again." } };
    }
    return { status: 200, body: { trigger_id: triggerId, toolkit, slug } };
  }

  if (action === "trigger_disable") {
    const triggerId = String(payload.trigger_id ?? "");
    if (!composioIdentifier(triggerId)) return { status: 400, body: { error: "Choose an event to turn off." } };
    const { data: row, error } = await supa.from("app_triggers").select("id").eq("id", triggerId)
      .eq("org_id", orgId).eq("user_id", userId).maybeSingle();
    if (error) return { status: 503, body: { error: "Could not check that event. Try again." } };
    if (!row) return { status: 404, body: { error: "That event is not on." } };
    const gone = await callJson(`${COMPOSIO_TRIGGERS_BASE}/trigger_instances/manage/${encodeURIComponent(triggerId)}`,
      { method: "DELETE", headers }, "The app did not turn that event off. Try again.");
    if (gone.status >= 400 && gone.status !== 404) return gone;
    const { error: deleteError } = await supa.from("app_triggers").delete().eq("id", triggerId).eq("org_id", orgId).eq("user_id", userId);
    if (deleteError) return { status: 503, body: { error: "The event is off, but Filey could not update its list. Refresh to check." } };
    return { status: 200, body: { ok: true } };
  }

  return { status: 400, body: { error: "Unknown app event action" } };
}

/**
 * Zernio, scoped to the caller.
 *
 * SECURITY — why the platform key is refused here.
 *
 * Composio calls carry `user_id` on every request (see above), so one shared
 * platform key still yields per-user results. Zernio has no such parameter on
 * this path: the unit of isolation is a *profile*, and the platform key is a
 * single Zernio account holding every Filey user who connected through it. So
 * `/accounts`, `/profiles` and `/posts` under that key returned the whole
 * shared account — one tenant listing another's connected handles, posting from
 * them, and `delete_post` removing another tenant's published post.
 *
 * The client does know its profile (`ZernioConfig.profileId`), and the BYOK path
 * passes it — `listAccounts()` in src/lib/zernio.ts sends `/accounts?profileId=`.
 * But it is client-supplied, so forwarding it here would be an access control
 * the caller chooses for itself: anyone can send someone else's profile id.
 * A real fix needs a server-side user → profile mapping that this function
 * looks up. Until that exists, the shared key cannot serve account-scoped
 * calls at all.
 *
 * Bring-your-own-key is unaffected: an own key IS the tenant boundary.
 */
async function zernio(
  action: string,
  payload: Record<string, unknown>,
  ownKey = ""
): Promise<Result> {
  if (!ownKey)
    return {
      status: 503,
      body: {
        error:
          "Social publishing needs your own Zernio API key — add it in Settings → Integrations. " +
          "The shared key cannot keep one business's accounts separate from another's, so it is not used here.",
      },
    };
  const key = ownKey;
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  const get = (path: string, missing: string) =>
    callJson(`${ZERNIO_BASE}${path}`, { headers }, missing);

  if (action === "accounts") return get("/accounts", "Could not list accounts");
  if (action === "profiles") return get("/profiles", "Could not list profiles");
  if (action === "posts")
    return get(`/posts?limit=${Number(payload.limit ?? 20)}`, "Could not list posts");
  if (action === "usage") return get("/usage", "Could not read usage");
  if (action === "create_post")
    return callJson(
      `${ZERNIO_BASE}/posts`,
      { method: "POST", headers, body: JSON.stringify(payload.input ?? {}) },
      "The post was rejected"
    );
  if (action === "delete_post") {
    const id = String(payload.post_id ?? "");
    if (!id) return { status: 400, body: { error: "post_id required" } };
    const res = await fetch(`${ZERNIO_BASE}/posts/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers,
      redirect: "error",
    });
    return res.ok
      ? { status: 200, body: { ok: true } }
      : { status: res.status, body: { error: "Could not delete that post" } };
  }
  return { status: 400, body: { error: "Unknown Zernio action" } };
}
