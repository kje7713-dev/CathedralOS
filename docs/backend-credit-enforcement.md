# Backend credit enforcement

The backend is authoritative for credit availability, pricing snapshots, reservations, settlement, refunds, and ledger history. Client-side checks are only fast-fail UX.

## Compatibility model

`user_entitlements.monthly_credit_allowance` remains in the schema because existing customers may have a real historical balance there. New code does not run a monthly reset or create subscription entitlements. New accounts receive one 10-credit introductory grant, and new Apple purchases are consumable credit packs.

## Invariants

- Provider calls are admitted only after a realistic maximum-charge check.
- Reservations and settlements use the existing six-decimal, atomic SQL functions and 4x provider-cost multiplier.
- Provider usage, cached input, cache-write input, output, and reasoning tokens are recorded for reconciliation.
- Successful output is checkpointed before settlement; retry paths use stable attempt identities and do not redispatch an already-settled provider call.
- Failed/interrupted work refunds unused reservations through the existing recovery path.
- Apple purchase fulfillment uses `apply_consumable_purchase`, which locks the entitlement row and records the transaction, balance, and ledger mutation as one idempotent transaction. A transaction cannot be claimed by another account.

## Required verification

Run focused Deno and hosted Supabase tests for every billing change. Verify the live generation-model catalog against official provider pricing before enabling a model or service tier. Do not enable Fast, Ultrafast, Batch, Flex, background, or long-context rates without a verified model-specific rate.

Apple Server Notifications v2 remains a separate release blocker until its JWS certificate-chain validation and refund/reversal reconciliation are implemented and tested with Apple fixtures.
