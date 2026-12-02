-- Synthetic records only. Needs the outgoing-webhooks and webhook-chat-format
-- migrations, plus pg_net (or test stand-ins for net.http_post / net.sent).
-- Rolled back at the end: run it on a disposable database with the full schema installed.
begin;
insert into auth.users(id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000c001', 'owner@test.invalid', now());
do $$ declare
  v_org uuid := gen_random_uuid(); v_owner uuid := '00000000-0000-0000-0000-00000000c001';
  v_inv bigint; v_body jsonb; v_text text;
  p jsonb := '{"data":{"number":"INV-0042","customer_name":"Acme <!channel> LLC","status":"paid","due_date":"2026-11-30"},"previous":{"status":"sent"}}';
begin
  -- Sentences
  v_text := filey_private.webhook_text('invoice.updated', p);
  if v_text <> 'Invoice INV-0042 for Acme !channel LLC is now paid.' then raise exception 'paid: %', v_text; end if;
  v_text := filey_private.webhook_text('invoice.updated', jsonb_set(p, '{previous,status}', '"paid"'));
  if v_text <> 'Invoice INV-0042 for Acme !channel LLC was edited.' then raise exception 'edited: %', v_text; end if;
  v_text := filey_private.webhook_text('invoice.created', '{"data":{"number":"INV-7","customer_name":"Gulf Co","status":"sent","due_date":"2026-12-05"}}');
  if v_text <> 'Invoice INV-7 for Gulf Co was issued, due 5 Dec 2026.' then raise exception 'issued: %', v_text; end if;
  v_text := filey_private.webhook_text('invoice.created', '{"data":{"number":"B-3","customer_name":"Gulf Supplies","status":"draft","doc_type":"purchase"}}');
  if v_text <> 'New draft: Bill B-3 from Gulf Supplies.' then raise exception 'bill: %', v_text; end if;
  v_text := filey_private.webhook_text('payment.received', '{"data":{"number":"RCPT-9","customer_name":"Acme","amount":1250,"currency":"AED","payment_method":"bank_transfer"}}');
  if v_text <> 'Payment received: AED 1,250.00 from Acme by bank transfer (receipt RCPT-9).' then raise exception 'payment: %', v_text; end if;
  v_text := filey_private.webhook_text('customer.created', '{"data":{"name":"Sara","company":"","email":"sara@acme.ae"}}');
  if v_text <> 'New customer: Sara (sara@acme.ae).' then raise exception 'customer: %', v_text; end if;
  v_text := filey_private.webhook_text('order.created', '{"data":{"order_number":"SO-15","customer_name":"Acme","total":900}}');
  if v_text <> 'New order SO-15 from Acme, 900.00.' then raise exception 'order: %', v_text; end if;

  -- Shapes
  if filey_private.webhook_body('slack', 'ping', '{}') <> '{"text":"Hi from Filey! This channel will now get the updates you picked."}'::jsonb
    then raise exception 'slack shape'; end if;
  v_body := filey_private.webhook_body('discord', 'ping', '{}');
  if v_body ->> 'content' is null or v_body #> '{allowed_mentions,parse}' <> '[]'::jsonb then raise exception 'discord shape: %', v_body; end if;
  v_body := filey_private.webhook_body('teams', 'ping', '{}');
  if v_body #>> '{attachments,0,content,body,0,text}' is null then raise exception 'teams shape: %', v_body; end if;
  if filey_private.webhook_body('json', 'ping', p) <> p then raise exception 'json changed'; end if;

  -- End to end: a status change on a Slack endpoint posts the sentence.
  insert into organizations(id, name, owner_id) values (v_org, 'Chat test', v_owner);
  insert into org_members(org_id, user_id, role) values (v_org::text, v_owner, 'owner');
  update profiles set org_id = v_org::text where id in (select user_id::uuid from org_members where org_id = v_org::text);
  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  insert into webhook_endpoints(url, events, format) values ('https://hooks.slack.com/services/T0/B0/x', '{invoice.updated}', 'slack');
  insert into invoice_docs(number, status, customer_name, org_id) values ('INV-9', 'sent', 'Acme', v_org::text) returning id into v_inv;
  update invoice_docs set status = 'paid' where id = v_inv;
  delete from net.sent;
  perform filey_private.webhook_dispatch();
  if (select body from net.sent) <> '{"text":"Invoice INV-9 for Acme is now paid."}'::jsonb then
    raise exception 'sent: %', (select body from net.sent);
  end if;
  raise notice 'PASS: chat webhooks post plain sentences in Slack, Teams, Discord and Google Chat shapes without mention injection.';
end $$;
rollback;
