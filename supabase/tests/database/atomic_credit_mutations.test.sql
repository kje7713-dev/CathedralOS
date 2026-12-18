begin;
select plan(24);
insert into auth.users(id,aud,role,email) values
('00000000-0000-4000-8000-000000009732','authenticated','authenticated','atomic-credits@example.invalid');
select public.ensure_intro_credit_entitlement('00000000-0000-4000-8000-000000009732');
select public.grant_admin_credits('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009732',40,'test_grant');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),40::numeric,'grant updates purchased balance');
select is((select count(*) from public.credit_grants where user_id='00000000-0000-4000-8000-000000009732'),1::bigint,'grant audit recorded');
select is((select count(*) from public.user_credit_ledger where user_id='00000000-0000-4000-8000-000000009732' and reason='test_grant'),1::bigint,'grant ledger recorded');
-- Force a ledger write failure after the grant and balance updates.
create function public.test_atomic_credit_ledger_failure() returns trigger language plpgsql as $$
begin
  if new.user_id='00000000-0000-4000-8000-000000009732' then
    raise exception 'forced ledger failure';
  end if;
  return new;
end; $$;
create trigger atomic_credit_test_failure before insert on public.user_credit_ledger
for each row execute function public.test_atomic_credit_ledger_failure();
select throws_ok($$select public.grant_admin_credits('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009732',5,'test_grant')$$,'P0001','forced ledger failure','grant fails if ledger fails');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),40::numeric,'failed grant rolls back balance');
select is((select count(*) from public.credit_grants where user_id='00000000-0000-4000-8000-000000009732'),1::bigint,'failed grant rolls back audit');
select throws_ok($$select public.charge_generation_credits('00000000-0000-4000-8000-000000009732',3,null,null)$$,'P0001','forced ledger failure','debit fails if ledger fails');
select is((select monthly_credit_allowance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),10::numeric,'failed debit rolls back balance');
drop trigger atomic_credit_test_failure on public.user_credit_ledger;
select public.charge_generation_credits('00000000-0000-4000-8000-000000009732',12.5,null,null);
select is((select monthly_credit_allowance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),0::numeric,'intro credits consumed first');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),37.5::numeric,'fractional debit accurate');
select throws_ok($$select public.charge_generation_credits('00000000-0000-4000-8000-000000009732',40,null,null)$$,'P0001','insufficient_credits','reject overspend against locked balance');
insert into public.project_snapshots(id,user_id,local_project_id,snapshot_json)
values ('00000000-0000-4000-9000-000000009732','00000000-0000-4000-8000-000000009732','atomic-credit-test','{"project":{"summary":"Atomic credit test."}}');
insert into public.export_jobs(id,user_id,project_id) values
('00000000-0000-4000-8000-000000009733','00000000-0000-4000-8000-000000009732','00000000-0000-4000-9000-000000009732'),
('00000000-0000-4000-8000-000000009734','00000000-0000-4000-8000-000000009732','00000000-0000-4000-9000-000000009732');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','reserve',20,'{}');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),17.5::numeric,'export debit is held');
select ok((select already_reserved from public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','reserve',20,'{}')),'duplicate reserve is idempotent');
create trigger atomic_credit_test_failure before insert on public.user_credit_ledger
for each row execute function public.test_atomic_credit_ledger_failure();
select throws_ok($$select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','settle',15,'{}')$$,'P0001','forced ledger failure','failed export settlement does not release credits');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),17.5::numeric,'failed settlement preserves reservation');
drop trigger atomic_credit_test_failure on public.user_credit_ledger;
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','settle',15,'{"purpose":"ai-cover","model_name":"gpt-image-2.6-sunburst","input_tokens":1000,"output_tokens":2000,"provider_cogs_cents":6.5,"customer_revenue_cents":75,"margin_cents":68.5}');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','settle',15,'{}');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009733','release',0,'{}');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),22.5::numeric,'settlement replay and later release do not change final debit');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009734','reserve',20,'{}');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009734','release',0,'{}');
select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009734','release',0,'{}');
select is((select purchased_credit_balance from public.user_entitlements where user_id='00000000-0000-4000-8000-000000009732'),22.5::numeric,'unused reservation returned once');
select throws_ok($$select public.mutate_export_credit_reservation('00000000-0000-4000-8000-000000009732','00000000-0000-4000-8000-000000009734','settle',20,'{}')$$,'P0001','credit reservation not active','released reservation cannot settle');
select is((select sum(delta) from public.user_credit_ledger where user_id='00000000-0000-4000-8000-000000009732'),22.5::numeric,'ledger sum matches total balance');
select is((select count(*) from public.generation_usage_events where user_id='00000000-0000-4000-8000-000000009732' and idempotency_key='export-job:00000000-0000-4000-8000-000000009733' and status='complete'),1::bigint,'cover telemetry committed once with debit');
select ok(not has_function_privilege('authenticated','public.grant_admin_credits(uuid,uuid,integer,text)','execute'),'authenticated cannot grant');
select ok(not has_function_privilege('anon','public.charge_generation_credits(uuid,numeric,uuid,uuid)','execute'),'anon cannot debit');
select ok(not has_function_privilege('authenticated','public.mutate_export_credit_reservation(uuid,uuid,text,numeric,jsonb)','execute'),'authenticated cannot mutate export credits');
select ok(has_function_privilege('service_role','public.grant_admin_credits(uuid,uuid,integer,text)','execute'),'service role can grant');
select * from finish();
rollback;
