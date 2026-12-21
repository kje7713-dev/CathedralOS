-- Order verified App Store refund/reversal events by Apple's signed chronology.
-- This migration supersedes the five-argument reconciliation functions from
-- 20261220190000 without changing the credit fulfillment architecture.

alter table public.app_store_notification_events
  add column if not exists signed_date bigint;

create index if not exists app_store_notification_events_transaction_chronology
  on public.app_store_notification_events (
    transaction_id,
    environment,
    signed_date desc nulls last,
    created_at desc
  )
  where transaction_id is not null;

drop function if exists public.app_store_transaction_is_blocked(text);
drop function if exists public.reconcile_app_store_notification(text, text, text, text, text);

create or replace function public.app_store_transaction_is_blocked(
  p_transaction_id text,
  p_environment text
)
returns boolean
language sql
security definer
set search_path = public
as $$
  select coalesce((
    select ane.notification_type in ('REFUND', 'REVOKE')
      from public.app_store_notification_events as ane
     where ane.transaction_id = p_transaction_id
       and ane.environment = p_environment
       and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED')
       and ane.reconciliation_status <> 'environment_mismatch'
     order by ane.signed_date desc nulls last,
              ane.created_at desc,
              ane.notification_uuid desc
     limit 1
  ), false);
$$;

revoke all on function public.app_store_transaction_is_blocked(text, text) from public;
grant execute on function public.app_store_transaction_is_blocked(text, text) to service_role;

create or replace function public.reconcile_app_store_notification(
  p_notification_uuid text,
  p_notification_type text,
  p_subtype text,
  p_transaction_id text,
  p_environment text,
  p_signed_date bigint default null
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
  existing_event public.app_store_notification_events%rowtype;
  latest_event public.app_store_notification_events%rowtype;
  prior_event public.app_store_notification_events%rowtype;
  prior_net numeric(18,6) := 0;
  desired_net numeric(18,6) := 0;
  requested_delta numeric(18,6) := 0;
  actual_delta numeric(18,6) := 0;
begin
  if p_notification_uuid is null or length(trim(p_notification_uuid)) = 0 then
    raise exception 'notification identity required';
  end if;
  if p_environment not in ('Sandbox', 'Production') then
    raise exception 'notification environment must be Sandbox or Production';
  end if;
  if p_signed_date is not null and p_signed_date < 0 then
    raise exception 'notification signed date must be non-negative';
  end if;

  if p_transaction_id is not null then
    -- The lock key includes the environment so a malformed cross-environment
    -- notification cannot serialize with or block the other environment.
    perform pg_advisory_xact_lock(
      hashtextextended(p_environment || ':' || p_transaction_id, 0)
    );
  end if;

  if p_transaction_id is null then
    insert into public.app_store_notification_events (
      notification_uuid, notification_type, subtype, transaction_id,
      environment, signed_date, reconciliation_status
    ) values (
      p_notification_uuid, p_notification_type, p_subtype, null,
      p_environment, p_signed_date, 'acknowledged'
    ) on conflict (notification_uuid) do nothing;
    if found then
      return query select 'acknowledged'::text, null::uuid, 0::numeric;
      return;
    end if;
    return query select 'already_applied'::text, null::uuid, 0::numeric;
    return;
  end if;

  -- Persist the verified event before looking up the purchase. The signed date
  -- is supplied by Apple's verified notification JWS, never by the caller.
  insert into public.app_store_notification_events (
    notification_uuid, notification_type, subtype, transaction_id,
    environment, signed_date, reconciliation_status
  ) values (
    p_notification_uuid, p_notification_type, p_subtype, p_transaction_id,
    p_environment, p_signed_date, 'pending'
  ) on conflict (notification_uuid) do nothing;
  if not found then
    select * into existing_event
      from public.app_store_notification_events as ane
     where ane.notification_uuid = p_notification_uuid
     for update;
    if existing_event.transaction_id is distinct from p_transaction_id
       or existing_event.environment is distinct from p_environment
       or existing_event.notification_type is distinct from p_notification_type
       or existing_event.subtype is distinct from p_subtype
       or existing_event.signed_date is distinct from p_signed_date then
      -- A notification UUID is immutable even while it is waiting for its
      -- transaction or entitlement. Never let a replay rebind the row.
      return query select 'already_applied'::text, null::uuid, 0::numeric;
      return;
    end if;
    if existing_event.reconciliation_status in
      ('applied', 'acknowledged', 'already_applied', 'superseded') then
      return query select 'already_applied'::text, null::uuid, 0::numeric;
      return;
    end if;
  end if;

  select * into tx
    from public.app_store_transactions as ast
   where ast.transaction_id = p_transaction_id
     and ast.environment = p_environment
   for update;

  if not found then
    -- A same-ID transaction in the other environment is not this event's
    -- purchase and must never be reconciled or blocked by it.
    select * into tx
      from public.app_store_transactions as ast
     where ast.transaction_id = p_transaction_id
     for update;
    if found then
      update public.app_store_notification_events as ane
         set reconciliation_status = 'environment_mismatch'
       where ane.notification_uuid = p_notification_uuid;
      return query select 'environment_mismatch'::text, tx.user_id, 0::numeric;
      return;
    end if;
    update public.app_store_notification_events as ane
       set reconciliation_status = 'pending_transaction'
     where ane.notification_uuid = p_notification_uuid;
    return query select 'transaction_not_found'::text, null::uuid, 0::numeric;
    return;
  end if;

  -- Only the newest verified Apple event determines state. Delivery order and
  -- created_at are tie-breakers, not the source of refund truth.
  select * into latest_event
    from public.app_store_notification_events as ane
   where ane.transaction_id = p_transaction_id
     and ane.environment = p_environment
     and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED')
   order by ane.signed_date desc nulls last,
            ane.created_at desc,
            ane.notification_uuid desc
   limit 1;

  if latest_event.notification_uuid <> p_notification_uuid then
    update public.app_store_notification_events as ane
       set reconciliation_status = 'superseded'
     where ane.notification_uuid = p_notification_uuid;
    return query select 'superseded'::text, tx.user_id, 0::numeric;
    return;
  end if;

  -- A refund/revoke is a state transition, not a consumable debit per
  -- notification UUID. If the immediately prior Apple event has the same
  -- refund meaning, this is a duplicate replay even when the first clawback
  -- was partial because the user had already spent some credits.
  select * into prior_event
    from public.app_store_notification_events as ane
   where ane.transaction_id = p_transaction_id
     and ane.environment = p_environment
     and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED')
     and ane.notification_uuid <> p_notification_uuid
   order by ane.signed_date desc nulls last,
            ane.created_at desc,
            ane.notification_uuid desc
   limit 1;

  if latest_event.notification_type in ('REFUND', 'REVOKE')
     and prior_event.notification_type in ('REFUND', 'REVOKE') then
    update public.app_store_notification_events as ane
       set reconciliation_status = 'already_applied'
     where ane.notification_uuid = p_notification_uuid;
    return query select 'already_applied'::text, tx.user_id, 0::numeric;
    return;
  end if;

  -- Only REFUND/REVOKE and REFUND_REVERSED change balances. Other verified
  -- transaction-bearing notification types are audit-only and must not restore
  -- a prior partial clawback.
  if latest_event.notification_type is null
     or latest_event.notification_type not in
       ('REFUND', 'REVOKE', 'REFUND_REVERSED') then
    update public.app_store_notification_events as ane
       set reconciliation_status = 'acknowledged'
     where ane.notification_uuid = p_notification_uuid;
    return query select 'acknowledged'::text, tx.user_id, 0::numeric;
    return;
  end if;

  select coalesce(sum(ane.applied_credit_delta), 0)
    into prior_net
    from public.app_store_notification_events as ane
   where ane.transaction_id = p_transaction_id
     and ane.environment = p_environment
     and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED');

  if latest_event.notification_type in ('REFUND', 'REVOKE')
     and tx.credited_amount is not null then
    desired_net := -tx.credited_amount;
  else
    -- A reversal returns only the amount actually clawed back, never more.
    desired_net := 0;
  end if;
  requested_delta := desired_net - prior_net;

  select ue.* into entitlement
    from public.user_entitlements as ue
   where ue.user_id = tx.user_id
   for update;

  if not found then
    update public.app_store_notification_events as ane
       set reconciliation_status = 'pending_entitlement'
     where ane.notification_uuid = p_notification_uuid;
    return query select 'entitlement_not_found'::text, tx.user_id, 0::numeric;
    return;
  end if;

  if requested_delta < 0 then
    actual_delta := -least(entitlement.purchased_credit_balance, abs(requested_delta));
  else
    actual_delta := requested_delta;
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
        'signedDate', p_signed_date,
        'requestedDelta', requested_delta
      )
    );
  end if;

  update public.app_store_notification_events as ane
     set applied_credit_delta = actual_delta,
         reconciliation_status = 'applied'
   where ane.notification_uuid = p_notification_uuid;

  return query select 'applied'::text, tx.user_id, actual_delta;
end;
$$;

revoke all on function public.reconcile_app_store_notification(text, text, text, text, text, bigint) from public;
grant execute on function public.reconcile_app_store_notification(text, text, text, text, text, bigint) to service_role;

-- Apple acknowledges notifications even when the transaction's entitlement is
-- not present yet. Re-run those durable events automatically when either
-- dependency arrives; this does not rely on Apple retrying Sandbox events.
create or replace function public.reconcile_pending_app_store_notifications()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  pending public.app_store_notification_events%rowtype;
  tx_user uuid := new.user_id;
begin
  for pending in
    select ane.*
      from public.app_store_notification_events as ane
      join public.app_store_transactions as ast
        on ast.transaction_id = ane.transaction_id
       and ast.environment = ane.environment
     where ast.user_id = tx_user
       and ane.reconciliation_status in
         ('pending', 'pending_transaction', 'pending_entitlement')
     order by ane.signed_date desc nulls last,
              ane.created_at desc,
              ane.notification_uuid desc
  loop
    perform public.reconcile_app_store_notification(
      pending.notification_uuid,
      pending.notification_type,
      pending.subtype,
      pending.transaction_id,
      pending.environment,
      pending.signed_date
    );
  end loop;
  return new;
end;
$$;

revoke all on function public.reconcile_pending_app_store_notifications() from public;
grant execute on function public.reconcile_pending_app_store_notifications() to service_role;

drop trigger if exists reconcile_pending_app_store_notifications_on_entitlement
  on public.user_entitlements;
create trigger reconcile_pending_app_store_notifications_on_entitlement
after insert on public.user_entitlements
for each row execute function public.reconcile_pending_app_store_notifications();

drop trigger if exists reconcile_pending_app_store_notifications_on_transaction
  on public.app_store_transactions;
create trigger reconcile_pending_app_store_notifications_on_transaction
after insert on public.app_store_transactions
for each row execute function public.reconcile_pending_app_store_notifications();

create or replace function public.apply_consumable_purchase(
  p_user_id uuid,
  p_transaction_id text,
  p_original_transaction_id text,
  p_product_id text,
  p_environment text,
  p_credits numeric,
  p_app_account_token uuid default null,
  p_raw_payload jsonb default '{}'::jsonb
) returns table(
  fulfillment_status text,
  entitlement jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  existing_transaction public.app_store_transactions%rowtype;
  current_entitlement public.user_entitlements%rowtype;
  inserted_transaction_id uuid;
  inserted_entitlement_id uuid;
begin
  if p_user_id is null or p_transaction_id is null or length(trim(p_transaction_id)) = 0 then
    raise exception 'purchase identity required';
  end if;
  if p_product_id is null or p_environment not in ('Sandbox', 'Production') then
    raise exception 'purchase metadata required';
  end if;
  if p_credits is null or p_credits <= 0 or p_credits <> trunc(p_credits) then
    raise exception 'consumable credit amount must be a positive whole number';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(p_environment || ':' || p_transaction_id, 0)
  );

  insert into public.user_entitlements (
    user_id, plan_name, is_pro, monthly_credit_allowance,
    purchased_credit_balance, entitlement_source,
    credit_model, introductory_credit_granted_at
  ) values (
    p_user_id, 'free', false, 10, 0, 'introductory_grant',
    'consumable', now()
  ) on conflict (user_id) do nothing
    returning user_id into inserted_entitlement_id;

  if inserted_entitlement_id is not null then
    insert into public.user_credit_ledger (
      user_id, delta, reason, metadata
    ) values (
      p_user_id, 10, 'introductory_credit_grant',
      jsonb_build_object('grant', 'new_account_one_time')
    );
  end if;

  select * into current_entitlement
    from public.user_entitlements as ue
   where ue.user_id = p_user_id
   for update;

  if public.app_store_transaction_is_blocked(p_transaction_id, p_environment) then
    raise exception 'purchase transaction was refunded or revoked';
  end if;

  insert into public.app_store_transactions (
    user_id, transaction_id, original_transaction_id, product_id,
    environment, type, credited_amount, app_account_token, raw_payload
  ) values (
    p_user_id, p_transaction_id, p_original_transaction_id, p_product_id,
    p_environment, 'Consumable', p_credits, p_app_account_token, p_raw_payload
  ) on conflict (transaction_id) do nothing
    returning id into inserted_transaction_id;

  select * into existing_transaction
    from public.app_store_transactions as ast
   where ast.transaction_id = p_transaction_id;

  if existing_transaction.environment is distinct from p_environment then
    raise exception 'purchase transaction belongs to another environment';
  end if;
  if existing_transaction.user_id <> p_user_id then
    raise exception 'purchase transaction is owned by another account';
  end if;

  if inserted_transaction_id is null then
    return query select 'already_applied'::text, to_jsonb(current_entitlement);
    return;
  end if;

  -- Re-check after the insert while holding the same lock. This makes the
  -- refund-before-fulfillment path safe even if the notification raced us.
  if public.app_store_transaction_is_blocked(p_transaction_id, p_environment) then
    raise exception 'purchase transaction was refunded or revoked';
  end if;

  update public.user_entitlements as ue
     set purchased_credit_balance = purchased_credit_balance + p_credits,
         entitlement_source = 'storekit_receipt',
         app_store_original_transaction_id = p_original_transaction_id,
         app_store_latest_transaction_id = p_transaction_id,
         app_store_product_id = p_product_id,
         app_store_environment = p_environment,
         last_validated_at = now(),
         credit_model = 'consumable'
   where ue.user_id = p_user_id;

  insert into public.user_credit_ledger (
    user_id, delta, reason, related_transaction_id, metadata
  ) values (
    p_user_id, p_credits, 'purchase_credit_pack', p_transaction_id,
    jsonb_build_object(
      'productId', p_product_id,
      'environment', p_environment,
      'originalTransactionId', p_original_transaction_id,
      'appAccountToken', p_app_account_token
    )
  );

  select * into current_entitlement
    from public.user_entitlements as ue
   where ue.user_id = p_user_id;
  return query select 'applied'::text, to_jsonb(current_entitlement);
end;
$$;

revoke all on function public.apply_consumable_purchase(uuid,text,text,text,text,numeric,uuid,jsonb) from public;
grant execute on function public.apply_consumable_purchase(uuid,text,text,text,text,numeric,uuid,jsonb) to service_role;
