import Foundation
import SwiftUI

// MARK: - BackendClientError

enum BackendClientError: Error, LocalizedError {
    case notConfigured(reason: String)
    case encodingError(Error)
    case networkError(Error)
    case serverError(statusCode: Int, message: String?)
    case decodingError(Error)

    var errorDescription: String? {
        switch self {
        case .notConfigured(let reason):
            return "Backend client is not configured. Set SupabaseProjectURL and SupabaseAnonKey in Info.plist. \(reason)"
        case .encodingError(let underlying):
            return "Could not encode request: \(underlying.localizedDescription)"
        case .networkError(let underlying):
            return "Network error: \(underlying.localizedDescription)"
        case .serverError(let code, let msg):
            let base = "Server returned status \(code)."
            if let msg {
                return "\(base) \(msg)"
            }
            return base
        case .decodingError(let underlying):
            return "Could not parse server response: \(underlying.localizedDescription)"
        }
    }
}

// MARK: - BackendClient Protocol

/// Abstracts access to the Supabase backend.
/// Conforming types expose a validated configuration and URL-building utilities.
/// A full Supabase Swift SDK client can be wired in by replacing `SupabaseBackendClient`.
protocol BackendClient {
    /// The validated configuration backing this client.
    var configuration: ValidatedSupabaseConfiguration { get }

    /// Builds a full URL for the given Supabase Edge Function path.
    func edgeFunctionURL(path: String) -> URL

    /// Builds a full URL for a Supabase Storage object (upload or download).
    func storageObjectURL(bucket: String, path: String) -> URL

    /// Returns the anon (publishable) key for Supabase API auth on the client.
    var anonKey: String { get }

    /// Returns a URLRequest with the Supabase auth headers applied.
    func authorizedRequest(for url: URL, userAccessToken: String?) -> URLRequest
}

// MARK: - BackendClient default implementation

extension BackendClient {
    func edgeFunctionURL(path: String) -> URL {
        configuration.edgeFunctionURL(path: path)
    }

    func storageObjectURL(bucket: String, path: String) -> URL {
        configuration.storageObjectURL(bucket: bucket, path: path)
    }

    var anonKey: String { configuration.anonKey }

    func authorizedRequest(for url: URL, userAccessToken: String?) -> URLRequest {
        var request = URLRequest(url: url)
        let bearerToken = userAccessToken?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let bearerToken, !bearerToken.isEmpty {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        request.setValue(anonKey, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }
}

// MARK: - SupabaseBackendClient

/// Production implementation that reads configuration from `SupabaseConfiguration`.
/// API secrets are **never** stored in this client — service-role auth is server-side only.
final class SupabaseBackendClient: BackendClient {

    let configuration: ValidatedSupabaseConfiguration

    /// Creates a client from the current `SupabaseConfiguration`.
    /// Throws `BackendClientError.notConfigured` if required Info.plist keys are missing.
    init() throws {
        do {
            self.configuration = try SupabaseConfiguration.validatedConfiguration()
        } catch {
            throw BackendClientError.notConfigured(reason: String(describing: error))
        }
    }

    /// Creates a client from an already-validated configuration.
    /// Intended for tests and dependency injection.
    init(configuration: ValidatedSupabaseConfiguration) {
        self.configuration = configuration
    }

    /// Returns a URLRequest pre-set with Supabase auth headers for an Edge Function call.
    ///
    /// - Parameters:
    ///   - url: The endpoint URL.
    ///   - userAccessToken: The signed-in user's JWT access token. When provided
    ///     and non-empty, it is used as the `Authorization: Bearer` value so that
    ///     Supabase can verify the caller's identity and apply RLS policies. When
    ///     missing or empty, no `Authorization` header is sent.
    func authorizedRequest(for url: URL, userAccessToken: String? = nil) -> URLRequest {
        var request = URLRequest(url: url)
        let bearerToken = userAccessToken?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let bearerToken, !bearerToken.isEmpty {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        request.setValue(configuration.anonKey, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }
}

// MARK: - Error display helper

extension BackendClientError {
    /// Returns the most human-readable description of any backend client error.
    static func displayMessage(from error: Error) -> String {
        (error as? BackendClientError)?.errorDescription
            ?? error.localizedDescription
    }
}

// MARK: - Explicit AI data transfer consent
//
// The server stores the decision per signed-in account. No local default,
// successful purchase, or earlier policy version grants permission.
struct AITransferConsent: Decodable {
    static let currentVersion = "2026-12-17-v1"
    let allowed: Bool?
    let policyVersion: String?

    enum CodingKeys: String, CodingKey {
        case allowed
        case policyVersion = "policy_version"
    }

    var currentDecision: Bool? {
        policyVersion == Self.currentVersion ? allowed : nil
    }
}

enum AITransferConsentService {
    static func read() async throws -> AITransferConsent {
        try await request("get_ai_transfer_consent", body: Data("{}".utf8))
    }

    static func decide(_ allowed: Bool) async throws -> AITransferConsent {
        let body = try JSONSerialization.data(withJSONObject: [
            "p_allowed": allowed,
            "p_policy_version": AITransferConsent.currentVersion
        ])
        return try await request("set_ai_transfer_consent", body: body)
    }

    private static func request(_ function: String, body: Data) async throws -> AITransferConsent {
        let client = try SupabaseBackendClient()
        let token = try await AuthSessionResolver.shared.validAccessToken()
        let url = client.configuration.projectURL
            .appendingPathComponent("rest/v1/rpc")
            .appendingPathComponent(function)
        var request = client.authorizedRequest(for: url, userAccessToken: token)
        request.httpMethod = "POST"
        request.httpBody = body
        let (data, response) = try await AuthSessionResolver.shared.retryOnceAfterExpiredJWT(
            request: request, session: .shared
        )
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw BackendClientError.serverError(statusCode: (response as? HTTPURLResponse)?.statusCode ?? 0,
                                                 message: "Could not update AI data sharing. Please try again.")
        }
        return try JSONDecoder().decode(AITransferConsent.self, from: data)
    }
}

/// Shared disclosure shown before authorization; never implies that dismissal is consent.
struct AIConsentDisclosureView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var isSaving = false
    @State private var errorMessage: String?
    var onDecision: (Bool) -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("AI data sharing").font(.title.bold())
                    Text("StoryDonkey uses external AI services from OpenAI and xAI for AI-assisted writing.")
                    Text("What is sent").font(.headline)
                    Text("Your requests, story settings and outlines, relevant manuscript or generated text, and cover images or cover descriptions when you use those features.")
                    Text("Why it is sent").font(.headline)
                    Text("To generate and revise stories and outlines, check coherence, build searchable story memory (including automatic background processing), create AI covers and synopses, and check content before public sharing.")
                    Text("It is your choice").font(.headline)
                    Text("Allowing enables these external AI transfers. If you decline, you can still write and edit privately, and use non-AI export. You can change your choice in Account at any time. Revocation stops new transfers but cannot undo transfers already made.")
                    if let errorMessage {
                        Text(errorMessage).foregroundStyle(.red)
                    }
                    Button("Allow AI data sharing") { save(true) }
                        .buttonStyle(.borderedProminent)
                        .frame(maxWidth: .infinity)
                    Button("Don't allow") { save(false) }
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity)
                }
                .padding(24)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.disabled(isSaving)
                }
            }
        }
        .interactiveDismissDisabled(isSaving)
        .disabled(isSaving)
    }

    private func save(_ allowed: Bool) {
        isSaving = true
        errorMessage = nil
        Task {
            defer { isSaving = false }
            do {
                let status = try await AITransferConsentService.decide(allowed)
                guard status.currentDecision == allowed else {
                    errorMessage = "Your choice could not be confirmed. Please try again."
                    return
                }
                onDecision(allowed)
                dismiss()
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

struct AIConsentAccountSection: View {
    @State private var decision: Bool?
    @State private var loaded = false
    @State private var showDisclosure = false
    @State private var errorMessage: String?
    @State private var isSaving = false

    var body: some View {
        Section("AI data sharing") {
            Text(!loaded ? "Checking permission…" : (decision == true ? "Allowed" : "Not permitted"))
                .foregroundStyle(.secondary)
            Button(decision == true ? "Review AI data sharing" : "Review & allow AI data sharing") {
                showDisclosure = true
            }
            if decision == true {
                Button("Withdraw AI data sharing permission", role: .destructive) {
                    isSaving = true
                    errorMessage = nil
                    Task {
                        defer { isSaving = false }
                        do {
                            decision = try await AITransferConsentService.decide(false).currentDecision
                        } catch {
                            errorMessage = error.localizedDescription
                        }
                    }
                }
            }
            if let errorMessage {
                Text(errorMessage).font(.footnote).foregroundStyle(.red)
            }
        }
        .disabled(isSaving)
        .task {
            do {
                decision = try await AITransferConsentService.read().currentDecision
                loaded = true
                if decision == nil { showDisclosure = true }
            } catch {
                loaded = true
                errorMessage = error.localizedDescription
            }
        }
        .sheet(isPresented: $showDisclosure) {
            AIConsentDisclosureView { decision = $0; loaded = true }
        }
    }
}
