# Monetization and App Review overhaul checkpoint

Branch: `codex/monetization-app-review-overhaul`
Base: `origin/main` at `8d017d93`

## Scope

Move new accounts and new purchases to one-time consumable credit packs,
preserve legacy balances/history, harden Apple fulfillment, inventory provider
pricing, and document App Review readiness. Generation prompt architecture and
creative budgets remain unchanged.

Kevin confirmed that there are no existing subscription members or subscription
obligations. Legacy subscription columns and fixtures remain inert historical
compatibility surfaces rather than an active customer migration requirement.

## Evidence and completed work

- Audited recent PRs and current source on a fresh origin/main worktree.
- Confirmed existing fractional six-decimal credit settlement and 4x provider
  markup architecture.
- Confirmed current Apple transaction flow had a client-JWS fallback and
  sequential entitlement/ledger/transaction writes.
- Removed new subscription products/UI and added localized StoreKit price
  presentation.
- Added an atomic consumable purchase RPC with transaction ownership checks,
  one-time introductory marker, and idempotent fulfillment.
- Added pricing matrix and App Review readiness separation.

## Unresolved before PR completion

- Add/verify tier-specific pricing fields and effective provider service-tier
  settlement for Fast/long-context variants.
- Complete Apple notification signature/refund reconciliation or clearly leave
  it as a documented blocker in the PR.
- Run focused Deno tests and hosted CI; Swift XCTest is unavailable on Linux.
- Independent review the final diff. Do not merge, deploy, or run TestFlight.
