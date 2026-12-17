# Apple App Review readiness

This document separates repository evidence from actions that require Apple,
legal, or operator access. It is not a claim that the app is ready to submit.

## Implemented or covered by code in this PR

- The new-customer product model is consumable credits only. Existing balance
  columns and historical ledger rows remain intact; no recurring grant is
  introduced by the new schema.
- StoreKit product loading uses only the four credit packs and displays Apple's
  localized StoreKit prices.
- Purchase fulfillment requires server-side Apple transaction verification,
  app-account binding, and one atomic database function for idempotent
  transaction recording, balance mutation, and ledger insertion.
- Public sharing retains server-side ownership/provenance/moderation checks;
  private generation prompts are not rewritten as part of publication
  moderation.
- Account deletion and private-row RLS remain existing product controls and are
  included in the release checklist.

## Required operator / App Store Connect / legal actions

- Configure and production-test the Apple App Store Server API key and bundle
  ID secrets. A missing server credential now fails closed rather than crediting
  a client-decoded JWS.
- Configure App Store Server Notifications v2 and validate refund/revocation
  delivery in both Sandbox and Production. The notification receiver remains a
  tracked implementation blocker until Apple JWS certificate-chain validation
  and refund reconciliation are complete.
- Verify the four products are Consumable IAPs with the localized prices above;
  remove the retired subscription product from sale. Kevin confirmed that
  StoryDonkey has no existing subscription members or legacy subscription
  obligations requiring renewal support, so this is an intentional migration
  rather than a customer-impacting retirement.
- Provide App Review with a working account, credit-purchase test steps,
  restore/recovery steps, privacy policy, support contact, and a backend that
  is live in the review environment.
- Complete privacy nutrition labels, AI-provider disclosure/consent language,
  age-rating declarations, and legal review of third-party processing.
- Test report/block flows and public EPUB/cover moderation with realistic
  reviewer scenarios.

## Known technical blockers before submission

- App Store Server Notification JWS certificate-chain verification and refund /
  refund-reversal reconciliation require a follow-up implementation and live
  Apple fixtures. Do not claim notification compliance from the purchase RPC
  alone.
- Full provider pricing reconciliation, App Store Connect product verification,
  and iOS XCTest/TestFlight validation require hosted or operator access; Linux
  cannot run Xcode tests.
