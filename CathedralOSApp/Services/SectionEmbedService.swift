import Foundation
import CryptoKit

// MARK: - SectionEmbedService
// Client for the `embed-section` Supabase Edge Function (Phase 3 of
// novel-building per docs/novel-building.md). Called from iOS when a user
// accepts an OutlineSection — fires LLM extraction (~200-500 token summary),
// embeds the summary, and UPSERTs into `section_embeddings` for later
// retrieval-augmented generation in Phase 4+.
//
// v2 contract (2026-08-06): the edge function creates the outline +
// outline_section on-demand from the iOS payload. The iOS app no longer
// needs to sync them to supabase first — that was the v1 bug (function
// 400'd on the `outline_section_id` lookup because no row existed).
//
// Auth: signed-in user's JWT via the user's Authorization header.
// Source: OutlineSuggestionService pattern (SupabaseBackendClient + URLSession).
// Timeout: 180s (LLM extraction call is slower than app-level).

enum SectionEmbedError: Error, LocalizedError {
    case notConfigured(reason: String)
    case notAuthenticated
    case rateLimited
    case providerError
    case invalidResponse(String)
    case serverError(statusCode: Int, body: String?)
    case networkError(String)

    var errorDescription: String? {
        switch self {
        case .notConfigured(let r): return "Embed backend not configured. \(r)"
        case .notAuthenticated:      return "Sign in to accept sections."
        case .rateLimited:           return "Too many accept requests. Try again in a minute."
        case .providerError:         return "The AI extract failed. Try again."
        case .invalidResponse(let m): return "Invalid response: \(m)"
        case .serverError(let c, let b):
            if let b, !b.isEmpty {
                return "Server error \(c).\n\n\(b)"
            }
            return "Server error \(c)."
        case .networkError(let m):   return "Network error: \(m)"
        }
    }
}

/// Test seam: lets tests inject a fake Accept All service without changing
/// production call sites. SectionEmbedService conforms below.
protocol SectionEmbedServicing {
    // PR 13 (recipe-to-acceptance recovery arc): projectLineageID threaded
    // from the iOS side (Outline.stableLineageID) so the server can
    // validate the lineage before allowing the run to proceed.
    func startAcceptAll(
        edgeFunctionURL: URL,
        outlineID: UUID,
        projectID: UUID,
        projectLineageID: UUID?,
        suggestions: [OutlineSuggestion],
        startingPosition: Int,
        idempotencyKey: String,
        sourceRecipe: PromptPackExportPayload,
        storyBlueprint: JSONValue?,
        planningPath: String?,
        suggestionRunID: String?
    ) async throws -> AcceptOutlineSectionsResult

    func acceptAllStatus(runID: String) async throws -> AcceptOutlineSectionsResult
}

struct SectionEmbedService {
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

    /// Embed an OutlineSection for retrieval-augmented generation.
    /// The edge function creates/upserts the outline + outline_section
    /// server-side from this payload, then runs the LLM extraction +
    /// embedding + section_embeddings UPSERT.
    /// - Parameters:
    ///   - edgeFunctionURL: the embed-section edge function URL
    ///   - projectID: the StoryProject UUID (also used as the outline's project_id)
    ///   - outlineID: the parent Outline UUID
    ///   - section: the OutlineSection to embed
    /// - Returns: EmbedSectionResponse with the extracted summary and embedding dim
    func embedSection(
        edgeFunctionURL: URL,
        projectID: UUID,
        outlineID: UUID,
        section: OutlineSection,
        // PR-XXX-H: optional generation output id to tag the llm_prompts
        // rows this embedding call writes. Pass nil for outline-accept
        // flows that aren't tied to a specific generation output.
        outputID: String? = nil
    ) async throws -> EmbedSectionResponse {
        let rawText = Self.buildRawText(for: section)
        let request = EmbedSectionRequest(
            outline_section_id: section.id.uuidString,
            outline_id: outlineID.uuidString,
            project_id: projectID.uuidString,
            position: section.position,
            title: section.title,
            summary: section.summary,
            container: section.container,
            pov: section.pov,
            terminal_beat: section.terminalBeat,
            story_arc_beat_id: section.storyArcBeatID?.uuidString,
            raw_text: rawText,
            output_id: outputID
        )

        let client: SupabaseBackendClient
        do {
            client = try SupabaseBackendClient()
        } catch {
            let reason: String
            if let backendError = error as? BackendClientError, case .notConfigured(let r) = backendError {
                reason = r
            } else {
                reason = String(describing: error)
            }
            throw SectionEmbedError.notConfigured(reason: reason)
        }

        let url = client.edgeFunctionURL(path: SupabaseConfiguration.embedSectionEdgeFunctionPath)
        let userAccessToken = try await validAccessToken()

        var urlRequest = client.authorizedRequest(for: url, userAccessToken: userAccessToken)
        urlRequest.httpMethod = "POST"
        urlRequest.timeoutInterval = 180
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")

        let encoder = JSONEncoder()
        urlRequest.httpBody = try encoder.encode(request)

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await Self.dataWithRetry(for: urlRequest, session: session)
        } catch {
            throw SectionEmbedError.networkError(error.localizedDescription)
        }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw SectionEmbedError.networkError("Non-HTTP response")
        }

        switch httpResponse.statusCode {
        case 200...299:
            do {
                let decoder = JSONDecoder()
                return try decoder.decode(EmbedSectionResponse.self, from: data)
            } catch {
                throw SectionEmbedError.invalidResponse("Could not decode: \(error.localizedDescription)")
            }
        case 401:
            throw SectionEmbedError.notAuthenticated
        case 429:
            throw SectionEmbedError.rateLimited
        case 500:
            // Surface the body for the 500 path too — most useful for debug.
            let body = String(data: data, encoding: .utf8)
            throw SectionEmbedError.serverError(statusCode: 500, body: body)
        case 502:
            throw SectionEmbedError.providerError
        default:
            // Surface the response body for any other non-2xx — critical for
            // debug since the function returns useful errorCode + message in
            // the body. The cost of "Accept All and it didn't error" is now
            // visible: Server error 400. {errorCode: "invalid_request", ...}
            let body = String(data: data, encoding: .utf8)
            throw SectionEmbedError.serverError(statusCode: httpResponse.statusCode, body: body)
        }
    }

    /// Build the raw_text sent to embed-section. Concatenates the section's
    /// title + summary + terminal beat (if any) so the LLM extraction pass
    /// has enough context to write a meaningful ~200-500 token summary.
    /// The backend UPSERTs on `outline_section_id`, so re-accepting overwrites.
    static func buildRawText(for section: OutlineSection) -> String {
        var parts: [String] = []
        if !section.title.isEmpty {
            parts.append("Title: \(section.title)")
        }
        if !section.summary.isEmpty {
            parts.append("Summary: \(section.summary)")
        }
        if let beat = section.terminalBeat, !beat.isEmpty {
            parts.append("Terminal Beat: \(beat)")
        }
        return parts.joined(separator: "\n\n")
    }

    // MARK: - Transient network retry

    /// Maximum number of attempts (1 initial + 3 retries).
    private static let maxRetransmitAttempts = 4

    /// Backoff schedule (seconds) before retries 1, 2, 3.
    /// Final retry's delay is unused if the request still fails.
    private static let retryBaseDelays: [TimeInterval] = [1.0, 2.0, 4.0]

    /// Wrap `session.data(for:)` with retry logic for transient transport
    /// failures during section acceptance. The embed-section edge function
    /// takes 3-5s per call (LLM extraction pass), and bulk Accept All iterates
    /// serially across 30-60+ sections. On cellular the underlying TCP
    /// connection can drop mid-loop (URLError .networkConnectionLost is the
    /// observed failure mode from PR #296 acceptance runs). Retries absorb
    /// those blips without surfacing a failed item to the user.
    ///
    /// Retry budget: 3 retries (1s → 2s → 4s) with ±20% jitter. Non-transient
    /// errors (auth, decoding, server 4xx/5xx) propagate immediately — only
    /// transport-level URLErrors on the retryable list are retried.
    static func dataWithRetry(for urlRequest: URLRequest, session: URLSession) async throws -> (Data, URLResponse) {
        var lastError: Error = URLError(.unknown)
        for attempt in 0..<maxRetransmitAttempts {
            do {
                return try await session.data(for: urlRequest)
            } catch let urlError as URLError {
                lastError = urlError
                guard Self.isRetryableURLError(urlError) else { throw urlError }
                // Don't sleep after the final attempt — we're about to throw.
                guard attempt < retryBaseDelays.count else { throw urlError }
                let jitter = Double.random(in: 0.8...1.2)
                let delaySec = retryBaseDelays[attempt] * jitter
                print("[SectionEmbedService] transient URLError \(urlError.code.rawValue), retry \(attempt + 1)/3 in \(String(format: "%.1f", delaySec))s")
                try await Task.sleep(nanoseconds: UInt64(delaySec * 1_000_000_000))
            }
        }
        throw lastError
    }

    /// Returns true for transport-level URLErrors that are safe to retry.
    /// Server-side failures (decoded as SectionEmbedError elsewhere) are
    /// not retryable here — they're already classified by the response
    /// handler after the call returns a non-2xx status.
    private static func isRetryableURLError(_ error: URLError) -> Bool {
        switch error.code {
        case .networkConnectionLost,   // -1005  TCP connection dropped mid-request
             .timedOut,                // -1001  URLSession timeout exceeded
             .notConnectedToInternet,  // -1009  Network unavailable
             .cannotConnectToHost,     // -1004  Host unreachable
             .dnsLookupFailed:         // -1006  DNS resolution failed
            return true
        default:
            return false
        }
    }
}

// MARK: - Request/response types (mirror of edge function contract)

struct EmbedSectionRequest: Codable {
    let outline_section_id: String
    let outline_id: String
    let project_id: String
    let position: Int
    let title: String
    let summary: String
    let container: String?
    let pov: String?
    let terminal_beat: String?
    let story_arc_beat_id: String?
    let raw_text: String
    // PR-XXX-H: tag the llm_prompts rows this call writes with the
    // generation output's id so the iOS debug box can correlate them.
    // Nil for outline-accept flows (no generation output context).
    let output_id: String?
}

func restoredPublicSharingEligibilityStatus(
    for sectionID: UUID,
    statuses: [String: Bool?]
) -> PublicSharingEligibilityStatus? {
    guard let eligible = statuses[sectionID.uuidString.lowercased()] else { return nil }
    return eligible.map { $0 ? .eligible : .restricted } ?? .notYetChecked
}

enum PublicSharingEligibilityStatus: Equatable {
    case notYetChecked
    case checking
    case eligible
    case restricted

    var label: String {
        switch self {
        case .notYetChecked: return "Public Sharing: Not yet checked"
        case .checking: return "Public Sharing: Checking…"
        case .eligible: return "Public Sharing: Eligible"
        case .restricted: return "Public Sharing: Restricted"
        }
    }
}

struct EmbedSectionResponse: Codable {
    let outline_section_id: String
    let extracted_summary: String
    let embedding_dim: Int
    let publicSharingEligible: Bool?
    let publicSharingCheckedAt: String?

    enum CodingKeys: String, CodingKey {
        case outline_section_id, extracted_summary, embedding_dim
        case publicSharingEligible = "publicSharingEligible"
        case publicSharingCheckedAt = "publicSharingCheckedAt"
    }
}

// MARK: - Durable Accept All

struct AcceptOutlineSection: Codable {
    let id: String
    let sourceSuggestionID: String?
    let coreSummary: String?
    let expandedSummary: String?
    let position: Int
    let title: String
    let summary: String
    let container: String?
    let pov: String?
    let terminalBeat: String?
    let entryState: String?
    let dramaticEvent: String?
    let resultingChange: String?
    let terminalState: String?
    let targetWords: Int?
    let targetWordsMin: Int?
    let targetWordsMax: Int?
    let storyArcBeatID: String?
    let recipeRequirementIDs: [String]?
    let blueprintSectionID: String?
}

struct AcceptOutlineSectionsRequest: Codable {
    let outline_id: String
    let project_id: String
    // PR 13 (recipe-to-acceptance recovery arc): canonical stableLineageID
    // of the project owning this outline. Server validates it matches
    // outline.lineage_id before allowing the run to proceed.
    let project_lineage_id: String?
    let idempotency_key: String
    let source_recipe_json: PromptPackExportPayload
    let story_blueprint: JSONValue?
    let planning_path: String?
    let suggestion_run_id: String?
    let sections: [AcceptOutlineSection]
}

struct AcceptedOutlineSectionContent: Codable, Equatable {
    let id: UUID
    let position: Int
    let coreDigest: String?
    let expandedDigest: String?

    enum CodingKeys: String, CodingKey {
        case id, position
        case coreDigest = "core_digest"
        case expandedDigest = "expanded_digest"
    }

    static func summaryDigest(_ text: String?) -> String? {
        text.map { SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined() }
    }
}

struct AcceptOutlineSectionsResult: Equatable {
    let runID: String
    let status: String
    let sectionsTotal: Int
    let sectionsDone: Int
    let sectionsFailed: Int
    let error: String?
    var acceptedSectionIDs: [UUID]? = nil
    var acceptedSectionContent: [AcceptedOutlineSectionContent]? = nil
    var acceptanceRevision: UUID? = nil

    /// A server job is successful only when its durable terminal status says
    /// completed and no section failure was reported. In particular, a failed
    /// snapshot commit can be 6/6 with sectionsFailed == 0.
    var isSuccessful: Bool {
        status == "completed" && sectionsFailed == 0 && error == nil
    }
}

/// Cold recovery by the exact suggestion-run ID. Older backends return
/// only `accepted`; receipt fields describe what must be visible locally.
struct SuggestionAcceptanceLookup: Decodable {
    let accepted: Bool
    let status: String?
    let outlineID: UUID?
    let acceptedSectionIDs: [UUID]?
    let acceptedSectionContent: [AcceptedOutlineSectionContent]?
    let acceptanceRevision: UUID?

    enum CodingKeys: String, CodingKey {
        case accepted, status
        case outlineID = "outline_id"
        case acceptedSectionIDs = "accepted_section_ids"
        case acceptedSectionContent = "accepted_section_content"
        case acceptanceRevision = "acceptance_revision"
    }
}

private struct AcceptOutlineJobResponse: Codable {
    let run_id: String
    let status: String
    let sections_total: Int?
    let sections_done: Int?
    let sections_failed: Int?
    let error: String?
    let accepted_section_ids: [UUID]?
    let accepted_section_content: [AcceptedOutlineSectionContent]?
    let acceptance_revision: UUID?
}

extension SectionEmbedService {
    /// Submit the complete Accept All batch and return as soon as the durable
    /// server job has an id. Polling is intentionally separate so an app-level
    /// coordinator, not a review sheet, owns the job lifecycle.
    func startAcceptAll(
        edgeFunctionURL: URL,
        outlineID: UUID,
        projectID: UUID,
        // PR 13: canonical stableLineageID of the project owning this
        // outline. Optional for backward compat with older callers that
        // have not yet migrated; the server logs the gap and skips the
        // lineage-match check when absent.
        projectLineageID: UUID? = nil,
        suggestions: [OutlineSuggestion],
        startingPosition: Int,
        idempotencyKey: String,
        sourceRecipe: PromptPackExportPayload,
        storyBlueprint: JSONValue? = nil,
        planningPath: String? = nil,
        suggestionRunID: String? = nil
    ) async throws -> AcceptOutlineSectionsResult {
        let userAccessToken = try await validAccessToken()
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw SectionEmbedError.notConfigured(reason: String(describing: error)) }

        let builder = AcceptAllRequestBuilder(
            projectID: projectID,
            outlineID: outlineID,
            suggestions: suggestions,
            sourceRecipe: sourceRecipe
        )
        let sections = builder.buildSections(startingPosition: startingPosition)
        // The builder preserves storyArcBeatID: suggestion.storyArcBeatID for every section.
        let requestBody = AcceptOutlineSectionsRequest(
            outline_id: outlineID.uuidString,
            project_id: projectID.uuidString,
            // PR 13: thread the canonical stableLineageID through to the
            // server. Server validates against outline.lineage_id (rejects
            // 409 lineage_mismatch when both sides are present and differ).
            project_lineage_id: projectLineageID?.uuidString,
            idempotency_key: idempotencyKey,
            source_recipe_json: sourceRecipe,
            story_blueprint: storyBlueprint,
            planning_path: planningPath,
            suggestion_run_id: suggestionRunID,
            sections: sections
        )
        let url = edgeFunctionURL
        var request = client.authorizedRequest(for: url, userAccessToken: userAccessToken)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(requestBody)
        let (data, response) = try await performRequest(request)
        try checkAcceptStatus(response: response, data: data)
        let queued = try decodeAcceptJob(data)
        return AcceptOutlineSectionsResult(
            runID: queued.run_id,
            status: queued.status,
            sectionsTotal: queued.sections_total ?? 0,
            sectionsDone: queued.sections_done ?? 0,
            sectionsFailed: queued.sections_failed ?? 0,
            error: queued.error,
            acceptedSectionIDs: queued.accepted_section_ids,
            acceptedSectionContent: queued.accepted_section_content,
            acceptanceRevision: queued.acceptance_revision
        )
    }

    /// Backwards-compatible convenience for callers that still want to wait
    /// for the terminal result.
    func acceptAll(
        edgeFunctionURL: URL,
        outlineID: UUID,
        projectID: UUID,
        suggestions: [OutlineSuggestion],
        startingPosition: Int,
        idempotencyKey: String,
        sourceRecipe: PromptPackExportPayload
    ) async throws -> AcceptOutlineSectionsResult {
        let queued = try await startAcceptAll(
            edgeFunctionURL: edgeFunctionURL,
            outlineID: outlineID,
            projectID: projectID,
            suggestions: suggestions,
            startingPosition: startingPosition,
            idempotencyKey: idempotencyKey,
            sourceRecipe: sourceRecipe
        )
        return try await pollAcceptAll(runID: queued.runID)
    }

    /// Fetch one durable Accept All status. This is one request; the caller
    /// controls polling and may persist the returned status after every poll.
    func acceptAllStatus(runID: String) async throws -> AcceptOutlineSectionsResult {
        let client: SupabaseBackendClient
        do { client = try SupabaseBackendClient() }
        catch { throw SectionEmbedError.notConfigured(reason: String(describing: error)) }
        let currentToken = try await validAccessToken()
        var components = URLComponents(url: client.edgeFunctionURL(path: "accept-outline-sections"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "run_id", value: runID)]
        guard let statusURL = components?.url else {
            throw SectionEmbedError.invalidResponse("Could not construct Accept All status URL")
        }
        var request = client.authorizedRequest(for: statusURL, userAccessToken: currentToken)
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        let (data, response) = try await performRequest(request)
        try checkAcceptStatus(response: response, data: data)
        let job = try decodeAcceptJob(data)
        return AcceptOutlineSectionsResult(
            runID: job.run_id,
            status: job.status,
            sectionsTotal: job.sections_total ?? 0,
            sectionsDone: job.sections_done ?? 0,
            sectionsFailed: job.sections_failed ?? 0,
            error: job.error,
            acceptedSectionIDs: job.accepted_section_ids,
            acceptedSectionContent: job.accepted_section_content,
            acceptanceRevision: job.acceptance_revision
        )
    }

    /// Read-only lookup for a draft accepted on another device or older build.
    /// This endpoint can never create a suggestion or acceptance job.
    func hasAcceptedSuggestionRun(_ runID: String) async throws -> Bool {
        guard UUID(uuidString: runID) != nil else { return false }
        return try await suggestionAcceptanceLookup(runID).accepted
    }

    func suggestionAcceptanceLookup(_ runID: String) async throws -> SuggestionAcceptanceLookup {
        let client = try SupabaseBackendClient()
        let token = try await validAccessToken()
        var components = URLComponents(url: client.edgeFunctionURL(path: "accept-outline-sections"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "suggestion_run_id", value: runID.lowercased())]
        guard let url = components?.url else {
            throw SectionEmbedError.invalidResponse("Could not construct the outline acceptance lookup URL")
        }
        let request = client.authorizedRequest(for: url, userAccessToken: token)
        let (data, response) = try await performRequest(request)
        try checkAcceptStatus(response: response, data: data)
        return try JSONDecoder().decode(SuggestionAcceptanceLookup.self, from: data)
    }

    private func pollAcceptAll(runID: String) async throws -> AcceptOutlineSectionsResult {
        while !Task.isCancelled {
            let result = try await acceptAllStatus(runID: runID)
            if result.status == "completed" || result.status == "failed" { return result }
            try await Task.sleep(nanoseconds: 3_000_000_000)
        }
        throw SectionEmbedError.networkError("Accept All run was cancelled")
    }

    private func validAccessToken() async throws -> String {
        do {
            return try await sessionProvider.validAccessToken(forceRefresh: false)
        } catch let error as SupabaseSessionProviderError {
            switch error {
            case .notSignedIn, .sessionExpired:
                throw SectionEmbedError.notAuthenticated
            }
        } catch {
            throw SectionEmbedError.networkError(error.localizedDescription)
        }
    }

    private func performRequest(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await sessionProvider.retryOnceAfterExpiredJWT(
                request: request,
                session: session
            )
        } catch let error as SupabaseSessionProviderError {
            switch error {
            case .notSignedIn, .sessionExpired:
                throw SectionEmbedError.notAuthenticated
            }
        } catch {
            throw SectionEmbedError.networkError(error.localizedDescription)
        }
    }

    private func decodeAcceptJob(_ data: Data) throws -> AcceptOutlineJobResponse {
        do { return try JSONDecoder().decode(AcceptOutlineJobResponse.self, from: data) }
        catch { throw SectionEmbedError.invalidResponse("Could not decode Accept All job: \(error.localizedDescription)") }
    }

    private func checkAcceptStatus(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else {
            throw SectionEmbedError.networkError("Non-HTTP response")
        }
        guard (200...299).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8)
            switch http.statusCode {
            case 401: throw SectionEmbedError.notAuthenticated
            case 429: throw SectionEmbedError.rateLimited
            case 502: throw SectionEmbedError.providerError
            default: throw SectionEmbedError.serverError(statusCode: http.statusCode, body: body)
            }
        }
    }
}


// MARK: - SectionEmbedServicing conformance
extension SectionEmbedService: SectionEmbedServicing {}
