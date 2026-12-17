# Generation credits

StoryDonkey uses backend-authoritative, non-expiring consumable credits.

## New-account and purchase policy

- A new account receives one introductory grant of 10 credits.
- The introductory grant is not monthly and is never replenished.
- Purchased credits do not expire.
- New customers do not need a subscription or premium membership.
- Existing balances, legacy entitlement columns, and historical ledger rows are preserved.
- Credit packs are 20/$0.99, 60/$2.99, 150/$6.99, and 400/$14.99. The app uses Apple's localized StoreKit `displayPrice`; App Store Connect configuration remains an operator verification step.

The legacy `monthly_credit_allowance` field is retained as a balance bucket for backward compatibility. It must not be reset or replenished by new code.

## Generation costs

| Length mode | Credits |
|---|---:|
| Short | 1 |
| Medium | 2 |
| Long | 4 |
| Chapter | 8 |

The backend recomputes cost and the client-side check is only a fast-fail UX optimization. Provider usage and six-decimal fractional settlement are handled by the existing atomic billing architecture; cache and reasoning token fields are recorded separately.

## Purchase integrity

`sync-storekit-entitlement` requires server-side Apple transaction validation. It rejects missing Apple credentials, non-consumable products, revoked transactions, unknown products, and account-token mismatches. The `apply_consumable_purchase` database function serializes entitlement creation, transaction ownership, balance mutation, and ledger insertion under one transaction and treats repeated transaction IDs as idempotent.

## Remaining release work

See [`app-review-readiness.md`](app-review-readiness.md) and [`model-pricing-matrix.md`](model-pricing-matrix.md). App Store Server Notification signature verification/refund reconciliation and App Store Connect product verification must be completed before release.
