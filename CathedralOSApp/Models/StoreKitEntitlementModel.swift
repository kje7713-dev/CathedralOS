import Foundation

// MARK: - StoreKitPlan
// Legacy compatibility projection. StoryDonkey now sells consumable credits
// only; subscription plans are no longer offered to new customers. The
// legacy values remain decodable so existing account snapshots do not lose
// information during upgrade.

enum StoreKitPlan: String, Equatable {
    case free = "Free"
    case pro  = "Pro"

    /// Human-readable display name.
    var displayName: String { rawValue }

    /// Legacy recurring allowance. Always zero for the consumable model.
    var monthlyCreditAllowance: Double {
        switch self {
        case .free, .pro: return 0
        }
    }
}

// MARK: - StoreKitEntitlementState
// Local subscription projection derived from StoreKit 2 verified transactions.
//
// This state is for responsive UI only. The backend validates purchases and owns
// the authoritative generation-credit ledger; consumable balances must not be
// reconstructed from StoreKit entitlements. See docs/storekit-entitlements.md.

struct StoreKitEntitlementState: Equatable {

    // MARK: Core fields

    /// Legacy plan field retained for migration compatibility.
    let plan: StoreKitPlan

    /// Legacy subscription flag. New purchases never set this value.
    let isPro: Bool

    /// Legacy balance bucket retained for server compatibility. It is not
    /// replenished; new accounts receive a one-time introductory grant.
    let monthlyCreditAllowance: Double

    /// Credits purchased via one-time credit packs (non-expiring until consumed).
    let purchasedCreditBalance: Double

    /// Legacy subscription expiry. Always nil for current consumable purchases.
    let entitlementExpiresAt: Date?

    /// When this entitlement was last computed from StoreKit transactions.
    let lastVerifiedAt: Date

    // MARK: Computed

    /// Total credits available. The backend remains authoritative.
    var totalAvailableCredits: Double {
        monthlyCreditAllowance + purchasedCreditBalance
    }

    // MARK: Factory — free tier

    /// Default free-tier entitlement for a user with no active purchases.
    static func freeTier(now: Date = Date()) -> StoreKitEntitlementState {
        StoreKitEntitlementState(
            plan: .free,
            isPro: false,
            monthlyCreditAllowance: StoreKitPlan.free.monthlyCreditAllowance,
            purchasedCreditBalance: 0,
            entitlementExpiresAt: nil,
            lastVerifiedAt: now
        )
    }

    // MARK: Factory — Pro tier

    /// Pro-tier entitlement for an active subscriber.
    /// - Parameters:
    ///   - expiresAt: The date when the subscription period ends.
    ///   - purchasedCredits: Any extra credits from one-time packs (default 0).
    static func proTier(
        expiresAt: Date,
        purchasedCredits: Double = 0,
        now: Date = Date()
    ) -> StoreKitEntitlementState {
        StoreKitEntitlementState(
            plan: .pro,
            isPro: true,
            monthlyCreditAllowance: StoreKitPlan.pro.monthlyCreditAllowance,
            purchasedCreditBalance: purchasedCredits,
            entitlementExpiresAt: expiresAt,
            lastVerifiedAt: now
        )
    }
}
