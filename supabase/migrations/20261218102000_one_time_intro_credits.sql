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

-- Manual grant, credit balance and immutable audit entry commit together.
create or replace function public.grant_admin_credits(
  p_user_id uuid, p_granted_by uuid, p_amount integer, p_reason text
) returns setof public.user_entitlements
language plpgsql security invoker set search_path = pg_catalog as $$
declare grant_id uuid;
begin
  if p_amount is null or p_amount <= 0 or p_granted_by is null
      or p_reason is null or btrim(p_reason) = '' then
    raise exception 'invalid credit grant';
  end if;
  perform public.ensure_intro_credit_entitlement(p_user_id);
  perform 1 from public.user_entitlements where user_id = p_user_id for update;
  insert into public.credit_grants(user_id, granted_by, amount, reason)
  values (p_user_id, p_granted_by, p_amount, p_reason) returning id into grant_id;
  update public.user_entitlements set purchased_credit_balance = purchased_credit_balance + p_amount,
    entitlement_source = 'admin_adjustment' where user_id = p_user_id;
  insert into public.user_credit_ledger(user_id, delta, reason, metadata)
    values (p_user_id, p_amount, p_reason,
      jsonb_build_object('granted_by', p_granted_by, 'source', 'admin-grant-credits', 'grant_id', grant_id));
  return query select * from public.user_entitlements where user_id = p_user_id;
end;
$$;
revoke all on function public.grant_admin_credits(uuid,uuid,integer,text) from public, anon, authenticated;
grant execute on function public.grant_admin_credits(uuid,uuid,integer,text) to service_role;

-- Legacy direct debit: use the locked current balance, never a client snapshot.
-- Main provider billing remains on settle_billable_usage and its idempotency key.
create or replace function public.charge_generation_credits(
  p_user_id uuid, p_cost numeric, p_output_id uuid, p_export_job_id uuid
) returns setof public.user_entitlements
language plpgsql security invoker set search_path = pg_catalog as $$
declare ent public.user_entitlements%rowtype;
  intro_cost numeric;
begin
  if p_cost is null or p_cost < 0 or p_cost > 999999999999.999999 or p_cost <> round(p_cost,6) then
    raise exception 'invalid credit cost';
  end if;
  select * into strict ent from public.user_entitlements where user_id = p_user_id for update;
  if ent.monthly_credit_allowance + ent.purchased_credit_balance < p_cost then
    raise exception 'insufficient_credits';
  end if;
  intro_cost := least(ent.monthly_credit_allowance, p_cost);
  update public.user_entitlements set monthly_credit_allowance = monthly_credit_allowance - intro_cost,
    purchased_credit_balance = purchased_credit_balance - (p_cost - intro_cost)
    where user_id = p_user_id;
  insert into public.user_credit_ledger(user_id, delta, reason, related_generation_output_id, related_export_job_id, metadata)
    values (p_user_id, -p_cost, 'generation_charge', p_output_id, p_export_job_id, '{}'::jsonb);
  return query select * from public.user_entitlements where user_id = p_user_id;
end;
$$;
revoke all on function public.charge_generation_credits(uuid,numeric,uuid,uuid) from public, anon, authenticated;
grant execute on function public.charge_generation_credits(uuid,numeric,uuid,uuid) to service_role;

-- Export credits: serialize the complete reservation state machine on the
-- entitlement row. Preserve existing ledger reasons for in-flight exports.
create or replace function public.mutate_export_credit_reservation(
  p_user_id uuid, p_export_job_id uuid, p_action text, p_cost numeric, p_metadata jsonb
) returns table(entitlement jsonb, already_reserved boolean)
language plpgsql security invoker set search_path = pg_catalog as $$
declare
  ent public.user_entitlements%rowtype;
  reservation public.user_credit_ledger%rowtype;
  charged boolean;
  released boolean;
  intro_balance numeric;
  purchased_balance numeric;
  intro_cost numeric;
begin
  if p_action is null or p_action not in ('reserve','settle','release')
    or p_export_job_id is null or p_cost is null or p_cost < 0
    or p_cost > 999999999999.999999 or p_cost <> round(p_cost,6) then
    raise exception 'invalid credit reservation';
  end if;
  if p_action = 'reserve' then
    perform public.ensure_intro_credit_entitlement(p_user_id);
  end if;
  select * into strict ent from public.user_entitlements where user_id = p_user_id for update;
  select * into reservation from public.user_credit_ledger
    where user_id = p_user_id and related_export_job_id = p_export_job_id
      and reason = 'generation_reservation';
  select exists(select 1 from public.user_credit_ledger
    where user_id = p_user_id and related_export_job_id = p_export_job_id
      and reason = 'generation_charge') into charged;
  select exists(select 1 from public.user_credit_ledger
    where user_id = p_user_id and related_export_job_id = p_export_job_id
      and reason in ('generation_reservation_refund','generation_reservation_release')) into released;
  intro_balance := ent.monthly_credit_allowance;
  purchased_balance := ent.purchased_credit_balance;
  already_reserved := false;
  if p_action = 'reserve' then
    if charged then raise exception 'credit reservation already settled'; end if;
    if released then raise exception 'credit reservation already released'; end if;
    if reservation.id is not null then
      already_reserved := true;
      entitlement := to_jsonb(ent); return next; return;
    end if;
    if intro_balance + purchased_balance < p_cost then
      raise exception 'insufficient_credits: need %, have %', p_cost, intro_balance + purchased_balance;
    end if;
    intro_cost := least(intro_balance, p_cost);
    intro_balance := intro_balance - intro_cost;
    purchased_balance := purchased_balance - (p_cost - intro_cost);
    insert into public.user_credit_ledger(user_id, delta, reason, related_export_job_id, metadata)
      values (p_user_id, -p_cost, 'generation_reservation', p_export_job_id,
        coalesce(p_metadata,'{}'::jsonb) || jsonb_build_object('monthly_credits',intro_cost,'purchased_credits',p_cost-intro_cost));
  elsif p_action = 'release' and (charged or released or reservation.id is null) then
    entitlement := to_jsonb(ent); return next; return;
  elsif p_action = 'settle' and charged then
    entitlement := to_jsonb(ent); return next; return;
  else
    if released or reservation.id is null then raise exception 'credit reservation not active'; end if;
    intro_balance := intro_balance + (reservation.metadata->>'monthly_credits')::numeric;
    purchased_balance := purchased_balance + (reservation.metadata->>'purchased_credits')::numeric;
    if p_action = 'settle' then
      if intro_balance + purchased_balance < p_cost then raise exception 'credit settlement exceeds reservation'; end if;
      intro_cost := least(intro_balance, p_cost);
      intro_balance := intro_balance - intro_cost;
      purchased_balance := purchased_balance - (p_cost - intro_cost);
      insert into public.user_credit_ledger(user_id, delta, reason, related_export_job_id, metadata)
        values (p_user_id, -reservation.delta, 'generation_reservation_release', p_export_job_id, jsonb_build_object('actual_cost',p_cost)),
               (p_user_id, -p_cost, 'generation_charge', p_export_job_id, coalesce(p_metadata,'{}'::jsonb));
      -- Cover usage telemetry is part of the same success receipt. Failure
      -- cannot leave a settled debit while the export reports a failed charge.
      if p_metadata->>'purpose' = 'ai-cover' then
        insert into public.generation_usage_events(user_id, action, purpose, model_name,
          generation_length_mode, status, idempotency_key, input_tokens, output_tokens,
          credit_revenue_usd, provider_cogs_cents, customer_revenue_cents, margin_cents)
        values (p_user_id, 'generate', 'ai-cover', p_metadata->>'model_name',
          'short', 'complete', 'export-job:' || p_export_job_id::text,
          (p_metadata->>'input_tokens')::integer, (p_metadata->>'output_tokens')::integer,
          (p_metadata->>'customer_revenue_cents')::numeric / 100,
          (p_metadata->>'provider_cogs_cents')::numeric,
          (p_metadata->>'customer_revenue_cents')::numeric, (p_metadata->>'margin_cents')::numeric)
        on conflict (user_id,idempotency_key,purpose) do update set
          status=excluded.status, model_name=excluded.model_name,
          input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          credit_revenue_usd=excluded.credit_revenue_usd,
          provider_cogs_cents=excluded.provider_cogs_cents,
          customer_revenue_cents=excluded.customer_revenue_cents, margin_cents=excluded.margin_cents;
      end if;
    else
      insert into public.user_credit_ledger(user_id, delta, reason, related_export_job_id, metadata)
        values (p_user_id, -reservation.delta, 'generation_reservation_refund', p_export_job_id, '{}'::jsonb);
    end if;
  end if;
  update public.user_entitlements set monthly_credit_allowance = intro_balance,
    purchased_credit_balance = purchased_balance where user_id = p_user_id returning * into ent;
  entitlement := to_jsonb(ent); return next;
end;
$$;
revoke all on function public.mutate_export_credit_reservation(uuid,uuid,text,numeric,jsonb) from public, anon, authenticated;
grant execute on function public.mutate_export_credit_reservation(uuid,uuid,text,numeric,jsonb) to service_role;
