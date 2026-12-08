# Outline credit reconciliation plan

Status: planning only. No balances, ledger rows, or production runs were modified.

## Confirmed production evidence

Read-only production query of `outline_suggestion_runs` confirmed:

- `a3b3d68d-904e-4617-aed9-1de4fb2f2ee2` — `legacy_v1`, completed, 42 suggestions, `4.584784` credits.
- `77977223-80af-46ca-a384-f511f13ab76b` — `integrated_blueprint_v1`, completed, 2 suggestions, `8.675856` credits.
- Earlier paid integrated failures requiring review:
  - `75e21429-fb88-4c25-b348-1b71e12becd2` — `0.759696`, provider outage, no suggestions.
  - `fd462adc-4fc5-459f-997a-4dc3adbb8050` — `0.637856`, provider outage, no suggestions.
  - `2f654d7b-d58c-4213-ad1f-42577f506d42` — `6.479056`, server error, no suggestions.

## Supported mechanism assessment

- The auditable credit model is `user_entitlements` plus immutable `user_credit_ledger`.
- `generation_refund` and `admin_adjustment` are documented reason codes.
- `admin-grant-credits` is an audited service-role path, but its current implementation is **not idempotent**: repeated requests insert repeated grants and balance increments.
- No generic idempotent customer-credit-adjustment/refund RPC was identified for these outline runs. Do not use `admin-grant-credits` for reconciliation without first adding an operator-controlled idempotency key and duplicate guard, or performing a separately reviewed service-role ledger operation.

## Proposed review and execution sequence

1. Reconcile each candidate run against `generation_provider_attempts`, `generation_usage_events`, settlement status, and the user's current ledger; do not infer refund amount solely from `credit_cost_charged`.
2. Classify provider cost versus customer charge and verify whether any output was delivered or accepted.
3. Obtain explicit authorization for each customer balance adjustment and its exact amount.
4. Use a separately reviewed idempotent adjustment operation that records the run ID, source usage/ledger IDs, reason, operator, and adjustment key.
5. Verify entitlement balance and immutable ledger delta after the operation; never edit or delete historical settlement rows.

This plan is intentionally separate from the production routing rollback and does not authorize refunds.
