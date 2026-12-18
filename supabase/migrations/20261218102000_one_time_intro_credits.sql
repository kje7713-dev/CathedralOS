-- Credit-only storefront. Preserve every existing balance, including legacy promotional balances.
update public.user_entitlements
set plan_name = 'free', is_pro = false, current_period_start = null, current_period_end = null
where is_pro or plan_name <> 'free' or current_period_start is not null or current_period_end is not null;

create or replace function public.ensure_intro_credit_entitlement(p_user_id uuid)
returns setof public.user_entitlements
language plpgsql security invoker set search_path = pg_catalog as $$
declare inserted uuid;
begin
  insert into public.user_entitlements(user_id, plan_name, is_pro, monthly_credit_allowance,
    purchased_credit_balance, entitlement_source, introductory_credit_granted_at)
  values (p_user_id, 'free', false, 10, 0, 'introductory_grant', now())
  on conflict (user_id) do nothing returning user_id into inserted;
  if inserted is not null then
    insert into public.user_credit_ledger(user_id, delta, reason, metadata)
    values (p_user_id, 10, 'introductory_credit_grant', jsonb_build_object('one_time', true))
    on conflict do nothing;
  end if;
  return query select * from public.user_entitlements where user_id = p_user_id;
end;
$$;
revoke all on function public.ensure_intro_credit_entitlement(uuid) from public, anon, authenticated;
grant execute on function public.ensure_intro_credit_entitlement(uuid) to service_role;

-- Older SQL generation paths can initialize the legacy bucket directly.
-- Record those first-time grants, but never replenish an existing row.
create or replace function public.record_legacy_intro_credit()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if new.entitlement_source = 'monthly_grant' and new.monthly_credit_allowance = 10 then
    insert into public.user_credit_ledger(user_id, delta, reason, metadata)
    values (new.user_id, 10, 'introductory_credit_grant', jsonb_build_object('one_time', true))
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.record_legacy_intro_credit() from public, anon, authenticated;
grant execute on function public.record_legacy_intro_credit() to service_role;
create trigger record_legacy_intro_credit after insert on public.user_entitlements
for each row execute function public.record_legacy_intro_credit();

-- Atomic service-role-only administrative changes; no API can reset the introduction.
create or replace function public.adjust_purchased_credit_balance(
  p_user_id uuid, p_delta numeric, p_reason text default 'admin_adjustment'
) returns setof public.user_entitlements
language plpgsql security invoker set search_path = pg_catalog as $$
declare prior numeric; applied numeric;
begin
  perform public.ensure_intro_credit_entitlement(p_user_id);
  select purchased_credit_balance into strict prior from public.user_entitlements
    where user_id = p_user_id for update;
  applied := greatest(0, prior + p_delta) - prior;
  update public.user_entitlements set purchased_credit_balance = prior + applied,
    entitlement_source = 'admin_adjustment' where user_id = p_user_id;
  if applied <> 0 then
    insert into public.user_credit_ledger(user_id, delta, reason, metadata)
      values (p_user_id, applied, 'admin_adjustment', jsonb_build_object('reason', p_reason));
  end if;
  return query select * from public.user_entitlements where user_id = p_user_id;
end;
$$;
revoke all on function public.adjust_purchased_credit_balance(uuid,numeric,text) from public, anon, authenticated;
grant execute on function public.adjust_purchased_credit_balance(uuid,numeric,text) to service_role;
