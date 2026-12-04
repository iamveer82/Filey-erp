-- Synthetic records only. Needs supabase/2026-11-27-approval-limits.sql applied.
-- Runs as one test user switching roles via request.jwt.claim.sub.
-- Rolled back at the end: run it on a disposable database with the full schema installed.
begin;
insert into auth.users(id, email, email_confirmed_at) values ('00000000-0000-0000-0000-00000000a001', 'owner@test.invalid', now()), ('00000000-0000-0000-0000-00000000a002', 'member@test.invalid', now());
do $$ declare
  v_org uuid := gen_random_uuid(); v_po bigint; v_exp bigint; failed boolean; n integer;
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

  -- The owner can save limits through the API; a member cannot.
  execute 'set local role authenticated';
  update organizations set approval_limits = '{"purchase":100000,"expense":5000,"currency":"INR","rates":{"INR":0.0435,"USD":3.6725}}'
    where id = v_org;
  get diagnostics n = row_count;
  execute 'reset role';
  if n <> 1 then raise exception 'Owner could not save approval limits'; end if;
  perform set_config('request.jwt.claim.sub', v_member::text, true);
  execute 'set local role authenticated';
  update organizations set approval_limits = '{}' where id = v_org;
  get diagnostics n = row_count;
  execute 'reset role';
  if n <> 0 then raise exception 'Member changed approval limits'; end if;

  -- Rupee limit: rupee orders compare as they are, whatever exchange rate they carry.
  failed := false;
  begin insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('INR-BIG', 'sent', 2000000, 'INR', 0.0435, v_org::text);
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Rs 2,000,000 order passed a Rs 100,000 limit'; end if;
  insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('INR-OK', 'sent', 90000, 'INR', 99, v_org::text);
  -- Other currencies use the owner's saved rates, not the order's: $3,000 = Rs 253,276.
  failed := false;
  begin insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('USD-BIG', 'sent', 3000, 'USD', 0.0001, v_org::text);
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'A made-up exchange rate got a dollar order under the limit'; end if;
  insert into purchase_orders(po_number, status, total, currency, org_id) values ('USD-OK', 'sent', 1000, 'USD', v_org::text);
  -- A currency without a saved rate cannot be valued.
  failed := false;
  begin insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('KWD', 'sent', 1, 'KWD', 12, v_org::text);
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'An order in a currency with no saved rate went out unapproved'; end if;

  -- Rs 100,000 expense at the app's rate (AED 4,350 in the books) is above a Rs 5,000 limit.
  failed := false;
  begin insert into expenses(category, amount, org_id, details) values ('Test', 4350, v_org::text,
    '{"currency":"INR","fx_rate":0.0435,"discount":0,"tax_rate":0,"items":[{"qty":1,"unit_price":100000}]}');
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Rs 100,000 expense passed a Rs 5,000 limit'; end if;
  insert into expenses(category, amount, org_id, details) values ('Test', 174, v_org::text,
    '{"currency":"INR","fx_rate":0.0435,"discount":0,"tax_rate":0,"items":[{"qty":1,"unit_price":4000}]}');
  -- A tiny made-up rate shrinks the booked amount, but the items still count.
  failed := false;
  begin insert into expenses(category, amount, org_id, details) values ('Test', 0.1, v_org::text,
    '{"currency":"USD","fx_rate":0.0001,"discount":0,"tax_rate":0,"items":[{"qty":1,"unit_price":1000}]}');
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'A made-up rate got a $1,000 expense under the limit'; end if;
  -- Trimmed items do not hide a large booked amount (AED 99,999 = Rs 2.3 million).
  failed := false;
  begin insert into expenses(category, amount, org_id, details) values ('Test', 99999, v_org::text,
    '{"currency":"INR","fx_rate":0.0435,"discount":0,"tax_rate":0,"items":[{"qty":1,"unit_price":1}]}');
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'A large booked amount hid behind small items'; end if;

  -- Dollar limit: a $500 order is under a $1,000 limit; AED 5,000 ($1,361) is not.
  update organizations set approval_limits = '{"purchase":1000,"expense":500,"currency":"USD","rates":{"USD":3.6725}}' where id = v_org;
  insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('USD-500', 'sent', 500, 'USD', 3.6725, v_org::text);
  failed := false;
  begin insert into purchase_orders(po_number, status, total, currency, org_id) values ('AED-5000', 'sent', 5000, 'AED', v_org::text);
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'AED 5,000 order passed a $1,000 limit'; end if;

  -- AED limit: switching the currency after sending or approval is checked again.
  update organizations set approval_limits = '{"purchase":1000,"expense":500,"currency":"AED","rates":{"USD":3.6725}}' where id = v_org;
  failed := false;
  begin insert into purchase_orders(po_number, status, total, currency, fx_rate, org_id) values ('AED-BIG', 'sent', 500000, 'AED', 0.000001, v_org::text);
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'An exchange rate on an AED order changed its value'; end if;
  insert into purchase_orders(po_number, status, total, currency, org_id) values ('SWITCH', 'sent', 900, 'AED', v_org::text) returning id into v_po;
  failed := false;
  begin update purchase_orders set currency = 'USD', fx_rate = 3.6725 where id = v_po;
  exception when insufficient_privilege then failed := true; end;
  if not failed then raise exception 'Switching a sent AED 900 order to $900 skipped the limit'; end if;
  insert into purchase_orders(po_number, status, total, currency, org_id) values ('APPROVED', 'draft', 5000, 'AED', v_org::text) returning id into v_po;
  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  update purchase_orders set approved_at = now() where id = v_po;
  perform set_config('request.jwt.claim.sub', v_member::text, true);
  update purchase_orders set currency = 'USD', fx_rate = 3.6725 where id = v_po;
  if (select approved_at from purchase_orders where id = v_po) is not null then
    raise exception 'A changed currency kept its old approval';
  end if;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  update organizations set approval_limits = '{}' where id = v_org;
  perform set_config('request.jwt.claim.sub', v_member::text, true);
  insert into expenses(category, amount, org_id) values ('Test', 99999, v_org::text);
  raise notice 'PASS: approval limits gate member POs and expenses in the limit''s own currency with the owner''s saved rates, only the owner saves them, approvals are admin-only and reset when the amount or currency changes.';
end $$;
rollback;
