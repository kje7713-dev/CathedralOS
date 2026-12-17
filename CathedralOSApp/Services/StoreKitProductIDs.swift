import Foundation

// MARK: - StoreKitProductIDs
// Central registry of App Store product identifiers.
//
// Update these constants to match your App Store Connect configuration before
// submitting for review. Do NOT scatter product IDs across views or services;
// this file is the single source of truth.
//
// Product IDs (verify the matching localized prices and Consumable type in
// App Store Connect before submission):
//   cathedralos.credits.small  — small one-time credit pack
//   cathedralos.credits.medium — medium one-time credit pack
//   cathedralos.credits.large  — large one-time credit pack
//   cathedralos.credits.xlarge — 400-credit one-time credit pack
//
// No StoreKit configuration fixture is checked in currently. Verify these
// products in App Store Connect and in a sandbox/TestFlight build before
// submission; localized Product.displayPrice is the customer-facing price.
//
// ⚠️ Backend authority: StoreKit entitlement is client-side convenience only.
// The backend validates transactions server-side before granting credits.
// monetized release. See docs/storekit-entitlements.md.

enum StoreKitProductIDs {

    /// Legacy identifier retained only so old transaction fixtures can be
    /// decoded and explicitly rejected. It is not offered or loaded.
    @available(*, deprecated, message: "Subscriptions are no longer offered")
    static let proMonthly = "cathedralos.pro.monthly"

    /// Legacy compatibility surface. New code must use creditPackIDs.
    @available(*, deprecated, message: "Subscriptions are no longer offered")
    static let subscriptionIDs: Set<String> = []

    // MARK: - Consumable credit packs

    /// Small credit pack (20 credits).
    static let creditsSmall  = "cathedralos.credits.small"

    /// Medium credit pack (60 credits).
    static let creditsMedium = "cathedralos.credits.medium"

    /// Large credit pack (150 credits).
    static let creditsLarge  = "cathedralos.credits.large"

    /// Extra-large credit pack (400 credits).
    static let creditsXLarge = "cathedralos.credits.xlarge"

    // MARK: - Grouped sets

    /// All one-time credit pack product IDs.
    static let creditPackIDs: Set<String> = [creditsSmall, creditsMedium, creditsLarge, creditsXLarge]

    /// Every product ID this app offers. StoryDonkey sells consumable credits
    /// only; there are no subscriptions or recurring allowances.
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
