-- Runtime acceptance contract for integrated_blueprint_v1.
-- Run with: supabase db test --local supabase/tests/database/integrated_story_blueprint_acceptance.test.sql

\set ON_ERROR_STOP on
begin;
select plan(31);

select ok(to_regprocedure('public.commit_integrated_outline_accept_run(uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)') is not null,
  'integrated acceptance RPC exists');
select ok(not has_function_privilege('public', 'public.commit_integrated_outline_accept_run(uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)', 'execute'),
  'PUBLIC cannot execute integrated acceptance RPC');
select ok(not has_function_privilege('anon', 'public.commit_integrated_outline_accept_run(uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)', 'execute'),
  'anon cannot execute integrated acceptance RPC');
select ok(not has_function_privilege('authenticated', 'public.commit_integrated_outline_accept_run(uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)', 'execute'),
  'authenticated cannot execute integrated acceptance RPC');

insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-000000008901', 'authenticated', 'authenticated', 'integrated-acceptance@example.invalid');

insert into public.story_arcs(id, user_id, local_project_id, lineage_id)
values ('00000000-0000-4000-8000-000000008908', '00000000-0000-4000-8000-000000008901', 'INTEGRATED-PROJECT-8901', '00000000-0000-4000-8000-000000008903');
insert into public.story_arc_beats(id, story_arc_id, position, role, label, details)
values ('00000000-0000-4000-8000-000000008909', '00000000-0000-4000-8000-000000008908', 0, 'setup', 'Opening', 'Fixture opening'),
       ('00000000-0000-4000-8000-000000008910', '00000000-0000-4000-8000-000000008908', 1, 'turn', 'Turn', 'Fixture turn');

insert into public.outlines (id, user_id, local_project_id, lineage_id, story_arc_id, name)
values ('00000000-0000-4000-8000-000000008902', '00000000-0000-4000-8000-000000008901', 'INTEGRATED-PROJECT-8901', '00000000-0000-4000-8000-000000008903', '00000000-0000-4000-8000-000000008908', 'Integrated fixture');

insert into public.outline_accept_runs (id, user_id, outline_id, project_id, idempotency_key, request_json, status)
values ('00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902', 'INTEGRATED-PROJECT-8901', 'integrated-acceptance-8901', '{}'::jsonb, 'running');

insert into public.outline_suggestion_runs (id, user_id, request_json, status, suggestions, completed_at, planning_path, story_blueprint, story_blueprint_raw_response)
values (
  '00000000-0000-4000-8000-000000008905',
  '00000000-0000-4000-8000-000000008901',
  jsonb_build_object('outline_id', '00000000-0000-4000-8000-000000008902', 'project_id', 'INTEGRATED-PROJECT-8901', 'planningPath', 'integrated_blueprint_v1', 'recipe', jsonb_build_object('schema', 'cathedralos.prompt_pack_export', 'version', 1, 'project', jsonb_build_object('id', 'INTEGRATED-PROJECT-8901'), 'promptPack', jsonb_build_object('id', 'recipe-8901', 'name', 'Integrated fixture'))),
  'completed',
  jsonb_build_array(
    jsonb_build_object('title', 'The First Turn', 'summary', 'A choice changes the route', 'container', 'scene', 'pov', 'thirdPersonLimited', 'terminalBeat', 'The door closes', 'entryState', 'The door is open', 'dramaticEvent', 'Mara chooses the route', 'resultingChange', 'The route is binding', 'terminalState', 'The door closes', 'storyArcBeatID', '00000000-0000-4000-8000-000000008909', 'recipeRequirementIDs', jsonb_build_array(), 'blueprintSectionID', 'section-1', 'sourceBlueprintSectionIDs', jsonb_build_array('section-1', 'section-2'), 'plannedWordRange', jsonb_build_object('targetWords', 1200, 'minWords', 1000, 'maxWords', 1400)),
    jsonb_build_object('title', 'The Second Turn', 'summary', 'The route exacts a cost', 'container', 'scene', 'pov', 'thirdPersonLimited', 'terminalBeat', 'The map tears', 'entryState', 'The route is binding', 'dramaticEvent', 'Mara tears the map', 'resultingChange', 'The city loses its name', 'terminalState', 'The map is torn', 'storyArcBeatID', '00000000-0000-4000-8000-000000008910', 'recipeRequirementIDs', jsonb_build_array(), 'blueprintSectionID', 'section-3', 'sourceBlueprintSectionIDs', jsonb_build_array('section-3'), 'plannedWordRange', jsonb_build_object('targetWords', 1200, 'minWords', 1000, 'maxWords', 1400))
  ),
  now(), 'integrated_blueprint_v1',
  jsonb_build_object('schema', 'cathedralos.story_blueprint', 'version', 1, 'sections', jsonb_build_array(jsonb_build_object('id', 'section-1', 'arcBeatID', '00000000-0000-4000-8000-000000008909'), jsonb_build_object('id', 'section-2', 'arcBeatID', '00000000-0000-4000-8000-000000008909'), jsonb_build_object('id', 'section-3', 'arcBeatID', '00000000-0000-4000-8000-000000008910'))),
  '{"complete":"fixture"}'
);

-- Exercise the real provider-attempt settlement boundary that the worker uses
-- before the atomic acceptance boundary below. These rows model controlled
-- provider responses without making live provider calls.
insert into public.user_entitlements(user_id, monthly_credit_allowance, purchased_credit_balance)
values ('00000000-0000-4000-8000-000000008901', 20, 0)
on conflict (user_id) do update set monthly_credit_allowance = 20, purchased_credit_balance = 0;
insert into public.generation_provider_attempts(
  user_id, purpose, action, feature_run_id, billing_idempotency_key, attempt_key,
  logical_stage_key, attempt_ordinal, model_name, status
) values
  ('00000000-0000-4000-8000-000000008901', 'outline-suggestion', 'integrated-blueprint-creative', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:creative', 'integrated-acceptance-provider:creative', 'integrated-creative', 1, 'fixture-luna', 'started'),
  ('00000000-0000-4000-8000-000000008901', 'outline-suggestion', 'integrated-blueprint-extraction-global', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:global', 'integrated-acceptance-provider:global', 'integrated-global', 1, 'fixture-sol', 'started'),
  ('00000000-0000-4000-8000-000000008901', 'outline-suggestion', 'integrated-blueprint-extraction-batch-0', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:batch-0', 'integrated-acceptance-provider:batch-0', 'integrated-batch-0', 1, 'fixture-sol', 'started');

select is((select settlement_status from public.settle_outline_provider_attempt(
  '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:creative', 'settled', 'integrated-blueprint-creative', 'outline-suggestion', 'fixture-luna', 1, 100, 100, 'stop', 16000)), 'settled', 'creative provider attempt settles through the real billing RPC');
select is((select settlement_status from public.settle_outline_provider_attempt(
  '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:global', 'settled', 'integrated-blueprint-extraction-global', 'outline-suggestion', 'fixture-sol', 1, 100, 100, 'stop', 16000)), 'settled', 'global extraction provider attempt settles through the real billing RPC');
select is((select settlement_status from public.settle_outline_provider_attempt(
  '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:batch-0', 'settled', 'integrated-blueprint-extraction-batch-0', 'outline-suggestion', 'fixture-sol', 1, 100, 100, 'stop', 16000)), 'settled', 'source extraction provider attempt settles through the real billing RPC');
select is((select settlement_status from public.settle_outline_provider_attempt(
  '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008905', 'integrated-acceptance-provider:batch-0', 'settled', 'integrated-blueprint-extraction-batch-0', 'outline-suggestion', 'fixture-sol', 1, 100, 100, 'stop', 16000)), 'duplicate', 'replaying a settled provider attempt does not charge twice');
select is((select count(*)::integer from public.generation_provider_attempts where feature_run_id = '00000000-0000-4000-8000-000000008905' and attempt_key like 'integrated-acceptance-provider:%'), 3, 'controlled lifecycle has exactly three provider dispatch records');
select is((select count(*)::integer from public.generation_provider_attempts where feature_run_id = '00000000-0000-4000-8000-000000008905' and status = 'settled'), 3, 'all controlled provider dispatches have durable settlement records');
select is((select count(*)::integer from public.generation_usage_events where user_id = '00000000-0000-4000-8000-000000008901' and idempotency_key like 'integrated-acceptance-provider:%'), 3, 'provider settlement idempotency creates one usage event per dispatch');
select is((select count(*)::integer from public.user_credit_ledger where user_id = '00000000-0000-4000-8000-000000008901' and metadata->>'usage_event_id' in (select id::text from public.generation_usage_events where idempotency_key like 'integrated-acceptance-provider:%')), 3, 'provider settlement creates one credit debit per dispatch');

\set recipe '{"schema":"cathedralos.prompt_pack_export","version":1,"project":{"id":"INTEGRATED-PROJECT-8901"},"promptPack":{"id":"recipe-8901","name":"Integrated fixture"}}'
\set blueprint '{"schema":"cathedralos.story_blueprint","version":1,"sections":[{"id":"section-1","arcBeatID":"00000000-0000-4000-8000-000000008909"},{"id":"section-2","arcBeatID":"00000000-0000-4000-8000-000000008909"},{"id":"section-3","arcBeatID":"00000000-0000-4000-8000-000000008910"}]}'
\set sections '[{"id":"00000000-0000-4000-8000-000000008906","position":0,"title":"The First Turn","summary":"A choice changes the route","container":"scene","pov":"thirdPersonLimited","terminal_beat":"The door closes","entry_state":"The door is open","dramatic_event":"Mara chooses the route","resulting_change":"The route is binding","terminal_state":"The door closes","story_arc_beat_id":"00000000-0000-4000-8000-000000008909","recipe_requirement_ids":[],"blueprint_section_id":"section-1","target_words":1200,"target_words_min":1000,"target_words_max":1400},{"id":"00000000-0000-4000-8000-000000008907","position":1,"title":"The Second Turn","summary":"The route exacts a cost","container":"scene","pov":"thirdPersonLimited","terminal_beat":"The map tears","entry_state":"The route is binding","dramatic_event":"Mara tears the map","resulting_change":"The city loses its name","terminal_state":"The map is torn","story_arc_beat_id":"00000000-0000-4000-8000-000000008910","recipe_requirement_ids":[],"blueprint_section_id":"section-3","target_words":1200,"target_words_min":1000,"target_words_max":1400}]'

set local role service_role;
select is((public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', :'recipe'::jsonb, :'sections'::jsonb,
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', :'blueprint'::jsonb)->>'status'),
  'completed', 'complete authoritative package succeeds');
select is((select title from public.outline_sections where id = '00000000-0000-4000-8000-000000008906'), 'The First Turn', 'accepted section persists narrative fields');
select is((select target_words from public.outline_sections where id = '00000000-0000-4000-8000-000000008906'), 1200, 'authoritative target words persist');
select is((select target_words_min from public.outline_sections where id = '00000000-0000-4000-8000-000000008906'), 1000, 'authoritative minimum words persist');
select is((select target_words_max from public.outline_sections where id = '00000000-0000-4000-8000-000000008906'), 1400, 'authoritative maximum words persist');
select is((select blueprint_section_id from public.outline_sections where id = '00000000-0000-4000-8000-000000008906'), 'section-1', 'blueprint section identity persists');
select is((select count(*)::integer from public.outline_sections where outline_id = '00000000-0000-4000-8000-000000008902'), 2, 'consolidated package persists exactly two application sections');
select is((select story_blueprint_mappings->0->>'sourceSectionIDs' from public.outlines where id = '00000000-0000-4000-8000-000000008902'), '["section-1", "section-2"]', 'consolidation source mapping persists');
select is((select jsonb_array_length(story_blueprint->'sections') from public.outlines where id = '00000000-0000-4000-8000-000000008902'), 3, 'original creative blueprint remains preserved');
select is((select planning_path from public.outlines where id = '00000000-0000-4000-8000-000000008902'), 'integrated_blueprint_v1', 'accepted outline preserves planning path');
select throws_ok($sql$insert into public.outline_sections(id, outline_id, position, title, blueprint_section_id)
  values ('00000000-0000-4000-8000-000000008911', '00000000-0000-4000-8000-000000008902', 99, 'Invalid integrated section', 'invalid-null-arc')$sql$,
  'Integrated outline section must reference a beat on the outline Story Arc', 'database guard rejects a null integrated Story Arc beat');
insert into public.outlines(id, user_id, local_project_id, lineage_id, name)
values ('00000000-0000-4000-8000-000000008912', '00000000-0000-4000-8000-000000008901', 'INTEGRATED-PROJECT-8901', '00000000-0000-4000-8000-000000008914', 'Legacy fixture');
insert into public.outline_sections(id, outline_id, position, title)
values ('00000000-0000-4000-8000-000000008913', '00000000-0000-4000-8000-000000008912', 0, 'Legacy section');
select throws_ok($sql$update public.outlines set planning_path = 'integrated_blueprint_v1' where id = '00000000-0000-4000-8000-000000008912'$sql$,
  'Integrated outline section must reference a beat on the outline Story Arc', 'database guard rejects upgrading an outline with invalid existing sections');
select is((select status from public.outline_accept_runs where id = '00000000-0000-4000-8000-000000008904'), 'completed', 'acceptance run completes');
select is((public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', :'recipe'::jsonb, :'sections'::jsonb,
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', :'blueprint'::jsonb)->>'status'),
  'completed', 'identical acceptance retry is idempotent');
select throws_ok(format($sql$select public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', %L::jsonb, '[]'::jsonb,
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', %L::jsonb)$sql$, :'recipe', :'blueprint'),
  'Integrated acceptance requires sections', 'truncated package is rejected');
select throws_ok(format($sql$select public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', %L::jsonb, jsonb_set(%L::jsonb, '{0,container}', '"chapter"'::jsonb),
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', %L::jsonb)$sql$, :'recipe', :'sections', :'blueprint'),
  'Integrated section content or word allocation differs from the authoritative package: section-1', 'altered container is rejected');
select throws_ok(format($sql$select public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', %L::jsonb, jsonb_set(%L::jsonb, '{0,blueprint_section_id}', '"unknown"'::jsonb),
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', %L::jsonb)$sql$, :'recipe', :'sections', :'blueprint'),
  'Integrated section order or membership differs from the authoritative package', 'unknown blueprint identifier is rejected');
select throws_ok(format($sql$select public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', jsonb_set(%L::jsonb, '{project,id}', '"WRONG-PROJECT"'::jsonb), %L::jsonb,
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', %L::jsonb)$sql$, :'recipe', :'sections', :'blueprint'),
  'Client source recipe does not match the authoritative suggestion run', 'mismatched source recipe is rejected');
select throws_ok(format($sql$select public.commit_integrated_outline_accept_run(
  '00000000-0000-4000-8000-000000008904', '00000000-0000-4000-8000-000000008901', '00000000-0000-4000-8000-000000008902',
  'fixture-hash', 1, 'recipe-8901', 'Integrated fixture', %L::jsonb, jsonb_set(%L::jsonb, '{0,target_words}', '1300'::jsonb),
  '00000000-0000-4000-8000-000000008905', 'integrated_blueprint_v1', %L::jsonb)$sql$, :'recipe', :'sections', :'blueprint'),
  'Integrated section content or word allocation differs from the authoritative package: section-1', 'altered allocation is rejected');
select * from finish();
rollback;
