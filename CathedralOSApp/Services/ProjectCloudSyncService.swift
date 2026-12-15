import Foundation
import SwiftData
import os

enum ProjectCloudSyncError: Error, LocalizedError {
    case notConfigured
    case notSignedIn
    case sessionExpired
    case encodingError(Error)
    case networkError(Error)
    case serverError(statusCode: Int, message: String?)
    case decodingError(Error)
    /// A restore is already in progress; the duplicate call was ignored.
    case restoreAlreadyInProgress
    /// SwiftData save failed for a specific project during restore.
    case saveFailed(localProjectID: String, underlying: Error)
    /// Duplicate stable IDs detected in a project's child entities before save.
    case duplicateChildIDsDetected(localProjectID: String, detail: String)
    /// More than one owned cloud row claims the project identity, so deletion cannot safely choose one.
    case ambiguousSnapshotIdentity(localProjectID: String)
    /// Supabase accepted the DELETE request but did not report the resolved row as deleted.
    case snapshotDeletionNotConfirmed(localProjectID: String)
    /// A targeted restore could not find a cloud snapshot matching either the
    /// supplied local project id or the canonical lineage id. This is distinct
    /// from a full restore returning zero results — Accept All just completed,
    /// so a missing snapshot means identity resolution actually failed.
    case targetedSnapshotNotFound(localProjectID: String, lineageID: String)
    /// A cloud snapshot has no canonical lineage. Restoring it would make the
    /// local project UUID masquerade as the stable cloud identity.
    case missingCanonicalLineage(localProjectID: String)
    /// The local project disappeared while an Accept All restore was resolving.
    case localProjectNotFound(localProjectID: String)
    /// The server-owned Outline identity could not be resolved before Accept All.
    case outlineNotFound(outlineID: String)
    /// The server-owned Outline exists but has no canonical lineage.
    case outlineMissingCanonicalLineage(outlineID: String)
    /// The restored local project still disagrees with the server-owned Outline lineage.
    case outlineLineageMismatch(outlineID: String, projectLineageID: String, outlineLineageID: String)

    var errorDescription: String? {
        switch self {
        case .notConfigured:
            return "Project sync is not configured. Set SupabaseProjectURL and SupabaseAnonKey in Info.plist."
        case .notSignedIn:
            return "Sign in to back up and restore projects from the cloud."
        case .sessionExpired:
            return "Session expired. Please sign out and sign back in."
        case .encodingError(let underlying):
            return "Could not encode the project snapshot: \(underlying.localizedDescription)"
        case .networkError(let underlying):
            return "Network error during project sync: \(underlying.localizedDescription)"
        case .serverError(let code, let message):
            let base = "Server returned status \(code)."
            if let message, !message.isEmpty {
                return "\(base) \(message)"
            }
            return base
        case .decodingError(let underlying):
            return "Could not parse the project sync response: \(underlying.localizedDescription)"
        case .restoreAlreadyInProgress:
            return "A cloud restore is already in progress. Please wait for it to complete."
        case .saveFailed(let localProjectID, let underlying):
            return "Restore save failed for project \(localProjectID): \(underlying.localizedDescription)"
        case .duplicateChildIDsDetected(let localProjectID, let detail):
            return "Duplicate child IDs detected in project \(localProjectID) before save. Restore stopped: \(detail)"
        case .ambiguousSnapshotIdentity(let localProjectID):
            return "Cloud deletion found multiple snapshots for project \(localProjectID). Sync or restore your projects, then try again. Your local project was kept."
        case .snapshotDeletionNotConfirmed:
            return "Cloud deletion could not be confirmed. Your local project was kept."
        case .targetedSnapshotNotFound(let localProjectID, let lineageID):
            return "Could not find the cloud snapshot for project \(localProjectID) (lineage \(lineageID)). The Accept All job completed, but this device could not refresh that project from the cloud."
        case .missingCanonicalLineage(let localProjectID):
            return "Cloud restore stopped for project \(localProjectID): the snapshot has no canonical lineage identity. The local project was not restored."
        case .localProjectNotFound(let localProjectID):
            return "Accept All could not find the current local project \(localProjectID) after restore. Close and reopen the project, then try again."
        case .outlineNotFound(let outlineID):
            return "Accept All could not find the server outline \(outlineID). Start a fresh Suggest Sections run, then try again."
        case .outlineMissingCanonicalLineage(let outlineID):
            return "Accept All stopped because server outline \(outlineID) has no canonical project lineage. Start a fresh Suggest Sections run, then try again."
        case .outlineLineageMismatch(let outlineID, let projectLineageID, let outlineLineageID):
            return "Accept All stopped because the restored project lineage \(projectLineageID) still differs from outline \(outlineID)'s canonical lineage \(outlineLineageID)."
        }
    }
}

// MARK: - CloudSnapshotPresence

/// The result of checking whether the signed-in user has project snapshots in the cloud.
enum CloudSnapshotPresence {
    /// At least one cloud snapshot found; count is the total number of rows.
    case available(count: Int)
    /// Authenticated but no cloud snapshots exist yet.
    case none
    /// The user is not signed in; cloud checks cannot be performed.
    case signedOut
    /// An error occurred while checking; see the associated error for details.
    case failed(Error)

    /// Convenience: true only when `.available`.
    var hasSnapshots: Bool {
        if case .available = self { return true }
        return false
    }
}

protocol ProjectCloudSyncServiceProtocol {
    /// SwiftData access is MainActor-isolated. ModelContext shares SwiftData's
    /// FutureCache with SwiftUI @Query, so it must not be touched after an
    /// async network boundary from a cooperative executor.
    @MainActor
    func syncProject(_ project: StoryProject, modelContext: ModelContext) async throws
    func syncProjectSnapshot(localProjectID: String, payload: ProjectImportExportPayload) async throws
    @MainActor
    func syncAllProjects(in context: ModelContext) async throws
    func deleteSnapshot(forLocalProjectID localProjectID: String) async throws
    func deleteSnapshot(
        forLocalProjectID localProjectID: String,
        matching payload: ProjectImportExportPayload
    ) async throws
    func deleteProjectLineage(lineageID: String, localProjectID: String) async throws
    func cloudSnapshotPresence() async -> CloudSnapshotPresence

    /// Returns the current count of `project_snapshots` rows in Supabase for the
    /// signed-in user. Used to populate the Diagnostics "Cloud project snapshots"
    /// field — that field had been hardcoded to nil because nothing fetched the
    /// count. Mirrors `GenerationOutputSyncServiceProtocol.fetchCloudOutputCount`.
    func fetchCloudProjectSnapshotCount() async throws -> Int
    @MainActor
    func restoreAllProjects(into context: ModelContext, includeTombstoned: Bool) async throws -> ProjectRestoreReport
    /// Restore only one project snapshot, scoped to its canonical lineage. Used by
    /// project-scoped flows such as Accept All so completion cannot reconcile
    /// unrelated projects. The cloud snapshot is identified by EITHER the local
    /// project id OR the canonical lineage id, so a drifted/historical
    /// `local_project_id` for the same lineage still reconciles the correct
    /// project. Returns `targetedSnapshotNotFound` if no row matches and
    /// `ambiguousSnapshotIdentity` if any returned row belongs to a different
    /// lineage; both failures are explicit so callers never see a successful
    /// empty restore when the requested canonical project should exist.
    @MainActor
    func restoreProject(
        localProjectID: UUID,
        projectLineageID: UUID,
        into context: ModelContext,
        includeTombstoned: Bool
    ) async throws -> ProjectRestoreReport
    /// Reconcile local SwiftData projects against a tombstone set BEFORE upload.
    /// Matching projects (by local id OR lineage id) are deleted from the context,
    /// their local JSON backups are removed, and the context is saved. Returns a
    /// report describing what was deleted. Throws on context save failure so the
    /// caller can fail closed before any upload.
    @MainActor
    func reconcileLocalProjectsAgainstTombstones(
        tombstones: SyncTombstoneSet,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) throws -> ProjectReconciliationReport
    /// Fetch the current authenticated user's project tombstones and
    /// reconcile the local SwiftData store against them BEFORE any
    /// upload. Fails closed (throws) on tombstone-fetch failure so the
    /// caller can skip the upload rather than risk resurrecting a
    /// deleted project. Backup-deletion failures are non-fatal and
    /// surfaced in the report.
    @MainActor
    func reconcileProjectTombstonesBeforeUpload(
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) async throws -> ProjectReconciliationReport
}

extension ProjectCloudSyncServiceProtocol {
    func deleteProjectLineage(lineageID: String, localProjectID: String) async throws {
        try await deleteSnapshot(forLocalProjectID: localProjectID)
    }

    func deleteSnapshot(
        forLocalProjectID localProjectID: String,
        matching payload: ProjectImportExportPayload
    ) async throws {
        try await deleteSnapshot(forLocalProjectID: localProjectID)
    }

    @MainActor
    func restoreAllProjects(into context: ModelContext) async throws -> ProjectRestoreReport {
        try await restoreAllProjects(into: context, includeTombstoned: false)
    }

    /// Default-lineage convenience for non-Accept-All callers that already
    /// canonicalize via `localProjectID`. Prefer the explicit
    /// `restoreProject(localProjectID:projectLineageID:...)` overload whenever
    /// the caller has access to the canonical lineage id (e.g. Accept All).
    @MainActor
    func restoreProject(
        localProjectID: UUID,
        into context: ModelContext,
        includeTombstoned: Bool = false
    ) async throws -> ProjectRestoreReport {
        try await restoreProject(
            localProjectID: localProjectID,
            projectLineageID: localProjectID,
            into: context,
            includeTombstoned: includeTombstoned
        )
    }

    /// Default no-op reconciliation. Concrete services should override this to
    /// actually delete tombstoned local projects. Tests that need to verify
    /// deletion behaviour inject a service that overrides this implementation.
    @MainActor
    func reconcileLocalProjectsAgainstTombstones(
        tombstones: SyncTombstoneSet,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) throws -> ProjectReconciliationReport {
        ProjectReconciliationReport(deletedCount: 0, deletedLocalIDs: [], deletedLineageIDs: [], skippedBackupFailureIDs: [])
    }
}

struct ProjectRestoreReport {
    let projects: [StoryProject]
    let localProjectCountBefore: Int
    let cloudProjectCountBefore: Int
    let insertedCount: Int
    let updatedCount: Int
    let skippedTombstonedCount: Int
    let duplicateWarnings: [String]

    var summaryMessage: String {
        var parts: [String] = []
        parts.append("Projects restored: \(insertedCount)")
        parts.append("Projects updated: \(updatedCount)")
        if !duplicateWarnings.isEmpty {
            parts.append("Duplicates repaired: \(duplicateWarnings.count)")
        }
        if skippedTombstonedCount > 0 {
            parts.append("Skipped (deleted): \(skippedTombstonedCount)")
        }
        return parts.joined(separator: ", ")
    }
}

/// Outcome of the pre-upload tombstone reconciliation step.
///
/// Counts how many local SwiftData projects were removed because their stable
/// identity matched a tombstone fetched for the currently authenticated user.
/// Matching is by local id OR lineage id; matching projects are deleted from
/// the context, their local JSON recovery backups are removed, and the context
/// is saved. `skippedBackupFailureIDs` lists projects whose backups could not
/// be removed (the local deletion still happened, but those files may still
/// be recovered from disk — surfaced for diagnostics).
struct ProjectReconciliationReport {
    let deletedCount: Int
    let deletedLocalIDs: [String]
    let deletedLineageIDs: [String]
    let skippedBackupFailureIDs: [String]

    var summaryMessage: String {
        if deletedCount == 0 {
            return "No local projects needed tombstone reconciliation."
        }
        var parts = ["Reconciled deleted projects: \(deletedCount)"]
        if !skippedBackupFailureIDs.isEmpty {
            parts.append("Backup cleanup failures: \(skippedBackupFailureIDs.count)")
        }
        return parts.joined(separator: ", ")
    }
}

/// Identifies the scope of a project restore. Distinct scopes must never coalesce:
/// a full restore and a targeted restore run as independent operations, even if
/// they reach the network concurrently. Two targeted restores for the SAME
/// (localProjectID, lineageID) pair MAY coalesce so an Accept All completion and
/// a concurrent explicit refresh do not double-fetch.
enum ProjectRestoreScope: Hashable {
    case allProjects
    case project(localProjectID: UUID, lineageID: UUID)
}

/// Single-flight gate for project restores. Each distinct scope coalesces its
/// own in-flight task; concurrent callers with identical scopes share one fetch
/// and receive the same report, while callers with different scopes run
/// independently and never piggyback on an unrelated operation. Different
/// scopes that race are serialized through independent tasks rather than
/// conflated — a full restore cannot satisfy a targeted restore and a
/// targeted restore for project A cannot satisfy a targeted restore for
/// project B.
@MainActor
final class ProjectRestoreOperationGate {
    private var activeTasks: [ProjectRestoreScope: Task<ProjectRestoreReport, Error>] = [:]

    func run(
        scope: ProjectRestoreScope,
        _ operation: @escaping @MainActor () async throws -> ProjectRestoreReport
    ) async throws -> ProjectRestoreReport {
        if let activeTask = activeTasks[scope] {
            return try await activeTask.value
        }

        let task = Task { @MainActor in try await operation() }
        activeTasks[scope] = task
        do {
            let report = try await task.value
            activeTasks[scope] = nil
            return report
        } catch {
            activeTasks[scope] = nil
            throw error
        }
    }
}

/// Serializes project snapshot writes and deletes. Actor reentrancy alone does not
/// provide this guarantee, so callers explicitly queue while another mutation is
/// awaiting the network.
actor ProjectCloudMutationGate {
    private var isLocked = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func run<T>(_ operation: () async throws -> T) async rethrows -> T {
        await acquire()
        defer { release() }
        return try await operation()
    }

    private func acquire() async {
        guard isLocked else {
            isLocked = true
            return
        }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    private func release() {
        guard !waiters.isEmpty else {
            isLocked = false
            return
        }
        waiters.removeFirst().resume()
    }
}

final class ProjectCloudSyncService: ProjectCloudSyncServiceProtocol {

    static let shared = ProjectCloudSyncService()

    private let authService: AuthService
    private let sessionProvider: SupabaseSessionProvider
    private let session: URLSession
    private let configuration: ValidatedSupabaseConfiguration?
    private let tombstoneService: any SyncTombstoneServiceProtocol
    private let mutationGate = ProjectCloudMutationGate()
    private let logger = Logger(subsystem: "CathedralOS", category: "ProjectSync")

    @MainActor private lazy var restoreOperationGate = ProjectRestoreOperationGate()

    init(
        authService: AuthService = BackendAuthService.shared,
        sessionProvider: SupabaseSessionProvider? = nil,
        session: URLSession = .shared,
        configuration: ValidatedSupabaseConfiguration? = nil,
        tombstoneService: any SyncTombstoneServiceProtocol = SupabaseSyncTombstoneService.shared
    ) {
        self.authService = authService
        self.sessionProvider = sessionProvider ?? AuthSessionResolver(authService: authService)
        self.session = session
        self.configuration = configuration
        self.tombstoneService = tombstoneService
    }

    @MainActor
    func syncProject(_ project: StoryProject, modelContext: ModelContext) async throws {
        let payload = ProjectSchemaTemplateBuilder.build(project: project, modelContext: modelContext)
        try await syncProjectSnapshot(localProjectID: project.id.uuidString, payload: payload)
    }

    func syncProjectSnapshot(localProjectID: String, payload: ProjectImportExportPayload) async throws {
        try await mutationGate.run {
            // Individual saves and local-backup tasks use this path instead of
            // syncAllProjects. Honor delete intent here too so a stale upload that
            // finishes after Delete Everywhere cannot recreate the cloud snapshot.
            // Resolve through this service first to preserve ProjectCloudSyncError
            // semantics for signed-out/misconfigured callers.
            _ = try await validatedClientAndSession()
            let tombstones = try await tombstoneService.fetchProjectTombstones()
            let localID = localProjectID
            let lineageID = payload.project.lineageID ?? localID
            let isDeleted = tombstones.isTombstoned(localID: localID)
                || tombstones.isTombstoned(lineageID: lineageID)
            guard !isDeleted else {
                logger.log("Skipped tombstoned project upload \(localProjectID, privacy: .public)")
                return
            }
            try await syncSnapshots([
                .init(localProjectID: localProjectID, payload: payload)
            ])
        }
    }

    @MainActor
    func syncAllProjects(in context: ModelContext) async throws {
        let descriptor = FetchDescriptor<StoryProject>()
        let projects = try context.fetch(descriptor)
        guard !projects.isEmpty else { return }
        // Bulk sync can observe a project that another context recently deleted.
        // Honor delete intent on upload as well as restore so Sync Everything
        // cannot recreate a snapshot that was deliberately removed.
        let candidates = projects.map { project in
            ProjectSnapshotSyncInput(
                localProjectID: project.id.uuidString,
                // Root-fetch beats via modelContext — arc.beats can retain deleted
                // SwiftData objects and resurrect them on upload.
                payload: ProjectSchemaTemplateBuilder.build(project: project, modelContext: context)
            )
        }
        try await mutationGate.run {
            let tombstones = try await tombstoneService.fetchProjectTombstones()
            let snapshots = candidates.compactMap { candidate -> ProjectSnapshotSyncInput? in
                let localID = candidate.localProjectID
                let lineageID = candidate.payload.project.lineageID ?? localID
                let isDeleted = tombstones.isTombstoned(localID: localID)
                    || tombstones.isTombstoned(lineageID: lineageID)
                guard !isDeleted else {
                    logger.log("Skipped tombstoned project upload \(candidate.localProjectID, privacy: .public)")
                    return nil
                }
                return candidate
            }
            guard !snapshots.isEmpty else { return }
            try await syncSnapshots(snapshots)
        }
    }

    func deleteSnapshot(forLocalProjectID localProjectID: String) async throws {
        try await deleteResolvedSnapshot(forLocalProjectID: localProjectID, matching: nil)
    }

    /// Atomically records irreversible lineage deletion intent and deletes every
    /// owned historical snapshot in that lineage on the server.
    func deleteProjectLineage(lineageID: String, localProjectID: String) async throws {
        try await mutationGate.run {
            let (client, user, accessToken) = try await validatedClientAndSession()

            // The RPC deletes by server lineage, but older rows can carry a
            // different snapshot_json.project.id than local_project_id. Record
            // every identity claimed by the matched row before invoking the
            // lineage delete so recovery cannot upload that drifted identity
            // after the canonical row is removed.
            var lookupComponents = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
            lookupComponents?.queryItems = [
                URLQueryItem(name: "user_id", value: "eq.\(user.id)"),
                URLQueryItem(name: "select", value: "id,user_id,local_project_id,snapshot_json")
            ]
            if let lookupURL = lookupComponents?.url {
                var lookupRequest = client.authorizedRequest(for: lookupURL, userAccessToken: accessToken)
                lookupRequest.httpMethod = "GET"
                let ownedRows = try await fetch([ProjectSnapshotIdentityRow].self, request: lookupRequest)
                guard ownedRows.allSatisfy({ $0.userID == user.id }) else {
                    throw ProjectCloudSyncError.decodingError(ProjectSnapshotDeleteVerificationError.unverified)
                }
                let requestedIdentity = canonicalProjectIdentity(localProjectID)
                for row in ownedRows where row.claimedIdentities.contains(requestedIdentity) {
                    for identity in row.claimedIdentities {
                        await tombstoneService.record(
                            SyncTombstone(
                                userID: user.id,
                                entityType: .project,
                                localEntityID: identity,
                                cloudEntityID: row.id,
                                deletionScope: .everywhere,
                                reason: nil,
                                projectName: row.snapshotJSON.projectName
                            )
                        )
                    }
                }
            }

            let url = restURL(client: client, path: "rpc/delete_project_lineage")
            var request = client.authorizedRequest(for: url, userAccessToken: accessToken)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(
                ProjectLineageDeleteRequest(lineageID: lineageID, localProjectID: localProjectID)
            )
            let response = try await fetch([ProjectLineageDeleteResponse].self, request: request).first
            guard let response, response.deletionConfirmed else {
                throw ProjectCloudSyncError.snapshotDeletionNotConfirmed(localProjectID: localProjectID)
            }
        }
    }

    func deleteSnapshot(
        forLocalProjectID localProjectID: String,
        matching payload: ProjectImportExportPayload
    ) async throws {
        try await deleteResolvedSnapshot(forLocalProjectID: localProjectID, matching: payload)
    }

    private func deleteResolvedSnapshot(
        forLocalProjectID localProjectID: String,
        matching payload: ProjectImportExportPayload?
    ) async throws {
        try await mutationGate.run {
            let (client, user, accessToken) = try await validatedClientAndSession()
            var lookupComponents = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
            // Read the complete RLS-scoped identity surface. Legacy rows can have a
            // different local_project_id than snapshot_json.project.id, and restore
            // gives precedence to any UUID-valued local_project_id.
            lookupComponents?.queryItems = [
                URLQueryItem(name: "user_id", value: "eq.\(user.id)"),
                URLQueryItem(name: "select", value: "id,user_id,local_project_id,snapshot_json")
            ]
            guard let lookupURL = lookupComponents?.url else {
                throw ProjectCloudSyncError.notConfigured
            }
            var lookupRequest = client.authorizedRequest(for: lookupURL, userAccessToken: accessToken)
            lookupRequest.httpMethod = "GET"
            let ownedRows = try await fetch([ProjectSnapshotIdentityRow].self, request: lookupRequest)
            guard ownedRows.allSatisfy({ $0.userID == user.id }) else {
                throw ProjectCloudSyncError.decodingError(ProjectSnapshotDeleteVerificationError.unverified)
            }
            let requestedIdentity = canonicalProjectIdentity(localProjectID)
            let identityMatches = ownedRows.filter { row in
                row.claimedIdentities.contains(requestedIdentity)
            }

            guard identityMatches.count <= 1 else {
                throw ProjectCloudSyncError.ambiguousSnapshotIdentity(localProjectID: localProjectID)
            }

            let resolvedRow: ProjectSnapshotIdentityRow
            if let identityMatch = identityMatches.first {
                resolvedRow = identityMatch
            } else {
                // An empty authenticated/RLS-scoped read proves there is no owned
                // cloud snapshot to remove. A nonempty read requires an unambiguous
                // payload match; silently accepting it could leave a drifted row
                // available for a later restore.
                guard !ownedRows.isEmpty else { return }
                guard let payload else {
                    throw ProjectCloudSyncError.snapshotDeletionNotConfirmed(localProjectID: localProjectID)
                }

                let contentMatches = ownedRows.filter { $0.matchesProjectContent(payload) }
                guard contentMatches.count <= 1 else {
                    throw ProjectCloudSyncError.ambiguousSnapshotIdentity(localProjectID: localProjectID)
                }
                if let contentMatch = contentMatches.first {
                    resolvedRow = contentMatch
                } else {
                    throw ProjectCloudSyncError.snapshotDeletionNotConfirmed(localProjectID: localProjectID)
                }
            }

            // Cover every identity used by restore/upload before the DELETE. This
            // closes the delete-vs-upload race even for drifted legacy rows.
            let tombstoneProjectName = resolvedRow.snapshotJSON.projectName
            for identity in resolvedRow.claimedIdentities {
                await tombstoneService.record(
                    SyncTombstone(
                        userID: user.id,
                        entityType: .project,
                        localEntityID: identity,
                        cloudEntityID: resolvedRow.id,
                        deletionScope: .everywhere,
                        reason: nil,
                        projectName: tombstoneProjectName
                    )
                )
            }

            var deleteComponents = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
            deleteComponents?.queryItems = [
                URLQueryItem(name: "id", value: "eq.\(resolvedRow.id)"),
                URLQueryItem(name: "user_id", value: "eq.\(user.id)")
            ]
            guard let deleteURL = deleteComponents?.url else {
                throw ProjectCloudSyncError.notConfigured
            }

            var request = client.authorizedRequest(for: deleteURL, userAccessToken: accessToken)
            request.httpMethod = "DELETE"
            request.setValue("return=representation", forHTTPHeaderField: "Prefer")

            let deleted = try await fetch([ProjectSnapshotDeleteResponse].self, request: request)
            guard !deleted.isEmpty else {
                throw ProjectCloudSyncError.snapshotDeletionNotConfirmed(localProjectID: localProjectID)
            }
            guard deleted.allSatisfy({ $0.id == resolvedRow.id }) else {
                throw ProjectCloudSyncError.decodingError(ProjectSnapshotDeleteVerificationError.unverified)
            }

            // Verify the resolved canonical primary key, never the original legacy filter.
            var verifyComponents = deleteComponents
            verifyComponents?.queryItems?.append(URLQueryItem(name: "select", value: "id"))
            guard let verifyURL = verifyComponents?.url else {
                throw ProjectCloudSyncError.decodingError(ProjectSnapshotDeleteVerificationError.unverified)
            }
            var verifyRequest = client.authorizedRequest(for: verifyURL, userAccessToken: accessToken)
            verifyRequest.httpMethod = "GET"
            let remaining = try await fetch([ProjectSnapshotDeleteResponse].self, request: verifyRequest)
            guard remaining.isEmpty else {
                throw ProjectCloudSyncError.decodingError(ProjectSnapshotDeleteVerificationError.unverified)
            }
        }
    }

    private func canonicalProjectIdentity(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return UUID(uuidString: trimmed)?.uuidString.lowercased() ?? trimmed.lowercased()
    }

    /// Reconcile local SwiftData projects against the supplied tombstone set.
    /// Deletes any project whose local id OR lineage id matches a tombstone,
    /// removes its local JSON recovery backups, and saves the context.
    ///
    /// The caller (DataDurabilityCoordinator) is responsible for fetching the
    /// tombstone set and for failing closed on tombstone-fetch errors — this
    /// method assumes the supplied set is the current best knowledge for the
    /// authenticated user. Matching reuses the existing `SyncTombstoneSet`
    /// normalization, which lowercases and trims candidate ids, so no second
    /// normalizer is introduced here.
    ///
    /// Throws on context save failure so the caller can fail closed before
    /// any upload. Backup-deletion failures are non-fatal — the local deletion
    /// still happens, but those project ids are surfaced in the report.
    @MainActor
    func reconcileLocalProjectsAgainstTombstones(
        tombstones: SyncTombstoneSet,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) throws -> ProjectReconciliationReport {
        try Self.reconcileLocalProjects(
            in: context,
            against: tombstones,
            backupDeletionService: backupDeletionService
        )
    }

    /// High-level entry point. Fetches the authenticated user's project
    /// tombstones (which also drains any pending outbox entries) and
    /// reconciles the local SwiftData store against them. The fetch is
    /// serialized with other mutations via `mutationGate` so that an
    /// upload cannot start while reconciliation is in progress.
    @MainActor
    func reconcileProjectTombstonesBeforeUpload(
        backupDeletionService: any ProjectBackupDeletionServiceProtocol,
        in context: ModelContext
    ) async throws -> ProjectReconciliationReport {
        try await mutationGate.run {
            _ = try await validatedClientAndSession()
            let tombstones = try await tombstoneService.fetchProjectTombstones()
            return try Self.reconcileLocalProjects(
                in: context,
                against: tombstones,
                backupDeletionService: backupDeletionService
            )
        }
    }

    /// Static reconciliation core. Identifies local projects whose
    /// local id OR lineage id matches a tombstone, deletes them from
    /// the context, saves the context, then best-effort removes their
    /// local JSON recovery backups.
    ///
    /// Order matters: context delete + save FIRST (a save failure
    /// rolls back both the deletion and the local-state intent, and
    /// leaves backups intact for the next reconciliation pass), then
    /// best-effort backup cleanup. Backup failures do not fail the
    /// reconciliation — the local deletion still happens.
    private static func reconcileLocalProjects(
        in context: ModelContext,
        against tombstones: SyncTombstoneSet,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol
    ) throws -> ProjectReconciliationReport {
        let projects = try context.fetch(FetchDescriptor<StoryProject>())
        guard !projects.isEmpty else {
            return ProjectReconciliationReport(
                deletedCount: 0,
                deletedLocalIDs: [],
                deletedLineageIDs: [],
                skippedBackupFailureIDs: []
            )
        }

        var deletedLocalIDs: [String] = []
        var deletedLineageIDs: [String] = []

        for project in projects {
            let localID = project.id.uuidString
            let lineageID = project.lineageID?.uuidString ?? localID
            let tombstonedByLocal = tombstones.isTombstoned(localID: localID)
            let tombstonedByLineage = tombstones.isTombstoned(lineageID: lineageID)
            if tombstonedByLocal || tombstonedByLineage {
                context.delete(project)
                deletedLocalIDs.append(localID)
                deletedLineageIDs.append(lineageID)
            }
        }

        if !deletedLocalIDs.isEmpty {
            do {
                try context.save()
            } catch {
                context.rollback()
                throw error
            }
        }

        var skippedBackupFailureIDs: [String] = []
        for localID in deletedLocalIDs {
            do {
                try backupDeletionService.deleteBackups(forProjectID: localID)
            } catch {
                skippedBackupFailureIDs.append(localID)
            }
        }

        return ProjectReconciliationReport(
            deletedCount: deletedLocalIDs.count,
            deletedLocalIDs: deletedLocalIDs,
            deletedLineageIDs: deletedLineageIDs,
            skippedBackupFailureIDs: skippedBackupFailureIDs
        )
    }

    func cloudSnapshotPresence() async -> CloudSnapshotPresence {
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        guard authService.authState.isSignedIn else {
            return .signedOut
        }
        do {
            let (client, _, accessToken) = try await validatedClientAndSession()
            var components = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
            components?.queryItems = [
                URLQueryItem(name: "select", value: "local_project_id")
            ]
            guard let url = components?.url else { return .failed(ProjectCloudSyncError.notConfigured) }

            var request = client.authorizedRequest(for: url, userAccessToken: accessToken)
            request.httpMethod = "GET"

            let rows = try await fetch([ProjectSnapshotPresenceRow].self, request: request)
            return rows.isEmpty ? .none : .available(count: rows.count)
        } catch {
            return .failed(error)
        }
    }

    // MARK: - Cloud count

    /// Mirrors `SupabaseGenerationOutputSyncService.fetchCloudOutputCount()` so
    /// the Diagnostics screen's "Cloud project snapshots" line stops showing
    /// "Unavailable" forever. Hits `project_snapshots?select=local_project_id`
    /// with the same bearer-token / validatedClientAndSession plumbing as the
    /// presence + restore flows above. The `select` column is intentionally
    /// `local_project_id` rather than `id` because RLS exposes only the
    /// user-owned `local_project_id` (and `id` would force PostgREST to deny
    /// when the policy hides `id`). The actual column choice doesn't affect
    /// the row count we return.
    func fetchCloudProjectSnapshotCount() async throws -> Int {
        let (client, _, accessToken) = try await validatedClientAndSession()
        var components = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "select", value: "local_project_id")]
        guard let url = components?.url else {
            throw ProjectCloudSyncError.notConfigured
        }
        var request = client.authorizedRequest(for: url, userAccessToken: accessToken)
        request.httpMethod = "GET"
        let rows = try await fetch([ProjectSnapshotCountRecord].self, request: request)
        return rows.count
    }

    @MainActor
    func restoreAllProjects(into context: ModelContext, includeTombstoned: Bool) async throws -> ProjectRestoreReport {
        try await restoreOperationGate.run(scope: .allProjects) {
            try await self.restoreProjects(into: context, includeTombstoned: includeTombstoned, scope: .allProjects)
        }
    }

    @MainActor
    func restoreProject(
        localProjectID: UUID,
        projectLineageID: UUID,
        into context: ModelContext,
        includeTombstoned: Bool
    ) async throws -> ProjectRestoreReport {
        let scope = ProjectRestoreScope.project(localProjectID: localProjectID, lineageID: projectLineageID)
        return try await restoreOperationGate.run(scope: scope) {
            try await self.restoreProjects(
                into: context,
                includeTombstoned: includeTombstoned,
                scope: scope
            )
        }
    }

    /// Resolve the server-owned lineage for an Outline before an Accept All
    /// request. A restored local project can carry a stale lineage, while the
    /// Outline row already points at the canonical snapshot lineage. Accept All
    /// must target that server identity rather than trusting the stale local
    /// value as the restore lookup key.
    func fetchCanonicalOutlineLineage(outlineID: UUID) async throws -> UUID {
        let (client, _, accessToken) = try await validatedClientAndSession()
        var components = URLComponents(
            url: restURL(client: client, path: "outlines"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            URLQueryItem(name: "id", value: "eq.\(outlineID.uuidString)"),
            URLQueryItem(name: "select", value: "lineage_id"),
            URLQueryItem(name: "limit", value: "1"),
        ]
        guard let url = components?.url else {
            throw ProjectCloudSyncError.notConfigured
        }

        var request = client.authorizedRequest(for: url, userAccessToken: accessToken)
        request.httpMethod = "GET"
        let rows = try await fetch([OutlineCloudIdentityRecord].self, request: request)
        guard let row = rows.first else {
            throw ProjectCloudSyncError.outlineNotFound(outlineID: outlineID.uuidString)
        }
        guard let lineageID = row.lineageID else {
            throw ProjectCloudSyncError.outlineMissingCanonicalLineage(outlineID: outlineID.uuidString)
        }
        return lineageID
    }

    @MainActor
    private func restoreProjects(
        into context: ModelContext,
        includeTombstoned: Bool,
        scope: ProjectRestoreScope
    ) async throws -> ProjectRestoreReport {

        // Phase A: fetch and decode cloud payloads into plain DTOs.
        let (client, _, accessToken) = try await validatedClientAndSession()
        var components = URLComponents(url: restURL(client: client, path: "project_snapshots"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "select", value: "local_project_id,lineage_id,snapshot_json,updated_at"),
            URLQueryItem(name: "order", value: "updated_at.desc")
        ]

        // Targeted scopes fetch by canonical lineage OR the known local id/alias.
        // The OR filter preserves the canonical-lineage semantics used elsewhere
        // in project sync while still resolving a historical/drifted
        // `local_project_id` for the same lineage. A single-column filter would
        // silently fetch zero rows when only the lineage column matches.
        if case let .project(localProjectID, lineageID) = scope {
            let orValue = "(local_project_id.eq.\(localProjectID.uuidString),lineage_id.eq.\(lineageID.uuidString))"
            components?.queryItems?.append(URLQueryItem(name: "or", value: orValue))
        }
        guard let url = components?.url else {
            throw ProjectCloudSyncError.notConfigured
        }

        var request = client.authorizedRequest(for: url, userAccessToken: accessToken)
        request.httpMethod = "GET"

        let rows = try await fetch([ProjectSnapshotCloudRecord].self, request: request)

        // Phase B: targeted identity pre-flight.
        // Accept All completion means the canonical project should exist on the
        // server; silently returning an empty report on a missing row would
        // mislabel the refresh as successful. Verify every returned row belongs
        // to the requested canonical lineage (either via `lineage_id`, the known
        // local id, or a `snapshot_json.project.id` alias). Fail closed on
        // mismatched rows so an ambiguous upstream read cannot leak a different
        // project's snapshot into this project.
        if case let .project(targetedLocalID, targetedLineageID) = scope {
            let canonicalLocal = targetedLocalID.uuidString.lowercased()
            let canonicalLineage = targetedLineageID.uuidString.lowercased()
            if let mismatch = rows.first(where: { row in
                let rowLineage = row.lineageID?.uuidString.lowercased()
                let identities = self.claimedIdentities(for: row)
                // An explicit lineage is authoritative. A matching local alias
                // must not allow a different canonical lineage through.
                if let rowLineage { return rowLineage != canonicalLineage }
                return !identities.contains(canonicalLocal)
            }) {
                throw ProjectCloudSyncError.ambiguousSnapshotIdentity(
                    localProjectID: mismatch.localProjectID
                )
            }
            if rows.isEmpty {
                throw ProjectCloudSyncError.targetedSnapshotNotFound(
                    localProjectID: canonicalLocal,
                    lineageID: canonicalLineage
                )
            }
        }

        // Phase C: reconcile DTOs into SwiftData.
        let localProjectCountBefore = try context.fetchCount(FetchDescriptor<StoryProject>())
        logger.log(
            "Restore starting: scope=\(self.scopeDescription(scope), privacy: .public) local_before=\(localProjectCountBefore, privacy: .public) cloud_fetched=\(rows.count, privacy: .public)"
        )

        // Targeted restores must not inspect or mutate unrelated local projects.
        // The full restore path retains its existing duplicate repair behavior.
        let dedupeWarnings: [String]
        switch scope {
        case .allProjects:
            dedupeWarnings = try deduplicateLocalProjects(in: context)
        case .project:
            dedupeWarnings = []
        }
        let cloudWarnings = duplicateWarnings(in: rows)
        let duplicateWarnings = dedupeWarnings + cloudWarnings

        // Fail closed if delete knowledge is unavailable; restoring without it can
        // resurrect projects that were intentionally deleted while offline.
        let tombstones = includeTombstoned
            ? SyncTombstoneSet(records: [])
            : (try await tombstoneService.fetchProjectTombstones())
        let reconciledRows = deduplicatedRows(rows)

        var touchedProjects: [StoryProject] = []
        var insertedCount = 0
        var updatedCount = 0
        var skippedTombstonedCount = 0
        var touchedIDs = Set<UUID>()

        for row in reconciledRows {
            guard let projectID = restoredProjectID(for: row) else {
                logger.warning("Skipping project snapshot without stable project id.")
                continue
            }
            // A cloud-backed project must carry an explicit canonical lineage.
            // Falling back to the local project UUID here makes a restored copy
            // look like a new project and later causes Accept All's lineage
            // contract to reject the request. Genuinely new local projects keep
            // their existing `lineageID ?? id` behavior outside this restore path.
            guard let lineageID = row.lineageID
                ?? row.snapshotJSON.project.lineageID.flatMap(UUID.init(uuidString:)) else {
                throw ProjectCloudSyncError.missingCanonicalLineage(
                    localProjectID: projectID.uuidString
                )
            }
            if !includeTombstoned, (
                tombstones.isTombstoned(lineageID: lineageID.uuidString)
                    || tombstones.isTombstoned(localID: row.localProjectID)
            ) {
                skippedTombstonedCount += 1
                logger.log("Skipped tombstoned project \(projectID.uuidString, privacy: .public)")
                continue
            }

            let existingProject = findLocalProject(projectID: projectID, in: context)
            let nestedBefore = nestedEntityCounts(existingProject)

            let project: StoryProject
            let isUpdate: Bool
            if let existing = existingProject {
                reconcileProject(existing, with: row.snapshotJSON, in: context)
                existing.lineageID = lineageID
                project = existing
                isUpdate = true
            } else {
                let newProject = ProjectImportMapper.map(row.snapshotJSON)
                newProject.id = projectID
                newProject.lineageID = lineageID
                context.insert(newProject)
                // `ProjectImportMapper` constructs the legacy top-level graph,
                // while the canonical restore contract also includes grouped
                // outline sections and authoritative replacement semantics.
                // Reconcile the full payload for newly inserted projects too;
                // otherwise child sections disappear on the first restore and
                // only become visible after a later update restore.
                reconcileProject(newProject, with: row.snapshotJSON, in: context)
                project = newProject
                isUpdate = false
            }

            let nestedAfter = nestedEntityCounts(project)

            // Hard duplicate detection: stop and surface rather than crash.
            if let duplicateDetail = detectDuplicateChildIDs(in: project) {
                logger.error(
                    "Duplicate child IDs detected in project \(projectID.uuidString, privacy: .public): \(duplicateDetail, privacy: .public)"
                )
                throw ProjectCloudSyncError.duplicateChildIDsDetected(
                    localProjectID: projectID.uuidString,
                    detail: duplicateDetail
                )
            }

            // Log diagnostics before save.
            let existingState = existingProject != nil ? "yes" : "no"
            let nestedSummary = [
                "chars \(nestedBefore.characters)->\(nestedAfter.characters)",
                "sparks \(nestedBefore.sparks)->\(nestedAfter.sparks)",
                "aftertastes \(nestedBefore.aftertastes)->\(nestedAfter.aftertastes)",
                "relationships \(nestedBefore.relationships)->\(nestedAfter.relationships)",
                "questions \(nestedBefore.themeQuestions)->\(nestedAfter.themeQuestions)",
                "motifs \(nestedBefore.motifs)->\(nestedAfter.motifs)"
            ].joined(separator: " ")
            logger.log(
                "Restore project \(projectID.uuidString, privacy: .public) existing=\(existingState, privacy: .public) \(nestedSummary, privacy: .public) saving..."
            )

            // Save one project at a time; surface failure with identifying context.
            do {
                try context.save()
                logger.log("Restore save succeeded for project \(projectID.uuidString, privacy: .public)")
            } catch {
                logger.error(
                    "Restore save FAILED for project \(projectID.uuidString, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
                throw ProjectCloudSyncError.saveFailed(localProjectID: projectID.uuidString, underlying: error)
            }

            if touchedIDs.insert(project.id).inserted {
                touchedProjects.append(project)
                if isUpdate {
                    updatedCount += 1
                } else {
                    insertedCount += 1
                }
            }
        }

        let restoreSummary = [
            "local_before=\(localProjectCountBefore)",
            "cloud_fetched=\(rows.count)",
            "inserted=\(insertedCount)",
            "updated=\(updatedCount)",
            "skipped_tombstoned=\(skippedTombstonedCount)",
            "duplicate_warnings=\(duplicateWarnings.count)"
        ].joined(separator: " ")
        logger.log("Restore complete: \(restoreSummary, privacy: .public)")
        duplicateWarnings.forEach { warning in
            logger.warning("\(warning, privacy: .public)")
        }

        return ProjectRestoreReport(
            projects: touchedProjects,
            localProjectCountBefore: localProjectCountBefore,
            cloudProjectCountBefore: rows.count,
            insertedCount: insertedCount,
            updatedCount: updatedCount,
            skippedTombstonedCount: skippedTombstonedCount,
            duplicateWarnings: duplicateWarnings
        )
    }

    private func syncSnapshots(_ snapshots: [ProjectSnapshotSyncInput]) async throws {
        guard !snapshots.isEmpty else { return }
        let (client, user, accessToken) = try await validatedClientAndSession()
        // PR 10 (recipe-to-acceptance recovery arc): call the canonical
        // write path RPC instead of a blind PostgREST upsert so a stale
        // client payload can no longer erase server-authoritative Outline
        // sections by omission. The RPC reconciles the incoming snapshot
        // with relational outline_sections and retains server sections
        // absent from client unless explicit delete intent exists.
        // restURL returns non-optional URL (matches the pattern used by
        // 7 other call sites in this file). No guard let needed.
        let resolvedURL = restURL(client: client, path: "rpc/write_project_snapshot_canonical")

        var request = client.authorizedRequest(for: resolvedURL, userAccessToken: accessToken)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        do {
            // The RPC accepts an array of canonical-write arguments, one
            // per snapshot. iOS does not currently surface an explicit
            // section-delete intent at the snapshot layer (deletions flow
            // through OutlineSuggestionsReviewView / SectionEmbedService),
            // so p_deleted_section_ids is an empty array per call.
            // Encode the Codable snapshot payload first, then bridge its
            // JSON object into the mixed-type RPC dictionary.
            let payload: [[String: Any]] = try snapshots.map { snapshot in
                let snapshotData = try encoder.encode(snapshot.payload)
                guard let snapshotJSON = try JSONSerialization.jsonObject(
                    with: snapshotData,
                    options: [.fragmentsAllowed]
                ) as? [String: Any] else {
                    throw ProjectCloudSyncError.encodingError(
                        NSError(domain: "ProjectCloudSync", code: 1)
                    )
                }
                return [
                    "p_user_id": user.id,
                    "p_local_project_id": snapshot.localProjectID,
                    "p_schema": snapshot.payload.schema,
                    "p_version": snapshot.payload.version,
                    "p_snapshot_json": snapshotJSON,
                    "p_deleted_section_ids": [] as [String],
                ]
            }
            request.httpBody = try JSONSerialization.data(
                withJSONObject: payload,
                options: [.sortedKeys]
            )
        } catch {
            throw ProjectCloudSyncError.encodingError(error)
        }

        _ = try await fetch(ProjectSnapshotWriteResponsePayload.self, request: request)
    }

    private func restoredProjectID(for row: ProjectSnapshotCloudRecord) -> UUID? {
        if let primaryID = UUID(uuidString: row.localProjectID) {
            return primaryID
        }
        if let fallbackID = row.snapshotJSON.project.id.flatMap(UUID.init(uuidString:)) {
            return fallbackID
        }
        return nil
    }

    private func deduplicatedRows(_ rows: [ProjectSnapshotCloudRecord]) -> [ProjectSnapshotCloudRecord] {
        var seenKeys = Set<String>()
        var deduplicated: [ProjectSnapshotCloudRecord] = []
        for row in rows {
            let key = restoreKey(for: row)
            guard seenKeys.insert(key).inserted else { continue }
            deduplicated.append(row)
        }
        return deduplicated
    }

    private func duplicateWarnings(in rows: [ProjectSnapshotCloudRecord]) -> [String] {
        var grouped: [String: Int] = [:]
        for row in rows {
            grouped[restoreKey(for: row), default: 0] += 1
        }
        return grouped
            .filter { $0.value > 1 }
            .sorted { $0.key < $1.key }
            .map { key, count in
                "Duplicate cloud snapshot rows detected for project key \(key); using the newest of \(count) rows."
            }
    }

    private func restoreKey(for row: ProjectSnapshotCloudRecord) -> String {
        // The server canonicalizes every proven historical alias onto one lineage.
        // Prefer that durable identity so rows with drifted local_project_id values
        // reconcile once. Separate projects keep separate lineage IDs even when
        // their user-visible content is identical.
        if let lineageID = row.lineageID {
            return "lineage:\(lineageID.uuidString.lowercased())"
        }
        let primary = row.localProjectID.trimmingCharacters(in: .whitespacesAndNewlines)
        if !primary.isEmpty {
            return "local:\(primary)"
        }
        if let fallback = row.snapshotJSON.project.id?.trimmingCharacters(in: .whitespacesAndNewlines),
           !fallback.isEmpty {
            return "snapshot:\(fallback)"
        }
        return "missing:\(snapshotSignature(for: row.snapshotJSON))"
    }

    private func snapshotSignature(for payload: ProjectImportExportPayload) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(payload) else { return "unencodable" }
        return String(data.hashValue, radix: 16)
    }

    private func findLocalProject(projectID: UUID, in context: ModelContext) -> StoryProject? {
        let descriptor = FetchDescriptor<StoryProject>(
            predicate: #Predicate { $0.id == projectID }
        )
        return try? context.fetch(descriptor).first
    }

    /// Returns the set of canonical identities a cloud restore row claims:
    /// its `local_project_id` plus the nested `snapshot_json.project.id`. Shared
    /// shape with `ProjectSnapshotIdentityRow.claimedIdentities` so restore and
    /// delete identity checks normalize UUIDs identically.
    private func claimedIdentities(for row: ProjectSnapshotCloudRecord) -> Set<String> {
        var identities = Set<String>()
        let local = row.localProjectID.trimmingCharacters(in: .whitespacesAndNewlines)
        if !local.isEmpty {
            identities.insert(UUID(uuidString: local)?.uuidString.lowercased() ?? local.lowercased())
        }
        if let nested = row.snapshotJSON.project.id?.trimmingCharacters(in: .whitespacesAndNewlines),
           !nested.isEmpty {
            identities.insert(UUID(uuidString: nested)?.uuidString.lowercased() ?? nested.lowercased())
        }
        return identities
    }

    /// Stable, log-safe description of a restore scope. Targeted scopes include
    /// the local id and lineage id so the diagnostics line is unambiguous when
    /// reviewing concurrent restore activity.
    private func scopeDescription(_ scope: ProjectRestoreScope) -> String {
        switch scope {
        case .allProjects:
            return "all"
        case .project(let localProjectID, let lineageID):
            return "project(local=\(localProjectID.uuidString),lineage=\(lineageID.uuidString))"
        }
    }

    private func deduplicateLocalProjects(in context: ModelContext) throws -> [String] {
        let projects = try context.fetch(FetchDescriptor<StoryProject>())
        let grouped = Dictionary(grouping: projects, by: \.id)
        var warnings: [String] = []
        var changed = false

        for (projectID, duplicates) in grouped where duplicates.count > 1 {
            let sorted = duplicates.sorted { lhs, rhs in
                let lhsScore = projectCompletenessScore(lhs)
                let rhsScore = projectCompletenessScore(rhs)
                if lhsScore != rhsScore { return lhsScore > rhsScore }
                return projectRecencyScore(lhs) > projectRecencyScore(rhs)
            }
            guard let keeper = sorted.first else { continue }
            warnings.append(
                "Duplicate local StoryProject records detected for local_project_id \(projectID.uuidString); kept the most complete record and removed \(duplicates.count - 1) duplicate(s)."
            )
            for duplicate in sorted.dropFirst() {
                mergeProject(duplicate, into: keeper)
                context.delete(duplicate)
                changed = true
            }
        }

        if changed {
            try context.save()
        }
        return warnings
    }

    private func projectCompletenessScore(_ project: StoryProject) -> Int {
        var score = 0
        score += nonEmptyScore(project.name)
        score += nonEmptyScore(project.summary)
        score += nonEmptyScore(project.notes)
        score += nonEmptyScore(project.readingLevel)
        score += nonEmptyScore(project.contentRating)
        score += nonEmptyScore(project.intimacyRating)
        score += nonEmptyScore(project.audienceNotes)
        score += project.characters.count * 10
        score += project.storySparks.count * 10
        score += project.aftertastes.count * 10
        score += project.relationships.count * 10
        score += project.themeQuestions.count * 10
        score += project.motifs.count * 10
        score += project.promptPacks.count * 5
        score += project.generations.count * 5
        if project.projectSetting != nil { score += 20 }
        return score
    }

    private func projectRecencyScore(_ project: StoryProject) -> TimeInterval {
        project.generations
            .map(\.updatedAt.timeIntervalSinceReferenceDate)
            .max() ?? 0
    }

    private func nonEmptyScore(_ value: String?) -> Int {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return 0 }
        return 1
    }

    private func mergeProject(_ source: StoryProject, into destination: StoryProject) {
        if destination.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.name = source.name
        }
        if destination.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.summary = source.summary
        }
        if destination.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.notes = source.notes
        }
        if destination.readingLevel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.readingLevel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.readingLevel = source.readingLevel
        }
        if destination.contentRating.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.contentRating.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.contentRating = source.contentRating
        }
        if destination.intimacyRating.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || destination.intimacyRating == StoryIntimacyRating.unspecified.rawValue,
           !source.intimacyRating.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, source.intimacyRating != StoryIntimacyRating.unspecified.rawValue {
            destination.intimacyRating = StoryIntimacyRating.storageValue(for: source.intimacyRating)
        }
        if destination.audienceNotes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !source.audienceNotes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            destination.audienceNotes = source.audienceNotes
        }

        mergeSetting(from: source.projectSetting, into: destination)
        mergeCharacters(from: source.characters, into: destination)
        mergeSparks(from: source.storySparks, into: destination)
        mergeAftertastes(from: source.aftertastes, into: destination)
        mergeRelationships(from: source.relationships, into: destination)
        mergeThemeQuestions(from: source.themeQuestions, into: destination)
        mergeMotifs(from: source.motifs, into: destination)
        mergePromptPacks(from: source.promptPacks, into: destination)
        mergeGenerations(from: source.generations, into: destination)
    }

    private func mergeSetting(from source: ProjectSetting?, into destination: StoryProject) {
        guard let source else { return }
        guard let existing = destination.projectSetting else {
            source.project = destination
            destination.projectSetting = source
            return
        }
        if existing.summary.isEmpty { existing.summary = source.summary }
        if existing.domains.isEmpty { existing.domains = source.domains }
        if existing.constraints.isEmpty { existing.constraints = source.constraints }
        if existing.themes.isEmpty { existing.themes = source.themes }
        if existing.season.isEmpty { existing.season = source.season }
        if existing.worldRules.isEmpty { existing.worldRules = source.worldRules }
        if existing.historicalPressure.nilIfEmpty == nil { existing.historicalPressure = source.historicalPressure }
        if existing.politicalForces.nilIfEmpty == nil { existing.politicalForces = source.politicalForces }
        if existing.socialOrder.nilIfEmpty == nil { existing.socialOrder = source.socialOrder }
        if existing.environmentalPressure.nilIfEmpty == nil { existing.environmentalPressure = source.environmentalPressure }
        if existing.technologyLevel.nilIfEmpty == nil { existing.technologyLevel = source.technologyLevel }
        if existing.mythicFrame.nilIfEmpty == nil { existing.mythicFrame = source.mythicFrame }
        if existing.instructionBias.nilIfEmpty == nil { existing.instructionBias = source.instructionBias }
        if existing.religiousPressure.nilIfEmpty == nil { existing.religiousPressure = source.religiousPressure }
        if existing.economicPressure.nilIfEmpty == nil { existing.economicPressure = source.economicPressure }
        if existing.taboos.isEmpty { existing.taboos = source.taboos }
        if existing.institutions.isEmpty { existing.institutions = source.institutions }
        if existing.dominantValues.isEmpty { existing.dominantValues = source.dominantValues }
        if existing.hiddenTruths.isEmpty { existing.hiddenTruths = source.hiddenTruths }
        if existing.enabledFieldGroups.isEmpty { existing.enabledFieldGroups = source.enabledFieldGroups }
    }

    private func mergeCharacters(from sourceCharacters: [StoryCharacter], into destination: StoryProject) {
        var existing = Dictionary(destination.characters.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for character in sourceCharacters {
            if let current = existing[character.id] {
                if current.name.isEmpty { current.name = character.name }
                if current.roles.isEmpty { current.roles = character.roles }
                if current.goals.isEmpty { current.goals = character.goals }
                if current.preferences.isEmpty { current.preferences = character.preferences }
                if current.resources.isEmpty { current.resources = character.resources }
                if current.failurePatterns.isEmpty { current.failurePatterns = character.failurePatterns }
                if current.fears.isEmpty { current.fears = character.fears }
                if current.flaws.isEmpty { current.flaws = character.flaws }
                if current.secrets.isEmpty { current.secrets = character.secrets }
                if current.wounds.isEmpty { current.wounds = character.wounds }
                if current.contradictions.isEmpty { current.contradictions = character.contradictions }
                if current.needs.isEmpty { current.needs = character.needs }
                if current.obsessions.isEmpty { current.obsessions = character.obsessions }
                if current.attachments.isEmpty { current.attachments = character.attachments }
                if current.notes.nilIfEmpty == nil { current.notes = character.notes }
                if current.instructionBias.nilIfEmpty == nil { current.instructionBias = character.instructionBias }
                if current.selfDeceptions.isEmpty { current.selfDeceptions = character.selfDeceptions }
                if current.identityConflicts.isEmpty { current.identityConflicts = character.identityConflicts }
                if current.moralLines.isEmpty { current.moralLines = character.moralLines }
                if current.breakingPoints.isEmpty { current.breakingPoints = character.breakingPoints }
                if current.virtues.isEmpty { current.virtues = character.virtues }
                if current.publicMask.nilIfEmpty == nil { current.publicMask = character.publicMask }
                if current.privateLogic.nilIfEmpty == nil { current.privateLogic = character.privateLogic }
                if current.speechStyle.nilIfEmpty == nil { current.speechStyle = character.speechStyle }
                if current.arcStart.nilIfEmpty == nil { current.arcStart = character.arcStart }
                if current.arcEnd.nilIfEmpty == nil { current.arcEnd = character.arcEnd }
                if current.coreLie.nilIfEmpty == nil { current.coreLie = character.coreLie }
                if current.coreTruth.nilIfEmpty == nil { current.coreTruth = character.coreTruth }
                if current.reputation.nilIfEmpty == nil { current.reputation = character.reputation }
                if current.status.nilIfEmpty == nil { current.status = character.status }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = character.enabledFieldGroups }
            } else {
                character.project = destination
                destination.characters.append(character)
                existing[character.id] = character
            }
        }
    }

    private func mergeSparks(from sourceSparks: [StorySpark], into destination: StoryProject) {
        var existing = Dictionary(destination.storySparks.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for spark in sourceSparks {
            if let current = existing[spark.id] {
                if current.title.isEmpty { current.title = spark.title }
                if current.situation.isEmpty { current.situation = spark.situation }
                if current.stakes.isEmpty { current.stakes = spark.stakes }
                if current.twist.nilIfEmpty == nil { current.twist = spark.twist }
                if current.urgency.nilIfEmpty == nil { current.urgency = spark.urgency }
                if current.threat.nilIfEmpty == nil { current.threat = spark.threat }
                if current.opportunity.nilIfEmpty == nil { current.opportunity = spark.opportunity }
                if current.complication.nilIfEmpty == nil { current.complication = spark.complication }
                if current.clock.nilIfEmpty == nil { current.clock = spark.clock }
                if current.triggerEvent.nilIfEmpty == nil { current.triggerEvent = spark.triggerEvent }
                if current.initialImbalance.nilIfEmpty == nil { current.initialImbalance = spark.initialImbalance }
                if current.falseResolution.nilIfEmpty == nil { current.falseResolution = spark.falseResolution }
                if current.reversalPotential.nilIfEmpty == nil { current.reversalPotential = spark.reversalPotential }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = spark.enabledFieldGroups }
            } else {
                spark.project = destination
                destination.storySparks.append(spark)
                existing[spark.id] = spark
            }
        }
    }

    private func mergeAftertastes(from sourceAftertastes: [Aftertaste], into destination: StoryProject) {
        var existing = Dictionary(destination.aftertastes.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for aftertaste in sourceAftertastes {
            if let current = existing[aftertaste.id] {
                if current.label.isEmpty { current.label = aftertaste.label }
                if current.note.nilIfEmpty == nil { current.note = aftertaste.note }
                if current.emotionalResidue.nilIfEmpty == nil { current.emotionalResidue = aftertaste.emotionalResidue }
                if current.endingTexture.nilIfEmpty == nil { current.endingTexture = aftertaste.endingTexture }
                if current.desiredAmbiguityLevel.nilIfEmpty == nil { current.desiredAmbiguityLevel = aftertaste.desiredAmbiguityLevel }
                if current.readerQuestionLeftOpen.nilIfEmpty == nil { current.readerQuestionLeftOpen = aftertaste.readerQuestionLeftOpen }
                if current.lastImageFeeling.nilIfEmpty == nil { current.lastImageFeeling = aftertaste.lastImageFeeling }
                if current.readerReaction == nil { current.readerReaction = aftertaste.readerReaction }
                if current.emotionalProfile == nil { current.emotionalProfile = aftertaste.emotionalProfile }
                if current.endingCharacteristics == nil { current.endingCharacteristics = aftertaste.endingCharacteristics }
                if current.avoid == nil { current.avoid = aftertaste.avoid }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = aftertaste.enabledFieldGroups }
            } else {
                aftertaste.project = destination
                destination.aftertastes.append(aftertaste)
                existing[aftertaste.id] = aftertaste
            }
        }
    }

    private func mergeRelationships(from sourceRelationships: [StoryRelationship], into destination: StoryProject) {
        var existing = Dictionary(destination.relationships.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for relationship in sourceRelationships {
            if let current = existing[relationship.id] {
                if current.name.isEmpty { current.name = relationship.name }
                if current.relationshipType.isEmpty { current.relationshipType = relationship.relationshipType }
                if current.tension.nilIfEmpty == nil { current.tension = relationship.tension }
                if current.loyalty.nilIfEmpty == nil { current.loyalty = relationship.loyalty }
                if current.fear.nilIfEmpty == nil { current.fear = relationship.fear }
                if current.desire.nilIfEmpty == nil { current.desire = relationship.desire }
                if current.dependency.nilIfEmpty == nil { current.dependency = relationship.dependency }
                if current.history.nilIfEmpty == nil { current.history = relationship.history }
                if current.powerBalance.nilIfEmpty == nil { current.powerBalance = relationship.powerBalance }
                if current.resentment.nilIfEmpty == nil { current.resentment = relationship.resentment }
                if current.misunderstanding.nilIfEmpty == nil { current.misunderstanding = relationship.misunderstanding }
                if current.unspokenTruth.nilIfEmpty == nil { current.unspokenTruth = relationship.unspokenTruth }
                if current.whatEachWantsFromTheOther.nilIfEmpty == nil { current.whatEachWantsFromTheOther = relationship.whatEachWantsFromTheOther }
                if current.whatWouldBreakIt.nilIfEmpty == nil { current.whatWouldBreakIt = relationship.whatWouldBreakIt }
                if current.whatWouldTransformIt.nilIfEmpty == nil { current.whatWouldTransformIt = relationship.whatWouldTransformIt }
                if current.notes.nilIfEmpty == nil { current.notes = relationship.notes }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = relationship.enabledFieldGroups }
            } else {
                relationship.project = destination
                destination.relationships.append(relationship)
                existing[relationship.id] = relationship
            }
        }
    }

    private func mergeThemeQuestions(from sourceQuestions: [ThemeQuestion], into destination: StoryProject) {
        var existing = Dictionary(destination.themeQuestions.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for question in sourceQuestions {
            if let current = existing[question.id] {
                if current.question.isEmpty { current.question = question.question }
                if current.coreTension.nilIfEmpty == nil { current.coreTension = question.coreTension }
                if current.valueConflict.nilIfEmpty == nil { current.valueConflict = question.valueConflict }
                if current.moralFaultLine.nilIfEmpty == nil { current.moralFaultLine = question.moralFaultLine }
                if current.endingTruth.nilIfEmpty == nil { current.endingTruth = question.endingTruth }
                if current.notes.nilIfEmpty == nil { current.notes = question.notes }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = question.enabledFieldGroups }
            } else {
                question.project = destination
                destination.themeQuestions.append(question)
                existing[question.id] = question
            }
        }
    }

    private func mergeMotifs(from sourceMotifs: [Motif], into destination: StoryProject) {
        var existing = Dictionary(destination.motifs.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        for motif in sourceMotifs {
            if let current = existing[motif.id] {
                if current.label.isEmpty { current.label = motif.label }
                if current.category.isEmpty { current.category = motif.category }
                if current.meaning.nilIfEmpty == nil { current.meaning = motif.meaning }
                if current.examples.isEmpty { current.examples = motif.examples }
                if current.notes.nilIfEmpty == nil { current.notes = motif.notes }
                if current.enabledFieldGroups.isEmpty { current.enabledFieldGroups = motif.enabledFieldGroups }
            } else {
                motif.project = destination
                destination.motifs.append(motif)
                existing[motif.id] = motif
            }
        }
    }

    private func mergePromptPacks(from sourcePromptPacks: [PromptPack], into destination: StoryProject) {
        var existingIDs = Set(destination.promptPacks.map(\.id))
        for promptPack in sourcePromptPacks where existingIDs.insert(promptPack.id).inserted {
            promptPack.project = destination
            destination.promptPacks.append(promptPack)
        }
    }

    private func mergeGenerations(from sourceGenerations: [GenerationOutput], into destination: StoryProject) {
        var existingIDs = Set(destination.generations.map(\.id))
        for generation in sourceGenerations where existingIDs.insert(generation.id).inserted {
            generation.project = destination
            destination.generations.append(generation)
        }
    }

    // MARK: - Diagnostics helpers

    private struct NestedEntityCounts {
        var characters = 0
        var sparks = 0
        var aftertastes = 0
        var relationships = 0
        var themeQuestions = 0
        var motifs = 0
    }

    private func nestedEntityCounts(_ project: StoryProject?) -> NestedEntityCounts {
        guard let project else { return NestedEntityCounts() }
        return NestedEntityCounts(
            characters: project.characters.count,
            sparks: project.storySparks.count,
            aftertastes: project.aftertastes.count,
            relationships: project.relationships.count,
            themeQuestions: project.themeQuestions.count,
            motifs: project.motifs.count
        )
    }

    /// Returns a non-nil description if any child collection contains duplicate stable IDs.
    private func detectDuplicateChildIDs(in project: StoryProject) -> String? {
        var issues: [String] = []

        func check<T: Identifiable>(_ items: [T], name: String) where T.ID == UUID {
            let total = items.count
            let unique = Set(items.map(\.id)).count
            if unique < total {
                issues.append("\(name): \(total - unique) duplicate(s) of \(total)")
            }
        }

        check(project.characters, name: "characters")
        check(project.storySparks, name: "sparks")
        check(project.aftertastes, name: "aftertastes")
        check(project.relationships, name: "relationships")
        check(project.themeQuestions, name: "themeQuestions")
        check(project.motifs, name: "motifs")

        return issues.isEmpty ? nil : issues.joined(separator: "; ")
    }

    // MARK: - Reconcile helpers

    private func reconcileProject(_ project: StoryProject, with payload: ProjectImportExportPayload, in context: ModelContext) {
        project.name = payload.project.name
        project.summary = payload.project.summary
        project.notes = payload.project.notes
        project.readingLevel = payload.project.readingLevel
        project.contentRating = payload.project.contentRating
        project.intimacyRating = StoryIntimacyRating.storageValue(for: payload.project.intimacyRating)
        project.audienceNotes = payload.project.audienceNotes

        reconcileSetting(payload.setting, for: project, in: context)

        let characterIDMap = reconcileCharacters(payload.characters, for: project, in: context)
        reconcileStorySparks(payload.storySparks, for: project, in: context)
        reconcileAftertastes(payload.aftertastes, for: project, in: context)
        reconcileRelationships(payload.relationships, characterIDMap: characterIDMap, for: project, in: context)
        reconcileThemeQuestions(payload.themeQuestions, for: project, in: context)
        reconcileMotifs(payload.motifs, for: project, in: context)
        // Novel-building entities (Phase 0/1 PR — cloud sync round-trip).
        reconcileStoryArcs(payload.storyArcs, for: project, in: context)
        reconcileOutlines(payload.outlines, for: project, in: context)
        reconcilePromptPacks(payload.promptPacks, for: project, in: context)
    }

    private func reconcileSetting(_ payload: ProjectImportExportPayload.SettingPayload?, for project: StoryProject, in context: ModelContext) {
        guard let payload else {
            if let existing = project.projectSetting {
                project.projectSetting = nil
                context.delete(existing)
            }
            return
        }

        let setting = project.projectSetting ?? {
            let newSetting = ProjectSetting()
            project.projectSetting = newSetting
            return newSetting
        }()
        if let settingID = payload.id.flatMap(UUID.init(uuidString:)) {
            setting.id = settingID
        }
        setting.summary = payload.summary
        setting.domains = payload.domains
        setting.constraints = payload.constraints
        setting.themes = payload.themes
        setting.season = payload.season
        setting.worldRules = payload.worldRules
        setting.historicalPressure = payload.historicalPressure.nilIfEmpty
        setting.politicalForces = payload.politicalForces.nilIfEmpty
        setting.socialOrder = payload.socialOrder.nilIfEmpty
        setting.environmentalPressure = payload.environmentalPressure.nilIfEmpty
        setting.technologyLevel = payload.technologyLevel.nilIfEmpty
        setting.mythicFrame = payload.mythicFrame.nilIfEmpty
        setting.instructionBias = payload.instructionBias.nilIfEmpty
        setting.religiousPressure = payload.religiousPressure.nilIfEmpty
        setting.economicPressure = payload.economicPressure.nilIfEmpty
        setting.taboos = payload.taboos
        setting.institutions = payload.institutions
        setting.dominantValues = payload.dominantValues
        setting.hiddenTruths = payload.hiddenTruths
        setting.fieldLevel = validatedFieldLevel(payload.fieldLevel)
        setting.enabledFieldGroups = payload.enabledFieldGroups
        setting.project = project
    }

    private func reconcileCharacters(
        _ payloads: [ProjectImportExportPayload.CharacterPayload],
        for project: StoryProject,
        in context: ModelContext
    ) -> [String: UUID] {
        var existingByID = Dictionary(project.characters.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [StoryCharacter] = []
        var characterIDMap: [String: UUID] = [:]

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let character = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? StoryCharacter(name: payload.name)
            if let parsedID { character.id = parsedID }
            character.name = payload.name
            character.roles = payload.roles
            character.goals = payload.goals
            character.preferences = payload.preferences
            character.resources = payload.resources
            character.failurePatterns = payload.failurePatterns
            character.fears = payload.fears
            character.flaws = payload.flaws
            character.secrets = payload.secrets
            character.wounds = payload.wounds
            character.contradictions = payload.contradictions
            character.needs = payload.needs
            character.obsessions = payload.obsessions
            character.attachments = payload.attachments
            character.notes = payload.notes.nilIfEmpty
            character.instructionBias = payload.instructionBias.nilIfEmpty
            character.selfDeceptions = payload.selfDeceptions
            character.identityConflicts = payload.identityConflicts
            character.moralLines = payload.moralLines
            character.breakingPoints = payload.breakingPoints
            character.virtues = payload.virtues
            character.publicMask = payload.publicMask.nilIfEmpty
            character.privateLogic = payload.privateLogic.nilIfEmpty
            character.speechStyle = payload.speechStyle.nilIfEmpty
            character.arcStart = payload.arcStart.nilIfEmpty
            character.arcEnd = payload.arcEnd.nilIfEmpty
            character.coreLie = payload.coreLie.nilIfEmpty
            character.coreTruth = payload.coreTruth.nilIfEmpty
            character.reputation = payload.reputation.nilIfEmpty
            character.status = payload.status.nilIfEmpty
            character.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            character.enabledFieldGroups = payload.enabledFieldGroups
            character.project = project
            reconciled.append(character)
            characterIDMap[payload.id] = character.id
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.characters = reconciled
        return characterIDMap
    }

    private func reconcileStorySparks(
        _ payloads: [ProjectImportExportPayload.StorySparkPayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(project.storySparks.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [StorySpark] = []

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let spark = parsedID.flatMap { existingByID.removeValue(forKey: $0) }
                ?? StorySpark(title: payload.title, situation: payload.situation, stakes: payload.stakes)
            if let parsedID { spark.id = parsedID }
            spark.title = payload.title
            spark.situation = payload.situation
            spark.stakes = payload.stakes
            spark.twist = payload.twist.nilIfEmpty
            spark.urgency = payload.urgency.nilIfEmpty
            spark.threat = payload.threat.nilIfEmpty
            spark.opportunity = payload.opportunity.nilIfEmpty
            spark.complication = payload.complication.nilIfEmpty
            spark.clock = payload.clock.nilIfEmpty
            spark.triggerEvent = payload.triggerEvent.nilIfEmpty
            spark.initialImbalance = payload.initialImbalance.nilIfEmpty
            spark.falseResolution = payload.falseResolution.nilIfEmpty
            spark.reversalPotential = payload.reversalPotential.nilIfEmpty
            spark.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            spark.enabledFieldGroups = payload.enabledFieldGroups
            spark.project = project
            reconciled.append(spark)
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.storySparks = reconciled
    }

    private func reconcileAftertastes(
        _ payloads: [ProjectImportExportPayload.AftertastePayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(project.aftertastes.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [Aftertaste] = []

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let aftertaste = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? Aftertaste(label: payload.label)
            if let parsedID { aftertaste.id = parsedID }
            aftertaste.label = payload.label
            aftertaste.note = payload.note.nilIfEmpty
            aftertaste.emotionalResidue = payload.emotionalResidue.nilIfEmpty
            aftertaste.endingTexture = payload.endingTexture.nilIfEmpty
            aftertaste.desiredAmbiguityLevel = payload.desiredAmbiguityLevel.nilIfEmpty
            aftertaste.readerQuestionLeftOpen = payload.readerQuestionLeftOpen.nilIfEmpty
            aftertaste.lastImageFeeling = payload.lastImageFeeling.nilIfEmpty
            aftertaste.readerReaction = payload.readerReaction
            aftertaste.emotionalProfile = payload.emotionalProfile
            aftertaste.endingCharacteristics = payload.endingCharacteristics
            aftertaste.avoid = payload.avoid
            aftertaste.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            aftertaste.enabledFieldGroups = payload.enabledFieldGroups
            aftertaste.project = project
            reconciled.append(aftertaste)
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.aftertastes = reconciled
    }

    private func reconcileRelationships(
        _ payloads: [ProjectImportExportPayload.RelationshipPayload],
        characterIDMap: [String: UUID],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(project.relationships.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [StoryRelationship] = []

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let sourceCharacterID = characterIDMap[payload.sourceCharacterID] ?? UUID()
            let targetCharacterID = characterIDMap[payload.targetCharacterID] ?? UUID()
            let relationship = parsedID.flatMap { existingByID.removeValue(forKey: $0) }
                ?? StoryRelationship(
                    name: payload.name,
                    sourceCharacterID: sourceCharacterID,
                    targetCharacterID: targetCharacterID,
                    relationshipType: payload.relationshipType
                )
            if let parsedID { relationship.id = parsedID }
            relationship.name = payload.name
            relationship.sourceCharacterID = sourceCharacterID
            relationship.targetCharacterID = targetCharacterID
            relationship.relationshipType = payload.relationshipType
            relationship.tension = payload.tension.nilIfEmpty
            relationship.loyalty = payload.loyalty.nilIfEmpty
            relationship.fear = payload.fear.nilIfEmpty
            relationship.desire = payload.desire.nilIfEmpty
            relationship.dependency = payload.dependency.nilIfEmpty
            relationship.history = payload.history.nilIfEmpty
            relationship.powerBalance = payload.powerBalance.nilIfEmpty
            relationship.resentment = payload.resentment.nilIfEmpty
            relationship.misunderstanding = payload.misunderstanding.nilIfEmpty
            relationship.unspokenTruth = payload.unspokenTruth.nilIfEmpty
            relationship.whatEachWantsFromTheOther = payload.whatEachWantsFromTheOther.nilIfEmpty
            relationship.whatWouldBreakIt = payload.whatWouldBreakIt.nilIfEmpty
            relationship.whatWouldTransformIt = payload.whatWouldTransformIt.nilIfEmpty
            relationship.notes = payload.notes.nilIfEmpty
            relationship.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            relationship.enabledFieldGroups = payload.enabledFieldGroups
            relationship.project = project
            reconciled.append(relationship)
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.relationships = reconciled
    }

    private func reconcileThemeQuestions(
        _ payloads: [ProjectImportExportPayload.ThemeQuestionPayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(project.themeQuestions.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [ThemeQuestion] = []

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let question = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? ThemeQuestion(question: payload.question)
            if let parsedID { question.id = parsedID }
            question.question = payload.question
            question.coreTension = payload.coreTension.nilIfEmpty
            question.valueConflict = payload.valueConflict.nilIfEmpty
            question.moralFaultLine = payload.moralFaultLine.nilIfEmpty
            question.endingTruth = payload.endingTruth.nilIfEmpty
            question.notes = payload.notes.nilIfEmpty
            question.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            question.enabledFieldGroups = payload.enabledFieldGroups
            question.project = project
            reconciled.append(question)
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.themeQuestions = reconciled
    }

    private func reconcileMotifs(
        _ payloads: [ProjectImportExportPayload.MotifPayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(project.motifs.map { ($0.id, $0) }, uniquingKeysWith: { _, later in later })
        var reconciled: [Motif] = []

        for payload in payloads {
            let parsedID = UUID(uuidString: payload.id)
            let motif = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? Motif(label: payload.label, category: payload.category)
            if let parsedID { motif.id = parsedID }
            motif.label = payload.label
            motif.category = payload.category
            motif.meaning = payload.meaning.nilIfEmpty
            motif.examples = payload.examples
            motif.notes = payload.notes.nilIfEmpty
            motif.fieldLevel = validatedFieldLevel(payload.fieldLevel)
            motif.enabledFieldGroups = payload.enabledFieldGroups
            motif.project = project
            reconciled.append(motif)
        }

        for orphan in existingByID.values {
            context.delete(orphan)
        }
        project.motifs = reconciled
    }

    // MARK: - Novel-building entity reconciliation (cloud sync round-trip)

    private func reconcileStoryArcs(
        _ payloads: [ProjectImportExportPayload.StoryArcPayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(
            project.storyArcs.map { ($0.id, $0) },
            uniquingKeysWith: { _, later in later }
        )
        for payload in payloads {
            let parsedID = payload.id.flatMap(UUID.init(uuidString:))
            let arc = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? StoryArc()
            if let parsedID { arc.id = parsedID }
            if let templateIDString = payload.templateID,
               let templateID = UUID(uuidString: templateIDString) {
                arc.templateID = templateID
            }
            if let customizationsString = payload.customizationsData,
               let customizationsData = customizationsString.data(using: .utf8) {
                arc.customizationsData = customizationsData
            }
            arc.project = project
            reconcileStoryArcBeats(payload.beats, for: arc, in: context)
        }
        // Replace semantics: local arc set must exactly equal snapshot arc set.
        // Any arc not consumed by a payload is a ghost and must be deleted.
        for orphan in existingByID.values {
            context.delete(orphan)
        }
    }

    private func reconcileStoryArcBeats(
        _ payloads: [ProjectImportExportPayload.StoryArcBeatPayload],
        for arc: StoryArc,
        in context: ModelContext
    ) {
        // Root-fetch beats (not arc.beats) — the @Relationship cache can retain
        // deleted SwiftData objects and resurrect them on restore.
        let authoritativeBeats = StoryArcSyncService.fetchAuthoritativeBeats(
            arc: arc, modelContext: context
        )
        var existingByID = Dictionary(
            uniqueKeysWithValues: authoritativeBeats.map { ($0.id, $0) }
        )
        for payload in payloads {
            let parsedID = payload.id.flatMap(UUID.init(uuidString:))
            let beat = parsedID.flatMap { existingByID.removeValue(forKey: $0) } ?? StoryArcBeat(
                position: payload.position,
                role: payload.role,
                label: payload.label,
                details: payload.details
            )
            if let parsedID { beat.id = parsedID }
            beat.position = payload.position
            beat.role = payload.role
            beat.label = payload.label
            beat.details = payload.details
            beat.storyArc = arc
        }
        // Replace semantics: local beat set must exactly equal snapshot beat set.
        // Any beat that was in existingByID but not consumed by a payload is an
        // orphan and must be deleted (otherwise stale beats resurrect).
        for orphan in existingByID.values {
            context.delete(orphan)
        }
    }

    private func reconcileOutlines(
        _ payloads: [ProjectImportExportPayload.OutlinePayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(
            project.outlines.map { ($0.id, $0) },
            uniquingKeysWith: { _, later in later }
        )
        for payload in payloads {
            let parsedID = payload.id.flatMap(UUID.init(uuidString:))
            let outline: Outline
            if let parsedID, let existing = existingByID.removeValue(forKey: parsedID) {
                outline = existing
            } else {
                let newOutline = Outline()
                if let parsedID { newOutline.id = parsedID }
                context.insert(newOutline)
                outline = newOutline
            }
            if let storyArcIDString = payload.storyArcID,
               let storyArcID = UUID(uuidString: storyArcIDString) {
                outline.storyArcID = storyArcID
            }
            outline.name = payload.name
            outline.acceptanceRevision = payload.acceptanceRevision
            outline.project = project
            if !project.outlines.contains(where: { $0.id == outline.id }) {
                project.outlines.append(outline)
            }
            reconcileOutlineSections(payload.sections, for: outline, in: context)
        }
    }

    private func reconcileOutlineSections(
        _ payloads: [ProjectImportExportPayload.OutlineSectionPayload],
        for outline: Outline,
        in context: ModelContext
    ) {
        // Reconcile ALL sections (parents and children) so the Section Contract
        // fields on grouped sub-sections survive the cloud round-trip. PR #537
        // (fix the shit arc, PR3) closed the prior "grouping is a follow-up"
        // deferral; grouping is now first-class.
        var existingByID = Dictionary(
            outline.sections.map { ($0.id, $0) },
            uniquingKeysWith: { _, later in later }
        )
        // First pass: create or update every section. Collect a parent
        // reference for EVERY payload (including nil parentID) so the second
        // pass can authoritatively clear stale parents on sections the payload
        // reclassifies as top-level. The two-pass design does NOT depend on
        // the sync builder placing parents before children — every section
        // exists in `outline.sections` after this pass regardless of input
        // order.
        var parentMappings: [(OutlineSection, UUID?)] = []
        for payload in payloads {
            let parsedID = payload.id.flatMap(UUID.init(uuidString:))
            let section: OutlineSection
            if let parsedID, let existing = existingByID.removeValue(forKey: parsedID) {
                section = existing
            } else {
                let newSection = OutlineSection(
                    position: payload.position,
                    title: payload.title,
                    summary: payload.summary
                )
                if let parsedID { newSection.id = parsedID }
                context.insert(newSection)
                section = newSection
            }
            section.position = payload.position
            section.title = payload.title
            section.summary = payload.summary
            // Old snapshots omit the allocation/expansion pair. Do not erase a
            // newer device’s existing core contract while restoring one.
            section.coreSummary = payload.coreSummary ?? section.coreSummary
            section.expandedSummary = payload.expandedSummary ?? section.expandedSummary
            section.container = payload.container
            section.pov = payload.pov
            section.terminalBeat = payload.terminalBeat
            section.entryState = payload.entryState
            section.dramaticEvent = payload.dramaticEvent
            section.resultingChange = payload.resultingChange
            section.terminalState = payload.terminalState
            section.targetWords = payload.targetWords
            section.targetWordsMin = payload.targetWordsMin
            section.targetWordsMax = payload.targetWordsMax
            section.status = payload.status
            if let storyArcBeatIDString = payload.storyArcBeatID,
               let storyArcBeatID = UUID(uuidString: storyArcBeatIDString) {
                section.storyArcBeatID = storyArcBeatID
            } else {
                section.storyArcBeatID = nil
            }
            section.recipeRequirementIDs = payload.recipeRequirementIDs
            section.outline = outline
            if !outline.sections.contains(where: { $0.id == section.id }) {
                outline.sections.append(section)
            }
            // nil parentID means "should be top-level" — still recorded so the
            // second pass can clear any stale parent that was attached before
            // this restore.
            let parentID = payload.parentID.flatMap(UUID.init(uuidString:))
            parentMappings.append((section, parentID))
        }
        // Second pass: authoritatively reconcile the parent relationship for
        // every section that appeared in the payload. Every case is handled
        // deterministically so the restore is the single source of truth:
        //   - valid parent ID matching an existing section → assign that parent
        //   - nil parent ID → clear any stale parent (section becomes top-level)
        //   - parent ID not resolvable → clear any stale parent (child orphaned)
        //   - parent ID matching the section itself → clear (reject self-parent)
        // Reparenting A → B falls out of the same logic — the second pass
        // simply assigns the new parent.
        for (section, parentID) in parentMappings {
            if let parentID,
               let parent = outline.sections.first(where: { $0.id == parentID }),
               parent.id != section.id {
                section.parent = parent
            } else {
                section.parent = nil
            }
        }
    }

    // MARK: - Prompt Packs (cloud sync round-trip, PR #2f)

    private func reconcilePromptPacks(
        _ payloads: [ProjectImportExportPayload.PromptPackPayload],
        for project: StoryProject,
        in context: ModelContext
    ) {
        var existingByID = Dictionary(
            project.promptPacks.map { ($0.id, $0) },
            uniquingKeysWith: { _, later in later }
        )
        for payload in payloads {
            let parsedID = payload.id.flatMap(UUID.init(uuidString:))
            let pack: PromptPack
            if let parsedID, let existing = existingByID.removeValue(forKey: parsedID) {
                pack = existing
                pack.id = parsedID
            } else {
                pack = PromptPack(name: payload.name)
                context.insert(pack)
            }
            pack.name = payload.name
            pack.selectedCharacterIDs = payload.selectedCharacterIDs.compactMap(UUID.init(uuidString:))
            pack.selectedStorySparkID = payload.selectedStorySparkID.flatMap(UUID.init(uuidString:))
            pack.selectedAftertasteID = payload.selectedAftertasteID.flatMap(UUID.init(uuidString:))
            pack.notes = payload.notes
            pack.instructionBias = payload.instructionBias
            pack.storyNonNegotiables = payload.storyNonNegotiables ?? []
            pack.creativeDirection = payload.creativeDirection ?? [:]
            pack.includeProjectSetting = payload.includeProjectSetting
            pack.selectedRelationshipIDs = payload.selectedRelationshipIDs.compactMap(UUID.init(uuidString:))
            pack.selectedThemeQuestionIDs = payload.selectedThemeQuestionIDs.compactMap(UUID.init(uuidString:))
            pack.selectedMotifIDs = payload.selectedMotifIDs.compactMap(UUID.init(uuidString:))
            pack.project = project
        }
    }

    private func validatedFieldLevel(_ rawValue: String) -> String {
        FieldLevel(rawValue: rawValue) != nil ? rawValue : FieldLevel.basic.rawValue
    }

    private func validatedClientAndSession() async throws -> (SupabaseBackendClient, AuthUser, String) {
        let resolvedConfiguration: ValidatedSupabaseConfiguration
        do {
            resolvedConfiguration = try self.resolvedConfiguration()
        } catch {
            throw ProjectCloudSyncError.notConfigured
        }

        let user: AuthUser
        let accessToken: String
        do {
            user = try await sessionProvider.ensureSignedInUser()
            accessToken = try await sessionProvider.validAccessToken(forceRefresh: false)
        } catch let error as SupabaseSessionProviderError {
            switch error {
            case .notSignedIn:
                throw ProjectCloudSyncError.notSignedIn
            case .sessionExpired:
                throw ProjectCloudSyncError.sessionExpired
            }
        }

        return (SupabaseBackendClient(configuration: resolvedConfiguration), user, accessToken)
    }

    private func resolvedConfiguration() throws -> ValidatedSupabaseConfiguration {
        if let configuration {
            return configuration
        }
        return try SupabaseConfiguration.validatedConfiguration()
    }

    private func restURL(client: SupabaseBackendClient, path: String) -> URL {
        client.configuration.projectURL
            .appendingPathComponent("rest")
            .appendingPathComponent("v1")
            .appendingPathComponent(path)
    }

    private func fetch<T: Decodable>(_ type: T.Type, request: URLRequest) async throws -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await sessionProvider.retryOnceAfterExpiredJWT(
                request: request,
                session: session
            )
        } catch let error as SupabaseSessionProviderError {
            switch error {
            case .notSignedIn:
                throw ProjectCloudSyncError.notSignedIn
            case .sessionExpired:
                throw ProjectCloudSyncError.sessionExpired
            }
        } catch {
            throw ProjectCloudSyncError.networkError(error)
        }

        if let http = response as? HTTPURLResponse,
           !(200..<300).contains(http.statusCode) {
            let message = String(data: data, encoding: .utf8)
            throw ProjectCloudSyncError.serverError(statusCode: http.statusCode, message: message)
        }

        do {
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            return try decoder.decode(type, from: data)
        } catch {
            throw ProjectCloudSyncError.decodingError(error)
        }
    }
}

enum ProjectDeletionError: Error, LocalizedError {
    case persistenceError(stage: String, error: Error)
    case syncError(Error)

    var errorDescription: String? {
        switch self {
        case .persistenceError(let stage, let error):
            return "Could not save project deletion (\(stage)): \(error.localizedDescription)"
        case .syncError(let error):
            return (error as? ProjectCloudSyncError)?.errorDescription ?? error.localizedDescription
        }
    }
}

protocol ProjectDeletionServiceProtocol {
    /// SwiftData ModelContext access must remain serialized with SwiftUI @Query reads.
    @MainActor
    func deleteLocal(project: StoryProject, context: ModelContext) async throws

    /// Cloud deletion may suspend, but the subsequent local mutation resumes on MainActor.
    @MainActor
    func deleteEverywhere(project: StoryProject, context: ModelContext) async throws
}

protocol ProjectBackupDeletionServiceProtocol {
    @discardableResult
    func deleteBackups(forProjectID projectID: String) throws -> Int
}

final class ProjectDeletionService: ProjectDeletionServiceProtocol {
    static let shared = ProjectDeletionService()

    private let authService: any AuthService
    private let cloudSyncService: any ProjectCloudSyncServiceProtocol
    private let tombstoneService: any SyncTombstoneServiceProtocol
    private let backupDeletionService: any ProjectBackupDeletionServiceProtocol

    init(
        authService: any AuthService = BackendAuthService.shared,
        cloudSyncService: any ProjectCloudSyncServiceProtocol = ProjectCloudSyncService.shared,
        tombstoneService: any SyncTombstoneServiceProtocol = SupabaseSyncTombstoneService.shared,
        backupDeletionService: any ProjectBackupDeletionServiceProtocol = LocalProjectBackupService.shared
    ) {
        self.authService = authService
        self.cloudSyncService = cloudSyncService
        self.tombstoneService = tombstoneService
        self.backupDeletionService = backupDeletionService
    }

    @MainActor
    func deleteLocal(project: StoryProject, context: ModelContext) async throws {
        MainActor.preconditionIsolated()

        let projectID = project.id.uuidString
        context.delete(project)
        do {
            try context.save()
        } catch {
            context.rollback()
            throw ProjectDeletionError.persistenceError(stage: "local delete", error: error)
        }

        // Resolve auth state before reading userID so that an early-launch delete
        // (when authState is still .unknown) still produces a tombstone.
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        if let userID = authService.authState.currentUser?.id {
            await tombstoneService.record(
                SyncTombstone(
                    userID: userID,
                    entityType: .project,
                    localEntityID: projectID,
                    cloudEntityID: nil,
                    deletionScope: .localOnly,
                    reason: nil,
                    projectName: project.name
                )
            )
        }
    }

    @MainActor
    func deleteEverywhere(project: StoryProject, context: ModelContext) async throws {
        let projectID = project.id.uuidString

        do {
            try await cloudSyncService.deleteProjectLineage(
                lineageID: project.stableLineageID.uuidString,
                localProjectID: projectID
            )
        } catch {
            throw ProjectDeletionError.syncError(error)
        }

        // Keep delete + save on the same actor as the SwiftUI @Query observing
        // this context. SwiftData's FutureCache is not safe to mutate from a
        // concurrent executor while ProjectsListView is fetching projects.
        MainActor.preconditionIsolated()
        context.delete(project)
        do {
            try context.save()
        } catch {
            context.rollback()
            throw ProjectDeletionError.persistenceError(stage: "local delete after cloud delete", error: error)
        }
        do {
            try backupDeletionService.deleteBackups(forProjectID: projectID)
        } catch {
            throw ProjectDeletionError.persistenceError(stage: "local backup cleanup", error: error)
        }
    }
}

private struct ProjectSnapshotSyncInput {
    let localProjectID: String
    let payload: ProjectImportExportPayload
}

private struct ProjectLineageDeleteRequest: Encodable {
    let lineageID: String
    let localProjectID: String

    enum CodingKeys: String, CodingKey {
        case lineageID = "p_lineage_id"
        case localProjectID = "p_local_project_id"
    }
}

private struct ProjectLineageDeleteResponse: Decodable {
    let deletedCount: Int
    let deletionConfirmed: Bool

    enum CodingKeys: String, CodingKey {
        case deletedCount = "deleted_count"
        case deletionConfirmed = "deletion_confirmed"
    }
}

private struct ProjectSnapshotUpsertRequest: Encodable {
    let userID: String
    let localProjectID: String
    let lineageID: String
    let schema: String
    let version: Int
    let snapshotJSON: ProjectImportExportPayload
    let source = "sync"

    enum CodingKeys: String, CodingKey {
        case userID = "user_id"
        case localProjectID = "local_project_id"
        case lineageID = "lineage_id"
        case schema
        case version
        case snapshotJSON = "snapshot_json"
        case source
    }
}

private struct ProjectSnapshotWriteResponse: Decodable {
    let localProjectID: String

    enum CodingKeys: String, CodingKey {
        case localProjectID = "local_project_id"
    }
}

/// PostgREST returns a composite-row RPC result as an object, while some
/// deployments/configurations represent the same result as a one-row array.
/// Accept both shapes so a successful canonical snapshot write cannot surface
/// as a client-side sync failure.
private enum ProjectSnapshotWriteResponsePayload: Decodable {
    case row(ProjectSnapshotWriteResponse)
    case rows([ProjectSnapshotWriteResponse])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let rows = try? container.decode([ProjectSnapshotWriteResponse].self) {
            self = .rows(rows)
        } else {
            self = .row(try container.decode(ProjectSnapshotWriteResponse.self))
        }
    }
}

private struct ProjectSnapshotDeleteResponse: Decodable {
    let id: String

    enum CodingKeys: String, CodingKey {
        case id
    }
}

private struct ProjectSnapshotIdentityRow: Decodable {
    let id: String
    let userID: String
    let localProjectID: String
    let snapshotJSON: ProjectSnapshotJSONValue

    var claimedIdentities: Set<String> {
        var identities = Set<String>()
        let local = localProjectID.trimmingCharacters(in: .whitespacesAndNewlines)
        if !local.isEmpty {
            identities.insert(UUID(uuidString: local)?.uuidString.lowercased() ?? local.lowercased())
        }
        if let nested = snapshotJSON.projectID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !nested.isEmpty {
            identities.insert(UUID(uuidString: nested)?.uuidString.lowercased() ?? nested.lowercased())
        }
        return identities
    }

    func matchesProjectContent(_ payload: ProjectImportExportPayload) -> Bool {
        guard let localSnapshot = ProjectSnapshotJSONValue(payload: payload) else { return false }
        return snapshotJSON.removingProjectID() == localSnapshot.removingProjectID()
    }

    enum CodingKeys: String, CodingKey {
        case id
        case userID = "user_id"
        case localProjectID = "local_project_id"
        case snapshotJSON = "snapshot_json"
    }

}

private enum ProjectSnapshotJSONValue: Decodable, Equatable {
    case object([String: ProjectSnapshotJSONValue])
    case array([ProjectSnapshotJSONValue])
    case string(String)
    case number(Double)
    case bool(Bool)
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode([String: ProjectSnapshotJSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([ProjectSnapshotJSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported project snapshot JSON value."
            )
        }
    }

    init?(payload: ProjectImportExportPayload) {
        guard let data = try? JSONEncoder().encode(payload),
              let value = try? JSONDecoder().decode(Self.self, from: data) else {
            return nil
        }
        self = value
    }

    var projectID: String? { projectString(forKey: "id") }
    var projectName: String? { projectString(forKey: "name") }
    func removingProjectID() -> Self {
        guard case .object(var root) = self,
              case .object(var project)? = root["project"] else {
            return self
        }
        project.removeValue(forKey: "id")
        root["project"] = .object(project)
        return .object(root)
    }

    private func projectString(forKey key: String) -> String? {
        guard case .object(let root) = self,
              case .object(let project)? = root["project"],
              case .string(let value)? = project[key] else {
            return nil
        }
        return value
    }
}

private enum ProjectSnapshotDeleteVerificationError: Error {
    case unverified
}

private struct ProjectSnapshotCountRecord: Decodable {
    let localProjectID: String

    enum CodingKeys: String, CodingKey {
        case localProjectID = "local_project_id"
    }
}

private struct ProjectSnapshotPresenceRow: Decodable {
    let localProjectID: String

    enum CodingKeys: String, CodingKey {
        case localProjectID = "local_project_id"
    }
}

private struct OutlineCloudIdentityRecord: Decodable {
    let lineageID: UUID?

    enum CodingKeys: String, CodingKey {
        case lineageID = "lineage_id"
    }
}

private struct ProjectSnapshotCloudRecord: Decodable {
    let localProjectID: String
    let lineageID: UUID?
    let snapshotJSON: ProjectImportExportPayload
    let updatedAt: Date?

    enum CodingKeys: String, CodingKey {
        case localProjectID = "local_project_id"
        case lineageID = "lineage_id"
        case snapshotJSON = "snapshot_json"
        case updatedAt = "updated_at"
    }
}
