-- ============================================================================
--  Quote e-signature (2026-12-05)
--
--  A customer who opens a shared quotation link can accept it there: they type
--  their full name, draw a signature and confirm. The quotation turns
--  "accepted" and keeps, in quotations.acceptance:
--    {"name", "signature" (PNG data URL), "signed_at", "ip", "user_agent",
--     "doc_hash" (md5 of the shared document they saw)}
--  and the quote's owner gets a notification that links to it.
--
--  Only a quotation that is shared (public_shared) and not yet accepted or
--  declined can be signed. If the owner moves it back to draft and shares it
--  again, a new signature replaces the old one.
--  Idempotent: safe to re-run.
-- ============================================================================

alter table public.quotations add column if not exists acceptance jsonb;

create or replace function public.accept_shared_quote(p_token uuid, p_name text, p_signature text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  q public.quotations%rowtype;
  headers jsonb;
  signed jsonb;
begin
  p_name := btrim(coalesce(p_name, ''));
  if length(p_name) < 2 or length(p_name) > 120 then
    raise exception 'Type your full name to sign.' using errcode = '22023';
  end if;
  if p_signature is null or length(p_signature) > 300000
     or p_signature !~ '^data:image/png;base64,[A-Za-z0-9+/]+=*$' then
    raise exception 'Draw your signature to sign.' using errcode = '22023';
  end if;

  select * into q from public.quotations
    where share_token = p_token and public_shared = true for update;
  if not found then
    raise exception 'This quotation is no longer shared.' using errcode = 'P0002';
  end if;
  if q.status in ('accepted', 'declined') then
    raise exception 'This quotation was already answered.' using errcode = '55000';
  end if;
  if q.valid_until is not null and q.valid_until < current_date then
    raise exception 'This quotation has expired. Ask the seller for a new one.' using errcode = '55000';
  end if;

  begin
    headers := coalesce(nullif(current_setting('request.headers', true), '')::jsonb, '{}'::jsonb);
  exception when others then
    headers := '{}'::jsonb;
  end;
  signed := jsonb_build_object(
    'name', p_name,
    'signature', p_signature,
    'signed_at', now(),
    'ip', btrim(split_part(coalesce(headers ->> 'x-forwarded-for', headers ->> 'cf-connecting-ip', ''), ',', 1)),
    'user_agent', left(coalesce(headers ->> 'user-agent', ''), 300),
    'doc_hash', md5(coalesce(public.get_shared_doc(p_token)::text, '')));

  update public.quotations set status = 'accepted', acceptance = signed where id = q.id;

  if q.user_id is not null and q.org_id is not null then
    insert into public.notifications(org_id, user_id, actor, kind, body, link)
    values (q.org_id, q.user_id, p_name, 'signed a quote',
      coalesce(nullif(q.number, ''), 'A quotation') || ' was accepted and signed.',
      '/quoting?open=' || q.id);
  end if;

  return jsonb_build_object('status', 'accepted', 'name', p_name, 'signed_at', signed -> 'signed_at');
end $$;

revoke all on function public.accept_shared_quote(uuid, text, text) from public;
grant execute on function public.accept_shared_quote(uuid, text, text) to anon, authenticated;

notify pgrst, 'reload schema';
