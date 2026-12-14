import Foundation
import SwiftData
import os

// MARK: - Generation outputs refresh notification

extension Notification.Name {
    /// Posted by `DataDurabilityCoordinator` after any sync operation (manual
    /// or polling) completes. Observed by `OutlineSectionsRegionView` to call
    /// `refreshAllOutputs()` and trigger view body re-evaluation. Decouples the
    /// view refresh from the @State lifecycle, which is the root cause of
    /// the eye button not appearing after polling-driven syncs (the polling
    /// inner Task is `Task.detached` and the view's @State storage can be
    /// released before the Task completes).
    static let cathedralOSGenerationOutputsChanged = Notification.Name(
        "cathedralos.generation_outputs.changed"
    )
}

// MARK: - ProjectSaveResult

/// The outcome of an explicit user-initiated local save and optional sync.
enum ProjectSaveResult {
    /// The project was saved to SwiftData and successfully synced to the cloud.
    case cloudSaved
    /// SwiftData was saved; cloud sync failed — a local backup was written as fallback.
    case localFallback(errorMessage: String)
    /// SwiftData was saved; cloud sync was not attempted (user signed out or not configured)
    /// — a local backup was written.
    case localOnly(reason: String)
    /// SwiftData saved, but the independent recovery copy could not be verified.
    case localUnprotected(errorMessage: String)
    /// The local SwiftData save itself did not succeed.
    case notSaved(errorMessage: String)
}

// MARK: - Accept All status

enum AcceptRunStatus: String, Codable, Equatable {
    case pending
    case running
    case completed
    case failed

    var isActive: Bool {
        self == .pending || self == .running
    }

    var isTerminal: Bool {
        self == .completed || self == .failed
    }
}

struct SuggestionRunMetadata: Codable {
    let projectID: UUID
    // PR 6: canonical stableLineageID owns resume-state identity so that local
    // project UUID drift (delete + recreate, restore from backup, sync race)
    // does not orphan an in-flight or resumable suggestion run. Optional in
    // JSON for backward-compat decode of metadata written before PR 6; new
    // writes always include it.
    let lineageID: UUID?
    let request: OutlineSuggestionRequest
    let idempotencyKey: String
    var runID: String?
    var status: String
    var createdAt: Date
    var updatedAt: Date
    /// Last authoritative backend checkpoint observed by the client. These
    /// fields are optional so metadata written by older app versions decodes.
    var serverStage: String?
    var serverRecoveryState: String?
    var serverCompletedStages: [String]?
    var serverAttemptCount: Int?
    var serverUpdatedAt: String?
    var serverLeaseExpiresAt: String?

    var isActive: Bool {
        status == "starting" || status == "pending" || status == "running" ||
            status == "generating" || status == "reconnecting" ||
            status == "connection_unavailable" || status == "recovery_pending"
    }
}

struct CompletedSuggestionRun {
    let projectID: UUID
    let result: OutlineSuggestionResult
    let idempotencyKey: String
    let modelID: String?
    let reasoningEffort: String?
    /// True when the server saved billable suggestions but a later validation
    /// stage failed. The user may review/accept the saved work without a new
    /// generation charge.
    let isRecoverableDraft: Bool
    /// Server failure classification retained so the UI can explain why a
    /// saved draft stopped without implying that no charge occurred.
    let failureCode: String?
    let failureMessage: String?
}

struct SuggestionRunFailure: Equatable {
    let projectID: UUID
    let message: String
}

// MARK: - DataDurabilityCoordinator
//
// Central coordinator for cloud-first data lifecycle events.
//
// Policy:
//   Cloud  = durable source of truth for signed-in users.
//   SwiftData = local cache / editing store.
//   Local JSON backups = emergency fallback only.
//
// This coordinator is the single entry-point for lifecycle hooks so that
// sync calls are never scattered across arbitrary views.  Individual
// services (ProjectCloudSyncService, SupabaseGenerationOutputSyncService,
// LocalProjectBackupService, LocalGenerationOutputBackupService) continue
// to own their logic; this coordinator orchestrates call order.

@MainActor
final class DataDurabilityCoordinator: ObservableObject {

    /// A foregrounded app must not leave Suggest Sections locked forever when
    /// a persisted run stopped receiving status updates. The server job is
    /// left intact; this only releases the local UI lock so the user can
    /// choose a model and start a new request.
    static let staleSuggestionRunInterval: TimeInterval = 60
    // A successful nonterminal status check must not immediately issue another GET.
    // This polling only updates the UI; the backend and watchdog own execution.
    static let suggestionStatusPollIntervalNanoseconds: UInt64 = 4_000_000_000

    enum SyncOperationKind: String, Equatable {
        case appLaunch
        case signIn
        case syncAll
        case syncOutputs
        case restoreAll
        case restoreDeletedProjects
        case refreshSession

        var progressMessage: String {
            switch self {
            case .syncAll, .appLaunch, .signIn:
                return "Uploading projects and reconciling sections on the server…"
            case .restoreAll, .restoreDeletedProjects:
                return "Restoring from cloud…"
            default:
                return "Syncing…"
            }
        }
    }

    enum SyncOperationState: Equatable {
        case idle
        case running(SyncOperationKind)
        case succeeded(SyncOperationKind, message: String)
        case failed(SyncOperationKind, message: String)
    }

    struct SyncOperationResult: Equatable {
        let kind: SyncOperationKind
        let message: String?
        let errorMessage: String?
        let joinedExistingOperation: Bool

        var succeeded: Bool { errorMessage == nil }
    }

    // MARK: - Shared instance

    static let shared = DataDurabilityCoordinator()

    // MARK: - Published state

    @Published private(set) var isRunning = false
    @Published private(set) var operationState: SyncOperationState = .idle
    @Published private(set) var lastSyncStartedAt: Date?
    @Published private(set) var lastSyncFinishedAt: Date?
    @Published private(set) var lastSyncError: String?
    /// Monotonically increases after each completed sync operation. Unlike a
    /// transient notification, this state remains observable when a view is
    /// recreated or temporarily unsubscribed.
    @Published private(set) var outputRefreshRevision: UInt = 0
    /// Latest status for the most recent generation run. Updated by
    /// `startPolling` on the coordinator's detached polling Task and persisted
    /// by project lineage so it survives view destruction and app relaunch.
    @Published private(set) var activeRunStatus: RunOutlineStatus?
    /// User-visible state when the server run is alive but status polling is failing.
    @Published private(set) var activeRunPollingError: String?
    @Published private(set) var activeRunProjectLineageID: UUID?
    /// Completed run IDs dismissed by the user-facing status banner. This is
    /// persisted because the banner can be rebuilt when SwiftUI recreates the
    /// project screen.
    @Published private(set) var dismissedCompletedRunIDs: Set<String>
    @Published private(set) var storeMode: StoreMode = .normal
    @Published private(set) var storePath: String?
    @Published private(set) var recoveryState: RecoveryState = .none
    /// Cloud restore does not prove that unsynced work was recovered.
    @Published private(set) var hasLocalRecoveryReview = false
    private static let localRecoveryReviewKey = "cathedralos.localRecoveryReview.pending"

    // MARK: - Types

    enum StoreMode: String {
        case normal
        case recovery
    }

    enum RecoveryState: Equatable {
        case none
        case pending
        case restoring
        case ready
        case failed(message: String)

        var requiresAuthoritativeRestore: Bool {
            switch self {
            case .pending, .restoring, .failed:
                return true
            case .none, .ready:
                return false
            }
        }

        var allowsCloudUploads: Bool {
            self == .none || self == .ready
        }
    }

    // MARK: - Dependencies

    private let authService: any AuthService
    private let projectSyncService: any ProjectCloudSyncServiceProtocol
    private let outputSyncService: any GenerationOutputSyncServiceProtocol
    private let localProjectBackups: LocalProjectBackupService
    private let localOutputBackups: LocalGenerationOutputBackupService
    private let cloudSyncConfigured: @MainActor () -> Bool

    private let logger = Logger(subsystem: "CathedralOS", category: "DataDurability")
    private var activeOperation: Task<SyncOperationResult, Never>?
    private var authoritativeRecoveryTask: Task<SyncOperationResult, Never>?
    private let runStatusDefaults: UserDefaults
    private let acceptRunDefaults: UserDefaults
    private let suggestionRunDefaults: UserDefaults
    private var suggestionPollingTasks: [UUID: Task<Void, Never>] = [:]

    @Published private(set) var activeSuggestionRuns: [UUID: SuggestionRunMetadata] = [:]
    @Published private(set) var completedSuggestionRun: CompletedSuggestionRun?
    @Published private(set) var suggestionRunFailure: SuggestionRunFailure?
    @Published private(set) var suggestionRunRevision: UInt = 0

    private static let suggestionRunPrefix = "cathedralos.outlineSuggestion.run."
    // PR 6: lineage-owned resume-state key. New writes go here; legacy
    // project-keyed entries are still read as a fallback during migration.
    private static let lineageRunPrefix = "cathedralos.outlineSuggestion.lineage."
    // Explicit Delete All → Suggest actions advance this generation so a
    // deliberately fresh empty-outline request cannot reuse an older
    // completed run with the same recipe/arc identity.
    private static let suggestionGenerationPrefix = "cathedralos.outlineSuggestion.generation."

    private static func suggestionRunKey(for projectID: UUID) -> String {
        "\(suggestionRunPrefix)\(projectID.uuidString)"
    }

    private static func lineageRunKey(for lineageID: UUID) -> String {
        "\(lineageRunPrefix)\(lineageID.uuidString)"
    }

    private static func suggestionGenerationKey(for lineageID: UUID) -> String {
        "\(suggestionGenerationPrefix)\(lineageID.uuidString)"
    }

    private static func runStatusKey(for projectLineageID: UUID) -> String {
        "cathedralos.runOutline.status.\(projectLineageID.uuidString)"
    }

    private static let dismissedCompletedRunIDsKey = "cathedralos.runOutline.dismissedCompletedRunIDs"

    // MARK: - Init

    init(
        authService: any AuthService = BackendAuthService.shared,
        projectSyncService: any ProjectCloudSyncServiceProtocol = ProjectCloudSyncService.shared,
        outputSyncService: any GenerationOutputSyncServiceProtocol = SupabaseGenerationOutputSyncService.shared,
        defaults: UserDefaults = .standard,
        localProjectBackups: LocalProjectBackupService = .shared,
        localOutputBackups: LocalGenerationOutputBackupService = .shared,
        cloudSyncConfigured: @escaping @MainActor () -> Bool = { SupabaseConfiguration.isConfigured }
    ) {
        self.authService = authService
        self.projectSyncService = projectSyncService
        self.outputSyncService = outputSyncService
        self.localProjectBackups = localProjectBackups
        self.localOutputBackups = localOutputBackups
        self.cloudSyncConfigured = cloudSyncConfigured
        self.hasLocalRecoveryReview = defaults.bool(forKey: Self.localRecoveryReviewKey)
        self.runStatusDefaults = defaults
        self.acceptRunDefaults = defaults
        self.suggestionRunDefaults = defaults
        self.dismissedCompletedRunIDs = Set(
            defaults.stringArray(forKey: Self.dismissedCompletedRunIDsKey) ?? []
        )
        if let data = defaults.data(forKey: Self.acceptRefreshRecoveryKey),
           let recovery = try? JSONDecoder().decode(AcceptRefreshRecovery.self, from: data) {
            self.acceptRefreshRecovery = recovery
            self.acceptRefreshRecoveryAvailable = true
            self.acceptRunError = recovery.message
        }
    }

    // MARK: - Lifecycle entry-points

    /// Call once at app launch, after the SwiftData store has been opened.
    /// - Parameters:
    ///   - context: The live `ModelContext` from the opened store.
    ///   - isFirstLaunchAfterUpdate: True when the app build changed since last launch.
    ///   - recoveryContext: Non-nil when the primary store failed and a recovery store is in use.
    func performAppLaunch(
        context: ModelContext,
        isFirstLaunchAfterUpdate: Bool,
        recoveryContext: PersistenceRecoveryContext?
    ) async -> SyncOperationResult {

        storeMode = recoveryContext != nil ? .recovery : .normal
        let storeURL = context.container.configurations.first?.url
        storePath = storeURL?.path
        // A prior build may already have promoted a recovered store. Surface
        // the review once for those devices too; don't reopen a dismissed note
        // on each ordinary launch.
        let isPromotedRecoveryStore = storeURL.map {
            $0.lastPathComponent == "CathedralOS-Recovery.sqlite" ||
                $0.lastPathComponent.hasPrefix("CathedralOS-Recovered-")
        } ?? false
        if recoveryContext != nil ||
            (isPromotedRecoveryStore && runStatusDefaults.object(forKey: Self.localRecoveryReviewKey) == nil) {
            hasLocalRecoveryReview = true
            runStatusDefaults.set(true, forKey: Self.localRecoveryReviewKey)
        }
        if recoveryContext != nil {
            recoveryState = .pending
        } else {
            recoveryState = .none
        }
        if case .unknown = authService.authState {
            await authService.checkSession()
        }

        if isFirstLaunchAfterUpdate && recoveryContext == nil {
            logger.log("App-update launch: creating local backups before sync.")
            localProjectBackups.backupAllProjects(in: context)
            localOutputBackups.backupAllOutputs(in: context)
        }

        guard authService.authState.isSignedIn else {
            logger.log("App launch: user not signed in, skipping cloud sync.")
            return SyncOperationResult(kind: .appLaunch, message: nil, errorMessage: nil, joinedExistingOperation: false)
        }

        if let recoveryResult = await performAuthoritativeRecoveryRestoreIfNeeded(context: context) {
            guard recoveryResult.succeeded else {
                return retag(recoveryResult, as: .appLaunch)
            }
        }

        // A persisted Accept All job owns the project's snapshot until its
        // terminal reconciliation finishes. It is safe to sync only after any
        // pending recovery has completed successfully.
        if hasPersistedAcceptRun || acceptRefreshRecovery != nil {
            return await runOperation(kind: .appLaunch) {
                try await self.outputSyncService.syncAll(in: context)
                return "Cloud output sync complete; Accept All reconciliation is in progress."
            }
        }

        if recoveryContext != nil {
            return SyncOperationResult(
                kind: .appLaunch,
                message: "Cloud copy restored. Review Local Backups for work that hadn’t synced.",
                errorMessage: nil,
                joinedExistingOperation: false
            )
        }

        return await runOperation(kind: .appLaunch) {
            try await self.syncAllData(in: context)
            return "Cloud sync complete."
        }
    }

    /// Runs the single restore-first operation required before any upload from
    /// a recovery store. The task is shared by app launch, first sign-in,
    /// manual sync, output sync, and project-save paths.
    @discardableResult
    private func performAuthoritativeRecoveryRestoreIfNeeded(
        context: ModelContext
    ) async -> SyncOperationResult? {
        guard recoveryState.requiresAuthoritativeRestore else { return nil }
        if let authoritativeRecoveryTask {
            return await authoritativeRecoveryTask.value
        }
        guard authService.authState.isSignedIn else {
            return SyncOperationResult(
                kind: .restoreAll,
                message: nil,
                errorMessage: "Recovery is pending. Sign in before cloud synchronization.",
                joinedExistingOperation: false
            )
        }

        recoveryState = .restoring
        let task = Task { @MainActor in
            let result = await self.runOperation(kind: .restoreAll) {
                let removedCount = try self.clearRecoveryStoreBeforeCloudRestore(context: context)
                let report = try await self.projectSyncService.restoreAllProjects(
                    into: context,
                    includeTombstoned: false
                )
                try await self.outputSyncService.pullOutputs(into: context)
                self.logger.log(
                    "Recovery cloud restore complete: removed_local=\(removedCount, privacy: .public) cloud_rows=\(report.cloudProjectCountBefore, privacy: .public) inserted=\(report.insertedCount, privacy: .public) skipped_tombstoned=\(report.skippedTombstonedCount, privacy: .public)"
                )
                return "Cloud copy restored. Review Local Backups for work that hadn’t synced."
            }
            // Joining an unrelated sync is not evidence that this recovery ran.
            guard !result.joinedExistingOperation else {
                return SyncOperationResult(
                    kind: .restoreAll, message: nil,
                    errorMessage: "Recovery is waiting for another sync. Your local work was not replaced.",
                    joinedExistingOperation: false
                )
            }
            return result
        }
        authoritativeRecoveryTask = task
        let result = await task.value
        authoritativeRecoveryTask = nil
        recoveryState = result.succeeded
            ? .ready
            : .failed(message: result.errorMessage ?? "Recovery restore failed.")
        return result
    }

    var isRecoveryReadyForUploads: Bool { recoveryState.allowsCloudUploads }

    func acknowledgeLocalRecoveryReview() {
        hasLocalRecoveryReview = false
        runStatusDefaults.set(false, forKey: Self.localRecoveryReviewKey)
    }

    private enum LocalRecoveryCheckpointError: LocalizedError {
        case notVerified
        var errorDescription: String? {
            "The app couldn’t verify a recovery copy. Nothing was removed; free device space before retrying."
        }
    }

    /// Recovery stores are untrusted remnants of the failed primary store.
    /// Never upload their rows before cloud restore: a stale row with drifted
    /// local/lineage IDs can recreate a project that was already deleted.
    /// The original store artifacts and JSON backups remain available through
    /// the recovery UI if a local-only project needs manual recovery.
    @discardableResult
    private func clearRecoveryStoreBeforeCloudRestore(context: ModelContext) throws -> Int {
        let projects = try context.fetch(FetchDescriptor<StoryProject>())
        let outputs = try context.fetch(FetchDescriptor<GenerationOutput>())
        guard !projects.isEmpty || !outputs.isEmpty else { return 0 }

        // Keep every readable project and draft before replacing the working
        // store. Never upload these copies automatically, even if cloud has
        // no matching identity, because the project may have been deleted.
        for project in projects {
            guard localProjectBackups.backup(project: project, context: context, retainAllVersions: true) != nil else {
                throw LocalRecoveryCheckpointError.notVerified
            }
        }
        for output in outputs {
            guard localOutputBackups.backup(output: output, retainAllVersions: true) != nil else {
                throw LocalRecoveryCheckpointError.notVerified
            }
        }

        for project in projects {
            context.delete(project)
        }
        for output in outputs {
            context.delete(output)
        }
        do {
            try context.save()
        } catch {
            context.rollback()
            throw error
        }
        return projects.count
    }

    /// Call after a successful sign-in.
    func performSignInSync(context: ModelContext) async -> SyncOperationResult {
        logger.log("Sign-in sync: pulling and pushing data.")
        if let recoveryResult = await performAuthoritativeRecoveryRestoreIfNeeded(context: context) {
            guard recoveryResult.succeeded else { return retag(recoveryResult, as: .signIn) }
        }
        return await runOperation(kind: .signIn) {
            try await self.syncAllData(in: context)
            return "Cloud sync complete."
        }
    }

    /// Call when the user signs out.  Does NOT delete local data.
    func performSignOut(context: ModelContext) {
        // Sign-out only clears auth; local projects, outputs, and backups are preserved.
        logger.log("Sign-out: preserving local data, clearing sync state.")
        lastSyncError = nil
        operationState = .idle
    }

    /// Call on explicit "Sync Everything" user action.
    func performManualSyncAll(context: ModelContext) async -> SyncOperationResult {
        if let recoveryResult = await performAuthoritativeRecoveryRestoreIfNeeded(context: context) {
            guard recoveryResult.succeeded else { return retag(recoveryResult, as: .syncAll) }
        }
        return await runOperation(kind: .syncAll) {
            try await self.syncAllData(in: context)
            return "Cloud sync complete. Server-side project reconciliation finished."
        }
    }

    func performOutputSync(context: ModelContext) async -> SyncOperationResult {
        if let recoveryResult = await performAuthoritativeRecoveryRestoreIfNeeded(context: context) {
            guard recoveryResult.succeeded else { return retag(recoveryResult, as: .syncOutputs) }
        }
        return await runOperation(kind: .syncOutputs) {
            try await self.outputSyncService.syncAll(in: context)
            return "Generated outputs synced."
        }
    }

    func performCloudRestore(context: ModelContext, includeDeletedProjects: Bool = false) async -> SyncOperationResult {
        if let recoveryResult = await performAuthoritativeRecoveryRestoreIfNeeded(context: context) {
            guard recoveryResult.succeeded else {
                let kind: SyncOperationKind = includeDeletedProjects ? .restoreDeletedProjects : .restoreAll
                return retag(recoveryResult, as: kind)
            }
        }
        let kind: SyncOperationKind = includeDeletedProjects ? .restoreDeletedProjects : .restoreAll
        return await runOperation(kind: kind) {
            let report = try await self.projectSyncService.restoreAllProjects(
                into: context,
                includeTombstoned: includeDeletedProjects
            )
            if !includeDeletedProjects {
                try await self.outputSyncService.pullOutputs(into: context)
            }
            let prefix = includeDeletedProjects ? "Restored deleted cloud projects: " : ""
            return prefix + report.summaryMessage
        }
    }

    func performSessionRefresh() async -> SyncOperationResult {
        await runOperation(kind: .refreshSession) {
            try await self.authService.refreshSession()
            return "Session refreshed."
        }
    }

    // MARK: - Durable Accept All polling

    struct AcceptRunMetadata: Codable, Equatable {
        let runID: String
        let projectID: UUID
        let projectLineageID: UUID
        let outlineID: UUID
        var status: String
        var sectionsTotal: Int
        var sectionsDone: Int
        var sectionsFailed: Int
        var error: String?
        var acceptedSectionIDs: [UUID]? = nil
        var acceptedSectionContent: [AcceptedOutlineSectionContent]? = nil
        var acceptanceRevision: UUID? = nil
        var suggestionRunID: String? = nil

        var typedStatus: AcceptRunStatus? { AcceptRunStatus(rawValue: status) }
        var isActive: Bool { typedStatus?.isActive == true }
        var isTerminal: Bool { typedStatus?.isTerminal == true }
    }

    enum AcceptReviewState: Equatable {
        case submitting
        case running(done: Int, total: Int, reconnecting: Bool)
        case restoring
        case failed(String)
        case savedNeedsSync
        case syncingSaved
        case synced
    }

    private struct AcceptReviewIdentity: Codable, Hashable {
        let lineageID: UUID
        let outlineID: UUID
        let suggestionRunID: String?

        init(lineageID: UUID, outlineID: UUID, suggestionRunID: String?) {
            self.lineageID = lineageID
            self.outlineID = outlineID
            self.suggestionRunID = suggestionRunID?.lowercased()
        }

        init(_ run: AcceptRunMetadata) {
            self.init(lineageID: run.projectLineageID, outlineID: run.outlineID, suggestionRunID: run.suggestionRunID)
        }
    }

    private struct AcceptReviewFailureRecord: Codable {
        let identity: AcceptReviewIdentity
        let message: String
    }

    private static let acceptReviewFailuresKey = "cathedralos.acceptOutline.reviewFailures"
    @Published private var acceptReviewStates: [AcceptReviewIdentity: AcceptReviewState] = [:]

    private var savedAcceptReviewFailures: [AcceptReviewFailureRecord] {
        guard let data = acceptRunDefaults.data(forKey: Self.acceptReviewFailuresKey) else { return [] }
        return (try? JSONDecoder().decode([AcceptReviewFailureRecord].self, from: data)) ?? []
    }

    func acceptReviewState(projectLineageID: UUID, outlineID: UUID, suggestionRunID: String?) -> AcceptReviewState? {
        let key = AcceptReviewIdentity(lineageID: projectLineageID, outlineID: outlineID, suggestionRunID: suggestionRunID)
        if let recovery = acceptRefreshRecovery,
           recovery.lineageID == key.lineageID,
           recovery.outlineID == key.outlineID,
           (recovery.suggestionRunID?.lowercased() == key.suggestionRunID ||
               (recovery.suggestionRunID == nil && suggestionRunID.map { wasAcceptedSuggestionRun($0) } == true)) {
            return isAcceptRefreshRetrying ? .syncingSaved : .savedNeedsSync
        }
        if let current = acceptReviewStates[key] { return current }
        if suggestionRunID.map({ wasAcceptedSuggestionRun($0) }) != true,
           let saved = savedAcceptReviewFailures.first(where: { $0.identity == key }) {
            return .failed(saved.message)
        }
        return nil
    }

    private func publishAcceptReviewState(_ state: AcceptReviewState, for key: AcceptReviewIdentity) {
        acceptReviewStates[key] = state
        // Only sanitized actionable failures are kept across launch; active
        // acceptance and Retry Sync use the coordinator’s durable receipts.
        var saved = savedAcceptReviewFailures
        let priorCount = saved.count
        saved.removeAll { $0.identity == key }
        if case .failed(let message) = state {
            saved.append(.init(identity: key, message: message))
        } else if priorCount == saved.count {
            return
        }
        if let data = try? JSONEncoder().encode(Array(saved.suffix(20))) {
            acceptRunDefaults.set(data, forKey: Self.acceptReviewFailuresKey)
        }
    }

    nonisolated static func isMissingServerStoryShape(_ error: Error) -> Bool {
        guard let server = error as? SectionEmbedError,
              case .serverError(409, let body) = server,
              let data = body?.data(using: .utf8) else { return false }
        struct AcceptErrorBody: Decodable { let errorCode: String }
        return (try? JSONDecoder().decode(AcceptErrorBody.self, from: data))?.errorCode == "story_shape_beats_missing"
    }

    nonisolated static func acceptReviewFailureMessage(_ detail: String) -> String {
        let normalized = detail.lowercased()
        if normalized.contains("story_shape_beats_missing") || normalized.contains("beat_without_arc") || normalized.contains("beat_not_in_arc") ||
           normalized.contains("beat_foreign_arc") || normalized.contains("story arc") || normalized.contains("story shape") {
            return "Story Shape could not be matched to this draft. Close this review, open and save Story Shape, then reopen the same draft and retry."
        }
        if normalized.contains("recipe_project_mismatch") || normalized.contains("suggestion_run_mismatch") ||
           normalized.contains("suggestion_recipe_mismatch") || normalized.contains("suggestion_selection_mismatch") ||
           normalized.contains("lineage_mismatch") || normalized.contains("idempotency_conflict") {
            return "This draft no longer matches the current project state. Reopen the project and review the saved draft before retrying."
        }
        if normalized.contains("sign in") || normalized.contains("not_authenticated") || normalized.contains("server error 401") {
            return "Sign in again, then return to this draft and tap Retry Accept."
        }
        if normalized.contains("another accept all") || normalized.contains("already starting") ||
           normalized.contains("already in progress") {
            return "Another acceptance is in progress. Wait for it to finish, then tap Retry Accept."
        }
        if normalized.contains("recovery must finish") || normalized.contains("refresh recovery is pending") {
            return "Finish syncing the other project before retrying this draft."
        }
        return "Couldn’t confirm acceptance. Tap Retry Accept to submit the same draft without generating another outline."
    }

    @Published private(set) var activeAcceptRun: AcceptRunMetadata?
    @Published private(set) var acceptRunError: String?
    @Published private(set) var acceptRefreshRecoveryAvailable = false
    @Published private(set) var isAcceptRefreshRetrying = false
    @Published private(set) var acceptRunRevision: UInt = 0
    /// Bumped immediately when Accept All is tapped so the UI can show a busy
    /// state during syncArc()/POST before the server returns a run ID. Pair
    /// with `acceptRunError` to render pre-POST failure instead of a silent
    /// dead button.
    @Published private(set) var acceptRunInitiationRevision: UInt = 0
    /// True from the moment Accept All is tapped until the coordinator either
    /// owns a live server run or surfaces a refusal/error. Prevents duplicate
    /// taps from creating concurrent jobs.
    @Published private(set) var isAcceptRunInitiating: Bool = false
    internal var acceptPollingTask: Task<Void, Never>?
    private static let acceptRunKey = "cathedralos.acceptOutline.activeRun"
    private static let acceptRefreshRecoveryKey = "cathedralos.acceptOutline.refreshRecovery"

    private struct AcceptRefreshRecovery: Codable {
        let projectID: UUID
        let lineageID: UUID
        var message: String
        var outlineID: UUID? = nil
        var acceptedSectionIDs: [UUID]? = nil
        var acceptedSectionContent: [AcceptedOutlineSectionContent]? = nil
        var acceptanceRevision: UUID? = nil
        var suggestionRunID: String? = nil

        var reviewIdentity: AcceptReviewIdentity? {
            outlineID.map { AcceptReviewIdentity(lineageID: lineageID, outlineID: $0, suggestionRunID: suggestionRunID) }
        }
    }

    private static let acceptedSuggestionRunsKey = "cathedralos.acceptOutline.consumedSuggestionRuns"

    func wasAcceptedSuggestionRun(_ runID: String) -> Bool {
        acceptRunDefaults.stringArray(forKey: Self.acceptedSuggestionRunsKey)?.contains(runID.lowercased()) == true
    }

    private func recordAcceptedSuggestionRun(_ runID: String?) {
        guard let runID, !wasAcceptedSuggestionRun(runID) else { return }
        var runs = acceptRunDefaults.stringArray(forKey: Self.acceptedSuggestionRunsKey) ?? []
        runs.append(runID.lowercased())
        acceptRunDefaults.set(Array(runs.suffix(200)), forKey: Self.acceptedSuggestionRunsKey)
    }

    private enum AcceptSyncError: LocalizedError {
        case acceptedSectionsNotRestored
        case uploadWaitingForAcceptedOutline

        var errorDescription: String? {
            switch self {
            case .acceptedSectionsNotRestored: return "The current cloud snapshot does not yet include every accepted section."
            case .uploadWaitingForAcceptedOutline: return "Outline saved. Retry Sync before uploading this device’s projects."
            }
        }
    }

    private func verifyAcceptedSections(
        _ expectedIDs: [UUID]?,
        expectedContent: [AcceptedOutlineSectionContent]?,
        acceptedRevision: UUID?,
        outlineID: UUID?,
        in context: ModelContext
    ) throws {
        // Older backend versions did not include a write receipt.
        guard let expectedIDs, let outlineID else { return }
        let stored = try context.fetch(FetchDescriptor<OutlineSection>()).filter {
            $0.outline?.id == outlineID && $0.status != "deleted"
        }
        let rendered = Dictionary(stored.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let acceptedIDs = Set(expectedIDs)
        guard !acceptedIDs.isEmpty, acceptedIDs.isSubset(of: Set(rendered.keys)) else {
            throw AcceptSyncError.acceptedSectionsNotRestored
        }
        if acceptedRevision != nil {
            guard let observedRevision = stored.first?.outline?.acceptanceRevision,
                  observedRevision == acceptedRevision || expectedContent != nil else {
                throw AcceptSyncError.acceptedSectionsNotRestored
            }
            // A newer complete snapshot may include the entire earlier
            // revision; its content receipt is checked below rather than
            // keeping an already restored outline stuck on Retry Sync.
        }
        if let expectedContent {
            guard Set(expectedContent.map(\.id)) == acceptedIDs,
                  expectedContent.allSatisfy({ receipt in
                      guard let section = rendered[receipt.id] else { return false }
                      return section.position == receipt.position &&
                          AcceptedOutlineSectionContent.summaryDigest(section.coreSummary) == receipt.coreDigest &&
                          AcceptedOutlineSectionContent.summaryDigest(section.expandedSummary) == receipt.expandedDigest
                  }) else {
                throw AcceptSyncError.acceptedSectionsNotRestored
            }
        }
    }

    private var acceptRefreshRecovery: AcceptRefreshRecovery? = nil

    /// Available while the restore callback is reconciling the SwiftUI view.
    var restoringAcceptedOutlineID: UUID? {
        activeAcceptRun?.outlineID ?? acceptRefreshRecovery?.outlineID
    }

    var acceptRefreshRecoveryProjectIdentity: (projectID: UUID, lineageID: UUID)? {
        guard let recovery = acceptRefreshRecovery else { return nil }
        return (recovery.projectID, recovery.lineageID)
    }

    func acceptRefreshRecoveryMatches(projectID _: UUID, lineageID: UUID) -> Bool {
        guard let recovery = acceptRefreshRecovery else { return false }
        // The stable lineage is the canonical project identity across local
        // UUID drift. A matching local UUID alone is not enough to authorize
        // a view's callback for this recovery checkpoint.
        return recovery.lineageID == lineageID
    }

    /// Starts the server-owned Accept All job. The task and all completion work
    /// belong to this coordinator, so dismissing the review sheet cannot cancel
    /// reconciliation.
    ///
    /// Refuses never silently. If a same-outline run is already terminal/stale
    /// it is reconciled first and the requested run is allowed to proceed.
    /// If a different outline/project run is active, the refusal is surfaced
    /// with full diagnostics so the UI can show the user exactly why their
    /// tap did not start a new server job.
    ///
    /// Pre-PR-540 behaviour preserved for valid (no-conflict) requests:
    /// `acceptPollingTask` owns the lifecycle; the review sheet cannot cancel
    /// reconciliation by dismissing.
    func beginAcceptAll(
        edgeFunctionURL: URL,
        outlineID: UUID,
        projectID: UUID,
        projectLineageID: UUID,
        suggestions: [OutlineSuggestion],
        startingPosition: Int,
        idempotencyKey: String,
        sourceRecipe: PromptPackExportPayload,
        storyBlueprint: JSONValue? = nil,
        planningPath: String? = nil,
        suggestionRunID: String? = nil,
        context: ModelContext,
        service: any SectionEmbedServicing = SectionEmbedService(),
        repairMissingStoryShape: (@MainActor () async throws -> Void)? = nil,
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) {
        let identity = AcceptReviewIdentity(lineageID: projectLineageID, outlineID: outlineID, suggestionRunID: suggestionRunID)
        func refuse(_ message: String) {
            reportAcceptRunError(message)
            if acceptReviewStates[identity] == nil || !isAcceptRunInitiating && activeAcceptRun.map(AcceptReviewIdentity.init) != identity {
                publishAcceptReviewState(.failed(Self.acceptReviewFailureMessage(message)), for: identity)
            }
        }
        // Checkpoint 1: Accept All tapped.
        logger.log("accept_all: tapped outline=\(outlineID.uuidString, privacy: .public) project=\(projectID.uuidString, privacy: .public)")

        // A live initiation has no server run ID yet, so activeAcceptRun is
        // intentionally nil. Do not mistake its polling task for stale state
        // and cancel the in-flight POST on a duplicate tap.
        if isAcceptRunInitiating {
            refuse("Accept All is already starting for this outline.")
            return
        }

        // Cross-outline / cross-project guard. If the coordinator already owns
        // an active run for a DIFFERENT project or outline, refuse explicitly
        // with diagnostics rather than silently returning.
        if let existing = activeAcceptRun, existing.isActive,
           existing.projectLineageID != projectLineageID || existing.outlineID != outlineID {
            logger.error("accept_all: refused due to in-flight run existing_run=\(existing.runID, privacy: .public) existing_status=\(existing.status, privacy: .public) existing_project=\(existing.projectLineageID.uuidString, privacy: .public) existing_outline=\(existing.outlineID.uuidString, privacy: .public) requested_project=\(projectLineageID.uuidString, privacy: .public) requested_outline=\(outlineID.uuidString, privacy: .public)")
            refuse("Another Accept All is in progress. Wait for it to finish, or restart the app to clear it.")
            return
        }
        // Same-project/outline guard: if there is an active run for the same
        // outline, refuse explicitly. The user can dismiss the active run
        // first via resumeAcceptAllIfNeeded reconciliation, but a fresh tap
        // must never silently no-op.
        if let existing = activeAcceptRun, existing.isActive,
           existing.projectLineageID == projectLineageID, existing.outlineID == outlineID {
            logger.log("accept_all: refused due to same-outline active run run=\(existing.runID, privacy: .public) status=\(existing.status, privacy: .public)")
            refuse("Accept All is already in progress for this outline.")
            return
        }
        // A completed server Accept All may still have a device-refresh
        // checkpoint. Do not let another project replace that single durable
        // recovery record before the user retries the targeted refresh.
        if acceptRefreshRecovery != nil {
            refuse("Accept All refresh recovery is pending. Retry Sync before accepting another project.")
            return
        }
        // Stale-state reconciliation: if a terminal run is held in memory or
        // persisted defaults, clear it so the new request can proceed. This
        // prevents a previous run's terminal state from permanently blocking
        // the next Accept All.
        if let existing = activeAcceptRun, existing.isTerminal {
            logger.log("accept_all: reconciling prior terminal run=\(existing.runID, privacy: .public) status=\(existing.status, privacy: .public)")
            clearAcceptRunState(reason: "reconciled prior terminal run")
        } else if acceptPollingTask != nil {
            // Polling task present but activeAcceptRun was nil (resumed state):
            // a previous request is still attached. Cancel and reconcile.
            logger.log("accept_all: cancelling stale polling task before fresh request")
            acceptPollingTask?.cancel()
            acceptPollingTask = nil
            acceptRunDefaults.removeObject(forKey: Self.acceptRunKey)
        }

        guard isRecoveryReadyForUploads else {
            logger.error("accept_all: refused due to recovery not ready")
            refuse("Recovery must finish before Accept All can sync.")
            return
        }

        // Mark initiation state immediately so the UI can show busy before
        // server POST. This eliminates the dead-button window between tap
        // and run-ID.
        acceptRunError = nil
        isAcceptRunInitiating = true
        publishAcceptReviewState(.submitting, for: identity)
        acceptRunInitiationRevision &+= 1
        logger.log("accept_all: initiation started")
        acceptPollingTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                // Checkpoint 2: POST starting.
                logger.log("accept_all: POST starting outline=\(outlineID.uuidString, privacy: .public)")
                func submitSameDraft() async throws -> AcceptOutlineSectionsResult {
                    try await service.startAcceptAll(
                        edgeFunctionURL: edgeFunctionURL,
                        outlineID: outlineID,
                        projectID: projectID,
                        // PR 13 (recipe-to-acceptance recovery arc): forward the
                        // canonical stableLineageID so the server can validate
                        // it matches outline.lineage_id (rejects 409
                        // lineage_mismatch when both sides are present and
                        // differ). Backward-compat: older callers omit this and
                        // the server logs the gap and skips the lineage check.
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
                let queued: AcceptOutlineSectionsResult
                do {
                    queued = try await submitSameDraft()
                } catch where Self.isMissingServerStoryShape(error) {
                    guard let repairMissingStoryShape else { throw error }
                    try await repairMissingStoryShape()
                    try Task.checkCancellation()
                    queued = try await submitSameDraft()
                }
                // Checkpoint 3: run ID received.
                logger.log("accept_all: run_id received run=\(queued.runID, privacy: .public) status=\(queued.status, privacy: .public)")
                var metadata = AcceptRunMetadata(
                    runID: queued.runID,
                    projectID: projectID,
                    projectLineageID: projectLineageID,
                    outlineID: outlineID,
                    status: queued.status,
                    sectionsTotal: queued.sectionsTotal,
                    sectionsDone: queued.sectionsDone,
                    sectionsFailed: queued.sectionsFailed,
                    error: queued.error,
                    acceptedSectionIDs: queued.acceptedSectionIDs,
                    acceptedSectionContent: queued.acceptedSectionContent,
                    acceptanceRevision: queued.acceptanceRevision,
                    suggestionRunID: suggestionRunID
                )
                self.activeAcceptRun = metadata
                self.publishAcceptReviewState(.running(done: metadata.sectionsDone, total: metadata.sectionsTotal, reconnecting: false), for: identity)
                self.isAcceptRunInitiating = false
                self.persistAcceptRun(metadata)
                await self.pollAcceptRun(
                    context: context,
                    service: service,
                    onProjectRefreshed: onProjectRefreshed,
                    onAcceptAllCompleted: onAcceptAllCompleted
                )
            } catch {
                // Checkpoint 4: POST or run attach failed.
                logger.error("accept_all: POST failed error=\(error.localizedDescription, privacy: .public)")
                self.acceptPollingTask = nil
                self.activeAcceptRun = nil
                self.isAcceptRunInitiating = false
                self.acceptRunError = error.localizedDescription
                self.publishAcceptReviewState(.failed(Self.acceptReviewFailureMessage(error.localizedDescription)), for: identity)
                self.acceptRunRevision &+= 1
            }
        }
    }

    /// Clears in-memory and persisted Accept All run state. Called when the
    /// server tells us the run is gone (404), or when reconciling a terminal
    /// prior run before starting a fresh request.
    private func clearAcceptRunState(reason: String) {
        logger.log("accept_all: clearing state reason=\(reason, privacy: .public)")
        acceptPollingTask?.cancel()
        acceptPollingTask = nil
        activeAcceptRun = nil
        isAcceptRunInitiating = false
        acceptRunDefaults.removeObject(forKey: Self.acceptRunKey)
        acceptRunInitiationRevision &+= 1
    }

    /// Reattaches the live coordinator to a persisted job after app launch or
    /// project navigation. Terminal completed jobs are reconciled immediately
    /// (and their state cleared so the next Accept All tap can proceed without
    /// the prior run's terminal state blocking).
    func resumeAcceptAllIfNeeded(
        context: ModelContext,
        service: any SectionEmbedServicing = SectionEmbedService(),
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) {
        guard isRecoveryReadyForUploads else { return }
        guard acceptPollingTask == nil else { return }
        guard let data = acceptRunDefaults.data(forKey: Self.acceptRunKey),
              let metadata = try? JSONDecoder().decode(AcceptRunMetadata.self, from: data)
        else { return }
        activeAcceptRun = metadata
        acceptRunError = metadata.error
        if !metadata.isTerminal {
            publishAcceptReviewState(.running(done: metadata.sectionsDone, total: metadata.sectionsTotal, reconnecting: false), for: AcceptReviewIdentity(metadata))
        }
        if metadata.isTerminal {
            // Persisted terminal run: reconcile immediately and clear so the
            // next tap is not blocked by the prior terminal state.
            logger.log("accept_all_resume: reconciling persisted terminal run=\(metadata.runID, privacy: .public) status=\(metadata.status, privacy: .public)")
            acceptPollingTask = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.finishAcceptRun(
                    metadata,
                    context: context,
                    onProjectRefreshed: onProjectRefreshed,
                    onAcceptAllCompleted: onAcceptAllCompleted
                )
                // finishAcceptRun already clears state; ensure no stale
                // marker remains.
                acceptRunDefaults.removeObject(forKey: Self.acceptRunKey)
            }
        } else {
            logger.log("accept_all_resume: reattaching polling for run=\(metadata.runID, privacy: .public)")
            acceptPollingTask = Task { @MainActor [weak self] in
                guard let self else { return }
                await self.pollAcceptRun(
                    context: context,
                    service: service,
                    onProjectRefreshed: onProjectRefreshed,
                    onAcceptAllCompleted: onAcceptAllCompleted
                )
            }
        }
    }

    private func pollAcceptRun(
        context: ModelContext,
        service: any SectionEmbedServicing,
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) async {
        guard var metadata = activeAcceptRun else { return }
        while !Task.isCancelled {
            do {
                let result = try await service.acceptAllStatus(runID: metadata.runID)
                metadata.status = result.status
                metadata.sectionsTotal = result.sectionsTotal
                metadata.sectionsDone = result.sectionsDone
                metadata.sectionsFailed = result.sectionsFailed
                metadata.error = result.error
                metadata.acceptedSectionIDs = result.acceptedSectionIDs ?? metadata.acceptedSectionIDs
                metadata.acceptedSectionContent = result.acceptedSectionContent ?? metadata.acceptedSectionContent
                metadata.acceptanceRevision = result.acceptanceRevision ?? metadata.acceptanceRevision
                activeAcceptRun = metadata
                persistAcceptRun(metadata)
                acceptRunError = nil
                if metadata.isTerminal {
                    await finishAcceptRun(
                        metadata,
                        context: context,
                        onProjectRefreshed: onProjectRefreshed,
                        onAcceptAllCompleted: onAcceptAllCompleted
                    )
                    return
                }
                publishAcceptReviewState(.running(done: metadata.sectionsDone, total: metadata.sectionsTotal, reconnecting: false), for: AcceptReviewIdentity(metadata))
            } catch is CancellationError {
                break
            } catch {
                // Distinguish permanent from transient poll failures. A
                // permanently missing server run must NOT keep this client
                // stuck forever in an active state, because that would
                // silently block every future Accept All tap.
                if Self.isPermanentAcceptPollFailure(error) {
                    logger.error("accept_all_poll: permanent failure run=\(metadata.runID, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
                    acceptRunError = "Accept All server run is no longer available. The local state has been cleared so you can try again."
                    publishAcceptReviewState(.failed("The previous acceptance could not be found. Your draft stays saved. Tap Retry Accept to submit the same draft."), for: AcceptReviewIdentity(metadata))
                    acceptRunRevision &+= 1
                    clearAcceptRunState(reason: "server reported run not found or permanent failure")
                    return
                }
                // Transient (network, timeout, 5xx). Keep the persisted
                // running metadata and continue retrying; a later project/app
                // reopen can also reattach if the process was suspended or
                // terminated.
                acceptRunError = error.localizedDescription
                publishAcceptReviewState(.running(done: metadata.sectionsDone, total: metadata.sectionsTotal, reconnecting: true), for: AcceptReviewIdentity(metadata))
            }
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
        acceptPollingTask = nil
    }

    /// Only a definitive not-found/gone response can discard a tracked job.
    /// A 401, gateway body that fails to decode, or other transient response
    /// can occur after the server accepted the same draft.
    static func isPermanentAcceptPollFailure(_ error: Error) -> Bool {
        guard let server = error as? SectionEmbedError,
              case .serverError(let status, _) = server else { return false }
        return status == 404 || status == 410
    }

    private func finishAcceptRun(
        _ metadata: AcceptRunMetadata,
        context: ModelContext,
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) async {
        let serverAccepted = metadata.typedStatus == .completed &&
            metadata.sectionsTotal > 0 &&
            metadata.sectionsDone == metadata.sectionsTotal &&
            metadata.sectionsFailed == 0 &&
            metadata.error == nil
        let reviewIdentity = AcceptReviewIdentity(metadata)
        var refreshSucceeded = false
        if serverAccepted {
            publishAcceptReviewState(.restoring, for: reviewIdentity)
            // Remember the paid draft as consumed even if this device is
            // offline or relaunches before the accepted outline is visible.
            recordAcceptedSuggestionRun(metadata.suggestionRunID)
            do {
                // Pass both the local project id and the canonical lineage id so
                // the targeted restore can resolve a drifted/historical
                // `local_project_id` for the same lineage instead of silently
                // fetching zero rows. Identity-resolution failures surface here
                // without relabeling the Accept All job as failed: the server
                // job completed successfully, only this device's refresh failed.
                let report = try await projectSyncService.restoreProject(
                    localProjectID: metadata.projectID,
                    projectLineageID: metadata.projectLineageID,
                    into: context,
                    includeTombstoned: false
                )
                try verifyAcceptedSections(
                    metadata.acceptedSectionIDs,
                    expectedContent: metadata.acceptedSectionContent,
                    acceptedRevision: metadata.acceptanceRevision,
                    outlineID: metadata.outlineID,
                    in: context
                )
                logger.log("Accept All targeted restore complete: \(report.summaryMessage, privacy: .public)")
                // The targeted restore may insert a new canonical StoryProject
                // when the local reference was stale. Let the active project
                // screen replace its object reference immediately, rather than
                // continuing to render the pre-restore SwiftData object.
                onProjectRefreshed?(metadata.projectID, metadata.projectLineageID)
                clearAcceptRefreshRecovery()
                refreshSucceeded = true
                publishAcceptReviewState(.synced, for: reviewIdentity)
            } catch {
                let message = "Accept All completed, but refreshing this project failed: \(error.localizedDescription)"
                acceptRunError = message
                persistAcceptRefreshRecovery(.init(
                    projectID: metadata.projectID,
                    lineageID: metadata.projectLineageID,
                    message: message,
                    outlineID: metadata.outlineID,
                    acceptedSectionIDs: metadata.acceptedSectionIDs,
                    acceptedSectionContent: metadata.acceptedSectionContent,
                    acceptanceRevision: metadata.acceptanceRevision,
                    suggestionRunID: metadata.suggestionRunID
                ))
                publishAcceptReviewState(.savedNeedsSync, for: reviewIdentity)
            }
        } else {
            acceptRunError = metadata.error ??
                (metadata.sectionsFailed > 0 ? "\(metadata.sectionsFailed) section(s) failed." : "Accept All failed.")
            publishAcceptReviewState(.failed(Self.acceptReviewFailureMessage(acceptRunError ?? "")), for: reviewIdentity)
        }
        acceptRunDefaults.removeObject(forKey: Self.acceptRunKey)
        activeAcceptRun = nil
        acceptPollingTask = nil
        isAcceptRunInitiating = false
        acceptRunRevision &+= 1
        outputRefreshRevision &+= 1
        NotificationCenter.default.post(name: .cathedralOSGenerationOutputsChanged, object: nil)
        // The review draft is consumed on server commit; this callback
        // specifically signals that the device has also restored the receipt.
        if serverAccepted && refreshSucceeded {
            onAcceptAllCompleted?()
        }
    }

    /// Retry only the device refresh after the server has already accepted the
    /// sections. This never starts another Accept All job or charges again.
    @MainActor
    func retryAcceptAllRefresh(
        context: ModelContext,
        projectID: UUID? = nil,
        lineageID: UUID? = nil,
        service: any SectionEmbedServicing = SectionEmbedService(),
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) {
        guard let recovery = acceptRefreshRecovery else { return }
        if let projectID, let lineageID,
           !acceptRefreshRecoveryMatches(projectID: projectID, lineageID: lineageID) {
            return
        }
        guard !isAcceptRefreshRetrying else { return }
        isAcceptRefreshRetrying = true
        if let key = recovery.reviewIdentity { publishAcceptReviewState(.syncingSaved, for: key) }
        acceptRunError = nil
        acceptRunRevision &+= 1
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                // Pull the committed receipt first. If the worker stopped
                // between relational commit and snapshot publication, this
                // read can recover that derivative from the accepted rows.
                let currentReceipt: AcceptOutlineSectionsResult?
                if let acceptanceRevision = recovery.acceptanceRevision {
                    currentReceipt = try? await service.acceptAllStatus(runID: acceptanceRevision.uuidString.lowercased())
                } else {
                    currentReceipt = nil // Older server without revisions.
                }
                let report = try await self.projectSyncService.restoreProject(
                    localProjectID: recovery.projectID,
                    projectLineageID: recovery.lineageID,
                    into: context,
                    includeTombstoned: false
                )
                try self.verifyAcceptedSections(
                    currentReceipt?.acceptedSectionIDs ?? recovery.acceptedSectionIDs,
                    expectedContent: currentReceipt?.acceptedSectionContent ?? recovery.acceptedSectionContent,
                    acceptedRevision: currentReceipt?.acceptanceRevision ?? recovery.acceptanceRevision,
                    outlineID: recovery.outlineID,
                    in: context
                )
                self.logger.log("Accept All refresh retry complete: \(report.summaryMessage, privacy: .public)")
                onProjectRefreshed?(recovery.projectID, recovery.lineageID)
                self.clearAcceptRefreshRecovery()
                if let key = recovery.reviewIdentity { self.publishAcceptReviewState(.synced, for: key) }
                self.acceptRunRevision &+= 1
                self.outputRefreshRevision &+= 1
                NotificationCenter.default.post(name: .cathedralOSGenerationOutputsChanged, object: nil)
                onAcceptAllCompleted?()
            } catch {
                let message = "Accept All completed, but refreshing this project failed: \(error.localizedDescription)"
                self.acceptRunError = message
                var pending = recovery
                pending.message = message
                self.persistAcceptRefreshRecovery(pending)
                if let key = recovery.reviewIdentity { self.publishAcceptReviewState(.savedNeedsSync, for: key) }
                self.acceptRunRevision &+= 1
            }
            self.isAcceptRefreshRetrying = false
        }
    }

    func dismissAcceptRunError() {
        acceptRunError = nil
    }

    func reportAcceptRunError(_ message: String) {
        acceptRunError = message
        acceptRunRevision &+= 1
    }

    private var hasPersistedAcceptRun: Bool {
        acceptRunDefaults.data(forKey: Self.acceptRunKey) != nil
    }

    private func persistAcceptRun(_ metadata: AcceptRunMetadata) {
        guard let data = try? JSONEncoder().encode(metadata) else { return }
        acceptRunDefaults.set(data, forKey: Self.acceptRunKey)
    }

    private func persistAcceptRefreshRecovery(_ recovery: AcceptRefreshRecovery) {
        acceptRefreshRecovery = recovery
        acceptRefreshRecoveryAvailable = true
        if let data = try? JSONEncoder().encode(recovery) {
            acceptRunDefaults.set(data, forKey: Self.acceptRefreshRecoveryKey)
        }
    }

    private func clearAcceptRefreshRecovery() {
        acceptRefreshRecovery = nil
        acceptRefreshRecoveryAvailable = false
        acceptRunDefaults.removeObject(forKey: Self.acceptRefreshRecoveryKey)
    }

    // MARK: - Suggestion generation identity

    /// Returns the persisted identity for the current deliberate suggestion
    /// generation. Retries, reconnects, and view recreation must keep using
    /// this value so they remain idempotent.
    func suggestionGenerationID(for lineageID: UUID) -> UUID? {
        guard let raw = suggestionRunDefaults.string(forKey: Self.suggestionGenerationKey(for: lineageID)) else {
            return nil
        }
        return UUID(uuidString: raw)
    }

    /// Advances the deliberate suggestion generation after Delete All
    /// completes. The marker is intentionally retained until the next
    /// deliberate reset so relaunch/reconnect still resolves the same run.
    @discardableResult
    func beginNewSuggestionGeneration(for lineageID: UUID) -> UUID {
        let generationID = UUID()
        suggestionRunDefaults.set(
            generationID.uuidString,
            forKey: Self.suggestionGenerationKey(for: lineageID)
        )
        return generationID
    }

    // MARK: - Durable Suggest Sections polling

    /// A paid failed run with persisted output must re-submit the original
    /// idempotency identity once so the backend can resume its checkpoint.
    /// The backend records semanticRecoveryAttempts, preventing an endless
    /// POST loop if the recovery itself fails.
    /// A paid run that failed after persisting suggestions still owns usable
    /// customer work. Surface it for review instead of discarding it with the
    /// terminal error. This is deliberately separate from checkpoint replay:
    /// no provider call or new charge is made by this path.
    static func hasPaidSavedSuggestionWork(_ job: OutlineSuggestionJob) -> Bool {
        job.status == "failed" &&
            (job.creditCostCharged ?? 0) > 0 &&
            !(job.suggestions ?? []).isEmpty
    }

    /// A charged run can fail before suggestions exist when a later planned
    /// stage needs credits or a recoverable provider/planning interruption.
    /// The server checkpoint is still resumable; keep it visible so the user
    /// can resume the same run rather than starting a fresh request.
    static func hasRecoverableSuggestionCheckpoint(_ job: OutlineSuggestionJob) -> Bool {
        if job.status == "paused_insufficient_credits", job.errorCode == "insufficient_credits",
           case let .string(nextAction)? = job.planningState?["nextAction"], !nextAction.isEmpty { return true }
        if hasPaidSavedSuggestionWork(job) { return true }
        guard job.status == "failed",
              (job.creditCostCharged ?? 0) > 0,
              let planningState = job.planningState,
              case let .string(nextAction)? = planningState["nextAction"] else { return false }
        guard !nextAction.isEmpty else { return false }
        let recoverableCodes = Set([
            "insufficient_credits", "provider_output_exhausted", "provider_timeout",
            "provider_outage", "provider_error", "failed_expansion",
        ])
        if job.errorCode == "insufficient_credits" { return true }
        // A v4 allocation validation error must not discard the paid creative
        // ledger. Only the original checkpoint can be resumed by the server.
        if job.errorCode == "allocation_budget_constraint" {
            if case let .number(attempts)? = job.diagnostics?["planningRecoveryAttempts"], attempts >= 1 {
                return false
            }
            guard case .number(4)? = planningState["delegatedContractVersion"],
                  case .string("delegated_v1")? = planningState["generationMode"],
                  case .string("delegated_allocation")? = planningState["phase"],
                  case .object? = planningState["delegatedArtifact_creative"],
                  planningState["delegatedArtifact_allocation"] == nil else { return false }
            return nextAction == "outline-suggestions"
        }
        let planningAction = ["outline-plan", "outline-plan-retry", "outline-suggestions"].contains(nextAction) ||
            nextAction.hasPrefix("outline-expansion")
        return recoverableCodes.contains(job.errorCode ?? "") && planningAction
    }

    static func paidSavedSuggestionFeedback(
        result: OutlineSuggestionResult,
        failureCode: String?,
        failureMessage: String? = nil
    ) -> String {
        let normalizedFailureMessage = failureMessage?.lowercased() ?? ""
        let exceededNovelCap = failureCode == "failed_over_target" ||
            normalizedFailureMessage.contains("120,000-word hard cap") ||
            normalizedFailureMessage.contains("exceeds the 120,000")
        // Only actionable delivery/billing problems belong in a customer
        // message. Backend semantic and recipe-ID checks are internal QA.
        var message = "Your outline is ready to review."
        if exceededNovelCap || failureCode == "failed_under_target" || failureCode == "failed_expansion" {
            message = "We saved the available outline. You can review the draft."
        }
        if let charged = result.creditCostCharged, charged > 0 {
            message += " You were charged \(String(format: "%.2f", charged)) credits for the completed stages."
        }
        if let remaining = result.remainingCredits {
            message += " Remaining balance: \(String(format: "%.2f", remaining)) credits."
        }
        if failureCode == "insufficient_credits" {
            message += " The next stage could not start because your balance was too low. Add credits and choose Resume After Adding Credits, or choose Review Suggestions to use the saved output."
        } else if ["provider_output_exhausted", "provider_timeout", "provider_outage", "provider_error"].contains(failureCode ?? "") {
            message += " The paid planning checkpoint is preserved. Choose Resume Outline to continue the same run without repeating completed stages."
        } else {
            message += " No additional charge was made. Choose Review Suggestions to decide what to keep."
        }
        return message
    }

    static func shouldRecoverPaidSuggestionCheckpoint(_ job: OutlineSuggestionJob) -> Bool {
        guard job.status == "failed",
              job.errorCode == "server_error",
              let error = job.error,
              error.hasPrefix("story_arc_semantic_repair:"),
              case let .string(nextAction)? = job.planningState?["nextAction"],
              nextAction == "semantic-repair",
              let charged = job.creditCostCharged,
              charged > 0,
              let suggestions = job.suggestions,
              !suggestions.isEmpty else { return false }
        if case let .number(attempts)? = job.diagnostics?["semanticRecoveryAttempts"], attempts >= 1 {
            return false
        }
        return true
    }

    func activeSuggestionRun(for projectID: UUID) -> SuggestionRunMetadata? {
        activeSuggestionRuns[projectID]
    }

    func cancelSuggestionRun(for projectID: UUID, message: String? = nil) {
        guard let metadata = activeSuggestionRuns[projectID] else { return }
        suggestionPollingTasks[projectID]?.cancel()
        suggestionPollingTasks[projectID] = nil
        markSuggestionConnectionUnavailable(
            metadata,
            message: message ?? "The local connection stopped. The original server run is preserved for reconciliation."
        )
    }

    func shouldDiscardStaleSuggestionRun(
        _ metadata: SuggestionRunMetadata,
        now: Date = Date()
    ) -> Bool {
        metadata.isActive && now.timeIntervalSince(metadata.updatedAt) > Self.staleSuggestionRunInterval
    }

    func beginSuggestionRun(
        projectID: UUID,
        lineageID: UUID,
        request: OutlineSuggestionRequest,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) {
        if let existing = activeSuggestionRuns[projectID], existing.isActive {
            // PR 6 refactor: exact-match check. An existing active run whose
            // idempotency key matches the new request represents the same
            // logical planning identity — re-attach and let it complete. A
            // mismatched key means the user changed the recipe/arc/sections
            // between kicks; cancel the prior run and start fresh.
            if existing.idempotencyKey == request.idempotencyKey {
                attachSuggestionTask(existing, service: service)
                return
            }
            suggestionRunFailure = SuggestionRunFailure(
                projectID: projectID,
                message: "An existing outline suggestion is still owned by the server. Reconnect and reconcile it before starting another generation."
            )
            suggestionRunRevision &+= 1
            return
        }
        let metadata = SuggestionRunMetadata(
            projectID: projectID,
            lineageID: lineageID,
            request: request,
            idempotencyKey: request.idempotencyKey,
            runID: nil,
            status: "starting",
            createdAt: Date(),
            updatedAt: Date(),
            serverStage: nil,
            serverRecoveryState: nil,
            serverCompletedStages: [],
            serverAttemptCount: nil,
            serverUpdatedAt: nil,
            serverLeaseExpiresAt: nil
        )
        suggestionRunFailure = nil
        activeSuggestionRuns[projectID] = metadata
        persistSuggestionRun(metadata)
        attachSuggestionTask(metadata, service: service)
    }

    /// Legacy entry point used by callers that do not yet know the canonical
    /// lineage. Persists under the project-keyed legacy slot only; resume
    /// from legacy will be re-migrated to the lineage key on the next begin.
    func beginSuggestionRun(
        projectID: UUID,
        request: OutlineSuggestionRequest,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) {
        beginSuggestionRun(
            projectID: projectID,
            lineageID: projectID,
            request: request,
            service: service
        )
    }

    /// PR 6: resume-state is keyed by canonical lineage. The active-run
    /// dictionary stays keyed by local projectID for backward compatibility
    /// with all existing view lookups; the resume path reads from the
    /// lineage-owned UserDefaults slot, falling back to the legacy
    /// project-keyed slot for metadata written before PR 6.
    ///
    /// `currentIdempotencyKey` enables exact-match resume. A mismatch never
    /// deletes the stored run: the server may still own an in-flight paid
    /// request. Instead, preserve the original identity and expose an
    /// explicit reconnect path. Pass nil to skip the check (legacy / external
    /// callers that have not yet been migrated to lineage-aware resume).
    func resumeSuggestionRunIfNeeded(
        projectID: UUID,
        lineageID: UUID,
        currentIdempotencyKey: String? = nil,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) {
        guard suggestionPollingTasks[projectID] == nil else { return }
        if let active = activeSuggestionRuns[projectID] {
            if shouldDiscardStaleSuggestionRun(active) {
                markSuggestionConnectionUnavailable(
                    active,
                    message: "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
                )
                suggestionPollingTasks[projectID]?.cancel()
                suggestionPollingTasks[projectID] = nil
                return
            }
            // PR 6 refactor: surface guard at the active-run layer. If the
            // active run was queued under a different planning identity, do
            // not reattach its polling task — the user has changed the
            // request and the active run no longer represents their intent.
            if let currentIdempotencyKey,
               active.idempotencyKey != currentIdempotencyKey {
                markSuggestionConnectionUnavailable(
                    active,
                    message: "The outline recipe changed while the original server run was active. Reconnect to reconcile the original run before starting another generation."
                )
                suggestionPollingTasks[projectID] = nil
                return
            } else if active.isActive {
                attachSuggestionTask(active, service: service)
                return
            } else {
                activeSuggestionRuns[projectID] = nil
            }
        }
        if let metadata = loadSuggestionRunMetadata(
            lineageID: lineageID,
            projectID: projectID,
            expectedIdempotencyKey: currentIdempotencyKey
        ), metadata.isActive {
            if shouldDiscardStaleSuggestionRun(metadata) {
                activeSuggestionRuns[projectID] = metadata
                markSuggestionConnectionUnavailable(
                    metadata,
                    message: "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
                )
                return
            }
            activeSuggestionRuns[projectID] = metadata
            attachSuggestionTask(metadata, service: service)
        } else if let preserved = loadSuggestionRunMetadata(
            lineageID: lineageID,
            projectID: projectID
        ), preserved.isActive {
            // The current recipe may have changed since the server run was
            // persisted. Keep the original server-owned identity available
            // for explicit reconciliation rather than deleting it.
            activeSuggestionRuns[projectID] = preserved
            if let currentIdempotencyKey,
               preserved.idempotencyKey != currentIdempotencyKey {
                markSuggestionConnectionUnavailable(
                    preserved,
                    message: "The outline recipe changed while the original server run was active. Reconnect to reconcile the original run before starting another generation."
                )
            } else {
                attachSuggestionTask(preserved, service: service)
            }
        }
    }

    /// Resumes a terminal paid expansion checkpoint after the user adds
    /// credits. Clearing runID forces the same idempotency key through POST;
    /// the backend requeues only when a durable expansion checkpoint proves
    /// earlier settled stages can be resumed without replay or double charge.
    @discardableResult
    func resumeFailedSuggestionRun(
        projectID: UUID,
        lineageID: UUID,
        runID: String,
        request: OutlineSuggestionRequest,
        idempotencyKey: String,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) -> Bool {
        guard suggestionPollingTasks[projectID] == nil,
              !runID.isEmpty,
              !idempotencyKey.isEmpty,
              request.idempotencyKey == idempotencyKey else { return false }
        var metadata = SuggestionRunMetadata(
            projectID: projectID,
            lineageID: lineageID,
            request: request,
            idempotencyKey: idempotencyKey,
            runID: runID,
            status: "recovery_pending",
            createdAt: Date(),
            updatedAt: Date(),
            serverStage: nil,
            serverRecoveryState: "paid_checkpoint_recovery_pending",
            serverCompletedStages: nil,
            serverAttemptCount: nil,
            serverUpdatedAt: nil,
            serverLeaseExpiresAt: nil
        )
        activeSuggestionRuns[projectID] = metadata
        persistSuggestionRun(metadata)
        suggestionRunFailure = nil
        attachSuggestionTask(metadata, service: service)
        return true
    }

    /// Reconnects to the durable server run without rebuilding a request.
    /// This intentionally does not accept a current request or idempotency
    /// key: the persisted run's identity is authoritative for reconciliation.
    func reconnectSuggestionRun(
        projectID: UUID,
        lineageID: UUID,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) {
        guard suggestionPollingTasks[projectID] == nil else { return }
        let metadata = activeSuggestionRuns[projectID]
            ?? loadSuggestionRunMetadata(lineageID: lineageID, projectID: projectID)
        guard let metadata, metadata.isActive else { return }
        activeSuggestionRuns[projectID] = metadata
        attachSuggestionTask(metadata, service: service)
    }

    /// Legacy entry point. Reads from the legacy project-keyed slot only;
    /// callers should migrate to the lineage-aware overload.
    func resumeSuggestionRunIfNeeded(
        projectID: UUID,
        service: OutlineSuggestionService = OutlineSuggestionService()
    ) {
        resumeSuggestionRunIfNeeded(
            projectID: projectID,
            lineageID: projectID,
            service: service
        )
    }

    func resumeAllSuggestionRuns(service: OutlineSuggestionService = OutlineSuggestionService()) {
        // PR 6: iterate both legacy project-keyed and lineage-keyed slots.
        // Lineage slots take precedence; legacy slots are migrated on next
        // begin/persist. De-dupe by projectID so a legacy entry cannot double-
        // resume a run that has already been migrated to the lineage key.
        var seen = Set<UUID>()
        for key in suggestionRunDefaults.dictionaryRepresentation().keys
            where key.hasPrefix(Self.lineageRunPrefix) || key.hasPrefix(Self.suggestionRunPrefix) {
            guard let data = suggestionRunDefaults.data(forKey: key),
                  let metadata = try? JSONDecoder().decode(SuggestionRunMetadata.self, from: data) else { continue }
            if seen.contains(metadata.projectID) { continue }
            seen.insert(metadata.projectID)
            guard metadata.isActive else { continue }
            activeSuggestionRuns[metadata.projectID] = metadata
            attachSuggestionTask(metadata, service: service)
        }
    }

    func consumeCompletedSuggestion(for projectID: UUID) -> OutlineSuggestionResult? {
        guard let event = completedSuggestionRun, event.projectID == projectID else { return nil }
        completedSuggestionRun = nil
        return event.result
    }

    func consumeSuggestionFailure(for projectID: UUID) -> String? {
        guard let failure = suggestionRunFailure, failure.projectID == projectID else { return nil }
        suggestionRunFailure = nil
        return failure.message
    }

    private func attachSuggestionTask(_ metadata: SuggestionRunMetadata, service: OutlineSuggestionService) {
        guard suggestionPollingTasks[metadata.projectID] == nil else { return }
        suggestionPollingTasks[metadata.projectID] = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.runSuggestion(metadata, service: service)
        }
    }

    private func runSuggestion(_ initial: SuggestionRunMetadata, service: OutlineSuggestionService) async {
        var metadata = initial
        var reconnectMisses = 0
        let maxReconnectMisses = 20
        while !Task.isCancelled {
            do {
                // A user-initiated recovery carries the discovered server run
                // ID for identity, but resumes through the original request
                // and idempotency key so the backend continues at its saved
                // checkpoint instead of merely rereading the failed row.
                if metadata.status == "recovery_pending", metadata.runID != nil {
                    metadata.runID = nil
                    activeSuggestionRuns[metadata.projectID] = metadata
                    persistSuggestionRun(metadata)
                }
                let job: OutlineSuggestionJob
                if let runID = metadata.runID {
                    job = try await service.suggestionStatus(runID: runID)
                } else {
                    do {
                        job = try await service.startSuggestions(request: metadata.request)
                    } catch let error as OutlineSuggestionError where OutlineSuggestionService.isReconnectable(error) {
                        // A POST can be accepted by the server while the client
                        // loses its response. Resolve the same logical request
                        // before attempting another POST.
                        let recovered: OutlineSuggestionJob?
                        do { recovered = try await service.findRun(projectID: metadata.projectID, idempotencyKey: metadata.idempotencyKey) } catch { recovered = nil }
                        if let recovered {
                            reconnectMisses = 0
                            job = recovered
                        } else {
                            reconnectMisses += 1
                            if reconnectMisses >= maxReconnectMisses {
                                markSuggestionConnectionUnavailable(
                                    metadata,
                                    message: "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
                                )
                                suggestionPollingTasks[metadata.projectID] = nil
                                return
                            }
                            metadata.status = "reconnecting"
                            metadata.updatedAt = Date()
                            activeSuggestionRuns[metadata.projectID] = metadata
                            persistSuggestionRun(metadata)
                            try? await Task.sleep(nanoseconds: 3_000_000_000)
                            continue
                        }
                    }
                }

                reconnectMisses = 0
                metadata.status = job.status
                metadata.updatedAt = Date()
                if let diagnostics = job.diagnostics {
                    if case .string(let stage) = diagnostics["stage"] {
                        metadata.serverStage = stage
                    }
                    if case .string(let recovery) = diagnostics["recoveryState"] {
                        metadata.serverRecoveryState = recovery
                    }
                    if case .array(let stages) = diagnostics["completedStages"] {
                        metadata.serverCompletedStages = stages.compactMap {
                            if case .string(let value) = $0 { return value }
                            return nil
                        }
                    }
                }
                metadata.serverAttemptCount = job.attemptCount
                metadata.serverUpdatedAt = job.updatedAt
                metadata.serverLeaseExpiresAt = job.leaseExpiresAt
                if metadata.runID == nil { metadata.runID = job.runID }
                activeSuggestionRuns[metadata.projectID] = metadata
                persistSuggestionRun(metadata)

                switch job.status {
                case "completed":
                    // PR 6 refactor: surface guard. If a newer request has
                    // superseded this run while it was in flight (the user
                    // edited recipe/arc/sections and kicked a new begin),
                    // the active slot now holds the newer metadata under a
                    // different idempotency key. Do not surface this stale
                    // result — the newer run owns completion; the view will
                    // surface that one through its own completed event.
                    if let currentActive = activeSuggestionRuns[metadata.projectID],
                       currentActive.idempotencyKey != metadata.idempotencyKey {
                        clearSuggestionRun(for: metadata.projectID)
                        suggestionPollingTasks[metadata.projectID] = nil
                        return
                    }
                    let result = OutlineSuggestionResult(
                        runID: job.runID,
                        suggestions: job.suggestions ?? [],
                        warnings: job.warnings ?? [],
                        creditCostCharged: job.creditCostCharged,
                        remainingCredits: job.remainingCredits,
                        sourceRecipe: job.sourceRecipe ?? metadata.request.recipe,
                        storyBlueprint: job.storyBlueprint,
                        planningPath: job.planningPath
                    )
                    // Keep the completed request identity in the same durable
                    // lineage slot. The next recovery must reconstruct the
                    // key with this original model, not the user's current
                    // preference, while active resume still ignores terminal
                    // metadata.
                    retainCompletedSuggestionMetadata(metadata)
                    activeSuggestionRuns[metadata.projectID] = nil
                    completedSuggestionRun = CompletedSuggestionRun(
                        projectID: metadata.projectID,
                        result: result,
                        idempotencyKey: metadata.idempotencyKey,
                        modelID: metadata.request.modelID,
                        reasoningEffort: metadata.request.reasoningEffort,
                        isRecoverableDraft: false,
                        failureCode: nil,
                        failureMessage: nil
                    )
                    suggestionRunRevision &+= 1
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                case "failed", "paused_insufficient_credits":
                    if Self.shouldRecoverPaidSuggestionCheckpoint(job) {
                        metadata.status = "recovery_pending"
                        metadata.runID = nil
                        metadata.serverRecoveryState = "paid_checkpoint_recovery_pending"
                        metadata.updatedAt = Date()
                        activeSuggestionRuns[metadata.projectID] = metadata
                        persistSuggestionRun(metadata)
                        continue
                    }
                    if Self.hasRecoverableSuggestionCheckpoint(job) {
                        let result = OutlineSuggestionResult(
                            runID: job.runID,
                            suggestions: job.suggestions ?? [],
                            warnings: job.warnings ?? [],
                            creditCostCharged: job.creditCostCharged,
                            remainingCredits: job.remainingCredits,
                            sourceRecipe: job.sourceRecipe ?? metadata.request.recipe,
                            storyBlueprint: job.storyBlueprint,
                            planningPath: job.planningPath
                        )
                        retainCompletedSuggestionMetadata(metadata)
                        activeSuggestionRuns[metadata.projectID] = nil
                        completedSuggestionRun = CompletedSuggestionRun(
                            projectID: metadata.projectID,
                            result: result,
                            idempotencyKey: metadata.idempotencyKey,
                            modelID: metadata.request.modelID,
                            reasoningEffort: metadata.request.reasoningEffort,
                            isRecoverableDraft: true,
                            failureCode: job.errorCode,
                            failureMessage: job.error
                        )
                        suggestionRunRevision &+= 1
                        suggestionPollingTasks[metadata.projectID] = nil
                        return
                    }
                    let failure = OutlineSuggestionService.errorForFailedJob(errorCode: job.errorCode, message: job.error)
                    failSuggestionRun(metadata.projectID, message: failure.localizedDescription)
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                default:
                    if metadata.status == "pending" || metadata.status == "running" {
                        metadata.status = "generating"
                        activeSuggestionRuns[metadata.projectID] = metadata
                        persistSuggestionRun(metadata)
                    }
                    // Normal pending/running status checks must back off too.
                    // Otherwise a healthy run is queried continuously (~2 GETs/sec).
                    // Completion/failure cases return immediately without sleeping.
                    try await Task.sleep(nanoseconds: Self.suggestionStatusPollIntervalNanoseconds)
                }
            } catch is CancellationError {
                break
            } catch let error as OutlineSuggestionError {
                if case .notAuthenticated = error {
                    markSuggestionConnectionUnavailable(
                        metadata,
                        message: "Your sign-in session expired. Reopen the app to refresh it, then reconnect to reconcile the original run before retrying."
                    )
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                }
                guard OutlineSuggestionService.isReconnectable(error) else {
                    failSuggestionRun(metadata.projectID, message: error.localizedDescription)
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                }
                // Authentication/network loss is not a server generation
                // failure. Keep the durable identity for a bounded recovery
                // window; do not refresh the local lock forever when the
                // server cannot be reached.
                reconnectMisses += 1
                if reconnectMisses >= maxReconnectMisses {
                    markSuggestionConnectionUnavailable(
                        metadata,
                        message: "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
                    )
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                }
                metadata.status = "reconnecting"
                metadata.updatedAt = Date()
                activeSuggestionRuns[metadata.projectID] = metadata
                persistSuggestionRun(metadata)
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            } catch {
                reconnectMisses += 1
                if reconnectMisses >= maxReconnectMisses {
                    markSuggestionConnectionUnavailable(
                        metadata,
                        message: "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
                    )
                    suggestionPollingTasks[metadata.projectID] = nil
                    return
                }
                metadata.status = "reconnecting"
                metadata.updatedAt = Date()
                activeSuggestionRuns[metadata.projectID] = metadata
                persistSuggestionRun(metadata)
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
        // Task cancellation is local lifecycle, never authoritative server
        // failure. Leave the metadata on disk for the next foreground/relaunch.
        metadata.updatedAt = Date()
        activeSuggestionRuns[metadata.projectID] = metadata
        persistSuggestionRun(metadata)
        suggestionPollingTasks[metadata.projectID] = nil
    }


    /// PR 6: read durable suggestion-run metadata using the canonical lineage
    /// as the primary key. Falls back to the legacy project-keyed slot for
    /// metadata written before PR 6; if the legacy entry's lineageID (when
    /// present) does not match the supplied canonical lineage, the entry is
    /// discarded rather than resumed, preventing stale runs from resurfacing
    /// under the wrong project.
    ///
    /// `expectedIdempotencyKey` enables exact-match resume: when the caller has
    /// already built the current `OutlineSuggestionRequest`, the persisted
    /// entry is only surfaced if its `idempotencyKey` matches. This blocks
    /// stale active/in-flight runs (recipe/arc/section edits under the same
    /// project UUID) from being reattached or completed against the user's
    /// changed planning identity. Pass nil to skip the exact-match check
    /// (legacy / external callers).
    ///
    /// Internal (not private) so regression tests in
    /// `SuggestionRunMetadataLineageTests` can exercise both the lineage and
    /// idempotency-key guards without spinning up the full polling path.
    func loadSuggestionRunMetadata(
        lineageID: UUID,
        projectID: UUID,
        expectedIdempotencyKey: String? = nil
    ) -> SuggestionRunMetadata? {
        if let data = suggestionRunDefaults.data(forKey: Self.lineageRunKey(for: lineageID)),
           let metadata = try? JSONDecoder().decode(SuggestionRunMetadata.self, from: data) {
            if let expectedIdempotencyKey,
               metadata.idempotencyKey != expectedIdempotencyKey {
                return nil
            }
            return metadata
        }
        guard let data = suggestionRunDefaults.data(forKey: Self.suggestionRunKey(for: projectID)),
              let metadata = try? JSONDecoder().decode(SuggestionRunMetadata.self, from: data) else {
            return nil
        }
        if let storedLineage = metadata.lineageID, storedLineage != lineageID {
            return nil
        }
        // PR 6 refactor: legacy project-keyed entries must also match the
        // current request identity. A mismatched legacy entry is the classic
        // recipe-edit-under-stable-PromptPack-UUID case and must not surface.
        if let expectedIdempotencyKey,
           metadata.idempotencyKey != expectedIdempotencyKey {
            return nil
        }
        return metadata
    }

    /// Retain the terminal request identity for completed-suggestion
    /// recovery. This deliberately uses the existing lineage-owned metadata
    /// slot rather than introducing a second persistence mechanism.
    func retainCompletedSuggestionMetadata(_ metadata: SuggestionRunMetadata) {
        var completed = metadata
        completed.status = "completed"
        completed.updatedAt = Date()
        persistSuggestionRun(completed)
    }

    private func persistSuggestionRun(_ metadata: SuggestionRunMetadata) {
        guard let data = try? JSONEncoder().encode(metadata) else { return }
        // PR 6: write to the lineage-owned key; remove the legacy project key
        // so a subsequent resume reads the canonical slot.
        suggestionRunDefaults.set(data, forKey: Self.lineageRunKey(for: metadata.lineageID ?? metadata.projectID))
        suggestionRunDefaults.removeObject(forKey: Self.suggestionRunKey(for: metadata.projectID))
    }

    /// Records loss of client connectivity without claiming that the server
    /// job failed. The run identity, selected model, idempotency key, and
    /// lineage-owned persistence remain intact for relaunch reconciliation.
    func markSuggestionConnectionUnavailable(
        _ metadata: SuggestionRunMetadata,
        message: String = "The outline suggestion server could not be reached. The original run is preserved; reconnect to reconcile it before retrying."
    ) {
        var preserved = metadata
        preserved.status = "connection_unavailable"
        preserved.updatedAt = Date()
        activeSuggestionRuns[preserved.projectID] = preserved
        persistSuggestionRun(preserved)
        suggestionRunFailure = SuggestionRunFailure(projectID: preserved.projectID, message: message)
        suggestionRunRevision &+= 1
    }

    private func clearSuggestionRun(for projectID: UUID) {
        // PR 6: capture the lineage before nil-ing the active-run slot so we
        // can remove the lineage-owned UserDefaults entry too.
        let lineageID = activeSuggestionRuns[projectID]?.lineageID
        activeSuggestionRuns[projectID] = nil
        suggestionRunDefaults.removeObject(forKey: Self.suggestionRunKey(for: projectID))
        if let lineageID {
            suggestionRunDefaults.removeObject(forKey: Self.lineageRunKey(for: lineageID))
        }
    }

    private func failSuggestionRun(_ projectID: UUID, message: String) {
        clearSuggestionRun(for: projectID)
        suggestionRunFailure = SuggestionRunFailure(projectID: projectID, message: message)
        suggestionRunRevision &+= 1
    }

    // MARK: - Run polling

    /// Polling Task for an in-flight generation run. Detached from the view's
    /// lifecycle so it survives view destruction (e.g., when the user
    /// navigates to Diagnostics while a run completes). Multiple consecutive
    /// calls cancel any previous polling task. To stop polling without
    /// starting a new one, call `stopPolling()`.
    private var pollingTask: Task<Void, Never>?

    /// Start polling the run-outline status endpoint every 3 seconds until
    /// the run finishes or fails. When the run reaches a terminal state, the
    /// coordinator runs `performManualSyncAll` to pull the new outputs from
    /// the cloud, then invokes `onSyncCompleted` on the main actor so the
    /// calling view can record diagnostic snapshots and refresh its
    /// `@State`.
    ///
    /// - Parameters:
    ///   - runID: The run identifier returned by the kickoff endpoint.
    ///   - projectLineageID: The project whose status card should show this run.
    ///   - runOutlineService: The service used to poll status. Captured by
    ///     value in the detached Task.
    ///   - context: The `ModelContext` used by `performManualSyncAll` and
    ///     passed through to `onSyncCompleted`. Held by strong reference in
    ///     the closure so it outlives the view's
    ///     `@Environment(\.modelContext)`.
    ///   - onSyncCompleted: Invoked on the main actor after
    ///     `performManualSyncAll` completes (success or failure). The view
    ///     uses this hook to record eye-debug snapshots and refresh
    ///     `@State`.
    func startPolling(
        runID: String,
        initialStatus: RunOutlineStatus?,
        projectLineageID: UUID,
        runOutlineService: RunOutlineService,
        context: ModelContext,
        onSyncCompleted: @escaping @MainActor (ModelContext) -> Void
    ) {
        pollingTask?.cancel()
        activeRunProjectLineageID = projectLineageID
        activeRunStatus = initialStatus
        activeRunPollingError = nil
        if let initialStatus {
            persistRunStatus(initialStatus, for: projectLineageID)
        }

        let coordinator = self
        pollingTask = Task.detached(priority: .userInitiated) { @MainActor in
            let service = runOutlineService
            let modelContext = context
            let callback = onSyncCompleted
            var consecutiveErrors = 0
            var polledRunID = runID

            while !Task.isCancelled {
                do {
                    let status = try await service.status(runID: polledRunID)
                    consecutiveErrors = 0
                    coordinator.activeRunPollingError = nil
                    coordinator.activeRunStatus = status
                    coordinator.activeRunProjectLineageID = projectLineageID
                    coordinator.persistRunStatus(status, for: projectLineageID)
                    DiagnosticLog.write("poll: status=\(status.status) done=\(status.sections_done ?? 0)/\(status.sections_total ?? 0)")
                    if status.status == "paused_insufficient_credits" || status.status == "paused" {
                        DiagnosticLog.write("poll: run paused; preserving status without terminal reconciliation")
                        coordinator.pollingTask = nil
                        break
                    }
                    if status.status == "completed" || status.status == "failed" {
                        DiagnosticLog.write("poll: run finished (\(status.status)); triggering pull reconciliation")
                        await coordinator.reconcileRunOutputs(context: modelContext, callback: callback)
                        coordinator.pollingTask = nil
                        break
                    }
                } catch let error as RunOutlineError {
                    if case .runNotFound = error {
                        // First look up the exact idempotent replacement. This is safe because
                        // the server scopes the lookup to this user's outline + start section.
                        if let initialStatus,
                           let outlineID = initialStatus.outline_id,
                           let startSectionID = initialStatus.start_parent_section_id,
                           let replacement = try? await service.latestStatus(
                               outlineID: outlineID, startParentSectionID: startSectionID),
                           replacement.run_id != polledRunID {
                            polledRunID = replacement.run_id
                            coordinator.activeRunStatus = replacement
                            coordinator.persistRunStatus(replacement, for: projectLineageID)
                            consecutiveErrors = 0
                            DiagnosticLog.write("poll: adopted replacement run \(replacement.run_id)")
                            continue
                        }
                        // No exact replacement exists. Reconcile cloud state once (outputs may
                        // already exist), then clear the stale banner/status.
                        DiagnosticLog.write("poll: run ID missing; reconciling cloud outputs and clearing stale status")
                        await coordinator.reconcileRunOutputs(context: modelContext, callback: callback)
                        coordinator.clearPersistedRunStatus(for: projectLineageID)
                        coordinator.activeRunStatus = nil
                        coordinator.activeRunPollingError = nil
                        coordinator.activeRunProjectLineageID = nil
                        coordinator.pollingTask = nil
                        break
                    }
                    consecutiveErrors += 1
                    DiagnosticLog.write("poll: status request failed (attempt \(consecutiveErrors)): \(error.localizedDescription)")
                    if consecutiveErrors >= 2 {
                        coordinator.activeRunPollingError = "Status refresh is temporarily unavailable; generation continues on the server."
                    }
                } catch {
                    consecutiveErrors += 1
                    DiagnosticLog.write("poll: status request failed (attempt \(consecutiveErrors)): \(error.localizedDescription)")
                    if consecutiveErrors >= 2 {
                        coordinator.activeRunPollingError = "Status refresh is temporarily unavailable; generation continues on the server."
                    }
                }
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }

    private func reconcileRunOutputs(
        context: ModelContext,
        callback: @escaping @MainActor (ModelContext) -> Void
    ) async {
        _ = await performCloudRestore(context: context)
        _ = await performOutputSync(context: context)
        DiagnosticLog.write("poll: pull reconciliation complete")
        callback(context)
    }

    /// Install a server status before terminal kickoff reconciliation. This
    /// preserves immediate completed/failed responses as the project's last
    /// run status instead of allowing sync reconciliation to hide them.
    func installRunStatus(_ status: RunOutlineStatus, for projectLineageID: UUID) {
        activeRunProjectLineageID = projectLineageID
        activeRunStatus = status
        activeRunPollingError = nil
        persistRunStatus(status, for: projectLineageID)
    }

    /// Resume a persisted run when a project is reopened after the view or app
    /// was suspended. Terminal statuses remain available as the last-run card.
    func resumePollingIfNeeded(
        for projectLineageID: UUID,
        runOutlineService: RunOutlineService,
        context: ModelContext,
        onSyncCompleted: @escaping @MainActor (ModelContext) -> Void
    ) {
        guard pollingTask == nil,
              let data = runStatusDefaults.data(forKey: Self.runStatusKey(for: projectLineageID)),
              let status = try? JSONDecoder().decode(RunOutlineStatus.self, from: data)
        else { return }

        activeRunProjectLineageID = projectLineageID
        activeRunStatus = status
        activeRunPollingError = nil
        guard status.status == "queued" || status.status == "running" else { return }
        startPolling(
            runID: status.run_id,
            initialStatus: status,
            projectLineageID: projectLineageID,
            runOutlineService: runOutlineService,
            context: context,
            onSyncCompleted: onSyncCompleted
        )
    }

    /// Reconcile persisted UI metadata with the authoritative server run before
    /// rendering a project banner. A cached terminal result is not sufficient:
    /// the run must still exist, belong to this outline, and have sections in
    /// the current canonical outline.
    func reconcilePersistedRunStatusIfNeeded(
        for projectLineageID: UUID,
        outlineID: UUID?,
        currentSectionCount: Int,
        runOutlineService: RunOutlineService
    ) async {
        guard currentSectionCount > 0,
              let outlineID else {
            clearPersistedRunStatus(for: projectLineageID)
            if activeRunProjectLineageID == projectLineageID {
                activeRunStatus = nil
                activeRunProjectLineageID = nil
            }
            return
        }

        guard let cached = runStatus(for: projectLineageID) else {
            do {
                let discovered = try await runOutlineService.recoverableStatus(
                    outlineID: outlineID.uuidString
                )
                guard discovered.isResumable,
                      discovered.outline_id.map({
                          $0.caseInsensitiveCompare(outlineID.uuidString) == .orderedSame
                      }) == true,
                      discovered.hasCompatibleSectionCount(with: currentSectionCount)
                else { return }
                activeRunProjectLineageID = projectLineageID
                activeRunStatus = discovered
                persistRunStatus(discovered, for: projectLineageID)
            } catch {
                // A missing checkpoint or transient status failure must not
                // block the normal Write All action.
            }
            return
        }
        guard cached.outline_id.map({
            $0.caseInsensitiveCompare(outlineID.uuidString) == .orderedSame
        }) == true else {
            clearPersistedRunStatus(for: projectLineageID)
            if activeRunProjectLineageID == projectLineageID {
                activeRunStatus = nil
                activeRunProjectLineageID = nil
            }
            return
        }
        do {
            let authoritative = try await runOutlineService.status(runID: cached.run_id)
            let authoritativeOutlineMatches = authoritative.outline_id.map { $0.caseInsensitiveCompare(outlineID.uuidString) == .orderedSame } == true
            let authoritativeSectionsMatch = authoritative.hasCompatibleSectionCount(
                with: currentSectionCount
            )
            guard authoritativeOutlineMatches && authoritativeSectionsMatch else {
                clearPersistedRunStatus(for: projectLineageID)
                if activeRunProjectLineageID == projectLineageID { activeRunStatus = nil }
                return
            }
            activeRunProjectLineageID = projectLineageID
            activeRunStatus = authoritative
            persistRunStatus(authoritative, for: projectLineageID)
        } catch let error as RunOutlineError {
            // Missing durable identity is definitive; transport/auth/provider
            // failures are not. Keep a legitimate freshly-completed banner
            // visible until the authoritative run can be checked again.
            guard case .runNotFound = error else { return }
            clearPersistedRunStatus(for: projectLineageID)
            if activeRunProjectLineageID == projectLineageID { activeRunStatus = nil }
        } catch {
            // Unknown/transient failures must not globally hide a valid
            // completed status. The next project load/poll will retry.
            return
        }
    }

    /// The last persisted run status for a project, including terminal status.
    func runStatus(for projectLineageID: UUID) -> RunOutlineStatus? {
        guard let data = runStatusDefaults.data(forKey: Self.runStatusKey(for: projectLineageID)) else { return nil }
        return try? JSONDecoder().decode(RunOutlineStatus.self, from: data)
    }

    private func clearPersistedRunStatus(for projectLineageID: UUID) {
        runStatusDefaults.removeObject(forKey: Self.runStatusKey(for: projectLineageID))
    }

    /// Surface a resume/request error without exposing the published setter.
    func setRunPollingError(_ message: String?) {
        activeRunPollingError = message
    }

    func isCompletedRunDismissed(_ runID: String) -> Bool {
        dismissedCompletedRunIDs.contains(runID)
    }

    func dismissCompletedRun(_ runID: String) {
        guard dismissedCompletedRunIDs.insert(runID).inserted else { return }
        runStatusDefaults.set(
            Array(dismissedCompletedRunIDs).sorted(),
            forKey: Self.dismissedCompletedRunIDsKey
        )
    }

    /// Cancel the active polling task if any. Does not affect in-flight syncs.
    func stopPolling() {
        pollingTask?.cancel()
        pollingTask = nil
        activeRunStatus = nil
        activeRunPollingError = nil
        activeRunProjectLineageID = nil
    }

    private func persistRunStatus(_ status: RunOutlineStatus, for projectLineageID: UUID) {
        guard let data = try? JSONEncoder().encode(status) else { return }
        runStatusDefaults.set(data, forKey: Self.runStatusKey(for: projectLineageID))
    }

    private func retag(_ result: SyncOperationResult, as kind: SyncOperationKind) -> SyncOperationResult {
        SyncOperationResult(
            kind: kind,
            message: result.message,
            errorMessage: result.errorMessage,
            joinedExistingOperation: result.joinedExistingOperation
        )
    }

    private func runOperation(
        kind: SyncOperationKind,
        operation: @escaping @MainActor () async throws -> String
    ) async -> SyncOperationResult {
        if let activeOperation {
            let result = await activeOperation.value
            return SyncOperationResult(
                kind: result.kind,
                message: result.message,
                errorMessage: result.errorMessage,
                joinedExistingOperation: true
            )
        }

        isRunning = true
        lastSyncStartedAt = Date()
        lastSyncError = nil
        operationState = .running(kind)

        let task = Task { @MainActor in
            do {
                let message = try await operation()
                return SyncOperationResult(kind: kind, message: message, errorMessage: nil, joinedExistingOperation: false)
            } catch {
                return SyncOperationResult(
                    kind: kind,
                    message: nil,
                    errorMessage: error.localizedDescription,
                    joinedExistingOperation: false
                )
            }
        }
        activeOperation = task
        let result = await task.value
        activeOperation = nil
        isRunning = false
        lastSyncFinishedAt = Date()
        lastSyncError = result.errorMessage
        outputRefreshRevision &+= 1
        // Post notification so observing views (e.g. OutlineSectionsRegionView)
        // can re-fetch and re-render. The notification fires regardless of
        // success/failure so the view sees the latest modelContext state
        // (which may be partially updated if the sync failed partway).
        NotificationCenter.default.post(
            name: .cathedralOSGenerationOutputsChanged,
            object: nil
        )
        if let errorMessage = result.errorMessage {
            operationState = .failed(result.kind, message: errorMessage)
            logger.error("\(result.kind.rawValue, privacy: .public) failed: \(errorMessage, privacy: .public)")
        } else {
            operationState = .succeeded(result.kind, message: result.message ?? "Cloud operation complete.")
        }
        return result
    }

    /// Push local projects first, then reconcile the cloud snapshot set back into the
    /// same store. An empty/recovery store therefore restores from cloud, while an
    /// existing local store remains the source for unsynced edits.
    ///
    /// A pre-upload tombstone reconciliation runs FIRST. This closes the
    /// legacy window where an older build (or a stale local backup) had
    /// reintroduced a previously-deleted project into the local store:
    /// that project is removed locally before any upload can recreate
    /// its cloud snapshot. The reconciliation fails closed — if we
    /// cannot determine the authoritative tombstone set, the whole
    /// sync is skipped rather than risking a resurrection.
    private func syncProjects(in context: ModelContext) async throws {
        let reconciliationReport = try await projectSyncService.reconcileProjectTombstonesBeforeUpload(
            backupDeletionService: LocalProjectBackupService.shared,
            in: context
        )
        if reconciliationReport.deletedCount > 0 {
            logger.log("Pre-upload tombstone reconciliation removed \(reconciliationReport.deletedCount, privacy: .public) local project(s).")
        }

        guard !hasPersistedAcceptRun, !isAcceptRunInitiating, acceptRefreshRecovery == nil else {
            throw AcceptSyncError.uploadWaitingForAcceptedOutline
        }
        var uploadError: Error?
        do {
            try await projectSyncService.syncAllProjects(in: context)
        } catch {
            // A failed upload must not prevent recovery of cloud-only projects.
            uploadError = error
        }
        _ = try await projectSyncService.restoreAllProjects(into: context)
        if let uploadError { throw uploadError }
    }

    /// Project and output sync are independent recovery paths. Attempt both and
    /// report the first real failure only after each has had a chance to recover.
    private func syncAllData(in context: ModelContext) async throws {
        var firstError: Error?
        do {
            try await syncProjects(in: context)
        } catch {
            firstError = error
        }
        do {
            try await outputSyncService.syncAll(in: context)
        } catch {
            if firstError == nil { firstError = error }
        }
        if let firstError { throw firstError }
    }

    // MARK: - Explicit save helper

    /// Save the database and a verified, independent local copy before
    /// checking auth or attempting any network operation.
    @discardableResult
    func saveProject(_ project: StoryProject, context: ModelContext) async -> ProjectSaveResult {
        do {
            try context.save()
        } catch {
            return .notSaved(errorMessage: "Could not save this project on the device.")
        }

        guard localProjectBackups.backup(project: project, context: context) != nil else {
            return .localUnprotected(errorMessage: "Saved on this device, but a separate local backup could not be verified. Cloud sync was not attempted.")
        }

        // Never clear/replace the active context from the middle of a save.
        // The launch or explicit recovery flow reconciles before any upload.
        guard isRecoveryReadyForUploads else {
            return .localFallback(errorMessage: "Cloud sync is paused while the app recovers. The local backup is saved.")
        }
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        guard authService.authState.isSignedIn else {
            return .localOnly(reason: "User is not signed in.")
        }
        guard cloudSyncConfigured() else {
            return .localOnly(reason: "Cloud sync is not configured.")
        }
        guard isRecoveryReadyForUploads else {
            return .localFallback(errorMessage: "Cloud sync is paused while the app recovers. The local backup is saved.")
        }
        guard project.modelContext === context, !project.isDeleted else {
            return .localFallback(errorMessage: "This project changed while sync was getting ready. The local backup is saved.")
        }

        // An accepted cloud snapshot wins over a stale local outline until
        // the exact accepted section IDs have been pulled onto this device.
        let targetIsAccepting = activeAcceptRun?.projectLineageID == project.stableLineageID
        let targetNeedsAcceptRefresh = acceptRefreshRecovery?.lineageID == project.stableLineageID
        if targetIsAccepting || targetNeedsAcceptRefresh || isAcceptRunInitiating {
            return .localFallback(errorMessage: AcceptSyncError.uploadWaitingForAcceptedOutline.localizedDescription)
        }

        do {
            try await projectSyncService.syncProject(project, modelContext: context)
            logger.log("saveProject: cloud sync succeeded")
            return .cloudSaved
        } catch {
            let message = error.localizedDescription
            logger.error("saveProject: cloud sync failed after verified local backup")
            return .localFallback(errorMessage: message)
        }
    }

    /// Preserve the returned prose locally before any follow-up upload. If
    /// either write fails, keep the in-memory draft and leave sync to a retry.
    func checkpointGeneratedOutput(_ output: GenerationOutput, in context: ModelContext) -> Bool {
        let backup = localOutputBackups.backup(output: output)
        do {
            try context.save()
            return backup != nil
        } catch {
            return false
        }
    }

    /// Returns current diagnostics state for display or copy.
    func diagnosticsLines(
        localProjectCount: Int,
        localOutputCount: Int,
        cloudProjectCount: Int?,
        cloudOutputCount: Int?
    ) -> [String] {
        var lines: [String] = []
        lines.append("Store mode: \(storeMode.rawValue)")
        lines.append("Local projects: \(localProjectCount)")
        lines.append("Local outputs: \(localOutputCount)")
        lines.append("Cloud project snapshots: \(cloudProjectCount.map(String.init) ?? "Unavailable")")
        lines.append("Cloud outputs: \(cloudOutputCount.map(String.init) ?? "Unavailable")")
        if let started = lastSyncStartedAt {
            lines.append("Last sync started: \(ISO8601DateFormatter().string(from: started))")
        }
        if let finished = lastSyncFinishedAt {
            lines.append("Last sync finished: \(ISO8601DateFormatter().string(from: finished))")
        }
        if let error = lastSyncError {
            lines.append("Last sync error: \(error)")
        }
        return lines
    }
}
