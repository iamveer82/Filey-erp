-- ============================================================================
--  Approval limits (2026-11-27, currency fix 2026-12-04)
--
--  The workspace owner sets a purchase limit and an expense limit in the
--  company's own currency. Above the purchase limit a purchase order stays a
--  draft until an owner or admin approves it; above the expense limit only an
--  owner or admin can record the expense. Enforced in the database so every
--  path obeys it: the app, the agent, the API and device sync.
--
--  When the owner saves, the app stores that currency and the day's rates
--  (AED per 1 unit) with the limits:
--    {"purchase": 100000, "expense": 5000, "currency": "INR",
--     "rates": {"INR": 0.0435, "USD": 3.6725, ...}}
--  A document in the limit's currency is compared as it is. Any other currency
--  is converted with those saved rates, never with the rate on the document,
--  because whoever saves the document picks that rate. A currency without a
--  saved rate cannot be valued, so it needs an owner or admin.
--
--  No limit set (the default) = nothing changes for anyone.
--  Idempotent: safe to re-run.
-- ============================================================================

alter table public.organizations add column if not exists approval_limits jsonb not null default '{}'::jsonb;
alter table public.purchase_orders add column if not exists approved_by uuid;
alter table public.purchase_orders add column if not exists approved_at timestamptz;

-- Only the owner can change it: the organizations update policy is owner-only.
grant update (approval_limits) on public.organizations to authenticated;

create or replace function public.filey_is_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists(select 1 from public.org_members m
    where m.org_id = public.current_org() and m.user_id = auth.uid() and m.role in ('owner', 'admin'))
$$;

create or replace function public.filey_approval_limit(p_org text, p_kind text) returns numeric
language sql stable security definer set search_path = public, pg_temp as $$
  select case when (o.approval_limits ->> p_kind) ~ '^[0-9]{1,12}(\.[0-9]{1,2})?$'
    then (o.approval_limits ->> p_kind)::numeric end
  from public.organizations o where o.id::text = p_org
$$;

revoke all on function public.filey_is_admin(), public.filey_approval_limit(text, text) from public, anon;
grant execute on function public.filey_is_admin(), public.filey_approval_limit(text, text) to authenticated;

-- AED per 1 unit of p_currency from the owner's saved rates; null when unknown.
create or replace function public.filey_limit_rate(p_limits jsonb, p_currency text) returns numeric
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when upper(coalesce(nullif(btrim(p_currency), ''), 'AED')) = 'AED' then 1::numeric
    when jsonb_typeof(p_limits -> 'rates' -> upper(btrim(p_currency))) = 'number'
         and (p_limits -> 'rates' ->> upper(btrim(p_currency)))::numeric > 0
      then (p_limits -> 'rates' ->> upper(btrim(p_currency)))::numeric end
$$;

-- True when p_amount in p_currency is above the workspace's limit, or cannot be valued.
-- ponytail: rates are frozen when the owner saves; close to the limit a rate that has
-- moved since can ask for approval a little early. Saving the limits again refreshes them.
create or replace function public.filey_above_limit(p_org text, p_kind text, p_amount numeric, p_currency text)
returns boolean language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_limits jsonb; v_limit numeric; v_cur text; v_doc text; v_doc_rate numeric; v_limit_rate numeric;
begin
  v_limit := public.filey_approval_limit(p_org, p_kind);
  if v_limit is null or v_limit <= 0 then return false; end if;
  select o.approval_limits into v_limits from public.organizations o where o.id::text = p_org;
  v_cur := upper(coalesce(nullif(btrim(v_limits ->> 'currency'), ''), 'AED'));
  v_doc := upper(coalesce(nullif(btrim(p_currency), ''), 'AED'));
  if v_doc = v_cur then return coalesce(p_amount, 0) > v_limit; end if;
  v_doc_rate := public.filey_limit_rate(v_limits, v_doc);
  v_limit_rate := public.filey_limit_rate(v_limits, v_cur);
  return v_doc_rate is null or v_limit_rate is null or coalesce(p_amount, 0) * v_doc_rate > v_limit * v_limit_rate;
end $$;

-- "1,000 INR" for error messages.
create or replace function public.filey_limit_label(p_org text, p_kind text) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select to_char(public.filey_approval_limit(p_org, p_kind), 'FM999,999,999,990.##') || ' ' ||
         upper(coalesce(nullif(btrim(o.approval_limits ->> 'currency'), ''), 'AED'))
  from public.organizations o where o.id::text = p_org
$$;

revoke all on function public.filey_limit_rate(jsonb, text), public.filey_above_limit(text, text, numeric, text),
  public.filey_limit_label(text, text) from public, anon, authenticated;

create or replace function public.filey_po_approval_gate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org text;
begin
  -- Service-role jobs carry no user.
  if auth.uid() is null then return new; end if;
  if (tg_op = 'INSERT' and (new.approved_at is not null or new.approved_by is not null))
     or (tg_op = 'UPDATE' and (new.approved_at is distinct from old.approved_at
                               or new.approved_by is distinct from old.approved_by)) then
    if not public.filey_is_admin() then
      raise exception 'Only an owner or admin can approve purchase orders.' using errcode = '42501';
    end if;
    new.approved_by := case when new.approved_at is null then null else auth.uid() end;
  elsif tg_op = 'UPDATE' and old.approved_at is not null
        and (new.total is distinct from old.total or new.currency is distinct from old.currency)
        and not public.filey_is_admin() then
    -- A changed amount or currency needs a fresh approval.
    new.approved_at := null;
    new.approved_by := null;
  end if;
  if coalesce(new.status, 'draft') in ('draft', 'cancelled') or new.approved_at is not null then return new; end if;
  -- Orders already past draft before a limit existed stay editable.
  if tg_op = 'UPDATE' and new.status is not distinct from old.status and new.total is not distinct from old.total
     and new.currency is not distinct from old.currency then
    return new;
  end if;
  v_org := coalesce(new.org_id, public.current_org());
  if not public.filey_above_limit(v_org, 'purchase', new.total, new.currency) or public.filey_is_admin() then return new; end if;
  raise exception 'This purchase order is above the approval limit (%). Ask an owner or admin to approve it first.',
    public.filey_limit_label(v_org, 'purchase') using errcode = '42501';
end $$;

drop trigger if exists zz_po_approval_gate on public.purchase_orders;
create trigger zz_po_approval_gate before insert or update on public.purchase_orders
  for each row execute function public.filey_po_approval_gate();

create or replace function public.filey_expense_approval_gate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_org text; v_d jsonb := new.details; v_sub numeric; v_total numeric;
begin
  if auth.uid() is null then return new; end if;
  if tg_op = 'UPDATE' and new.amount is not distinct from old.amount and new.details is not distinct from old.details then
    return new;
  end if;
  v_org := coalesce(new.org_id, public.current_org());
  -- `amount` is what the books record, in AED. An itemised expense also carries
  -- its own currency and items; both are checked, so neither a made-up exchange
  -- rate nor trimmed items can bring it under the limit.
  if not public.filey_above_limit(v_org, 'expense', new.amount, 'AED')
     and jsonb_typeof(v_d) = 'object' and jsonb_typeof(v_d -> 'items') = 'array' then
    select coalesce(sum(round(
             case when jsonb_typeof(i -> 'qty') = 'number' then (i ->> 'qty')::numeric else 0 end *
             case when jsonb_typeof(i -> 'unit_price') = 'number' then (i ->> 'unit_price')::numeric else 0 end, 2)), 0)
      into v_sub from jsonb_array_elements(v_d -> 'items') i;
    v_total := round(greatest(v_sub - case when jsonb_typeof(v_d -> 'discount') = 'number' then (v_d ->> 'discount')::numeric else 0 end, 0)
               * (1 + greatest(case when jsonb_typeof(v_d -> 'tax_rate') = 'number' then (v_d ->> 'tax_rate')::numeric else 0 end, 0) / 100), 2);
    if not public.filey_above_limit(v_org, 'expense', v_total, v_d ->> 'currency') then return new; end if;
  elsif not public.filey_above_limit(v_org, 'expense', new.amount, 'AED') then
    return new;
  end if;
  if public.filey_is_admin() then return new; end if;
  raise exception 'Expenses above % need an owner or admin to record them.', public.filey_limit_label(v_org, 'expense')
    using errcode = '42501';
end $$;

drop trigger if exists zz_expense_approval_gate on public.expenses;
create trigger zz_expense_approval_gate before insert or update on public.expenses
  for each row execute function public.filey_expense_approval_gate();

notify pgrst, 'reload schema';
