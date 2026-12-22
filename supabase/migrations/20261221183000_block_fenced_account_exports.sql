-- Close the race between an export worker's fence check and its final
-- metadata/job write. Service-role jobs use these tables, so a trigger is the
-- durable boundary rather than a best-effort application check.
create or replace function public.reject_fenced_account_export()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from public.account_deletion_fences f
    where f.user_id = coalesce(
      (to_jsonb(new)->>'user_id')::uuid,
      (to_jsonb(new)->>'exported_by_user_id')::uuid
    )
  ) then
    raise exception 'account_deletion_in_progress';
  end if;
  return new;
end;
$$;

drop trigger if exists reject_fenced_export_job on public.export_jobs;
create trigger reject_fenced_export_job
before insert or update on public.export_jobs
for each row execute function public.reject_fenced_account_export();

drop trigger if exists reject_fenced_export_metadata on public.export_metadata;
create trigger reject_fenced_export_metadata
before insert or update on public.export_metadata
for each row execute function public.reject_fenced_account_export();

revoke all on function public.reject_fenced_account_export() from public, anon, authenticated;
