-- Synthetic records only. Needs supabase/2026-11-27-outgoing-webhooks.sql applied
-- and pg_net's net.http_post / net._http_response (or test stand-ins for them).
-- Rolled back at the end: run it on a disposable database with the full schema installed.
begin;
insert into auth.users(id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000b001', 'owner@test.invalid', now());
do $$ declare
  v_org uuid := gen_random_uuid(); v_owner uuid := '00000000-0000-0000-0000-00000000b001';
  v_ep bigint; v_inv bigint; v_req bigint; v_row record; v_url text; failed boolean; i integer;
begin
  insert into organizations(id, name, owner_id) values (v_org, 'Webhook test', v_owner);
  insert into org_members(org_id, user_id, role) values (v_org::text, v_owner, 'owner');
  update profiles set org_id = v_org::text where id in (select user_id::uuid from org_members where org_id = v_org::text);
  perform set_config('request.jwt.claim.sub', v_owner::text, true);

  foreach v_url in array array['http://hooks.example.com/x', 'https://10.0.0.1/x', 'https://localhost/x',
                                   'https://api.internal/x', 'https://nodot/x'] loop
    failed := false;
    begin insert into webhook_endpoints(url, events) values (v_url, '{invoice.created}');
    exception when check_violation then failed := true; end;
    if not failed then raise exception 'Unsafe webhook URL accepted: %', v_url; end if;
  end loop;

  insert into webhook_endpoints(url, events) values ('https://hooks.example.com/filey', '{invoice.created,invoice.updated}')
    returning id into v_ep;
  if (select org_id from webhook_endpoints where id = v_ep) <> v_org::text then raise exception 'Endpoint not pinned to the workspace'; end if;

  insert into invoice_docs(number, status, logo, org_id) values ('WH-1', 'draft', repeat('x', 9000), v_org::text) returning id into v_inv;
  insert into crm_customers(name, org_id) values ('Not subscribed', v_org::text);
  update invoice_docs set updated_at = now() + interval '1 second' where id = v_inv;
  update invoice_docs set status = 'sent' where id = v_inv;
  if (select array_agg(event order by id) from filey_private.webhook_outbox) <> array['invoice.created', 'invoice.updated'] then
    raise exception 'Wrong events queued: %', (select array_agg(event order by id) from filey_private.webhook_outbox);
  end if;
  if (select payload #> '{data}' ? 'logo' or payload #> '{data}' ? 'share_token' from filey_private.webhook_outbox order by id limit 1) then
    raise exception 'Payload carried an embedded image or a share token';
  end if;

  if filey_private.webhook_dispatch() <> 2 then raise exception 'Dispatch did not send both events'; end if;
  select * into v_row from net.sent order by id limit 1;
  if v_row.headers ->> 'X-Filey-Signature' <> 'sha256=' || encode(extensions.hmac(v_row.body::text, (select secret from webhook_endpoints where id = v_ep), 'sha256'), 'hex') then
    raise exception 'Signature does not match the body';
  end if;

  select request_id into v_req from filey_private.webhook_outbox order by id limit 1;
  insert into net._http_response(id, status_code) values (v_req, 500);
  insert into net._http_response(id, status_code) select request_id, 204 from filey_private.webhook_outbox order by id desc limit 1;
  perform filey_private.webhook_dispatch();
  if (select count(*) from filey_private.webhook_outbox where sent_at is not null) <> 1 then raise exception 'Delivered event not settled'; end if;
  if (select request_id is not null or next_at <= now() from filey_private.webhook_outbox order by id limit 1) then
    raise exception 'Failed delivery not scheduled for a retry';
  end if;
  if (select last_status from webhook_endpoints where id = v_ep) is null then raise exception 'Endpoint status not recorded'; end if;

  update filey_private.webhook_outbox set next_at = now() where sent_at is null;
  if filey_private.webhook_dispatch() <> 1 then raise exception 'Failed delivery not retried'; end if;

  perform filey_webhook_test(v_ep);
  if not exists (select 1 from filey_private.webhook_outbox where event = 'ping') then raise exception 'Test ping not queued'; end if;

  for i in 2..5 loop insert into webhook_endpoints(url, events) values ('https://hooks.example.com/' || i, '{ping}'); end loop;
  failed := false;
  begin insert into webhook_endpoints(url, events) values ('https://hooks.example.com/6', '{ping}');
  exception when program_limit_exceeded then failed := true; end;
  if not failed then raise exception 'Sixth endpoint accepted'; end if;
  raise notice 'PASS: webhooks queue subscribed events only, strip images and tokens, sign bodies, retry failures and cap endpoints.';
end $$;
rollback;
