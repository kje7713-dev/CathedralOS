begin;
select plan(4);
insert into auth.users(id,aud,role,email) values
('00000000-0000-4000-8000-000000009731','authenticated','authenticated','intro-test@example.invalid');
select is((select monthly_credit_allowance from public.ensure_intro_credit_entitlement('00000000-0000-4000-8000-000000009731')),10::numeric,'new account starts with 10');
update public.user_entitlements set monthly_credit_allowance=2.25,purchased_credit_balance=60
where user_id='00000000-0000-4000-8000-000000009731';
select is((select monthly_credit_allowance from public.ensure_intro_credit_entitlement('00000000-0000-4000-8000-000000009731')),2.25::numeric,'repeated initialization does not replenish');
select is((select purchased_credit_balance from public.ensure_intro_credit_entitlement('00000000-0000-4000-8000-000000009731')),60::numeric,'initialization preserves purchased balance');
select is((select count(*) from public.user_credit_ledger where user_id='00000000-0000-4000-8000-000000009731' and reason='introductory_credit_grant'),1::bigint,'one introductory ledger grant');
select * from finish();
rollback;
