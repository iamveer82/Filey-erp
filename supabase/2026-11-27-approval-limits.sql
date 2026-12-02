-- ============================================================================
--  Approval limits (2026-11-27)
--
--  The workspace owner sets a purchase limit and an expense limit, in the
--  company's base currency. Above the purchase limit a purchase order stays a
--  draft until an owner or admin approves it; above the expense limit only an
--  owner or admin can record the expense. Enforced in the database so every
--  path obeys it: the app, the agent, the API and device sync.
--
--  No limit set (the default) = nothing changes for anyone.
--  Idempotent: safe to re-run.
-- ============================================================================

alter table public.organizations add column if not exists approval_limits jsonb not null default '{}'::jsonb;
alter table public.purchase_orders add column if not exists approved_by uuid;
alter table public.purchase_orders add column if not exists approved_at timestamptz;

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

create or replace function public.filey_po_approval_gate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_limit numeric;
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
  elsif tg_op = 'UPDATE' and old.approved_at is not null and new.total is distinct from old.total
        and not public.filey_is_admin() then
    -- A changed amount needs a fresh approval.
    new.approved_at := null;
    new.approved_by := null;
  end if;
  if coalesce(new.status, 'draft') in ('draft', 'cancelled') or new.approved_at is not null then return new; end if;
  -- Orders already past draft before a limit existed stay editable.
  if tg_op = 'UPDATE' and new.status is not distinct from old.status and new.total is not distinct from old.total then
    return new;
  end if;
  v_limit := public.filey_approval_limit(coalesce(new.org_id, public.current_org()), 'purchase');
  if v_limit is null or v_limit <= 0 then return new; end if;
  if new.total * coalesce(nullif(new.fx_rate, 0), 1) <= v_limit or public.filey_is_admin() then return new; end if;
  raise exception 'This purchase order is above the approval limit (%). Ask an owner or admin to approve it first.', v_limit
    using errcode = '42501';
end $$;

drop trigger if exists zz_po_approval_gate on public.purchase_orders;
create trigger zz_po_approval_gate before insert or update on public.purchase_orders
  for each row execute function public.filey_po_approval_gate();

create or replace function public.filey_expense_approval_gate() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_limit numeric;
begin
  if auth.uid() is null then return new; end if;
  if tg_op = 'UPDATE' and new.amount is not distinct from old.amount then return new; end if;
  v_limit := public.filey_approval_limit(coalesce(new.org_id, public.current_org()), 'expense');
  if v_limit is null or v_limit <= 0 or new.amount <= v_limit or public.filey_is_admin() then return new; end if;
  raise exception 'Expenses above % need an owner or admin to record them.', v_limit using errcode = '42501';
end $$;

drop trigger if exists zz_expense_approval_gate on public.expenses;
create trigger zz_expense_approval_gate before insert or update on public.expenses
  for each row execute function public.filey_expense_approval_gate();

notify pgrst, 'reload schema';
