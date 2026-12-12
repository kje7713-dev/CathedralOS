import XCTest
import SwiftData
@testable import CathedralOSApp

// MARK: - AcceptAllLifecycleTests
//
// Regression coverage for the silent-Accept-All-no-op bug surfaced on
// 2026-09-12 11:13 EDT. Production evidence: a tap on Accept All reached
// the Story Arc preflight, syncArc() succeeded, but no outline_accept_runs
// row was created and no UI error was shown.
//
// The DataDurabilityCoordinator.beginAcceptAll guard previously returned
// silently when activeAcceptRun or acceptPollingTask was non-nil. This file
// pins the new explicit-refusal + stale-state-recovery + initiation-state
// behavior so the silent failure cannot recur.
//
// Each test sets up its own coordinator with isolated UserDefaults so a
// prior terminal or stale run from a sibling test cannot leak in.

// MARK: - Test helpers

private func makeInMemoryContext() throws -> ModelContext {
    let schema = Schema([StoryProject.self, Outline.self, OutlineSection.self])
    let config = ModelConfiguration(isStoredInMemoryOnly: true)
    let container = try ModelContainer(for: schema, configurations: [config])
    return ModelContext(container)
}

@MainActor
private func makeCoordinator() -> DataDurabilityCoordinator {
    let suite = "AcceptAllLifecycleTests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defaults.removePersistentDomain(forName: suite)
    return DataDurabilityCoordinator(
        authService: StubAuthSignedInForLifecycle(),
        projectSyncService: StubProjectSyncServiceForLifecycle(),
        outputSyncService: StubOutputSyncServiceForLifecycle(),
        defaults: defaults
    )
}

private final class StubAuthSignedInForLifecycle: AuthService {
    var authState: AuthState = .signedIn(AuthUser(id: "user-lifecycle", email: "lifecycle@example.com"))
    var currentAccessToken: String? = "token"
    func checkSession() async {}
    func signIn() async throws {}
    func signInWithApple() async throws {}
    func signOut() async throws { authState = .signedOut }
    func refreshSession() async throws {}
}

/// Minimal ProjectCloudSyncServiceProtocol stub. Implements every protocol
/// method as a no-op returning sensible defaults; the Accept All lifecycle
/// tests never trigger a real cloud sync.
private final class StubProjectSyncServiceForLifecycle: ProjectCloudSyncServiceProtocol {
    var restoredProject: StoryProject?
    var restoreError: Error?
    @MainActor func syncProject(_ project: StoryProject, modelContext: ModelContext) async throws {}
    func syncProjectSnapshot(localProjectID: String, payload: ProjectImportExportPayload) async throws {}
    @MainActor func syncAllProjects(in context: ModelContext) async throws {}
    func deleteSnapshot(forLocalProjectID localProjectID: String) async throws {}
    func deleteSnapshot(forLocalProjectID localProjectID: String, matching payload: ProjectImportExportPayload) async throws {}
    func deleteProjectLineage(lineageID: String, localProjectID: String) async throws {}
    func cloudSnapshotPresence() async -> CloudSnapshotPresence { .none }
    func fetchCloudProjectSnapshotCount() async throws -> Int { 0 }
    @MainActor func restoreAllProjects(into context: ModelContext, includeTombstoned: Bool) async throws -> ProjectRestoreReport {
        ProjectRestoreReport(projects: [], localProjectCountBefore: 0, cloudProjectCountBefore: 0,
                             insertedCount: 0, updatedCount: 0, skippedTombstonedCount: 0, duplicateWarnings: [])
    }
    @MainActor func restoreProject(
        localProjectID: UUID,
        projectLineageID: UUID,
        into context: ModelContext,
        includeTombstoned: Bool
    ) async throws -> ProjectRestoreReport {
        if let restoreError { throw restoreError }
        if let restoredProject {
            if restoredProject.modelContext == nil { context.insert(restoredProject) }
            try context.save()
            return ProjectRestoreReport(
                projects: [restoredProject], localProjectCountBefore: 0,
                cloudProjectCountBefore: 1, insertedCount: 1, updatedCount: 0,
                skippedTombstonedCount: 0, duplicateWarnings: []
            )
        }
        return ProjectRestoreReport(projects: [], localProjectCountBefore: 0, cloudProjectCountBefore: 0,
                                     insertedCount: 0, updatedCount: 0, skippedTombstonedCount: 0, duplicateWarnings: [])
    }
    @MainActor func reconcileLocalProjectsAgainstTombstones(
        tombstones: SyncTombstoneSet,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) throws -> ProjectReconciliationReport {
        ProjectReconciliationReport(deletedCount: 0, deletedLocalIDs: [],
                                    deletedLineageIDs: [], skippedBackupFailureIDs: [])
    }
    @MainActor func reconcileProjectTombstonesBeforeUpload(
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) async throws -> ProjectReconciliationReport {
        ProjectReconciliationReport(deletedCount: 0, deletedLocalIDs: [],
                                    deletedLineageIDs: [], skippedBackupFailureIDs: [])
    }
}

private final class StubOutputSyncServiceForLifecycle: GenerationOutputSyncServiceProtocol {
    @MainActor
    func pullOutputs(into context: ModelContext) async throws {}
    @MainActor
    func pushOutput(_ output: GenerationOutput) async throws {}
    func fetchCloudOutputCount() async throws -> Int { 0 }
    @MainActor
    func syncAll(in context: ModelContext) async throws {}
}

/// Fake Accept All service that lets each test choose what startAcceptAll /
/// acceptAllStatus return or throw. Implements SectionEmbedServicing so it
/// can be injected into beginAcceptAll without going through HTTP.
final class FakeAcceptAllService: SectionEmbedServicing {
    enum Response {
        case success(AcceptOutlineSectionsResult)
        case throwError(Error)
        case hang  // never returns; useful for testing pre-POST busy state
    }

    var startResponse: Response = .success(
        AcceptOutlineSectionsResult(
            runID: "11111111-1111-1111-1111-111111111111",
            status: "pending",
            sectionsTotal: 0,
            sectionsDone: 0,
            sectionsFailed: 0,
            error: nil
        )
    )
    var statusResponse: Response = .success(
        AcceptOutlineSectionsResult(
            runID: "11111111-1111-1111-1111-111111111111",
            status: "running",
            sectionsTotal: 0,
            sectionsDone: 0,
            sectionsFailed: 0,
            error: nil
        )
    )
    private(set) var startCallCount = 0
    private(set) var startKeys: [String] = []
    private(set) var statusCallCount = 0
    private(set) var lastStartRequest: (edgeFunctionURL: URL, outlineID: UUID, projectID: UUID, projectLineageID: UUID?)?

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
    ) async throws -> AcceptOutlineSectionsResult {
        startCallCount += 1
        startKeys.append(idempotencyKey)
        lastStartRequest = (edgeFunctionURL, outlineID, projectID, projectLineageID)
        switch startResponse {
        case .success(let r): return r
        case .throwError(let e): throw e
        case .hang:
            try? await Task.sleep(nanoseconds: 60_000_000_000)  // 60s, enough to time out tests
            return AcceptOutlineSectionsResult(runID: "hang", status: "pending",
                                              sectionsTotal: 0, sectionsDone: 0,
                                              sectionsFailed: 0, error: nil)
        }
    }

    func acceptAllStatus(runID: String) async throws -> AcceptOutlineSectionsResult {
        statusCallCount += 1
        switch statusResponse {
        case .success(let r): return r
        case .throwError(let e): throw e
        case .hang:
            try? await Task.sleep(nanoseconds: 60_000_000_000)
            return AcceptOutlineSectionsResult(runID: runID, status: "pending",
                                              sectionsTotal: 0, sectionsDone: 0,
                                              sectionsFailed: 0, error: nil)
        }
    }
}

private func makeRecipe() -> PromptPackExportPayload {
    PromptPackExportPayload(
        schema: "test",
        version: 1,
        project: .init(id: UUID(), name: "P", summary: ""),
        setting: .init(
            included: false, summary: "", domains: [], constraints: [], themes: [], season: "",
            worldRules: [], historicalPressure: "", politicalForces: "", socialOrder: "",
            environmentalPressure: "", technologyLevel: "", mythicFrame: "", instructionBias: "",
            religiousPressure: "", economicPressure: "", taboos: [], institutions: [],
            dominantValues: [], hiddenTruths: []
        ),
        selectedCharacters: [],
        selectedStorySpark: nil,
        selectedAftertaste: nil,
        promptPack: .init(id: UUID(), name: "pp", includeProjectSetting: false, notes: "", instructionBias: "")
    )
}

private func makeSuggestion(storyArcBeatID: String = "22222222-2222-2222-2222-222222222222") -> OutlineSuggestion {
    OutlineSuggestion(
        title: "T", summary: "S", container: "chapter", pov: "third",
        terminalBeat: "end", entryState: nil, dramaticEvent: nil,
        resultingChange: nil, terminalState: nil,
        storyArcBeatID: storyArcBeatID, recipeRequirementIDs: nil
    )
}

private func waitForAcceptAllStartRequest(_ service: FakeAcceptAllService) async throws {
    // The coordinator launches the POST from a MainActor task. Under the full
    // XCTest suite, a fixed 200ms sleep can expire before that task runs even
    // though the production path is correct. Wait on the observable seam with
    // a bounded timeout instead of asserting a scheduler timing assumption.
    for _ in 0..<40 where service.lastStartRequest == nil {
        try await Task.sleep(nanoseconds: 50_000_000)
    }
}

// MARK: - Tests

@MainActor
final class AcceptAllLifecycleTests: XCTestCase {

    func testReviewPreflightIsSingleFlightThroughAsyncPreparationAndRetainsError() async throws {
        let preflight = OutlineAcceptReviewPreflight()
        var prepareCalls = 0
        var release: CheckedContinuation<Void, Never>?
        preflight.start {
            prepareCalls += 1
            await withCheckedContinuation { release = $0 }
            throw OutlineAcceptReviewPreflightError.missingStoryShape
        }
        preflight.start { prepareCalls += 100 }
        for _ in 0..<40 where release == nil {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertEqual(prepareCalls, 1)
        XCTAssertTrue(preflight.isPreparing)
        XCTAssertNil(preflight.failure)
        release?.resume()
        for _ in 0..<40 where preflight.isPreparing {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertFalse(preflight.isPreparing)
        XCTAssertTrue(preflight.failure?.contains("reopen the same draft") == true)

        preflight.start { prepareCalls += 1 }
        for _ in 0..<40 where preflight.isPreparing {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertEqual(prepareCalls, 2)
        XCTAssertNil(preflight.failure)
    }

    func testMissingServerBeatsSyncOnceAndRepostIdenticalDraft() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        let projectID = UUID(), outlineID = UUID()
        let draftID = UUID().uuidString
        let context = try makeInMemoryContext()
        let missing = SectionEmbedError.serverError(statusCode: 409, body: #"{"errorCode":"story_shape_beats_missing"}"#)
        service.startResponse = .throwError(missing)
        var syncCalls = 0
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/accept")!,
            outlineID: outlineID, projectID: projectID, projectLineageID: projectID,
            suggestions: [makeSuggestion()], startingPosition: 0, idempotencyKey: "original-paid-draft",
            sourceRecipe: makeRecipe(), suggestionRunID: draftID, context: context, service: service,
            repairMissingStoryShape: { syncCalls += 1 }
        )
        for _ in 0..<40 where coordinator.isAcceptRunInitiating {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertEqual(syncCalls, 1)
        XCTAssertEqual(service.startKeys, ["original-paid-draft", "original-paid-draft"])
        XCTAssertEqual(service.statusCallCount, 0)
        XCTAssertFalse(coordinator.wasAcceptedSuggestionRun(draftID))
        XCTAssertFalse(DataDurabilityCoordinator.isMissingServerStoryShape(
            SectionEmbedError.serverError(statusCode: 409, body: #"{"errorCode":"lineage_mismatch"}"#)
        ))
    }

    func testReviewShowsScopedStoryShape409UntilSameDraftAccepts() async throws {
        let defaults = UserDefaults(suiteName: "AcceptReviewFailure.\(UUID().uuidString)")!
        func makeReopenableCoordinator() -> DataDurabilityCoordinator {
            DataDurabilityCoordinator(
                authService: StubAuthSignedInForLifecycle(),
                projectSyncService: StubProjectSyncServiceForLifecycle(),
                outputSyncService: StubOutputSyncServiceForLifecycle(), defaults: defaults
            )
        }
        let coordinator = makeReopenableCoordinator()
        let service = FakeAcceptAllService()
        let context = try makeInMemoryContext()
        let projectID = UUID(), outlineID = UUID()
        let draftID = UUID().uuidString
        service.startResponse = .throwError(SectionEmbedError.serverError(
            statusCode: 409,
            body: #"{"errorCode":"beat_without_arc","message":"unlinked outline"}"#
        ))

        func submitSameDraft() {
            coordinator.beginAcceptAll(
                edgeFunctionURL: URL(string: "https://example.test/accept")!,
                outlineID: outlineID, projectID: projectID, projectLineageID: projectID,
                suggestions: [makeSuggestion()], startingPosition: 0, idempotencyKey: "same-reviewed-draft",
                sourceRecipe: makeRecipe(), suggestionRunID: draftID, context: context, service: service
            )
        }
        func status(_ requestedDraft: String) -> DataDurabilityCoordinator.AcceptReviewState? {
            coordinator.acceptReviewState(projectLineageID: projectID, outlineID: outlineID, suggestionRunID: requestedDraft)
        }

        submitSameDraft()
        XCTAssertEqual(status(draftID), .submitting)
        for _ in 0..<40 where status(draftID) == .submitting {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        guard case .failed(let message) = status(draftID) else {
            return XCTFail("The rejected draft must remain in review")
        }
        XCTAssertTrue(message.contains("Story Shape"))
        XCTAssertTrue(message.contains("reopen the same draft"))
        XCTAssertFalse(message.contains("beat_without_arc"))
        XCTAssertNil(status(UUID().uuidString), "A different draft of this outline must not inherit the error.")
        XCTAssertNil(coordinator.acceptReviewState(projectLineageID: UUID(), outlineID: outlineID, suggestionRunID: draftID))
        XCTAssertEqual(service.statusCallCount, 0)
        XCTAssertFalse(coordinator.wasAcceptedSuggestionRun(draftID))
        XCTAssertEqual(makeReopenableCoordinator().acceptReviewState(projectLineageID: projectID, outlineID: outlineID, suggestionRunID: draftID), .failed(message))

        service.startResponse = .success(.init(
            runID: "99999999-9999-4999-8999-999999999998", status: "pending",
            sectionsTotal: 1, sectionsDone: 0, sectionsFailed: 0, error: nil
        ))
        service.statusResponse = .success(.init(
            runID: "99999999-9999-4999-8999-999999999998", status: "completed",
            sectionsTotal: 1, sectionsDone: 1, sectionsFailed: 0, error: nil
        ))
        submitSameDraft()
        for _ in 0..<40 where status(draftID) != .synced {
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        XCTAssertEqual(status(draftID.lowercased()), .synced)
        XCTAssertEqual(service.startCallCount, 2)
        XCTAssertEqual(service.statusCallCount, 1)
        XCTAssertTrue(coordinator.wasAcceptedSuggestionRun(draftID))
        XCTAssertNil(makeReopenableCoordinator().acceptReviewState(projectLineageID: projectID, outlineID: outlineID, suggestionRunID: draftID))
    }

    func testTransientStatusFailureKeepsOwnedAcceptanceTracked() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        let context = try makeInMemoryContext()
        let projectID = UUID(), outlineID = UUID()
        let draftID = UUID().uuidString
        service.statusResponse = .throwError(SectionEmbedError.invalidResponse("Unexpected gateway response"))
        XCTAssertFalse(DataDurabilityCoordinator.isPermanentAcceptPollFailure(SectionEmbedError.notAuthenticated))
        XCTAssertFalse(DataDurabilityCoordinator.isPermanentAcceptPollFailure(SectionEmbedError.invalidResponse("gateway")))
        XCTAssertTrue(DataDurabilityCoordinator.isPermanentAcceptPollFailure(SectionEmbedError.serverError(statusCode: 404, body: nil)))

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/accept")!, outlineID: outlineID,
            projectID: projectID, projectLineageID: projectID, suggestions: [makeSuggestion()], startingPosition: 0,
            idempotencyKey: "reconnect-reviewed-draft", sourceRecipe: makeRecipe(), suggestionRunID: draftID,
            context: context, service: service
        )
        let expected = DataDurabilityCoordinator.AcceptReviewState.running(done: 0, total: 0, reconnecting: true)
        for _ in 0..<40 where coordinator.acceptReviewState(projectLineageID: projectID, outlineID: outlineID, suggestionRunID: draftID) != expected {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(coordinator.acceptReviewState(projectLineageID: projectID, outlineID: outlineID, suggestionRunID: draftID), expected)
        XCTAssertNotNil(coordinator.activeAcceptRun)
        XCTAssertEqual(service.startCallCount, 1)
        coordinator.acceptPollingTask?.cancel()
    }

    // 1. Fresh normal Accept All: no existing run, startAcceptAll invoked once,
    //    server run metadata persisted.
    func testFreshNormalAcceptAll_StartsRun() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()
        let canonicalLineageID = UUID()

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: canonicalLineageID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-1",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )

        try await waitForAcceptAllStartRequest(service)

        XCTAssertEqual(service.startCallCount, 1, "startAcceptAll must be invoked exactly once")
        XCTAssertEqual(service.lastStartRequest?.projectID, projectID)
        XCTAssertEqual(service.lastStartRequest?.projectLineageID, canonicalLineageID,
                       "Accept All must send canonical lineage, never the local project UUID")
        XCTAssertNotNil(coordinator.activeAcceptRun, "activeAcceptRun must be set after POST")
        XCTAssertEqual(coordinator.activeAcceptRun?.outlineID, outlineID)
        XCTAssertEqual(coordinator.activeAcceptRun?.projectLineageID, canonicalLineageID)
        XCTAssertEqual(coordinator.activeAcceptRun?.runID, "11111111-1111-1111-1111-111111111111")
        XCTAssertFalse(coordinator.isAcceptRunInitiating,
                       "isAcceptRunInitiating must clear once the run ID is attached")
    }

    // 2. A restore can replace/update the managed project while the review
    // sheet still holds an older object. Accept All must refetch by local ID
    // and forward the canonical lineage from the current ModelContext object.
    func testStaleCapturedProjectRefetchesCanonicalLineageBeforeAcceptRequest() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        let context = try makeInMemoryContext()
        let localProjectID = UUID(uuidString: "CF695226-5877-4F7D-B1AC-30F9B895BEDB")!
        let canonicalLineageID = UUID(uuidString: "24e2e1fb-c467-49ab-b470-686e384cab23")!

        // This is the stale reference held by the review sheet before restore.
        let staleProject = StoryProject()
        staleProject.id = localProjectID
        staleProject.lineageID = localProjectID

        // Simulate restore replacing the persisted object with the canonical
        // cloud lineage. The resolver must not use staleProject.
        let restoredProject = StoryProject()
        restoredProject.id = localProjectID
        restoredProject.lineageID = canonicalLineageID
        context.insert(restoredProject)
        try context.save()

        let currentProject = try AcceptAllProjectResolver.resolveCanonical(
            localProjectID: staleProject.id,
            in: context
        )
        XCTAssertEqual(currentProject.lineageID, canonicalLineageID)
        XCTAssertEqual(staleProject.stableLineageID, localProjectID)

        let outlineID = UUID()
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: currentProject.id,
            projectLineageID: currentProject.stableLineageID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-refetched-lineage",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        try await waitForAcceptAllStartRequest(service)

        XCTAssertEqual(service.lastStartRequest?.projectID, localProjectID)
        XCTAssertEqual(service.lastStartRequest?.projectLineageID, canonicalLineageID,
                       "Accept All must send the refetched canonical lineage, never the stale local UUID")
    }

    // 3. A refetched cloud-backed project without lineage must fail locally;
    // never fall back to its local UUID for Accept All.
    func testRefetchedProjectWithoutCanonicalLineageFailsClosed() throws {
        let context = try makeInMemoryContext()
        let localProjectID = UUID()
        let project = StoryProject()
        project.id = localProjectID
        project.lineageID = nil
        context.insert(project)
        try context.save()

        XCTAssertThrowsError(
            try AcceptAllProjectResolver.resolveCanonical(
                localProjectID: localProjectID,
                in: context
            )
        ) { error in
            guard case ProjectCloudSyncError.missingCanonicalLineage(let actualID) = error else {
                XCTFail("Expected missingCanonicalLineage, got \(error)")
                return
            }
            XCTAssertEqual(actualID, localProjectID.uuidString)
        }
    }

    // 4. Stale client run, server says 404: persisted/active stale run exists,
    //    status lookup returns not found, stale state is cleared, subsequent
    //    Accept All can start, no permanent polling loop.
    func testStaleRun404_ClearsState() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        service.statusResponse = .throwError(
            SectionEmbedError.serverError(statusCode: 404, body: "not_found")
        )
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-stale",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        // The fake service can return 404 before a run ID is observable;
        // the initiation state/error is the authoritative pre-POST contract.
        try await Task.sleep(nanoseconds: 200_000_000)

        // Wait long enough for one poll cycle (the test service polls
        // immediately after start; the loop sleeps 3s between polls).
        try await Task.sleep(nanoseconds: 3_500_000_000)

        XCTAssertNil(coordinator.activeAcceptRun,
                     "404 from server must clear activeAcceptRun so a subsequent tap can proceed")
        XCTAssertNil(coordinator.acceptPollingTask,
                     "Polling task must not survive a permanent 404")
        XCTAssertNotNil(coordinator.acceptRunError,
                        "User must see a diagnostic explaining why the run ended")
        XCTAssertLessThanOrEqual(service.statusCallCount, 2,
                                  "Polling must not continue forever after a permanent 404")

        // Subsequent Accept All must be allowed to start (the production bug
        // blocked every future Accept All after the first 404).
        service.startResponse = .success(
            AcceptOutlineSectionsResult(
                runID: "33333333-3333-3333-3333-333333333333",
                status: "pending", sectionsTotal: 0, sectionsDone: 0, sectionsFailed: 0, error: nil
            )
        )
        service.statusResponse = .success(
            AcceptOutlineSectionsResult(
                runID: "33333333-3333-3333-3333-333333333333",
                status: "running", sectionsTotal: 0, sectionsDone: 0, sectionsFailed: 0, error: nil
            )
        )
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-after-404",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertEqual(service.startCallCount, 2,
                       "Subsequent Accept All must call startAcceptAll again after 404 cleared state")
        XCTAssertEqual(coordinator.activeAcceptRun?.runID, "33333333-3333-3333-3333-333333333333")
    }

    // 3. Run from another outline: coordinator has a run for outline A,
    //    tap Accept All for outline B. Behavior must be explicit and
    //    deterministic: no silent return, no accidental duplicate.
    func testCrossOutlineAcceptAll_ReportsConflict() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        service.statusResponse = .hang
        let context = try makeInMemoryContext()
        let projectID = UUID()
        let outlineA = UUID()
        let outlineB = UUID()

        // Start a run for outline A.
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineA,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-A",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        // Wait for the async fake POST to attach the run instead of relying on
        // a fixed delay that can be too short on a loaded CI simulator.
        for _ in 0..<40 where coordinator.activeAcceptRun?.outlineID != outlineA {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertEqual(coordinator.activeAcceptRun?.outlineID, outlineA)

        // Tap Accept All for outline B.
        let startCountBeforeB = service.startCallCount
        let revisionBeforeB = coordinator.acceptRunRevision
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineB,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-B",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        // Give the would-be POST enough time to fire if it were going to.
        try await Task.sleep(nanoseconds: 100_000_000)

        XCTAssertEqual(service.startCallCount, startCountBeforeB,
                       "Cross-outline Accept All must NOT call startAcceptAll on the server")
        XCTAssertNotNil(coordinator.acceptRunError,
                        "Cross-outline refusal must surface a user-visible error")
        XCTAssertGreaterThan(coordinator.acceptRunRevision, revisionBeforeB,
                             "Cross-outline refusal must bump acceptRunRevision so the UI refreshes")
        XCTAssertEqual(coordinator.activeAcceptRun?.outlineID, outlineA,
                       "Coordinator must continue to own the in-flight outline-A run, not silently swap")
    }

    // 4. A completed server accept must refresh the active project reference
    // after targeted restore, so the section view immediately sees the restored
    // canonical outline instead of the pre-restore object graph.
    func testCompletedAccept_TargetedRestoreRefreshesSectionViewReference() async throws {
        let projectSync = StubProjectSyncServiceForLifecycle()
        let restored = StoryProject(name: "Restored")
        let outline = Outline(name: "Restored Outline")
        restored.outlines.append(outline)
        outline.project = restored
        for index in 0..<56 {
            let section = OutlineSection(position: index, title: "Section \(index + 1)", summary: "Summary")
            section.outline = outline
            outline.sections.append(section)
        }
        restored.id = UUID()
        restored.lineageID = UUID()
        projectSync.restoredProject = restored

        let defaults = UserDefaults(suiteName: "AcceptAllRefreshTests.\(UUID().uuidString)")!
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedInForLifecycle(),
            projectSyncService: projectSync,
            outputSyncService: StubOutputSyncServiceForLifecycle(),
            defaults: defaults
        )
        let service = FakeAcceptAllService()
        service.statusResponse = .success(AcceptOutlineSectionsResult(
            runID: "66666666-6666-6666-6666-666666666666", status: "completed",
            sectionsTotal: 56, sectionsDone: 56, sectionsFailed: 0, error: nil
        ))
        let context = try makeInMemoryContext()
        var refreshedProject: StoryProject?

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outline.id, projectID: restored.id,
            projectLineageID: restored.stableLineageID, suggestions: [makeSuggestion()],
            startingPosition: 0, idempotencyKey: "key-refresh-56", sourceRecipe: makeRecipe(),
            context: context, service: service,
            onProjectRefreshed: { localID, lineageID in
                refreshedProject = try? context.fetch(FetchDescriptor<StoryProject>()).first(where: {
                    $0.stableLineageID == lineageID || $0.id == localID
                })
            }
        )
        // The coordinator polls every three seconds. Wait for the actual
        // canonical-project callback instead of racing it with a fixed sleep;
        // simulator scheduling can delay the initial POST and terminal poll.
        for _ in 0..<30 where refreshedProject == nil {
            try await Task.sleep(nanoseconds: 500_000_000)
        }

        XCTAssertEqual(refreshedProject?.outlines.first?.sections.count, 56,
                       "The section view must see all 56 restored sections immediately.")
        XCTAssertNil(coordinator.activeAcceptRun)
    }

    func testAcceptedReceiptSurvivesEmptyRestoreAndRelaunchWithoutReaccepting() async throws {
        let defaults = UserDefaults(suiteName: "AcceptAllReceiptTests.\(UUID().uuidString)")!
        let cloud = StubProjectSyncServiceForLifecycle()
        let first = DataDurabilityCoordinator(
            authService: StubAuthSignedInForLifecycle(), projectSyncService: cloud,
            outputSyncService: StubOutputSyncServiceForLifecycle(), defaults: defaults
        )
        let restored = StoryProject(name: "Restored")
        restored.lineageID = UUID()
        let outline = Outline(name: "Reviewed outline")
        restored.outlines.append(outline)
        outline.project = restored
        for index in 0..<37 {
            let section = OutlineSection(position: index, title: "Section \(index)", summary: "Stale brief")
            section.expandedSummary = section.summary
            section.status = "accepted"
            section.outline = outline
            outline.sections.append(section)
        }
        let sectionIDs = outline.sections.map(\.id)
        let sectionContent = outline.sections.map { section in
            AcceptedOutlineSectionContent(
                id: section.id, position: section.position,
                coreDigest: AcceptedOutlineSectionContent.summaryDigest("Locked \(section.position)"),
                expandedDigest: AcceptedOutlineSectionContent.summaryDigest("Expanded \(section.position)")
            )
        }
        cloud.restoredProject = restored
        outline.acceptanceRevision = UUID()
        let suggestionID = "99999999-9999-4999-8999-999999999999"
        let acceptanceID = UUID(uuidString: "99999999-9999-4999-8999-999999999998")!
        let service = FakeAcceptAllService()
        service.statusResponse = .success(AcceptOutlineSectionsResult(
            runID: "99999999-9999-4999-8999-999999999998", status: "completed",
            sectionsTotal: 37, sectionsDone: 37, sectionsFailed: 0, error: nil,
            acceptedSectionIDs: sectionIDs,
            acceptedSectionContent: sectionContent,
            acceptanceRevision: acceptanceID
        ))
        let context = try makeInMemoryContext()
        first.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/accept")!, outlineID: outline.id,
            projectID: restored.id, projectLineageID: restored.stableLineageID,
            suggestions: [makeSuggestion()], startingPosition: 0, idempotencyKey: "receipt-37",
            sourceRecipe: makeRecipe(), suggestionRunID: suggestionID, context: context, service: service
        )
        for _ in 0..<40 where !first.acceptRefreshRecoveryAvailable {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertTrue(first.acceptRefreshRecoveryAvailable, "The same IDs with stale summaries must not clear sync recovery")
        XCTAssertTrue(first.wasAcceptedSuggestionRun(suggestionID))

        outline.acceptanceRevision = acceptanceID
        for section in outline.sections {
            section.coreSummary = "Locked \(section.position)"
            section.expandedSummary = "Expanded \(section.position)"
            section.summary = section.expandedSummary ?? ""
        }
        let reopened = DataDurabilityCoordinator(
            authService: StubAuthSignedInForLifecycle(), projectSyncService: cloud,
            outputSyncService: StubOutputSyncServiceForLifecycle(), defaults: defaults
        )
        XCTAssertTrue(reopened.acceptRefreshRecoveryAvailable)
        XCTAssertEqual(reopened.acceptReviewState(projectLineageID: restored.stableLineageID, outlineID: outline.id, suggestionRunID: suggestionID), .savedNeedsSync)
        XCTAssertNil(reopened.acceptReviewState(projectLineageID: restored.stableLineageID, outlineID: outline.id, suggestionRunID: UUID().uuidString))
        XCTAssertTrue(reopened.wasAcceptedSuggestionRun(suggestionID))
        XCTAssertFalse(reopened.wasAcceptedSuggestionRun("another-draft"))
        reopened.retryAcceptAllRefresh(context: context, service: service)
        for _ in 0..<40 where reopened.acceptRefreshRecoveryAvailable {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertFalse(reopened.acceptRefreshRecoveryAvailable)
        XCTAssertEqual(reopened.acceptReviewState(projectLineageID: restored.stableLineageID, outlineID: outline.id, suggestionRunID: suggestionID), .synced)
        XCTAssertEqual(service.startCallCount, 1)
        let sections = try context.fetch(FetchDescriptor<OutlineSection>()).sorted { $0.position < $1.position }
        XCTAssertEqual(sections.map(\.coreSummary), (0..<37).map { Optional("Locked \($0)") })
        XCTAssertEqual(sections.map(\.expandedSummary), (0..<37).map { Optional("Expanded \($0)") })
    }

    func testCompletedAccept_RefreshFailureKeepsRetryPathUntilSyncSucceeds() async throws {
        let projectSync = StubProjectSyncServiceForLifecycle()
        projectSync.restoreError = NSError(domain: "AcceptAllLifecycleTests", code: 1)
        let defaults = UserDefaults(suiteName: "AcceptAllRefreshFailureTests.\(UUID().uuidString)")!
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedInForLifecycle(),
            projectSyncService: projectSync,
            outputSyncService: StubOutputSyncServiceForLifecycle(),
            defaults: defaults
        )
        let service = FakeAcceptAllService()
        service.statusResponse = .success(AcceptOutlineSectionsResult(
            runID: "77777777-7777-7777-7777-777777777777", status: "completed",
            sectionsTotal: 1, sectionsDone: 1, sectionsFailed: 0, error: nil
        ))
        let context = try makeInMemoryContext()
        let projectID = UUID()
        var completedCallbackCount = 0
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: UUID(), projectID: projectID, projectLineageID: projectID,
            suggestions: [makeSuggestion()], startingPosition: 0,
            idempotencyKey: "key-refresh-retry", sourceRecipe: makeRecipe(),
            context: context, service: service,
            onAcceptAllCompleted: { completedCallbackCount += 1 }
        )
        for _ in 0..<40 where coordinator.acceptRunError == nil {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertTrue(coordinator.acceptRunError?.contains("refreshing this project failed") == true)
        XCTAssertEqual(completedCallbackCount, 0, "A failed local refresh must not clear the saved review draft.")

        let callsBeforeBlockedProject = service.startCallCount
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: UUID(), projectID: UUID(), projectLineageID: UUID(),
            suggestions: [makeSuggestion()], startingPosition: 0,
            idempotencyKey: "key-blocked-by-refresh-recovery", sourceRecipe: makeRecipe(),
            context: context, service: service
        )
        XCTAssertEqual(service.startCallCount, callsBeforeBlockedProject,
                       "A second project must not overwrite another project's pending refresh recovery.")
        XCTAssertTrue(coordinator.acceptRunError?.contains("Retry Sync") == true)

        projectSync.restoreError = nil
        coordinator.retryAcceptAllRefresh(
            context: context,
            onAcceptAllCompleted: { completedCallbackCount += 1 }
        )
        for _ in 0..<40 where completedCallbackCount == 0 {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertEqual(completedCallbackCount, 1)
        XCTAssertNil(coordinator.acceptRunError)
    }

    // 4. Terminal persisted run: terminal state must reconcile/clear and must
    //    not block the next Accept All.
    func testTerminalPersistedRun_Reconciles() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        // First call returns a completed terminal run.
        service.statusResponse = .success(
            AcceptOutlineSectionsResult(
                runID: "44444444-4444-4444-4444-444444444444",
                status: "completed",
                sectionsTotal: 1, sectionsDone: 1, sectionsFailed: 0, error: nil
            )
        )
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-terminal",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        try await Task.sleep(nanoseconds: 200_000_000)

        // Wait for at least one poll that sees status=completed -> finishAcceptRun.
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertNil(coordinator.activeAcceptRun,
                     "Terminal run must clear activeAcceptRun after finishAcceptRun")

        // Subsequent Accept All with a new run id must proceed.
        service.startResponse = .success(
            AcceptOutlineSectionsResult(
                runID: "55555555-5555-5555-5555-555555555555",
                status: "pending", sectionsTotal: 0, sectionsDone: 0, sectionsFailed: 0, error: nil
            )
        )
        service.statusResponse = .success(
            AcceptOutlineSectionsResult(
                runID: "55555555-5555-5555-5555-555555555555",
                status: "running", sectionsTotal: 0, sectionsDone: 0, sectionsFailed: 0, error: nil
            )
        )
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-after-terminal",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertEqual(service.startCallCount, 2,
                       "Next Accept All must start after terminal reconciliation")
        XCTAssertEqual(coordinator.activeAcceptRun?.runID, "55555555-5555-5555-5555-555555555555")
    }

    // 5. Transient polling network failure: run remains durable, transient
    //    error does not clear valid active job, polling can resume.
    func testTransientPollFailure_RetainsRun() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        // First status call throws a transient network error; second succeeds.
        var statusCalls = 0
        let transientService = TransientThenOKService(transientCount: 1, base: service)
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-transient",
            sourceRecipe: makeRecipe(),
            context: context,
            service: transientService
        )
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertNotNil(coordinator.activeAcceptRun)

        // Let the transient error fire and the loop survive.
        try await Task.sleep(nanoseconds: 3_500_000_000)

        XCTAssertNotNil(coordinator.activeAcceptRun,
                        "Transient network error must NOT clear the active run")
        XCTAssertEqual(coordinator.activeAcceptRun?.runID, "11111111-1111-1111-1111-111111111111",
                       "Active run identity must survive a transient transport blip")
        _ = statusCalls  // silence unused warning
    }

    // 6. Pre-server initiation error: UI receives visible error/revision,
    //    button does not silently reset to idle.
    func testPreServerInitiationError_SurfacesError() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        service.startResponse = .throwError(
            SectionEmbedError.notConfigured(reason: "Backend missing for test")
        )
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()
        let revisionBefore = coordinator.acceptRunRevision

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-error",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        // Wait for the async fake POST to surface its error instead of relying
        // on a fixed delay that can be too short on a loaded CI simulator.
        for _ in 0..<40 where coordinator.acceptRunError == nil {
            try await Task.sleep(nanoseconds: 50_000_000)
        }

        XCTAssertNotNil(coordinator.acceptRunError,
                        "POST failure must surface a user-visible error")
        XCTAssertGreaterThan(coordinator.acceptRunRevision, revisionBefore,
                             "POST failure must bump acceptRunRevision so the UI refreshes")
        XCTAssertNil(coordinator.activeAcceptRun,
                     "POST failure must not leave a phantom activeAcceptRun")
        XCTAssertFalse(coordinator.isAcceptRunInitiating,
                       "POST failure must clear isAcceptRunInitiating so the UI is not stuck busy")
    }

    // 7. Initiation state: state becomes busy before syncArc()/POST completes,
    //    duplicate taps are prevented during startup.
    func testInitiationState_BusyImmediately() async throws {
        let coordinator = makeCoordinator()
        let service = FakeAcceptAllService()
        service.startResponse = .hang  // never returns
        let context = try makeInMemoryContext()
        let outlineID = UUID()
        let projectID = UUID()
        let revisionBefore = coordinator.acceptRunInitiationRevision

        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-init",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )

        // Yield briefly so the Task can set the initiating state but the
        // hanging service.startAcceptAll has not yet returned.
        try await Task.sleep(nanoseconds: 50_000_000)

        XCTAssertTrue(coordinator.isAcceptRunInitiating,
                      "Coordinator must enter initiating state immediately after tap")
        XCTAssertGreaterThan(coordinator.acceptRunInitiationRevision, revisionBefore,
                              "Coordinator must bump initiation revision so the UI can observe the tap")

        // Duplicate tap while POST is hanging must NOT call startAcceptAll twice.
        let startCountBeforeDup = service.startCallCount
        coordinator.beginAcceptAll(
            edgeFunctionURL: URL(string: "https://example.test/functions/v1/accept-outline-sections")!,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectID,
            suggestions: [makeSuggestion()],
            startingPosition: 0,
            idempotencyKey: "key-init-dup",
            sourceRecipe: makeRecipe(),
            context: context,
            service: service
        )
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(service.startCallCount, startCountBeforeDup,
                       "Duplicate tap during initiation must NOT call startAcceptAll again")
    }
}

/// Wraps another SectionEmbedServicing and throws a transient network error
/// for the first N status calls, then delegates. Used by the transient test.
final class TransientThenOKService: SectionEmbedServicing {
    private var transientRemaining: Int
    private let base: SectionEmbedServicing

    init(transientCount: Int, base: SectionEmbedServicing) {
        self.transientRemaining = transientCount
        self.base = base
    }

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
    ) async throws -> AcceptOutlineSectionsResult {
        try await base.startAcceptAll(
            edgeFunctionURL: edgeFunctionURL,
            outlineID: outlineID,
            projectID: projectID,
            projectLineageID: projectLineageID,
            suggestions: suggestions,
            startingPosition: startingPosition,
            idempotencyKey: idempotencyKey,
            sourceRecipe: sourceRecipe,
            storyBlueprint: storyBlueprint,
            planningPath: planningPath,
            suggestionRunID: suggestionRunID
        )
    }

    func acceptAllStatus(runID: String) async throws -> AcceptOutlineSectionsResult {
        if transientRemaining > 0 {
            transientRemaining -= 1
            throw SectionEmbedError.networkError("Transient test blip")
        }
        return try await base.acceptAllStatus(runID: runID)
    }
}
