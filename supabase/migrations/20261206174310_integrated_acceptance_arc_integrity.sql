-- Integrated acceptance must retain a valid Story Arc reference even when the
-- caller bypasses the Edge Function's request validation. The trigger is
-- scoped to integrated rows (or rows carrying a blueprint identity) so legacy
-- free-form sections retain their existing behavior.
create or replace function public.validate_integrated_outline_section_arc_beat()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_outline_arc_id uuid;
  v_planning_path text;
begin
  select o.story_arc_id, o.planning_path
    into v_outline_arc_id, v_planning_path
    from public.outlines o
   where o.id = new.outline_id;

  if v_planning_path = 'integrated_blueprint_v1' or new.blueprint_section_id is not null then
    if new.story_arc_beat_id is null
      or v_outline_arc_id is null
      or not exists (
      select 1
        from public.story_arc_beats b
       where b.id = new.story_arc_beat_id
         and b.story_arc_id = v_outline_arc_id
    ) then
      raise exception 'Integrated outline section must reference a beat on the outline Story Arc';
    end if;
  elsif new.story_arc_beat_id is null then
    return new;
  end if;
  return new;
end;
$$;

drop trigger if exists validate_integrated_outline_section_arc_beat on public.outline_sections;
create trigger validate_integrated_outline_section_arc_beat
  before insert or update of story_arc_beat_id, blueprint_section_id, outline_id
  on public.outline_sections
  for each row execute function public.validate_integrated_outline_section_arc_beat();

revoke all on function public.validate_integrated_outline_section_arc_beat() from public;
grant execute on function public.validate_integrated_outline_section_arc_beat() to service_role;

create or replace function public.validate_integrated_outline_arc_transition()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if new.planning_path = 'integrated_blueprint_v1'
    and exists (
      select 1
        from public.outline_sections s
       where s.outline_id = new.id
         and (s.story_arc_beat_id is null or new.story_arc_id is null or not exists (
           select 1
             from public.story_arc_beats b
            where b.id = s.story_arc_beat_id
              and b.story_arc_id = new.story_arc_id
         ))
    ) then
    raise exception 'Integrated outline section must reference a beat on the outline Story Arc';
  end if;
  return new;
end;
$$;

drop trigger if exists validate_integrated_outline_arc_transition on public.outlines;
create trigger validate_integrated_outline_arc_transition
  before update of planning_path, story_arc_id
  on public.outlines
  for each row execute function public.validate_integrated_outline_arc_transition();

revoke all on function public.validate_integrated_outline_arc_transition() from public;
grant execute on function public.validate_integrated_outline_arc_transition() to service_role;
