-- Isolated StoryDonkey experiment. Legacy planning rows remain readable and
-- continue using their existing stages; these columns only identify and carry
-- the optional integrated blueprint path.
alter table public.outline_suggestion_runs
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb,
  add column if not exists story_blueprint_raw_response text;

alter table public.outlines
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb;

alter table public.outline_sections
  add column if not exists blueprint_section_id text;

create index if not exists outline_sections_blueprint_section_idx
  on public.outline_sections(outline_id, blueprint_section_id)
  where blueprint_section_id is not null;

comment on column public.outline_suggestion_runs.story_blueprint is
  'Complete paid integrated StoryDonkey blueprint; retained before technical packaging.';
comment on column public.outlines.story_blueprint is
  'Accepted authoritative StoryDonkey blueprint, distinct from authored recipe and realized memory.';

comment on column public.outline_suggestion_runs.story_blueprint_raw_response is
  'Original integrated creative provider response captured before billing settlement.';

comment on column public.outline_sections.blueprint_section_id is
  'Stable originating Story Blueprint section identity; independent of persisted section UUID, title, and position.';

-- Integrated acceptance extends the existing authoritative acceptance RPC inside
-- the same PostgreSQL transaction. The inner RPC performs the established
-- recipe/section writes; this wrapper validates the paid source run and then
-- persists blueprint metadata and section identity mappings before returning.
create or replace function public.commit_integrated_outline_accept_run(
  p_run_id uuid,
  p_user_id uuid,
  p_outline_id uuid,
  p_recipe_hash text,
  p_recipe_version integer,
  p_recipe_prompt_pack_id text,
  p_recipe_prompt_pack_name text,
  p_source_recipe_json jsonb,
  p_sections jsonb,
  p_suggestion_run_id uuid,
  p_planning_path text,
  p_story_blueprint jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_run public.outline_suggestion_runs%rowtype;
  v_outline public.outlines%rowtype;
  v_result jsonb;
  v_section jsonb;
  v_blueprint_id text;
  v_section_id uuid;
  v_expected jsonb;
  v_index integer := 0;
begin
  if p_planning_path <> 'integrated_blueprint_v1' then
    raise exception 'Integrated acceptance requires integrated_blueprint_v1';
  end if;
  if p_suggestion_run_id is null or p_story_blueprint is null then
    raise exception 'Integrated acceptance requires the authoritative suggestion run and blueprint';
  end if;

  select * into v_run
    from public.outline_suggestion_runs
   where id = p_suggestion_run_id
     and user_id = p_user_id
   for update;
  if not found then
    raise exception 'Suggestion run not found or not owned by user';
  end if;
  if v_run.status <> 'completed' or v_run.story_blueprint is null then
    raise exception 'Suggestion run has no completed authoritative blueprint';
  end if;
  if coalesce(v_run.planning_path, 'legacy_v1') <> p_planning_path then
    raise exception 'Suggestion run planning path mismatch';
  end if;
  if v_run.request_json->>'outline_id' <> p_outline_id::text
     or v_run.request_json->>'project_id' <> (select project_id::text from public.outlines where id = p_outline_id) then
    raise exception 'Suggestion run does not belong to the requested outline and project';
  end if;
  if v_run.story_blueprint <> p_story_blueprint then
    raise exception 'Client blueprint does not match the authoritative suggestion run';
  end if;
  if v_run.request_json->'recipe' is distinct from p_source_recipe_json then
    raise exception 'Client source recipe does not match the authoritative suggestion run';
  end if;
  if jsonb_typeof(p_sections) <> 'array' or jsonb_array_length(p_sections) = 0 then
    raise exception 'Integrated acceptance requires sections';
  end if;

  select * into v_outline from public.outlines
   where id = p_outline_id and user_id = p_user_id for update;
  if not found then raise exception 'Outline not found or not owned by user'; end if;
  if v_outline.planning_path <> 'legacy_v1'
     and (v_outline.planning_path <> p_planning_path or v_outline.story_blueprint <> p_story_blueprint) then
    raise exception 'Outline already has a different accepted planning path or blueprint';
  end if;

  select public.commit_outline_accept_run(
    p_run_id, p_user_id, p_outline_id, p_recipe_hash, p_recipe_version,
    p_recipe_prompt_pack_id, p_recipe_prompt_pack_name, p_source_recipe_json,
    p_sections
  ) into v_result;
  if coalesce(v_result->>'status', '') = 'failed' then
    raise exception 'Underlying outline acceptance failed: %', v_result->>'error';
  end if;

  update public.outlines
     set story_blueprint = coalesce(v_outline.story_blueprint, p_story_blueprint),
         planning_path = p_planning_path,
         updated_at = now()
   where id = p_outline_id;

  for v_section in select value from jsonb_array_elements(p_sections)
  loop
    v_index := v_index + 1;
    v_blueprint_id := nullif(v_section->>'blueprint_section_id', '');
    if v_blueprint_id is null then
      raise exception 'Integrated section is missing blueprint_section_id';
    end if;
    if not exists (
      select 1 from jsonb_array_elements(p_story_blueprint->'sections') item
       where item->>'id' = v_blueprint_id
    ) then
      raise exception 'Unknown blueprint section identity: %', v_blueprint_id;
    end if;
    v_expected := v_run.suggestions->(v_index - 1);
    if v_expected is null or v_expected->>'blueprintSectionID' <> v_blueprint_id then
      raise exception 'Integrated section order or membership differs from the authoritative package';
    end if;
    if v_section->>'title' is distinct from v_expected->>'title'
       or v_section->>'summary' is distinct from v_expected->>'summary'
       or v_section->>'entry_state' is distinct from v_expected->>'entryState'
       or v_section->>'dramatic_event' is distinct from v_expected->>'dramaticEvent'
       or v_section->>'resulting_change' is distinct from v_expected->>'resultingChange'
       or v_section->>'terminal_state' is distinct from v_expected->>'terminalState'
       or v_section->>'story_arc_beat_id' is distinct from v_expected->>'storyArcBeatID'
       or v_section->>'target_words' is distinct from coalesce(v_expected->'plannedWordRange'->>'targetWords', ((coalesce(v_expected->'plannedWordRange'->>'minWords', '0')::integer + coalesce(v_expected->'plannedWordRange'->>'maxWords', '0')::integer) / 2)::text)
       or v_section->>'target_words_min' is distinct from v_expected->'plannedWordRange'->>'minWords'
       or v_section->>'target_words_max' is distinct from v_expected->'plannedWordRange'->>'maxWords' then
      raise exception 'Integrated section content or word allocation differs from the authoritative package: %', v_blueprint_id;
    end if;
    v_section_id := (v_section->>'id')::uuid;
    update public.outline_sections
       set blueprint_section_id = v_blueprint_id, updated_at = now()
     where id = v_section_id and outline_id = p_outline_id;
    if not found then raise exception 'Accepted section was not persisted: %', v_section_id; end if;
  end loop;
  return v_result;
end;
$$;

grant execute on function public.commit_integrated_outline_accept_run(
  uuid, uuid, uuid, text, integer, text, text, jsonb, jsonb, uuid, text, jsonb
) to service_role;
