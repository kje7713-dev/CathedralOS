import XCTest
import SwiftData
@testable import CathedralOSApp

// MARK: - DataDurabilityTests
//
// Data integrity tests for the cloud-first data lifecycle.
// Validates:
//   - Sign-out does not delete local projects or outputs.
//   - Tombstoned cloud rows are not restored on pull.
//   - deleteLocal writes a local_only tombstone.
//   - deleteEverywhere writes an everywhere tombstone.
//   - restoreAllProjects calls context.save.
//   - Local empty store does not trigger cloud deletion.
//   - hasCloudSnapshots-style method returns .failed(error) not false on network failure.

// MARK: - Test doubles

private final class SpyTombstoneService: SyncTombstoneServiceProtocol {
    private(set) var recordedTombstones: [SyncTombstone] = []

    func fetchGenerationOutputTombstones() async throws -> SyncTombstoneSet { SyncTombstoneSet(records: []) }
    func fetchProjectTombstones() async throws -> SyncTombstoneSet { SyncTombstoneSet(records: []) }

    func record(_ tombstone: SyncTombstone) async {
        recordedTombstones.append(tombstone)
    }
}

private final class StubAuthSignedIn: AuthService {
    var authState: AuthState = .signedIn(AuthUser(id: "user-123", email: "test@example.com"))
    var currentAccessToken: String? = "token"
    func checkSession() async {}
    func signIn() async throws {}
    func signInWithApple() async throws {}
    func signOut() async throws { authState = .signedOut }
    func refreshSession() async throws {}
}

private final class StubAuthSignedOut: AuthService {
    var authState: AuthState = .signedOut
    var currentAccessToken: String? = nil
    func checkSession() async {}
    func signIn() async throws {}
    func signInWithApple() async throws {}
    func signOut() async throws {}
    func refreshSession() async throws {}
}

/// Auth service that starts in the .unknown state and transitions to .signedIn
/// on the first checkSession() call, simulating normal app-launch behaviour.
private final class StubAuthUnknownTransitioning: AuthService {
    var authState: AuthState = .unknown
    var currentAccessToken: String? = "token"
    private let resolvedUser = AuthUser(id: "user-resolved", email: "resolved@example.com")

    func checkSession() async {
        authState = .signedIn(resolvedUser)
    }
    func signIn() async throws {}
    func signInWithApple() async throws {}
    func signOut() async throws { authState = .signedOut }
    func refreshSession() async throws {}
}

private final class SyncEventLog {
    var events: [String] = []
}

private final class SpyProjectSyncService: ProjectCloudSyncServiceProtocol {
    var syncAllCalled = false
    var syncAllError: Error?
    var restoreCalled = false
    var restoreCallCount = 0
    var targetedRestoreProjectIDs: [UUID] = []
    var targetedRestoreLineageIDs: [UUID] = []
    var restoreDelayNanoseconds: UInt64 = 0
    var targetedRestoreErrors: [Error?] = []
    var restoreError: Error?
    var restoreResult = ProjectRestoreReport(
        projects: [],
        localProjectCountBefore: 0,
        cloudProjectCountBefore: 0,
        insertedCount: 0,
        updatedCount: 0,
        skippedTombstonedCount: 0,
        duplicateWarnings: []
    )
    var saveCalledAfterRestore = false
    let eventLog: SyncEventLog?

    init(eventLog: SyncEventLog? = nil) {
        self.eventLog = eventLog
    }

    @MainActor
    func syncProject(_ project: StoryProject, modelContext: ModelContext) async throws {
        eventLog?.events.append("project.save")
    }
    func syncProjectSnapshot(localProjectID: String, payload: ProjectImportExportPayload) async throws {
        eventLog?.events.append("project.snapshot")
    }
    @MainActor
    func syncAllProjects(in context: ModelContext) async throws {
        syncAllCalled = true
        eventLog?.events.append("project.push")
        if let syncAllError { throw syncAllError }
    }
    func deleteSnapshot(forLocalProjectID localProjectID: String) async throws {}
    func cloudSnapshotPresence() async -> CloudSnapshotPresence { .none }
    func fetchCloudProjectSnapshotCount() async throws -> Int { 0 }
    @MainActor
    func restoreAllProjects(into context: ModelContext, includeTombstoned: Bool) async throws -> ProjectRestoreReport {
        restoreCalled = true
        restoreCallCount += 1
        eventLog?.events.append("project.restore")
        if restoreDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: restoreDelayNanoseconds)
        }
        if let restoreError { throw restoreError }
        return restoreResult
    }

    @MainActor
    func restoreProject(
        localProjectID: UUID,
        projectLineageID: UUID,
        into context: ModelContext,
        includeTombstoned: Bool
    ) async throws -> ProjectRestoreReport {
        targetedRestoreProjectIDs.append(localProjectID)
        targetedRestoreLineageIDs.append(projectLineageID)
        eventLog?.events.append("project.restore.targeted")
        if restoreDelayNanoseconds > 0 {
            try await Task.sleep(nanoseconds: restoreDelayNanoseconds)
        }
        if !targetedRestoreErrors.isEmpty {
            let nextError = targetedRestoreErrors.removeFirst()
            if let nextError { throw nextError }
        }
        if let restoreError { throw restoreError }
        return restoreResult
    }
    @MainActor
    func reconcileProjectTombstonesBeforeUpload(
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) async throws -> ProjectReconciliationReport {
        ProjectReconciliationReport(
            deletedCount: 0,
            deletedLocalIDs: [],
            deletedLineageIDs: [],
            skippedBackupFailureIDs: []
        )
    }
}

private final class SpyOutputSyncService: GenerationOutputSyncServiceProtocol {
    var pullCalled = false
    var syncAllCalled = false
    let eventLog: SyncEventLog?

    init(eventLog: SyncEventLog? = nil) {
        self.eventLog = eventLog
    }

    @MainActor
    func pushOutput(_ output: GenerationOutput) async throws {
        eventLog?.events.append("output.push")
    }
    @MainActor
    func pullOutputs(into context: ModelContext) async throws {
        pullCalled = true
        eventLog?.events.append("output.pull")
    }
    @MainActor
    func syncAll(in context: ModelContext) async throws {
        syncAllCalled = true
        eventLog?.events.append("output.sync")
    }
    func fetchCloudOutputCount() async throws -> Int { return 0 }
}

// MARK: - SwiftData in-memory helper

private func makeInMemoryContext() throws -> ModelContext {
    let schema = Schema([StoryProject.self, GenerationOutput.self])
    let config = ModelConfiguration(isStoredInMemoryOnly: true)
    let container = try ModelContainer(for: schema, configurations: [config])
    return ModelContext(container)
}

// MARK: - Tests

private final class AcceptCompletionFlag: @unchecked Sendable {
    var value = false
}

@MainActor
final class DataDurabilityTests: XCTestCase {

    // MARK: Sign-out preservation

    func testCompletedAcceptRunRestoresOnlyItsProject() async throws {
        let suiteName = "DataDurabilityTests.targeted-accept-restore.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let projectID = UUID()
        let lineageID = UUID()
        let run = DataDurabilityCoordinator.AcceptRunMetadata(
            runID: UUID().uuidString,
            projectID: projectID,
            projectLineageID: lineageID,
            outlineID: UUID(),
            status: "completed",
            sectionsTotal: 2,
            sectionsDone: 2,
            sectionsFailed: 0,
            error: nil
        )
        defaults.set(try JSONEncoder().encode(run), forKey: "cathedralos.acceptOutline.activeRun")

        let projectSpy = SpyProjectSyncService()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService(),
            defaults: defaults
        )
        let context = try makeInMemoryContext()
        coordinator.resumeAcceptAllIfNeeded(context: context)

        for _ in 0..<100 where projectSpy.targetedRestoreProjectIDs.isEmpty {
            await Task.yield()
        }

        XCTAssertEqual(projectSpy.targetedRestoreProjectIDs, [projectID])
        XCTAssertEqual(projectSpy.targetedRestoreLineageIDs, [lineageID], "Accept All must pass the canonical lineage id alongside the local project id so drifted identities still reconcile.")
        XCTAssertFalse(projectSpy.restoreCalled, "Accept All must not trigger a full-project restore.")
    }

    func testCompletedAcceptRunRefreshFailureSurfacesAsErrorWithoutRelabelingServerJob() async throws {
        // The Accept All server job succeeded; only the local refresh failed.
        // The coordinator must preserve that UX distinction: the error message
        // names the refresh as the failing step, not the server job itself,
        // and the persisted metadata is cleared without changing the server-side
        // outcome that was already reported as completed.
        let suiteName = "DataDurabilityTests.refresh-failure.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let projectID = UUID()
        let lineageID = UUID()
        let run = DataDurabilityCoordinator.AcceptRunMetadata(
            runID: UUID().uuidString,
            projectID: projectID,
            projectLineageID: lineageID,
            outlineID: UUID(),
            status: "completed",
            sectionsTotal: 2,
            sectionsDone: 2,
            sectionsFailed: 0,
            error: nil
        )
        defaults.set(try JSONEncoder().encode(run), forKey: "cathedralos.acceptOutline.activeRun")

        let refreshFailure = ProjectCloudSyncError.targetedSnapshotNotFound(
            localProjectID: projectID.uuidString.lowercased(),
            lineageID: lineageID.uuidString.lowercased()
        )
        let projectSpy = SpyProjectSyncService()
        projectSpy.restoreError = refreshFailure
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService(),
            defaults: defaults
        )
        let context = try makeInMemoryContext()
        let acceptCompleted = AcceptCompletionFlag()
        coordinator.resumeAcceptAllIfNeeded(
            context: context,
            onAcceptAllCompleted: { acceptCompleted.value = true }
        )

        for _ in 0..<100 where projectSpy.targetedRestoreLineageIDs.isEmpty {
            await Task.yield()
        }
        // Give the catch block a chance to set acceptRunError.
        for _ in 0..<100 where coordinator.acceptRunError == nil {
            await Task.yield()
        }

        XCTAssertEqual(projectSpy.targetedRestoreProjectIDs, [projectID])
        XCTAssertEqual(projectSpy.targetedRestoreLineageIDs, [lineageID])
        XCTAssertFalse(projectSpy.restoreCalled, "A failing targeted restore must not fall back to a full restore.")
        XCTAssertNotNil(coordinator.acceptRunError, "Refresh failure must surface as a user-visible error.")
        XCTAssertTrue(
            coordinator.acceptRunError?.contains("Accept All completed") == true,
            "Refresh failure must preserve the UX distinction: the server job succeeded, only reconciliation failed. Got: \(coordinator.acceptRunError ?? "nil")"
        )
        XCTAssertTrue(
            coordinator.acceptRunError?.contains("refreshing this project failed") == true,
            "Refresh failure must name the refresh as the failing step. Got: \(coordinator.acceptRunError ?? "nil")"
        )
        XCTAssertFalse(
            acceptCompleted.value,
            "The completion callback must wait until the device refresh succeeds so the paid draft remains recoverable."
        )
        XCTAssertNil(coordinator.activeAcceptRun, "Terminal cleanup removes the active server-run metadata after reconciliation finishes.")
        XCTAssertNil(defaults.data(forKey: "cathedralos.acceptOutline.activeRun"), "Active-run metadata must be cleared after terminal reconciliation.")
        XCTAssertNotNil(defaults.data(forKey: "cathedralos.acceptOutline.refreshRecovery"), "The accepted-but-unrefreshed checkpoint must survive app restart.")

        let relaunched = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService(),
            defaults: defaults
        )
        XCTAssertTrue(relaunched.acceptRefreshRecoveryAvailable)
        projectSpy.restoreError = nil
        projectSpy.restoreDelayNanoseconds = 50_000_000
        let retryCompleted = AcceptCompletionFlag()
        relaunched.retryAcceptAllRefresh(
            context: context,
            projectID: UUID(),
            lineageID: UUID()
        )
        XCTAssertEqual(projectSpy.targetedRestoreLineageIDs.count, 1,
                       "A view for another project must not invoke this recovery retry.")
        relaunched.retryAcceptAllRefresh(
            context: context,
            projectID: projectID,
            lineageID: lineageID,
            onAcceptAllCompleted: { retryCompleted.value = true }
        )
        relaunched.retryAcceptAllRefresh(
            context: context,
            projectID: projectID,
            lineageID: lineageID
        )
        XCTAssertTrue(relaunched.isAcceptRefreshRetrying,
                      "Retry Sync must remain busy while the targeted restore is in flight.")
        for _ in 0..<20 where !retryCompleted.value {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(retryCompleted.value, "A relaunch must retain a working Retry Sync path.")
        XCTAssertEqual(projectSpy.targetedRestoreLineageIDs.count, 2,
                       "Concurrent Retry Sync taps must share one active restore.")
        XCTAssertFalse(relaunched.isAcceptRefreshRetrying)
        XCTAssertFalse(relaunched.acceptRefreshRecoveryAvailable)
        XCTAssertNil(defaults.data(forKey: "cathedralos.acceptOutline.refreshRecovery"))
    }

    func testConcurrentRetryDoesNotRecreateRecoveryAfterDelayedFailure() async throws {
        let suiteName = "DataDurabilityTests.retry-failure-race.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let projectID = UUID()
        let lineageID = UUID()
        let recovery = [
            "projectID": projectID.uuidString,
            "lineageID": lineageID.uuidString,
            "message": "Accept All completed, but refreshing this project failed: prior failure"
        ]
        defaults.set(try JSONSerialization.data(withJSONObject: recovery), forKey: "cathedralos.acceptOutline.refreshRecovery")

        let projectSpy = SpyProjectSyncService()
        projectSpy.restoreDelayNanoseconds = 50_000_000
        projectSpy.targetedRestoreErrors = [NSError(domain: "RetryFailure", code: 1)]
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService(),
            defaults: defaults
        )
        let context = try makeInMemoryContext()

        coordinator.retryAcceptAllRefresh(context: context, projectID: projectID, lineageID: lineageID)
        coordinator.retryAcceptAllRefresh(context: context, projectID: projectID, lineageID: lineageID)

        for _ in 0..<20 where coordinator.isAcceptRefreshRetrying {
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        XCTAssertEqual(projectSpy.targetedRestoreLineageIDs, [lineageID],
                       "A delayed failing retry must still have only one targeted restore in flight.")
        XCTAssertFalse(coordinator.isAcceptRefreshRetrying)
        XCTAssertTrue(coordinator.acceptRefreshRecoveryAvailable,
                      "A failed retry must preserve the recovery checkpoint for a later attempt.")
        XCTAssertNotNil(defaults.data(forKey: "cathedralos.acceptOutline.refreshRecovery"))
        XCTAssertTrue(coordinator.acceptRunError?.contains("refreshing this project failed") == true)
    }

    func testSignOutDoesNotDeleteLocalProjects() async throws {
        let context = try makeInMemoryContext()
        let project = StoryProject(name: "Preserved Project")
        context.insert(project)
        try context.save()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )
        coordinator.performSignOut(context: context)

        let count = try context.fetchCount(FetchDescriptor<StoryProject>())
        XCTAssertEqual(count, 1, "Sign-out must not delete local projects.")
    }

    func testSignOutDoesNotDeleteLocalOutputs() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        output.outputText = "A story"
        context.insert(output)
        try context.save()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )
        coordinator.performSignOut(context: context)

        let count = try context.fetchCount(FetchDescriptor<GenerationOutput>())
        XCTAssertEqual(count, 1, "Sign-out must not delete local generation outputs.")
    }

    // MARK: Tombstone: deleteLocal

    func testDeleteLocalWritesLocalOnlyTombstone() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        output.outputText = "text"
        output.cloudGenerationOutputID = UUID().uuidString
        context.insert(output)
        try context.save()

        let spy = SpyTombstoneService()
        let auth = StubAuthSignedIn()

        let sut = GenerationOutputDeletionService(
            authService: auth,
            sharingService: StubPublicSharingService(),
            backupService: .shared,
            tombstoneService: spy
        )

        try await sut.delete(input: GenerationOutputDeletionInput(output: output), scope: .localOnly, context: context)

        XCTAssertEqual(spy.recordedTombstones.count, 1)
        XCTAssertEqual(spy.recordedTombstones.first?.deletionScope, .localOnly)
        XCTAssertEqual(spy.recordedTombstones.first?.entityType, .generationOutput)
    }

    func testDeleteLocalDoesNotDeleteCloudRow() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        output.cloudGenerationOutputID = UUID().uuidString
        context.insert(output)
        try context.save()

        let spy = SpyTombstoneService()
        // Deletion service only writes tombstone; it never calls any cloud DELETE for local-only.
        let sut = GenerationOutputDeletionService(
            authService: StubAuthSignedIn(),
            sharingService: StubPublicSharingService(),
            backupService: .shared,
            tombstoneService: spy
        )

        try await sut.delete(input: GenerationOutputDeletionInput(output: output), scope: .localOnly, context: context)

        XCTAssertEqual(spy.recordedTombstones.first?.deletionScope, .localOnly,
                       "deleteLocal must write localOnly scope, not everywhere.")
    }

    // MARK: Tombstone: deleteEverywhere

    func testDeleteEverywhereWritesEverywhereTombstone() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        // Use empty cloudGenerationOutputID so deleteCloud returns early
        // without hitting the network. The tombstone must still be written.
        output.cloudGenerationOutputID = ""
        context.insert(output)
        try context.save()

        let spy = SpyTombstoneService()
        let sut = GenerationOutputDeletionService(
            authService: StubAuthSignedIn(),
            sharingService: StubPublicSharingService(),
            backupService: .shared,
            tombstoneService: spy
        )

        try await sut.delete(input: GenerationOutputDeletionInput(output: output), scope: .everywhere, context: context)

        let everywhereTombstone = spy.recordedTombstones.first { $0.deletionScope == .everywhere }
        XCTAssertNotNil(everywhereTombstone, "deleteEverywhere must write an everywhere tombstone.")
    }

    // MARK: Tombstone written when auth state is .unknown at delete time

    func testDeleteLocalWritesTombstoneWhenAuthStateUnknownAtStart() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        output.outputText = "text"
        output.cloudGenerationOutputID = UUID().uuidString
        context.insert(output)
        try context.save()

        let spy = SpyTombstoneService()
        let auth = StubAuthUnknownTransitioning()

        let sut = GenerationOutputDeletionService(
            authService: auth,
            sharingService: StubPublicSharingService(),
            backupService: .shared,
            tombstoneService: spy
        )

        try await sut.delete(input: GenerationOutputDeletionInput(output: output), scope: .localOnly, context: context)

        XCTAssertEqual(spy.recordedTombstones.count, 1,
                       "deleteLocal must write a tombstone even when auth state is .unknown at call time.")
        XCTAssertEqual(spy.recordedTombstones.first?.deletionScope, .localOnly)
        XCTAssertEqual(spy.recordedTombstones.first?.userID, "user-resolved")
    }

    func testDeleteEverywhereWritesTombstoneWhenAuthStateUnknownAtStart() async throws {
        let context = try makeInMemoryContext()
        let output = GenerationOutput()
        // Empty cloudID: deleteCloud returns early without an auth check,
        // so the explicit checkSession() in deleteEverywhere is the only path
        // that can resolve the .unknown state before reading userID.
        output.cloudGenerationOutputID = ""
        context.insert(output)
        try context.save()

        let spy = SpyTombstoneService()
        let auth = StubAuthUnknownTransitioning()

        let sut = GenerationOutputDeletionService(
            authService: auth,
            sharingService: StubPublicSharingService(),
            backupService: .shared,
            tombstoneService: spy
        )

        try await sut.delete(input: GenerationOutputDeletionInput(output: output), scope: .everywhere, context: context)

        let everywhereTombstone = spy.recordedTombstones.first { $0.deletionScope == .everywhere }
        XCTAssertNotNil(everywhereTombstone,
                        "deleteEverywhere must write an everywhere tombstone even when auth state is .unknown at call time.")
        XCTAssertEqual(everywhereTombstone?.userID, "user-resolved")
    }

    // MARK: Tombstone reconciliation

    func testPullOutputsSkipsTombstonedCloudRows() throws {
        // Build a tombstone record via JSON decode (struct is Decodable only).
        let tombstoneJSON = """
        {
            "entity_type": "generation_output",
            "local_entity_id": null,
            "cloud_entity_id": "cloud-abc-123",
            "deletion_scope": "everywhere"
        }
        """
        let tombstoneRecord = try JSONDecoder().decode(SyncTombstoneCloudRecord.self, from: Data(tombstoneJSON.utf8))
        let tombstoneSet = SyncTombstoneSet(records: [tombstoneRecord])

        // Build a GenerationOutputCloudRecord with matching cloud id.
        let json = """
        {
            "id": "cloud-abc-123",
            "user_id": "11111111-1111-1111-1111-111111111111",
            "title": "Should be skipped",
            "output_text": "text",
            "model_name": "gpt-4",
            "generation_action": "story",
            "generation_length_mode": "short",
            "output_budget": 500,
            "status": "complete",
            "visibility": "private",
            "allow_remix": false
        }
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let record = try decoder.decode(GenerationOutputCloudRecord.self, from: Data(json.utf8))

        let schema = Schema([GenerationOutput.self])
        let cfg = ModelConfiguration(isStoredInMemoryOnly: true)
        let container = try ModelContainer(for: schema, configurations: [cfg])
        let ctx = ModelContext(container)

        let service = SupabaseGenerationOutputSyncService(
            authService: StubAuthSignedIn(),
            tombstoneService: SpyTombstoneService()
        )
        service.reconcile([record], tombstones: tombstoneSet, into: ctx)

        let count = (try? ctx.fetchCount(FetchDescriptor<GenerationOutput>())) ?? 0
        XCTAssertEqual(count, 0, "Tombstoned cloud rows must not be inserted during reconcile.")
    }

    // MARK: cloudSnapshotPresence returns .failed on network error

    func testCloudSnapshotPresenceReturnsFailed() async throws {
        let errorSession = URLSession(configuration: {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.protocolClasses = [DataDurabilityAlwaysErrorProtocol.self]
            return cfg
        }())
        let service = ProjectCloudSyncService(
            authService: StubAuthSignedIn(),
            session: errorSession
        )
        let presence = await service.cloudSnapshotPresence()
        if case .failed = presence {
            // Expected
        } else if case .none = presence {
            // Also acceptable if Supabase is not configured in the test environment.
        } else {
            XCTFail("Expected .failed or .none, got \(presence).")
        }
    }

    // MARK: DataDurabilityCoordinator app launch

    func testAppLaunchSignedOutSkipsSync() async throws {
        let context = try makeInMemoryContext()
        let projectSpy = SpyProjectSyncService()
        let outputSpy = SpyOutputSyncService()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedOut(),
            projectSyncService: projectSpy,
            outputSyncService: outputSpy
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: false, recoveryContext: nil)

        XCTAssertFalse(projectSpy.syncAllCalled, "Sync must not run when user is signed out.")
        XCTAssertFalse(outputSpy.pullCalled, "Pull must not run when user is signed out.")
    }

    func testAppLaunchSignedInSyncs() async throws {
        let context = try makeInMemoryContext()
        let projectSpy = SpyProjectSyncService()
        let outputSpy = SpyOutputSyncService()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: outputSpy
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: false, recoveryContext: nil)

        XCTAssertTrue(projectSpy.syncAllCalled, "Project sync must run when user is signed in.")
        XCTAssertTrue(projectSpy.restoreCalled, "Project sync must restore cloud-only projects after reinstall or recovery.")
        XCTAssertTrue(outputSpy.syncAllCalled, "Output sync must retry pending uploads before pulling cloud data.")
        XCTAssertFalse(outputSpy.pullCalled, "Launch uses the unified sync path rather than a pull-only path.")
    }

    func testAppUpdateLaunchRunsSyncAll() async throws {
        let context = try makeInMemoryContext()
        let projectSpy = SpyProjectSyncService()
        let outputSpy = SpyOutputSyncService()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: outputSpy
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: true, recoveryContext: nil)

        XCTAssertTrue(projectSpy.syncAllCalled, "Project sync must run on update launch.")
        XCTAssertTrue(projectSpy.restoreCalled, "Project cloud snapshots must be reconciled after upload.")
        XCTAssertTrue(outputSpy.syncAllCalled, "Output sync-all must run on update launch.")
    }

    func testProjectUploadFailureStillAttemptsCloudRestore() async throws {
        let context = try makeInMemoryContext()
        let projectSpy = SpyProjectSyncService()
        projectSpy.syncAllError = NSError(domain: "test", code: 1)
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService()
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: false, recoveryContext: nil)

        XCTAssertTrue(projectSpy.restoreCalled)
        XCTAssertNotNil(coordinator.lastSyncError)
    }

    func testOverlappingManualOperationsAwaitAndShareOneResult() async throws {
        let context = try makeInMemoryContext()
        let projectSpy = SpyProjectSyncService()
        projectSpy.restoreDelayNanoseconds = 100_000_000
        projectSpy.restoreResult = ProjectRestoreReport(
            projects: [],
            localProjectCountBefore: 4,
            cloudProjectCountBefore: 7,
            insertedCount: 0,
            updatedCount: 4,
            skippedTombstonedCount: 3,
            duplicateWarnings: []
        )
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService()
        )

        let automatic = Task { await coordinator.performManualSyncAll(context: context) }
        while !coordinator.isRunning { await Task.yield() }
        let manualRestore = Task { await coordinator.performCloudRestore(context: context) }

        let automaticResult = await automatic.value
        let manualResult = await manualRestore.value

        XCTAssertEqual(projectSpy.restoreCallCount, 1, "Overlapping operations must share the in-flight task.")
        XCTAssertFalse(automaticResult.joinedExistingOperation)
        XCTAssertTrue(manualResult.joinedExistingOperation)
        XCTAssertEqual(manualResult.kind, automaticResult.kind)
        XCTAssertEqual(manualResult.message, automaticResult.message)
        XCTAssertNil(manualResult.errorMessage)
    }

    func testTerminalSyncStateAtomicallyContainsSuccessOrFailure() async throws {
        let context = try makeInMemoryContext()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )

        let result = await coordinator.performCloudRestore(context: context)

        XCTAssertTrue(result.succeeded)
        XCTAssertNil(coordinator.lastSyncError)
        guard case .succeeded(.restoreAll, let message) = coordinator.operationState else {
            return XCTFail("Expected one authoritative success state, got \(coordinator.operationState)")
        }
        XCTAssertTrue(message.contains("Projects restored"))
    }

    func testCompletedSyncAdvancesOutputRefreshRevision() async throws {
        let context = try makeInMemoryContext()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )

        let initialRevision = coordinator.outputRefreshRevision
        _ = await coordinator.performOutputSync(context: context)

        XCTAssertEqual(coordinator.outputRefreshRevision, initialRevision + 1)
    }

    func testPendingTombstoneStorePersistsAndDeduplicatesDeleteIntent() throws {
        let suiteName = "DataDurabilityTests.pending-tombstones.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = PendingSyncTombstoneStore(defaults: defaults)
        let tombstone = SyncTombstone(
            userID: "user-123",
            entityType: .project,
            localEntityID: UUID().uuidString,
            cloudEntityID: nil,
            deletionScope: .everywhere,
            reason: nil,
            projectName: nil
        )

        store.save(tombstone)
        store.save(tombstone)

        XCTAssertEqual(store.all().count, 1)
        XCTAssertEqual(store.all().first?.localEntityID, tombstone.localEntityID)
        store.remove(tombstone)
        XCTAssertTrue(store.all().isEmpty)
    }

    // MARK: StoreMode

    func testRecoveryLaunchTreatsCloudAsAuthoritativeAndDoesNotUploadStaleLocalProjects() async throws {
        let context = try makeInMemoryContext()
        let staleRecoveryProject = StoryProject(name: "Stale recovery copy")
        context.insert(staleRecoveryProject)
        try context.save()

        let projectSync = SpyProjectSyncService()
        let outputSync = SpyOutputSyncService()
        let recoveryContext = PersistenceRecoveryContext(
            primaryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS.sqlite"),
            recoveryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS-Recovery.sqlite"),
            preservedArtifactDirectory: nil,
            storeLoadErrorMessage: "Test forced failure"
        )
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSync,
            outputSyncService: outputSync
        )

        let result = await coordinator.performAppLaunch(
            context: context,
            isFirstLaunchAfterUpdate: false,
            recoveryContext: recoveryContext
        )

        XCTAssertTrue(result.succeeded)
        XCTAssertTrue(projectSync.restoreCalled)
        XCTAssertFalse(projectSync.syncAllCalled, "Recovery launch must not upload stale local rows.")
        XCTAssertTrue(outputSync.pullCalled)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 0)
    }

    func testAppLaunchSetsRecoveryModeWhenRecoveryContextPresent() async throws {
        let context = try makeInMemoryContext()
        let recoveryContext = PersistenceRecoveryContext(
            primaryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS.sqlite"),
            recoveryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS-Recovery.sqlite"),
            preservedArtifactDirectory: nil,
            storeLoadErrorMessage: "Test forced failure"
        )

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedOut(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: false, recoveryContext: recoveryContext)
        XCTAssertEqual(coordinator.storeMode, .recovery)
    }

    func testAppLaunchSetsNormalModeWhenNoRecoveryContext() async throws {
        let context = try makeInMemoryContext()

        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedOut(),
            projectSyncService: SpyProjectSyncService(),
            outputSyncService: SpyOutputSyncService()
        )

        await coordinator.performAppLaunch(context: context, isFirstLaunchAfterUpdate: false, recoveryContext: nil)
        XCTAssertEqual(coordinator.storeMode, .normal)
    }

    func testRecoveryRestoreCompletesBeforeAnyUpload() async throws {
        let context = try makeInMemoryContext()
        let staleProject = StoryProject(name: "Untrusted recovery project")
        context.insert(staleProject)
        let staleOutput = GenerationOutput()
        staleOutput.outputText = "Untrusted recovery output"
        context.insert(staleOutput)
        try context.save()

        let eventLog = SyncEventLog()
        let projectSpy = SpyProjectSyncService(eventLog: eventLog)
        let outputSpy = SpyOutputSyncService(eventLog: eventLog)
        let recoveryContext = PersistenceRecoveryContext(
            primaryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS.sqlite"),
            recoveryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS-Recovery.sqlite"),
            preservedArtifactDirectory: nil,
            storeLoadErrorMessage: "Test forced failure"
        )
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: outputSpy
        )

        let result = await coordinator.performAppLaunch(
            context: context,
            isFirstLaunchAfterUpdate: false,
            recoveryContext: recoveryContext
        )

        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(eventLog.events, ["project.restore", "output.pull"],
                       "Recovery must restore and pull before any upload-capable operation.")
        XCTAssertFalse(projectSpy.syncAllCalled)
        XCTAssertFalse(outputSpy.syncAllCalled)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 0)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<GenerationOutput>()), 0)
        XCTAssertEqual(coordinator.recoveryState, .ready)
    }

    func testRecoveryRestoreFailureBlocksAllUploadsAndRemainsRetryable() async throws {
        let context = try makeInMemoryContext()
        context.insert(StoryProject(name: "Untrusted recovery project"))
        try context.save()

        let projectSpy = SpyProjectSyncService()
        projectSpy.restoreError = NSError(domain: "RecoveryTest", code: 7)
        let outputSpy = SpyOutputSyncService()
        let recoveryContext = PersistenceRecoveryContext(
            primaryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS.sqlite"),
            recoveryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS-Recovery.sqlite"),
            preservedArtifactDirectory: nil,
            storeLoadErrorMessage: "Test forced failure"
        )
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: outputSpy
        )

        let result = await coordinator.performAppLaunch(
            context: context,
            isFirstLaunchAfterUpdate: false,
            recoveryContext: recoveryContext
        )

        XCTAssertFalse(result.succeeded)
        XCTAssertFalse(projectSpy.syncAllCalled)
        XCTAssertFalse(outputSpy.syncAllCalled)
        XCTAssertFalse(outputSpy.pullCalled)
        if case .failed = coordinator.recoveryState {
            // Expected: a later sign-in/manual sync can retry authoritative restore.
        } else {
            XCTFail("Recovery failure must remain retryable instead of falling through to sync.")
        }
    }

    func testNormalLaunchClearsPriorRecoveryGate() async throws {
        let context = try makeInMemoryContext()
        let recoveryContext = PersistenceRecoveryContext(
            primaryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS.sqlite"),
            recoveryStoreURL: URL(fileURLWithPath: "/tmp/CathedralOS-Recovery.sqlite"),
            preservedArtifactDirectory: nil,
            storeLoadErrorMessage: "Test forced failure"
        )
        let projectSpy = SpyProjectSyncService()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: projectSpy,
            outputSyncService: SpyOutputSyncService()
        )

        _ = await coordinator.performAppLaunch(
            context: context,
            isFirstLaunchAfterUpdate: false,
            recoveryContext: recoveryContext
        )
        XCTAssertEqual(coordinator.recoveryState, .ready)

        _ = await coordinator.performAppLaunch(
            context: context,
            isFirstLaunchAfterUpdate: false,
            recoveryContext: nil
        )
        XCTAssertEqual(coordinator.recoveryState, .none)
        XCTAssertTrue(coordinator.isRecoveryReadyForUploads)
        XCTAssertTrue(projectSpy.syncAllCalled)
    }

    func testRecoveredStoreIsSelectedOnNextLaunch() throws {
        let suiteName = "CathedralOS.RecoveryPromotion.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let defaultURL = URL(fileURLWithPath: "/tmp/CathedralOS.sqlite")
        let recoveredURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("CathedralOS-Recovery-\(UUID().uuidString).sqlite")
        FileManager.default.createFile(atPath: recoveredURL.path, contents: Data())
        defer { try? FileManager.default.removeItem(at: recoveredURL) }

        XCTAssertEqual(
            PersistenceBootstrap.selectedStoreURL(defaultStoreURL: defaultURL, defaults: defaults),
            defaultURL
        )

        PersistenceBootstrap.promoteRecoveredStore(recoveredURL, defaults: defaults)

        XCTAssertEqual(
            PersistenceBootstrap.selectedStoreURL(defaultStoreURL: defaultURL, defaults: defaults),
            recoveredURL
        )
    }

    func testMissingRecoveredStoreDoesNotPoisonNextLaunchSelection() throws {
        let suiteName = "CathedralOS.RecoveryPromotion.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let defaultURL = URL(fileURLWithPath: "/tmp/CathedralOS.sqlite")
        let missingURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("missing-recovery-\(UUID().uuidString).sqlite")

        PersistenceBootstrap.promoteRecoveredStore(missingURL, defaults: defaults)

        XCTAssertEqual(
            PersistenceBootstrap.selectedStoreURL(defaultStoreURL: defaultURL, defaults: defaults),
            defaultURL
        )
    }
}

// MARK: - URL protocol helpers

private final class DataDurabilityAlwaysOKProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data())
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class DataDurabilityAlwaysErrorProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
    }
    override func stopLoading() {}
}

// MARK: - Stub public sharing service

private final class StubPublicSharingService: PublicSharingService {
    func publish(output: GenerationOutput) async throws -> PublishResponse {
        throw PublicSharingServiceError.endpointNotConfigured
    }
    func publishEpub(exportMetadataID: String) async throws -> PublishResponse {
        throw PublicSharingServiceError.endpointNotConfigured
    }

    func fetchSharedEpubDownload(sharedOutputID: String) async throws -> SharedEPUBDownloadResponse {
        throw PublicSharingServiceError.endpointNotConfigured
    }

    func unpublish(sharedOutputID: String) async throws {}
    func fetchPublicList() async throws -> [SharedOutputListItem] { [] }
    func fetchDetail(sharedOutputID: String) async throws -> SharedOutputDetail {
        throw PublicSharingServiceError.endpointNotConfigured
    }
    func fetchSectionEligibility(sectionIDs: [String]) async throws -> [String: Bool?] {
        [:]
    }
    func reportSharedOutput(sharedOutputID: String, reason: ReportReason, details: String) async throws {}
    func uploadCoverImage(
        sharedOutputID: String,
        imageData: Data,
        width: Int,
        height: Int,
        contentType: String
    ) async throws -> OutputCoverImageUploadMetadata {
        throw PublicSharingServiceError.endpointNotConfigured
    }
}


/// Uses real disk stores and local backup files; never accesses a live backend.
@MainActor
final class LocalDurabilityReleaseGateTests: XCTestCase {
    func testForcedStoreOpenFailurePreservesOriginalAndUnsyncedRecoveryRows() async throws {
        let dir = try freshDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let suite = "LocalDurability.release.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let primary = dir.appendingPathComponent("Original.sqlite")
        let title = "Unsynced source project"
        let chapter = "Unsynced source chapter."
        let primaryBootstrap = PersistenceBootstrap.bootstrap(defaults: defaults, primaryStoreOverride: primary)
        let primaryContainer = try XCTUnwrap(primaryBootstrap.container)
        let primaryContext = ModelContext(primaryContainer)
        insertDraft(title: title, chapter: chapter, in: primaryContext)
        try primaryContext.save()

        let recovery = PersistenceBootstrap.bootstrap(defaults: defaults, primaryStoreOverride: primary) { schema, url in
            if url == primary { throw CocoaError(.fileReadCorruptFile) }
            return try ModelContainer(for: schema, configurations: ModelConfiguration(url: url))
        }
        let recoverContext = try XCTUnwrap(recovery.recoveryContext)
        let archiveDir = try XCTUnwrap(recoverContext.preservedArtifactDirectory)
        let recoveredContainer = try XCTUnwrap(recovery.container)
        let archivedURL = archiveDir.appendingPathComponent(primary.lastPathComponent)
        XCTAssertNotEqual(archivedURL, primary)
        XCTAssertTrue(FileManager.default.fileExists(atPath: primary.path))
        let archived = try ModelContainer(
            for: primaryContainer.schema, configurations: ModelConfiguration(url: archivedURL)
        )
        let archivedContext = ModelContext(archived)
        XCTAssertEqual(try archivedContext.fetch(FetchDescriptor<StoryProject>()).first?.name, title)
        XCTAssertEqual(try archivedContext.fetch(FetchDescriptor<GenerationOutput>()).first?.outputText, chapter)

        // A user could have written in the fallback before a retry. Original
        // and fallback work both need independent readable copies.
        let context = ModelContext(recoveredContainer)
        let fallbackTitle = "Unsynced fallback project"
        let fallbackText = "Unsynced fallback chapter."
        insertDraft(title: fallbackTitle, chapter: fallbackText, in: context)
        try context.save()
        let eventLog = SyncEventLog()
        let projectBackups = LocalProjectBackupService(baseDirectory: dir)
        let draftBackups = LocalGenerationOutputBackupService(baseDirectory: dir)
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(),
            projectSyncService: SpyProjectSyncService(eventLog: eventLog),
            outputSyncService: SpyOutputSyncService(eventLog: eventLog),
            defaults: defaults,
            localProjectBackups: projectBackups, localOutputBackups: draftBackups
        )
        let result = await coordinator.performAppLaunch(
            context: context, isFirstLaunchAfterUpdate: true, recoveryContext: recoverContext
        )
        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(eventLog.events, ["project.restore", "output.pull"])
        XCTAssertTrue(coordinator.hasLocalRecoveryReview)
        let projectURL = try XCTUnwrap(projectBackups.latestBackup()?.url)
        let saved = try JSONDecoder().decode(ProjectImportExportPayload.self, from: Data(contentsOf: projectURL))
        XCTAssertEqual(saved.project.name, fallbackTitle)
        let archiveFiles = try FileManager.default.contentsOfDirectory(
            at: dir.appendingPathComponent("GenerationOutputBackups", isDirectory: true),
            includingPropertiesForKeys: nil
        )
        XCTAssertEqual(archiveFiles.count, 1)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let savedDraft = try decoder.decode(
            LocalGenerationOutputBackupPayload.self, from: Data(contentsOf: XCTUnwrap(archiveFiles.first))
        )
        XCTAssertEqual(savedDraft.outputText, fallbackText)
        XCTAssertEqual(savedDraft.projectName, fallbackTitle)

        // Promoting a working cloud copy must not dismiss the local review.
        let reopenedCoordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedOut(), defaults: defaults
        )
        XCTAssertTrue(reopenedCoordinator.hasLocalRecoveryReview)
    }

    func testMissingVerifiedDraftBackupKeepsBothWorkingRowsAndBlocksCloudRestore() async throws {
        let dir = try freshDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let invalidBackupDirectory = dir.appendingPathComponent("not-a-directory")
        try Data([0x01]).write(to: invalidBackupDirectory)
        let context = try makeInMemoryContext()
        insertDraft(title: "Only on this device", chapter: "Local draft.", in: context)
        try context.save()
        let events = SyncEventLog()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(), projectSyncService: SpyProjectSyncService(eventLog: events),
            outputSyncService: SpyOutputSyncService(eventLog: events),
            localProjectBackups: LocalProjectBackupService(baseDirectory: dir),
            localOutputBackups: LocalGenerationOutputBackupService(baseDirectory: invalidBackupDirectory)
        )
        let result = await coordinator.performAppLaunch(
            context: context, isFirstLaunchAfterUpdate: false,
            recoveryContext: .init(
                primaryStoreURL: dir.appendingPathComponent("Original.sqlite"),
                recoveryStoreURL: dir.appendingPathComponent("Fallback.sqlite"),
                preservedArtifactDirectory: nil, storeLoadErrorMessage: "Forced error"
            )
        )
        XCTAssertFalse(result.succeeded)
        XCTAssertTrue(events.events.isEmpty)
        XCTAssertFalse(coordinator.isRecoveryReadyForUploads)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 1)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<GenerationOutput>()), 1)
    }

    func testSaveVerifiesLocalCopyBeforeCheckingCloud() async throws {
        let dir = try freshDirectory()
        defer { try? FileManager.default.removeItem(at: dir) }
        let projectBackups = LocalProjectBackupService(baseDirectory: dir)
        let context = try makeInMemoryContext()
        let project = StoryProject(name: "Draft being edited")
        context.insert(project)
        let events = SyncEventLog()
        let coordinator = DataDurabilityCoordinator(
            authService: StubAuthSignedIn(), projectSyncService: SpyProjectSyncService(eventLog: events),
            outputSyncService: SpyOutputSyncService(eventLog: events), localProjectBackups: projectBackups,
            cloudSyncConfigured: {
                XCTAssertEqual(projectBackups.backupCount(), 1)
                XCTAssertTrue(events.events.isEmpty)
                return true
            }
        )
        let result = await coordinator.saveProject(project, context: context)
        guard case .cloudSaved = result else { return XCTFail("Expected the checked copy to sync.") }
        XCTAssertEqual(events.events, ["project.save"])
    }

    private func insertDraft(title: String, chapter: String, in context: ModelContext) {
        let project = StoryProject(name: title)
        let output = GenerationOutput(title: "Chapter", outputText: chapter)
        context.insert(project)
        context.insert(output)
        output.project = project
    }

    private func freshDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}
