-- Idempotent App Store Server Notification audit and refund reconciliation.

create table if not exists public.app_store_notification_events (
  notification_uuid text primary key,
  notification_type text not null,
  subtype text,
  transaction_id text,
  environment text not null,
  applied_credit_delta numeric(18,6) not null default 0,
  created_at timestamptz not null default now()
);

alter table public.app_store_notification_events enable row level security;

create or replace function public.reconcile_app_store_notification(
  p_notification_uuid text,
  p_notification_type text,
  p_subtype text,
  p_transaction_id text,
  p_environment text
) returns table(
  reconciliation_status text,
  user_id uuid,
  applied_credit_delta numeric
)
language plpgsql
security definer
set search_path = public
as $$
declare
  tx public.app_store_transactions%rowtype;
  entitlement public.user_entitlements%rowtype;
  event_inserted boolean;
  prior_net numeric(18,6) := 0;
  requested_delta numeric(18,6) := 0;
  actual_delta numeric(18,6) := 0;
begin
  if p_notification_uuid is null or length(trim(p_notification_uuid)) = 0 then
    raise exception 'notification identity required';
  end if;

  -- Summary/TEST notifications have no transaction to reconcile, but their
  -- UUID still needs durable idempotency.
  if p_transaction_id is null then
    insert into public.app_store_notification_events (
      notification_uuid, notification_type, subtype, transaction_id, environment
    ) values (
      p_notification_uuid, p_notification_type, p_subtype, null, p_environment
    ) on conflict (notification_uuid) do nothing;
    if found then
      return query select 'acknowledged'::text, null::uuid, 0::numeric;
    end if;
    return query select 'already_applied'::text, null::uuid, 0::numeric;
    return;
  end if;

  select * into tx
    from public.app_store_transactions
   where transaction_id = p_transaction_id
   for update;

  if not found then
    return query select 'transaction_not_found'::text, null::uuid, 0::numeric;
    return;
  end if;

  -- Match verified environment to the original purchase. Sandbox events
  -- cannot remove balances granted for production transactions.
  if tx.environment is distinct from p_environment then
    return query select 'environment_mismatch'::text, tx.user_id, 0::numeric;
    return;
  end if;

  -- Net all refund and reversal deltas under the original transaction lock.
  -- A repeated reversal cannot restore more than was actually removed.
  select coalesce(sum(ane.applied_credit_delta), 0)
    into prior_net
    from public.app_store_notification_events ane
    where ane.transaction_id = p_transaction_id
      and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED');

  if p_notification_type in ('REFUND', 'REVOKE') and exists (
    select 1 from public.app_store_notification_events
      where transaction_id = p_transaction_id
        and notification_type in ('REFUND', 'REVOKE')
  ) then
    return query select 'already_applied'::text, tx.user_id, 0::numeric;
    return;
  end if;

  if tx.credited_amount is not null and p_notification_type in ('REFUND', 'REVOKE') then
    requested_delta := -tx.credited_amount;
  elsif tx.credited_amount is not null and p_notification_type = 'REFUND_REVERSED' then
    requested_delta := greatest(0, -prior_net);
  end if;

  select ue.* into entitlement
    from public.user_entitlements as ue
   where ue.user_id = tx.user_id
   for update;

  if not found then
    return query select 'entitlement_not_found'::text, tx.user_id, 0::numeric;
    return;
  end if;

  insert into public.app_store_notification_events (
    notification_uuid, notification_type, subtype, transaction_id, environment
  ) values (
    p_notification_uuid, p_notification_type, p_subtype, p_transaction_id,
    p_environment
  ) on conflict (notification_uuid) do nothing;
  event_inserted := found;

  if not event_inserted then
    return query select 'already_applied'::text, tx.user_id, 0::numeric;
    return;
  end if;

  if requested_delta < 0 then
    actual_delta := -least(entitlement.purchased_credit_balance, abs(requested_delta));
  else
    actual_delta := requested_delta;
  end if;

  -- Subscription transactions have no credited_amount, but refunds and
  -- revocations still have to remove the active Pro projection. Only touch the
  -- projection when this transaction is still the latest one for the account;
  -- a later subscription purchase must not be downgraded by an old event.
  if tx.credited_amount is null and p_notification_type in (
    'REFUND', 'REVOKE', 'EXPIRED', 'DID_FAIL_TO_RENEW'
  ) then
    update public.user_entitlements as ue
       set plan_name = 'free',
           is_pro = false,
           monthly_credit_allowance = 10,
           current_period_start = null,
           current_period_end = null,
           entitlement_source = 'app_store_server_notification',
           updated_at = now()
     where ue.user_id = tx.user_id
       and ue.app_store_latest_transaction_id = tx.transaction_id;
  elsif tx.credited_amount is null and p_notification_type in ('SUBSCRIBED', 'DID_RENEW', 'REFUND_REVERSED') then
    update public.user_entitlements as ue
       set plan_name = 'pro',
           is_pro = true,
           monthly_credit_allowance = 100,
           entitlement_source = 'app_store_server_notification',
           updated_at = now()
     where ue.user_id = tx.user_id
       and ue.app_store_latest_transaction_id = tx.transaction_id;
  end if;

  if actual_delta <> 0 then
    update public.user_entitlements as ue
       set purchased_credit_balance = purchased_credit_balance + actual_delta,
           updated_at = now()
     where ue.user_id = tx.user_id;

    insert into public.user_credit_ledger (
      user_id, delta, reason, related_transaction_id, metadata
    ) values (
      tx.user_id, actual_delta,
      case when actual_delta < 0 then 'app_store_refund' else 'app_store_refund_reversal' end,
      tx.transaction_id,
      jsonb_build_object(
        'notificationUUID', p_notification_uuid,
        'notificationType', p_notification_type,
        'subtype', p_subtype,
        'environment', p_environment,
        'requestedDelta', requested_delta
      )
    );
  end if;

  update public.app_store_notification_events
     set applied_credit_delta = actual_delta
   where notification_uuid = p_notification_uuid;

  return query select 'applied'::text, tx.user_id, actual_delta;
end;
$$;

revoke all on function public.reconcile_app_store_notification(text,text,text,text,text) from public;
grant execute on function public.reconcile_app_store_notification(text,text,text,text,text) to service_role;
