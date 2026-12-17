-- Consumable-only credit model and atomic App Store fulfillment.
--
-- Existing balances and ledger rows are intentionally preserved. The legacy
-- monthly_credit_allowance column remains the first-spend bucket for already
-- granted balances, but no recurring grant is created by this migration.

alter table public.user_entitlements
  add column if not exists credit_model text not null default 'consumable',
  add column if not exists introductory_credit_granted_at timestamptz;

alter table public.user_entitlements
  drop constraint if exists user_entitlements_credit_model_check;
alter table public.user_entitlements
  add constraint user_entitlements_credit_model_check
  check (credit_model in ('consumable'));

alter table public.app_store_transactions
  add column if not exists app_account_token uuid;

comment on column public.user_entitlements.monthly_credit_allowance is
  'Legacy balance bucket retained for existing customers; no recurring monthly grants are created.';
comment on column public.user_entitlements.introductory_credit_granted_at is
  'One-time introductory credit marker. Null is preserved for legacy accounts whose historical grant cannot be reconstructed.';

-- The transaction id is the idempotency key. This partial index prevents a
-- future code path from recording two introductory grants for one account.
create unique index if not exists user_credit_ledger_one_introductory_grant
  on public.user_credit_ledger (user_id)
  where reason = 'introductory_credit_grant';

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
