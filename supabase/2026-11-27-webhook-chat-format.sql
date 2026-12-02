-- ============================================================================
--  Webhook chat format (2026-11-27)
--
--  An endpoint can now receive a plain sentence in the shape Slack, Microsoft
--  Teams, Discord or Google Chat expect ("Invoice INV-0042 for Acme LLC is now
--  paid.") instead of Filey's JSON record. Updates carry the previous status so
--  the sentence can say what changed. Supersedes the event and dispatch
--  functions from 2026-11-27-outgoing-webhooks.sql.
--  Idempotent: safe to re-run.
-- ============================================================================

alter table public.webhook_endpoints add column if not exists format text not null default 'json';
alter table public.webhook_endpoints drop constraint if exists webhook_format_known;
alter table public.webhook_endpoints add constraint webhook_format_known
  check (format in ('json', 'slack', 'teams', 'discord', 'google_chat'));
grant insert (format), update (format) on public.webhook_endpoints to authenticated;

create or replace function public.filey_webhook_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_event text; v_row jsonb;
begin
  -- Workspaces without webhooks pay one index probe, not a row copy.
  if not exists (select 1 from public.webhook_endpoints e where e.org_id = new.org_id::text and e.active) then
    return null;
  end if;
  v_row := to_jsonb(new);
  -- Every save bumps both of these, so on their own they are not a change worth posting.
  if tg_op = 'UPDATE' and (to_jsonb(old) - '{updated_at,sync_revision}'::text[]) = (v_row - '{updated_at,sync_revision}'::text[]) then return null; end if;
  v_event := case tg_table_name
    when 'invoice_docs' then case tg_op when 'INSERT' then 'invoice.created' else 'invoice.updated' end
    when 'crm_customers' then case tg_op when 'INSERT' then 'customer.created' else 'customer.updated' end
    when 'payment_receipts' then 'payment.received'
    when 'orders' then 'order.created' end;
  insert into filey_private.webhook_outbox (endpoint_id, event, payload)
  select e.id, v_event, jsonb_build_object('id', gen_random_uuid(), 'event', v_event,
           'created_at', now(), 'data', filey_private.webhook_data(v_row),
           'previous', case when tg_op = 'UPDATE' then jsonb_build_object('status', to_jsonb(old) ->> 'status') end)
  from public.webhook_endpoints e
  where e.org_id = new.org_id::text and e.active and v_event = any(e.events);
  return null;
end $$;

-- One sentence per event, written the way a colleague would say it.
create or replace function filey_private.webhook_text(p_event text, p jsonb) returns text
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
declare
  d jsonb := coalesce(p -> 'data', '{}'::jsonb);
  -- Names come from user data: no <...> so they can never become @channel-style mentions.
  who text := coalesce(nullif(left(btrim(regexp_replace(coalesce(nullif(d ->> 'customer_name', ''),
    nullif(d ->> 'company', ''), d ->> 'name', ''), '[<>]', '', 'g')), 120), ''), 'a customer');
  num text := left(regexp_replace(coalesce(d ->> 'number', d ->> 'order_number', ''), '[<>]', '', 'g'), 60);
  kind text := case d ->> 'doc_type' when 'purchase' then 'bill' when 'credit_note' then 'credit note' else 'invoice' end;
  doc text;
  status text := lower(coalesce(d ->> 'status', ''));
  was text := lower(coalesce(p #>> '{previous,status}', ''));
  amt text := case when coalesce(d ->> 'amount', d ->> 'total', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
    then btrim(coalesce(nullif(d ->> 'currency', ''), '') || ' ' ||
               to_char(coalesce(d ->> 'amount', d ->> 'total')::numeric, 'FM999,999,999,990.00')) end;
  due text := case when coalesce(d ->> 'due_date', '') ~ '^\d{4}-\d{2}-\d{2}'
    then to_char(left(d ->> 'due_date', 10)::date, 'FMDD Mon YYYY') end;
begin
  doc := btrim(kind || ' ' || num) || case when kind = 'bill' then ' from ' else ' for ' end || who;
  doc := upper(left(doc, 1)) || substr(doc, 2);
  return case p_event
    when 'ping' then 'Hi from Filey! This channel will now get the updates you picked.'
    when 'invoice.created' then case
      when status = 'draft' then 'New draft: ' || doc || '.'
      else doc || ' was issued' || coalesce(', due ' || due, '') || '.' end
    when 'invoice.updated' then doc || case
      when status = '' or status = was then ' was edited.'
      when status = 'paid' then ' is now paid.'
      when status in ('partial', 'partially_paid', 'partially paid') then ' is partly paid.'
      when status = 'sent' then ' was sent.'
      when status = 'overdue' then ' is overdue' || coalesce(' (it was due ' || due || ')', '') || '.'
      when status in ('cancelled', 'canceled') then ' was cancelled.'
      when status = 'void' then ' was voided.'
      when status = 'draft' then ' went back to draft.'
      else ' is now ' || replace(status, '_', ' ') || '.' end
    when 'customer.created' then 'New customer: ' || who ||
      coalesce(' (' || nullif(regexp_replace(d ->> 'email', '[<>]', '', 'g'), '') || ')', '') || '.'
    when 'customer.updated' then who || '''s details were updated.'
    when 'payment.received' then 'Payment received: ' || coalesce(amt || ' ', '') || 'from ' || who ||
      coalesce(' by ' || nullif(replace(lower(d ->> 'payment_method'), '_', ' '), ''), '') ||
      coalesce(' (receipt ' || nullif(num, '') || ')', '') || '.'
    when 'order.created' then 'New order ' || coalesce(nullif(num, '') || ' ', '') || 'from ' || who ||
      coalesce(', ' || amt, '') || '.'
    else 'Filey update: ' || p_event || '.' end;
end $$;

-- The request body for an endpoint's format; json keeps Filey's full record.
create or replace function filey_private.webhook_body(p_format text, p_event text, p jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case p_format
    when 'slack' then jsonb_build_object('text', t)
    when 'google_chat' then jsonb_build_object('text', t)
    when 'discord' then jsonb_build_object('content', t, 'allowed_mentions', jsonb_build_object('parse', '[]'::jsonb))
    when 'teams' then jsonb_build_object('type', 'message', 'attachments', jsonb_build_array(jsonb_build_object(
      'contentType', 'application/vnd.microsoft.card.adaptive',
      'content', jsonb_build_object('$schema', 'http://adaptivecards.io/schemas/adaptive-card.json',
        'type', 'AdaptiveCard', 'version', '1.4',
        'body', jsonb_build_array(jsonb_build_object('type', 'TextBlock', 'text', t, 'wrap', true))))))
    else p end
  from (select filey_private.webhook_text(p_event, p) as t) s
$$;

create or replace function filey_private.webhook_dispatch() returns integer
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare r record; v_body jsonb; v_sent integer := 0;
begin
  -- Settle sends that have a response.
  for r in
    select o.id, o.endpoint_id, o.attempts, h.status_code, h.error_msg, h.timed_out
    from filey_private.webhook_outbox o join net._http_response h on h.id = o.request_id
    where o.sent_at is null
  loop
    if r.status_code between 200 and 299 then
      update filey_private.webhook_outbox set sent_at = now() where id = r.id;
    else
      update filey_private.webhook_outbox set request_id = null,
        next_at = now() + make_interval(mins => least((2 ^ r.attempts)::integer, 360)) where id = r.id;
    end if;
    update public.webhook_endpoints set last_status = r.status_code, last_sent_at = now(),
      last_error = left(coalesce(r.error_msg, case when r.timed_out then 'Timed out' end,
                                 case when r.status_code not between 200 and 299 then 'HTTP ' || r.status_code end), 300)
    where id = r.endpoint_id;
  end loop;
  -- A response that never arrived counts as a failure.
  update filey_private.webhook_outbox o set request_id = null, next_at = now()
  where o.sent_at is null and o.request_id is not null and o.next_at < now()
    and not exists (select 1 from net._http_response h where h.id = o.request_id);
  delete from filey_private.webhook_outbox where sent_at is null and request_id is null and attempts >= 8;
  for r in
    select o.id, o.event, o.payload, e.url, e.secret, e.format
    from filey_private.webhook_outbox o join public.webhook_endpoints e on e.id = o.endpoint_id
    where o.sent_at is null and o.request_id is null and o.next_at <= now() and e.active
    order by o.id limit 200
    for update of o skip locked
  loop
    v_body := filey_private.webhook_body(r.format, r.event, r.payload);
    -- pg_net sends body::text, the same bytes signed here.
    update filey_private.webhook_outbox set attempts = attempts + 1, next_at = now() + interval '10 minutes',
      request_id = net.http_post(
        url := r.url, body := v_body, timeout_milliseconds := 10000,
        headers := jsonb_build_object('Content-Type', 'application/json', 'User-Agent', 'Filey-Webhooks/1',
          'X-Filey-Event', r.event, 'X-Filey-Delivery', r.payload ->> 'id',
          'X-Filey-Signature', 'sha256=' || encode(extensions.hmac(v_body::text, r.secret, 'sha256'), 'hex')))
    where id = r.id;
    v_sent := v_sent + 1;
  end loop;
  delete from filey_private.webhook_outbox where sent_at < now() - interval '7 days';
  return v_sent;
end $$;
revoke all on function filey_private.webhook_dispatch(), filey_private.webhook_body(text, text, jsonb),
  filey_private.webhook_text(text, jsonb) from public, anon, authenticated;

notify pgrst, 'reload schema';
