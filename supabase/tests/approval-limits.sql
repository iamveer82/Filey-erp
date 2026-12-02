-- Synthetic records only. Needs supabase/2026-11-27-approval-limits.sql applied.
-- Runs as one test user switching roles via request.jwt.claim.sub.
-- Rolled back at the end: run it on a disposable database with the full schema installed.
begin;
insert into auth.users(id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000a001', 'owner@test.invalid', now()), ('00000000-0000-0000-0000-00000000a002', 'member@test.invalid', now());
do $$ declare
  v_org uuid := gen_random_uuid(); v_po bigint; v_exp bigint; failed boolean;
  v_owner uuid := '00000000-0000-0000-0000-00000000a001';
  v_member uuid := '00000000-0000-0000-0000-00000000a002';
begin
  insert into organizations(id, name, owner_id, approval_limits) values (v_org, 'Approval test', v_owner, '{"purchase":1000,"expense":500}');
  insert into org_members(org_id, user_id, role) values (v_org::text, v_owner, 'owner'), (v_org::text, v_member, 'member');
  update profiles set org_id = v_org::text where id in (select user_id::uuid from org_members where org_id = v_org::text);

  perform set_config('request.jwt.claim.sub', v_member::text, true);
  insert into purchase_orders(po_number, status, total, org_id) values ('APPROVAL-TEST', 'draft', 1500, v_org::text) returning id into v_po;

  failed := false;
  begin update purchase_orders set status = 'sent' where id = v_po; exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Member sent a PO above the limit without approval'; end if;

  failed := false;
  begin update purchase_orders set approved_at = now() where id = v_po; exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Member approved their own PO'; end if;

  update purchase_orders set status = 'sent', total = 900 where id = v_po;  -- under the limit: fine
  update purchase_orders set status = 'draft', total = 1500 where id = v_po;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  update purchase_orders set approved_at = now() where id = v_po;
  if (select approved_by from purchase_orders where id = v_po) is distinct from v_owner then
    raise exception 'Approval did not record the approver';
  end if;

  perform set_config('request.jwt.claim.sub', v_member::text, true);
  update purchase_orders set status = 'sent' where id = v_po;  -- approved: fine
  update purchase_orders set status = 'draft', total = 2000 where id = v_po;
  if (select approved_at from purchase_orders where id = v_po) is not null then
    raise exception 'A changed amount kept its old approval';
  end if;

  failed := false;
  begin insert into expenses(category, amount, org_id) values ('Test', 600, v_org::text); exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Member recorded an expense above the limit'; end if;
  insert into expenses(category, amount, org_id) values ('Test', 400, v_org::text) returning id into v_exp;
  update expenses set category = 'Renamed' where id = v_exp;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  insert into expenses(category, amount, org_id) values ('Test', 600, v_org::text);

  update organizations set approval_limits = '{}' where id = v_org;
  perform set_config('request.jwt.claim.sub', v_member::text, true);
  insert into expenses(category, amount, org_id) values ('Test', 99999, v_org::text);
  raise notice 'PASS: approval limits gate member POs and expenses, approvals are admin-only and reset when the amount changes.';
end $$;
rollback;
