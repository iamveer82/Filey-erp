-- Synthetic records only. Needs supabase/2026-12-05-quote-e-signature.sql applied.
-- Rolled back at the end: run it on a disposable database with the full schema installed.
begin;
insert into auth.users(id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000e501', 'seller@test.invalid', now());
do $$ declare
  v_org uuid := gen_random_uuid(); v_q bigint; v_token uuid; v_old bigint; v_old_token uuid; failed boolean; r jsonb;
  v_owner uuid := '00000000-0000-0000-0000-00000000e501';
  sig text := 'data:image/png;base64,iVBORw0KGgo=';
begin
  insert into organizations(id, name, owner_id) values (v_org, 'Signature test', v_owner);
  insert into org_members(org_id, user_id, role) values (v_org::text, v_owner, 'owner');
  insert into quotations(user_id, org_id, number, status, currency, customer_name, quote_date, valid_until)
    values (v_owner, v_org::text, 'Q-SIGN-1', 'sent', 'AED', 'Buyer LLC', current_date, current_date + 7)
    returning id, share_token into v_q, v_token;
  insert into quotations(user_id, org_id, number, status, currency, customer_name, quote_date, valid_until)
    values (v_owner, v_org::text, 'Q-SIGN-OLD', 'sent', 'AED', 'Buyer LLC', current_date - 30, current_date - 1)
    returning id, share_token into v_old, v_old_token;
  -- New rows never start shared; the owner's share action sets it.
  update quotations set public_shared = true where id in (v_q, v_old);

  -- The customer is not signed in.
  perform set_config('request.jwt.claim.sub', '', true);
  execute 'set local role anon';

  failed := false;
  begin perform public.accept_shared_quote(v_token, 'A', sig); exception when sqlstate '22023' then failed := true; end;
  if not failed then raise exception 'Signed without a full name'; end if;

  failed := false;
  begin perform public.accept_shared_quote(v_token, 'Aisha Khan', 'javascript:alert(1)'); exception when sqlstate '22023' then failed := true; end;
  if not failed then raise exception 'Accepted something that is not a PNG signature'; end if;

  failed := false;
  begin perform public.accept_shared_quote(gen_random_uuid(), 'Aisha Khan', sig); exception when sqlstate 'P0002' then failed := true; end;
  if not failed then raise exception 'Signed an unknown link'; end if;

  failed := false;
  begin perform public.accept_shared_quote(v_old_token, 'Aisha Khan', sig); exception when sqlstate '55000' then failed := true; end;
  if not failed then raise exception 'Signed an expired quotation'; end if;

  r := public.accept_shared_quote(v_token, '  Aisha Khan ', sig);
  if r ->> 'status' <> 'accepted' or r ->> 'name' <> 'Aisha Khan' then raise exception 'Unexpected result: %', r; end if;

  failed := false;
  begin perform public.accept_shared_quote(v_token, 'Someone Else', sig); exception when sqlstate '55000' then failed := true; end;
  if not failed then raise exception 'A quotation was signed twice'; end if;

  execute 'reset role';

  if (select status from quotations where id = v_q) <> 'accepted' then raise exception 'Status not accepted'; end if;
  if (select acceptance ->> 'name' from quotations where id = v_q) <> 'Aisha Khan'
     or (select acceptance ->> 'signature' from quotations where id = v_q) <> sig
     or length(coalesce((select acceptance ->> 'doc_hash' from quotations where id = v_q), '')) <> 32 then
    raise exception 'Acceptance record incomplete';
  end if;
  if not exists (select 1 from notifications where user_id = v_owner and org_id = v_org::text
                 and kind = 'signed a quote' and link = '/quoting?open=' || v_q) then
    raise exception 'Owner was not notified';
  end if;
  if (select status from quotations where id = v_old) <> 'sent' then raise exception 'Expired quotation changed'; end if;

  -- Back to draft and shared again: a new signature replaces the old one.
  update quotations set status = 'sent' where id = v_q;
  execute 'set local role anon';
  perform public.accept_shared_quote(v_token, 'Omar Said', sig);
  execute 'reset role';
  if (select acceptance ->> 'name' from quotations where id = v_q) <> 'Omar Said' then raise exception 'Re-sign did not replace'; end if;

  raise notice 'quote e-signature: all checks passed';
end $$;
rollback;
