-- Preserve the reviewed legacy outline word contract and acceptance revision.
create or replace function public.commit_outline_accept_run(
  p_run_id uuid,
  p_user_id uuid,
  p_outline_id uuid,
  p_recipe_hash text,
  p_recipe_version integer,
  p_recipe_prompt_pack_id text,
  p_recipe_prompt_pack_name text,
  p_source_recipe_json jsonb,
  p_sections jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_outline public.outlines%rowtype;
  v_total integer;
  v_base_position integer;
  v_incoming_position integer;
  v_id uuid;
  v_sec jsonb;
  v_target_words integer;
  v_target_words_min integer;
  v_target_words_max integer;
  v_projected integer;
  v_min integer;
  v_max integer;
  v_parent_ids uuid[];
begin
  -- 1. Lock the target Outline for the transaction. SELECT ... FOR UPDATE
  --    prevents concurrent workers from racing the same outline.
  select * into v_outline
  from public.outlines
  where id = p_outline_id
    and user_id = p_user_id
  for update;
  if not found then
    raise exception 'Outline not found or not owned by user'
      using errcode = 'P0001';
  end if;

  -- 2. Recipe provenance under row lock.
  --    outline already has a hash AND it differs from p_recipe_hash = drift.
  if v_outline.source_recipe_hash is not null
     and v_outline.source_recipe_hash <> p_recipe_hash then
    raise exception 'Recipe hash drift: outline has % but request supplied %',
      v_outline.source_recipe_hash, p_recipe_hash
      using errcode = 'P0001';
  end if;
  if v_outline.source_recipe_hash is null then
    update public.outlines
       set source_recipe_json = p_source_recipe_json,
           source_recipe_hash = p_recipe_hash,
           source_recipe_version = p_recipe_version,
           source_prompt_pack_id = p_recipe_prompt_pack_id,
           source_prompt_pack_name = p_recipe_prompt_pack_name,
           updated_at = now()
     where id = p_outline_id;
  end if;

  -- 3. Assign final section positions deterministically. Read the
  --    highest existing position for the outline, then assign new
  --    sections at (highest + 1), (highest + 2), ... in input order.
  --    Single-pass — retries of the same run/request produce the same
  --    positions because the input ordering is stable.
  select coalesce(max(position), -1) into v_base_position
  from public.outline_sections
  where outline_id = p_outline_id;

  v_total := jsonb_array_length(p_sections);

  -- 4. Upsert submitted sections with assigned positions.
  --    Container-derived target words (mirrors buildLengthContract).
  for v_id, v_sec in
    select (sec->>'id')::uuid, sec
    from jsonb_array_elements(p_sections) as sec
  loop
    -- Container-derived target words. Defaults to mid-range scene for
    -- unknown containers (matches existing buildLengthContract behavior).
    case v_sec->>'container'
      when 'modelDecides' then v_target_words := 1000; v_target_words_min := 615; v_target_words_max := 1385;
      when 'beat'         then v_target_words := 125;  v_target_words_min := 58;   v_target_words_max := 192;
      when 'moment'       then v_target_words := 269;  v_target_words_min := 154;  v_target_words_max := 385;
      when 'vignette'     then v_target_words := 461;  v_target_words_min := 231;  v_target_words_max := 692;
      when 'microScene'   then v_target_words := 500;  v_target_words_min := 308;  v_target_words_max := 692;
      when 'scene'        then v_target_words := 1000; v_target_words_min := 615;  v_target_words_max := 1385;
      when 'developedScene' then v_target_words := 1731; v_target_words_min := 1154; v_target_words_max := 2308;
      when 'setPiece'     then v_target_words := 2692; v_target_words_min := 1538; v_target_words_max := 3846;
      when 'sceneSequence' then v_target_words := 3846; v_target_words_min := 2308; v_target_words_max := 5385;
      when 'shortStory'   then v_target_words := 4038; v_target_words_min := 1923; v_target_words_max := 6154;
      when 'chapter'      then v_target_words := 4231; v_target_words_min := 2308; v_target_words_max := 6154;
      when 'episode'      then v_target_words := 7692; v_target_words_min := 3846; v_target_words_max := 11538;
      when 'novella'      then v_target_words := 30000; v_target_words_min := 20000; v_target_words_max := 40000;
      else                     v_target_words := 1000; v_target_words_min := 615;  v_target_words_max := 1385;
    end case;

    -- Honor the accepted plan's reviewed word contract. Older clients leave
    -- it absent and keep the container-derived fallback above.
    if v_sec->>'target_words' ~ '^[0-9]{1,6}$'
       and v_sec->>'target_words_min' ~ '^[0-9]{1,6}$'
       and v_sec->>'target_words_max' ~ '^[0-9]{1,6}$' then
      if (v_sec->>'target_words_min')::integer between 1 and (v_sec->>'target_words')::integer
         and (v_sec->>'target_words')::integer <= (v_sec->>'target_words_max')::integer
         and (v_sec->>'target_words_max')::integer <= 125000 then
        v_target_words := (v_sec->>'target_words')::integer;
        v_target_words_min := (v_sec->>'target_words_min')::integer;
        v_target_words_max := (v_sec->>'target_words_max')::integer;
      end if;
    end if;

    -- Preserve the existing position when the same deterministic section ID
    -- is retried. Only genuinely new IDs consume the next position. The
    -- submitted ID is the retry identity; max(position) must not include it.
    select position into v_incoming_position
      from public.outline_sections
     where id = v_id and outline_id = p_outline_id;
    if v_incoming_position is null then
      v_base_position := v_base_position + 1;
      v_incoming_position := v_base_position;
    end if;
    insert into public.outline_sections (
      id, outline_id, position, title, summary,
      container, pov, terminal_beat,
      entry_state, dramatic_event, resulting_change, terminal_state,
      core_summary, expanded_summary,
      status, target_words, target_words_min, target_words_max,
      story_arc_beat_id, recipe_requirement_ids, created_at, updated_at
    ) values (
      v_id, p_outline_id, v_incoming_position,
      coalesce(v_sec->>'title', ''),
      coalesce(v_sec->>'summary', ''),
      v_sec->>'container',
      v_sec->>'pov',
      v_sec->>'terminal_beat',
      v_sec->>'entry_state',
      v_sec->>'dramatic_event',
      v_sec->>'resulting_change',
      v_sec->>'terminal_state',
      v_sec->>'core_summary',
      coalesce(v_sec->>'expanded_summary', v_sec->>'summary'),
      'accepted',
      v_target_words, v_target_words_min, v_target_words_max,
      case when v_sec->>'story_arc_beat_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then (v_sec->>'story_arc_beat_id')::uuid else null end,
      case when v_sec ? 'recipe_requirement_ids'
           then coalesce(v_sec->'recipe_requirement_ids', '[]'::jsonb)
           else '[]'::jsonb end,
      now(), now()
    )
    on conflict (id) do update set
      position = excluded.position,
      title = excluded.title,
      summary = excluded.summary,
      container = excluded.container,
      pov = excluded.pov,
      terminal_beat = excluded.terminal_beat,
      entry_state = excluded.entry_state,
      dramatic_event = excluded.dramatic_event,
      resulting_change = excluded.resulting_change,
      terminal_state = excluded.terminal_state,
      core_summary = excluded.core_summary,
      expanded_summary = excluded.expanded_summary,
      status = 'accepted',
      target_words = excluded.target_words,
      target_words_min = excluded.target_words_min,
      target_words_max = excluded.target_words_max,
      story_arc_beat_id = excluded.story_arc_beat_id,
      recipe_requirement_ids = excluded.recipe_requirement_ids,
      updated_at = now();
  end loop;

  -- 5. Recompute outline length contract from leaves only (no
  --    double-counting of grouping parents). Excludes soft-deleted
  --    sections (per PR 10's canonical snapshot writes).
  -- Grouping rows are the IDs referenced by children via parent_id.
  -- Exclude those parent IDs; retain leaves (including top-level leaves).
  select array_agg(distinct parent_id) into v_parent_ids
  from public.outline_sections
  where outline_id = p_outline_id and parent_id is not null;
  v_parent_ids := coalesce(v_parent_ids, '{}'::uuid[]);

  select coalesce(sum(target_words), 0),
         coalesce(sum(target_words_min), 0),
         coalesce(sum(target_words_max), 0)
    into v_projected, v_min, v_max
  from public.outline_sections
  where outline_id = p_outline_id
    and status <> 'deleted'
    and not (id = any(v_parent_ids));

  update public.outlines
     set planning_format = coalesce(v_outline.planning_format, 'novel'),
         target_word_count = v_projected,
         target_word_count_min = v_min,
         target_word_count_max = v_max,
         projected_word_count = v_projected,
         updated_at = now()
   where id = p_outline_id;

  -- 6. Mark run completed with final counters.
  update public.outline_accept_runs
     set status = 'completed',
         sections_total = v_total,
         sections_done = v_total,
         sections_failed = 0,
         completed_at = now(),
         error = null
   where id = p_run_id
     and user_id = p_user_id;

  return jsonb_build_object(
    'status', 'completed',
    'sections_total', v_total,
    'sections_done', v_total,
    'sections_failed', 0,
    'error', null
  );
exception when others then
  -- Transaction rolls back automatically. Caller (Edge worker) can
  -- mark the run failed outside the transaction.
  return jsonb_build_object(
    'status', 'failed',
    'error', SQLERRM,
    'sqlstate', SQLSTATE
  );
end;
$$;

grant execute on function public.commit_outline_accept_run(
  uuid, uuid, uuid, text, integer, text, text, jsonb, jsonb
) to authenticated;

-- Full project uploads are not authority to roll back a newer Accept All.
-- For a current revision, keep normal merge behavior so deliberate edits and
-- reordering still sync. For an older/missing revision, the accepted rows win.
create or replace function public.write_project_snapshot_canonical(
  p_user_id uuid, p_local_project_id text, p_schema text, p_version integer,
  p_snapshot_json jsonb, p_deleted_section_ids uuid[] default '{}'::uuid[]
) returns public.project_snapshots language plpgsql security invoker
set search_path = public, pg_temp as $$
declare
  v_lineage_id uuid;
  v_outline public.outlines%rowtype;
  v_revision uuid;
  v_current boolean;
  v_input_outline jsonb;
  v_input_ordinal integer;
  v_input_outlines jsonb;
  v_server jsonb := '[]'::jsonb;
  v_merged jsonb := '[]'::jsonb;
  v_result public.project_snapshots;
begin
  v_lineage_id := nullif(p_snapshot_json #>> '{project,lineageID}', '')::uuid;
  -- Match the accept-worker snapshot UPDATE / outline-extraction trigger's
  -- lock order. Taking the outline lock first could deadlock that writer.
  perform 1 from public.project_snapshots ps
    where ps.user_id = p_user_id and ps.local_project_id = upper(p_local_project_id)
    for update;
  -- Hold the same outline lock as Accept All while composing and writing the
  -- snapshot. An upload must be either before or after the acceptance commit.
  select o.* into v_outline from public.outlines o
    left join lateral (
      select coalesce(r.completed_at, r.updated_at) as accepted_at
      from public.outline_accept_runs r
      where r.outline_id = o.id and r.user_id = p_user_id and r.sections_total > 0
        and r.sections_done = r.sections_total and r.sections_failed = 0
        and r.status in ('completed', 'pending', 'running')
      order by accepted_at desc, r.id desc limit 1
    ) commitment on true
    where o.user_id = p_user_id and o.local_project_id = upper(p_local_project_id)
    order by commitment.accepted_at desc nulls last,
      (o.id::text = lower(p_snapshot_json #>> '{outlines,0,id}')) desc nulls last, o.id
    limit 1 for update of o;
  v_input_outlines := coalesce(p_snapshot_json->'outlines', '[]'::jsonb);
  select value, ordinal::integer into v_input_outline, v_input_ordinal
    from jsonb_array_elements(v_input_outlines) with ordinality i(value, ordinal)
    where v_outline.id is null or lower(value->>'id') = v_outline.id::text
    order by ordinal limit 1;

  if v_outline.id is not null then
    -- Historical acceptances never issued a revision. Do not require one
    -- from old snapshots until an acceptance uses the new receipt contract.
    select case when request_json->>'acceptance_contract_version' = '1' then id end
      into v_revision from public.outline_accept_runs
      where outline_id = v_outline.id and user_id = p_user_id
        and sections_total > 0 and sections_done = sections_total and sections_failed = 0
        and status in ('completed', 'pending', 'running')
      order by coalesce(completed_at, updated_at) desc, id desc limit 1;
    v_current := v_revision is null or coalesce(lower(v_input_outline->>'acceptanceRevision') = v_revision::text, false);
    if coalesce(cardinality(p_deleted_section_ids), 0) > 0 then
      update public.outline_sections set status = 'deleted', updated_at = now()
        where outline_id = v_outline.id and id = any(p_deleted_section_ids);
    end if;
    -- A deliberate client summary edit carries the current snapshot revision.
    -- Older clients neither send a revision nor the split summaries.
    if v_current and v_revision is not null then
      update public.outline_sections s
        set expanded_summary = c.value->>'expandedSummary', summary = c.value->>'expandedSummary'
        from jsonb_array_elements(coalesce(v_input_outline->'sections', '[]'::jsonb)) c
        where s.outline_id = v_outline.id and s.status = 'accepted'
          and lower(c.value->>'id') = s.id::text
          and c.value->>'coreSummary' is not distinct from s.core_summary
          and jsonb_typeof(c.value->'expandedSummary') = 'string'
          and length(c.value->>'expandedSummary') between 1 and 6000
          and c.value->>'expandedSummary' is distinct from s.expanded_summary;
    elsif v_revision is null then
      -- Pre-receipt outlines still use their established edit contract.
      -- If an older client edits the display summary, keep prose in sync
      -- without letting that upload change the locked allocation core.
      update public.outline_sections s set
        summary = coalesce(c.value->>'expandedSummary', c.value->>'summary'),
        expanded_summary = coalesce(c.value->>'expandedSummary', c.value->>'summary')
      from jsonb_array_elements(coalesce(v_input_outline->'sections', '[]'::jsonb)) c
      where s.outline_id = v_outline.id and s.status = 'accepted'
        and lower(c.value->>'id') = s.id::text
        and (s.core_summary is not null or s.expanded_summary is not null)
        and ((jsonb_typeof(c.value->'expandedSummary') = 'string'
            and c.value->>'expandedSummary' is distinct from s.expanded_summary)
          or (c.value->>'expandedSummary' is null and jsonb_typeof(c.value->'summary') = 'string'
            and c.value->>'summary' is distinct from s.summary))
        and length(coalesce(c.value->>'expandedSummary', c.value->>'summary')) between 1 and 6000;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object(
      'id',os.id,'title',os.title,'summary',os.summary,'container',os.container,'pov',os.pov,
      'terminalBeat',os.terminal_beat,'entryState',os.entry_state,'dramaticEvent',os.dramatic_event,
      'resultingChange',os.resulting_change,'terminalState',os.terminal_state,'position',os.position,
      'status',os.status,'parentID',os.parent_id,'storyArcBeatID',os.story_arc_beat_id,
      'targetWords',os.target_words,'targetWordsMin',os.target_words_min,'targetWordsMax',os.target_words_max,
      'coreSummary',os.core_summary,'expandedSummary',os.expanded_summary,
      'recipeRequirementIDs',coalesce(os.recipe_requirement_ids,'[]'::jsonb)
    ) order by os.position,os.id),'[]'::jsonb) into v_server
    from public.outline_sections os where os.outline_id = v_outline.id and os.status <> 'deleted';
  else
    v_current := true;
  end if;

  with client as (
    select distinct on (lower(c.value->>'id')) c.value as section
      from jsonb_array_elements(coalesce(v_input_outline->'sections', '[]'::jsonb)) with ordinality c(value, ordinal)
      where c.value->>'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and (coalesce(cardinality(p_deleted_section_ids), 0) = 0
             or not ((c.value->>'id')::uuid = any(p_deleted_section_ids)))
        and not exists (select from public.outline_sections d where d.outline_id = v_outline.id
          and d.id::text = lower(c.value->>'id') and d.status = 'deleted')
      order by lower(c.value->>'id'), c.ordinal
  ), merged as (
    select case
      when server.value is null then client.section
      when client.section is null or (server.value->>'status' = 'accepted' and not v_current)
        then server.value
      -- Core is allocation-owned. Never let a stale payload change it, or
      -- mix a body from a different contract into a section with the same ID.
      when v_revision is not null and server.value->>'coreSummary' is not null
           and client.section->>'coreSummary' is distinct from server.value->>'coreSummary'
        then server.value
      else server.value || client.section || jsonb_build_object(
        'coreSummary', coalesce(server.value->>'coreSummary', client.section->>'coreSummary'),
        'expandedSummary', coalesce(server.value->>'expandedSummary', client.section->>'expandedSummary')
      )
    end as section
    from jsonb_array_elements(v_server) server(value)
    full join client on lower(server.value->>'id') = lower(client.section->>'id')
  ) select coalesce(jsonb_agg(section order by coalesce((section->>'position')::int, 0), section->>'id'), '[]'::jsonb)
    into v_merged from merged;

  if v_outline.id is not null then
    v_input_outline := coalesce(v_input_outline, '{}'::jsonb) || jsonb_build_object(
      'id', v_outline.id, 'lineageID', v_outline.lineage_id,
      'localProjectID', v_outline.local_project_id,
      'storyArcID', v_outline.story_arc_id, 'name', v_outline.name,
      'acceptanceRevision', v_revision, 'sections', v_merged
    );
  elsif v_input_outline is not null then
    v_input_outline := v_input_outline || jsonb_build_object('sections', v_merged);
  end if;
  if v_input_outline is not null then
    if v_input_ordinal is not null then
      v_input_outlines := jsonb_set(v_input_outlines, array[(v_input_ordinal - 1)::text], v_input_outline);
    else
      v_input_outlines := v_input_outlines || jsonb_build_array(v_input_outline);
    end if;
    p_snapshot_json := jsonb_set(p_snapshot_json, '{outlines}', v_input_outlines, true);
  end if;
  insert into public.project_snapshots(user_id,local_project_id,schema,version,snapshot_json,source,lineage_id)
    values(p_user_id,upper(p_local_project_id),p_schema,p_version,p_snapshot_json,'sync',v_lineage_id)
    on conflict(user_id,local_project_id) do update set schema=excluded.schema,version=excluded.version,
      snapshot_json=excluded.snapshot_json,lineage_id=excluded.lineage_id,updated_at=now()
    returning * into v_result;
  return v_result;
end; $$;
grant execute on function public.write_project_snapshot_canonical(uuid,text,text,integer,jsonb,uuid[]) to authenticated;
