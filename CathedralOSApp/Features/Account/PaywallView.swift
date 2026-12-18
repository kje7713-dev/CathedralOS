import SwiftUI
import StoreKit

// MARK: - PaywallView
// Purchase UI for one-time, non-expiring credit packs only.
//
// Shows:
//  - Backend-authoritative credit balance
//  - Credit pack purchase buttons (20 / 60 / 150 / 400)
//  - Restore purchases action
//  - Human-readable error feedback
//
// Backend validation and the credit ledger are authoritative for monetized
// purchases. Local StoreKit state is only a transient UI projection.

enum StoreKitPurchaseMessaging {
    static func purchaseSuccess(balanceRefreshed: Bool) -> String {
        balanceRefreshed
            ? "Purchase complete. Credits updated."
            : "Purchase completed successfully, but the balance display could not refresh yet. Use Refresh or Restore Purchases to retry."
    }

    static func restoreSuccess(balanceRefreshed: Bool) -> String {
        balanceRefreshed
            ? "Purchases restored successfully."
            : "Purchases restored successfully, but the balance display could not refresh yet. Use Refresh or Restore Purchases to retry."
    }
}

struct PaywallView: View {

    let entitlementService: any StoreKitEntitlementServiceProtocol
    let usageLimitService: any UsageLimitServiceProtocol
    let creditStateService: any CreditStateServiceProtocol

    @Environment(\.dismiss) private var dismiss

    @State private var backendCreditState: BackendCreditState?
    @State private var products: [Product] = []
    @State private var isWorking = false
    @State private var isRestoring = false
    @State private var actionError: String?
    @State private var successMessage: String?

    var body: some View {
        NavigationStack {
            List {
                creditBalanceSection
                creditPacksSection
                restoreSection
                legalSection
            }
            .navigationTitle("Credits & Purchases")
            .navigationBarTitleDisplayMode(.large)
            .background(CathedralTheme.Colors.background.ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Close") { dismiss() }
                }
            }
            .task {
                await entitlementService.loadProducts()
                products = entitlementService.availableProducts
                try? await refreshBackendCreditState()
            }
        }
    }

    // MARK: - Sections

    private var creditBalanceSection: some View {
        Section("Credit Balance") {
            HStack {
                Text("Credits available")
                Spacer()
                if let balance = backendCreditState?.availableCredits {
                    Text(formattedCredits(balance))
                        .foregroundStyle(balance > 0 ? CathedralTheme.Colors.primaryText : CathedralTheme.Colors.destructive)
                } else {
                    Text("Unavailable")
                        .foregroundStyle(.secondary)
                }
            }
            Button("Refresh Balance") {
                Task {
                    do {
                        try await refreshBackendCreditState()
                        actionError = nil
                    } catch {
                        actionError = "Could not refresh your credit balance. Try again."
                    }
                }
            }
            .disabled(isWorking || isRestoring)
            Text("New accounts receive 10 introductory credits once. Additional credits are one-time purchases, with no subscription.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var creditPacksSection: some View {
        Section("Credit Packs") {
            VStack(alignment: .leading, spacing: 8) {
                Text("One-time purchases. Credits do not expire until used.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                if creditPackProducts.isEmpty {
                    Text("Credit packs are currently unavailable. Please try again.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("Refresh Products") {
                        Task {
                            await entitlementService.loadProducts()
                            products = entitlementService.availableProducts
                        }
                    }
                    .disabled(isWorking || isRestoring)
                }
                ForEach(creditPackProducts, id: \.id) { product in
                    purchaseRow(product: product)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var legalSection: some View {
        Section {
            if let privacyPolicyURL = AppLegalLinks.privacyPolicyURL {
                Link("Privacy Policy", destination: privacyPolicyURL)
            } else {
                Text("Privacy Policy link will be configured before App Store submission.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let termsOfUseURL = AppLegalLinks.termsOfUseURL {
                Link("Terms of Use", destination: termsOfUseURL)
            } else {
                Text("Terms of Use link will be configured before App Store submission.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let supportURL = AppLegalLinks.supportURL {
                Link("Contact Support", destination: supportURL)
            } else {
                Text("Support contact will be configured before App Store submission.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } header: {
            Text("Legal")
        }
    }

    private var restoreSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    Task { await attemptRestore() }
                } label: {
                    Label(
                        isRestoring ? "Restoring…" : "Restore Purchases",
                        systemImage: isRestoring
                            ? "arrow.trianglehead.2.clockwise"
                            : "arrow.triangle.2.circlepath"
                    )
                }
                .disabled(isWorking || isRestoring)

                if let successMessage {
                    Text(successMessage)
                        .font(.caption)
                        .foregroundStyle(CathedralTheme.Colors.accent)
                }
                if let actionError {
                    Text(actionError)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
            .padding(.vertical, 4)
        } header: {
            Text("Previous Purchases")
        } footer: {
            Text("Recover unfinished purchases. Your credited balance follows your signed-in StoryDonkey account across devices.")
                .font(.caption2)
        }
    }

    // MARK: - Purchase Row

    @ViewBuilder
    private func purchaseRow(product: Product) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(StoreKitProductIDs.creditAmount(for: product.id)) credits")
                    .font(.body)
                Text("One-time credit purchase")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer()
            Button {
                Task { await attemptPurchase(product) }
            } label: {
                Text(product.displayPrice)
                    .fontWeight(.semibold)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(CathedralTheme.Colors.accent.opacity(0.15))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(CathedralTheme.Colors.accent, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .disabled(isWorking || isRestoring)
        }
        .padding(.vertical, 2)
    }

    // MARK: - Product Grouping

    private var creditPackProducts: [Product] {
        products.filter { StoreKitProductIDs.creditPackIDs.contains($0.id) && $0.type == .consumable }
    }

    // MARK: - Actions

    private func attemptPurchase(_ product: Product) async {
        isWorking = true
        actionError = nil
        successMessage = nil
        defer { isWorking = false }
        do {
            try await entitlementService.purchase(product)
            // The purchase is already complete once the StoreKit service
            // returns. A display refresh failure must not make it look failed.
            do {
                try await refreshBackendCreditState()
                successMessage = StoreKitPurchaseMessaging.purchaseSuccess(balanceRefreshed: true)
            } catch {
                successMessage = StoreKitPurchaseMessaging.purchaseSuccess(balanceRefreshed: false)
            }
        } catch StoreKitEntitlementError.userCancelled {
            // User tapped cancel — not an error worth surfacing.
        } catch StoreKitEntitlementError.purchasePending {
            successMessage = "Purchase is pending approval. Credits will be granted once approved."
        } catch StoreKitEntitlementError.backendValidationFailed {
            successMessage = "Your purchase was completed, but StoryDonkey couldn't update your credits yet. Use Restore Purchases to retry."
        } catch StoreKitEntitlementError.permanentTransactionRejection {
            actionError = "Purchase was rejected by the server and was not credited. Contact support if you believe this is incorrect."
        } catch {
            actionError = (error as? StoreKitEntitlementError)?.errorDescription
                ?? error.localizedDescription
        }
    }

    private func attemptRestore() async {
        isRestoring = true
        actionError = nil
        successMessage = nil
        defer { isRestoring = false }
        do {
            try await entitlementService.restorePurchases()
            do {
                try await refreshBackendCreditState()
                successMessage = StoreKitPurchaseMessaging.restoreSuccess(balanceRefreshed: true)
            } catch {
                successMessage = StoreKitPurchaseMessaging.restoreSuccess(balanceRefreshed: false)
            }
        } catch StoreKitEntitlementError.backendValidationFailed {
            successMessage = "The restore could not finish yet because backend validation is recoverable. Use Restore Purchases to retry."
        } catch StoreKitEntitlementError.permanentTransactionRejection {
            actionError = "A restored transaction was permanently rejected by the server and was not credited. Contact support if you believe this is incorrect."
        } catch {
            actionError = (error as? StoreKitEntitlementError)?.errorDescription
                ?? error.localizedDescription
        }
    }

    // MARK: - Helpers

    private func refreshBackendCreditState() async throws {
        let state = try await creditStateService.fetchCreditState()
        backendCreditState = state
        usageLimitService.applyBackendCreditState(state)
    }

    private func formattedCredits(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0
            ? String(Int(value))
            : String(format: "%.2f", value)
    }


}

private enum AppLegalLinks {
    static var privacyPolicyURL: URL? { configuredURL(forInfoKey: "PrivacyPolicyURL") }
    static var termsOfUseURL: URL? { configuredURL(forInfoKey: "TermsOfUseURL") }
    static var supportURL: URL? { configuredURL(forInfoKey: "SupportURL") }

    private static func configuredURL(forInfoKey key: String) -> URL? {
        guard let rawValue = Bundle.main.object(forInfoDictionaryKey: key) as? String,
              let url = URL(string: rawValue),
              url.scheme == "https",
              url.host != nil else {
            return nil
        }
        return url
    }
}
