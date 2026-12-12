begin;
select plan(18);

insert into auth.users(id,email) values
  ('00000000-0000-4000-8000-000000009231','accept-lease@example.invalid'),
  ('00000000-0000-4000-8000-000000009232','accept-lease-other@example.invalid');
insert into public.outlines(id,user_id,local_project_id,lineage_id)
values ('00000000-0000-4000-8000-000000009233',
  '00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009234',
  '00000000-0000-4000-8000-000000009235');
insert into public.outline_accept_runs(id,user_id,outline_id,project_id,idempotency_key,request_json,status,updated_at)
select ('00000000-0000-4000-8000-00000000923' || i)::uuid,
       '00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009233',
       '00000000-0000-4000-8000-000000009234','accept-lease-' || i,
       '{"acceptance_contract_version":1}',case when i=6 then 'pending' else 'running' end,
       case when i=8 then now() - interval '20 minutes' else now() end
from generate_series(6,8) i;

select ok(not has_function_privilege('authenticated',
  'public.claim_outline_accept_run_leased(uuid,uuid,uuid)','EXECUTE'), 'clients cannot claim a worker');
select ok(not has_function_privilege('anon',
  'public.commit_outline_accept_run_leased(uuid,uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)','EXECUTE'),
  'anon cannot commit a worker');
set local role service_role;
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009232','00000000-0000-4000-8000-000000009241')),
  0,'cross-owner claim rejected');
select is((select request_json from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009241')),
  '{"acceptance_contract_version":1}'::jsonb,'owned status can resume an abandoned, unclaimed job');
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009242')),
  0,'live lease excludes another worker');
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009237','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009242')),
  0,'recent pre-deployment worker may finish safely');
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009238','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009242')),
  1,'abandoned pre-deployment worker can be reclaimed after drain interval');
select is(public.commit_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009238','00000000-0000-4000-8000-000000009231',
  '00000000-0000-4000-8000-000000009242','00000000-0000-4000-8000-000000009233',
  'fixture',1,null,null,'{}','[]',null,'integrated_blueprint_v1',null
  )->>'sqlstate','P0001','integrated rejection is a confirmed rollback, not an ambiguous transport failure');
update public.outline_accept_runs set worker_lease_expires_at = now() - interval '1 second', worker_attempts = 4
  where id = '00000000-0000-4000-8000-000000009238';
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009238','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009243')),
  0,'repeated transport interruptions surface a retry action instead of spinning forever');
select ok((select status='failed' and error LIKE 'acceptance_retry_needed:%' and worker_token is null and
  request_json='{"acceptance_contract_version":1}'::jsonb
  from public.outline_accept_runs where id='00000000-0000-4000-8000-000000009238'),
  'bounded recovery retains the original paid draft for explicit same-run retry');
update public.outline_accept_runs set worker_lease_expires_at = now() - interval '1 second'
  where id = '00000000-0000-4000-8000-000000009236';
select is(public.commit_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231',
  '00000000-0000-4000-8000-000000009241','00000000-0000-4000-8000-000000009233',
  'fixture',1,null,null,'{}','[]')->>'status', 'superseded','expired worker cannot commit before takeover');
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009242')),
  1,'returning owner can resume the exact same job once its lease expires');
select is(public.commit_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231',
  '00000000-0000-4000-8000-000000009241','00000000-0000-4000-8000-000000009233',
  'fixture',1,null,null,'{}','[]')->>'status', 'superseded','old token cannot commit after takeover');
select is(public.commit_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231',
  '00000000-0000-4000-8000-000000009242','00000000-0000-4000-8000-000000009233',
  'fixture',1,null,null,'{}',
  '[{"id":"00000000-0000-4000-8000-000000009239","position":0,"title":"Fixture title","summary":"Fixture summary","core_summary":"Locked core","expanded_summary":"Fixture summary","container":"chapter"}]'
  )->>'status','completed','current token commits the original section under the lease fence');
select is((select count(*)::integer from public.outline_sections
  where outline_id='00000000-0000-4000-8000-000000009233'), 1,'exactly one relational section exists');
select is((select core_summary from public.outline_sections
  where id='00000000-0000-4000-8000-000000009239'), 'Locked core','retained the reviewed core');
select ok((select worker_token is null and worker_lease_expires_at is null and status='completed'
  from public.outline_accept_runs where id='00000000-0000-4000-8000-000000009236'), 'receipt remained completed and the lease cleared');
select is((select count(*)::integer from public.claim_outline_accept_run_leased(
  '00000000-0000-4000-8000-000000009236','00000000-0000-4000-8000-000000009231','00000000-0000-4000-8000-000000009243')),
  0,'completed acceptance is not replayed on reopen');
reset role;
select * from finish();
rollback;
