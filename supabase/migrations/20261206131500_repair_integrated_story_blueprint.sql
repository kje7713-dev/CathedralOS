-- Isolated StoryDonkey experiment. Legacy planning rows remain readable and
-- continue using their existing stages; these columns only identify and carry
-- the optional integrated blueprint path.
alter table public.outline_suggestion_runs
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb,
  add column if not exists story_blueprint_raw_response text;

alter table public.outlines
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb,
  add column if not exists story_blueprint_mappings jsonb;

alter table public.outline_sections
  add column if not exists blueprint_section_id text;

create index if not exists outline_sections_blueprint_section_idx
  on public.outline_sections(outline_id, blueprint_section_id)
  where blueprint_section_id is not null;

comment on column public.outline_suggestion_runs.story_blueprint is
  'Complete paid integrated StoryDonkey blueprint; retained before technical packaging.';
comment on column public.outlines.story_blueprint is
  'Accepted authoritative StoryDonkey blueprint, distinct from authored recipe and realized memory.';

comment on column public.outlines.story_blueprint_mappings is
  'Deterministic source-to-packaged section mappings; separate from the original authoritative blueprint.';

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
  v_accept_run public.outline_accept_runs%rowtype;
  v_run public.outline_suggestion_runs%rowtype;
  v_outline public.outlines%rowtype;
  v_result jsonb;
  v_section jsonb;
  v_blueprint_id text;
  v_section_id uuid;
  v_expected jsonb;
  v_index integer := 0;
  v_expected_count integer;
  v_seen_blueprint_ids text[] := '{}'::text[];
  v_seen_source_blueprint_ids text[] := '{}'::text[];
  v_seen_section_ids uuid[] := '{}'::uuid[];
  v_source_blueprint_id text;
  v_source_blueprint_ids text[];
begin
  if p_planning_path <> 'integrated_blueprint_v1' then
    raise exception 'Integrated acceptance requires integrated_blueprint_v1';
  end if;
  if p_suggestion_run_id is null or p_story_blueprint is null then
    raise exception 'Integrated acceptance requires the authoritative suggestion run and blueprint';
  end if;

  select * into v_outline
    from public.outlines
   where id = p_outline_id and user_id = p_user_id
   for update;
  if not found then
    raise exception 'Outline not found or not owned by user';
  end if;
  if p_source_recipe_json is null
     or p_recipe_hash is null
     or p_recipe_prompt_pack_id is null
     or p_recipe_prompt_pack_name is null then
    raise exception 'Integrated acceptance requires complete recipe provenance';
  end if;

  select * into v_accept_run
    from public.outline_accept_runs
   where id = p_run_id
     and user_id = p_user_id
     and outline_id = p_outline_id
     and project_id is not distinct from v_outline.local_project_id
   for update;
  if not found then
    raise exception 'Acceptance run not found or provenance does not match';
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
  if v_run.request_json->>'outline_id' is distinct from p_outline_id::text
     or v_run.request_json->>'project_id' is distinct from v_outline.local_project_id then
    raise exception 'Suggestion run does not belong to the requested outline and project';
  end if;
  if v_run.request_json->>'planningPath' is distinct from p_planning_path
     and v_run.request_json->>'planning_path' is distinct from p_planning_path then
    raise exception 'Suggestion run request planning path mismatch';
  end if;
  if v_run.story_blueprint is distinct from p_story_blueprint then
    raise exception 'Client blueprint does not match the authoritative suggestion run';
  end if;
  if v_run.request_json->'recipe' is distinct from p_source_recipe_json then
    raise exception 'Client source recipe does not match the authoritative suggestion run';
  end if;
  if jsonb_typeof(v_run.suggestions) <> 'array'
     or jsonb_typeof(p_story_blueprint->'sections') <> 'array' then
    raise exception 'Authoritative integrated package is missing sections';
  end if;
  v_expected_count := jsonb_array_length(v_run.suggestions);
  -- The creative blueprint and packaged application outline intentionally have
  -- different cardinality when deterministic consolidation removes an exact
  -- duplicate. Validate the persisted source mapping instead of requiring
  -- equal counts: every original source section must map exactly once to a
  -- packaged suggestion, and every packaged suggestion must name a valid
  -- retained source section.
  for v_expected in select value from jsonb_array_elements(v_run.suggestions)
  loop
    v_blueprint_id := nullif(v_expected->>'blueprintSectionID', '');
    if v_blueprint_id is null then
      raise exception 'Packaged suggestion is missing blueprintSectionID';
    end if;
    v_source_blueprint_ids := array(
      select jsonb_array_elements_text(
        coalesce(v_expected->'sourceBlueprintSectionIDs', jsonb_build_array(v_blueprint_id))
      )
    );
    if cardinality(v_source_blueprint_ids) = 0 then
      raise exception 'Packaged suggestion has no source blueprint sections: %', v_blueprint_id;
    end if;
    foreach v_source_blueprint_id in array v_source_blueprint_ids
    loop
      if not exists (
        select 1 from jsonb_array_elements(p_story_blueprint->'sections') source_section
         where source_section->>'id' = v_source_blueprint_id
      ) then
        raise exception 'Packaged suggestion references unknown source blueprint section: %', v_source_blueprint_id;
      end if;
      if v_source_blueprint_id = any(v_seen_source_blueprint_ids) then
        raise exception 'Source blueprint section is mapped more than once: %', v_source_blueprint_id;
      end if;
      v_seen_source_blueprint_ids := array_append(v_seen_source_blueprint_ids, v_source_blueprint_id);
    end loop;
  end loop;
  if cardinality(v_seen_source_blueprint_ids) <> jsonb_array_length(p_story_blueprint->'sections') then
    raise exception 'Packaged source mappings do not cover the authoritative blueprint';
  end if;
  if jsonb_typeof(p_sections) <> 'array'
     or jsonb_array_length(p_sections) <> v_expected_count
     or v_expected_count = 0 then
    raise exception 'Integrated acceptance requires sections';
  end if;
  if v_outline.planning_path <> 'legacy_v1'
     and (v_outline.planning_path is distinct from p_planning_path
          or v_outline.story_blueprint is distinct from p_story_blueprint) then
    raise exception 'Outline already has a different accepted planning path or blueprint';
  end if;

  -- Validate the complete authoritative package before invoking the legacy
  -- persistence primitive. The client may provide identities, but it may not
  -- truncate, reorder, duplicate, or alter any creative or allocation field.
  for v_section in select value from jsonb_array_elements(p_sections)
  loop
    v_index := v_index + 1;
    if v_section->>'id' is null then
      raise exception 'Integrated section has an invalid persisted identifier';
    end if;
    v_section_id := (v_section->>'id')::uuid;
    v_blueprint_id := nullif(v_section->>'blueprint_section_id', '');
    if v_blueprint_id is null then
      raise exception 'Integrated section is missing blueprint_section_id';
    end if;
    if v_blueprint_id = any(v_seen_blueprint_ids) then
      raise exception 'Duplicate blueprint section identifier: %', v_blueprint_id;
    end if;
    if v_section_id = any(v_seen_section_ids) then
      raise exception 'Duplicate persisted section identifier: %', v_section_id;
    end if;
    v_seen_blueprint_ids := array_append(v_seen_blueprint_ids, v_blueprint_id);
    v_seen_section_ids := array_append(v_seen_section_ids, v_section_id);
    v_expected := v_run.suggestions->(v_index - 1);
    if v_expected is null or v_expected->>'blueprintSectionID' is distinct from v_blueprint_id then
      raise exception 'Integrated section order or membership differs from the authoritative package';
    end if;
    if v_section->>'position' is null
       or (v_index > 1 and (v_section->>'position')::integer <= ((p_sections->(v_index - 2))->>'position')::integer) then
      raise exception 'Integrated section positions must be strictly increasing';
    end if;
    if v_section->>'title' is distinct from v_expected->>'title'
       or v_section->>'summary' is distinct from v_expected->>'summary'
       or v_section->>'container' is distinct from v_expected->>'container'
       or v_section->>'pov' is distinct from v_expected->>'pov'
       or v_section->>'terminal_beat' is distinct from v_expected->>'terminalBeat'
       or v_section->>'entry_state' is distinct from v_expected->>'entryState'
       or v_section->>'dramatic_event' is distinct from v_expected->>'dramaticEvent'
       or v_section->>'resulting_change' is distinct from v_expected->>'resultingChange'
       or v_section->>'terminal_state' is distinct from v_expected->>'terminalState'
       or v_section->>'story_arc_beat_id' is distinct from v_expected->>'storyArcBeatID'
       or v_section->'recipe_requirement_ids' is distinct from v_expected->'recipeRequirementIDs'
       or v_section->>'target_words' is distinct from coalesce(v_expected->'plannedWordRange'->>'targetWords', ((coalesce(v_expected->'plannedWordRange'->>'minWords', '0')::integer + coalesce(v_expected->'plannedWordRange'->>'maxWords', '0')::integer) / 2)::text)
       or v_section->>'target_words_min' is distinct from v_expected->'plannedWordRange'->>'minWords'
       or v_section->>'target_words_max' is distinct from v_expected->'plannedWordRange'->>'maxWords' then
      raise exception 'Integrated section content or word allocation differs from the authoritative package: %', v_blueprint_id;
    end if;
  end loop;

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
         story_blueprint_mappings = coalesce(
           v_outline.story_blueprint_mappings,
           (select coalesce(jsonb_agg(jsonb_build_object(
             'packagedSectionID', suggestion->>'blueprintSectionID',
             'sourceSectionIDs', coalesce(suggestion->'sourceBlueprintSectionIDs', jsonb_build_array(suggestion->>'blueprintSectionID'))
           ) order by ordinal), '[]'::jsonb)
              from jsonb_array_elements(v_run.suggestions) with ordinality as items(suggestion, ordinal))
         ),
         planning_path = p_planning_path,
         updated_at = now()
   where id = p_outline_id;

  v_index := 0;
  for v_section in select value from jsonb_array_elements(p_sections)
  loop
    v_index := v_index + 1;
    v_blueprint_id := nullif(v_section->>'blueprint_section_id', '');
    v_section_id := (v_section->>'id')::uuid;
    update public.outline_sections
       set position = (v_section->>'position')::integer,
           container = v_section->>'container',
           pov = v_section->>'pov',
           terminal_beat = v_section->>'terminal_beat',
           entry_state = v_section->>'entry_state',
           dramatic_event = v_section->>'dramatic_event',
           resulting_change = v_section->>'resulting_change',
           terminal_state = v_section->>'terminal_state',
           target_words = (v_section->>'target_words')::integer,
           target_words_min = (v_section->>'target_words_min')::integer,
           target_words_max = (v_section->>'target_words_max')::integer,
           recipe_requirement_ids = v_section->'recipe_requirement_ids',
           blueprint_section_id = v_blueprint_id,
           updated_at = now()
     where id = v_section_id and outline_id = p_outline_id;
    if not found then raise exception 'Accepted section was not persisted: %', v_section_id; end if;
  end loop;
  return v_result;
end;
$$;

grant execute on function public.commit_integrated_outline_accept_run(
  uuid, uuid, uuid, text, integer, text, text, jsonb, jsonb, uuid, text, jsonb
) to service_role;
grant select, update on public.outlines to service_role;
grant select, insert, update on public.outline_sections to service_role;
grant select, update on public.outline_accept_runs to service_role;
grant select, update on public.outline_suggestion_runs to service_role;
revoke all on function public.commit_integrated_outline_accept_run(
  uuid, uuid, uuid, text, integer, text, text, jsonb, jsonb, uuid, text, jsonb
) from public, anon, authenticated;
grant execute on function public.commit_integrated_outline_accept_run(
  uuid, uuid, uuid, text, integer, text, text, jsonb, jsonb, uuid, text, jsonb
) to service_role;

