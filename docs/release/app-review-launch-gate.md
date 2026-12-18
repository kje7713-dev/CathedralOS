# StoryDonkey — first App Review gate

Target: 18+ adult creative-writing application. This document is a release checklist, not a claim that Apple has approved the application.

## Privacy and explicit AI transfer permission (5.1.1, 5.1.2(i))

The app must ask affirmatively before sending personal data to third-party AI. Account creation, a purchase, or continuing to use the app is not permission. The consent disclosure identifies OpenAI and xAI, types of story data sent, background processing, purpose, optionality, withdrawal, and that withdrawal cannot undo an earlier transfer. Backend checks must enforce the same current version for interactive and durable/background calls. Local writing and local export do not require AI transfer permission.

Before release, publish an accurate policy at the configured privacy URL and verify it loads without authentication. Inventory production data and SDKs; confirm collection, linkage, tracking, processor retention, training/data-use terms, contact and deletion timelines. Do not promise zero retention, no training, or anonymous use without evidence. The policy and App Privacy answers must account for:

- Account ID and email, if supplied; authentication and entitlement records.
- User-generated recipes, story prompts, outlines, drafts, memory/embeddings, cover descriptions/images and published story content.
- Purchase/transaction IDs and balances, not payment card information processed by Apple.
- Usage, diagnostic and crash data actually collected, with the applicable purposes and linkage.
- Supabase storage and authentication, OpenAI and xAI processing, and public readers only when authors publish.
- Retention, deletion, consent withdrawal, and the support/privacy contact.

Complete App Store Connect privacy labels using the verified inventory; avoid guessing the tracking setting or third-party processing terms. Confirm in-app account deletion works with a production-like account and removes applicable private data while retaining only records required by law or legitimate purchase integrity obligations; disclose exceptions. Verify any surviving publicly shared copies and their removal policy.

## Moderation and age rating (1.1, 1.2, 2.3.6)

Do not alter the creative prompts, provider moderation thresholds, or moderation categories as part of this change. Configure the age rating override to 18+ using App Store Connect, with a truthful content questionnaire, including user-generated content and any applicable sexual content, profanity and violence. Verify the effective rating in App Store Connect. 18+ is not a waiver of Apple's objectionable-content or user-generated-content rules.

Public sharing already has eligibility and report/block mechanisms; validate the reviewer can discover and operate them, validate timely responses to reports and published contact information. If current behavior is not sufficient under 1.1/1.2, flag as a remaining submission risk for an explicit product decision rather than silently changing moderation. Do not assert Apple will accept unrestricted sexual or objectionable outputs.

## Purchases and refund boundary (3.1.1)

Apple processes App Store payments and determines App Store refund requests. StoryDonkey does not offer a separate developer-issued cash refund or a refund request UI. Customer copy: “App Store purchase refunds are handled by Apple, subject to Apple's policies and applicable law.” Link https://reportaproblem.apple.com/ from purchase support as appropriate; do not promise that refunds are impossible.

Process Apple's authenticated notification for a granted refund/reversal to reconcile the entitlement and remaining purchased credits; never issue a refund in this path. Reconcile idempotently, preserve unrelated balances and transaction ownership, and prevent negative balances. This does not recover provider costs for credits already consumed. Do not submit optional consumption information automatically without separately verifying Apple's current applicable requirements and privacy obligations.

Release product requirement: 10 total introductory credits per account, no recurring free reload or subscription, and consumable one-time IAP credit packs. The app and backend offer only the four consumables; confirm the retired subscription SKU is unavailable for sale in App Store Connect. Existing balances are preserved. First IAPs must be approved with the app version. Verify pack prices, final Apple proceeds, per-model/tier/fast-mode costs, product identifiers, and non-expiring purchased credits.

## Submission (2.1, 2.3, 3.1.1, 5.1.1)

- App Store Connect: truthful age questionnaire + 18+ override, privacy labels, privacy/support URLs, screenshots and listing consistent with the shipped app; provide review notes and accessible demo credentials/test account with usable credits.
- Complete IAP metadata, localized prices and descriptions, review screenshots and first-IAP association. Test real Apple Sandbox credit purchase, replay, account binding, restore/recovery, refund and reversal. Configure and test Apple server notifications; no reliance on an unauthenticated receipt payload.
- Verify release build with real backend and products, privacy consent accept/decline/withdraw, account deletion, public-sharing eligibility/report/block/contact, terms links and a complete charged generation. Test failure handling and no charged-without-output regression. Verify no extra blanket moderation changes.
- Confirm export compliance, availability, agreements, tax/banking, build processing and review contact. Submit only after explicit approval and release evidence.
- Apple references: https://developer.apple.com/app-store/review/guidelines/ ; https://developer.apple.com/help/app-store-connect/manage-app-information/set-an-app-age-rating/ ; https://developer.apple.com/help/app-store-connect/manage-app-information/manage-app-privacy/ ; https://developer.apple.com/documentation/appstoreservernotifications ; https://support.apple.com/en-us/118223 .

Record evidence beside each gate before submitting. Code preparation is not a deployed backend, approved IAP, published policy, or confirmed live rating.

## Evidence register — December 17, 2026 (PR #973)

The register distinguishes checked source from a verified live configuration.
Do not record a gate as passed based solely on repository values or CI.

| Gate | Observed evidence | Status / required proof |
|---|---|---|
| CI | Commit `0b62a335`: PR-521 Deno CI, PR-4100-A CI, Release Guards and iOS Build all completed successfully when queried after the review. | Superseded by any further commit; require all checks and independent approval on the actual submission head. |
| Privacy, terms, support URLs | Configured in `fastlane/metadata/en-US/`; public web retrieval did not verify any of the three pages on Dec 17. | Blocked until each opens without sign-in and the policy matches actual processing. |
| Age rating | Fastlane source requests `ageRatingOverrideV2: EIGHTEEN_PLUS`. | Verify effective 18+ and questionnaire in App Store Connect. |
| IAP IDs / prices | The release registry specifies `cathedralos.credits.small` (20/$0.99), `medium` (60/$2.99), `large` (150/$6.99), `xlarge` (400/$16.99). All product IDs share the same prefix. | Export or screenshot live ASC product details, price schedules, review readiness and the unavailable-for-sale legacy subscription. Source prices are US reference prices only. |
| Purchase / replay / restoration | Atomic consumable purchase and notification reconciliation are implemented. | Sandbox transaction IDs and before/after ledger balances showing purchase, replay, pending transaction recovery and account binding. Consumables already delivered cannot be restored like subscriptions; backend balance persists across reinstall. |
| Refund / reversal | Authenticated Apple notifications are supported; no developer cash refund UI. | Sandbox notification and before/after balance evidence; no claim that Apple cannot issue refunds. |
| AI consent / withdrawal | Backend consent checks and versioned UI are implemented. | Production-like build evidence for grant, decline, withdrawal, subsequent blocked AI transfer, and local writing still available. |
| Account deletion and public sharing controls | Source implementation exists; moderation unchanged. | End-to-end test account deletion, retained legal records, report/block/contact checks and a truthful privacy inventory. |
| Submission | Draft listing and workflow are present. | Actual ASC privacy answers, screenshots, review notes/demo account, agreements, export compliance and processed build; submission authorization remains separate. |

No live App Store Connect session or Sandbox build was verified for this register.
