import SwiftUI
import SwiftData
import os

private func formatRunCredits(_ value: Double) -> String {
    String(format: "%.2f", value)
}

/// The Outline Sections MVP intentionally has a narrower model surface than
/// the general generation picker. Availability is resolved from the server's
/// eligible catalog response; a missing model is shown, not substituted.
enum OutlineSectionsModelCatalog {
    /// Fresh delegated outline contract. Backend tests check these IDs against
    /// the server's actual stage routing; historical runs retain their own IDs.
    static let defaultID = "grok-4.7"
    static let allocationModelID = "gpt-6-luna"
    static let technicalModelID = "gpt-6-luna"
    static let developmentModelID = "gpt-6-luna"
    static let preferenceKey = "cathedralos.outline.selectedModelID"
    static let grok47MigrationKey = "cathedralos.outline.grok47PreferenceMigration.v1"

    static var freshPipelineDescription: String {
        "Your selected model designs the complete story. \(displayName(for: allocationModelID)) allocates sections and containers, \(displayName(for: technicalModelID)) converts the locked allocation into app JSON, and \(displayName(for: developmentModelID)) develops supporting events in each section."
    }

    private static func displayName(for modelID: String) -> String {
        return definitions.first(where: { $0.id == modelID })?.name ?? modelID
    }

    /// Run only when opening a fresh planning picker, never while recovering
    /// a paid run. Migrate the superseded Grok preference once; later explicit
    /// selections (including Grok 4.3) and unrelated model choices are kept.
    @discardableResult
    static func migrateLegacyCreativePreferenceIfNeeded(defaults: UserDefaults) -> String {
        let stored = defaults.string(forKey: preferenceKey)
        if !defaults.bool(forKey: grok47MigrationKey) {
            if stored == "grok-4.3" {
                defaults.set(defaultID, forKey: preferenceKey)
            }
            defaults.set(true, forKey: grok47MigrationKey)
        }
        let current = defaults.string(forKey: preferenceKey)
        return current.flatMap { $0.isEmpty ? nil : $0 } ?? defaultID
    }
    static let reasoningPreferenceKey = "cathedralos.outline.selectedReasoningEffort"
    static let reasoningEfforts = ["low", "medium", "high"]
    static let reasoningModelIDs: Set<String> = ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", "grok-4.3", "grok-4.7"]

    static func supportsReasoning(for modelID: String) -> Bool {
        reasoningModelIDs.contains(modelID)
    }

    struct Option: Identifiable, Equatable {
        let id: String
        let tier: String
        let displayName: String
        let description: String
        let catalogModel: GenerationModelOption?

        var isAvailable: Bool { catalogModel != nil }

        var costDescription: String { catalogModel == nil ? "Currently unavailable" : "Available for outline planning" }
    }

    static let definitions: [(id: String, tier: String, name: String, description: String)] = [
        ("gpt-5.4-mini", "Standard", "GPT-5.4 mini", "Proven, lower-latency planning for most outlines."),
        ("gpt-6-luna", "Economy", "GPT-6 Luna", "Fast, economical planning for high-volume outlines."),
        ("gpt-6.1-sol", "Balanced", "GPT-6.1 Sol", "Strong planning quality at a middle cost for most novels."),
        ("gpt-6-astra", "Premium", "GPT-6 Astra", "Highest-capability planning for complex story architecture."),
        ("grok-4.3", "Experimental", "Grok 4.3", "xAI planning; available only when the server reports the model eligible."),
        ("grok-4.7", "Experimental", "Grok 4.7", "xAI planning; available only when the server reports the model eligible."),
    ]

    static func options(catalogModels: [GenerationModelOption]) -> [Option] {
        definitions.map { definition in
            let serverModel = catalogModels.first(where: { $0.id == definition.id })
            return Option(
                id: definition.id,
                tier: definition.tier,
                displayName: definition.name,
                description: definition.description,
                catalogModel: serverModel?.supportsOutline == false ? nil : serverModel
            )
        }
    }
}

/// Captured at Generate-tap time. Stores the outline ID so the kickoff
/// never has to re-resolve the outline through `section.outline`,
/// `currentOutline`, or `project.outlines` — those lookups were returning
/// nil at kickoff time even though the outline was clearly there at tap
/// time (the section list rendered, so the outline existed).
struct OutlineGenerationTarget: Identifiable {
    let id = UUID()
    let section: OutlineSection
    let outlineID: UUID
    let initialScope: String?
    let modelID: String?

    init(section: OutlineSection, outlineID: UUID, initialScope: String? = nil, modelID: String? = nil) {
        self.section = section
        self.outlineID = outlineID
        self.initialScope = initialScope
        self.modelID = modelID
    }
}

private enum OutlineSheet: Identifiable {
    case suggestions
    case modelPicker

    var id: String {
        switch self {
        case .suggestions: return "suggestions"
        case .modelPicker: return "modelPicker"
        }
    }
}


/// Writes diagnostic events to a file in the app's Documents directory.
/// The user pulls the file via Files app → On My iPhone → CathedralOS →
/// cathedral-diagnostic-log.txt. Required because Kevin is iOS-only with
/// no Mac access — print() to the Xcode console is wasted work.
enum DiagnosticLog {
    static let url: URL = {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return docs.appendingPathComponent("cathedral-diagnostic-log.txt")
    }()

    static func write(_ event: String) {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let line = "[" + formatter.string(from: Date()) + "] " + event + "\n"
        guard let data = line.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: url.path) {
            guard let handle = try? FileHandle(forWritingTo: url) else { return }
            defer { try? handle.close() }
            try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        } else {
            try? data.write(to: url)
        }
    }
}

/// The outline screen reads only the current outline and its visible chapters.
@MainActor
enum OutlineScreenLocalRecords {
    static func sections(in context: ModelContext, outlineID: UUID) throws -> [OutlineSection] {
        let descriptor = FetchDescriptor<OutlineSection>(
            predicate: #Predicate<OutlineSection> { $0.outline?.id == outlineID },
            sortBy: [SortDescriptor(\.position)]
        )
        return try context.fetch(descriptor).filter { $0.parent == nil && $0.status != "deleted" }
    }

    static func outputs(
        in context: ModelContext,
        visibleSectionIDs: [UUID]
    ) throws -> [UUID: [GenerationOutput]] {
        try groupOutputs(visibleSectionIDs: visibleSectionIDs) { sectionID in
            // Same scoped predicate used by ChapterReaderView. A matching
            // section ID also keeps old results with no project relationship.
            try context.fetch(FetchDescriptor<GenerationOutput>(
                predicate: #Predicate<GenerationOutput> { $0.outlineSectionID == sectionID },
                sortBy: [SortDescriptor(\.createdAt, order: .reverse)]
            ))
        }
    }

    static func groupOutputs(
        visibleSectionIDs: [UUID],
        fetch: (UUID) throws -> [GenerationOutput]
    ) rethrows -> [UUID: [GenerationOutput]] {
        var result: [UUID: [GenerationOutput]] = [:]
        for id in Set(visibleSectionIDs) {
            let revisions = try fetch(id)
            if !revisions.isEmpty { result[id] = revisions }
        }
        return result
    }
}

/// Outline Sections region (bottom of the Outline tab).
///
/// PR #2c: manual CRUD with flat top-level sections (no grouping yet —
/// `OutlineSection.parent` exists in the model for a follow-up). Each
/// section is a future-generation unit. Status is display-only ("draft"
/// until Phase 3 wires generation). Section creation auto-creates the
/// project's `Outline` if it doesn't exist yet, so users can start
/// adding sections immediately after picking an arc template.
struct OutlineSectionsRegionView: View {
    private static let logger = Logger(subsystem: "CathedralOS", category: "OutlineOutputs")

    @Bindable var project: StoryProject
    let modelContext: ModelContext
    @Binding var generationLaunch: OutlineGenerationLaunch?
    @Binding var isGenerationStarting: Bool
    let onGenerationCompleted: (() -> Void)?
    let onProjectRefreshed: ((UUID, UUID?) -> Void)?

    init(
        project: StoryProject,
        modelContext: ModelContext,
        generationLaunch: Binding<OutlineGenerationLaunch?> = .constant(nil),
        isGenerationStarting: Binding<Bool> = .constant(false),
        onGenerationCompleted: (() -> Void)? = nil,
        onProjectRefreshed: ((UUID, UUID?) -> Void)? = nil
    ) {
        self.project = project
        self.modelContext = modelContext
        self._generationLaunch = generationLaunch
        self._isGenerationStarting = isGenerationStarting
        self.onGenerationCompleted = onGenerationCompleted
        self.onProjectRefreshed = onProjectRefreshed
    }

    // PR #338: observe DataDurabilityCoordinator so the @Published flips from
    // runOperation (isRunning, operationState, lastSyncFinishedAt, etc.) trigger
    // a view body re-evaluation here. PR #337 routed the polling path through
    // performManualSyncAll so runOperation fires, but the view didn't observe
    // the coordinator, so those flips never propagated to OutlineSectionsRegionView
    // and the eye button still didn't appear after PR #337.
    //
    // AccountView already observes via @ObservedObject — that's why the manual
    // Sync Everything button works (the AccountView re-renders when @Published
    // flips). Account → Diagnostics → back-to-Outline navigation is what was
    // forcing the @Query re-fetch on PR #335-era manual sync. This @ObservedObject
    // wires the same re-render hook into this view directly, without navigation.
    @ObservedObject private var durabilityCoordinator: DataDurabilityCoordinator = .shared

    @State private var sectionsOrder: [OutlineSection] = []
    @State private var refreshedAcceptedOutline: Outline?
    @State private var editingSection: OutlineSection?
    @State private var readerSection: OutlineSection?
    @State private var generationTarget: OutlineGenerationTarget?
    @State private var isKickingOff = false
    @State private var runOutlineError: String?
    // Keep the manual sync-driven refresh used by the reader eye buttons,
    // without querying unrelated rows or regrouping all outputs for every row.
    @State private var outputsBySection: [UUID: [GenerationOutput]] = [:]

    private func refreshVisibleOutputs() {
        outputsBySection = (try? OutlineScreenLocalRecords.outputs(
            in: modelContext,
            visibleSectionIDs: sectionsOrder.map(\.id)
        )) ?? [:]
    }

    @MainActor
    private func restorePersistedPublicSharingEligibility() async {
        let ids = sectionsOrder.map { $0.id.uuidString }
        guard !ids.isEmpty else { return }
        do {
            let statuses = try await BackendPublicSharingService().fetchSectionEligibility(sectionIDs: ids)
            guard !Task.isCancelled else { return }
            for section in sectionsOrder {
                guard let status = restoredPublicSharingEligibilityStatus(
                    for: section.id,
                    statuses: statuses
                ) else { continue }
                publicSharingStatuses[section.id] = status
            }
        } catch {
            // A missing persisted check is a visible, non-blocking state.
            guard !Task.isCancelled else { return }
            for section in sectionsOrder where publicSharingStatuses[section.id] == nil {
                publicSharingStatuses[section.id] = .notYetChecked
            }
        }
    }

    /// Eye-debug snapshot record. Invoked from the coordinator's polling Task
    /// on the main actor after `performManualSyncAll` completes. Compares the
    /// view's `@State` snapshot against a fresh `modelContext.fetch` and
    /// records the diff into `EyeDebugStore` (surfaces in the copyable
    /// Diagnostics text) and `DiagnosticLog`.
    ///
    /// Extracted from the inline closure so the type-checker can resolve
    /// `kickoffAndStartPolling` without timing out (Swift's type-checker has
    /// a budget per expression; inline closures inside complex call sites
    /// can blow the budget).
    private func recordEyeDebug(context: ModelContext) {
        do {
            let visibleIDs = sectionsOrder.map(\.id)
            let fetchedOutputs = try OutlineScreenLocalRecords.outputs(
                in: context, visibleSectionIDs: visibleIDs
            ).values.flatMap { $0 }
            let allOutputs = outputsBySection.values.flatMap { $0 }
            DiagnosticLog.write("""
eye-debug:
queryCount=\(allOutputs.count)
fetchCount=\(fetchedOutputs.count)
querySectionIDs=\(allOutputs.compactMap(\.outlineSectionID))
fetchSectionIDs=\(fetchedOutputs.compactMap(\.outlineSectionID))
visibleSectionIDs=\(sectionsOrder.map(\.id))
""")
            EyeDebugStore.shared.record(
                EyeDebugStore.Snapshot(
                    timestamp: Date(),
                    queryCount: allOutputs.count,
                    fetchCount: fetchedOutputs.count,
                    querySectionIDs: allOutputs.compactMap(\.outlineSectionID),
                    fetchSectionIDs: fetchedOutputs.compactMap(\.outlineSectionID),
                    visibleSectionIDs: sectionsOrder.map(\.id)
                )
            )
        } catch {
            DiagnosticLog.write("eye-debug: fetch failed: \(error.localizedDescription)")
        }
    }
    @State private var generationToView: GenerationOutput?

    private let runOutlineService = RunOutlineService()
    @State private var outlineSheet: OutlineSheet?
    @State private var suggestions: [OutlineSuggestion] = []
    @State private var suggestionSourceRecipe: PromptPackExportPayload?
    @State private var suggestionsLoading = false
    @State private var recoverableSuggestions: OutlineSuggestionResult?
    @State private var savedPlanScope: [UUID?]?
    @State private var savedPlanIdentity: (key: String, model: String?, reasoning: String?, path: String?)?
    @State private var savedPlanOutlineID: UUID?
    @State private var recoveryLookupID: UUID?
    @State private var checkedPlanScope: [UUID?]?
    @State private var recoveryStatus: String?
    @State private var savedPlanSyncPending = false
    @State private var checkingSavedPlan = false
    @State private var preparingNewPlan = false
    @State private var savingOutlineDeletion = false
    @State private var showingStartNewPlanConfirm = false
    @State private var suggestionBlueprint: JSONValue?
    @State private var suggestionPlanningPath: String?
    @State private var suggestionRunID: String?
    @State private var recoverableSuggestionFailureCode: String?
    @State private var recoverableSuggestionRunID: String?
    @State private var recoverableSuggestionRequest: OutlineSuggestionRequest?
    @State private var recoverableSuggestionIdempotencyKey: String?
    @State private var recipeSelectionService = RecipeSelectionService()
    @State private var recipeSelection: RecipeSelectionResult?
    @State private var localOutlineReady = false
    @State private var chapterRunStatusReady = false
    @State private var suggestionsError: String?
    @State private var suggestionsFeedback: String?
    @AppStorage(OutlineSectionsModelCatalog.preferenceKey) private var preferredOutlineModelID = OutlineSectionsModelCatalog.defaultID
    @AppStorage(OutlineSectionsModelCatalog.reasoningPreferenceKey) private var preferredOutlineReasoningEffort = "low"
    @State private var acceptingSectionID: UUID?
    @State private var publicSharingStatuses: [UUID: PublicSharingEligibilityStatus] = [:]
    @State private var embedError: String?
    @State private var deleteError: String?
    @State private var showingDeleteAllConfirm = false
    @State private var rebuildAfterDelete = false

    /// At most one Outline per project in Phase 0/1.
    private var currentOutline: Outline? {
        if let refreshedAcceptedOutline,
           refreshedAcceptedOutline.project?.stableLineageID == project.stableLineageID {
            return refreshedAcceptedOutline
        }
        return project.outlines.first
    }

    private var outlineHasSections: Bool {
        !sectionsOrder.isEmpty
    }

    /// Only show the coordinator's live run when it belongs to this project.
    /// The coordinator is shared across project views, so using
    /// `activeRunStatus` directly can leak another project's polling banner
    /// into this outline view.
    private var projectRunStatus: RunOutlineStatus? {
        guard durabilityCoordinator.activeRunProjectLineageID == project.stableLineageID else {
            return durabilityCoordinator.runStatus(for: project.stableLineageID)
        }
        return durabilityCoordinator.activeRunStatus
            ?? durabilityCoordinator.runStatus(for: project.stableLineageID)
    }

    private var projectActiveRunPollingError: String? {
        guard durabilityCoordinator.activeRunProjectLineageID == project.stableLineageID else {
            return nil
        }
        return durabilityCoordinator.activeRunPollingError
    }

    /// Beat picker source — current arc's beats (empty if no arc picked yet).
    private var availableBeats: [StoryArcBeat] {
        guard let arc = project.storyArcs.first else { return [] }
        return arc.beats.sorted(by: { $0.position < $1.position })
    }

    private func saveEditedSection() {
        try? modelContext.save()
        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
            if isGenerationStarting && projectRunStatus == nil {
                GenerationStartingBanner()
            }
            if let status = projectRunStatus {
                ActiveRunBanner(
                    status: status,
                    pollingError: projectActiveRunPollingError,
                    onResume: { await self.resumeRun(status) }
                )
            }
            header
            if let recoveryIdentity = durabilityCoordinator.acceptRefreshRecoveryProjectIdentity,
               recoveryIdentity.lineageID == project.stableLineageID {
                HStack(spacing: CathedralTheme.Spacing.sm) {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .foregroundStyle(CathedralTheme.Colors.accent)
                    Text("Outline saved. Sync the accepted sections to this device.")
                        .font(CathedralTheme.Typography.caption(12))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    Spacer(minLength: 0)
                    Button("Retry Sync") { retryAcceptAllRefresh() }
                        .disabled(durabilityCoordinator.isAcceptRefreshRetrying)
                        .font(CathedralTheme.Typography.caption(12, weight: .semibold))
                }
                .padding(.horizontal, CathedralTheme.Spacing.sm)
            }
            if currentOutline != nil {
                sectionsList
            } else {
                emptyState
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CathedralTheme.Spacing.base)
        .background(CathedralTheme.Colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(alignment: .leading) {
            Capsule()
                .fill(CathedralTheme.Colors.accent)
                .frame(width: 3)
        }
        .overlay(
            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                .stroke(CathedralTheme.Colors.borderSubtle, lineWidth: 1)
        )
        .padding(.horizontal, CathedralTheme.Spacing.base)
        // State-driven chapter reader navigation. The Button in sectionsList sets
        // readerSection; this destination presents ChapterReaderView without the
        // chevron disclosure indicator that NavigationLink adds.
        .navigationDestination(item: $readerSection) { section in
            ChapterReaderView(chapter: section, project: project)
        }
        .task(id: project.stableLineageID) {
            localOutlineReady = false
            clearSavedPlan()
            checkedPlanScope = nil
            recoveryStatus = nil
            chapterRunStatusReady = false
            // Render local content first. Recovering old chapter runs or
            // looking up sharing status should not block the outline planner.
            recipeSelection = recipeSelectionService.resolve(for: project)
            ensureOutline()
            syncSectionsOrder()

            let recoveryMetadata = suggestionRunMetadataForRecovery()
            // Avoid scanning the story material to reconstruct a request
            // when there is no locally tracked run to compare with.
            let currentKey = recoveryMetadata.flatMap { metadata in
                currentSuggestionIdempotencyKey(
                    modelID: metadata.request.modelID,
                    reasoningEffort: metadata.request.reasoningEffort,
                    usePreferredModel: false
                )
            }
            durabilityCoordinator.resumeSuggestionRunIfNeeded(
                projectID: project.id,
                lineageID: project.stableLineageID,
                currentIdempotencyKey: currentKey
            )
            suggestionsLoading = durabilityCoordinator.activeSuggestionRun(for: project.id)?.isActive == true
            consumeSuggestionCoordinatorEvent()
            localOutlineReady = true

            await durabilityCoordinator.reconcilePersistedRunStatusIfNeeded(
                for: project.stableLineageID,
                outlineID: currentOutline?.id,
                currentSectionCount: currentOutline?.sections.count ?? 0,
                runOutlineService: runOutlineService
            )
            guard !Task.isCancelled else { return }
            chapterRunStatusReady = true
            consumeGenerationLaunch()
            await restorePersistedPublicSharingEligibility()
        }
        .task(id: savedPlanLookupScope) {
            guard localOutlineReady else { return }
            await loadRecoverableSuggestions()
        }
        .onChange(of: acceptanceBlocksOutlineChanges) { wasBlocked, isBlocked in
            if wasBlocked && !isBlocked {
                Task { await loadRecoverableSuggestions() }
            }
        }
        .onChange(of: durabilityCoordinator.suggestionRunRevision) { _, _ in
            consumeSuggestionCoordinatorEvent()
        }
        .onChange(of: generationLaunch?.id) { _, _ in
            if chapterRunStatusReady { consumeGenerationLaunch() }
        }
        // PR 1: re-resolve recipe selection whenever the project's promptPacks
        // set changes (edit, import, sync, restore), or whenever the
        // selection state mutates. The chooser Menu and Suggest Sections
        // button both consume `recipeSelection` so this keeps them in sync.
        .onChange(of: recipeSelectionKey) { _, _ in
            recipeSelection = recipeSelectionService.resolve(for: project)
        }
        // PR #342: observe the cathedralOSGenerationOutputsChanged notification
        // posted by DataDurabilityCoordinator.runOperation after any sync (manual
        // OR polling) completes. Decouples the view refresh from the @State
        // lifecycle, which is the root cause of the eye button not appearing
        // after polling-driven syncs (the polling inner Task captures `self`
        // and the @State storage can be released before the Task completes).
        .onReceive(NotificationCenter.default.publisher(
            for: .cathedralOSGenerationOutputsChanged
        )) { _ in
            refreshVisibleOutputs()
        }
        // Notifications are transient. Keep a durable coordinator revision as
        // the authoritative refresh signal so a view that briefly loses its
        // subscription still observes the latest completed sync.
        .onChange(of: durabilityCoordinator.outputRefreshRevision) { _, _ in
            syncSectionsOrder()
        }
        .onChange(of: sectionsKey) { _, _ in
            syncSectionsOrder()
        }
        .onDisappear {
            guard !savedPlanSyncPending, !acceptanceBlocksOutlineChanges else { return }
            Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
        }
        .sheet(item: $editingSection) { section in
            OutlineSectionEditView(
                section: section,
                availableBeats: availableBeats,
                onSave: saveEditedSection
            )
        }
        .sheet(item: $generationToView) { output in
            NavigationStack {
                GenerationOutputDetailView(output: output, hidePager: true)
            }
        }
        .sheet(item: $generationTarget) { target in
            KickoffConfirmationSheet(
                project: project,
                section: target.section,
                outlineID: target.outlineID,
                initialScope: target.initialScope,
                modelID: target.modelID,
                isStarting: isKickingOff,
                runOutlineError: runOutlineError,
                onConfirm: { selectedModelId, selectedScope in
                    await kickoffAndStartPolling(target, model: selectedModelId, scope: selectedScope)
                },
                onCancel: {
                    generationTarget = nil
                    runOutlineError = nil
                }
            )
            .onAppear {
                // Clear any stale "Outline not found." from the previous attempt.
                runOutlineError = nil
            }
        }
        .alert("Start a new plan?", isPresented: $showingStartNewPlanConfirm) {
            Button("Choose a model") { openFreshOutlineModelPicker() }
            Button("Keep saved plan", role: .cancel) {}
        } message: {
            Text("There is a saved plan that has not been accepted. Starting over uses additional credits and replaces it as the current draft. Continue the saved plan to keep your work.")
        }
        .alert("Could Not Accept Section", isPresented: embedErrorPresented) {
            Button("OK", role: .cancel) { embedError = nil }
        } message: {
            Text(embedError ?? "An unknown error occurred.")
        }
        .alert("Delete Error", isPresented: deleteErrorPresented) {
            Button("OK") { deleteError = nil }
        } message: {
            Text(deleteError ?? "")
        }
        .alert(rebuildAfterDelete ? "Rebuild Outline?" : "Delete All Sections?", isPresented: $showingDeleteAllConfirm) {
            Button(rebuildAfterDelete ? "Delete & Rebuild" : "Delete All", role: .destructive) {
                deleteAllSections(replanAfterDeletion: rebuildAfterDelete)
            }
            Button("Cancel", role: .cancel) { rebuildAfterDelete = false }
        } message: {
            Text(rebuildAfterDelete
                ? "This permanently deletes the \(sectionsOrder.count) existing outline sections. You can then choose a model to plan with the updated recipe. Attached work may lose its section link. This cannot be undone."
                : "This will permanently delete all \(sectionsOrder.count) section\(sectionsOrder.count == 1 ? "" : "s") from the server. This cannot be undone.")
        }
        .sheet(item: $outlineSheet) { sheet in
            switch sheet {
            case .suggestions:
                suggestionReviewContent(
                    outline: reviewOutline,
                    suggestions: suggestions,
                    sourceRecipe: suggestionSourceRecipe,
                    storyBlueprint: suggestionBlueprint,
                    planningPath: suggestionPlanningPath,
                    suggestionRunID: suggestionRunID,
                    project: project,
                    modelContext: modelContext,
                    onProjectRefreshed: onProjectRefreshed
                )
            case .modelPicker:
                OutlinePlanningModelSheet(
                    rememberedModelID: preferredOutlineModelID,
                    rememberedReasoningEffort: preferredOutlineReasoningEffort,
                    onConfirm: { modelID, reasoningEffort in
                        DiagnosticLog.write("outline-picker-confirm modelID=\(modelID) reasoningEffort=\(reasoningEffort ?? "nil")")
                        preferredOutlineModelID = modelID
                        if let reasoningEffort {
                            preferredOutlineReasoningEffort = reasoningEffort
                        }
                        outlineSheet = nil
                        await loadSuggestions(modelID: modelID, reasoningEffort: reasoningEffort)
                    },
                    onCancel: { outlineSheet = nil }
                )
            }
        }
    }

    @ViewBuilder
    private func suggestionReviewContent(
        outline: Outline?,
        suggestions: [OutlineSuggestion],
        sourceRecipe: PromptPackExportPayload?,
        storyBlueprint: JSONValue?,
        planningPath: String?,
        suggestionRunID: String?,
        project: StoryProject,
        modelContext: ModelContext,
        onProjectRefreshed: ((UUID, UUID?) -> Void)?
    ) -> some View {
        if let outline, let sourceRecipe {
            OutlineSuggestionsReviewView(
                outline: outline,
                suggestions: suggestions,
                sourceRecipe: sourceRecipe,
                storyBlueprint: storyBlueprint,
                planningPath: planningPath,
                suggestionRunID: suggestionRunID,
                project: project,
                modelContext: modelContext,
                onProjectRefreshed: handleProjectRefreshed,
                onAcceptAllCompleted: handleAcceptAllCompleted
            )
        } else {
            VStack(spacing: CathedralTheme.Spacing.md) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title2)
                    .foregroundStyle(CathedralTheme.Colors.accent)
                Text("Saved plan needs a refresh")
                    .font(CathedralTheme.Typography.headline(18, weight: .semibold))
                Text("The plan was recovered, but this device could not load the outline needed to review and accept its sections.")
                    .font(CathedralTheme.Typography.body(13))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Button("Reload saved plan") {
                    outlineSheet = nil
                    Task { await loadRecoverableSuggestions() }
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(CathedralTheme.Spacing.lg)
        }
    }

    /// Consume the draft only from an explicitly verified restore callback.
    private func handleAcceptAllCompleted() {
        // A different run may have surfaced while acceptance was in flight.
        guard let runID = suggestionRunID ?? recoverableSuggestions?.runID,
              durabilityCoordinator.wasAcceptedSuggestionRun(runID),
              durabilityCoordinator.acceptRefreshRecoveryProjectIdentity?.lineageID != project.stableLineageID ||
                  durabilityCoordinator.isAcceptRefreshRetrying else { return }
        if outlineSheet?.id == OutlineSheet.suggestions.id { outlineSheet = nil }
        clearSavedPlan()
    }

    private func retryAcceptAllRefresh() {
        let expectedProjectID = project.id
        let expectedLineageID = project.stableLineageID
        durabilityCoordinator.retryAcceptAllRefresh(
            context: modelContext,
            projectID: expectedProjectID,
            lineageID: expectedLineageID,
            onProjectRefreshed: handleProjectRefreshed,
            onAcceptAllCompleted: {
                guard self.project.id == expectedProjectID ||
                    self.project.stableLineageID == expectedLineageID else { return }
                self.handleAcceptAllCompleted()
            }
        )
    }

    /// Accept All restores the canonical project in the shared SwiftData context,
    /// but this view may still hold the pre-restore relationship cache. Refresh
    /// the rendered section state from a root fetch and consume the completed
    /// suggestion result so the UI does not offer Resume after acceptance.
    private func handleProjectRefreshed(_ localProjectID: UUID, _ lineageID: UUID?) {
        guard localProjectID == project.id || lineageID == project.stableLineageID else { return }
        if let restoredID = durabilityCoordinator.restoringAcceptedOutlineID {
            let descriptor = FetchDescriptor<Outline>(predicate: #Predicate { $0.id == restoredID })
            refreshedAcceptedOutline = (try? modelContext.fetch(descriptor))?.first
        }
        onProjectRefreshed?(localProjectID, lineageID)
        syncSectionsOrder()
    }

    /// Stable identity key for the top-level sections relationship — re-sync
    /// order whenever sections are added or removed (not on every edit).
    private var sectionsKey: [UUID] {
        (currentOutline?.sections ?? [])
            .filter { $0.parent == nil }
            .map { $0.id }
            .sorted { $0.uuidString < $1.uuidString }
    }

    /// Stable key covering both the project's prompt-pack IDs AND the current
    /// stored selection. When ANY of these change (recipe edit, restore, store
    /// write), the `.onChange` re-resolves `recipeSelection` so the chooser
    /// and the Suggest Sections button stay aligned with the current state.
    private var recipeSelectionKey: [String] {
        let lineag = project.stableLineageID.uuidString
        let packIDs = project.promptPacks.map { $0.id.uuidString }.sorted()
        let stored = recipeSelectionService
            .storedSelectedRecipeID(for: project)?.uuidString ?? ""
        return [lineag] + packIDs + [stored]
    }

    // MARK: - Hoisted alert Bindings (type-checker workaround)
    //
    // Swift's type-checker times out when `Binding(get:set:)` is inlined
    // inside an `.alert(...)` while the surrounding view body already has
    // many modifiers (other alerts, sheets, computed properties, etc).
    // PR 542 fix: each hoisted property below replaces an inline
    // `isPresented: Binding(get:set:)` so the type-checker doesn't have
    // to re-derive the closure inline.
    private var embedErrorPresented: Binding<Bool> {
        Binding(
            get: { self.embedError != nil },
            set: { if !$0 { self.embedError = nil } }
        )
    }
    private var deleteErrorPresented: Binding<Bool> {
        Binding(
            get: { self.deleteError != nil },
            set: { if !$0 { self.deleteError = nil } }
        )
    }

    /// SwiftData can retain a stale to-many relationship after a targeted
    /// restore updates child rows in-place. Fetch the section entities directly
    /// so Accept All completion cannot leave the UI showing the pre-acceptance
    /// section count until navigation or relaunch.
    private func syncSectionsOrder() {
        if let outlineID = currentOutline?.id {
            sectionsOrder = (try? OutlineScreenLocalRecords.sections(
                in: modelContext, outlineID: outlineID
            )) ?? []
        } else {
            sectionsOrder = []
        }
        refreshVisibleOutputs()
    }

    private func consumeGenerationLaunch() {
        guard let launch = generationLaunch,
              let outline = currentOutline,
              let section = outline.sections.first(where: { $0.id == launch.sectionID }) else { return }
        generationLaunch = nil
        generationTarget = OutlineGenerationTarget(
            section: section,
            outlineID: outline.id,
            initialScope: launch.scope,
            modelID: launch.modelID
        )
        runOutlineError = nil
    }

    /// Auto-create the project's outline if missing. PR #2c keeps it
    /// single-outline-per-project (mirrors `StoryArc`'s at-most-one rule).
    private func ensureOutline() {
        let currentArcID = project.storyArcs.first?.id
        if let existing = project.outlines.first {
            if existing.storyArcID != currentArcID {
                existing.storyArcID = currentArcID
                try? modelContext.save()
            }
            return
        }
        let outline = Outline(name: "Outline")
        outline.storyArcID = currentArcID
        modelContext.insert(outline)
        outline.project = project
        try? modelContext.save()
    }

    private var suggestionsReady: Bool {
        // PR 1: explicit recipe selection. Never fall back to promptPacks.first.
        guard localOutlineReady, recipeSelection?.isReadyForSuggestSections == true else { return false }
        guard recipeSelection?.selectedRecipe != nil else { return false }
        guard let arc = project.storyArcs.first else { return false }
        guard arc.templateID != nil else { return false }
        return StoryArcTemplate.allTemplates.contains { $0.id == arc.templateID }
    }

    private var suggestionRunActive: Bool {
        suggestionsLoading || durabilityCoordinator.activeSuggestionRun(for: project.id)?.isActive == true
    }

    private func consumeSuggestionCoordinatorEvent() {
        guard !savingOutlineDeletion else { return }
        if let completed = durabilityCoordinator.completedSuggestionRun,
           completed.projectID == project.id,
           let result = durabilityCoordinator.consumeCompletedSuggestion(for: project.id) {
            suggestionsLoading = false
            if scopedSuggestionKey(
                modelID: completed.modelID,
                reasoningEffort: completed.reasoningEffort,
                planningPath: result.planningPath
            ) == completed.idempotencyKey,
               let runID = result.runID,
               !durabilityCoordinator.wasAcceptedSuggestionRun(runID),
               !result.suggestions.isEmpty {
                let scope = savedPlanScopeKey
                // The retained completion metadata still carries the server
                // request. Prefer its persisted outline identity over the
                // currently selected relationship, which may be stale after
                // relaunch.
                savedPlanOutlineID = suggestionRunMetadataForRecovery()?.request.outline_id ?? currentOutline?.id
                setSavedSuggestions(result, scope: scope)
                savedPlanIdentity = (completed.idempotencyKey, completed.modelID, completed.reasoningEffort, result.planningPath)
                checkedPlanScope = scope
                suggestionsError = nil
                if completed.isRecoverableDraft {
                    suggestionsFeedback = DataDurabilityCoordinator.paidSavedSuggestionFeedback(
                        result: result,
                        failureCode: completed.failureCode,
                        failureMessage: completed.failureMessage
                    )
                } else if let charged = result.creditCostCharged {
                    suggestionsFeedback = "Plan ready to review. Charged \(String(format: "%.2f", charged)) credits."
                }
                presentSavedSuggestionReview(result, scope: scope)
            } else {
                // A failed empty checkpoint, or an event for a changed
                // recipe, must be checked by its original server identity.
                Task { await loadRecoverableSuggestions() }
            }
        }
        if let message = durabilityCoordinator.consumeSuggestionFailure(for: project.id) {
            suggestionsLoading = false
            // Preserve the exact session and do not make fresh generation
            // available until its authoritative checkpoint lookup finishes.
            suggestionsError = message
            if durabilityCoordinator.activeSuggestionRun(for: project.id)?.isActive != true {
                Task { await loadRecoverableSuggestions() }
            }
        }
    }

    /// PR 6 refactor: build the current `OutlineSuggestionRequest`
    /// idempotency key from the live recipe/arc/template/sections snapshot.
    /// The view computes this BEFORE calling `resumeSuggestionRunIfNeeded`
    /// so the coordinator's exact-match guard can discard any persisted or
    /// active run whose stored key no longer represents the user's current
    /// planning identity. Returns nil when any required input is missing
    /// (no recipe selected, no arc, no template) — in that case the caller
    /// falls back to the legacy key-agnostic resume behaviour, which is
    /// safe because without a request there is nothing current to mismatch
    /// against.
    private func currentSuggestionGenerationID() -> UUID? {
        durabilityCoordinator.suggestionGenerationID(for: project.stableLineageID)
    }

    private func currentSuggestionIdempotencyKey(
        modelID: String? = nil,
        reasoningEffort: String? = nil,
        usePreferredModel: Bool = true
    ) -> String? {
        scopedSuggestionKey(
            modelID: usePreferredModel ? (modelID ?? OutlineSectionsModelCatalog.defaultID) : modelID,
            reasoningEffort: reasoningEffort,
            planningPath: suggestionRunMetadataForRecovery()?.request.planningPath ?? OutlineSuggestionService.productionPlanningPath
        )
    }

    private func scopedSuggestionKey(
        modelID: String?,
        reasoningEffort: String?,
        planningPath: String?
    ) -> String? {
        guard let recipe = recipeSelection?.selectedRecipe,
              let project = recipe.project,
              let arc = project.storyArcs.first,
              let templateID = arc.templateID,
              let template = StoryArcTemplate.allTemplates.first(where: { $0.id == templateID }) else {
            return nil
        }
        // PR 4 rebased: outline/lineage/format identity feeds the key, so
        // a stale Outline reference (delete + restore, lineage drift) will
        // produce a different hash and block exact-match resume. Resolve the
        // same authoritative material used by the live Suggest boundary.
        guard let material = try? AuthoritativeProjectMaterial.resolve(project: project, in: modelContext) else {
            return nil
        }
        return try? OutlineSuggestionService().makeRequest(
            recipe: recipe,
            arc: arc,
            arcTemplate: template,
            outline: currentOutline,
            requestedFormat: "novel",
            existingSections: currentOutline?.sections ?? [],
            material: material,
            requestGenerationID: currentSuggestionGenerationID(),
            modelID: modelID,
            reasoningEffort: reasoningEffort,
            planningPath: planningPath
        ).idempotencyKey
    }

    /// Existing runs own their model identity. The preference is only used
    /// when there is no persisted/active run and a new request is being built.
    private func suggestionRunMetadataForRecovery() -> SuggestionRunMetadata? {
        if let active = durabilityCoordinator.activeSuggestionRun(for: project.id) {
            return active
        }
        return durabilityCoordinator.loadSuggestionRunMetadata(
            lineageID: project.stableLineageID,
            projectID: project.id
        )
    }

    // The lineage and generation separate another project, an explicit
    // delete, and fresh billing intent. Verify the full request separately:
    // matching only a project/recipe UUID could resurrect paid stale work.
    private var savedPlanScopeKey: [UUID?] {
        [project.id, project.stableLineageID, currentOutline?.id,
         recipeSelection?.selectedRecipe?.id, project.storyArcs.first?.id,
         project.storyArcs.first?.templateID, currentSuggestionGenerationID()]
    }

    private var savedPlanLookupScope: [UUID?] {
        savedPlanScopeKey + [localOutlineReady ? project.id : nil]
    }

    private var hasCurrentSavedPlan: Bool {
        savedPlanScope == savedPlanScopeKey &&
            (recoverableSuggestions != nil || recoverableSuggestionRunID != nil)
    }

    private var acceptanceBlocksOutlineChanges: Bool {
        durabilityCoordinator.isAcceptRunInitiating ||
            durabilityCoordinator.activeAcceptRun?.projectLineageID == project.stableLineageID ||
            durabilityCoordinator.acceptRefreshRecoveryProjectIdentity?.lineageID == project.stableLineageID
    }

    private var freshGenerationReady: Bool {
        suggestionsReady && checkedPlanScope == savedPlanScopeKey && !suggestionRunActive &&
            !preparingNewPlan && !checkingSavedPlan && !savedPlanSyncPending &&
            !savingOutlineDeletion && !acceptanceBlocksOutlineChanges && recoveryStatus == nil
    }

    private func clearSavedPlan() {
        recoveryLookupID = nil
        checkingSavedPlan = false
        savedPlanScope = nil
        savedPlanIdentity = nil
        savedPlanOutlineID = nil
        savedPlanSyncPending = false
        recoveryStatus = nil
        recoverableSuggestions = nil
        recoverableSuggestionRunID = nil
        recoverableSuggestionRequest = nil
        recoverableSuggestionIdempotencyKey = nil
        recoverableSuggestionFailureCode = nil
        suggestionsFeedback = nil
        suggestions = []
        suggestionSourceRecipe = nil
        suggestionBlueprint = nil
        suggestionPlanningPath = nil
        suggestionRunID = nil
    }

    private func setSavedSuggestions(_ result: OutlineSuggestionResult, scope: [UUID?]) {
        savedPlanScope = scope
        recoverableSuggestions = result
        recoverableSuggestionRunID = nil
        recoverableSuggestionRequest = nil
        recoverableSuggestionIdempotencyKey = nil
    }

    private func savedPlanCandidateMatches(_ job: OutlineSuggestionJob) -> Bool {
        guard let stored = job.request,
              let outlineID = stored.outline_id ?? currentOutline?.id,
              let recipeID = recipeSelection?.selectedRecipe?.id,
              let key = scopedSuggestionKey(
                  modelID: stored.modelID,
                  reasoningEffort: stored.reasoningEffort,
                  planningPath: stored.planningPath
              ) else { return false }
        return job.matchesRecoverableIdentity(
            projectID: project.id, lineageID: project.stableLineageID, outlineID: outlineID,
            recipeID: recipeID, currentRequestKey: key
        )
    }

    private func loadRecoverableSuggestions() async {
        guard !Task.isCancelled, !suggestionRunActive, !preparingNewPlan, !savingOutlineDeletion,
              !acceptanceBlocksOutlineChanges else { return }
        let scope = savedPlanScopeKey
        if savedPlanScope != nil && savedPlanScope != scope { clearSavedPlan() }
        guard suggestionsReady else {
            checkedPlanScope = scope
            return
        }
        let lookupID = UUID()
        recoveryLookupID = lookupID
        checkingSavedPlan = true
        recoveryStatus = nil
        defer {
            if recoveryLookupID == lookupID { checkingSavedPlan = false }
        }
        func lookupIsCurrent() -> Bool {
            !Task.isCancelled && recoveryLookupID == lookupID && savedPlanScopeKey == scope &&
                !suggestionRunActive && !savingOutlineDeletion && !preparingNewPlan && !acceptanceBlocksOutlineChanges
        }
        do {
            let service = OutlineSuggestionService()
            let metadata = suggestionRunMetadataForRecovery()
            let exactKey = scopedSuggestionKey(
                modelID: metadata?.request.modelID,
                reasoningEffort: metadata?.request.reasoningEffort,
                planningPath: metadata?.request.planningPath ?? OutlineSuggestionService.productionPlanningPath
            )
            var match: OutlineSuggestionJob?
            if let exactKey,
               let exact = try await service.findRun(projectID: project.id, idempotencyKey: exactKey),
               savedPlanCandidateMatches(exact) {
                match = exact
            }
            guard lookupIsCurrent() else { return }
            if match == nil {
                // Local metadata is dropped after terminal completion. Fetch
                // candidates by lineage and recover only if their original
                // model/effort, recipe, outline, and generation reproduce the
                // exact idempotency key, never just because they are newest.
                let failed = try await service.findRecoverableRun(projectID: project.id, projectLineageID: project.stableLineageID)
                guard lookupIsCurrent() else { return }
                if let failed, savedPlanCandidateMatches(failed) {
                    match = failed
                } else if let completed = try await service.latestCompletedJob(projectID: project.id),
                          savedPlanCandidateMatches(completed) {
                    match = completed
                }
            }
            guard lookupIsCurrent() else { return }
            guard let job = match else {
                if savedPlanSyncPending {
                    recoveryStatus = "This device could not confirm the saved outline's status yet."
                } else {
                    clearSavedPlan()
                    checkedPlanScope = scope
                }
                return
            }
            if job.status == "starting" || job.status == "pending" || job.status == "running" {
                savedPlanSyncPending = true
                recoveryStatus = "The saved outline is still running on the server. Check its status before starting a new plan."
                return
            }
            guard job.status == "completed" || DataDurabilityCoordinator.hasRecoverableSuggestionCheckpoint(job),
                  let sourceRecipe = job.sourceRecipe else {
                checkedPlanScope = scope
                return
            }
            let result = OutlineSuggestionResult(
                runID: job.runID,
                suggestions: job.suggestions ?? [],
                warnings: job.warnings ?? [],
                creditCostCharged: job.creditCostCharged,
                remainingCredits: job.remainingCredits,
                sourceRecipe: sourceRecipe,
                storyBlueprint: job.storyBlueprint,
                planningPath: job.planningPath
            )
            if job.status == "paused_insufficient_credits", let request = job.request {
                // A credit pause is not a partial outline review or a failed job.
                savedPlanScope = scope
                recoverableSuggestions = nil
                recoverableSuggestionFailureCode = "insufficient_credits"
                recoverableSuggestionRunID = job.runID
                recoverableSuggestionRequest = request
                recoverableSuggestionIdempotencyKey = job.idempotencyKey ?? request.idempotencyKey
                savedPlanSyncPending = false
                suggestionsError = nil
                suggestionsFeedback = "Add credits to continue your saved outline. Completed stages will not be repeated or charged again."
            } else if !result.suggestions.isEmpty {
                // Disable review while we verify whether Accept All already
                // committed. Keep the exact paid draft for a same-identity retry.
                savedPlanOutlineID = job.request?.outline_id
                setSavedSuggestions(result, scope: scope)
                if let stored = job.request {
                    savedPlanIdentity = (job.idempotencyKey ?? stored.idempotencyKey, stored.modelID, stored.reasoningEffort, stored.planningPath)
                }
                savedPlanSyncPending = true
                let acceptance = try await SectionEmbedService().suggestionAcceptanceLookup(job.runID)
                guard lookupIsCurrent() else { return }
                if acceptance.accepted {
                    guard let expectedOutlineID = job.request?.outline_id,
                          acceptance.outlineID == nil || acceptance.outlineID == expectedOutlineID else {
                        recoveryStatus = "Could not verify the saved outline for this project. Try Sync again."
                        return
                    }
                    if let receiptIDs = acceptance.acceptedSectionIDs,
                       let content = acceptance.acceptedSectionContent,
                       content.count < receiptIDs.count {
                        // The original receipt is real, but an explicit
                        // later deletion removed members. Never revive it.
                        clearSavedPlan()
                        checkedPlanScope = scope
                        return
                    }
                    recoveryStatus = "Outline saved. Syncing the accepted sections to this device…"
                    let report = try await ProjectCloudSyncService.shared.restoreProject(
                        localProjectID: project.id, projectLineageID: project.stableLineageID,
                        into: modelContext, includeTombstoned: false
                    )
                    guard lookupIsCurrent() else { return }
                    guard let restoredProject = report.projects.first(where: { $0.stableLineageID == project.stableLineageID }),
                          let restoredOutline = restoredProject.outlines.first(where: { $0.id == expectedOutlineID }),
                          try verifyRestoredSavedPlan(acceptance, outline: restoredOutline) else {
                        recoveryStatus = "Outline saved. The accepted sections have not synced here yet."
                        return
                    }
                    refreshedAcceptedOutline = restoredOutline
                    clearSavedPlan()
                    checkedPlanScope = scope
                    handleProjectRefreshed(restoredProject.id, restoredProject.stableLineageID)
                    return
                }
                if acceptance.status == "pending" || acceptance.status == "running" {
                    recoveryStatus = "Acceptance is still running on the server. Check again to sync the completed outline."
                    return
                }
                savedPlanSyncPending = false
                if job.status == "failed" {
                    suggestionsFeedback = DataDurabilityCoordinator.paidSavedSuggestionFeedback(
                        result: result, failureCode: job.errorCode, failureMessage: job.error
                    )
                }
                // A completed paid draft is immediately reviewable. Do not
                // leave the user at a holding card that requires a second tap
                // before the Accept Sections screen appears.
                presentSavedSuggestionReview(result, scope: scope)
            } else if let request = job.request, DataDurabilityCoordinator.hasRecoverableSuggestionCheckpoint(job) {
                savedPlanScope = scope
                recoverableSuggestionFailureCode = job.errorCode
                recoverableSuggestionRunID = job.runID
                recoverableSuggestionRequest = request
                recoverableSuggestionIdempotencyKey = job.idempotencyKey ?? request.idempotencyKey
                savedPlanSyncPending = false
                suggestionsFeedback = job.errorCode == "insufficient_credits"
                    ? "Add credits before continuing. Completed stages will not be repeated or charged again."
                    : "Continue from the saved checkpoint. Completed stages will not be repeated or charged again."
            }
            checkedPlanScope = scope
        } catch {
            guard lookupIsCurrent() else { return }
            recoveryStatus = savedPlanSyncPending
                ? "This device could not verify or sync the saved outline."
                : "This device could not check for a saved plan."
        }
    }

    private func verifyRestoredSavedPlan(_ receipt: SuggestionAcceptanceLookup, outline: Outline) throws -> Bool {
        let outlineID = outline.id
        let stored = try modelContext.fetch(FetchDescriptor<OutlineSection>()).filter {
            $0.outline?.id == outlineID && $0.status != "deleted"
        }
        // Old deployments don't provide a write receipt. Never clear a paid
        // draft on successful fetch of an empty snapshot.
        guard let expected = receipt.acceptedSectionIDs else { return !stored.isEmpty }
        let sections = Dictionary(stored.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ids = Set(expected)
        guard !ids.isEmpty, ids.isSubset(of: Set(sections.keys)) else { return false }
        if let content = receipt.acceptedSectionContent {
            return Set(content.map(\.id)) == ids && content.allSatisfy { entry in
                guard let section = sections[entry.id] else { return false }
                return section.position == entry.position &&
                    AcceptedOutlineSectionContent.summaryDigest(section.coreSummary) == entry.coreDigest &&
                    AcceptedOutlineSectionContent.summaryDigest(section.expandedSummary) == entry.expandedDigest
            }
        }
        return receipt.acceptanceRevision == nil || outline.acceptanceRevision == receipt.acceptanceRevision
    }

    private func continueSavedPlan() {
        guard hasCurrentSavedPlan, !savedPlanSyncPending, !suggestionRunActive else { return }
        if let result = recoverableSuggestions {
            guard let identity = savedPlanIdentity,
                  scopedSuggestionKey(modelID: identity.model, reasoningEffort: identity.reasoning, planningPath: identity.path) == identity.key else {
                recoveryStatus = "The recipe or Story Shape changed. Check for a plan that matches the current build."
                return
            }
            presentSavedSuggestionReview(result, scope: savedPlanScopeKey)
            return
        }
        guard let runID = recoverableSuggestionRunID,
              let request = recoverableSuggestionRequest,
              let key = recoverableSuggestionIdempotencyKey,
              scopedSuggestionKey(modelID: request.modelID, reasoningEffort: request.reasoningEffort, planningPath: request.planningPath) == key else {
            recoveryStatus = "The saved checkpoint no longer matches this outline. Check for saved work again."
            return
        }
        suggestionsError = nil
        suggestionsLoading = durabilityCoordinator.resumeFailedSuggestionRun(
            projectID: project.id, lineageID: project.stableLineageID,
            runID: runID, request: request, idempotencyKey: key
        )
        if !suggestionsLoading {
            recoveryStatus = "This checkpoint could not be resumed. Check for saved work again. No new plan was started."
        }
    }

    private func presentSavedSuggestionReview(_ result: OutlineSuggestionResult, scope: [UUID?]) {
        guard !result.suggestions.isEmpty else {
            recoveryStatus = "The saved plan has no sections to review yet. Check for saved work again."
            return
        }
        suggestions = result.suggestions
        suggestionSourceRecipe = result.sourceRecipe
        suggestionBlueprint = result.storyBlueprint
        suggestionPlanningPath = result.planningPath
        suggestionRunID = result.runID
        savedPlanScope = scope
        guard reviewOutline != nil else {
            recoveryStatus = "The saved plan was found, but this device could not load its outline. Close and reopen the project, then try again."
            return
        }
        guard outlineSheet == nil else { return }
        outlineSheet = .suggestions
    }

    private var reviewOutline: Outline? {
        let explicitOutlineID = savedPlanOutlineID ??
            recoverableSuggestionRequest?.outline_id ??
            suggestionRunMetadataForRecovery()?.request.outline_id

        // A recovered run is bound to the outline recorded in its server
        // request. Never substitute the currently selected outline if that
        // exact identity is unavailable or belongs to another lineage.
        if let explicitOutlineID {
            let fetched: Outline?
            do {
                fetched = try modelContext.fetch(
                    FetchDescriptor<Outline>(
                        predicate: #Predicate { $0.id == explicitOutlineID }
                    )
                ).first
            } catch {
                return nil
            }
            guard let fetched,
                  fetched.project?.stableLineageID == project.stableLineageID else {
                return nil
            }
            return fetched
        }

        if let currentOutline,
           currentOutline.project?.stableLineageID == project.stableLineageID {
            return currentOutline
        }
        return (try? modelContext.fetch(FetchDescriptor<Outline>()))?.first { outline in
            outline.project?.stableLineageID == project.stableLineageID
        }
    }

    private func prepareOutlinePlanning() {
        guard freshGenerationReady else { return }
        if hasCurrentSavedPlan {
            showingStartNewPlanConfirm = true
        } else {
            openFreshOutlineModelPicker()
        }
    }

    private func openFreshOutlineModelPicker() {
        preferredOutlineModelID = OutlineSectionsModelCatalog.migrateLegacyCreativePreferenceIfNeeded(defaults: .standard)
        outlineSheet = .modelPicker
    }

    private func loadSuggestions(modelID: String, reasoningEffort: String? = nil) async {
        // Only deliberate model confirmation gets here; retry/reconnect
        // always reuses the original immutable request and billing identity.
        guard freshGenerationReady else { return }
        guard let recipe = recipeSelection?.selectedRecipe,
              let arc = project.storyArcs.first,
              let templateID = arc.templateID,
              let template = StoryArcTemplate.allTemplates.first(where: { $0.id == templateID }) else {
            suggestionsError = "Choose a recipe and a Story Shape first."
            return
        }
        let scope = savedPlanScopeKey
        let arcID = arc.id
        preparingNewPlan = true
        suggestionsError = nil
        defer { preparingNewPlan = false }
        do {
            // Save the build (and backup on cloud failure) and push the arc's
            // exact beat IDs before requesting any paid work. If this fails,
            // the current paid draft and previous generation are untouched.
            try modelContext.save()
            // Publish the arc first: the outline row created/updated by the
            // snapshot trigger has a foreign key to this server arc UUID.
            _ = try await StoryArcSyncService().syncArc(arc: arc, modelContext: modelContext)
            guard !Task.isCancelled, savedPlanScopeKey == scope, project.storyArcs.first?.id == arcID,
                  !suggestionRunActive, !savingOutlineDeletion, !acceptanceBlocksOutlineChanges else { return }
            let save = await durabilityCoordinator.saveProject(project, context: modelContext)
            guard case .cloudSaved = save else { throw OutlineSuggestionError.storyShapeNotSynced }
            guard !Task.isCancelled, savedPlanScopeKey == scope, project.storyArcs.first?.id == arcID,
                  !suggestionRunActive, !savingOutlineDeletion, !acceptanceBlocksOutlineChanges else { return }
            let material = try AuthoritativeProjectMaterial.resolve(project: project, in: modelContext)
            RecipeReferenceReconciler.reconcile(recipe, material: material, in: modelContext)
            let service = OutlineSuggestionService()
            // Make a draft request before advancing the generation so a
            // recipe integrity error cannot retire the previous paid draft.
            let request = try service.makeRequest(
                recipe: recipe, arc: arc, arcTemplate: template, outline: currentOutline,
                requestedFormat: "novel", existingSections: currentOutline?.sections ?? [],
                material: material, modelID: modelID, reasoningEffort: reasoningEffort,
                planningPath: OutlineSuggestionService.productionPlanningPath
            )
            let generationID = durabilityCoordinator.beginNewSuggestionGeneration(for: project.stableLineageID)
            let fresh = request.forNewGeneration(generationID, syncedStoryArcID: arcID)
            clearSavedPlan()
            suggestionsLoading = true
            durabilityCoordinator.beginSuggestionRun(
                projectID: project.id, lineageID: project.stableLineageID, request: fresh, service: service
            )
        } catch let error as OutlineSuggestionError {
            suggestionsError = error.localizedDescription
        } catch {
            guard !Task.isCancelled, savedPlanScopeKey == scope else { return }
            suggestionsError = "Could not save and sync the recipe and Story Shape. Try again. No credits were charged."
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text("STORY OUTLINE")
                    .font(CathedralTheme.Typography.label(11, weight: .bold))
                    .tracking(1.6)
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Spacer()
                Button {
                    rebuildAfterDelete = false
                    showingDeleteAllConfirm = true
                } label: {
                    Image(systemName: "trash")
                        .font(CathedralTheme.Typography.body(13))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                }
                .accessibilityLabel("Delete All Sections")
                .disabled(sectionsOrder.isEmpty || suggestionRunActive || preparingNewPlan ||
                          savingOutlineDeletion || savedPlanSyncPending || acceptanceBlocksOutlineChanges)
            }
            Text("Make the outline")
                .font(CathedralTheme.Typography.headline(20, weight: .semibold))
            outlinePlanningActions
            if outlineHasSections {
                Button {
                    runAllSections()
                } label: {
                    Label("Write all chapters", systemImage: "play.fill")
                        .font(CathedralTheme.Typography.body(13, weight: .semibold))
                }
                .buttonStyle(.plain)
                .foregroundStyle(CathedralTheme.Colors.accent)
                .disabled(!chapterRunStatusReady || (projectRunStatus?.blocksNewGeneration ?? false) || isGenerationStarting)
            }
            if let run = durabilityCoordinator.activeSuggestionRun(for: project.id) {
                switch run.status {
                case "reconnecting":
                    Text("Reconnecting to the server…")
                        .font(CathedralTheme.Typography.caption(12))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                case "connection_unavailable":
                    Text("Connection unavailable. The server run is preserved; reconnect to reconcile it.")
                        .font(CathedralTheme.Typography.caption(12))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                case "generating", "starting", "pending", "running":
                    VStack(alignment: .leading, spacing: 4) {
                        Text(suggestionRunStatusText(run))
                            .font(CathedralTheme.Typography.caption(12))
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        if let recoveryStatus = suggestionRecoveryStatusText(run) {
                            Text(recoveryStatus)
                                .font(CathedralTheme.Typography.caption(11))
                                .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                        }
                        Text("Generation continues on the server if you close the app.")
                            .font(CathedralTheme.Typography.caption(11))
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                        if let attempt = run.serverAttemptCount, attempt > 0 {
                            Text("Automatic recovery attempt \(attempt) · checkpoints are preserved")
                                .font(CathedralTheme.Typography.caption(11))
                                .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                        }
                        if let completedStages = run.serverCompletedStages,
                           !completedStages.isEmpty || run.serverStage?.hasPrefix("delegated_") == true {
                            suggestionStageProgress(run, completedStages: completedStages)
                        }
                    }
                default:
                    EmptyView()
                }
            }
        }
    }

    @ViewBuilder
    private func suggestionStageProgress(_ run: SuggestionRunMetadata, completedStages: [String]) -> some View {
        let historicalStages = ["creative", "development", "metadata"]
        let fourStages = ["creative", "allocation", "packaging", "expansion"]
        let isFourStage = completedStages.contains("allocation") && !completedStages.contains("development") ||
            completedStages.contains("packaging") ||
            run.serverStage?.hasPrefix("delegated_allocation") == true ||
            run.serverStage?.hasPrefix("delegated_packaging") == true ||
            run.serverStage?.hasPrefix("delegated_expansion") == true
        let isDelegated = isFourStage || run.serverStage?.hasPrefix("delegated_") == true ||
            completedStages.contains(where: historicalStages.contains)
        let stages = isFourStage ? fourStages : isDelegated ? historicalStages : completedStages
        let completed = Set(completedStages)
        let active = delegatedStageKey(for: run.serverStage)
        let recoveringStage = run.serverStage == "delegated_development_recovery" ||
            run.serverStage == "delegated_technical_recovery"
        let accessibilityProgress = stages.map { stage in
            let isRecovering = recoveringStage && active == stage
            let state = isRecovering ? "in progress" : (completed.contains(stage) ? "complete" : (active == stage ? "in progress" : "pending"))
            return "\(suggestionStageShortName(stage)): \(state)"
        }.joined(separator: ", ")
        HStack(spacing: 6) {
            ForEach(stages, id: \.self) { stage in
                let isActive = active == stage
                let isComplete = completed.contains(stage) && !(recoveringStage && isActive)
                Label(suggestionStageShortName(stage), systemImage: isComplete ? "checkmark.circle.fill" : (isActive ? "circle.fill" : "circle"))
                    .font(CathedralTheme.Typography.caption(10))
                    .foregroundStyle(isComplete ? .green : (isActive ? CathedralTheme.Colors.accent : CathedralTheme.Colors.tertiaryText))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(isDelegated ? "Outline progress: \(accessibilityProgress)" : "Completed stages: \(accessibilityProgress)")
    }

    @ViewBuilder
    private var outlinePlanningActions: some View {
        if durabilityCoordinator.activeSuggestionRun(for: project.id)?.status == "connection_unavailable" {
            CathedralPrimaryButton("Reconnect", systemImage: "arrow.clockwise") {
                suggestionsLoading = true
                suggestionsError = nil
                durabilityCoordinator.reconnectSuggestionRun(projectID: project.id, lineageID: project.stableLineageID)
            }
        } else if suggestionRunActive || preparingNewPlan || savingOutlineDeletion {
            ProgressView(preparingNewPlan ? "Saving recipe and Story Shape…" : savingOutlineDeletion ? "Deleting outline…" : "Planning outline…")
        } else if let status = recoveryStatus, !checkingSavedPlan {
            Text(status)
                .font(.footnote)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            Button(savedPlanSyncPending ? "Retry Sync" : "Check Saved Plan") {
                Task { await loadRecoverableSuggestions() }
            }
            .accessibilityIdentifier("retry-outline-plan-recovery")
        } else if checkingSavedPlan || (suggestionsReady && checkedPlanScope != savedPlanScopeKey) {
            ProgressView("Checking for a saved plan…")
        } else if hasCurrentSavedPlan && !savedPlanSyncPending && durabilityCoordinator.acceptRefreshRecoveryProjectIdentity?.lineageID != project.stableLineageID {
            CathedralPrimaryButton("Continue the saved plan", systemImage: "arrow.uturn.backward.circle") {
                continueSavedPlan()
            }
            .accessibilityIdentifier("continue-saved-outline-plan")
            Button("Start a new plan (uses credits)") { prepareOutlinePlanning() }
                .disabled(!freshGenerationReady)
                .accessibilityIdentifier("start-new-outline-plan")
        } else if durabilityCoordinator.acceptRefreshRecoveryProjectIdentity?.lineageID != project.stableLineageID {
            CathedralPrimaryButton("Make the outline", systemImage: "sparkles") { prepareOutlinePlanning() }
                .disabled(!freshGenerationReady)
                .accessibilityIdentifier("make-outline-plan")
        }

        if hasCurrentSavedPlan, !savedPlanSyncPending, let suggestionsFeedback {
            Text(suggestionsFeedback)
                .font(.footnote)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
        }
        if let suggestionsError {
            Text(suggestionsError)
                .font(.footnote)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            if suggestionsError.hasPrefix(OutlineSuggestionError.recipeConflictPrefix) {
                Button("Rebuild with Updated Recipe") {
                    rebuildAfterDelete = true
                    showingDeleteAllConfirm = true
                }
                .disabled(savingOutlineDeletion || suggestionRunActive)
            }
        }
        if localOutlineReady && !suggestionsReady && !hasCurrentSavedPlan {
            Text(recipeSelection?.selectedRecipe == nil
                 ? "Choose a recipe before making an outline."
                 : "Choose a Story Shape before making an outline.")
                .font(.footnote)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
        }
    }

    private func suggestionRunStatusText(_ run: SuggestionRunMetadata) -> String {
        if run.serverStage == "worker_interrupted" || run.serverRecoveryState == "waiting_for_recovery" {
            return "Worker interrupted. Waiting for automatic recovery…"
        }
        switch run.serverStage {
        case "starting": return "Starting outline planning on the server…"
        case "story_material_enrichment", "enrichment_generation", "enrichment_repair_pending": return "Enriching story material…"
        case "story_material_complete", "story_material_ready": return "Story material complete; preparing allocation…"
        case "allocation_generation", "allocation_retry_pending": return "Allocating sections across the Story Arc…"
        case "allocation_complete", "planner_complete": return "Allocation complete; generating outline sections…"
        case "outline_generation", "outline_validating": return "Generating and validating outline sections…"
        case "outline_validated", "obligation_repair_pending", "obligation_repair_generation": return "Outline validated; checking required story obligations…"
        case "expansion_generation", "expansion_checkpoint", "expansion_beat_checkpoint", "expansion_resume": return "Expanding the outline and saving checkpoints…"
        case "delegated_creative": return "Designing the story outline…"
        case "delegated_creative_received": return "Creative outline complete; preparing the next stage…"
        case "delegated_allocation": return "Allocating sections and containers…"
        case "delegated_allocation_received": return "Allocation received; validating novel length…"
        case "delegated_packaging": return "Converting locked allocation into app structure…"
        case "delegated_packaging_received": return "App structure received; preparing section development…"
        case "delegated_development": return "Developing the outline…"
        case "delegated_development_received": return "Development complete; preparing finalization…"
        case "delegated_metadata": return "Finalizing the outline structure…"
        case "delegated_development_recovery": return "Developing missing narrative and length…"
        case "delegated_development_recovery_received": return "Additional development complete; preparing packaging…"
        case "delegated_technical_recovery": return "Packaging the expanded outline…"
        case "delegated_technical_recovery_received": return "Expanded package received; checking coverage…"
        case "delegated_packaged": return "Finalizing the outline…"
        case "reconnecting": return "Reconnecting to the server…"
        case "worker_resumed": return "Continuing outline planning on the server…"
        default:
            if run.serverStage?.hasPrefix("delegated_expansion_") == true {
                return "Developing supporting events in the allocated sections…"
            }
            return "Generating outline suggestions on the server…"
        }
    }

    private func suggestionRecoveryStatusText(_ run: SuggestionRunMetadata) -> String? {
        guard run.serverRecoveryState == "worker_resumed" || run.serverStage == "worker_resumed" else { return nil }
        return "Recovered successfully from the saved checkpoint."
    }

    private func suggestionStageShortName(_ stage: String) -> String {
        switch stage {
        case "creative": return "Creative outline"
        case "development": return "Development"
        case "metadata": return "Finalization"
        case "enrichment": return "Material"
        case "allocation": return "Allocation"
        case "packaging": return "Packaging"
        case "outline": return "Outline"
        case "expansion": return "Development"
        default: return stage.capitalized
        }
    }

    private func delegatedStageKey(for stage: String?) -> String? {
        guard let stage else { return nil }
        if stage.hasPrefix("delegated_creative") { return "creative" }
        if stage.hasPrefix("delegated_allocation") { return "allocation" }
        if stage.hasPrefix("delegated_packaging") { return "packaging" }
        if stage.hasPrefix("delegated_expansion") { return "expansion" }
        if stage.hasPrefix("delegated_development") { return "development" }
        if stage.hasPrefix("delegated_metadata") || stage.hasPrefix("delegated_technical_recovery") { return "metadata" }
        return nil
    }

    @ViewBuilder
    private func sectionRowContent(_ section: OutlineSection) -> some View {
        OutlineSectionRow(
            section: section,
            arcBeatLabel: arcBeatLabel(for: section),
            outputs: outputsBySection[section.id] ?? [],
            onEdit: { editingSection = section },
            onGenerate: {
                if let outline = currentOutline {
                    runOutlineError = nil
                    generationTarget = OutlineGenerationTarget(
                        section: section,
                        outlineID: outline.id,
                        modelID: preferredOutlineModelID
                    )
                    DiagnosticLog.write("tap: outlineID=\(outline.id.uuidString.prefix(8)) sectionID=\(section.id.uuidString.prefix(8))")
                }
            },
            onAccept: { Task { await acceptSection(section) } },
            onTapOutput: { output in generationToView = output },
            isAccepting: acceptingSectionID == section.id,
            publicSharingStatus: publicSharingStatuses[section.id] ?? .notYetChecked
        )
        .listRowBackground(CathedralTheme.Colors.background)
        .listRowSeparator(.hidden)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            // Edit first (non-destructive), Delete last (destructive).
            // Edit sets editingSection, which triggers the existing .sheet(item: $editingSection)
            // modifier to open OutlineSectionEditView. Restores the edit affordance PR #348
            // accidentally obscured by wrapping chapter rows in NavigationLink.
            Button {
                editingSection = section
            } label: {
                Label("Edit", systemImage: "pencil")
            }
            .tint(.indigo)
            Button(role: .destructive) {
                deleteSection(section)
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
    }

    private var sectionsList: some View {
        List {
            DisclosureGroup("SHARING CHECK") {
                Text("StoryDonkey checks sections for content that cannot be shared publicly. This does not restrict what you can write, save, edit, or privately export.")
                    .font(CathedralTheme.Typography.caption(12))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .listRowBackground(CathedralTheme.Colors.background)

            ForEach(sectionsOrder, id: \.id) { section in
                if section.parent == nil {
                    // Chapter row (top-level) -- wrap in NavigationLink to chapter reader.
                    // .buttonStyle(.plain) is required so the List's drag gesture (for
                    // .onMove reorder) can win against the NavigationLink's default
                    // button-style tap handler. Without it, drag-to-reorder is dead.
                    Button {
                        readerSection = section
                    } label: {
                        sectionRowContent(section)
                    }
                    .buttonStyle(.plain)
                } else {
                    // Sub-section row -- current behavior (tap to edit)
                    sectionRowContent(section)
                        .contentShape(Rectangle())
                        .onTapGesture { editingSection = section }
                }
            }
            .onMove(perform: moveSections)
            .onDelete(perform: deleteSections)

        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .frame(minHeight: 220)
    }

    private var emptyState: some View {
        Text("Your chapters will appear here after you make the chapter plan above.")
            .font(CathedralTheme.Typography.body(13))
            .foregroundStyle(CathedralTheme.Colors.secondaryText)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Section mutations

    /// PR-XXX-K: cloud DELETE first per section, then local mirror.
    private func deleteSections(at offsets: IndexSet) {
        let sections = offsets.map { sectionsOrder[$0] }
        Task {
            let deletion = OutlineSectionCloudDeletion()
            var deletedIDs: Set<UUID> = []
            for section in sections {
                do {
                    try await deletion.deleteSection(id: section.id)
                    deletedIDs.insert(section.id)
                } catch {
                    deleteError = error.localizedDescription
                    return
                }
            }
            for section in sections where deletedIDs.contains(section.id) {
                modelContext.delete(section)
            }
            try? modelContext.save()
        }
    }

    /// Delete a section via the swipe action. PR-XXX-K: was local-only —
    /// now does a cloud DELETE first (relying on PR #376's cascade for
    /// section_embeddings), then mirrors to local SwiftData.
    private func deleteSection(_ section: OutlineSection) {
        let id = section.id
        Task {
            do {
                try await OutlineSectionCloudDeletion().deleteSection(id: id)
                modelContext.delete(section)
                try? modelContext.save()
                await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext)
            } catch {
                deleteError = error.localizedDescription
            }
        }
    }

    /// Explicit, destructive rebuild after a recipe change. The bulk server
    /// delete is one transaction; never start a new billable plan until it
    /// succeeds. The backend's recipe-provenance guard remains unchanged.
    private func deleteAllSections(replanAfterDeletion: Bool = false) {
        guard let outline = currentOutline else { return }
        guard !suggestionRunActive, !preparingNewPlan, !savingOutlineDeletion, !savedPlanSyncPending,
              !acceptanceBlocksOutlineChanges, !(projectRunStatus?.blocksNewGeneration ?? false) else {
            deleteError = "Finish the active generation before replacing outline sections."
            return
        }
        savingOutlineDeletion = true
        recoveryLookupID = nil
        checkingSavedPlan = false
        Task {
            defer { savingOutlineDeletion = false }
            do {
                // Fetch independently of the SwiftData relationship cache, which
                // can lag behind a server refresh after Accept All.
                let localSections = try modelContext.fetch(FetchDescriptor<OutlineSection>())
                    .filter { $0.outline?.id == outline.id }
                try await OutlineSectionCloudDeletion().deleteAllSections(outlineID: outline.id)
                // Retire recovery as soon as the cloud delete succeeds, even
                // if the local save below subsequently needs reconciliation.
                durabilityCoordinator.beginNewSuggestionGeneration(for: project.stableLineageID)
                clearSavedPlan()
                suggestionsError = nil
                for section in localSections {
                    modelContext.delete(section)
                }
                try modelContext.save()
                syncSectionsOrder()
                guard sectionsOrder.isEmpty else {
                    deleteError = "Could not finish clearing the old outline. Refresh the project before rebuilding."
                    return
                }
                await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext)
                checkedPlanScope = savedPlanScopeKey
                savingOutlineDeletion = false
                if replanAfterDeletion { prepareOutlinePlanning() }
            } catch {
                deleteError = error.localizedDescription
                savingOutlineDeletion = false
                await loadRecoverableSuggestions()
            }
        }
    }

    private func runAllSections() {
        guard let outline = currentOutline,
              let first = outline.sections.filter({ $0.parent == nil }).sorted(by: { $0.position < $1.position }).first else { return }
        generationTarget = OutlineGenerationTarget(
            section: first,
            outlineID: outline.id,
            initialScope: "from_here",
            modelID: preferredOutlineModelID
        )
        runOutlineError = nil
    }

    private func moveSections(from offsets: IndexSet, to destination: Int) {
        sectionsOrder.move(fromOffsets: offsets, toOffset: destination)
        for (index, section) in sectionsOrder.enumerated() {
            section.position = index
        }
        try? modelContext.save()
    }

    private func arcBeatLabel(for section: OutlineSection) -> String? {
        guard let id = section.storyArcBeatID else { return nil }
        return availableBeats.first { $0.id == id }?.label
    }

    /// Accept an OutlineSection. Planning acceptance is now DECOUPLED from
    /// scene-memory extraction:
    ///
    /// 1. The section is marked "accepted" synchronously and the SwiftData
    ///    save + durability save fire. This must NOT depend on the
    ///    embed-section call succeeding.
    ///
    /// 2. Scene-memory extraction (`embed-section` → LLM extract + embed +
    ///    section_embeddings UPSERT) is fired fire-and-forget only when
    ///    real prose exists — i.e. the section has at least one
    ///    GenerationOutput. A planned section without prose is accepted
    ///    with NO extraction call and NO section_embeddings row.
    ///
    /// 3. If the embed call fails for a generated section, the failure is
    ///    surfaced as `embedError` (non-blocking warning) but the planning
    ///    acceptance is preserved.
    ///
    /// This change does NOT broaden to Accept All — that flow goes through
    /// the `accept-outline-sections` Deno worker, unchanged. Scene-memory
    /// extraction for the Accept All path remains server-owned.
    private func acceptSection(_ section: OutlineSection) async {
        guard acceptingSectionID == nil else { return }
        acceptingSectionID = section.id
        defer { acceptingSectionID = nil }

        // (1) Planning acceptance: synchronous, unconditional on the embed
        // call. A planned section without prose needs no extraction call.
        guard let outlineID = section.outline?.id ?? currentOutline?.id else {
            embedError = "Section has no outline. Refresh the project and try again."
            return
        }
        section.status = "accepted"
        do {
            try modelContext.save()
        } catch {
            embedError = "Could not save section status: \(error.localizedDescription)"
            return
        }
        print("[OutlineSections] accepted: section=\(section.id.uuidString.prefix(8))")
        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }

        // (2) Scene-memory extraction: fire only when real prose exists.
        // Manual sections skip this entirely. Generated sections get a
        // fire-and-forget embed call tagged with the latest output's id
        // so the backend can link section_embeddings to the originating
        // generation.
        let sectionOutputs = outputsBySection[section.id] ?? []
        guard !sectionOutputs.isEmpty else { return }
        let latestOutputID = sectionOutputs.first?.id.uuidString
        publicSharingStatuses[section.id] = .checking
        Task {
            await self.fireSceneMemoryExtraction(
                section: section,
                outlineID: outlineID,
                outputID: latestOutputID,
            )
        }
    }

    /// Fire-and-forget scene-memory extraction for a generated section.
    /// Failures are surfaced as `embedError` (non-blocking) but do NOT
    /// roll back the planning acceptance — status remains "accepted".
    private func fireSceneMemoryExtraction(
        section: OutlineSection,
        outlineID: UUID,
        outputID: String?,
    ) async {
        guard let baseURL = SupabaseConfiguration.projectURL else {
            embedError = "Section accepted; scene memory extract skipped (backend not configured)."
            return
        }
        let embedURL = baseURL
            .appendingPathComponent("functions/v1")
            .appendingPathComponent(SupabaseConfiguration.embedSectionEdgeFunctionPath)
        let service = SectionEmbedService()
        do {
            let response = try await service.embedSection(
                edgeFunctionURL: embedURL,
                projectID: project.id,
                outlineID: outlineID,
                section: section,
                outputID: outputID,
            )
            if let eligible = response.publicSharingEligible {
                publicSharingStatuses[section.id] = eligible ? .eligible : .restricted
            } else {
                publicSharingStatuses[section.id] = .notYetChecked
            }
            print("[OutlineSections] Embed OK: section=\(section.id.uuidString.prefix(8)) dim=\(response.embedding_dim) summary.len=\(response.extracted_summary.count)")
        } catch let error as SectionEmbedError {
            publicSharingStatuses[section.id] = .notYetChecked
            embedError = "Section accepted; scene memory extract failed: \(error.localizedDescription)"
        } catch {
            publicSharingStatuses[section.id] = .notYetChecked
            embedError = "Section accepted; scene memory extract failed: \(error.localizedDescription)"
        }
    }
// MARK: - Day 4 generation wiring

    /// Queue a server-side generation run for the given target and start
    /// polling for status. The server owns the long-running work, so locking
    /// the phone or leaving this view cannot cancel generation.
    /// Called from the KickoffConfirmationSheet's onConfirm.
    ///
    /// The outlineID is captured at Generate-tap time and passed through here.
    /// We intentionally do NOT re-resolve the outline through `section.outline`,
    /// `currentOutline`, or `project.outlines` — those lookups were returning
    /// nil at kickoff time even though the outline existed at tap time.
    @MainActor
    private func resumeRun(_ status: RunOutlineStatus) async {
        do {
            _ = try await runOutlineService.resume(runID: status.run_id)
            let resumed = try await runOutlineService.status(runID: status.run_id)
            durabilityCoordinator.startPolling(
                runID: status.run_id,
                initialStatus: resumed,
                projectLineageID: project.stableLineageID,
                runOutlineService: runOutlineService,
                context: modelContext,
                onSyncCompleted: { [self] context in
                    // Cloud restore may rebind the canonical project object.
                    self.onProjectRefreshed?(self.project.id, self.project.stableLineageID)
                    self.refreshVisibleOutputs()
                    self.recordEyeDebug(context: context)
                }
            )
        } catch {
            durabilityCoordinator.setRunPollingError(error.localizedDescription)
        }
    }

    private func kickoffAndStartPolling(_ target: OutlineGenerationTarget, model: String? = nil, scope: String? = nil) async {
        let section = target.section
        let outlineID = target.outlineID
        DiagnosticLog.write("kickoff: outlineID=\(outlineID.uuidString.prefix(8)) sectionID=\(section.id.uuidString.prefix(8))")
        isKickingOff = true
        isGenerationStarting = true
        defer { isKickingOff = false }
        do {
            // Sync the outline to the cloud before kickoff. The edge function
            // looks up the outline by ID and returns 404 if it doesn't exist yet.
            // Persisted outline edits must reach the cloud before kickoff;
            // the edge function validates the authoritative outline identity.
            DiagnosticLog.write("kickoff: syncing project to cloud")
            try await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext)
            DiagnosticLog.write("kickoff: sync complete")
            let response = try await runOutlineService.kickoff(
                outlineID: outlineID.uuidString,
                startParentSectionID: section.id.uuidString,
                model: model,
                scope: scope
            )
            generationTarget = nil
            runOutlineError = nil
            let initialStatus = RunOutlineStatus(
                run_id: response.run_id,
                status: response.status,
                outline_id: outlineID.uuidString,
                start_parent_section_id: section.id.uuidString,
                model: model,
                sections_done: 0,
                sections_total: response.sections?.count,
                sections_failed: 0,
                current_section: nil,
                sections: response.sections,
                error: response.error,
                credits_reserved: response.credits_reserved,
                credits_actual: response.credits_actual,
                created_at: response.created_at,
                updated_at: response.updated_at,
                completed_at: response.completed_at
            )
            // The server now returns a queued/running response immediately.
            // Keep the terminal branch for backwards compatibility with an
            // older deployed function during rollout.
            if response.status == "completed" || response.status == "failed" {
                // Preserve a terminal kickoff response before reconciliation.
                // The server run ID now has a durable project-scoped status,
                // including its failure message, even if sync finds no outputs.
                durabilityCoordinator.installRunStatus(
                    initialStatus,
                    for: project.stableLineageID
                )
                DiagnosticLog.write("kickoff: run finished during kickoff (\(response.status)); triggering syncAll")
                _ = await DataDurabilityCoordinator.shared.performManualSyncAll(context: modelContext)
                DiagnosticLog.write("kickoff: syncAll complete")
                refreshVisibleOutputs()
                recordEyeDebug(context: modelContext)
                isGenerationStarting = false
                if scope == "from_here" && response.status == "completed" {
                    onGenerationCompleted?()
                }
            } else {
                // Long-running kickoff (multi-section runs that exceed the
                // 180s kickoff timeout, or async backend). Fall back to the
                // coordinator's polling Task.
                durabilityCoordinator.startPolling(
                    runID: response.run_id,
                    initialStatus: initialStatus,
                    projectLineageID: project.stableLineageID,
                    runOutlineService: runOutlineService,
                    context: modelContext,
                    onSyncCompleted: { [self] context in
                        self.onProjectRefreshed?(self.project.id, self.project.stableLineageID)
                        self.refreshVisibleOutputs()
                        self.recordEyeDebug(context: context)
                        self.isGenerationStarting = false
                        if scope == "from_here",
                           self.durabilityCoordinator.activeRunStatus?.status == "completed" {
                            self.onGenerationCompleted?()
                        }
                    }
                )
                // The coordinator now owns the durable active status; switch
                // the workspace banner from "Starting" to progress.
                isGenerationStarting = false
            }
        } catch let error as RunOutlineError {
            if case .resumeAvailable(let runID) = error {
                // The server refused to replace a paid checkpoint. Install
                // that exact run so the Resume Run action becomes available;
                // never turn this recovery path into a fresh kickoff.
                do {
                    let status = try await runOutlineService.status(runID: runID)
                    generationTarget = nil
                    runOutlineError = nil
                    durabilityCoordinator.installRunStatus(
                        status,
                        for: project.stableLineageID
                    )
                } catch {
                    runOutlineError = error.localizedDescription
                }
            } else if case .alreadyRunning(let runID) = error {
                // A retry can discover a durable server run that was started
                // before this view was recreated. Adopt it instead of leaving
                // the user with a dead-end 409 alert.
                do {
                    let status = try await runOutlineService.status(runID: runID)
                    generationTarget = nil
                    runOutlineError = nil
                    durabilityCoordinator.startPolling(
                        runID: runID,
                        initialStatus: status,
                        projectLineageID: project.stableLineageID,
                        runOutlineService: runOutlineService,
                        context: modelContext,
                        onSyncCompleted: { [self] context in
                            self.onProjectRefreshed?(self.project.id, self.project.stableLineageID)
                            self.refreshVisibleOutputs()
                            self.recordEyeDebug(context: context)
                            self.isGenerationStarting = false
                            if scope == "from_here",
                               self.durabilityCoordinator.runStatus(for: project.stableLineageID)?.status == "completed" {
                                self.onGenerationCompleted?()
                            }
                        }
                    )
                    isGenerationStarting = false
                    return
                } catch {
                    isGenerationStarting = false
                    runOutlineError = error.localizedDescription
                    return
                }
            }
            isGenerationStarting = false
            runOutlineError = error.errorDescription
        } catch {
            isGenerationStarting = false
            runOutlineError = error.localizedDescription
        }
    }


}

/// Single section row in the sections list.

///
/// Reads from a SwiftData `@Model` directly so live edits (title, summary,
/// status badge color) reflect immediately. Tap gesture is handled by the
/// parent view's `.onTapGesture` on the row. The sparkles button surfaces
/// the Generate-stub alert.
struct OutlineSectionRow: View {
    @Bindable var section: OutlineSection
    let arcBeatLabel: String?
    var outputs: [GenerationOutput] = []
    var onEdit: (() -> Void)? = nil
    var onGenerate: (() -> Void)? = nil
    var onAccept: (() async -> Void)? = nil
    var onTapOutput: ((GenerationOutput) -> Void)? = nil
    var isAccepting: Bool = false
    var publicSharingStatus: PublicSharingEligibilityStatus = .notYetChecked

    var body: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
            // Row 1: Title (full card width, no position number competing for space).
            // Wraps to 2 lines if needed.
            Text(section.title.isEmpty ? "Untitled section" : section.title)
                .font(CathedralTheme.Typography.body(15, weight: .semibold))
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)

            // Row 2: Status badge + beat label (own row, left-aligned, Spacer pushes
            // any remaining width to the right).
            HStack(spacing: CathedralTheme.Spacing.sm) {
                statusBadge
                if let arcBeatLabel {
                    Label(arcBeatLabel, systemImage: "link")
                        .font(CathedralTheme.Typography.caption(12))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        .lineLimit(1)
                }
                Spacer()
                sharingStatus
            }
            if publicSharingStatus == .restricted {
                Text("This section can’t be shared publicly because the automated safety check identified sexual content involving a minor. This does not affect private writing or export.")
                    .font(CathedralTheme.Typography.caption(11))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Row 3: Summary (full width, 1-2 lines).
            if !section.summary.isEmpty {
                Text(section.summary)
                    .font(CathedralTheme.Typography.body(13))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            // Row 4: Action icons (clean bottom toolbar — NO statusBadge here, no
            // position number, no NavigationLink chevron). Edit is visible without
            // swiping; followed by view-output / accept / generate.
            HStack(spacing: CathedralTheme.Spacing.sm) {
                // Edit first (visible without swiping — PR #353 only added the swipe
                // action, which is not discoverable).
                if let onEdit {
                    Button(action: onEdit) {
                        Label("EDIT", systemImage: "pencil")
                            .font(CathedralTheme.Typography.label(10, weight: .bold))
                            .tracking(1.1)
                            .foregroundStyle(CathedralTheme.Colors.accent)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Edit section")
                }
                if !outputs.isEmpty, let onTapOutput {
                    if outputs.count == 1, let firstOutput = outputs.first {
                        Button {
                            onTapOutput(firstOutput)
                        } label: {
                            HStack(spacing: 2) {
                                latestOutputStatusIcon
                                Label("VIEW", systemImage: "eye")
                                    .font(CathedralTheme.Typography.label(10, weight: .bold))
                                    .tracking(1.1)
                                    .foregroundStyle(.tint)
                            }
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("View output for this section (\(latestOutputStatusLabel))")
                    } else if outputs.count > 1 {
                        Menu {
                            ForEach(outputs.sorted(by: { $0.createdAt > $1.createdAt })) { output in
                                Button {
                                    onTapOutput(output)
                                } label: {
                                    Text(outputMenuLabel(for: output))
                                }
                            }
                        } label: {
                            HStack(spacing: 2) {
                                latestOutputStatusIcon
                                Label("VIEW", systemImage: "eye")
                                    .font(CathedralTheme.Typography.label(10, weight: .bold))
                                    .tracking(1.1)
                                    .foregroundStyle(.tint)
                                Text("\(outputs.count)")
                                    .font(CathedralTheme.Typography.caption(11, weight: .semibold))
                                    .foregroundStyle(.tint)
                            }
                        }
                        .accessibilityLabel("View \(outputs.count) outputs for this section (latest: \(latestOutputStatusLabel))")
                    }
                }
                if let onAccept, section.status != "accepted" {
                    Button {
                        Task { await onAccept() }
                    } label: {
                        if isAccepting {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Label("ACCEPT", systemImage: "checkmark.circle")
                                .font(CathedralTheme.Typography.label(10, weight: .bold))
                                .tracking(1.1)
                                .foregroundStyle(CathedralTheme.Colors.accent)
                        }
                    }
                    .buttonStyle(.borderless)
                    .disabled(isAccepting)
                    .accessibilityLabel("Accept section")
                }
                if let onGenerate {
                    Button(action: onGenerate) {
                        Label("GENERATE", systemImage: "sparkles")
                            .font(CathedralTheme.Typography.label(10, weight: .bold))
                            .tracking(1.1)
                            .foregroundStyle(.tint)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Generate section")
                }
            }
        }
        .padding(.vertical, CathedralTheme.Spacing.md)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CathedralTheme.Colors.separator)
                .frame(height: 1)
        }
    }

    private var statusBadge: some View {
        Text(section.status.uppercased())
            .font(CathedralTheme.Typography.label(10, weight: .bold))
            .tracking(1.1)
            .foregroundStyle(badgeColor)
    }

    @ViewBuilder
    private var sharingStatus: some View {
        switch publicSharingStatus {
        case .notYetChecked:
            EmptyView()
        case .checking:
            Text("CHECKING SHARE")
                .font(CathedralTheme.Typography.label(9, weight: .bold))
                .tracking(0.8)
                .foregroundStyle(CathedralTheme.Colors.tertiaryText)
        case .eligible:
            Text("SHAREABLE")
                .font(CathedralTheme.Typography.label(9, weight: .bold))
                .tracking(0.8)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
        case .restricted:
            Text("SHARING RESTRICTED")
                .font(CathedralTheme.Typography.label(9, weight: .bold))
                .tracking(0.8)
                .foregroundStyle(.orange)
        }
    }

    private var badgeColor: Color {
        switch section.status {
        case "draft":      return .gray
        case "queued":     return .blue
        case "generated":  return .purple
        case "accepted":   return .green
        default:           return .gray
        }
    }

    /// Most recent output for this section (driven by the parent `\@Query`'s
    /// `sort: \\GenerationOutput.createdAt, order: .reverse`).
    private var latestOutput: GenerationOutput? { outputs.first }

    /// Latest output's `GenerationStatus`, or nil if the section has no outputs
    /// or the persisted status string doesn't decode (older migration rows).
    private var latestOutputStatus: GenerationStatus? {
        latestOutput.flatMap { GenerationStatus(rawValue: $0.status) }
    }

    /// SF Symbol + color for the latest output's status. Rendered beside the eye
    /// in both the single-output Button and multi-output Menu, so the user sees
    /// "in-flight / failed / complete" at a glance without tapping.
    @ViewBuilder
    private var latestOutputStatusIcon: some View {
        if let status = latestOutputStatus {
            switch status {
            case .complete:
                Image(systemName: "checkmark.circle.fill")
                    .font(CathedralTheme.Typography.body(13, weight: .semibold))
                    .foregroundStyle(.green)
            case .generating:
                Image(systemName: "clock.arrow.circlepath")
                    .font(CathedralTheme.Typography.body(13, weight: .semibold))
                    .foregroundStyle(.blue)
            case .failed:
                Image(systemName: "xmark.octagon.fill")
                    .font(CathedralTheme.Typography.body(13, weight: .semibold))
                    .foregroundStyle(.red)
            case .draft:
                Image(systemName: "circle.dashed")
                    .font(CathedralTheme.Typography.body(13, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
        }
    }

    /// User-facing string for accessibility (`"complete"`, `"generating"`, etc).
    /// Returns `""` when there is no latest output so VoiceOver reads no extra
    /// sentence instead of a confusing "unknown".
    private var latestOutputStatusLabel: String {
        latestOutputStatus?.displayName ?? ""
    }

    /// Single-line label for the multi-output `Menu`: title (if present) + abbreviated date.
    /// Empty titles fall back to a date-only label so the menu is never just a list of UUIDs.
    private func outputMenuLabel(for output: GenerationOutput) -> String {
        let date = output.createdAt.formatted(date: .abbreviated, time: .shortened)
        if output.title.isEmpty {
            return "Output from \(date)"
        }
        return "\(output.title) — \(date)"
    }
}


// MARK: - Fresh outline model selection

struct OutlinePlanningModelSheet: View {
    let rememberedModelID: String
    let rememberedReasoningEffort: String
    let onConfirm: (String, String?) async -> Void
    let onCancel: () -> Void

    private let generationModelService: any GenerationModelServiceProtocol = BackendGenerationModelService()
    @State private var generationModels: [GenerationModelOption] = []
    // Keep the picker selection concrete across async catalog loading. The
    // request boundary must never receive an implicit optional fallback.
    @State private var selectedModelID = OutlineSectionsModelCatalog.defaultID
    @State private var selectedReasoningEffort: String?
    @State private var loadError: String?
    @State private var isLoading = true
    @State private var isRefreshing = false
    @State private var catalogStatus: String?
    @State private var xaiStatus: String?
    @State private var xaiCorrelationID: String?
    @State private var requestGeneration = 0
    @State private var isStarting = false
    @State private var hasUserSelectedModel = false

    private var pickerOptions: [OutlineSectionsModelCatalog.Option] {
        OutlineSectionsModelCatalog.options(catalogModels: generationModels)
            .filter { !$0.id.hasPrefix("gpt-5.4") }
    }

    private var selectedOption: OutlineSectionsModelCatalog.Option? {
        pickerOptions.first(where: { $0.id == selectedModelID })
    }

    private var catalogIsUsable: Bool {
        !isLoading && !isRefreshing && (catalogStatus == "complete" || catalogStatus == "partial")
    }

    private var catalogMessage: String? {
        guard let status = xaiStatus, status != "success" else { return nil }
        switch status {
        case "missing_credential": return "Grok is unavailable because the xAI credential is not configured."
        case "authentication_failed": return "Grok authentication failed. Refresh after the server credential is corrected."
        case "permission_denied": return "The configured xAI credential cannot access Grok."
        case "rate_limited": return "Grok discovery is temporarily rate-limited. Try again shortly."
        case "endpoint_not_found": return "The xAI discovery endpoint is unavailable."
        default:
            if let xaiCorrelationID {
                return "Grok availability could not be verified (reference \(xaiCorrelationID)). Try refreshing."
            }
            return "Grok availability could not be verified. Try refreshing."
        }
    }

    private var reasoningEfforts: [String] {
        return selectedOption?.catalogModel?.reasoningEfforts
            ?? (OutlineSectionsModelCatalog.supportsReasoning(for: selectedModelID)
                ? OutlineSectionsModelCatalog.reasoningEfforts
                : [])
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.base) {
            Text("Choose creative outline model")
                .font(CathedralTheme.Typography.headline(20, weight: .semibold))
            Text(OutlineSectionsModelCatalog.freshPipelineDescription)
                .font(CathedralTheme.Typography.body(14))
                .foregroundStyle(CathedralTheme.Colors.secondaryText)

            if isLoading {
                ProgressView("Loading available models…")
            } else if let loadError {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
                    Text(loadError)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                    Button("Refresh model availability") { Task { await loadModels() } }
                        .buttonStyle(.bordered)
                }
            } else if pickerOptions.isEmpty {
                Text("No approved outline model is currently available. Try again after the server catalog refreshes.")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                if !rememberedModelID.isEmpty {
                    Text("Saved model \(rememberedModelID) was preserved and will not be replaced automatically.")
                        .font(CathedralTheme.Typography.caption())
                    Button("Refresh model availability") { Task { await loadModels() } }
                        .buttonStyle(.bordered)
                }
            } else {
                Picker("Model", selection: selectionBinding) {
                    ForEach(pickerOptions) { option in
                        Text("\(option.displayName) · \(option.tier)").tag(option.id)
                    }
                }
                .pickerStyle(.menu)

                if let catalogMessage {
                    Text(catalogMessage)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                }
                if selectedOption?.isAvailable != true {
                    Text("Saved model \(selectedModelID) is temporarily unavailable. Refresh or choose another model; it will not be replaced automatically.")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                    Button("Refresh model availability") { Task { await loadModels() } }
                        .buttonStyle(.bordered)
                }

                if reasoningEfforts.count > 1 {
                    Picker("Reasoning", selection: $selectedReasoningEffort) {
                        ForEach(reasoningEfforts, id: \.self) { effort in
                            Text(effort.capitalized).tag(Optional(effort))
                        }
                    }
                    .pickerStyle(.segmented)
                }
            }

            HStack {
                Button("Cancel", role: .cancel) { onCancel() }
                    .buttonStyle(.bordered)
                Spacer()
                Button {
                    guard catalogIsUsable, selectedOption?.isAvailable == true else { return }
                    isStarting = true
                    Task {
                        await onConfirm(selectedModelID, selectedReasoningEffort)
                        isStarting = false
                    }
                } label: {
                    if isStarting {
                        ProgressView()
                    } else {
                        Text("Continue with \(selectedOption?.displayName ?? "selected model")")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!catalogIsUsable || isStarting || selectedOption?.isAvailable != true)
            }
        }
        .padding(CathedralTheme.Spacing.lg)
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .task { await loadModels() }
    }

    private var selectionBinding: Binding<String> {
        Binding(
            get: { selectedModelID },
            set: { newModelID in
                hasUserSelectedModel = true
                selectedModelID = newModelID
                DiagnosticLog.write("outline-picker-selection modelID=\(newModelID)")
                updateReasoning(for: newModelID, explicitSelection: true)
            }
        )
    }

    private func updateReasoning(for modelID: String, explicitSelection _: Bool = false) {
        let catalogModel = OutlineSectionsModelCatalog.options(catalogModels: generationModels)
            .first(where: { $0.id == modelID })?.catalogModel
        let supported = catalogModel?.reasoningEfforts
            ?? (OutlineSectionsModelCatalog.supportsReasoning(for: modelID) ? OutlineSectionsModelCatalog.reasoningEfforts : [])
        selectedReasoningEffort = GenerationModelSelectionPolicy.resolvedReasoningEffort(
            explicit: selectedReasoningEffort,
            remembered: rememberedReasoningEffort,
            catalogDefault: catalogModel?.defaultReasoningEffort,
            supported: supported
        )
    }

    @MainActor
    private func loadModels() async {
        guard !isRefreshing else { return }
        requestGeneration += 1
        let generation = requestGeneration
        isRefreshing = true
        isLoading = true
        loadError = nil
        generationModels = []
        do {
            let catalog = try await generationModelService.fetchCatalog()
            guard generation == requestGeneration else { return }
            generationModels = catalog.models
            catalogStatus = catalog.status
            xaiStatus = catalog.xaiStatus
            xaiCorrelationID = catalog.xaiCorrelationID
            // An explicit remembered choice is an identity contract. Keep it
            // even when the provider is temporarily absent; the Continue
            // guard below prevents a paid request until it is verified.
            if !hasUserSelectedModel {
                selectedModelID = rememberedModelID.isEmpty || rememberedModelID.hasPrefix("gpt-5.4")
                    ? OutlineSectionsModelCatalog.defaultID : rememberedModelID
            }
            updateReasoning(for: selectedModelID)
        } catch {
            guard generation == requestGeneration else { return }
            generationModels = []
            catalogStatus = "failed"
            loadError = error.localizedDescription
        }
        if generation == requestGeneration {
            isLoading = false
            isRefreshing = false
        }
    }
}

// MARK: - Day 4 UI: kickoff confirmation sheet + progress banner

/// Bottom sheet shown before kicking off a generation run. Lets the user
/// confirm the cost + time estimate before starting.
struct KickoffConfirmationSheet: View {
    let project: StoryProject
    let section: OutlineSection
    let outlineID: UUID
    let initialScope: String?
    let modelID: String?
    let isStarting: Bool
    let runOutlineError: String?
    let onConfirm: (String?, String?) async -> Void
    let onCancel: () -> Void

    private let generationModelService: any GenerationModelServiceProtocol = BackendGenerationModelService()
    private let runOutlineService = RunOutlineService()

    @State private var generationModels: [GenerationModelOption] = []
    @State private var selectedModelId: String?
    @State private var runEstimate: RunOutlineCostEstimate?
    @State private var isEstimating = false
    @State private var selectedScope: String
    @State private var estimateError: String?
    @State private var hasLoadedModels = false
    @State private var catalogStatus: String?
    @State private var catalogFailure: String?
    @AppStorage(OutlineSectionsModelCatalog.preferenceKey) private var rememberedModelID = OutlineSectionsModelCatalog.defaultID

    // Coherence v2 (2026-08-20): pre-gen coherence check REMOVED.
    // The check is now user-initiated via the "Check for inconsistencies"
    // button on the section output detail view (see CoherenceCheckService).

    /// Beat picker source — current arc's beats (empty if no arc picked yet).
    /// Mirror of OutlineSectionsRegionView.availableBeats. Defined locally
    /// here because Swift struct-scope doesn't reach across view boundaries:
    /// KickoffConfirmationSheet can't see a private computed property on
    /// the parent view, even though both hold the same `project` reference.
    /// Per PR #352's lesson + the pre-PR survey protocol (kevbot-brain #227).
    private var availableBeats: [StoryArcBeat] {
        guard let arc = project.storyArcs.first else { return [] }
        return arc.beats.sorted(by: { $0.position < $1.position })
    }

    private var selectedModel: OutlineSectionsModelCatalog.Option? {
        pickerOptions.first(where: { $0.id == selectedModelId })
    }

    private var pickerOptions: [OutlineSectionsModelCatalog.Option] {
        var options = OutlineSectionsModelCatalog.options(catalogModels: generationModels)
        if let selectedModelId, !selectedModelId.isEmpty, !options.contains(where: { $0.id == selectedModelId }) {
            options.insert(
                .init(
                    id: selectedModelId,
                    tier: "Saved",
                    displayName: selectedModelId,
                    description: "This saved model is not present in the current approved catalog.",
                    catalogModel: nil
                ),
                at: 0
            )
        }
        return options
    }

    /// Mirrors run-outline's section walker so the confirmation sheet estimates
    /// the same ordered set that the backend will execute.
    private var sectionsForSelectedScope: [OutlineSection] {
        let allSections = project.outlines.first?.sections.sorted(by: { $0.position < $1.position }) ?? []
        switch selectedScope {
        case "from_here":
            return allSections.filter { $0.position >= section.position }
        case "chapter":
            var chapter = section
            while let parent = chapter.parent {
                chapter = parent
            }
            let chapterID = chapter.id
            var descendantIDs: Set<UUID> = [chapterID]
            var added = true
            while added {
                added = false
                for candidate in allSections where !descendantIDs.contains(candidate.id) {
                    if let parent = candidate.parent, descendantIDs.contains(parent.id) {
                        descendantIDs.insert(candidate.id)
                        added = true
                    }
                }
            }
            return allSections.filter { descendantIDs.contains($0.id) }
        default:
            return [section]
        }
    }

    private var canStart: Bool {
        // The whole-run estimate is informational. Per-call backend preflight
        // remains authoritative, so a low current balance must not disable Start.
        !isStarting && hasLoadedModels && !isEstimating &&
            (catalogStatus == "complete" || catalogStatus == "partial") &&
            selectedModel?.isAvailable == true
    }

    var body: some View {
        VStack(spacing: CathedralTheme.Spacing.base) {
            Image(systemName: "sparkles")
                .font(.system(size: 44))
                .foregroundStyle(.tint)
                .padding(.top, CathedralTheme.Spacing.sm)
            Text(selectedScope == "single" ? "Generate Section" : "Generate \(sectionsForSelectedScope.count) Sections")
                .font(CathedralTheme.Typography.headline(20, weight: .semibold))
            Text(scopeDescription)
                .font(CathedralTheme.Typography.body(15))
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                .multilineTextAlignment(.center)
                .padding(.horizontal, CathedralTheme.Spacing.base)
            modelPicker
                .padding(.top, CathedralTheme.Spacing.sm)
            scopePicker
                .padding(.top, CathedralTheme.Spacing.xs)
            estimateRow
                .padding(.top, CathedralTheme.Spacing.xs)
            if let error = runOutlineError {
                Text(error)
                    .font(CathedralTheme.Typography.body(13))
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, CathedralTheme.Spacing.base)
            }
            HStack(spacing: CathedralTheme.Spacing.md) {
                Button("Cancel", role: .cancel) {
                    onCancel()
                }
                .buttonStyle(.bordered)
                .disabled(isStarting)
                Button {
                    guard selectedModel?.isAvailable == true, let selectedModelId else { return }
                    rememberedModelID = selectedModelId
                    Task { await onConfirm(selectedModelId, selectedScope) }
                } label: {
                    if isStarting {
                        ProgressView()
                    } else {
                        Text("Start")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!canStart || selectedModel?.isAvailable != true)
            }
            .padding(.top, CathedralTheme.Spacing.md)
        }
        .padding(CathedralTheme.Spacing.lg)
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .task {
            await loadModelsAndEstimate()
        }
        .onChange(of: selectedModelId) { _, _ in
            guard hasLoadedModels else { return }
            Task { await refreshEstimate() }
        }
        .onChange(of: selectedScope) { _, _ in
            guard hasLoadedModels else { return }
            Task { await refreshEstimate() }
        }
    }

    // MARK: - Model picker + estimate (mirrors ProjectDetailView's picker/creditEstimateRow)

    @ViewBuilder
    private var modelPicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("MODEL".uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .semibold))
                .tracking(1.5)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            if generationModels.isEmpty && !hasLoadedModels {
                Text("Loading models…")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            } else if generationModels.isEmpty {
                Text("Could not verify an available approved model. Try again before starting.")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                Button("Refresh model availability") {
                    Task { await loadModelsAndEstimate() }
                }
                .buttonStyle(.bordered)
            } else {
                Picker("Model", selection: $selectedModelId) {
                    ForEach(pickerOptions) { option in
                        Text("\(option.displayName) · \(option.tier)").tag(Optional(option.id))
                    }
                }
                .pickerStyle(.menu)
                if let selectedModel {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(selectedModel.description)
                        Text(selectedModel.costDescription)
                            .fontWeight(.medium)
                        if !selectedModel.isAvailable {
                            Text("Unavailable — no fallback will be used.")
                                .foregroundStyle(CathedralTheme.Colors.destructive)
                        }
                    }
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(selectedModel.isAvailable ? CathedralTheme.Colors.secondaryText : CathedralTheme.Colors.destructive)
                }
                if let catalogFailure {
                    Text(catalogFailure)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var estimateRow: some View {
        if isEstimating {
            HStack(spacing: CathedralTheme.Spacing.xs) {
                ProgressView().scaleEffect(0.7)
                Text("Estimating cost…")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else if let err = estimateError {
            HStack(alignment: .top, spacing: CathedralTheme.Spacing.sm) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                Text(err)
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else if let estimate = runEstimate {
            HStack(spacing: CathedralTheme.Spacing.xs) {
                Image(systemName: "bolt.circle")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Text("Maximum estimated cost: \(formatRunCredits(estimate.estimatedCredits)) credits · \(formatRunCredits(estimate.availableCredits)) available")
                    .font(CathedralTheme.Typography.label(11, weight: .regular))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    init(
        project: StoryProject,
        section: OutlineSection,
        outlineID: UUID,
        initialScope: String? = nil,
        modelID: String? = nil,
        isStarting: Bool,
        runOutlineError: String?,
        onConfirm: @escaping (String?, String?) async -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.project = project
        self.section = section
        self.outlineID = outlineID
        self.initialScope = initialScope
        self.modelID = modelID
        self.isStarting = isStarting
        self.runOutlineError = runOutlineError
        self.onConfirm = onConfirm
        self.onCancel = onCancel
        self._generationModels = State(initialValue: [])
        self._selectedScope = State(initialValue: initialScope ?? (section.parent == nil ? "chapter" : "single"))
        // Preserve an explicit identity even when it is not in the known local
        // catalog. The server remains the authority; the UI must not silently
        // reinterpret it as Luna.
        let initialModel = GenerationModelSelectionPolicy.preserveExplicitID(
            modelID,
            rememberedID: UserDefaults.standard.string(
                forKey: OutlineSectionsModelCatalog.preferenceKey
            ) ?? OutlineSectionsModelCatalog.defaultID,
            defaultID: OutlineSectionsModelCatalog.defaultID
        )
        self._selectedModelId = State(initialValue: initialModel)
        self._runEstimate = State(initialValue: nil)
        self._isEstimating = State(initialValue: false)
        self._estimateError = State(initialValue: nil)
    }

    private var scopeDescription: String {
        switch selectedScope {
        case "from_here":
            return "Starts with '\(section.title.isEmpty ? "Untitled section" : section.title)' and queues the remaining sections in outline order."
        case "chapter":
            return "Queues this chapter's sections in outline order."
        default:
            return "Runs only '\(section.title.isEmpty ? "Untitled section" : section.title)'."
        }
    }

    /// Scope picker UI. Three modes: single (just this section), chapter (this chapter + all
    /// descendants), from_here (this section + all subsequent sections in outline order).
    private var scopePicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("Run scope")
                .font(CathedralTheme.Typography.caption(13, weight: .semibold))
            Picker("Scope", selection: $selectedScope) {
                Text("This section").tag("single")
                Text("This chapter").tag("chapter")
                Text("From here").tag("from_here")
            }
            .pickerStyle(.segmented)
        }
    }

    @MainActor
    private func loadModelsAndEstimate() async {
        guard !isEstimating else { return }
        hasLoadedModels = false
        catalogStatus = nil
        catalogFailure = nil
        generationModels = []
        do {
            let catalog = try await generationModelService.fetchCatalog()
            generationModels = catalog.models
            catalogStatus = catalog.status
            if catalog.status == "failed" {
                catalogFailure = "The model catalog could not be verified. Retry before starting."
            } else if let xaiStatus = catalog.xaiStatus, xaiStatus != "success" {
                catalogFailure = "Grok status: \(xaiStatus.replacingOccurrences(of: "_", with: " ")). OpenAI remains available."
            }
            if modelID == nil {
                selectedModelId = rememberedModelID
            }
        } catch {
            generationModels = []
            catalogStatus = "failed"
            estimateError = "Could not verify model availability: \(error.localizedDescription)"
        }
        // Guard the initial state assignment above from triggering a second
        // estimate through selectedModelId's onChange handler.
        await refreshEstimate()
        hasLoadedModels = true
    }

    @MainActor
    private func refreshEstimate() async {
        isEstimating = true
        estimateError = nil
        runEstimate = nil
        defer { isEstimating = false }

        guard selectedModel?.isAvailable == true, let selectedModelId else {
            estimateError = "The selected model is unavailable. Choose an available model; no fallback will be used."
            return
        }
        do {
            // The server walks the same scope and runs the same combined
            // estimate used by durable Run All credit reservation. Do not
            // reconstruct generation, extraction, embedding, or retry pricing
            // in Swift.
            runEstimate = try await runOutlineService.estimate(
                outlineID: outlineID.uuidString,
                startParentSectionID: section.id.uuidString,
                model: selectedModelId,
                scope: selectedScope
            )
        } catch {
            estimateError = error.localizedDescription
        }
    }

}

/// Project-scoped progress for the active durable Accept All job. Terminal
/// states are intentionally handled by the coordinator's reconciliation/error
/// lifecycle and are not rendered here.
struct AcceptRunBanner: View {
    let run: DataDurabilityCoordinator.AcceptRunMetadata

    var body: some View {
        HStack(spacing: CathedralTheme.Spacing.md) {
            ProgressView()
                .controlSize(.small)
            VStack(alignment: .leading, spacing: 2) {
                Text("Accepting suggested sections")
                    .font(CathedralTheme.Typography.body(14, weight: .semibold))
                Text("\(run.sectionsDone)/\(max(run.sectionsTotal, 1)) sections accepted")
                    .font(CathedralTheme.Typography.caption(12))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            }
            Spacer()
        }
        .padding(CathedralTheme.Spacing.md)
        .background(CathedralTheme.Colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Accepting suggested sections, \(run.sectionsDone) of \(max(run.sectionsTotal, 1)) accepted")
    }
}

/// Immediate feedback while the app syncs and queues the durable run.
/// The server-backed ActiveRunBanner replaces this as soon as kickoff returns.
struct GenerationStartingBanner: View {
    var body: some View {
        HStack(spacing: CathedralTheme.Spacing.md) {
            ProgressView()
                .controlSize(.small)
            VStack(alignment: .leading, spacing: 2) {
                Text("Starting generation")
                    .font(CathedralTheme.Typography.body(14, weight: .semibold))
                Text("Preparing the run…")
                    .font(CathedralTheme.Typography.caption(12))
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            }
            Spacer()
        }
        .padding(CathedralTheme.Spacing.md)
        .background(CathedralTheme.Colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

/// Progress banner shown at the top of the OutlineSectionsRegionView while
/// a generation run is active. Updates from `activeRunStatus` (polled every
/// 3 seconds while running).
struct ActiveRunBanner: View {
    static let completionDismissDelayNanoseconds: UInt64 = 8_000_000_000

    let status: RunOutlineStatus
    var pollingError: String? = nil
    var onResume: (() async -> Void)? = nil
    var onNavigate: (() -> Void)? = nil
    @ObservedObject private var durabilityCoordinator: DataDurabilityCoordinator = .shared

    var body: some View {
        Group {
            if Self.shouldShowBanner(
                status: status.status,
                runID: status.run_id,
                dismissedRunID: durabilityCoordinator.isCompletedRunDismissed(status.run_id)
                    ? status.run_id
                    : nil
            ) {
                bannerContent
            }
        }
        .task(id: "\(status.run_id):\(status.status)") {
            guard isCompleted else { return }
            do {
                try await Task.sleep(nanoseconds: Self.completionDismissDelayNanoseconds)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            durabilityCoordinator.dismissCompletedRun(status.run_id)
        }
    }

    @ViewBuilder
    private var bannerContent: some View {
        HStack(spacing: CathedralTheme.Spacing.md) {
            HStack(spacing: CathedralTheme.Spacing.md) {
                if isRunning {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: isCompleted
                        ? "checkmark.circle.fill"
                        : isPaused
                        ? "pause.circle.fill"
                        : "exclamationmark.circle.fill")
                        .foregroundStyle(isCompleted ? Color.green : isPaused ? CathedralTheme.Colors.accent : Color.red)
                        .font(.title3)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(CathedralTheme.Typography.body(14, weight: .semibold))
                    Text(subtitle)
                        .font(CathedralTheme.Typography.caption(12))
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture { onNavigate?() }
            Spacer()
            if status.isResumable, let onResume {
                Button("Resume Run") {
                    Task { await onResume() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
        }
        .padding(CathedralTheme.Spacing.md)
        .background(CathedralTheme.Colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay {
            RoundedRectangle(cornerRadius: 8)
                .stroke(isCompleted ? Color.green.opacity(0.3) : isFailed ? Color.red.opacity(0.3) : Color.clear, lineWidth: 1)
        }
    }

    static func shouldShowBanner(status: String, runID: String, dismissedRunID: String?) -> Bool {
        status != "completed" || dismissedRunID != runID
    }

    private var isRunning: Bool {
        status.status == "running" || status.status == "queued"
    }

    private var isCompleted: Bool {
        status.status == "completed"
    }

    private var isPaused: Bool {
        status.isPaused
    }

    private var isFailed: Bool {
        status.status == "failed"
    }

    private var title: String {
        if isCompleted { return "Generation complete" }
        if isPaused { return "Generation paused" }
        if isFailed { return "Generation failed" }
        if let current = status.current_section {
            return "Generating '\(current.title)'"
        }
        let done = status.sections_done ?? 0
        let total = status.sections_total ?? 0
        // The backend briefly remains `running` while it finalizes the run
        // after the last section is durably marked complete. Do not render an
        // impossible "N+1 of N" progress state during that transition.
        if total > 0, done >= total { return "Finalizing generation" }
        return "Generating section \(done + 1) of \(total)"
    }

    private var subtitle: String {
        let done = status.sections_done ?? 0
        let total = status.sections_total ?? 0
        let spend = status.actualCreditsText
        if isPaused {
            let reason = status.isPausedForInsufficientCredits
                ? "More credits needed"
                : "Paused after a temporary timeout"
            return "\(done) of \(total) sections · \(spend) credits used · \(reason)"
        }
        if isCompleted { return "\(done) sections generated · Final cost: \(spend) credits" }
        if isFailed {
            let message = status.userFacingError ?? "Generation failed. Please try again."
            return spend == "0.00" ? message : "\(message) · \(spend) credits used"
        }
        if isRunning, let pollingError { return pollingError }
        if let current = status.current_section {
            return "\(done) of \(total) sections · \(spend) credits used · Current: \(current.title)"
        }
        return "\(done) of \(total) sections · \(spend) credits used"
    }
}
