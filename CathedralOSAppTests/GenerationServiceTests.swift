import XCTest
@testable import CathedralOSApp

// MARK: - GenerationServiceTests
// Tests for GenerationRequestDTO encoding, GenerationResponseDTO decoding,
// GenerationServiceError, and the MockGenerationService helper used to
// simulate success / failure without a live network.

// MARK: - Mock Generation Service

/// A mock that lets tests control the outcome of generate().
final class MockGenerationService: GenerationService {

    // Inject a result to return or an error to throw.
    var stubbedResult: Result<GenerationResponse, Error> = .failure(
        GenerationServiceError.endpointNotConfigured
    )

    /// Captures the most-recent call arguments for assertion.
    private(set) var lastProject: StoryProject?
    private(set) var lastPack: PromptPack?
    private(set) var lastOutputType: GenerationOutputType?
    private(set) var lastLengthMode: GenerationLengthMode?
    private(set) var callCount = 0

    func generate(
        project: StoryProject,
        pack: PromptPack,
        requestedOutputType: GenerationOutputType,
        lengthMode: GenerationLengthMode,
        selectedContainer: Container? = nil,
        selectedPOV: POV? = nil,
        terminalBeat: String? = nil,
        selectedModelId: String? = nil,
        pov: String? = nil,
        sectionTitle: String? = nil,
        sectionSummary: String? = nil,
        sectionEntryState: String? = nil,
        sectionDramaticEvent: String? = nil,
        sectionResultingChange: String? = nil,
        sectionTerminalState: String? = nil,
        outlineSectionID: String? = nil
    ) async throws -> GenerationResponse {
        callCount += 1
        lastProject = project
        lastPack = pack
        lastOutputType = requestedOutputType
        lastLengthMode = lengthMode
        return try stubbedResult.get()
    }
}

// MARK: - Helpers

private func makeProject(name: String = "Test Project") -> StoryProject {
    StoryProject(name: name)
}

private func makePack(name: String = "Test Pack") -> PromptPack {
    PromptPack(name: name)
}

private func makeSuccessResponse(
    generatedText: String = "Once upon a time…",
    title: String? = "My Story",
    modelName: String = "gpt-4o"
) -> GenerationResponse {
    // Build a JSON blob and decode it to exercise the Codable path.
    let json = """
    {
      "generatedText": "\(generatedText)",
      "title": \(title.map { "\"\($0)\"" } ?? "null"),
      "modelName": "\(modelName)",
      "status": "success"
    }
    """
    return try! JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))
}

private func makeFailureResponse() -> GenerationResponse {
    let json = """
    {
      "generatedText": "",
      "title": null,
      "modelName": "",
      "status": "error",
      "errorMessage": "Internal server error"
    }
    """
    return try! JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))
}

// MARK: - GenerationServiceTests

final class GenerationServiceTests: XCTestCase {

    // MARK: Request DTO encoding

    func testRequestDTOEncodesRequiredFields() throws {
        let project = makeProject(name: "Noir Novel")
        let pack = makePack(name: "Rainy Night Pack")
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        let request = GenerationRequest(
            schema: StoryGenerationService.requestSchema,
            version: StoryGenerationService.requestVersion,
            projectID: project.id.uuidString,
            projectName: project.name,
            promptPackID: pack.id.uuidString,
            promptPackName: pack.name,
            sourcePayload: payload,
            readingLevel: project.readingLevel,
            contentRating: project.contentRating,
            audienceNotes: project.audienceNotes,
            requestedOutputType: GenerationOutputType.story.rawValue
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        XCTAssertEqual(obj["schema"] as? String, StoryGenerationService.requestSchema)
        XCTAssertEqual(obj["version"] as? Int, StoryGenerationService.requestVersion)
        XCTAssertEqual(obj["projectID"] as? String, project.id.uuidString)
        XCTAssertEqual(obj["projectName"] as? String, "Noir Novel")
        XCTAssertEqual(obj["promptPackID"] as? String, pack.id.uuidString)
        XCTAssertEqual(obj["promptPackName"] as? String, "Rainy Night Pack")
        XCTAssertEqual(obj["requestedOutputType"] as? String, "story")
        XCTAssertNotNil(obj["sourcePayloadJSON"], "sourcePayloadJSON must be present in request JSON")
        XCTAssertNil(obj["sourcePayload"], "old key 'sourcePayload' must not appear — use 'sourcePayloadJSON'")
    }

    func testRequestDTOIncludesAudienceFields() throws {
        let project = makeProject()
        project.readingLevel = "young_adult"
        project.contentRating = "pg_13"
        project.audienceNotes = "Teen protagonists"
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        let request = GenerationRequest(
            schema: StoryGenerationService.requestSchema,
            version: StoryGenerationService.requestVersion,
            projectID: project.id.uuidString,
            projectName: project.name,
            promptPackID: pack.id.uuidString,
            promptPackName: pack.name,
            sourcePayload: payload,
            readingLevel: project.readingLevel,
            contentRating: project.contentRating,
            audienceNotes: project.audienceNotes,
            requestedOutputType: GenerationOutputType.story.rawValue
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        XCTAssertEqual(obj["readingLevel"] as? String, "young_adult")
        XCTAssertEqual(obj["contentRating"] as? String, "pg_13")
        XCTAssertEqual(obj["audienceNotes"] as? String, "Teen protagonists")
    }

    func testRequestDTOContainsNoAPIKeyField() throws {
        let project = makeProject()
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        let request = GenerationRequest(
            schema: StoryGenerationService.requestSchema,
            version: StoryGenerationService.requestVersion,
            projectID: project.id.uuidString,
            projectName: project.name,
            promptPackID: pack.id.uuidString,
            promptPackName: pack.name,
            sourcePayload: payload,
            readingLevel: "",
            contentRating: "",
            audienceNotes: "",
            requestedOutputType: GenerationOutputType.story.rawValue
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        // No API key field must appear in the request payload.
        XCTAssertNil(obj["apiKey"],       "apiKey must never appear in the request")
        XCTAssertNil(obj["api_key"],      "api_key must never appear in the request")
        XCTAssertNil(obj["openaiKey"],    "openaiKey must never appear in the request")
        XCTAssertNil(obj["authorization"],"authorization must never appear in the request")
    }

    // MARK: Backend contract key names

    func testRequestDTOEncodesBackendContractKeys() throws {
        // Verifies that the JSON keys match what the Edge Function expects:
        // - "sourcePayloadJSON" (not "sourcePayload")
        // - "generationAction"  (not "action")
        // - "outputBudget"      (not "approximateMaxOutputTokens")
        let project = makeProject()
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        let request = GenerationRequest(
            schema: StoryGenerationService.requestSchema,
            version: StoryGenerationService.requestVersion,
            projectID: project.id.uuidString,
            projectName: project.name,
            promptPackID: pack.id.uuidString,
            promptPackName: pack.name,
            sourcePayload: payload,
            readingLevel: "",
            contentRating: "",
            audienceNotes: "",
            requestedOutputType: GenerationOutputType.story.rawValue
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        // Correct backend keys must be present.
        XCTAssertNotNil(obj["sourcePayloadJSON"],
                        "sourcePayloadJSON must be present — backend validates this key")
        XCTAssertEqual(obj["generationAction"] as? String, "generate",
                       "generationAction must encode as 'generate' for a normal Generate request")
        XCTAssertNotNil(obj["outputBudget"],
                        "outputBudget must be present — backend uses this to cap token output")

        // Old / wrong key names must NOT appear.
        XCTAssertNil(obj["sourcePayload"],
                     "old key 'sourcePayload' must not appear in request JSON")
        XCTAssertNil(obj["action"],
                     "old key 'action' must not appear — use 'generationAction'")
        XCTAssertNil(obj["approximateMaxOutputTokens"],
                     "old key 'approximateMaxOutputTokens' must not appear — use 'outputBudget'")
    }

    func testRequestDTOEncodesGenerationActionForDerivedActions() throws {
        // Verifies that continue/remix/regenerate encode as the correct generationAction value.
        let project = makeProject()
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        for expectedAction in ["regenerate", "continue", "remix"] {
            let request = GenerationRequest(
                schema: StoryGenerationService.requestSchema,
                version: StoryGenerationService.requestVersion,
                projectID: project.id.uuidString,
                projectName: project.name,
                promptPackID: pack.id.uuidString,
                promptPackName: pack.name,
                sourcePayload: payload,
                readingLevel: "",
                contentRating: "",
                audienceNotes: "",
                requestedOutputType: GenerationOutputType.story.rawValue,
                action: expectedAction,
                previousOutputText: expectedAction == "continue" ? "Previous text." : nil
            )

            let data = try JSONEncoder().encode(request)
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

            XCTAssertEqual(obj["generationAction"] as? String, expectedAction,
                           "generationAction must encode as '\(expectedAction)'")
        }
    }

    // MARK: Response DTO decoding

    func testResponseDTODecodesSuccess() throws {
        let json = """
        {
          "generatedText": "Once upon a time…",
          "title": "The Dark Chapter",
          "modelName": "gpt-4o",
          "status": "success"
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))

        XCTAssertEqual(response.generatedText, "Once upon a time…")
        XCTAssertEqual(response.title, "The Dark Chapter")
        XCTAssertEqual(response.modelName, "gpt-4o")
        XCTAssertEqual(response.status, "success")
        XCTAssertNil(response.errorMessage)
    }

    func testResponseDTODecodesError() throws {
        let json = """
        {
          "status": "error",
          "errorMessage": "Rate limit exceeded",
          "generatedText": "",
          "modelName": ""
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))

        XCTAssertEqual(response.status, "error")
        XCTAssertEqual(response.errorMessage, "Rate limit exceeded")
        XCTAssertEqual(response.generatedText, "")
    }

    func testResponseDTOToleratesMissingOptionalFields() throws {
        // title and errorMessage are optional — absence must not throw.
        let json = """
        {
          "status": "success",
          "generatedText": "Some story text."
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))

        XCTAssertEqual(response.generatedText, "Some story text.")
        XCTAssertNil(response.title)
        XCTAssertNil(response.errorMessage)
        XCTAssertEqual(response.modelName, "")
    }

    // MARK: Successful generation updates GenerationOutput to complete

    func testSuccessfulGenerationSetsStatusToComplete() async throws {
        let project = makeProject(name: "My Novel")
        let pack = makePack(name: "Pack A")
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "\(pack.name) — \(project.name)",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            modelName: "",
            sourcePromptPackID: pack.id,
            sourcePromptPackName: pack.name,
            sourcePayloadJSON: frozenJSON,
            outputType: GenerationOutputType.story.rawValue
        )

        let mock = MockGenerationService()
        mock.stubbedResult = .success(makeSuccessResponse(
            generatedText: "The fog rolled in.",
            title: "Fog Night",
            modelName: "gpt-4o"
        ))

        let response = try await mock.generate(
            project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium
        )

        gen.outputText = response.generatedText
        gen.modelName = response.modelName
        gen.title = response.title ?? "\(pack.name) — \(project.name)"
        gen.status = GenerationStatus.complete.rawValue

        XCTAssertEqual(gen.status, GenerationStatus.complete.rawValue)
        XCTAssertEqual(gen.outputText, "The fog rolled in.")
        XCTAssertEqual(gen.modelName, "gpt-4o")
        XCTAssertEqual(gen.title, "Fog Night")
    }

    // MARK: Failed generation updates GenerationOutput to failed

    func testFailedGenerationSetsStatusToFailed() async {
        let project = makeProject()
        let pack = makePack()
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "\(pack.name) — \(project.name)",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            modelName: "",
            sourcePromptPackID: pack.id,
            sourcePromptPackName: pack.name,
            sourcePayloadJSON: frozenJSON,
            outputType: GenerationOutputType.story.rawValue
        )

        let mock = MockGenerationService()
        mock.stubbedResult = .failure(
            GenerationServiceError.serverError(statusCode: 500, message: "Internal server error")
        )

        do {
            _ = try await mock.generate(project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium)
            XCTFail("Expected error to be thrown")
        } catch let serviceError as GenerationServiceError {
            gen.status = GenerationStatus.failed.rawValue
            gen.notes = serviceError.errorDescription ?? serviceError.localizedDescription

            // Verify the error description is human-readable and includes status code.
            let desc = serviceError.errorDescription ?? ""
            XCTAssertTrue(desc.contains("500"),
                          "Error description must include the HTTP status code: \(desc)")
            XCTAssertTrue(desc.contains("Server returned status"),
                          "Error description must follow the expected format: \(desc)")
        } catch {
            XCTFail("Expected GenerationServiceError, got: \(error)")
        }

        XCTAssertEqual(gen.status, GenerationStatus.failed.rawValue)
        XCTAssertNotNil(gen.notes)
    }

    // MARK: sourcePayloadJSON preserved on success

    func testSourcePayloadJSONPreservedOnSuccess() async throws {
        let project = makeProject()
        let pack = makePack()
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "Test",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            sourcePayloadJSON: frozenJSON
        )

        let mock = MockGenerationService()
        mock.stubbedResult = .success(makeSuccessResponse())

        let response = try await mock.generate(project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium)

        gen.outputText = response.generatedText
        gen.status = GenerationStatus.complete.rawValue
        // sourcePayloadJSON must NOT be overwritten.

        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON,
                       "sourcePayloadJSON must be unchanged after successful generation")
        XCTAssertTrue(gen.sourcePayloadJSON.contains("cathedralos.story_packet"),
                      "Preserved JSON must contain the schema identifier")
    }

    // MARK: sourcePayloadJSON preserved on failure

    func testSourcePayloadJSONPreservedOnFailure() async {
        let project = makeProject()
        let pack = makePack()
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "Test",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            sourcePayloadJSON: frozenJSON
        )

        let mock = MockGenerationService()
        mock.stubbedResult = .failure(
            GenerationServiceError.networkError(NSError(domain: "net", code: -1))
        )

        do {
            _ = try await mock.generate(project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium)
            XCTFail("Expected error")
        } catch {
            gen.status = GenerationStatus.failed.rawValue
            gen.notes = error.localizedDescription
            // sourcePayloadJSON must NOT be overwritten.
        }

        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON,
                       "sourcePayloadJSON must be unchanged after failed generation")
    }

    // MARK: Missing endpoint config surfaces a clear error

    func testMissingEndpointConfigThrowsEndpointNotConfigured() async {
        // StoryGenerationService.generate() reads GenerationServiceConfiguration.endpointURL.
        // In tests Bundle.main has no GenerationEndpointURL key, so it returns nil.
        let service = StoryGenerationService()
        let project = makeProject()
        let pack = makePack()

        do {
            _ = try await service.generate(project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium)
            XCTFail("Expected endpointNotConfigured error")
        } catch GenerationServiceError.endpointNotConfigured {
            // Pass — correct error surfaced.
        } catch {
            XCTFail("Expected endpointNotConfigured, got: \(error)")
        }
    }

    func testEndpointNotConfiguredErrorHasHumanReadableDescription() {
        let error = GenerationServiceError.endpointNotConfigured
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty, "Error description must not be empty")
        XCTAssertTrue(
            desc.localizedStandardContains("GenerationEndpointURL")
            || desc.localizedStandardContains("endpoint")
            || desc.localizedStandardContains("configured"),
            "Error description must mention the configuration key or 'configured': \(desc)"
        )
    }

    // MARK: No API key in request

    func testGenerationRequestHasNoAPIKeyProperty() {
        // Structural check: GenerationRequest must not expose any API-key field.
        let project = makeProject()
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)

        let request = GenerationRequest(
            schema: StoryGenerationService.requestSchema,
            version: StoryGenerationService.requestVersion,
            projectID: project.id.uuidString,
            projectName: project.name,
            promptPackID: pack.id.uuidString,
            promptPackName: pack.name,
            sourcePayload: payload,
            readingLevel: "",
            contentRating: "",
            audienceNotes: "",
            requestedOutputType: GenerationOutputType.story.rawValue
        )

        // Encode and inspect: no secret-carrying key must appear.
        guard
            let data = try? JSONEncoder().encode(request),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            XCTFail("Failed to encode GenerationRequest")
            return
        }

        let forbiddenKeys = ["apiKey", "api_key", "openaiKey", "openai_key",
                             "authorization", "bearerToken", "secret", "token"]
        for key in forbiddenKeys {
            XCTAssertNil(obj[key], "Forbidden key '\(key)' found in GenerationRequest JSON")
        }
    }

    // MARK: Mock receives correct arguments

    func testMockReceivesProjectAndPack() async throws {
        let project = makeProject(name: "Received Project")
        let pack = makePack(name: "Received Pack")

        let mock = MockGenerationService()
        mock.stubbedResult = .success(makeSuccessResponse())

        _ = try await mock.generate(project: project, pack: pack, requestedOutputType: .scene, lengthMode: .medium)

        XCTAssertEqual(mock.callCount, 1)
        XCTAssertEqual(mock.lastProject?.name, "Received Project")
        XCTAssertEqual(mock.lastPack?.name, "Received Pack")
        XCTAssertEqual(mock.lastOutputType, .scene)
        XCTAssertEqual(mock.lastLengthMode, .medium)
    }
}


final class OutlineSuggestionAuthContractTests: XCTestCase {
    func testSupabaseGatewayExpiredJWTTriggersRefresh() {
        let response = HTTPURLResponse(
            url: URL(string: "https://example.invalid")!,
            statusCode: 401,
            httpVersion: nil,
            headerFields: nil
        )!

        XCTAssertTrue(OutlineSuggestionAuthContractTests.expired(
            #"{\"code\":\"bad_jwt\",\"message\":\"token is expired\"}"#
        , response: response))
        XCTAssertTrue(OutlineSuggestionAuthContractTests.expired(
            #"{\"error\":\"token has invalid claims: token is expired\"}"#
        , response: response))
        XCTAssertFalse(OutlineSuggestionAuthContractTests.expired(
            #"{\"error\":\"permission denied\"}"#
        , response: response))
    }

    private static let edgeInvalidTokenBody = #"{"errorCode":"not_authenticated","message":"Invalid token"}"#

    func testOutlineEdgeInvalidTokenTriggersRefreshOnlyFor401() {
        let url = URL(string: "https://example.invalid")!
        let unauthorized = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil)!
        let forbidden = HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil, headerFields: nil)!
        XCTAssertTrue(Self.expired(Self.edgeInvalidTokenBody, response: unauthorized))
        XCTAssertFalse(Self.expired(Self.edgeInvalidTokenBody, response: forbidden))
        XCTAssertFalse(Self.expired(
            #"{"errorCode":"not_authenticated","message":"Missing authorization header"}"#,
            response: unauthorized
        ))
        XCTAssertFalse(Self.expired(
            #"{"errorCode":"provider_error","message":"Invalid token"}"#,
            response: unauthorized
        ))
    }

    private final class RefreshAuthService: AuthService {
        let authState = AuthState.signedIn(AuthUser(id: "test-user", email: nil))
        var currentAccessToken: String? = "expired-token"
        private(set) var refreshCount = 0
        var rejectRefresh = false

        func checkSession() async {}
        func signOut() async throws {}
        func refreshSession() async throws {
            refreshCount += 1
            if rejectRefresh { throw AuthServiceError.sessionExpired }
            currentAccessToken = "refreshed-token"
        }
    }

    private final class RetryURLProtocol: URLProtocol {
        static var captured: [URLRequest] = []
        static var responses: [(Int, String)] = []

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            Self.captured.append(request)
            let (status, body) = Self.responses.isEmpty ? (500, "{}") : Self.responses.removeFirst()
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    private func makeRetryFixture(
        responses: [(Int, String)]
    ) -> (URLRequest, URLSession, RefreshAuthService, AuthSessionResolver) {
        RetryURLProtocol.captured = []
        RetryURLProtocol.responses = responses
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RetryURLProtocol.self]
        let auth = RefreshAuthService()
        var request = URLRequest(url: URL(string: "https://example.invalid/functions/v1/outline-from-recipe?run_id=original-run")!)
        request.httpMethod = "GET"
        request.setValue("Bearer expired-token", forHTTPHeaderField: "Authorization")
        request.setValue("anon-key", forHTTPHeaderField: "apikey")
        return (request, URLSession(configuration: config), auth, AuthSessionResolver(authService: auth))
    }

    func testOutlineStatusRefreshesAndRetrievesSameCompletedRun() async throws {
        let completed = #"{"runID":"original-run","status":"completed"}"#
        let (request, session, auth, resolver) = makeRetryFixture(responses: [
            (401, Self.edgeInvalidTokenBody), (200, completed)
        ])
        defer { session.invalidateAndCancel() }

        let (data, response) = try await resolver.retryOnceAfterExpiredJWT(request: request, session: session)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        XCTAssertEqual(String(data: data, encoding: .utf8), completed)
        XCTAssertEqual(auth.refreshCount, 1)
        XCTAssertEqual(RetryURLProtocol.captured.count, 2)
        XCTAssertEqual(RetryURLProtocol.captured.map { $0.url }, [request.url, request.url])
        XCTAssertEqual(RetryURLProtocol.captured.map { $0.httpMethod }, ["GET", "GET"])
        XCTAssertEqual(RetryURLProtocol.captured.map { $0.value(forHTTPHeaderField: "Authorization") },
                       ["Bearer expired-token", "Bearer refreshed-token"])
        XCTAssertEqual(RetryURLProtocol.captured.map { $0.value(forHTTPHeaderField: "apikey") }, ["anon-key", "anon-key"])
        XCTAssertEqual(resolver.diagnosticsSnapshot().lastRefreshSucceeded, true)
    }

    func testOutlineStatusStopsAfterOneRefreshIfTokenStillRejected() async throws {
        let (request, session, auth, resolver) = makeRetryFixture(responses: [
            (401, Self.edgeInvalidTokenBody), (401, Self.edgeInvalidTokenBody)
        ])
        defer { session.invalidateAndCancel() }

        do {
            _ = try await resolver.retryOnceAfterExpiredJWT(request: request, session: session)
            XCTFail("Expected sessionExpired after the bounded retry")
        } catch {
            XCTAssertTrue(AuthSessionResolver.isSessionExpiredError(error))
        }
        XCTAssertEqual(auth.refreshCount, 1)
        XCTAssertEqual(RetryURLProtocol.captured.count, 2)
        XCTAssertEqual(resolver.diagnosticsSnapshot().lastRefreshSucceeded, false)
    }

    func testOutlineStatusDoesNotRetryWhenRefreshFails() async throws {
        let (request, session, auth, resolver) = makeRetryFixture(responses: [
            (401, Self.edgeInvalidTokenBody)
        ])
        defer { session.invalidateAndCancel() }
        auth.rejectRefresh = true

        do {
            _ = try await resolver.retryOnceAfterExpiredJWT(request: request, session: session)
            XCTFail("Expected sessionExpired when refresh is rejected")
        } catch {
            XCTAssertTrue(AuthSessionResolver.isSessionExpiredError(error))
        }
        XCTAssertEqual(auth.refreshCount, 1)
        XCTAssertEqual(RetryURLProtocol.captured.count, 1)
        XCTAssertEqual(resolver.diagnosticsSnapshot().lastRefreshSucceeded, false)
    }

    func testUnrelated401DoesNotRefreshOrReplay() async throws {
        let (request, session, auth, resolver) = makeRetryFixture(responses: [
            (401, #"{"errorCode":"not_authenticated","message":"Missing authorization header"}"#)
        ])
        defer { session.invalidateAndCancel() }

        let (_, response) = try await resolver.retryOnceAfterExpiredJWT(request: request, session: session)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 401)
        XCTAssertEqual(auth.refreshCount, 0)
        XCTAssertEqual(RetryURLProtocol.captured.count, 1)
    }

    private static func expired(_ body: String, response: HTTPURLResponse) -> Bool {
        AuthSessionResolver.isExpiredJWTResponse(data: Data(body.utf8), response: response)
    }
}

final class OutlineSuggestionTransportContractTests: XCTestCase {
    func testCancellationAndTransientTransportErrorsReconnect() {
        XCTAssertTrue(OutlineSuggestionService.isReconnectable(.cancelled))
        XCTAssertTrue(OutlineSuggestionService.isReconnectable(.networkError("offline")))
        XCTAssertTrue(OutlineSuggestionService.isReconnectable(.serverError(statusCode: 503)))
        XCTAssertTrue(OutlineSuggestionService.isReconnectable(.rateLimited))
    }

    func testAuthoritativeFailuresDoNotReconnectForever() {
        XCTAssertFalse(OutlineSuggestionService.isReconnectable(.providerError))
        XCTAssertFalse(OutlineSuggestionService.isReconnectable(.invalidResponse("bad payload")))
        XCTAssertFalse(OutlineSuggestionService.isReconnectable(.serverError(statusCode: 400)))
        XCTAssertFalse(OutlineSuggestionService.isReconnectable(.insufficientCredits(needed: 4, available: 2, message: "no")))
        // PR 2 review: recipe-integrity failures are permanent. The recipe
        // references deleted/missing material; re-running makeRequest with
        // the same recipe produces the same failure. Coordinator must NOT
        // reconnect; user must edit the recipe.
        XCTAssertFalse(OutlineSuggestionService.isReconnectable(.recipeIntegrityMissing(missingIDs: [])))
    }
}

final class OutlineSuggestionErrorContractTests: XCTestCase {
    func testInsufficientCreditsIsDistinctFromProviderFailure() {
        let error = OutlineSuggestionService.errorForFailedJob(
            errorCode: "insufficient_credits",
            message: "Billable LLM call requires ~8.00 credits; you have 6.00."
        )
        XCTAssertTrue(error.localizedDescription.contains("Insufficient credits"))
        XCTAssertFalse(error.localizedDescription.contains("AI suggestion failed"))
    }

    func testProviderFailureRemainsProviderError() {
        let error = OutlineSuggestionService.errorForFailedJob(errorCode: "provider_error", message: "OpenAI timeout")
        XCTAssertEqual(error.localizedDescription, "OpenAI timeout")
    }

    func testGenericJobFailureRemainsServerError() {
        let error = OutlineSuggestionService.errorForFailedJob(errorCode: "server_error", message: "database failure")
        XCTAssertTrue(error.localizedDescription.contains("Server error 500."))
        XCTAssertTrue(error.localizedDescription.contains("database failure"))
    }

    func testCompletedJobHasNoFailureMapping() {
        let error = OutlineSuggestionService.errorForFailedJob(errorCode: nil, message: nil)
        XCTAssertTrue(error.localizedDescription.contains("Server error 500."))
        XCTAssertTrue(error.localizedDescription.contains("The suggestion job failed."))
    }

    func testTerminalFailureMappingsPreserveAuthoritativeBillingMessages() {
        let settled = "The outline planner stopped before completion. 2.00 credits were already settled for completed stages; no duplicate charge will be created. Retry after reviewing the run."
        let unsupported = OutlineSuggestionService.errorForFailedJob(
            errorCode: "unsupported_model_configuration", message: settled
        )
        XCTAssertTrue(unsupported.localizedDescription.contains("2.00 credits were already settled"))
        XCTAssertFalse(unsupported.localizedDescription.contains("No credits were charged"))

        let billing = OutlineSuggestionService.errorForFailedJob(
            errorCode: "provider_billing_unavailable", message: settled
        )
        XCTAssertTrue(billing.localizedDescription.contains("2.00 credits were already settled"))
        XCTAssertFalse(billing.localizedDescription.contains("No credits were charged"))

        let zero = "The outline planner stopped before completion. No settled customer charge is recorded for this run; retry the request."
        XCTAssertEqual(
            OutlineSuggestionService.errorForFailedJob(errorCode: "provider_outage", message: zero).localizedDescription,
            zero
        )

        let unresolved = "The outline planner stopped before completion. Billing reconciliation is unresolved; any settled stages were preserved. Review the run before retrying."
        XCTAssertTrue(OutlineSuggestionService.errorForFailedJob(errorCode: "worker_attempts_exhausted", message: unresolved).localizedDescription.contains("Billing reconciliation is unresolved"))
        XCTAssertTrue(OutlineSuggestionService.errorForFailedJob(errorCode: "worker_lifetime_exceeded", message: settled).localizedDescription.contains("2.00 credits were already settled"))
        XCTAssertTrue(OutlineSuggestionService.errorForFailedJob(errorCode: "worker_no_progress", message: settled).localizedDescription.contains("2.00 credits were already settled"))
    }

    func testProviderRequestErrorsDoNotPresentAsModelSelectionFailures() {
        let error = OutlineSuggestionService.errorForFailedJob(
            errorCode: "provider_request_invalid",
            message: "StoryDonkey encountered an internal generation request error. No settled customer charge is recorded for this run."
        )
        XCTAssertTrue(error.localizedDescription.contains("internal generation request error"))
        XCTAssertFalse(error.localizedDescription.contains("Choose another model"))

        let auth = OutlineSuggestionService.errorForFailedJob(
            errorCode: "provider_authentication_failed",
            message: "The AI provider rejected the generation request authentication."
        )
        XCTAssertTrue(auth.localizedDescription.contains("authentication"))

        let unavailable = OutlineSuggestionService.errorForFailedJob(
            errorCode: "model_unavailable",
            message: "The selected AI model is currently unavailable."
        )
        XCTAssertTrue(unavailable.localizedDescription.contains("currently unavailable"))
    }

    func testMissingTerminalMessageUsesConservativeFallback() {
        let description = OutlineSuggestionService.errorForFailedJob(
            errorCode: "provider_billing_unavailable", message: nil
        ).localizedDescription
        XCTAssertTrue(description.contains("Billing status is unavailable"))
        XCTAssertFalse(description.contains("No credits were charged"))
    }
}

// MARK: - Accept All terminal contract

final class AcceptAllContractTests: XCTestCase {
    func testFailedSnapshotCommitWithAllSectionsDoneIsNotSuccess() {
        let result = AcceptOutlineSectionsResult(
            runID: "run-1",
            status: "failed",
            sectionsTotal: 6,
            sectionsDone: 6,
            sectionsFailed: 0,
            error: "snapshot update failed"
        )

        XCTAssertFalse(result.isSuccessful)
        XCTAssertEqual(result.error, "snapshot update failed")
    }

    func testCompletedAcceptIsSuccessfulOnlyAfterSnapshotCommit() {
        let result = AcceptOutlineSectionsResult(
            runID: "run-2",
            status: "completed",
            sectionsTotal: 6,
            sectionsDone: 6,
            sectionsFailed: 0,
            error: nil
        )

        XCTAssertTrue(result.isSuccessful)
    }

    func testPartialAcceptFailureIsNotSuccess() {
        let result = AcceptOutlineSectionsResult(
            runID: "run-3",
            status: "failed",
            sectionsTotal: 6,
            sectionsDone: 5,
            sectionsFailed: 1,
            error: "one section failed"
        )

        XCTAssertFalse(result.isSuccessful)
    }
}

// MARK: - Durable Accept All lifecycle metadata

@MainActor
final class AcceptAllLifecycleMetadataTests: XCTestCase {
    func testPersistedAcceptRunMetadataRoundTripsAllLifecycleFields() throws {
        let metadata = DataDurabilityCoordinator.AcceptRunMetadata(
            runID: "e3192eb6-f9bf-470c-b8d9-a729cdb28585",
            projectID: UUID(),
            projectLineageID: UUID(),
            outlineID: UUID(),
            status: "running",
            sectionsTotal: 6,
            sectionsDone: 4,
            sectionsFailed: 0,
            error: nil
        )

        let encoded = try JSONEncoder().encode(metadata)
        let decoded = try JSONDecoder().decode(
            DataDurabilityCoordinator.AcceptRunMetadata.self,
            from: encoded
        )

        XCTAssertEqual(decoded, metadata)
        XCTAssertEqual(decoded.status, "running")
        XCTAssertEqual(decoded.sectionsDone, 4)
    }

    func testPendingAcceptMetadataIsActiveAndTerminalStatesAreNot() {
        let metadata = DataDurabilityCoordinator.AcceptRunMetadata(
            runID: "run-pending",
            projectID: UUID(),
            projectLineageID: UUID(),
            outlineID: UUID(),
            status: "pending",
            sectionsTotal: 45,
            sectionsDone: 2,
            sectionsFailed: 0,
            error: nil
        )

        XCTAssertEqual(metadata.typedStatus, .pending)
        XCTAssertTrue(metadata.isActive)
        XCTAssertFalse(metadata.isTerminal)

        var completed = metadata
        completed.status = "completed"
        XCTAssertFalse(completed.isActive)
        XCTAssertTrue(completed.isTerminal)
    }

    func testFailedAcceptMetadataRetainsServerErrorForSurface() throws {
        let metadata = DataDurabilityCoordinator.AcceptRunMetadata(
            runID: "run-failed",
            projectID: UUID(),
            projectLineageID: UUID(),
            outlineID: UUID(),
            status: "failed",
            sectionsTotal: 6,
            sectionsDone: 6,
            sectionsFailed: 0,
            error: "Could not update project snapshot"
        )

        let decoded = try JSONDecoder().decode(
            DataDurabilityCoordinator.AcceptRunMetadata.self,
            from: JSONEncoder().encode(metadata)
        )

        XCTAssertEqual(decoded.status, "failed")
        XCTAssertEqual(decoded.error, "Could not update project snapshot")
    }
}
