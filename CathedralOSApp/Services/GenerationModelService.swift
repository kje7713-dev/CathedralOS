import Foundation

struct GenerationModelOption: Codable, Equatable, Identifiable {
    let id: String
    let displayName: String
    let description: String?
    let inputCreditRate: Double
    let outputCreditRate: Double
    let minimumChargeCredits: Double
    let maxOutputTokens: Int?
    let sortOrder: Int
    let provider: String?
    let providerModel: String?
    let reasoningEfforts: [String]?
    let defaultReasoningEffort: String?
    let supportsOutline: Bool?
    let supportsProse: Bool?

    enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
        case description
        case inputCreditRate = "input_credit_rate"
        case outputCreditRate = "output_credit_rate"
        case minimumChargeCredits = "minimum_charge_credits"
        case maxOutputTokens = "max_output_tokens"
        case sortOrder = "sort_order"
        case provider
        case providerModel = "provider_model"
        case reasoningEfforts = "reasoning_efforts"
        case defaultReasoningEffort = "default_reasoning_effort"
        case supportsOutline = "supports_outline"
        case supportsProse = "supports_prose"
    }

    var relativeCostLabel: String {
        let input = Int(inputCreditRate.rounded())
        let output = Int(outputCreditRate.rounded())
        if input == output {
            return "\(max(1, input))x"
        }
        return "\(max(1, input))x/\(max(1, output))x"
    }
}

/// Pure selection guards shared by model-picker surfaces and XCTest. The
/// server catalog remains authoritative; this helper only prevents stale or
/// incompatible client state from reaching a paid request.
enum GenerationModelSelectionPolicy {
    static let prosePreferenceKey = "cathedralos.generation.selectedModelID"
    static let defaultProseModelID = "gpt-6-luna"

    /// Migrate only retired prose defaults; leave other explicit selections intact.
    static func resolvedProseModelID(_ savedID: String?) -> String {
        guard let savedID, !savedID.isEmpty,
              savedID != "gpt-4o-mini", savedID != "gpt-5.6-luna" else {
            return defaultProseModelID
        }
        return savedID
    }

    static func proseModels(_ models: [GenerationModelOption]) -> [GenerationModelOption] {
        models.filter { $0.supportsProse != false }
    }

    static func canSubmit(
        selectedID: String,
        models: [GenerationModelOption],
        catalogStatus: String?,
        isRefreshing: Bool
    ) -> Bool {
        guard !isRefreshing, catalogStatus == "complete" || catalogStatus == "partial" else { return false }
        return proseModels(models).contains { $0.id == selectedID }
    }

    static func preserveExplicitID(_ explicitID: String?, rememberedID: String, defaultID: String) -> String {
        if let explicitID, !explicitID.isEmpty { return explicitID }
        if !rememberedID.isEmpty { return rememberedID }
        return defaultID
    }

    static func resolvedReasoningEffort(
        explicit: String?,
        remembered: String?,
        catalogDefault: String?,
        supported: [String]
    ) -> String? {
        [explicit, remembered, catalogDefault].compactMap { $0 }
            .first(where: { supported.contains($0) }) ?? supported.first
    }
}

struct GenerationModelCatalog: Equatable {
    let status: String
    let models: [GenerationModelOption]
    let xaiStatus: String?
    let xaiCorrelationID: String?
    let xaiFailureCategory: String?
    let xaiHTTPStatus: Int?
    let xaiEligibleModelIDs: [String]
    let functionVersion: String?
    let databaseStatus: String?
}

private struct GenerationModelListResponse: Codable {
    let status: String
    let models: [GenerationModelOption]
    let providerAvailability: ProviderAvailability?

    struct ProviderAvailability: Codable {
        let xai: XAIAvailability?
    }
    struct XAIAvailability: Codable {
        let status: String
        let correlationID: String?
        let failureCategory: String?
        let httpStatus: Int?
        let eligibleModelIDs: [String]?
        let functionVersion: String?
        enum CodingKeys: String, CodingKey {
            case status
            case correlationID = "correlationID"
            case failureCategory
            case httpStatus
            case eligibleModelIDs
            case functionVersion
        }
    }
    let diagnostics: Diagnostics?

    struct Diagnostics: Codable {
        let databaseStatus: String?
    }
}

protocol GenerationModelServiceProtocol: AnyObject {
    func fetchEnabledModels() async throws -> [GenerationModelOption]
    func fetchCatalog() async throws -> GenerationModelCatalog
}

extension GenerationModelServiceProtocol {
    func fetchCatalog() async throws -> GenerationModelCatalog {
        GenerationModelCatalog(status: "complete", models: try await fetchEnabledModels(), xaiStatus: nil, xaiCorrelationID: nil, xaiFailureCategory: nil, xaiHTTPStatus: nil, xaiEligibleModelIDs: [], functionVersion: nil, databaseStatus: nil)
    }
}

enum GenerationModelServiceError: Error, LocalizedError {
    case notConfigured
    case notSignedIn
    case networkError(Error)
    case serverError(statusCode: Int, message: String?)
    case decodingError(Error)

    var errorDescription: String? {
        switch self {
        case .notConfigured:
            return "Model list service is not configured."
        case .notSignedIn:
            return "Sign in is required to load models."
        case .networkError(let error):
            return "Network error: \(error.localizedDescription)"
        case .serverError(let statusCode, let message):
            if let message, !message.isEmpty {
                return "Server returned status \(statusCode). \(message)"
            }
            return "Server returned status \(statusCode)."
        case .decodingError(let error):
            return "Could not parse model list response: \(error.localizedDescription)"
        }
    }
}

final class BackendGenerationModelService: GenerationModelServiceProtocol {
    private let authService: AuthService
    private let session: URLSession
    private let sessionProvider: any SupabaseSessionProvider

    init(
        authService: AuthService = BackendAuthService.shared,
        session: URLSession = .shared,
        sessionProvider: (any SupabaseSessionProvider)? = nil
    ) {
        self.authService = authService
        self.session = session
        self.sessionProvider = sessionProvider ?? AuthSessionResolver(authService: authService)
    }

    func fetchEnabledModels() async throws -> [GenerationModelOption] {
        (try await fetchCatalog()).models
    }

    func fetchCatalog() async throws -> GenerationModelCatalog {
        guard SupabaseConfiguration.isConfigured else {
            throw GenerationModelServiceError.notConfigured
        }
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        guard authService.authState.isSignedIn else {
            throw GenerationModelServiceError.notSignedIn
        }

        let client: SupabaseBackendClient
        do {
            client = try SupabaseBackendClient()
        } catch {
            throw GenerationModelServiceError.notConfigured
        }

        let url = client.edgeFunctionURL(path: SupabaseConfiguration.generationModelsEdgeFunctionPath)
        var request = client.authorizedRequest(for: url, userAccessToken: authService.currentAccessToken)
        request.httpMethod = "GET"
        request.timeoutInterval = 15

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await sessionProvider.retryOnceAfterExpiredJWT(
                request: request,
                session: session,
            )
        } catch let error as SupabaseSessionProviderError {
            switch error {
            case .notSignedIn, .sessionExpired:
                throw GenerationModelServiceError.notSignedIn
            }
        } catch {
            throw GenerationModelServiceError.networkError(error)
        }

        if let httpResponse = response as? HTTPURLResponse,
           !(200..<300).contains(httpResponse.statusCode) {
            let message = String(data: data, encoding: .utf8)
            throw GenerationModelServiceError.serverError(
                statusCode: httpResponse.statusCode,
                message: message
            )
        }

        do {
            let decoded = try JSONDecoder().decode(GenerationModelListResponse.self, from: data)
            let models = decoded.models.sorted(by: {
                if $0.sortOrder == $1.sortOrder { return $0.id < $1.id }
                return $0.sortOrder < $1.sortOrder
            })
            return GenerationModelCatalog(
                status: decoded.status,
                models: models,
                xaiStatus: decoded.providerAvailability?.xai?.status,
                xaiCorrelationID: decoded.providerAvailability?.xai?.correlationID,
                xaiFailureCategory: decoded.providerAvailability?.xai?.failureCategory,
                xaiHTTPStatus: decoded.providerAvailability?.xai?.httpStatus,
                xaiEligibleModelIDs: decoded.providerAvailability?.xai?.eligibleModelIDs ?? [],
                functionVersion: decoded.providerAvailability?.xai?.functionVersion,
                databaseStatus: decoded.diagnostics?.databaseStatus
            )
        } catch {
            throw GenerationModelServiceError.decodingError(error)
        }
    }
}
