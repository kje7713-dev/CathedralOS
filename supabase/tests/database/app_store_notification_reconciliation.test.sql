begin;
select plan(49);

-- Refund/reversal fixtures prove notification UUID idempotency and bounded
-- purchased-credit reconciliation without touching a production account.
insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-000000009701', 'authenticated', 'authenticated', 'pr970-notifications@example.invalid')
on conflict (id) do nothing;

insert into public.user_entitlements (
  user_id, plan_name, is_pro, monthly_credit_allowance,
  purchased_credit_balance, entitlement_source
) values (
  '00000000-0000-4000-8000-000000009701', 'free', false, 10, 60, 'storekit_receipt'
);

insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009701', 'notif-credit-tx', 'notif-credit-tx',
  'cathedralos.credits.medium', 'Sandbox', 'Consumable', 60
);

select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-refund-1', 'REFUND', null, 'notif-credit-tx', 'Sandbox', 200
  )),
  'applied', 'refund applies once'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  0::integer, 'refund cannot make the purchased balance negative'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-refund-1', 'REFUND', null, 'notif-credit-tx', 'Sandbox', 200
  )),
  'already_applied', 'same notification UUID is idempotent'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-refund-2', 'REFUND', null, 'notif-credit-tx', 'Sandbox', 201
  )),
  'already_applied', 'duplicate refund meaning is idempotent across UUIDs'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-reversal-1', 'REFUND_REVERSED', null, 'notif-credit-tx', 'Sandbox', 300
  )),
  'applied', 'refund reversal restores the amount actually clawed back'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  60::integer, 'refund reversal restores purchased credits'
);
select is(
  (select applied_credit_delta from public.reconcile_app_store_notification(
    'notif-reversal-2', 'REFUND_REVERSED', null, 'notif-credit-tx', 'Sandbox'
  )), 0::numeric, 'a reversal with a different UUID cannot mint credits'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-wrong-env', 'REFUND', null, 'notif-credit-tx', 'Production'
  )), 'environment_mismatch', 'notification environment must match the transaction'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-unknown', 'REFUND', null, 'missing-transaction', 'Sandbox'
  )),
  'transaction_not_found', 'unknown transactions remain retryable'
);
select is(
  (select reconciliation_status from public.app_store_notification_events
   where notification_uuid = 'notif-unknown'),
  'pending_transaction', 'unknown refund is durably persisted as pending'
);

-- A pending event is also replayed when its transaction arrives later, as
-- long as the entitlement already exists.
insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-000000009704', 'authenticated', 'authenticated', 'pr970-missing-transaction@example.invalid')
on conflict (id) do nothing;
insert into public.user_entitlements (
  user_id, plan_name, is_pro, monthly_credit_allowance,
  purchased_credit_balance, entitlement_source
) values (
  '00000000-0000-4000-8000-000000009704', 'free', false, 3, 60,
  'storekit_receipt'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-missing-transaction', 'REFUND', null,
    'notif-missing-transaction-tx', 'Sandbox'
  )),
  'transaction_not_found', 'missing transaction remains durably pending'
);
insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009704', 'notif-missing-transaction-tx',
  'notif-missing-transaction-tx', 'cathedralos.credits.medium', 'Sandbox',
  'Consumable', 60
);
select is(
  (select reconciliation_status from public.app_store_notification_events
   where notification_uuid = 'notif-missing-transaction'),
  'applied', 'pending refund is replayed when transaction becomes available'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009704'),
  0::integer, 'transaction recovery claws back the existing entitlement'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-test-1', 'TEST', null, null, 'Sandbox'
  )),
  'acknowledged', 'summary/test notifications are durably acknowledged'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-test-1', 'TEST', null, null, 'Sandbox'
  )),
  'already_applied', 'summary/test notification UUIDs are idempotent'
);

-- A notification can arrive before the purchase sync creates the entitlement.
-- It must remain retryable rather than being consumed as handled.
insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-000000009702', 'authenticated', 'authenticated', 'pr970-missing-entitlement@example.invalid')
on conflict (id) do nothing;
insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009702', 'notif-missing-entitlement-tx',
  'notif-missing-entitlement-tx', 'cathedralos.credits.medium', 'Sandbox',
  'Consumable', 60
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-missing-entitlement', 'REFUND', null,
    'notif-missing-entitlement-tx', 'Sandbox'
  )),
  'entitlement_not_found',
  'missing entitlements remain retryable for the HTTP 409 handler path'
);

-- The durable pending event is replayed automatically when its missing
-- entitlement is created; no Apple retry is required.
insert into public.user_entitlements (
  user_id, plan_name, is_pro, monthly_credit_allowance,
  purchased_credit_balance, entitlement_source
) values (
  '00000000-0000-4000-8000-000000009702', 'free', false, 3, 60,
  'storekit_receipt'
);
select is(
  (select reconciliation_status from public.app_store_notification_events
   where notification_uuid = 'notif-missing-entitlement'),
  'applied', 'pending refund is replayed when entitlement becomes available'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009702'),
  0::integer, 'replayed pending refund claws back the restored entitlement'
);
select is(
  (select count(*) from public.user_credit_ledger
   where user_id = '00000000-0000-4000-8000-000000009702'
     and reason = 'app_store_refund'),
  1::bigint, 'pending refund recovery writes exactly one ledger entry'
);

insert into public.user_entitlements (
  user_id, plan_name, is_pro, monthly_credit_allowance,
  purchased_credit_balance, entitlement_source, app_store_latest_transaction_id
) values (
  '00000000-0000-4000-8000-000000009701', 'free', false, 3, 0,
  'storekit_receipt', 'notif-subscription-tx'
)
on conflict (user_id) do update set
  plan_name = excluded.plan_name,
  is_pro = excluded.is_pro,
  monthly_credit_allowance = excluded.monthly_credit_allowance,
  app_store_latest_transaction_id = excluded.app_store_latest_transaction_id;

insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009701', 'notif-subscription-tx', 'notif-subscription-tx',
  'cathedralos.pro.monthly', 'Sandbox', 'Auto-Renewable Subscription', null
);

select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-sub-refund', 'REFUND', null, 'notif-subscription-tx', 'Sandbox'
  )),
  'applied', 'subscription refund is acknowledged'
);
select is(
  (select is_pro from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  false, 'legacy subscription refund cannot change credit-only status'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-sub-reversal', 'REFUND_REVERSED', null, 'notif-subscription-tx', 'Sandbox'
  )),
  'applied', 'subscription refund reversal is acknowledged'
);
select is(
  (select is_pro from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  false, 'legacy subscription refund reversal cannot restore Pro'
);

-- A refund can arrive before purchase fulfillment. The pending event must
-- block a later replay of the signed purchase transaction.
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-before-fulfillment', 'REFUND', null,
    'before-fulfillment-tx', 'Sandbox'
  )),
  'transaction_not_found', 'refund before fulfillment is durably pending'
);
select throws_ok(
  $$select * from public.apply_consumable_purchase(
    '00000000-0000-4000-8000-000000009701', 'before-fulfillment-tx',
    'before-fulfillment-tx', 'cathedralos.credits.medium', 'Sandbox',
    60, null, '{}'::jsonb
  )$$,
  'purchase transaction was refunded or revoked',
  'pending refund blocks later fulfillment'
);
select is(
  (select count(*) from public.user_credit_ledger
   where related_transaction_id = 'before-fulfillment-tx'),
  0::bigint, 'blocked fulfillment grants no credits'
);


-- Apple signed chronology, not delivery order, determines the current state.
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-reversal-old', 'REFUND_REVERSED', null, 'notif-credit-tx', 'Sandbox', 250
  )), 'superseded', 'an older reversal cannot undo a newer refund state'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  60::integer, 'out-of-order reversal leaves the newest refund state unchanged'
);

-- Same transaction IDs are isolated by environment for notification blocking.
insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009701', 'cross-environment-tx',
  'cross-environment-tx', 'cathedralos.credits.small', 'Production',
  'Consumable', 10
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-cross-env', 'REFUND', null, 'cross-environment-tx', 'Sandbox', 400
  )), 'environment_mismatch', 'cross-environment notifications do not reconcile another purchase'
);
select is(
  public.app_store_transaction_is_blocked('cross-environment-tx', 'Sandbox'),
  false, 'cross-environment refund cannot block the production transaction'
);
select is(
  public.app_store_transaction_is_blocked('cross-environment-tx', 'Production'),
  false, 'environment mismatch is not a refund for the production transaction'
);

-- A newer verified reversal restores the amount actually clawed back.
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-reversal-new', 'REFUND_REVERSED', null, 'notif-credit-tx', 'Sandbox', 500
  )), 'applied', 'newer reversal is applied from signed chronology'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  60::integer, 'newer reversal restores the prior refund exactly once'
);

select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-refund-after-reversal', 'REFUND', null,
    'notif-credit-tx', 'Sandbox', 450
  )), 'superseded', 'an older refund cannot override a newer reversal'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009701'),
  60::integer, 'older refund after reversal leaves the restored balance intact'
);

-- A notification UUID is immutable idempotency identity, even if a replay
-- attempts to attach different transaction or environment fields.
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-refund-1', 'REFUND', null,
    'cross-environment-tx', 'Production', 999
  )), 'already_applied', 'same notification UUID cannot be rebound'
);
select is(
  (select count(*) from public.app_store_notification_events
   where notification_uuid = 'notif-refund-1'
     and transaction_id = 'notif-credit-tx'
     and environment = 'Sandbox'),
  1::bigint, 'same UUID retains its original transaction and environment'
);


-- Partial clawback must not make a later unrelated purchase pay for a
-- duplicate historical refund notification.
insert into auth.users (id, aud, role, email)
values ('00000000-0000-4000-8000-000000009703', 'authenticated', 'authenticated', 'pr977-partial-refund@example.invalid')
on conflict (id) do nothing;
insert into public.user_entitlements (
  user_id, plan_name, is_pro, monthly_credit_allowance,
  purchased_credit_balance, entitlement_source
) values (
  '00000000-0000-4000-8000-000000009703', 'free', false, 3, 20,
  'storekit_receipt'
);
insert into public.app_store_transactions (
  user_id, transaction_id, original_transaction_id, product_id,
  environment, type, credited_amount
) values (
  '00000000-0000-4000-8000-000000009703', 'partial-refund-tx',
  'partial-refund-tx', 'cathedralos.credits.medium', 'Sandbox',
  'Consumable', 60
);
select is(
  (select applied_credit_delta from public.reconcile_app_store_notification(
    'notif-partial-refund-1', 'REFUND', null,
    'partial-refund-tx', 'Sandbox', 100
  )), -20::numeric, 'partial refund claws back only the available balance'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009703'),
  0::integer, 'partial refund leaves no balance to claw back twice'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-partial-refund-2', 'REFUND', null,
    'partial-refund-tx', 'Sandbox', 101
  )), 'already_applied', 'duplicate refund after partial clawback is idempotent'
);
select is(
  (select fulfillment_status from public.apply_consumable_purchase(
    '00000000-0000-4000-8000-000000009703', 'unrelated-new-purchase',
    'unrelated-new-purchase', 'cathedralos.credits.small', 'Sandbox',
    20, null, '{}'::jsonb
  )), 'applied', 'unrelated purchase fulfills normally after partial refund'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-partial-refund-3', 'REFUND', null,
    'partial-refund-tx', 'Sandbox', 102
  )), 'already_applied', 'historical duplicate cannot debit the new purchase'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009703'),
  20::integer, 'new purchase balance is preserved after duplicate refund replay'
);

select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-partial-unrelated', 'CONSUMPTION_REQUEST', null,
    'partial-refund-tx', 'Sandbox', 103
  )), 'superseded', 'unrelated notification cannot restore a partial refund'
);
select is(
  (select purchased_credit_balance from public.user_entitlements
   where user_id = '00000000-0000-4000-8000-000000009703'),
  20::integer, 'unrelated notification leaves the new purchase intact'
);

-- A pending UUID cannot be rebound to another transaction or environment.
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-unknown', 'REFUND', null,
    'different-pending-tx', 'Production', 999
  )), 'already_applied', 'pending notification UUID cannot be rebound'
);
select is(
  (select transaction_id from public.app_store_notification_events
   where notification_uuid = 'notif-unknown'),
  'missing-transaction', 'pending UUID retains its original transaction'
);
select is(
  (select reconciliation_status from public.reconcile_app_store_notification(
    'notif-unknown', 'REFUND', null,
    'missing-transaction', 'Sandbox', 999
  )), 'already_applied', 'pending UUID cannot be rebound to a different signed date'
);
select is(
  (select signed_date from public.app_store_notification_events
   where notification_uuid = 'notif-unknown'),
  null::bigint, 'pending UUID retains its original signed date'
);

select * from finish();
rollback;
