begin;
select plan(23);

insert into auth.users(id,email) values
  ('00000000-0000-0000-0000-000000009181','outline-revision@example.invalid'),
  ('00000000-0000-0000-0000-000000009190','outline-revision-other@example.invalid');
insert into public.outlines(id,user_id,local_project_id,lineage_id)
values ('00000000-0000-0000-0000-000000009182',
  '00000000-0000-0000-0000-000000009181','00000000-0000-0000-0000-000000009183',
  '00000000-0000-0000-0000-000000009184');
insert into public.outline_accept_runs(id,user_id,outline_id,project_id,idempotency_key,request_json,status)
values ('00000000-0000-0000-0000-000000009185','00000000-0000-0000-0000-000000009181',
  '00000000-0000-0000-0000-000000009182','00000000-0000-0000-0000-000000009183',
  'acceptance-fixture','{"acceptance_contract_version":1}','running');

select is(public.commit_outline_accept_run(
  '00000000-0000-0000-0000-000000009185','00000000-0000-0000-0000-000000009181',
  '00000000-0000-0000-0000-000000009182','fixture',1,null,null,'{}',
  '[{"id":"00000000-0000-0000-0000-000000009186","title":"Accepted","summary":"Expanded original",
  "core_summary":"Locked original","expanded_summary":"Expanded original","dramatic_event":"A decision",
  "resulting_change":"A consequence","container":"chapter","target_words":3900,"target_words_min":3500,"target_words_max":4100}]'
)->>'status','completed','legacy acceptance commits the reviewed section');
select is((select target_words from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  3900,'reviewed word budget is not replaced by the container default');
select is((select target_words_max from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  4100,'reviewed word range is preserved');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-000000009181';

select ok(not has_table_privilege(current_user, 'public.outlines', 'UPDATE'),
  'the phone has no broad outline UPDATE permission');
select ok(not has_column_privilege(current_user, 'public.outlines', 'source_recipe_hash', 'UPDATE'),
  'the phone cannot update server-owned recipe provenance');
select throws_ok(
  $$update public.outlines set updated_at = now() where id = '00000000-0000-0000-0000-000000009182'$$,
  '42501', null, 'the lock-only grant does not allow even a timestamp update');
select ok(not has_table_privilege(current_user, 'public.outline_accept_runs', 'SELECT'),
  'the phone has no broad access to acceptance jobs');
select throws_ok(
  $$select request_json from public.outline_accept_runs where id = '00000000-0000-0000-0000-000000009185'$$,
  '42501', null, 'the phone cannot read raw acceptance requests');
select ok(not has_column_privilege('anon', 'public.outline_accept_runs', 'snapshot_acceptance_revision', 'SELECT'),
  'only authenticated owners can read the restricted receipt');

do $$
declare v_snapshot public.project_snapshots;
begin
  select * into v_snapshot from public.write_project_snapshot_canonical(
    '00000000-0000-0000-0000-000000009181','00000000-0000-0000-0000-000000009183',
    'cathedralos.project_schema',1,
    '{"project":{"id":"00000000-0000-0000-0000-000000009183","lineageID":"00000000-0000-0000-0000-000000009184","name":"Fixture"},"promptPacks":[{"id":"00000000-0000-0000-0000-000000009191","name":"Recipe fixture"}],"outlines":[
      {"id":"00000000-0000-0000-0000-000000009182","acceptanceRevision":"00000000-0000-0000-0000-000000009187",
        "sections":[{"id":"00000000-0000-0000-0000-000000009186","summary":"Stale","coreSummary":"Stale core","expandedSummary":"Stale expansion","position":8}]},
      {"id":"00000000-0000-0000-0000-000000009188","localProjectID":"00000000-0000-0000-0000-000000009183",
       "lineageID":"00000000-0000-0000-0000-000000009189","name":"Sibling","sections":[]}
    ]}'
  );
  perform set_config('test.outline_stale', (select snapshot_json from public.project_snapshots
    where local_project_id = '00000000-0000-0000-0000-000000009183')::text, true);

  select * into v_snapshot from public.write_project_snapshot_canonical(
    '00000000-0000-0000-0000-000000009181','00000000-0000-0000-0000-000000009183',
    'cathedralos.project_schema',1,
    '{"project":{"id":"00000000-0000-0000-0000-000000009183","lineageID":"00000000-0000-0000-0000-000000009184","name":"Fixture"},"outlines":[]}'
  );
  perform set_config('test.outline_empty', v_snapshot.snapshot_json::text, true);

  select * into v_snapshot from public.write_project_snapshot_canonical(
    '00000000-0000-0000-0000-000000009181','00000000-0000-0000-0000-000000009183',
    'cathedralos.project_schema',1,
    '{"project":{"id":"00000000-0000-0000-0000-000000009183","lineageID":"00000000-0000-0000-0000-000000009184","name":"Fixture"},"outlines":[
      {"id":"00000000-0000-0000-0000-000000009182","acceptanceRevision":"00000000-0000-0000-0000-000000009185",
       "sections":[{"id":"00000000-0000-0000-0000-000000009186","summary":"Deliberate edit","coreSummary":"Locked original","expandedSummary":"Deliberate edit","position":0}]}
    ]}'
  );
  perform set_config('test.outline_current', v_snapshot.snapshot_json::text, true);
end $$;

select is(current_setting('test.outline_stale')::jsonb #>> '{promptPacks,0,name}', 'Recipe fixture',
  'authenticated Recipe Save persists via the canonical RPC');
select is(current_setting('test.outline_stale')::jsonb #>> '{outlines,0,sections,0,summary}', 'Expanded original',
  'stale device cannot overwrite the accepted body even with the same ID');
select is(current_setting('test.outline_stale')::jsonb #>> '{outlines,0,sections,0,expandedSummary}', 'Expanded original',
  'stale device cannot overwrite the accepted expansion');
select is(current_setting('test.outline_stale')::jsonb #>> '{outlines,0,sections,0,position}', '0',
  'stale device cannot reorder the accepted plan');
select is(current_setting('test.outline_stale')::jsonb #>> '{outlines,0,acceptanceRevision}',
  '00000000-0000-0000-0000-000000009185','stale device is given the committed revision');
select is(current_setting('test.outline_stale')::jsonb #>> '{outlines,1,name}','Sibling',
  'updating the canonical outline does not erase a sibling');
select is(current_setting('test.outline_empty')::jsonb #>> '{outlines,0,id}',
  '00000000-0000-0000-0000-000000009182','empty upload does not lose the canonical outline shell');
select is(jsonb_array_length(current_setting('test.outline_empty')::jsonb #> '{outlines,0,sections}'), 1,
  'empty upload does not remove accepted sections');
select is(current_setting('test.outline_current')::jsonb #>> '{outlines,0,sections,0,coreSummary}', 'Locked original',
  'a deliberate expansion edit retains the allocation-owned core');
select is((select expanded_summary from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  'Deliberate edit','a deliberate edit from the current revision reaches relational prose input');

select is((select summary from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  'Deliberate edit','subsequent stale syncs restore the same accepted summary the editor saved');

-- Pre-receipt rows have no version marker. Legacy clients can still edit
-- after the deployment, including rows with split summaries already present.
reset role;
update public.outline_accept_runs set request_json='{}'
  where id='00000000-0000-0000-0000-000000009185';
set local role authenticated;

do $$
begin
  perform public.write_project_snapshot_canonical(
    '00000000-0000-0000-0000-000000009181','00000000-0000-0000-0000-000000009183',
    'cathedralos.project_schema',1,
    '{"project":{"id":"00000000-0000-0000-0000-000000009183","lineageID":"00000000-0000-0000-0000-000000009184","name":"Fixture"},"outlines":[
      {"id":"00000000-0000-0000-0000-000000009182","sections":[
        {"id":"00000000-0000-0000-0000-000000009186","summary":"Legacy author edit","position":0}]}
    ]}'
  );
end $$;
select is((select expanded_summary from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  'Legacy author edit','old clients can still edit a pre-receipt outline without a revision');
select is((select core_summary from public.outline_sections where id='00000000-0000-0000-0000-000000009186'),
  'Locked original','a legacy summary edit does not erase its locked core');

set local request.jwt.claim.sub = '00000000-0000-0000-0000-000000009190';
select is((select count(snapshot_acceptance_revision)::int from public.outline_accept_runs
  where id = '00000000-0000-0000-0000-000000009185'), 0,
  'another authenticated user cannot read the receipt');

select * from finish();
rollback;
