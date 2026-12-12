import SwiftUI
import SwiftData

/// Review sheet for AI-generated outline suggestions (Phase 2).
///
@MainActor
internal enum AcceptAllProjectResolver {
    static func resolve(localProjectID: UUID, in context: ModelContext) throws -> StoryProject {
        let descriptor = FetchDescriptor<StoryProject>(
            predicate: #Predicate { project in
                project.id == localProjectID
            }
        )
        guard let currentProject = try context.fetch(descriptor).first else {
            throw ProjectCloudSyncError.localProjectNotFound(
                localProjectID: localProjectID.uuidString
            )
        }
        return currentProject
    }

    static func resolveCanonical(localProjectID: UUID, in context: ModelContext) throws -> StoryProject {
        let currentProject = try resolve(localProjectID: localProjectID, in: context)
        guard currentProject.lineageID != nil else {
            throw ProjectCloudSyncError.missingCanonicalLineage(
                localProjectID: localProjectID.uuidString
            )
        }
        return currentProject
    }
}

/// Owns the full device preparation window, before the shared coordinator has
/// a server job to track. The same action is exercised by the lifecycle tests.
@MainActor
final class OutlineAcceptReviewPreflight: ObservableObject {
    @Published private(set) var isPreparing = false
    @Published private(set) var failure: String?
    private var attemptID: UUID?
    private var task: Task<Void, Never>?

    func start(_ prepare: @escaping @MainActor () async throws -> Void) {
        guard attemptID == nil else { return }
        let attempt = UUID()
        attemptID = attempt
        failure = nil
        isPreparing = true
        task = Task { [weak self] in
            defer { self?.end(attempt) }
            do {
                try Task.checkCancellation()
                try await prepare()
            } catch is CancellationError {
                // Closing this sheet can only cancel device preparation.
            } catch {
                guard !Task.isCancelled, self?.attemptID == attempt else { return }
                self?.failure = (error as? OutlineAcceptReviewPreflightError)?.errorDescription ??
                    DataDurabilityCoordinator.acceptReviewFailureMessage(error.localizedDescription)
            }
        }
    }

    func cancel() {
        task?.cancel()
        if let attemptID { end(attemptID) }
    }

    private func end(_ attempt: UUID) {
        guard attemptID == attempt else { return }
        attemptID = nil
        task = nil
        isPreparing = false
    }
}

enum OutlineAcceptReviewPreflightError: LocalizedError {
    case backendUnavailable
    case invalidDraft
    case missingStoryShape
    case wrongProjectVersion

    var errorDescription: String? {
        switch self {
        case .backendUnavailable:
            return "Acceptance is unavailable right now. The draft is still here. Try again when you’re connected."
        case .invalidDraft:
            return "This saved draft is missing Story Shape information. Close and reopen the project before retrying this draft."
        case .missingStoryShape:
            return DataDurabilityCoordinator.acceptReviewFailureMessage("story shape missing")
        case .wrongProjectVersion:
            return DataDurabilityCoordinator.acceptReviewFailureMessage("lineage_mismatch")
        }
    }
}

/// The review stays open until its own acceptance has been committed and
/// restored, or the user explicitly closes it. Retrying never generates prose
/// or requests another outline.
@MainActor
struct OutlineSuggestionsReviewView: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var durabilityCoordinator: DataDurabilityCoordinator = .shared
    @StateObject private var preflight = OutlineAcceptReviewPreflight()
    @State private var verifiedLineageID: UUID?
    @State private var didFinishReview = false

    let outline: Outline
    let suggestions: [OutlineSuggestion]
    let sourceRecipe: PromptPackExportPayload
    let storyBlueprint: JSONValue?
    let planningPath: String?
    let suggestionRunID: String?
    let project: StoryProject
    let modelContext: ModelContext
    let onProjectRefreshed: ((UUID, UUID?) -> Void)?
    let onAcceptAllCompleted: (() -> Void)?

    init(
        outline: Outline,
        suggestions: [OutlineSuggestion],
        sourceRecipe: PromptPackExportPayload,
        storyBlueprint: JSONValue? = nil,
        planningPath: String? = nil,
        suggestionRunID: String? = nil,
        project: StoryProject,
        modelContext: ModelContext,
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil,
        onAcceptAllCompleted: (() -> Void)? = nil
    ) {
        self.outline = outline
        self.suggestions = suggestions
        self.sourceRecipe = sourceRecipe
        self.storyBlueprint = storyBlueprint
        self.planningPath = planningPath
        self.suggestionRunID = suggestionRunID
        self.project = project
        self.modelContext = modelContext
        self.onProjectRefreshed = onProjectRefreshed
        self.onAcceptAllCompleted = onAcceptAllCompleted
    }

    private var reviewLineageID: UUID { verifiedLineageID ?? project.stableLineageID }

    private var acceptanceState: DataDurabilityCoordinator.AcceptReviewState? {
        durabilityCoordinator.acceptReviewState(
            projectLineageID: reviewLineageID,
            outlineID: outline.id,
            suggestionRunID: suggestionRunID
        )
    }

    private var failure: String? {
        if let failure = preflight.failure { return failure }
        if case .failed(let message) = acceptanceState { return message }
        return nil
    }

    private var canAccept: Bool {
        guard !preflight.isPreparing, !durabilityCoordinator.isAcceptRunInitiating,
              durabilityCoordinator.activeAcceptRun == nil,
              durabilityCoordinator.acceptRefreshRecoveryProjectIdentity == nil else { return false }
        switch acceptanceState {
        case nil, .failed: return true
        default: return false
        }
    }

    private var closeDisabled: Bool {
        if preflight.isPreparing { return true }
        switch acceptanceState {
        case .submitting, .syncingSaved: return true
        default: return false
        }
    }

    private var committed: Bool {
        switch acceptanceState {
        case .savedNeedsSync, .syncingSaved, .synced: return true
        default: return false
        }
    }

    @ViewBuilder
    private var acceptanceStatus: some View {
        if preflight.isPreparing {
            statusRow("Preparing acceptance…", detail: "Checking the saved project and Story Shape.", working: true)
        } else {
            switch acceptanceState {
            case .submitting:
                statusRow("Starting acceptance…", detail: "Submitting this draft as it appears here.", working: true)
            case .running(let done, let total, let reconnecting):
                statusRow(
                    reconnecting ? "Reconnecting to acceptance…" : "Accepting sections…",
                    detail: reconnecting
                        ? "Check your connection or sign in again, then reopen this draft. The same acceptance is still being tracked."
                        : "\(done) of \(total > 0 ? total : suggestions.count) sections accepted. You can close this review while it finishes.",
                    working: true
                )
            case .restoring:
                statusRow("Outline saved", detail: "Syncing the accepted sections to this device.", working: true)
            case .savedNeedsSync, .syncingSaved:
                Section {
                    statusRow(
                        "Outline saved",
                        detail: "The accepted sections haven’t loaded on this device. Retry Sync only fetches what’s already saved.",
                        working: acceptanceState == .syncingSaved
                    )
                    if acceptanceState == .savedNeedsSync {
                        Button("Retry Sync", action: retrySavedOutline)
                            .accessibilityIdentifier("outlineReviewRetrySync")
                    }
                }
            case .synced:
                statusRow("Outline ready", detail: "Accepted sections are available on this device.")
            case .failed, nil:
                if let failure {
                    statusRow("Couldn’t accept the draft", detail: failure)
                } else if durabilityCoordinator.acceptRefreshRecoveryProjectIdentity != nil {
                    statusRow("A saved outline needs to sync", detail: "Close this review and tap Retry Sync in the project that was already accepted.")
                } else if durabilityCoordinator.activeAcceptRun != nil || durabilityCoordinator.isAcceptRunInitiating {
                    statusRow("An acceptance is already in progress", detail: "Wait for it to finish before accepting this draft.")
                }
            }
        }
    }

    private func statusRow(_ title: String, detail: String, working: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            HStack(spacing: CathedralTheme.Spacing.xs) {
                if working { ProgressView().controlSize(.small) }
                Text(title).font(CathedralTheme.Typography.body(14, weight: .semibold))
            }
            Text(detail)
                .font(CathedralTheme.Typography.body(13))
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("outlineReviewAcceptanceStatus")
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("AI suggested \(suggestions.count) section\(suggestions.count == 1 ? "" : "s") based on the recipe and the current Story Arc. Review and accept — sections become editable like any others.")
                        .font(CathedralTheme.Typography.body(13))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                }
                acceptanceStatus
                Section("Suggestions") {
                    ForEach(suggestions) { suggestion in
                        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
                            Text(suggestion.title)
                                .font(CathedralTheme.Typography.body(15, weight: .semibold))
                                .foregroundStyle(CathedralTheme.Colors.primaryText)
                            Text(suggestion.summary)
                                .font(CathedralTheme.Typography.body(13))
                                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                            HStack(spacing: CathedralTheme.Spacing.sm) {
                                Badge(text: suggestion.container)
                                Badge(text: suggestion.pov)
                            }
                            if !suggestion.terminalBeat.isEmpty {
                                Text("Closes with: \(suggestion.terminalBeat)")
                                    .font(CathedralTheme.Typography.caption(12))
                                    .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                            }
                        }
                        .padding(.vertical, CathedralTheme.Spacing.xs)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .navigationTitle("Suggested Sections")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: closeReview)
                        .disabled(closeDisabled)
                }
                if !committed {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(failure == nil ? "Accept All" : "Retry Accept", action: acceptAll)
                            .fontWeight(.semibold)
                            .accessibilityIdentifier("outlineReviewAccept")
                            .disabled(!canAccept)
                    }
                }
            }
        }
        .interactiveDismissDisabled(closeDisabled || committed)
        .task {
            durabilityCoordinator.resumeAcceptAllIfNeeded(
                context: modelContext,
                onProjectRefreshed: projectDidRefresh
            )
        }
        .onChange(of: acceptanceState, initial: true) { _, state in
            if state == .synced { closeReview() }
        }
        .onDisappear { preflight.cancel() }
    }

    private func closeReview() {
        finishReview(afterCommit: committed)
    }

    private func finishReview(afterCommit: Bool) {
        guard !didFinishReview else { return }
        didFinishReview = true
        dismiss()
        if afterCommit { onAcceptAllCompleted?() }
    }

    private func projectDidRefresh(_ localProjectID: UUID, _ lineageID: UUID?) {
        guard lineageID == reviewLineageID,
              durabilityCoordinator.restoringAcceptedOutlineID == outline.id else { return }
        if let run = durabilityCoordinator.activeAcceptRun {
            guard run.suggestionRunID?.lowercased() == suggestionRunID?.lowercased() else { return }
        } else {
            guard acceptanceState == .syncingSaved else { return }
        }
        // This callback follows the exact receipt verification. Dismiss the
        // sheet before forwarding the parent refresh, which consumes its input.
        finishReview(afterCommit: true)
        onProjectRefreshed?(localProjectID, lineageID)
    }

    private func retrySavedOutline() {
        guard acceptanceState == .savedNeedsSync else { return }
        durabilityCoordinator.retryAcceptAllRefresh(
            context: modelContext,
            projectID: project.id,
            lineageID: reviewLineageID,
            onProjectRefreshed: projectDidRefresh
        )
    }

    private func acceptAll() {
        guard canAccept else { return }
        preflight.start { try await prepareAndBeginAccept() }
    }

    private func prepareAndBeginAccept() async throws {
        guard let baseURL = SupabaseConfiguration.projectURL else {
            throw OutlineAcceptReviewPreflightError.backendUnavailable
        }
        let projectID = project.id
        let outlineID = outline.id
        let parsedBeatIDs = suggestions.compactMap { UUID(uuidString: $0.storyArcBeatID) }
        guard !parsedBeatIDs.isEmpty, parsedBeatIDs.count == suggestions.count else {
            throw OutlineAcceptReviewPreflightError.invalidDraft
        }
        let expectedBeatIDs = Set(parsedBeatIDs)
        let serverLineageID = try await ProjectCloudSyncService.shared.fetchCanonicalOutlineLineage(outlineID: outlineID)
        try Task.checkCancellation()
        let hasSavedArtifact = suggestionRunID.flatMap(UUID.init(uuidString:)) != nil
        let currentProject = try AcceptAllProjectResolver.resolve(localProjectID: projectID, in: modelContext)
        if let explicitLocalLineage = currentProject.lineageID, explicitLocalLineage != serverLineageID {
            throw OutlineAcceptReviewPreflightError.wrongProjectVersion
        }
        if !hasSavedArtifact && currentProject.lineageID != serverLineageID {
            throw OutlineAcceptReviewPreflightError.wrongProjectVersion
        }
        // Let the server match the exact paid selection with its saved beats.
        // A pull before Accept can delete the only on-device Shape when an
        // older snapshot omits it. Only unsourced requests need local proof.
        if !hasSavedArtifact {
            let currentArc = try matchingStoryArc(projectID: projectID, expectedBeatIDs: expectedBeatIDs)
            _ = try await StoryArcSyncService().syncArc(arc: currentArc, modelContext: modelContext)
            try Task.checkCancellation()
        }

        verifiedLineageID = serverLineageID
        let requestBuilder = AcceptAllRequestBuilder(
            projectID: currentProject.id,
            outlineID: outlineID,
            suggestions: suggestions,
            sourceRecipe: sourceRecipe
        )
        durabilityCoordinator.beginAcceptAll(
            edgeFunctionURL: baseURL.appendingPathComponent("functions/v1/accept-outline-sections"),
            outlineID: outlineID,
            projectID: currentProject.id,
            projectLineageID: serverLineageID,
            suggestions: suggestions,
            startingPosition: (outline.sections.map { $0.position }.max() ?? -1) + 1,
            idempotencyKey: requestBuilder.idempotencyKey,
            sourceRecipe: sourceRecipe,
            storyBlueprint: storyBlueprint,
            planningPath: planningPath,
            suggestionRunID: suggestionRunID,
            context: modelContext,
            repairMissingStoryShape: {
                // Only a typed missing-server-beat reply permits this fallback.
                // Reuse the same draft and idempotency key, without a restore.
                let currentArc = try matchingStoryArc(projectID: projectID, expectedBeatIDs: expectedBeatIDs)
                _ = try await StoryArcSyncService().syncArc(arc: currentArc, modelContext: modelContext)
            },
            onProjectRefreshed: projectDidRefresh
        )
    }

    private func matchingStoryArc(projectID: UUID, expectedBeatIDs: Set<UUID>) throws -> StoryArc {
        let persistedArcs = try modelContext.fetch(FetchDescriptor<StoryArc>())
        guard let arc = persistedArcs.first(where: { candidate in
            guard candidate.project?.id == projectID else { return false }
            let beatIDs = StoryArcSyncService.fetchAuthoritativeBeats(arc: candidate, modelContext: modelContext).map(\.id)
            return expectedBeatIDs.isSubset(of: Set(beatIDs))
        }) else { throw OutlineAcceptReviewPreflightError.missingStoryShape }
        return arc
    }

    private struct Badge: View {
        let text: String
        var body: some View {
            Text(text)
                .font(CathedralTheme.Typography.caption(11, weight: .medium))
                .padding(.horizontal, CathedralTheme.Spacing.sm)
                .padding(.vertical, 2)
                .background(CathedralTheme.Colors.accent.opacity(0.15))
                .foregroundStyle(CathedralTheme.Colors.accent)
                .clipShape(Capsule())
        }
    }
}
