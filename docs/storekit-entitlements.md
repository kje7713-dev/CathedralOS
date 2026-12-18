# StoreKit Entitlements — Authority Model & Integration Guide

> **Status: Server-side transaction validation implemented.**
> iOS purchases are validated via the App Store Server API. Backend entitlement
> and credit state is authoritative. Configure the required App Store secrets
> before production launch — see [Required Secrets](#required-secrets) below.

---

## Overview

StoryDonkey uses StoreKit 2 only for new consumable credit purchases. Existing subscription metadata is legacy history. New accounts receive 10 non-renewing introductory credits. This document describes:

1. Which products are offered
2. How client-side entitlement state is derived
3. The authority model (iOS client vs. backend)
4. Backend server-side validation flow
5. Required Apple and Supabase configuration
6. App Store Server Notifications
7. How to test purchases locally

---

## Products

Product IDs are defined centrally in `StoreKitProductIDs.swift` (iOS) and `_product_map.ts` (backend). Do not scatter them across views or services.

| Product ID | Type | Description | Credits Granted |
|---|---|---|---|
| `cathedralos.credits.small` | Consumable | Small credit pack | 20 purchased credits |
| `cathedralos.credits.medium` | Consumable | Medium credit pack | 60 purchased credits |
| `cathedralos.credits.large` | Consumable | Large credit pack | 150 purchased credits |
| `cathedralos.credits.xlarge` | Consumable | Extra-large credit pack | 400 purchased credits |

> These are the configured release identifiers, not a claim that the products exist or are approved in App Store Connect. Verify each exact identifier, consumable type, localized price, availability, and review status before submission. Do not rename identifiers solely to change prices.

---

## Account credit allowances

| Account | One-time credits | Source |
|---|---|---|
| Free | 10 | Default (no purchase) |

One-time credit packs add to the purchased credit balance regardless of plan. Purchased credits do not expire until consumed.

Credit costs per generation length:

| Length | Credits |
|---|---|
| Short | 1 |
| Medium | 2 |
| Long | 4 |
| Chapter | 8 |

---

## Architecture

### Files added / modified in this PR

| File | Purpose |
|---|---|
| `supabase/functions/sync-storekit-entitlement/index.ts` | **Updated** — full App Store Server API validation; replaced placeholder |
| `supabase/functions/sync-storekit-entitlement/_product_map.ts` | **New** — centralized product → entitlement mapping |
| `supabase/functions/sync-storekit-entitlement/_apple_api.ts` | **New** — Apple API JWT signing + transaction verification |
| `supabase/functions/sync-storekit-entitlement/sync_storekit_test.ts` | **New** — TypeScript unit tests |
| `supabase/functions/app-store-server-notification/index.ts` | **Updated** — verified Apple webhook notifications and refund reconciliation |
| `supabase/migrations/20260430100000_add_app_store_tables.sql` | **New** — `app_store_transactions` table + new `user_entitlements` columns |
| `CathedralOSApp/Services/StoreKitValidationService.swift` | **New** — `StoreKitValidationServiceProtocol` + production service + stub |
| `CathedralOSApp/Services/StoreKitEntitlementService.swift` | **Updated** — calls backend validation after purchase/restore |
| `CathedralOSApp/Services/SupabaseConfiguration.swift` | **Updated** — added `storeKitValidateEdgeFunctionPath` |
| `CathedralOSAppTests/StoreKitServerValidationTests.swift` | **New** — Swift unit tests for server validation flow |

### Previous files (unchanged in this PR)

| File | Purpose |
|---|---|
| `Services/StoreKitProductIDs.swift` | Central iOS product ID registry |
| `Models/StoreKitEntitlementModel.swift` | `StoreKitEntitlementState` + `StoreKitPlan` |
| `Features/Account/PaywallView.swift` | Purchase / restore UI |
| `CathedralOSAppTests/StoreKitEntitlementTests.swift` | Existing unit tests (unmodified) |

### Validation flow

```
User taps "Subscribe" / "Buy Credits"
  └─ PaywallView.attemptPurchase(product)
       └─ StoreKitEntitlementService.purchase(product)
            └─ product.purchase() → VerificationResult<Transaction>
                 └─ .verified(transaction):
                      ├─ refreshEntitlement()        ← subscription UI projection only
                      ├─ canonical transaction processor:
                      │    ├─ validateWithBackend([transaction])
                      │    └─ BackendStoreKitValidationService.validateTransactions([tx])
                      │         └─ POST sync-storekit-entitlement
                      │              {mode: "validate_transaction",
                      │               signedTransactionInfo: tx.jwsRepresentation,
                      │               transactionId: tx.id,
                      │               originalTransactionId: tx.originalID}
                      │                   └─ Backend: verify with Apple API
                      │                   └─ Backend: check idempotency (app_store_transactions)
                      │                   └─ Backend: update user_entitlements
                      │                   └─ Backend: insert user_credit_ledger
                      │                   └─ Backend: insert app_store_transactions
                      │                   └─ Returns: {planName, isPro, availableCredits, ...}
                      │    └─ transaction.finish() only after backend success
                 └─ .unverified → no grant and no finish

User taps "Restore Purchases"
  └─ StoreKitEntitlementService.restorePurchases()
       └─ AppStore.sync()
       └─ explicitly drain Transaction.unfinished
            └─ each verified transaction uses the same canonical processor
                 ├─ backend grant (idempotent, including already_applied)
                 └─ finish only after success
       └─ refreshEntitlement() for subscription UI projection

Backend validation failure:
  ├─ network/transient server failure → leave transaction unfinished;
  ├─ auth, session, configuration, decoding, unknown, and ordinary 4xx
  │  failures → also leave transaction unfinished conservatively; and
  └─ only an explicit server-confirmed permanent Apple rejection (revoked
     transaction or bundle mismatch) → finish without granting, record a
     diagnostic, and surface the deliberate terminal error

A successful purchase/restore is not turned into a failure when the separate
credit-state display refresh fails. The UI reports completion with a stale-
balance message and can refresh later.
```

---

## Authority Model

> ⚠️ **This is the most important section.**

### iOS client

The iOS client derives entitlement state from StoreKit 2 locally verified transactions.

- Provides **fast UI feedback** after purchase
- Projects subscription state locally for responsive UI
- Does not reconstruct consumable credit balances from `Transaction.currentEntitlements`
- Can be bypassed by a determined user (jailbreak, network proxy, etc.)
- **Must NOT be trusted for billing enforcement**

### Backend (authoritative)

The backend validates every transaction via Apple's App Store Server API before granting credits.

- `sync-storekit-entitlement` calls `GET /inApps/v1/transactions/{transactionId}` with a server-signed JWT
- The transaction is recorded in `app_store_transactions` — same transaction ID cannot be applied twice
- `user_entitlements` and `user_credit_ledger` are updated only after Apple-verified data
- The `generate-story` Edge Function enforces credits server-side; iOS client state is a fast-fail UX optimization

### Why not trust iOS-submitted claims directly?

1. iOS can be compromised (jailbreak, proxied network requests, binary modification).
2. The iOS app only has access to the anon key — it cannot write to `user_entitlements` directly (RLS blocks it).
3. Apple's App Store Server API is the ground truth for purchase validity, revocations, and refunds.

---

## Required Secrets

Set these via `supabase secrets set <KEY>=<VALUE>` before production launch:

| Secret | Description | Source |
|---|---|---|
| `APP_STORE_KEY_ID` | Key identifier | App Store Connect → Users & Access → Integrations → App Store Connect API |
| `APP_STORE_ISSUER_ID` | Issuer ID | Same location as Key ID |
| `APP_STORE_PRIVATE_KEY` | Full contents of the `.p8` file | Download once from App Store Connect (cannot be re-downloaded) |
| `APP_STORE_BUNDLE_ID` | App bundle identifier | e.g. `com.example.cathedralos` |
| `APP_STORE_ENVIRONMENT` | `"Sandbox"` or `"Production"` | Use `"Sandbox"` for TestFlight; `"Production"` for release |
| `APP_STORE_APPLE_ID` | Numeric App Store app ID | Required when `APP_STORE_ENVIRONMENT` is `"Production"` |

> **Security**: These secrets are NEVER placed in the iOS app. They live server-side only in Supabase Edge Function environment.

### Behavior when secrets are absent

If the Apple API secrets are not set, the `validate_transaction` path returns HTTP 503. This prevents silent failures — the iOS client will show a recoverable error and the user can retry once secrets are configured. The only exception is a local Supabase instance (`localhost` or `127.0.0.1`) with `APP_STORE_ALLOW_UNVERIFIED_TRANSACTIONS=true`; hosted environments never accept client-decoded transaction claims.

---

## Idempotency

The same transaction cannot double-grant credits. The backend enforces this via the `app_store_transactions` table:

1. Before applying any grant, the function queries: `SELECT FROM app_store_transactions WHERE transaction_id = ?`
2. If a row exists, the function returns the current entitlement state with `alreadyApplied: true` (HTTP 200).
3. The iOS client treats this as success and does not show an error.

This means:
- Calling the validation endpoint twice with the same transaction ID is safe.
- Restore Purchases can be called multiple times without double-granting.
- App Store Server Notification retries (if implemented) are safe.

---

## App Store Server Notifications

The `app-store-server-notification` Edge Function verifies Apple’s signed
notification envelope and signed transaction information using Apple’s root
certificate chain, then calls an idempotent database reconciliation function.

**Current state:**
- Rejects malformed or unverifiable payloads.
- Validates bundle ID, environment, certificate chain, and nested transaction signature.
- Records each Apple notification UUID once.
- Applies consumable refunds/reversals without allowing the purchased balance below zero.
- Returns a retryable response when a notification arrives before the purchase sync.

**Operator setup:**

1. Configure the webhook URL in App Store Connect:
   - App Store Connect → Your App → App Information → App Store Server Notifications
   - URL: `https://<project-ref>.supabase.co/functions/v1/app-store-server-notification`
   - Select Version 2.

2. Set `APP_STORE_APPLE_ID` for production verification.

3. Notification types are routed as follows:
   - Historical subscription events are acknowledged but cannot grant or replenish credits.
   - `REFUND` / `REVOKE` → remove granted credits, revoke entitlement
   - `DID_CHANGE_RENEWAL_STATUS` → log only (no immediate action needed)

4. Verify refund and reversal delivery in both Sandbox and Production before submission.

---

## Local / TestFlight Testing

To test purchases without real money:

1. **StoreKit configuration file**: Add a `.storekit` configuration file to the project and select it in the scheme's "Run > Options > StoreKit Configuration" setting.
2. For a local Supabase fixture only, set `APP_STORE_ALLOW_UNVERIFIED_TRANSACTIONS=true`; never set this on a hosted project.
3. **Xcode Simulator**: StoreKit transactions in the Simulator use the local configuration file; no Apple ID or payment required.
4. **TestFlight**: Use Sandbox Apple IDs for TestFlight purchase testing. No real charge is made.
5. **Transaction manager**: Use Xcode's "Debug > StoreKit > Manage Transactions" to inspect and control transaction state during development.
6. **Backend**: Set `APP_STORE_ENVIRONMENT=Sandbox` when using Sandbox transactions.

### Suggested StoreKit configuration file location

```
CathedralOSApp/Configuration/StoreKitConfig.storekit
```

Add the product IDs from `StoreKitProductIDs.swift` to the configuration file.

---

## Security Notes

- Never place App Store private keys in the iOS app or commit them to source control.
- The iOS app only uses the Supabase anon key — it cannot mutate `user_entitlements` directly.
- The `StoreKitEntitlementService` only calls public StoreKit 2 APIs; no secrets are used client-side.
- Server-side validation uses the App Store Server API with a Supabase-stored private key.
- Unverified StoreKit transactions (`VerificationResult.unverified`) are explicitly not granted entitlement.
- Client-supplied `productId` values are ignored — only Apple-verified product IDs are used.
- Bundle ID mismatch (Apple payload vs. server config) results in a 403 rejection.

---

## Files

| File | Role |
|---|---|
| `StoreKitProductIDs.swift` | Central iOS product ID registry |
| `StoreKitEntitlementModel.swift` | `StoreKitEntitlementState`, `StoreKitPlan` |
| `StoreKitEntitlementService.swift` | Purchase, restore, transaction listener, backend validation call |
| `StoreKitValidationService.swift` | Protocol + backend HTTP service + stub |
| `PaywallView.swift` | Subscribe, buy credit pack, restore UI |
| `StoreKitEntitlementTests.swift` | Unit tests (no live App Store calls) |
| `StoreKitServerValidationTests.swift` | Unit tests for backend validation flow |
| `UsageLimitService.swift` | Backend credit-state application remains the production credit authority |
| `AccountView.swift` | Subscription section, restore action, paywall sheet |
| `CathedralOSApp.swift` | Starts transaction listener at launch |
| `sync-storekit-entitlement/index.ts` | Edge Function: validates transaction + applies grant |
| `sync-storekit-entitlement/_product_map.ts` | Backend product → entitlement mapping |
| `sync-storekit-entitlement/_apple_api.ts` | Apple API JWT + transaction verification |
| `app-store-server-notification/index.ts` | Stub webhook for Apple lifecycle events |
