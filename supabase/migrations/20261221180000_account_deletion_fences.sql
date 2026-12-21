-- Prevent in-flight background work from recreating deleted account data.
-- This is an operational fence, not account content, and intentionally has no
-- foreign key to auth.users so it survives the auth row deletion long enough
-- to block stale EdgeRuntime.waitUntil jobs and retries.
create table if not exists public.account_deletion_fences (
  user_id uuid primary key,
  created_at timestamptz not null default now()
);

alter table public.account_deletion_fences enable row level security;
revoke all on public.account_deletion_fences from anon, authenticated;
grant select, insert, update on public.account_deletion_fences to service_role;
