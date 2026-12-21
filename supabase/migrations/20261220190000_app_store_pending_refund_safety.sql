-- Durable App Store refund/revocation state and pre-fulfillment blocking.

alter table public.app_store_notification_events
  add column if not exists reconciliation_status text not null default 'pending';

-- Rows created by the previous schema were fully handled before this state
-- column existed. Preserve their historical idempotency state during upgrade.
update public.app_store_notification_events
   set reconciliation_status = case
     when transaction_id is null then 'acknowledged'
     else 'applied'
   end
 where reconciliation_status = 'pending'
   and created_at < now();

create index if not exists app_store_notification_events_transaction_state
  on public.app_store_notification_events (transaction_id, created_at desc)
  where transaction_id is not null;

create or replace function public.app_store_transaction_is_blocked(p_transaction_id text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select coalesce((
    select ane.notification_type in ('REFUND', 'REVOKE')
      from public.app_store_notification_events ane
     where ane.transaction_id = p_transaction_id
       and ane.notification_type in ('REFUND', 'REVOKE', 'REFUND_REVERSED')
     order by ane.created_at desc, ane.notification_uuid desc
     limit 1
  ), false);
$$;

revoke all on function public.app_store_transaction_is_blocked(text) from public;
grant execute on function public.app_store_transaction_is_blocked(text) to service_role;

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
  existing_event public.app_store_notification_events%rowtype;
  prior_net numeric(18,6) := 0;
  requested_delta numeric(18,6) := 0;
  actual_delta numeric(18,6) := 0;
begin
  if p_notification_uuid is null or length(trim(p_notification_uuid)) = 0 then
    raise exception 'notification identity required';
  end if;

  if p_transaction_id is not null then
    -- Serialize notification reconciliation and fulfillment for this exact
    -- transaction, including the refund-before-purchase race.
    perform pg_advisory_xact_lock(hashtextextended(p_transaction_id, 0));
  end if;

  -- Summary/TEST notifications have no transaction to reconcile, but their
  -- UUID still needs durable idempotency.
  if p_transaction_id is null then
    insert into public.app_store_notification_events (
      notification_uuid, notification_type, subtype, transaction_id, environment,
      reconciliation_status
    ) values (
      p_notification_uuid, p_notification_type, p_subtype, null, p_environment,
      'acknowledged'
    ) on conflict (notification_uuid) do nothing;
    if found then
      return query select 'acknowledged'::text, null::uuid, 0::numeric;
    end if;
    return query select 'already_applied'::text, null::uuid, 0::numeric;
    return;
  end if;

  -- Persist transaction-bearing notifications before looking up the purchase.
  -- Apple Sandbox does not become the source of truth for retry delivery.
  insert into public.app_store_notification_events (
    notification_uuid, notification_type, subtype, transaction_id, environment,
    reconciliation_status
  ) values (
    p_notification_uuid, p_notification_type, p_subtype, p_transaction_id,
    p_environment, 'pending'
  ) on conflict (notification_uuid) do nothing;
  if not found then
    select * into existing_event
      from public.app_store_notification_events
     where notification_uuid = p_notification_uuid
     for update;
    if existing_event.reconciliation_status in ('applied', 'acknowledged', 'already_applied') then
      return query select 'already_applied'::text, null::uuid, 0::numeric;
      return;
    end if;
  end if;

  select * into tx
    from public.app_store_transactions
   where transaction_id = p_transaction_id
   for update;

  if not found then
    update public.app_store_notification_events set reconciliation_status = 'pending_transaction' where notification_uuid = p_notification_uuid;
    return query select 'transaction_not_found'::text, null::uuid, 0::numeric;
    return;
  end if;

  -- Match verified environment to the original purchase. Sandbox events
  -- cannot remove balances granted for production transactions.
  if tx.environment is distinct from p_environment then
    update public.app_store_notification_events set reconciliation_status = 'environment_mismatch' where notification_uuid = p_notification_uuid;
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
        and reconciliation_status in ('pending', 'pending_transaction', 'pending_entitlement', 'applied')
        and notification_uuid <> p_notification_uuid
  ) then
    update public.app_store_notification_events
       set reconciliation_status = 'already_applied'
     where notification_uuid = p_notification_uuid;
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
    update public.app_store_notification_events set reconciliation_status = 'pending_entitlement' where notification_uuid = p_notification_uuid;
    return query select 'entitlement_not_found'::text, tx.user_id, 0::numeric;
    return;
  end if;

  if requested_delta < 0 then
    actual_delta := -least(entitlement.purchased_credit_balance, abs(requested_delta));
  else
    actual_delta := requested_delta;
  end if;

  -- Historical subscriptions are recorded but cannot renew or replenish credits.
  -- Apple subscription retirement is an App Store Connect operator action.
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

  update public.app_store_notification_events
     set reconciliation_status = 'applied'
   where notification_uuid = p_notification_uuid;

  return query select 'applied'::text, tx.user_id, actual_delta;
end;
$$;


revoke all on function public.reconcile_app_store_notification(text,text,text,text,text) from public;
grant execute on function public.reconcile_app_store_notification(text,text,text,text,text) to service_role;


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
  if p_product_id is null or p_environment is null then
    raise exception 'purchase metadata required';
  end if;
  if p_credits is null or p_credits <= 0 or p_credits <> trunc(p_credits) then
    raise exception 'consumable credit amount must be a positive whole number';
  end if;

  -- Use the same transaction-scoped lock as notification reconciliation so a
  -- pending refund cannot interleave between the block check and the grant.
  perform pg_advisory_xact_lock(hashtextextended(p_transaction_id, 0));

  -- Serialize entitlement creation and balance mutation. Existing rows are
  -- never rewritten to remove balances or historical plan metadata.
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
    from public.user_entitlements
   where user_id = p_user_id
   for update;

  -- A verified refund/revocation notification may arrive before fulfillment.
  -- Never let an older signed JWS grant credits after that durable block.
  if public.app_store_transaction_is_blocked(p_transaction_id) then
    raise exception 'purchase transaction was refunded or revoked';
  end if;

  -- Insert-first plus the unique transaction key makes concurrent retries
  -- idempotent. A transaction already owned by another user is a hard error,
  -- never a transferable purchase.
  insert into public.app_store_transactions (
    user_id, transaction_id, original_transaction_id, product_id,
    environment, type, credited_amount, app_account_token, raw_payload
  ) values (
    p_user_id, p_transaction_id, p_original_transaction_id, p_product_id,
    p_environment, 'Consumable', p_credits, p_app_account_token, p_raw_payload
  ) on conflict (transaction_id) do nothing
    returning id into inserted_transaction_id;

  select * into existing_transaction
    from public.app_store_transactions
   where transaction_id = p_transaction_id;

  if existing_transaction.user_id <> p_user_id then
    raise exception 'purchase transaction is owned by another account';
  end if;

  if inserted_transaction_id is null then
    return query select 'already_applied'::text,
      to_jsonb(current_entitlement);
    return;
  end if;

  update public.user_entitlements
     set purchased_credit_balance = purchased_credit_balance + p_credits,
         entitlement_source = 'storekit_receipt',
         app_store_original_transaction_id = p_original_transaction_id,
         app_store_latest_transaction_id = p_transaction_id,
         app_store_product_id = p_product_id,
         app_store_environment = p_environment,
         last_validated_at = now(),
         credit_model = 'consumable'
   where user_id = p_user_id;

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
    from public.user_entitlements
   where user_id = p_user_id;
  return query select 'applied'::text, to_jsonb(current_entitlement);
end;
$$;


revoke all on function public.apply_consumable_purchase(uuid,text,text,text,text,numeric,uuid,jsonb) from public;
grant execute on function public.apply_consumable_purchase(uuid,text,text,text,text,numeric,uuid,jsonb) to service_role;
