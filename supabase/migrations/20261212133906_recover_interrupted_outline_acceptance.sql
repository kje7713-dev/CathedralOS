-- Lease the existing exact acceptance job; expired workers cannot write sections.
alter table public.outline_accept_runs
  add column worker_token uuid,
  add column worker_lease_expires_at timestamptz,
  add column worker_attempts smallint not null default 0 check (worker_attempts between 0 and 4),
  add constraint outline_accept_worker_lease_pair
    check ((worker_token is null) = (worker_lease_expires_at is null));

create function public.claim_outline_accept_run_leased(
  p_run_id uuid, p_user_id uuid, p_worker_token uuid
)
returns table (request_json jsonb)
language sql security invoker set search_path = public, pg_temp
as $$
  with next_worker as (
    update public.outline_accept_runs r
       set status = case when r.worker_attempts < 4 then 'running' else 'failed' end,
           worker_attempts = least(r.worker_attempts + 1, 4),
           worker_token = case when r.worker_attempts < 4 then p_worker_token end,
           worker_lease_expires_at = case when r.worker_attempts < 4 then clock_timestamp() + interval '90 seconds' end,
           error = case when r.worker_attempts >= 4 then 'acceptance_retry_needed: Your draft is saved. Retry the same acceptance.' end,
           completed_at = case when r.worker_attempts >= 4 then clock_timestamp() end
     where r.id = p_run_id and r.user_id = p_user_id and p_worker_token is not null
       and (r.status = 'pending' or (r.status = 'running' and
         case when r.worker_token is not null then r.worker_lease_expires_at <= clock_timestamp()
              -- Old Edge instances never held leases. Allow them to drain first.
              else r.updated_at <= clock_timestamp() - interval '15 minutes' end))
    returning r.request_json, r.status
  )
  select w.request_json from next_worker w where w.status = 'running'
$$;

-- Hold the run lock through the original relational transaction. An old worker
-- that returns after a takeover cannot commit or mark the new claimant failed.
create function public.commit_outline_accept_run_leased(
  p_run_id uuid, p_user_id uuid, p_worker_token uuid, p_outline_id uuid,
  p_recipe_hash text, p_recipe_version integer, p_recipe_prompt_pack_id text,
  p_recipe_prompt_pack_name text, p_source_recipe_json jsonb, p_sections jsonb,
  p_suggestion_run_id uuid default null, p_planning_path text default null,
  p_story_blueprint jsonb default null
)
returns jsonb
language plpgsql security invoker set search_path = public, pg_temp
as $$
declare
  v_result jsonb;
begin
  -- Match the original commit and snapshot writers' lock order. Check the
  -- lease after waiting for the outline; an expired worker cannot proceed.
  perform 1 from public.outlines o
   where o.id = p_outline_id and o.user_id = p_user_id
   for update;
  if not found then return jsonb_build_object('status', 'superseded'); end if;
  perform 1 from public.outline_accept_runs r
   where r.id = p_run_id and r.user_id = p_user_id and r.outline_id = p_outline_id
     and r.status = 'running' and r.worker_token = p_worker_token
     and r.worker_lease_expires_at > clock_timestamp()
   for update;
  if not found then return jsonb_build_object('status', 'superseded'); end if;

  if p_planning_path = 'integrated_blueprint_v1' then
    v_result := public.commit_integrated_outline_accept_run(
      p_run_id, p_user_id, p_outline_id, p_recipe_hash, p_recipe_version,
      p_recipe_prompt_pack_id, p_recipe_prompt_pack_name, p_source_recipe_json,
      p_sections, p_suggestion_run_id, p_planning_path, p_story_blueprint
    );
  else
    v_result := public.commit_outline_accept_run(
      p_run_id, p_user_id, p_outline_id, p_recipe_hash, p_recipe_version,
      p_recipe_prompt_pack_id, p_recipe_prompt_pack_name, p_source_recipe_json, p_sections
    );
  end if;
  if v_result->>'status' = 'completed' then
    update public.outline_accept_runs
      set worker_token = null, worker_lease_expires_at = null
      where id = p_run_id and user_id = p_user_id and worker_token = p_worker_token;
  end if;
  return v_result;
exception when others then
  -- An integrated validation error is an authoritative rollback, not a
  -- lost HTTP response. Keep its SQLSTATE for the worker's retry policy.
  return jsonb_build_object('status', 'failed', 'error', SQLERRM, 'sqlstate', SQLSTATE);
end;
$$;

revoke all on function public.claim_outline_accept_run_leased(uuid,uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.claim_outline_accept_run_leased(uuid,uuid,uuid) to service_role;
revoke all on function public.commit_outline_accept_run_leased(uuid,uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.commit_outline_accept_run_leased(uuid,uuid,uuid,uuid,text,integer,text,text,jsonb,jsonb,uuid,text,jsonb)
  to service_role;
