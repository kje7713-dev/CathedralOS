import Foundation
import CryptoKit

// MARK: - OutlineSuggestionService
// Client for the `outline-from-recipe` Supabase Edge Function (Phase 2 of
// novel-building per docs/novel-building.md). Takes a recipe + arc template
// and returns 5-15 suggested OutlineSection payloads.
//
// Auth: signed-in user's JWT via the user's Authorization header.
// Source: GenerationBackendService pattern (SupabaseBackendClient + URLSession).
// The POST only queues a server-side job. Progress is polled independently
// so the suggestion run survives screen lock and view dismissal.

enum OutlineSuggestionError: Error, LocalizedError {
    enum TerminalFailureKind: String, Equatable {
        case providerBillingUnavailable = "provider_billing_unavailable"
        case providerRequestInvalid = "provider_request_invalid"
        case providerAuthenticationFailed = "provider_authentication_failed"
        case modelUnavailable = "model_unavailable"
        case unsupportedModelConfiguration = "unsupported_model_configuration"
        case providerRateLimited = "provider_rate_limited"
        case providerOutage = "provider_outage"
        case providerError = "provider_error"
        case invalidResponse = "invalid_response"
        case workerAttemptsExhausted = "worker_attempts_exhausted"
        case workerLifetimeExceeded = "worker_lifetime_exceeded"
        case workerNoProgress = "worker_no_progress"
    }

    case notConfigured(reason: String)
    case notAuthenticated
    case rateLimited
    case providerBillingUnavailable
    case providerRequestInvalid
    case providerAuthenticationFailed
    case modelUnavailable
    case storyShapeNotSynced
    case storyShapeLookupUnavailable
    case unsupportedModelConfiguration
    case providerRateLimited
    case providerOutage
    case providerError
    case insufficientCredits(needed: Double?, available: Double?, message: String)
    case invalidResponse(String)
    case serverError(statusCode: Int, body: String? = nil)
    case networkError(String)
    case cancelled
    /// A terminal server-owned job includes an authoritative, reconciled
    /// message. Keep its classification without replacing that message with
    /// a client-side billing claim.
    case terminalFailure(kind: TerminalFailureKind, message: String)
    // PR 2: per the recipe-selection integrity validator. Surfaced when
    // `makeRequest` finds a stored selectedCharacterID / selectedStorySparkID /
    // selectedAftertasteID / selectedRelationshipID / selectedThemeQuestionID /
    // selectedMotifID that no longer resolves to a current entity belonging
    // to the same project. Per spec the edge function is NOT called and
    // no credits are consumed when this case fires.
    case recipeIntegrityMissing(missingIDs: [RecipeIntegrityValidator.MissingID])
    // PR 9 (recipe-to-acceptance recovery arc): the outline already has a
    // frozen recipe hash that does not match the supplied recipe, AND the
    // outline has at least one persisted section. We refuse the billable
    // planning call and surface a clear, user-facing message rather than
    // letting the LLM run and fail later at Accept All time.
    case recipeProvenanceConflict(
        frozenRecipeHash: String,
        currentRecipeHash: String,
        sectionCount: Int,
    )

    static let recipeConflictPrefix = "The recipe changed since this outline was planned"

    var errorDescription: String? {
        switch self {
        case .notConfigured(let r): return "Suggestions backend not configured. \(r)"
        case .notAuthenticated:      return "Sign in to suggest sections."
        case .rateLimited:           return "Too many suggestion requests. Try again in a minute."
        case .providerBillingUnavailable: return "The AI provider's billing service is unavailable. Billing status is unavailable; try again later."
        case .providerRequestInvalid: return "StoryDonkey encountered an internal generation request error."
        case .providerAuthenticationFailed: return "The AI provider rejected the generation request authentication."

        case .storyShapeNotSynced:
            return "Story Shape is not synced. Save or check Story Shape, then try again. No credits were charged."
        case .storyShapeLookupUnavailable:
            return "Could not verify Story Shape. Try again when cloud sync is available. No credits were charged."
        case .modelUnavailable: return "The selected AI model is currently unavailable."
        case .unsupportedModelConfiguration: return "This model does not support the requested outline configuration."
        case .providerRateLimited: return "The AI provider is rate-limiting outline planning. Wait a moment before trying again."
        case .providerOutage: return "The AI provider is temporarily unavailable. Billing status is unavailable; try again later."
        case .providerError:         return "The AI suggestion failed. Try again."
        case .insufficientCredits(let needed, let available, let message):
            if let needed, let available { return "Insufficient credits: need \(needed.cleanCreditCount), have \(available.cleanCreditCount)." }
            return "Insufficient credits. \(message)"
        case .invalidResponse(let m): return "Invalid response: \(m)"
        case .serverError(let c, let body):
            if let body, !body.isEmpty { return "Server error \(c).\n\n\(body)" }
            return "Server error \(c)."
        case .networkError(let m):   return "Network error: \(m)"
        case .cancelled:              return "The suggestion run continues on the server. You can leave this screen and resume it later."
        case .terminalFailure(_, let message): return message
        case .recipeIntegrityMissing(let missing):
            return RecipeIntegrityValidator.errorMessage(for: missing)
        case .recipeProvenanceConflict(_, _, let count):
            let savedSections = count > 0 ? " (\(count) saved sections)" : ""
            return "\(Self.recipeConflictPrefix)\(savedSections). Rebuild the outline to plan from the updated recipe."
        }
    }
}

private extension Double {
    var cleanCreditCount: String {
        truncatingRemainder(dividingBy: 1) == 0 ? String(Int(self)) : String(format: "%.2f", self)
    }
}

struct OutlinePlanningEstimate: Codable, Equatable {
    let estimatedCredits: Double
    let lowerBoundCredits: Double
    let upperBoundCredits: Double
    let availableCredits: Double
    let projectedBalance: Double
    let allowed: Bool
    let model: String
    let expectedStages: Int

    enum CodingKeys: String, CodingKey {
        case estimatedCredits = "estimated_credits"
        case lowerBoundCredits = "lower_bound_credits"
        case upperBoundCredits = "upper_bound_credits"
        case availableCredits = "available_credits"
        case projectedBalance = "projected_balance"
        case allowed, model
        case expectedStages = "expected_stages"
    }
}

struct OutlineSuggestionService {
    /// New customer requests use the proven legacy planner. Integrated
    /// planning remains an explicit experimental path for persisted runs and
    /// controlled experiments; the server also enforces this production gate.
    static let legacyPlanningPath = "legacy_v1"
    static let integratedPlanningPath = "integrated_blueprint_v1"
    static let productionPlanningPath = legacyPlanningPath

    private let sessionProvider: any SupabaseSessionProvider
    private let session: URLSession

    init(
        authService: AuthService = BackendAuthService.shared,
        session: URLSession = .shared,
        sessionProvider: (any SupabaseSessionProvider)? = nil
    ) {
        self.sessionProvider = sessionProvider ?? AuthSessionResolver(authService: authService)
        self.session = session
    }

    @MainActor
    func makeRequest(
        recipe: PromptPack,
        arc: StoryArc,
        arcTemplate: StoryArcTemplate,
        outline: Outline? = nil,
        requestedFormat: String = "novel",
        hint: String? = nil,
        existingSections: [OutlineSection] = [],
        material: AuthoritativeProjectMaterial? = nil,
        requestGenerationID: UUID? = nil,
        modelID: String? = nil,
        reasoningEffort: String? = nil,
        planningPath: String? = OutlineSuggestionService.productionPlanningPath
    ) throws -> OutlineSuggestionRequest {
        guard let project = recipe.project else {
            throw OutlineSuggestionError.invalidResponse("Recipe has no project")
        }
        // PR 2: recipe-selection integrity check BEFORE the recipe blob is
        // built and BEFORE the edge function would be called. Per spec, when
        // any selected ID is unresolved we do NOT call the edge function, do
        // NOT consume credits, do NOT silently prune the selection. We throw
        // a typed error so the view can name every missing class + UUID.
        let validation: RecipeIntegrityValidator.Result
        if let material {
            validation = RecipeIntegrityValidator.validate(recipe: recipe, material: material)
        } else {
            validation = RecipeIntegrityValidator.validate(recipe: recipe)
        }
        switch validation {
        case .valid:
            break
        case .invalid(let missing):
            throw OutlineSuggestionError.recipeIntegrityMissing(missingIDs: missing)
        }
        guard let templateID = arc.templateID, templateID == arcTemplate.id else {
            throw OutlineSuggestionError.invalidResponse("Arc template mismatch")
        }
        let sourceRecipe = buildRecipeBlob(recipe: recipe, project: project, material: material)
        let arcBlob = buildArcTemplateBlob(arc: arc, template: arcTemplate)
        let existing = existingSections.isEmpty ? nil : buildExistingSectionBlobs(existingSections)
        // PR 4: canonical planning identity fields. The server validates
        // outline_id ownership (user_id + project_id + canonical lineage)
        // BEFORE any billable LLM call; when outline_id is nil the server
        // skips enrichment provenance persistence (legacy callers).
        // project_lineage_id is canonical stableLineageID; server uses it
        // to detect lineage drift between local project UUID and canonical
        // identity (delete + restore from backup case).
        let outlineID = outline?.id
        let lineageID = project.stableLineageID
        let identityRequest = OutlineSuggestionRequest(
            recipe: sourceRecipe, arcTemplate: arcBlob, hint: hint,
            existingSections: existing, idempotencyKey: "",
            outline_id: outlineID,
            project_lineage_id: lineageID,
            requestedFormat: requestedFormat,
            modelID: modelID,
            reasoningEffort: reasoningEffort,
            planningPath: planningPath
        )
        return OutlineSuggestionRequest(
            recipe: sourceRecipe, arcTemplate: arcBlob, hint: hint,
            existingSections: existing, idempotencyKey: Self.idempotencyKey(for: identityRequest, generationID: requestGenerationID),
            outline_id: outlineID,
            project_lineage_id: lineageID,
            requestedFormat: requestedFormat,
            modelID: modelID,
            reasoningEffort: reasoningEffort,
            planningPath: planningPath
        )
    }

    /// Fetches a backend-authoritative, non-billable estimate.
    func estimate(request: OutlineSuggestionRequest, modelID: String) async throws -> OutlinePlanningEstimate {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        var tokenRequest = client.authorizedRequest(
            for: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath),
            userAccessToken: try await validAccessToken()
        )
        tokenRequest.httpMethod = "POST"
        tokenRequest.timeoutInterval = 30
        tokenRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request.withModelID(modelID))) as! [String: Any]
        body["estimate_only"] = true
        tokenRequest.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await performRequest(tokenRequest)
        guard let http = response as? HTTPURLResponse else { throw OutlineSuggestionError.networkError("Non-HTTP response") }
        guard (200...299).contains(http.statusCode) else { throw Self.errorFromResponse(statusCode: http.statusCode, data: data) }
        do { return try JSONDecoder().decode(OutlinePlanningEstimate.self, from: data) }
        catch { throw OutlineSuggestionError.invalidResponse("Could not decode pricing estimate") }
    }

    /// Queues the server-owned run and returns before any polling begins. The
    /// caller must persist the returned runID before attaching a poller.
    func startSuggestions(request: OutlineSuggestionRequest) async throws -> OutlineSuggestionJob {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        let userAccessToken = try await validAccessToken()

        var urlRequest = client.authorizedRequest(
            for: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath),
            userAccessToken: userAccessToken
        )
        urlRequest.httpMethod = "POST"
        urlRequest.timeoutInterval = 30
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.httpBody = try JSONEncoder().encode(request)
        let (data, response) = try await performRequest(urlRequest)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw OutlineSuggestionError.networkError("Non-HTTP response")
        }
        switch httpResponse.statusCode {
        case 200...299:
            return try decodeJob(data)
        case 401: throw OutlineSuggestionError.notAuthenticated
        default: throw Self.errorFromResponse(statusCode: httpResponse.statusCode, data: data, existingSectionCount: request.existingSections?.count ?? 0)
        }
    }

    func suggestionStatus(runID: String) async throws -> OutlineSuggestionJob {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        var components = URLComponents(url: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "run_id", value: runID)]
        guard let url = components?.url else { throw OutlineSuggestionError.invalidResponse("Could not build suggestion status URL") }
        var request = client.authorizedRequest(for: url, userAccessToken: try await validAccessToken())
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        let (data, response) = try await performRequest(request)
        guard let httpResponse = response as? HTTPURLResponse else { throw OutlineSuggestionError.networkError("Non-HTTP response") }
        guard (200...299).contains(httpResponse.statusCode) else {
            if httpResponse.statusCode == 401 { throw OutlineSuggestionError.notAuthenticated }
            if httpResponse.statusCode == 429 { throw OutlineSuggestionError.rateLimited }
            throw OutlineSuggestionError.serverError(statusCode: httpResponse.statusCode, body: String(data: data, encoding: .utf8))
        }
        return try decodeJob(data)
    }

    /// Finds the newest paid recoverable checkpoint for this canonical project
    /// when local request metadata was lost across app termination. The server
    /// still matches the authenticated user, project lineage, failure class,
    /// and checkpoint stage; this is not a latest-run fallback.
    func findRecoverableRun(projectID: UUID, projectLineageID: UUID) async throws -> OutlineSuggestionJob? {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        var components = URLComponents(url: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "project_id", value: projectID.uuidString),
            URLQueryItem(name: "project_lineage_id", value: projectLineageID.uuidString),
            URLQueryItem(name: "recoverable_checkpoint", value: "true"),
        ]
        guard let url = components?.url else { throw OutlineSuggestionError.invalidResponse("Could not build recoverable checkpoint URL") }
        var request = client.authorizedRequest(for: url, userAccessToken: try await validAccessToken())
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        let (data, response) = try await performRequest(request)
        guard let httpResponse = response as? HTTPURLResponse else { throw OutlineSuggestionError.networkError("Non-HTTP response") }
        if httpResponse.statusCode == 404 { return nil }
        guard (200...299).contains(httpResponse.statusCode) else { throw OutlineSuggestionError.serverError(statusCode: httpResponse.statusCode, body: String(data: data, encoding: .utf8)) }
        return try decodeJob(data)
    }

    func findRun(projectID: UUID, idempotencyKey: String) async throws -> OutlineSuggestionJob? {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        var components = URLComponents(url: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "project_id", value: projectID.uuidString),
            URLQueryItem(name: "idempotency_key", value: idempotencyKey)
        ]
        guard let url = components?.url else { throw OutlineSuggestionError.invalidResponse("Could not build suggestion recovery URL") }
        var request = client.authorizedRequest(for: url, userAccessToken: try await validAccessToken())
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        let (data, response) = try await performRequest(request)
        guard let httpResponse = response as? HTTPURLResponse else { throw OutlineSuggestionError.networkError("Non-HTTP response") }
        if httpResponse.statusCode == 404 { return nil }
        guard (200...299).contains(httpResponse.statusCode) else { throw OutlineSuggestionError.serverError(statusCode: httpResponse.statusCode, body: String(data: data, encoding: .utf8)) }
        return try decodeJob(data)
    }

    static func idempotencyKey(for request: OutlineSuggestionRequest, generationID: UUID? = nil) -> String {
        var encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var data = (try? encoder.encode(request)) ?? Data()
        if let generationID {
            data.append(Data("\nrequest_generation_id=\(generationID.uuidString)".utf8))
        }
        let digest = SHA256.hash(data: data)
        return "suggestion-" + digest.map { String(format: "%02x", $0) }.joined()
    }

    static func errorFromResponse(statusCode: Int, data: Data, existingSectionCount: Int = 0) -> OutlineSuggestionError {
        let body = String(data: data, encoding: .utf8)
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let code = object?["errorCode"] as? String ?? object?["error_code"] as? String
        switch code {
        case "recipe_provenance_conflict":
            return .recipeProvenanceConflict(frozenRecipeHash: "", currentRecipeHash: "", sectionCount: existingSectionCount)
        case "insufficient_credits": return .insufficientCredits(needed: object?["requiredCredits"] as? Double, available: object?["availableCredits"] as? Double, message: "Insufficient credits for this outline estimate.")
        case "provider_billing_unavailable": return .providerBillingUnavailable
        case "provider_request_invalid", "invalid_request": return .providerRequestInvalid
        case "provider_authentication_failed": return .providerAuthenticationFailed
        case "story_shape_not_synced": return .storyShapeNotSynced
        case "story_shape_lookup_unavailable": return .storyShapeLookupUnavailable
        case "model_unavailable": return .modelUnavailable
        case "rate_limited": return .rateLimited
        case "provider_overloaded", "provider_timeout", "provider_outage": return .providerOutage
        case "provider_error": return .providerError
        default: return .serverError(statusCode: statusCode, body: body)
        }
    }

    private func decodeJob(_ data: Data) throws -> OutlineSuggestionJob {
        do { return try JSONDecoder().decode(OutlineSuggestionJob.self, from: data) }
        catch { throw OutlineSuggestionError.invalidResponse("Could not decode job: \(error.localizedDescription)") }
    }

    private func result(from job: OutlineSuggestionJob, fallbackRecipe: PromptPackExportPayload) throws -> OutlineSuggestionResult {
        let sourceRecipe = job.sourceRecipe ?? fallbackRecipe
        return OutlineSuggestionResult(
            runID: job.runID,
            suggestions: job.suggestions ?? [], warnings: job.warnings ?? [],
            creditCostCharged: job.creditCostCharged, remainingCredits: job.remainingCredits,
            sourceRecipe: sourceRecipe,
            storyBlueprint: job.storyBlueprint,
            planningPath: job.planningPath
        )
    }

    /// Recover the latest completed run for this project without starting or
    /// charging a new AI request. The server scopes the query to the user and
    /// matches the project ID captured in the durable request payload.
    func latestCompletedJob(projectID: UUID) async throws -> OutlineSuggestionJob? {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw OutlineSuggestionError.notConfigured(reason: String(describing: error)) }
        var components = URLComponents(url: client.edgeFunctionURL(path: SupabaseConfiguration.outlineFromRecipeEdgeFunctionPath), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "project_id", value: projectID.uuidString),
            URLQueryItem(name: "completed_only", value: "true")
        ]
        guard let url = components?.url else { throw OutlineSuggestionError.invalidResponse("Could not build suggestion recovery URL") }
        var request = client.authorizedRequest(for: url, userAccessToken: try await validAccessToken())
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        let (data, response) = try await performRequest(request)
        guard let httpResponse = response as? HTTPURLResponse else { throw OutlineSuggestionError.networkError("Non-HTTP response") }
        if httpResponse.statusCode == 404 { return nil }
        guard (200...299).contains(httpResponse.statusCode) else { throw OutlineSuggestionError.serverError(statusCode: httpResponse.statusCode, body: String(data: data, encoding: .utf8)) }
        let job = try decodeJob(data)
        return job.status == "completed" ? job : nil
    }

    func latestCompletedRun(projectID: UUID) async throws -> OutlineSuggestionResult? {
        guard let job = try await latestCompletedJob(projectID: projectID),
              let sourceRecipe = job.sourceRecipe else { return nil }
        return try result(from: job, fallbackRecipe: sourceRecipe)
    }

    static func isReconnectable(_ error: OutlineSuggestionError) -> Bool {
        switch error {
        case .cancelled, .networkError, .rateLimited, .notAuthenticated:
            return true
        case .serverError(let statusCode, _):
            return statusCode == 408 || statusCode == 425 || statusCode == 429 || (500...599).contains(statusCode)
        // Both Story Shape preflight responses arrive before the server has
        // created a paid job. Surface the safe retry instead of looking for
        // a job that cannot exist.
        case .storyShapeNotSynced, .storyShapeLookupUnavailable:
            return false
        // PR 9: recipe_provenance_conflict is not auto-retryable — the
        // outline has persisted sections from a previous recipe hash, so the
        // user must edit the recipe or start a fresh outline.
        case .notConfigured, .providerBillingUnavailable, .providerRequestInvalid, .providerAuthenticationFailed, .modelUnavailable, .unsupportedModelConfiguration, .providerRateLimited, .providerOutage, .providerError, .insufficientCredits, .invalidResponse, .recipeIntegrityMissing, .recipeProvenanceConflict:
            return false
        case .terminalFailure(_, _):
            return false
        }
    }

    static func errorForFailedJob(errorCode: String?, message: String?) -> OutlineSuggestionError {
        let trimmedMessage = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverMessage = (trimmedMessage?.isEmpty == false)
            ? trimmedMessage!
            : "The suggestion job failed. Billing status is unavailable; retry to reconcile the run."
        let lowercasedMessage = serverMessage.lowercased()

        // Terminal job responses already contain the backend's authoritative
        // billing reconciliation. Do not parse amounts from prose or replace
        // that message with a client-side zero-charge description.
        if errorCode == "insufficient_credits" || lowercasedMessage.contains("insufficient") || lowercasedMessage.contains("requires ~") {
            return .insufficientCredits(needed: nil, available: nil, message: serverMessage)
        }
        if errorCode == "provider_billing_unavailable" { return .terminalFailure(kind: .providerBillingUnavailable, message: serverMessage) }
        if errorCode == "provider_request_invalid" || errorCode == "invalid_request" {
            return .terminalFailure(kind: .providerRequestInvalid, message: serverMessage)
        }
        if errorCode == "provider_authentication_failed" {
            return .terminalFailure(kind: .providerAuthenticationFailed, message: serverMessage)
        }
        if errorCode == "model_unavailable" {
            return .terminalFailure(kind: .modelUnavailable, message: serverMessage)
        }
        if errorCode == "unsupported_model_configuration" {
            return .terminalFailure(kind: .unsupportedModelConfiguration, message: serverMessage)
        }
        if errorCode == "rate_limited" || errorCode == "provider_rate_limited" { return .terminalFailure(kind: .providerRateLimited, message: serverMessage) }
        if errorCode == "provider_overloaded" || errorCode == "provider_timeout" || errorCode == "provider_outage" {
            return .terminalFailure(kind: .providerOutage, message: serverMessage)
        }
        if errorCode == "provider_error" { return .terminalFailure(kind: .providerError, message: serverMessage) }
        if errorCode == "invalid_response" { return .terminalFailure(kind: .invalidResponse, message: serverMessage) }
        if errorCode == "worker_attempts_exhausted" { return .terminalFailure(kind: .workerAttemptsExhausted, message: serverMessage) }
        if errorCode == "worker_lifetime_exceeded" { return .terminalFailure(kind: .workerLifetimeExceeded, message: serverMessage) }
        if errorCode == "worker_no_progress" { return .terminalFailure(kind: .workerNoProgress, message: serverMessage) }
        return .serverError(statusCode: 500, body: serverMessage)
    }

    private func validAccessToken() async throws -> String {
        do { return try await sessionProvider.validAccessToken(forceRefresh: false) }
        catch let error as SupabaseSessionProviderError {
            switch error { case .notSignedIn, .sessionExpired: throw OutlineSuggestionError.notAuthenticated }
        } catch { throw OutlineSuggestionError.networkError(error.localizedDescription) }
    }

    private func performRequest(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do { return try await sessionProvider.retryOnceAfterExpiredJWT(request: request, session: session) }
        catch is CancellationError { throw OutlineSuggestionError.cancelled }
        catch let error as URLError where error.code == .cancelled { throw OutlineSuggestionError.cancelled }
        catch let error as SupabaseSessionProviderError {
            switch error { case .notSignedIn, .sessionExpired: throw OutlineSuggestionError.notAuthenticated }
        } catch { throw OutlineSuggestionError.networkError(error.localizedDescription) }
    }

    // MARK: - Request body builders

    private func buildRecipeBlob(
        recipe: PromptPack,
        project: StoryProject,
        material: AuthoritativeProjectMaterial?
    ) -> PromptPackExportPayload {
        // Use the same lossless, selection-aware payload sent to story generation.
        // Do not maintain a second abbreviated recipe schema here: it drops the
        // project premise, relationships, rich character fields, and settings.
        if let material {
            return PromptPackExportBuilder.build(pack: recipe, project: project, material: material)
        }
        return PromptPackExportBuilder.build(pack: recipe, project: project)
    }

    private func buildArcTemplateBlob(arc: StoryArc, template: StoryArcTemplate) -> ArcTemplateBlob {
        let beats: [BeatBlob] = arc.beats
            .sorted { $0.position < $1.position }
            .map { beat in
                BeatBlob(
                    id: beat.id.uuidString,
                    role: beat.role,
                    label: beat.label,
                    description: template.beats.first(where: { $0.role == beat.role })?
                        .upgradedDetailsIfUnmodified(beat.details, label: beat.label) ?? beat.details
                )
            }

        return ArcTemplateBlob(
            id: template.id.uuidString,
            name: template.name,
            description: template.description,
            beats: beats,
            relationshipFocus: template.relationshipFocus,
            intimacyMilestoneRoles: template.intimacyMilestoneRoles
        )
    }

    private func buildExistingSectionBlobs(_ sections: [OutlineSection]) -> [ExistingSectionBlob] {
        sections.map { section in
            ExistingSectionBlob(
                title: section.title,
                summary: section.summary,
                container: section.container,
                pov: section.pov,
                terminalBeat: section.terminalBeat,
                entryState: section.entryState,
                dramaticEvent: section.dramaticEvent,
                resultingChange: section.resultingChange,
                terminalState: section.terminalState,
                storyArcBeatID: section.storyArcBeatID?.uuidString,
                recipeRequirementIDs: section.recipeRequirementIDs,
                targetWords: section.targetWords
            )
        }
    }
}
