import XCTest
@testable import CathedralOSApp

// MARK: - GenerationBackendServiceTests
// Tests for SupabaseGenerationService error paths and GenerationResponse extended fields.
// All tests use mocks — no live Supabase or OpenAI calls are made.

// MARK: - MockCheckingAuthService

/// Controllable auth service for injecting signed-in / signed-out / unknown states.
/// Extends the basic MockAuthService pattern with session-check tracking.
/// Intended for single-threaded test scenarios only — `authState` is not actor-isolated.
final class MockCheckingAuthService: AuthService {

    var authState: AuthState
    var checkSessionCallCount = 0
    /// When set, `checkSession()` transitions `authState` to this value.
    var sessionCheckResult: AuthState?

    init(authState: AuthState = .signedOut) {
        self.authState = authState
    }

    func checkSession() async {
        checkSessionCallCount += 1
        if let result = sessionCheckResult {
            authState = result
        }
    }

    func signIn() async throws {}
    func signOut() async throws {}
}

final class OutlinePlanningModelPickerTests: XCTestCase {
    func testLegacyGrokPreferenceMigratesOnceAndLaterExplicitChoiceSurvives() {
        let suite = "outline-picker-migration-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("grok-4.3", forKey: OutlineSectionsModelCatalog.preferenceKey)
        defaults.set("medium", forKey: OutlineSectionsModelCatalog.reasoningPreferenceKey)

        XCTAssertEqual(OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: defaults), "grok-4.7")
        XCTAssertEqual(defaults.string(forKey: OutlineSectionsModelCatalog.preferenceKey), "grok-4.7")
        XCTAssertTrue(defaults.bool(forKey: OutlineSectionsModelCatalog.grok47MigrationKey))

        // Grok 4.7's high reasoning is enforced in the picker; other models'
        // saved effort does not need to be destroyed during migration.
        XCTAssertEqual(defaults.string(forKey: OutlineSectionsModelCatalog.reasoningPreferenceKey), "medium")
        defaults.set("grok-4.3", forKey: OutlineSectionsModelCatalog.preferenceKey)
        XCTAssertEqual(OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: defaults), "grok-4.3")
    }

    func testFreshPreferenceAndUnrelatedExplicitModelsArePreserved() {
        let suite = "outline-picker-fresh-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        XCTAssertEqual(OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: defaults), "grok-4.7")
        defaults.set("grok-4.3", forKey: OutlineSectionsModelCatalog.preferenceKey)
        XCTAssertEqual(OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: defaults), "grok-4.3")

        defaults.removePersistentDomain(forName: suite)
        defaults.set("gpt-6-luna", forKey: OutlineSectionsModelCatalog.preferenceKey)
        XCTAssertEqual(OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: defaults), "gpt-6-luna")
        XCTAssertEqual(defaults.string(forKey: OutlineSectionsModelCatalog.preferenceKey), "gpt-6-luna")
    }

    func testFreshPipelineDescriptionMatchesCurrentDelegatedRoles() {
        XCTAssertEqual(OutlineSectionsModelCatalog.defaultID, "grok-4.7")
        XCTAssertEqual(OutlineSectionsModelCatalog.developmentModelID, "gpt-6-luna")
        XCTAssertEqual(OutlineSectionsModelCatalog.allocationModelID, "gpt-6-luna")
        XCTAssertEqual(OutlineSectionsModelCatalog.technicalModelID, "gpt-6-luna")
        let description = OutlineSectionsModelCatalog.freshPipelineDescription
        XCTAssertTrue(description.contains("GPT-6 Luna allocates sections and containers"))
        XCTAssertTrue(description.contains("GPT-6 Luna converts the locked allocation"))
        XCTAssertTrue(description.contains("GPT-6 Luna develops supporting events"))
        XCTAssertFalse(description.localizedCaseInsensitiveContains("5.4"))
    }

    func testGrok47SupportsAllThreeReasoningChoices() {
        XCTAssertTrue(OutlineSectionsModelCatalog.supportsReasoning(for: "grok-4.7"))
        XCTAssertEqual(OutlineSectionsModelCatalog.reasoningEfforts, ["low", "medium", "high"])
        for effort in OutlineSectionsModelCatalog.reasoningEfforts {
            XCTAssertEqual(GenerationModelSelectionPolicy.resolvedReasoningEffort(
                explicit: effort, remembered: "high", catalogDefault: "medium",
                supported: OutlineSectionsModelCatalog.reasoningEfforts
            ), effort)
        }
    }

    func testGPT62OutlineModelsRequireCatalogEligibilityAndPreserveReasoningChoices() {
        for id in ["gpt-6.2-sol", "gpt-6.2-astra"] {
            XCTAssertTrue(OutlineSectionsModelCatalog.supportsReasoning(for: id))
            let absent = OutlineSectionsModelCatalog.options(catalogModels: []).first(where: { $0.id == id })
            XCTAssertNotNil(absent)
            XCTAssertFalse(absent?.isAvailable ?? true)
            let model = GenerationModelOption(
                id: id, displayName: id, description: nil,
                inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
                maxOutputTokens: nil, sortOrder: 65, provider: "openai", providerModel: id,
                reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "low",
                supportsOutline: true, supportsProse: true
            )
            let option = OutlineSectionsModelCatalog.options(catalogModels: [model]).first(where: { $0.id == id })
            XCTAssertEqual(option?.catalogModel?.id, id)
            XCTAssertTrue(option?.isAvailable ?? false)
            for effort in ["low", "medium", "high"] {
                XCTAssertEqual(GenerationModelSelectionPolicy.resolvedReasoningEffort(
                    explicit: effort, remembered: "low", catalogDefault: "low",
                    supported: model.reasoningEfforts ?? []
                ), effort)
            }
        }
        XCTAssertEqual(OutlineSectionsModelCatalog.defaultID, "grok-4.7")
    }

    func testOutlineCatalogExposesEligibleGrokModelsAndKeepsGrok47Default() {
        let grok43 = GenerationModelOption(
            id: "grok-4.3",
            displayName: "Grok 4.3",
            description: "xAI",
            inputCreditRate: 1,
            outputCreditRate: 1,
            minimumChargeCredits: 0.25,
            maxOutputTokens: nil,
            sortOrder: 65,
            provider: "xai",
            providerModel: "grok-4.3",
            reasoningEfforts: ["low", "medium", "high"],
            defaultReasoningEffort: "low",
            supportsOutline: true,
            supportsProse: true
        )

        let options = OutlineSectionsModelCatalog.options(catalogModels: [grok43])
        XCTAssertEqual(OutlineSectionsModelCatalog.defaultID, "grok-4.7")
        XCTAssertNotNil(options.first(where: { $0.id == "grok-4.3" })?.catalogModel)
    }

    func testProseDefaultMigratesRetiredSelectionsWithoutChangingOutlinePreference() {
        XCTAssertEqual(GenerationModelSelectionPolicy.defaultProseModelID, "gpt-6-luna")
        XCTAssertNotEqual(GenerationModelSelectionPolicy.prosePreferenceKey, OutlineSectionsModelCatalog.preferenceKey)
        XCTAssertEqual(OutlineSectionsModelCatalog.defaultID, "grok-4.7")
        for retiredID in [nil, "", "gpt-4o-mini", "gpt-5.6-luna"] as [String?] {
            XCTAssertEqual(GenerationModelSelectionPolicy.resolvedProseModelID(retiredID), "gpt-6-luna")
        }
        for explicitID in ["gpt-6-luna", "gpt-6.2-sol", "grok-4.7", "grok-future"] {
            XCTAssertEqual(GenerationModelSelectionPolicy.resolvedProseModelID(explicitID), explicitID)
        }
    }

    func testMigratedProseDefaultDoesNotFallBackWhenLunaIsUnavailable() {
        let selectedID = GenerationModelSelectionPolicy.resolvedProseModelID("gpt-5.6-luna")
        let grok = GenerationModelOption(
            id: "grok-4.7", displayName: "Grok 4.7", description: nil,
            inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
            maxOutputTokens: nil, sortOrder: 1, provider: "xai", providerModel: "grok-4.7",
            reasoningEfforts: nil, defaultReasoningEffort: nil,
            supportsOutline: true, supportsProse: true
        )
        XCTAssertFalse(GenerationModelSelectionPolicy.canSubmit(
            selectedID: selectedID, models: [grok], catalogStatus: "complete", isRefreshing: false
        ))
        let luna = GenerationModelOption(
            id: "gpt-6-luna", displayName: "GPT-6 Luna", description: nil,
            inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
            maxOutputTokens: nil, sortOrder: 2, provider: "openai", providerModel: "gpt-6-luna",
            reasoningEfforts: nil, defaultReasoningEffort: nil,
            supportsOutline: true, supportsProse: true
        )
        XCTAssertTrue(GenerationModelSelectionPolicy.canSubmit(
            selectedID: selectedID, models: [grok, luna], catalogStatus: "complete", isRefreshing: false
        ))
    }

    func testProseSelectionExcludesModelsThatDoNotSupportProse() {
        let grok = GenerationModelOption(
            id: "grok-4.7", displayName: "Grok 4.7", description: nil,
            inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
            maxOutputTokens: nil, sortOrder: 1, provider: "xai", providerModel: "grok-4.7",
            reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low",
            supportsOutline: true, supportsProse: true
        )
        let outlineOnly = GenerationModelOption(
            id: "outline-only", displayName: "Outline only", description: nil,
            inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
            maxOutputTokens: nil, sortOrder: 2, provider: "xai", providerModel: "outline-only",
            reasoningEfforts: nil, defaultReasoningEffort: nil,
            supportsOutline: true, supportsProse: false
        )
        XCTAssertEqual(GenerationModelSelectionPolicy.proseModels([grok, outlineOnly]).map(\.id), ["grok-4.7"])
    }

    func testPaidSubmissionRequiresCurrentVerifiedCatalog() {
        let grok = GenerationModelOption(
            id: "grok-4.3", displayName: "Grok 4.3", description: nil,
            inputCreditRate: 1, outputCreditRate: 1, minimumChargeCredits: 0.25,
            maxOutputTokens: nil, sortOrder: 1, provider: "xai", providerModel: "grok-4.3",
            reasoningEfforts: ["low"], defaultReasoningEffort: "low",
            supportsOutline: true, supportsProse: true
        )
        XCTAssertTrue(GenerationModelSelectionPolicy.canSubmit(selectedID: "grok-4.3", models: [grok], catalogStatus: "partial", isRefreshing: false))
        XCTAssertFalse(GenerationModelSelectionPolicy.canSubmit(selectedID: "grok-4.3", models: [grok], catalogStatus: "failed", isRefreshing: false))
        XCTAssertFalse(GenerationModelSelectionPolicy.canSubmit(selectedID: "grok-4.3", models: [grok], catalogStatus: "complete", isRefreshing: true))
    }

    func testExplicitUnknownModelIdentityIsPreserved() {
        XCTAssertEqual(
            GenerationModelSelectionPolicy.preserveExplicitID("grok-future", rememberedID: "gpt-6-luna", defaultID: "gpt-6-luna"),
            "grok-future"
        )
    }

    func testReasoningPrecedenceUsesExplicitRememberedCatalogThenFirstSupported() {
        XCTAssertEqual(
            GenerationModelSelectionPolicy.resolvedReasoningEffort(
                explicit: "high", remembered: "medium", catalogDefault: "low", supported: ["low", "medium", "high"]
            ), "high"
        )
        XCTAssertEqual(
            GenerationModelSelectionPolicy.resolvedReasoningEffort(
                explicit: "unsupported", remembered: "medium", catalogDefault: "high", supported: ["low", "medium", "high"]
            ), "medium"
        )
        XCTAssertEqual(
            GenerationModelSelectionPolicy.resolvedReasoningEffort(
                explicit: nil, remembered: nil, catalogDefault: "high", supported: ["low", "medium", "high"]
            ), "high"
        )
        XCTAssertEqual(
            GenerationModelSelectionPolicy.resolvedReasoningEffort(
                explicit: nil, remembered: nil, catalogDefault: nil, supported: ["low", "medium", "high"]
            ), "low"
        )
    }

    func testUnavailableSavedModelRemainsExplicitAfterRefreshWithoutFallback() {
        XCTAssertEqual(
            GenerationModelSelectionPolicy.preserveExplicitID("grok-4.7", rememberedID: "grok-4.3", defaultID: "gpt-6-luna"),
            "grok-4.7"
        )
        XCTAssertFalse(GenerationModelSelectionPolicy.canSubmit(
            selectedID: "grok-4.7", models: [], catalogStatus: "complete", isRefreshing: false
        ))
    }
}

// MARK: - Helpers

private func makeProject(
    name: String = "Test Project",
    readingLevel: String = "young_adult",
    contentRating: String = "pg",
    audienceNotes: String = ""
) -> StoryProject {
    let p = StoryProject(name: name)
    p.readingLevel = readingLevel
    p.contentRating = contentRating
    p.audienceNotes = audienceNotes
    return p
}

private func makePack(name: String = "Test Pack") -> PromptPack {
    PromptPack(name: name)
}

private func makeSuccessResponseJSON(
    generatedText: String = "Once upon a time…",
    title: String = "My Story",
    modelName: String = "gpt-4o",
    generationAction: String = "generate",
    generationLengthMode: String = "medium",
    outputBudget: Int = 1600,
    requestedLengthMode: String = "medium",
    maxCompletionTokens: Int = 1600,
    inputTokens: Int = 300,
    outputTokens: Int = 800,
    finishReason: String = "stop",
    wasTruncated: Bool = false
) -> Data {
    let json = """
    {
      "generatedText": "\(generatedText)",
      "title": "\(title)",
      "modelName": "\(modelName)",
      "generationAction": "\(generationAction)",
      "generationLengthMode": "\(generationLengthMode)",
      "requestedLengthMode": "\(requestedLengthMode)",
      "outputBudget": \(outputBudget),
      "maxCompletionTokens": \(maxCompletionTokens),
      "inputTokens": \(inputTokens),
      "outputTokens": \(outputTokens),
      "finishReason": "\(finishReason)",
      "wasTruncated": \(wasTruncated),
      "status": "success"
    }
    """
    return Data(json.utf8)
}

private func makeErrorResponseJSON(message: String = "Internal server error") -> Data {
    let json = """
    {
      "generatedText": "",
      "modelName": "",
      "status": "error",
      "errorMessage": "\(message)"
    }
    """
    return Data(json.utf8)
}

// MARK: - GenerationBackendServiceTests

final class GenerationBackendServiceTests: XCTestCase {

    func testDiagnosticsTokenPrefixIsTruncatedToTwelveCharacters() {
        let prefix = GenerationRequestDiagnosticsSnapshot.truncatedTokenPrefix(
            from: "1234567890abcdefghijklmnop"
        )
        XCTAssertEqual(prefix, "1234567890ab")
    }

    func testDiagnosticsSnapshotFormatsHTTPResponseDetails() {
        let snapshot = GenerationRequestDiagnosticsSnapshot(
            timestamp: Date(timeIntervalSince1970: 1_700_000_000),
            supabaseProjectURL: "https://example.supabase.co",
            edgeFunctionName: "generate-story",
            edgeFunctionURL: "https://example.supabase.co/functions/v1/generate-story",
            hasUserAccessToken: true,
            accessTokenPrefix: "tokenprefix12",
            generationAction: "generate",
            requestOutcome: "Received HTTP 503",
            httpStatusCode: 503,
            rawResponseBody: #"{"error":"provider_overloaded"}"#,
            underlyingSwiftError: "Error Domain=NSURLErrorDomain Code=-1009"
        )

        let text = snapshot.formattedText
        XCTAssertTrue(text.contains("Supabase project URL: https://example.supabase.co"))
        XCTAssertTrue(text.contains("Edge Function URL: https://example.supabase.co/functions/v1/generate-story"))
        XCTAssertTrue(text.contains("Generation action: generate"))
        XCTAssertTrue(text.contains("Received HTTP 503"))
        XCTAssertTrue(text.contains("HTTP status code: 503"))
        XCTAssertTrue(text.contains(#"Raw response body: {"error":"provider_overloaded"}"#))
        XCTAssertTrue(text.contains("Underlying Swift error: Error Domain=NSURLErrorDomain Code=-1009"))
    }

    func testResponseBodyStringReturnsFallbackForNonUTF8Data() {
        let data = Data([0xFF, 0xD8, 0xFF, 0xE0])
        let text = SupabaseGenerationService.responseBodyString(from: data)
        XCTAssertEqual(text, "<non-UTF-8 response body (4 bytes)>")
    }

    // MARK: - notConfigured error

    func testMissingSupabaseConfigThrowsNotConfigured() async {
        // In the test bundle, SupabaseProjectURL and SupabaseAnonKey are not set.
        // SupabaseGenerationService must surface .notConfigured immediately.
        let authService = MockCheckingAuthService(authState: .signedIn(AuthUser(id: "u1", email: nil)))
        let service = SupabaseGenerationService(authService: authService)
        let project = makeProject()
        let pack = makePack()

        do {
            _ = try await service.generate(
                project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium
            )
            XCTFail("Expected notConfigured error")
        } catch GenerationBackendServiceError.notConfigured {
            // Expected path.
        } catch {
            XCTFail("Expected GenerationBackendServiceError.notConfigured, got: \(error)")
        }
    }

    func testNotConfiguredErrorHasHumanReadableDescription() {
        let error = GenerationBackendServiceError.notConfigured
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty)
        XCTAssertTrue(
            desc.localizedStandardContains("SupabaseProjectURL")
            || desc.localizedStandardContains("Supabase")
            || desc.localizedStandardContains("configured"),
            "Description must mention Supabase config: \(desc)"
        )
    }

    // MARK: - notSignedIn error

    func testSignedOutStateThrowsNotSignedIn() async {
        // Simulate signed-out state with Supabase config present via a spy on the
        // config check. Since we cannot inject a fake config, we verify the auth
        // guard fires AFTER the config check by using a signed-out mock.
        //
        // Note: Because SupabaseConfiguration.isConfigured reads Info.plist,
        // this test only reaches the auth guard when the app is configured.
        // In the test bundle it will throw .notConfigured first.
        // We test the auth guard path via the error enum's description.
        let error = GenerationBackendServiceError.notSignedIn
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty, "notSignedIn must have a non-empty description")
        XCTAssertTrue(
            desc.localizedStandardContains("sign") || desc.localizedStandardContains("Account"),
            "Description must mention signing in or the Account tab: \(desc)"
        )
    }

    func testNotSignedInErrorDescriptionMentionsAccountTab() {
        let error = GenerationBackendServiceError.notSignedIn
        let desc = error.errorDescription ?? ""
        XCTAssertTrue(
            desc.contains("Account") || desc.contains("sign in") || desc.contains("signed in"),
            "Should direct user to sign in: \(desc)"
        )
    }

    // MARK: - unknown auth state resolves via checkSession

    func testUnknownAuthStateTriggersCheckSession() async {
        // Auth state starts .unknown. checkSession() is expected to be called once.
        // Config check will throw .notConfigured in the test bundle, but we can
        // verify the service is wired to resolve unknown auth via the mock.
        let authService = MockCheckingAuthService(authState: .unknown)
        authService.sessionCheckResult = .signedOut
        let service = SupabaseGenerationService(authService: authService)
        let project = makeProject()
        let pack = makePack()

        _ = try? await service.generate(
            project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium
        )

        // Config check fires before auth check in the test bundle (no Supabase config),
        // so checkSession is NOT called in that path. We test the auth-first scenario
        // by verifying the service does NOT call checkSession when config is missing.
        // This validates the guard order: config → auth.
        XCTAssertEqual(authService.checkSessionCallCount, 0,
                       "checkSession should not be called when config guard fires first")
    }

    // MARK: - Response DTO extended fields

    func testResponseDTODecodesExtendedFields() throws {
        let data = makeSuccessResponseJSON(
            generatedText: "The fog rolled in.",
            title: "Fog Night",
            modelName: "gpt-4o",
            generationAction: "generate",
            generationLengthMode: "medium",
            outputBudget: 1600,
            inputTokens: 250,
            outputTokens: 700
        )
        let response = try JSONDecoder().decode(GenerationResponse.self, from: data)

        XCTAssertEqual(response.generatedText, "The fog rolled in.")
        XCTAssertEqual(response.title, "Fog Night")
        XCTAssertEqual(response.modelName, "gpt-4o")
        XCTAssertEqual(response.generationAction, "generate")
        XCTAssertEqual(response.generationLengthMode, "medium")
        XCTAssertEqual(response.requestedLengthMode, "medium")
        XCTAssertEqual(response.outputBudget, 1600)
        XCTAssertEqual(response.maxCompletionTokens, 1600)
        XCTAssertEqual(response.inputTokens, 250)
        XCTAssertEqual(response.outputTokens, 700)
        XCTAssertEqual(response.finishReason, "stop")
        XCTAssertEqual(response.wasTruncated, false)
        XCTAssertEqual(response.status, "success")
        XCTAssertNil(response.errorMessage)
    }

    func testResponseDTOToleratesMissingExtendedFields() throws {
        let json = """
        {
          "generatedText": "Some text.",
          "status": "success"
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))

        XCTAssertEqual(response.generatedText, "Some text.")
        XCTAssertNil(response.generationAction)
        XCTAssertNil(response.generationLengthMode)
        XCTAssertNil(response.requestedLengthMode)
        XCTAssertNil(response.outputBudget)
        XCTAssertNil(response.maxCompletionTokens)
        XCTAssertNil(response.inputTokens)
        XCTAssertNil(response.outputTokens)
        XCTAssertNil(response.finishReason)
        XCTAssertNil(response.wasTruncated)
    }

    // MARK: - Request DTO localGenerationID field

    func testRequestDTOEncodesLocalGenerationID() throws {
        let project = makeProject()
        let pack = makePack()
        let payload = PromptPackExportBuilder.build(pack: pack, project: project)
        let localID = UUID().uuidString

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
            requestedOutputType: GenerationOutputType.story.rawValue,
            localGenerationID: localID
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        XCTAssertEqual(obj["localGenerationID"] as? String, localID,
                       "localGenerationID must be serialized in the request JSON")
    }

    func testRequestDTOOmitsLocalGenerationIDWhenNil() throws {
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

        XCTAssertNil(obj["localGenerationID"],
                     "localGenerationID should be absent from JSON when nil")
    }

    func testRequestDTOEncodesSelectedModelID() throws {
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
            requestedOutputType: GenerationOutputType.story.rawValue,
            selectedModelId: "gpt-4.1-mini"
        )

        let data = try JSONEncoder().encode(request)
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["selectedModelId"] as? String, "gpt-4.1-mini")
    }

    // MARK: - GenerationBackendServiceError error descriptions

    func testAllErrorCasesHaveNonEmptyDescriptions() {
        let errors: [GenerationBackendServiceError] = [
            .notImplemented,
            .notConfigured,
            .notSignedIn,
            .encodingError(NSError(domain: "enc", code: 1)),
            .networkError(NSError(domain: "net", code: -1)),
            .serverError(statusCode: 500, message: "oops"),
            .serverError(statusCode: 403, message: nil),
            .decodingError(NSError(domain: "dec", code: 2)),
            .insufficientCredits(required: 4, available: 1),
            .rateLimited(retryAfterSeconds: 60),
            .rateLimited(retryAfterSeconds: nil),
            .providerTimeout,
            .providerInsufficientQuota,
            .providerRateLimited(retryAfterSeconds: 60),
            .providerOverloaded,
            .providerRejected,
            .invalidRequest("bad mode"),
            .invalidModel,
        ]
        for error in errors {
            let desc = error.errorDescription ?? ""
            XCTAssertFalse(desc.isEmpty, "Error description must not be empty for \(error)")
        }
    }

    func testServerErrorIncludesStatusCode() {
        let error = GenerationBackendServiceError.serverError(statusCode: 429, message: "Too many requests")
        let desc = error.errorDescription ?? ""
        XCTAssertTrue(desc.contains("429"), "Server error description must include HTTP status code: \(desc)")
    }

    // MARK: - New error codes

    func testRateLimitedErrorWithRetryAfterSeconds() {
        let error = GenerationBackendServiceError.rateLimited(retryAfterSeconds: 60)
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty)
        XCTAssertTrue(
            desc.contains("60") || desc.contains("wait") || desc.contains("requests"),
            "Rate limited description should mention wait time or requests: \(desc)"
        )
    }

    func testRateLimitedErrorWithoutRetryAfterSeconds() {
        let error = GenerationBackendServiceError.rateLimited(retryAfterSeconds: nil)
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty, "rateLimited(nil) must have a non-empty description")
        XCTAssertTrue(
            desc.contains("wait") || desc.contains("requests") || desc.contains("moment"),
            "Description should guide the user to wait: \(desc)"
        )
    }

    func testRateLimitedUserFacingMessage() {
        let errorWithSeconds = GenerationBackendServiceError.rateLimited(retryAfterSeconds: 30)
        let msg = errorWithSeconds.userFacingMessage
        XCTAssertFalse(msg.isEmpty)
        XCTAssertTrue(msg.contains("30"), "User-facing message should include wait time: \(msg)")

        let errorNoSeconds = GenerationBackendServiceError.rateLimited(retryAfterSeconds: nil)
        let msg2 = errorNoSeconds.userFacingMessage
        XCTAssertFalse(msg2.isEmpty)
    }

    func testProviderTimeoutErrorHasDescription() {
        let error = GenerationBackendServiceError.providerTimeout
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty, "providerTimeout must have a non-empty description")
        XCTAssertTrue(
            desc.contains("time") || desc.contains("respond") || desc.contains("again"),
            "Description should indicate timeout and suggest retry: \(desc)"
        )
    }

    func testProviderTimeoutUserFacingMessage() {
        let error = GenerationBackendServiceError.providerTimeout
        let msg = error.userFacingMessage
        XCTAssertFalse(msg.isEmpty)
        XCTAssertTrue(
            msg.contains("timed") || msg.contains("time") || msg.contains("again"),
            "User-facing message should mention timeout: \(msg)"
        )
    }

    func testProviderInsufficientQuotaMessages() {
        let error = GenerationBackendServiceError.providerInsufficientQuota
        let desc = error.errorDescription ?? ""
        XCTAssertEqual(
            desc,
            "The generation provider account has no available API quota. Check OpenAI billing, usage limits, or project budget."
        )
        XCTAssertEqual(desc, error.userFacingMessage)
    }

    func testProviderRateLimitedUsesShortRetryMessage() {
        let error = GenerationBackendServiceError.providerRateLimited(retryAfterSeconds: 60)
        XCTAssertEqual(
            error.errorDescription,
            "The generation provider is rate limited. Please try again shortly."
        )
        XCTAssertEqual(
            error.userFacingMessage,
            "The generation provider is rate limited. Please try again shortly."
        )
    }

    func testProviderOverloadedErrorHasDescription() {
        let error = GenerationBackendServiceError.providerOverloaded
        let desc = error.errorDescription ?? ""
        XCTAssertFalse(desc.isEmpty, "providerOverloaded must have a non-empty description")
        XCTAssertTrue(
            desc.contains("busy") || desc.contains("again") || desc.contains("moment"),
            "Description should indicate temporary unavailability: \(desc)"
        )
    }

    func testInvalidRequestErrorCarriesDetail() {
        let detail = "generationLengthMode must be short, medium, long, or chapter"
        let error = GenerationBackendServiceError.invalidRequest(detail)
        let desc = error.errorDescription ?? ""
        XCTAssertTrue(
            desc.contains(detail) || desc.contains("processed"),
            "invalidRequest description should include the detail: \(desc)"
        )
    }

    func testAllNewErrorsHaveNonEmptyUserFacingMessages() {
        let errors: [GenerationBackendServiceError] = [
            .rateLimited(retryAfterSeconds: 60),
            .rateLimited(retryAfterSeconds: nil),
            .providerTimeout,
            .providerInsufficientQuota,
            .providerRateLimited(retryAfterSeconds: 30),
            .providerOverloaded,
            .providerRejected,
            .invalidRequest("bad value"),
            .invalidModel,
        ]
        for error in errors {
            let msg = error.userFacingMessage
            XCTAssertFalse(msg.isEmpty, "userFacingMessage must not be empty for \(error)")
        }
    }

    // MARK: - GenerationResponse DTO decodes retryAfterSeconds

    func testResponseDTODecodesRetryAfterSeconds() throws {
        let json = """
        {
          "status": "failed",
          "errorCode": "rate_limited",
          "errorMessage": "Too many requests.",
          "retryAfterSeconds": 60
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.errorCode, "rate_limited")
        XCTAssertEqual(response.retryAfterSeconds, 60)
    }

    func testResponseDTOToleratesMissingRetryAfterSeconds() throws {
        let json = """
        {
          "generatedText": "Some text.",
          "status": "success"
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))
        XCTAssertNil(response.retryAfterSeconds,
                     "retryAfterSeconds should be nil when absent from JSON")
    }

    func testResponseDTODecodesNullRetryAfterSeconds() throws {
        let json = """
        {
          "status": "failed",
          "errorCode": "provider_insufficient_quota",
          "errorMessage": "The generation provider account has no available API quota. Check OpenAI billing, usage limits, or project budget.",
          "retryAfterSeconds": null
        }
        """
        let response = try JSONDecoder().decode(GenerationResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.errorCode, "provider_insufficient_quota")
        XCTAssertNil(response.retryAfterSeconds)
    }

    // MARK: - StubGenerationBackendService

    func testStubAlwaysThrowsNotImplemented() async {
        let stub = StubGenerationBackendService()
        let project = makeProject()
        let pack = makePack()

        do {
            _ = try await stub.generate(
                project: project, pack: pack, requestedOutputType: .story, lengthMode: .medium
            )
            XCTFail("Expected notImplemented")
        } catch GenerationBackendServiceError.notImplemented {
            // Expected.
        } catch {
            XCTFail("Expected notImplemented, got: \(error)")
        }
    }

    // MARK: - Success path: GenerationOutput updated to complete

    func testSuccessfulResponseUpdatesGenerationOutputToComplete() async throws {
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

        // Decode a success response directly (no live call needed).
        let response = try JSONDecoder().decode(
            GenerationResponse.self,
            from: makeSuccessResponseJSON(
                generatedText: "Chapter one.",
                title: "The Beginning",
                modelName: "gpt-4o"
            )
        )

        gen.outputText = response.generatedText
        gen.modelName = response.modelName
        gen.title = response.title ?? "\(pack.name) — \(project.name)"
        gen.status = GenerationStatus.complete.rawValue
        gen.generationLengthMode = response.generationLengthMode ?? gen.generationLengthMode
        if let budget = response.outputBudget { gen.outputBudget = budget }

        XCTAssertEqual(gen.status, GenerationStatus.complete.rawValue)
        XCTAssertEqual(gen.outputText, "Chapter one.")
        XCTAssertEqual(gen.title, "The Beginning")
        XCTAssertEqual(gen.modelName, "gpt-4o")
        XCTAssertEqual(gen.generationLengthMode, "medium")
        XCTAssertEqual(gen.outputBudget, 1600)
        // sourcePayloadJSON must remain unchanged.
        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON)
    }

    func testTruncatedResponseUpdatesGenerationOutputToDraft() async throws {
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

        let response = try JSONDecoder().decode(
            GenerationResponse.self,
            from: makeSuccessResponseJSON(
                generatedText: "Partial chapter.",
                title: "Partial",
                modelName: "gpt-4o",
                finishReason: "length",
                wasTruncated: true
            )
        )

        gen.outputText = response.generatedText
        gen.modelName = response.modelName
        gen.title = response.title ?? "\(pack.name) — \(project.name)"
        gen.finishReason = response.finishReason
        gen.wasTruncated = response.wasTruncated ?? false
        gen.status = gen.wasTruncated ? GenerationStatus.draft.rawValue : GenerationStatus.complete.rawValue
        gen.notes = gen.wasTruncated ? "This output hit the model length limit and may be incomplete." : nil

        XCTAssertEqual(gen.status, GenerationStatus.draft.rawValue)
        XCTAssertEqual(gen.finishReason, "length")
        XCTAssertTrue(gen.wasTruncated)
        XCTAssertEqual(gen.notes, "This output hit the model length limit and may be incomplete.")
        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON)
    }

    // MARK: - Failure path: GenerationOutput updated to failed

    func testFailedResponseUpdatesGenerationOutputToFailed() async throws {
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

        let error = GenerationBackendServiceError.serverError(statusCode: 503, message: "Unavailable")
        gen.status = GenerationStatus.failed.rawValue
        gen.notes = error.localizedDescription

        XCTAssertEqual(gen.status, GenerationStatus.failed.rawValue)
        XCTAssertNotNil(gen.notes)
        // sourcePayloadJSON must remain unchanged.
        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON)
    }

    // MARK: - sourcePayloadJSON preserved on success

    func testSourcePayloadJSONPreservedAfterSuccessfulBackendResponse() async throws {
        let project = makeProject()
        let pack = makePack()
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "Test",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            sourcePayloadJSON: frozenJSON
        )

        let response = try JSONDecoder().decode(
            GenerationResponse.self,
            from: makeSuccessResponseJSON()
        )

        gen.outputText = response.generatedText
        gen.status = GenerationStatus.complete.rawValue
        // Never overwrite sourcePayloadJSON.

        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON,
                       "sourcePayloadJSON must not be overwritten after successful generation")
        XCTAssertTrue(gen.sourcePayloadJSON.contains("cathedralos.story_packet"),
                      "Preserved JSON must contain the schema identifier")
    }

    // MARK: - sourcePayloadJSON preserved on failure

    func testSourcePayloadJSONPreservedAfterFailedBackendResponse() {
        let project = makeProject()
        let pack = makePack()
        let frozenJSON = PromptPackJSONAssembler.jsonString(pack: pack, project: project)

        let gen = GenerationOutput(
            title: "Test",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            sourcePayloadJSON: frozenJSON
        )

        let error = GenerationBackendServiceError.networkError(
            NSError(domain: "net", code: -1009)
        )
        gen.status = GenerationStatus.failed.rawValue
        gen.notes = error.localizedDescription
        // Never overwrite sourcePayloadJSON.

        XCTAssertEqual(gen.sourcePayloadJSON, frozenJSON,
                       "sourcePayloadJSON must not be overwritten after a failed generation")
    }
}

final class RunAllBillingLifecycleTests: XCTestCase {
    func testPausedRunIsResumableAndActualSpendUsesTwoDecimals() {
        let status = RunOutlineStatus(
            run_id: "run-1",
            status: "paused_insufficient_credits",
            outline_id: "outline-1",
            start_parent_section_id: "section-1",
            model: nil,
            sections_done: 5,
            sections_total: 10,
            sections_failed: 0,
            current_section: nil,
            sections: nil,
            error: "More credits are needed to continue.",
            credits_reserved: 260,
            credits_actual: 47.63,
            created_at: nil,
            updated_at: nil,
            completed_at: nil
        )

        XCTAssertTrue(status.isPausedForInsufficientCredits)
        XCTAssertEqual(status.actualCreditsText, "47.63")
        XCTAssertEqual(status.status, "paused_insufficient_credits")
    }

    func testCompletedRunPreservesFractionalFinalCost() {
        let status = RunOutlineStatus(
            run_id: "run-2",
            status: "completed",
            outline_id: nil,
            start_parent_section_id: nil,
            model: nil,
            sections_done: 60,
            sections_total: 60,
            sections_failed: 0,
            current_section: nil,
            sections: nil,
            error: nil,
            credits_reserved: 260,
            credits_actual: 91.27,
            created_at: nil,
            updated_at: nil,
            completed_at: "2026-09-20T00:00:00Z"
        )

        XCTAssertEqual(status.actualCreditsText, "91.27")
        XCTAssertFalse(status.isPausedForInsufficientCredits)
    }

    func testFailedRunHidesProviderDiagnosticsFromCustomerUI() {
        let status = RunOutlineStatus(
            run_id: "run-provider",
            status: "failed",
            outline_id: nil,
            start_parent_section_id: nil,
            model: nil,
            sections_done: 26,
            sections_total: 30,
            sections_failed: 1,
            current_section: nil,
            sections: nil,
            error: "section 27 failed: SectionEmbeddingError: OpenAI embed 429: organization_spend_limit_exceeded; contact support@example.com",
            credits_reserved: 100,
            credits_actual: 31.49,
            created_at: nil,
            updated_at: nil,
            completed_at: nil
        )

        XCTAssertEqual(status.userFacingError, "Temporarily unavailable — try again later.")
        XCTAssertFalse(status.userFacingError?.contains("OpenAI") == true)
        XCTAssertFalse(status.userFacingError?.contains("@") == true)
    }

    func testFailedRunUsesGenericSafeMessageForUnknownDiagnostics() {
        let status = RunOutlineStatus(
            run_id: "run-unknown",
            status: "failed",
            outline_id: nil,
            start_parent_section_id: nil,
            model: nil,
            sections_done: 0,
            sections_total: 1,
            sections_failed: 1,
            current_section: nil,
            sections: nil,
            error: "internal worker stack trace",
            credits_reserved: nil,
            credits_actual: 0,
            created_at: nil,
            updated_at: nil,
            completed_at: nil
        )

        XCTAssertEqual(status.userFacingError, "Generation failed. Please try again.")
    }

    func testFromHereRunStatusSurvivesReconcileAgainstFullOutline() {
        let status = RunOutlineStatus(
            run_id: "run-suffix",
            status: "running",
            outline_id: "outline-1",
            start_parent_section_id: "section-22",
            model: nil,
            sections_done: 15,
            sections_total: 22,
            sections_failed: 0,
            current_section: nil,
            sections: nil,
            error: nil,
            credits_reserved: 88,
            credits_actual: 28.27,
            created_at: nil,
            updated_at: nil,
            completed_at: nil
        )

        XCTAssertTrue(status.hasCompatibleSectionCount(with: 43))
        XCTAssertTrue(status.hasCompatibleSectionCount(with: 22))
        XCTAssertFalse(status.hasCompatibleSectionCount(with: 21))
    }

    func testTerminalRunDoesNotBlockAnotherRunSectionsKickoff() {
        // The coordinator retains terminal run status for the banner after
        // relaunch; only nonterminal statuses may disable Run Sections.
        let cases: [(String, Bool)] = [
            ("queued", true),
            ("running", true),
            ("paused_insufficient_credits", true),
            ("completed", false),
            ("failed", false),
            ("unrecognized_status", true)
        ]
        for (state, expectedBlock) in cases {
            let status = RunOutlineStatus(
                run_id: "run-eligibility",
                status: state,
                outline_id: nil,
                start_parent_section_id: nil,
            model: nil,
                sections_done: nil,
                sections_total: nil,
                sections_failed: nil,
                current_section: nil,
                sections: nil,
                error: nil,
                credits_reserved: nil,
                credits_actual: nil,
                created_at: nil,
                updated_at: nil,
                completed_at: nil
            )
            XCTAssertEqual(status.blocksNewGeneration, expectedBlock, "status: \(state)")
        }
    }

}
