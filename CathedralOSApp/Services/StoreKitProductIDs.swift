import Foundation

// MARK: - StoreKitProductIDs
// Central registry of App Store product identifiers.
//
// Verify these exact identifiers against App Store Connect before submission.
// Never change a published product identifier as a pricing adjustment. Do NOT scatter product IDs across views or services;
// this file is the single source of truth.
//
// Release catalog identifiers (live App Store Connect verification required):
//   cathedralos.pro.monthly   — retired Pro subscription
//   cathedralos.credits.small  — small one-time credit pack
//   cathedralos.credits.medium — medium one-time credit pack
//   cathedralos.credits.large  — large one-time credit pack
//   cathedralos.credits.xlarge — 400-credit one-time credit pack
//
// For local/TestFlight testing, configure a StoreKit configuration file
// (see Configuration/StoreKitConfig.storekit) and enable it in the scheme's
// "Run > Options > StoreKit Configuration" setting.
//
// ⚠️ Backend authority: StoreKit entitlement is client-side convenience only.
// The backend validates transactions server-side before granting credits.
// See docs/storekit-entitlements.md.

enum StoreKitProductIDs {

    // MARK: - Subscription products

    /// Retired monthly product; keep only for historical transaction reconciliation.
    static let proMonthly = "cathedralos.pro.monthly"

    // MARK: - One-time credit packs

    /// Small credit pack (20 credits).
    static let creditsSmall  = "cathedralos.credits.small"

    /// Medium credit pack (60 credits).
    static let creditsMedium = "cathedralos.credits.medium"

    /// Large credit pack (150 credits).
    static let creditsLarge  = "cathedralos.credits.large"

    /// Extra-large credit pack (400 credits).
    static let creditsXLarge = "cathedralos.credits.xlarge"

    // MARK: - Grouped sets

    /// All subscription product IDs.
    static let subscriptionIDs: Set<String> = [proMonthly]

    /// All one-time credit pack product IDs.
    static let creditPackIDs: Set<String> = [creditsSmall, creditsMedium, creditsLarge, creditsXLarge]

    /// Every product currently offered for sale. Legacy subscriptions are never requested.
    static let allIDs: Set<String> = creditPackIDs

    // MARK: - Credit amounts per pack

    /// Returns the number of credits granted by a credit pack product, or 0
    /// if the product ID is not a known credit pack.
    static func creditAmount(for productID: String) -> Int {
        switch productID {
        case creditsSmall:  return 20
        case creditsMedium: return 60
        case creditsLarge:  return 150
        case creditsXLarge: return 400
        default:            return 0
        }
    }
}
