-- Explicit, versioned authorization for disclosures to external AI services.
-- Absence, revocation, or a stale policy version must never grant permission.
create table public.ai_transfer_consents (
  user_id uuid primary key references auth.users(id) on delete cascade,
  policy_version text not null,
  allowed boolean not null,
  decided_at timestamptz not null default now()
);
alter table public.ai_transfer_consents enable row level security;
revoke all on public.ai_transfer_consents from public, anon, authenticated;
grant select, insert, update on public.ai_transfer_consents to authenticated;
grant select on public.ai_transfer_consents to service_role;
create policy "own AI consent read" on public.ai_transfer_consents
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "own AI consent insert" on public.ai_transfer_consents
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own AI consent change" on public.ai_transfer_consents
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create function public.get_ai_transfer_consent()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object('allowed', allowed, 'policy_version', policy_version)
     from public.ai_transfer_consents where user_id = (select auth.uid())),
    '{"allowed":null,"policy_version":null}'::jsonb
  );
$$;

create function public.set_ai_transfer_consent(p_allowed boolean, p_policy_version text)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
begin
  if auth.uid() is null or p_allowed is null or p_policy_version is distinct from '2026-12-17-v1' then
    raise exception 'Invalid or stale AI consent decision';
  end if;
  insert into public.ai_transfer_consents (user_id, policy_version, allowed, decided_at)
  values (auth.uid(), p_policy_version, p_allowed, now())
  on conflict (user_id) do update set
    policy_version = excluded.policy_version, allowed = excluded.allowed, decided_at = excluded.decided_at;
  return jsonb_build_object('allowed', p_allowed, 'policy_version', p_policy_version);
end;
$$;
revoke all on function public.get_ai_transfer_consent() from public, anon;
revoke all on function public.set_ai_transfer_consent(boolean, text) from public, anon;
grant execute on function public.get_ai_transfer_consent() to authenticated;
grant execute on function public.set_ai_transfer_consent(boolean, text) to authenticated;


-- Section memory contains private manuscript prose. The original deferred
-- ownership policy allowed all authenticated accounts to read it. Resolve
-- ownership via section -> outline; this still permits the current iOS canon
-- reader to access its own section memory.
drop policy if exists "section_embeddings: any authenticated can select" on public.section_embeddings;
create policy "section_embeddings: users can read own outline memory"
  on public.section_embeddings for select to authenticated
  using (
    exists (
      select 1 from public.outline_sections s
      join public.outlines o on o.id = s.outline_id
      where s.id = section_embeddings.outline_section_id and o.user_id = (select auth.uid())
    )
  );
