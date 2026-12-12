import SwiftUI
import SwiftData

// MARK: - OutputListFilter

enum OutputListFilter: String, CaseIterable {
    case all       = "All"
    case favorites = "Favorites"
    case shared    = "Shared"
}

/// Top-level segmentation for the ProjectDetailView editor.
/// An @AppStorage flag (`cathedralos.firstGenerateCompleted`) gates the
/// Advanced toggle that reveals every section in a single flat list.
enum StoryEditorMode: String, CaseIterable, Identifiable {
    case story
    case build
    case cast
    case themes
    case recipe
    // outline = novel-building Story Arc + Outline Sections (Phase 0/1,
    // see docs/novel-building.md).
    case outline
    case compile
    case output

    var id: String { rawValue }

    var title: String {
        switch self {
        case .story: return "Story"
        case .build: return "Build"
        case .cast: return "Cast"
        case .themes: return "Themes"
        case .recipe: return "Recipe"
        case .outline: return "Outline"
        case .output: return "Output"
        case .compile: return "Write"
        }
    }

    /// SF Symbol name for the segmented picker. Icons-only display fits all
    /// 7 tabs without truncation at iPhone widths (PR #302 follow-up to
    /// PR #301's Recipe tab expansion).
    var icon: String {
        switch self {
        case .story: return "text.book.closed"
        case .build: return "square.stack.3d.up"
        case .cast: return "person.2"
        case .themes: return "sparkles"
        case .recipe: return "list.bullet.rectangle"
        case .outline: return "list.number"
        case .compile: return "wand.and.stars"
        case .output: return "doc.text"
        }
    }
}

struct OutlineGenerationLaunch: Identifiable {
    let id = UUID()
    let sectionID: UUID
    let scope: String
    let modelID: String?
}

private enum BuildStep: String {
    case recipe
    case shape
    case outline
}

private enum StoryStep: String {
    case idea
    case audience
    case world
    case people
}

private enum WriteStep: String {
    case all
    case bySection
}

private enum ReadStep: String {
    case ereader
    case bySection
}

/// Shared completion behavior for both ProjectDetailView resume paths. Keeping
/// the canonical-project rebind in one seam prevents the polling-resume and
/// already-running-resume callbacks from drifting apart.
enum ProjectDetailResumeReconciler {
    @MainActor
    static func makeCompletion(
        displayedProject: Binding<StoryProject>,
        context: ModelContext,
        localProjectID: UUID,
        lineageID: UUID?
    ) -> @MainActor (ModelContext) -> Void {
        { _ in
            rebindCanonicalProject(
                displayedProject: displayedProject,
                context: context,
                localProjectID: localProjectID,
                lineageID: lineageID
            )
        }
    }

    @MainActor
    static func rebindCanonicalProject(
        displayedProject: Binding<StoryProject>,
        context: ModelContext,
        localProjectID: UUID,
        lineageID: UUID?
    ) {
        guard let projects = try? context.fetch(FetchDescriptor<StoryProject>()) else { return }

        if let lineageID,
           let canonical = projects.first(where: { $0.stableLineageID == lineageID }) {
            displayedProject.wrappedValue = canonical
            return
        }

        if let local = projects.first(where: { $0.id == localProjectID }) {
            displayedProject.wrappedValue = local
        }
    }
}

struct ProjectDetailView: View {
    @Environment(\.modelContext) private var modelContext
    @Bindable var project: StoryProject

    @State private var showAddCharacter = false
    @State private var characterToEdit: StoryCharacter?
    @State private var showAddSpark = false
    @State private var sparkToEdit: StorySpark?
    @State private var showAddAftertaste = false
    @State private var aftertasteToEdit: Aftertaste?
    @State private var showAddRelationship = false
    @State private var relationshipToEdit: StoryRelationship?
    @State private var showAddThemeQuestion = false
    @State private var showKindleExport = false
    @State private var themeQuestionToEdit: ThemeQuestion?
    @State private var showAddMotif = false
    @State private var motifToEdit: Motif?
    @State private var showAddPromptPack = false
    @State private var packToEdit: PromptPack?
    @State private var generationToView: GenerationOutput?
    @State private var pendingOutlineGeneration: OutlineGenerationLaunch?
    @State private var isRunAllStarting = false
    @State private var outputFilter: OutputListFilter = .all
    @State private var readLatestOutputID: UUID?
    @State private var outputDeletionError: String?
    @State private var showDeleteAllOutputsConfirm = false
    @State private var pendingDeleteAllInputs: [GenerationOutputDeletionInput] = []
    @State private var isDeletingAllOutputs = false
    @State private var expandedBuildStep: BuildStep?
    @State private var expandedStoryStep: StoryStep?
    @State private var expandedWriteStep: WriteStep?
    @State private var expandedReadStep: ReadStep?
    @State private var recipeSelectionRevision = 0

    @AppStorage("cathedralos.storyEditorMode") private var storyEditorModeRaw = StoryEditorMode.story.rawValue
    @AppStorage("cathedralos.storyAdvancedMode") private var advancedMode = false
    @AppStorage("cathedralos.lastOpenedProjectLineageID") private var lastOpenedProjectLineageID = ""

    private var storyEditorMode: StoryEditorMode {
        StoryEditorMode(rawValue: storyEditorModeRaw) ?? .story
    }

    // MARK: - Generation state (owned by Compile tab; moved from RecipeCard)

    @State private var isGenerating = false
    @State private var generationError: String?
    @State private var generationDiagnostics: String?
    @State private var lastGeneratedOutput: GenerationOutput?
    @State private var selectedLengthMode: GenerationLengthMode = .defaultMode
    @State private var selectedContainer: Container = .defaultContainer
    @State private var selectedPOV: POV = .defaultPOV
    @State private var terminalBeat: String = ""
    @State private var generationModels: [GenerationModelOption] = []
    @State private var generationCatalog: GenerationModelCatalog?
    @State private var isLoadingGenerationModels = false
    @State private var generationModelError: String?
    @State private var showChapterConfirm = false
    @State private var selectedBudgetPreset: BudgetPreset = .defaultPreset
    @AppStorage("cathedralos.generation.selectedModelID") private var selectedModelId: String = "gpt-5.6-luna"

    @AppStorage("cathedralos.firstGenerateCompleted") private var firstGenerateCompleted = false

    @State private var costEstimate: GenerationCostEstimate?
    @State private var isEstimating = false
    @State private var estimateError: String?
    @State private var generationRequestGeneration = 0
    @State private var estimateTask: Task<Void, Never>?
    @ObservedObject private var durabilityCoordinator: DataDurabilityCoordinator = .shared
    private let runOutlineService = RunOutlineService()

    /// Replace the view's project reference after targeted restore. Restore
    /// can insert the canonical project when the pre-restore local ID was an
    /// alias, so resolve lineage first and local ID second.
    private var refreshProjectReferenceHandler: ((UUID, UUID?) -> Void) {
        var projectBinding = $project
        let context = modelContext
        let displayedProject = Binding<StoryProject>(
            get: { projectBinding.wrappedValue },
            set: { projectBinding.wrappedValue = $0 }
        )
        return { localProjectID, lineageID in
            ProjectDetailResumeReconciler.rebindCanonicalProject(
                displayedProject: displayedProject,
                context: context,
                localProjectID: localProjectID,
                lineageID: lineageID
            )
        }
    }

    private func markFirstGenerateCompleted() {
        guard !firstGenerateCompleted else { return }
        firstGenerateCompleted = true
    }

    let generationService: GenerationService
    let generationModelService: GenerationModelServiceProtocol
    let usageLimitService: any UsageLimitServiceProtocol
    let authService: any AuthService
    let creditStateService: any CreditStateServiceProtocol
    let outputSyncService: any GenerationOutputSyncServiceProtocol
    let outputDeletionService: any GenerationOutputDeletionServiceProtocol
    let estimateService: any GenerationCostEstimateServiceProtocol

    init(
        project: StoryProject,
        generationService: GenerationService = SupabaseGenerationService(),
        generationModelService: GenerationModelServiceProtocol = BackendGenerationModelService(),
        usageLimitService: any UsageLimitServiceProtocol = LocalUsageLimitService.shared,
        authService: any AuthService = BackendAuthService.shared,
        creditStateService: any CreditStateServiceProtocol = BackendCreditStateService(),
        outputSyncService: any GenerationOutputSyncServiceProtocol = SupabaseGenerationOutputSyncService.shared,
        outputDeletionService: any GenerationOutputDeletionServiceProtocol = GenerationOutputDeletionService.shared,
        estimateService: (any GenerationCostEstimateServiceProtocol)? = nil
    ) {
        self.project = project
        self._readLatestOutputID = State(
            initialValue: UserDefaults.standard.string(forKey: Self.readMarkerKey(for: project))
                .flatMap(UUID.init(uuidString:))
        )
        self.generationService = generationService
        self.generationModelService = generationModelService
        self.usageLimitService = usageLimitService
        self.authService = authService
        self.creditStateService = creditStateService
        self.outputSyncService = outputSyncService
        self.outputDeletionService = outputDeletionService
        self.estimateService = estimateService ?? SupabaseGenerationService()
    }


    var body: some View {
        VStack(spacing: 0) {
            modePicker
            List {
                if let runStatus = projectRunStatus {
                    runAllStatusSection(runStatus)
                }
                if advancedMode {
                    summarySection
                    audienceSection
                    charactersSection
                    settingSection
                    sparksSection
                    aftertastesSection
                    relationshipsSection
                    themeQuestionsSection
                    motifsSection
                    recipesSection
                    OutlineTabView(
                        project: project,
                        generationLaunch: $pendingOutlineGeneration,
                        isGenerationStarting: $isRunAllStarting,
                        onGenerationCompleted: {
                            advancedMode = false
                            storyEditorModeRaw = StoryEditorMode.output.rawValue
                        },
                        onProjectRefreshed: refreshProjectReferenceHandler
                    )
                    generationsSection
                } else {
                    switch storyEditorMode {
                    case .story:
                        storySections
                    case .build:
                        buildSections
                    case .cast:
                        charactersSection
                        relationshipsSection
                    case .themes:
                        sparksSection
                        aftertastesSection
                        themeQuestionsSection
                    case .recipe:
                        recipesSection
                    case .outline:
                        buildSections
                    case .output:
                        readSections
                    case .compile:
                        writeSections
                    }
                }
            }
            .listStyle(.plain)
            .listRowSpacing(CathedralTheme.Spacing.sm)
            .scrollContentBackground(.hidden)
            .safeAreaPadding(.bottom, CathedralTheme.Spacing.xxl + CathedralTheme.Spacing.xl + CathedralTheme.Spacing.base)
        }
        .background(CathedralTheme.Colors.background.ignoresSafeArea())
        // Keep the existing confirmation and kickoff flow alive while the user
        // remains on Novel Workspace instead of switching to Outline.
        .background {
            HiddenOutlineTabView(
                project: project,
                generationLaunch: $pendingOutlineGeneration,
                isGenerationStarting: $isRunAllStarting,
                isVisible: storyEditorMode != .build && storyEditorMode != .outline && !advancedMode,
                onProjectRefreshed: refreshProjectReferenceHandler,
                onGenerationCompleted: handleGenerationCompleted
            )
        }
        .navigationTitle(project.name)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Menu {
                    Button {
                        advancedMode.toggle()
                    } label: {
                        Label(
                            advancedMode ? "Hide all story tools" : "Show all story tools",
                            systemImage: advancedMode ? "rectangle.grid.2x2.fill" : "rectangle.grid.2x2"
                        )
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .foregroundStyle(CathedralTheme.Colors.accent)
                }
            }
        }
        .sheet(isPresented: $showKindleExport) {
            KindleExportView(project: project)
                .tint(CathedralTheme.Colors.accent)
        }
        .tint(CathedralTheme.Colors.accent)
        .task {
            // Home resumes the story the user most recently opened, rather
            // than guessing from whichever project has the newest output.
            lastOpenedProjectLineageID = project.stableLineageID.uuidString
            durabilityCoordinator.resumeAcceptAllIfNeeded(
                context: modelContext,
                onProjectRefreshed: refreshProjectReferenceHandler
            )
            await durabilityCoordinator.reconcilePersistedRunStatusIfNeeded(
                for: project.stableLineageID,
                outlineID: project.outlines.first?.id,
                currentSectionCount: project.outlines.first?.sections.count ?? 0,
                runOutlineService: RunOutlineService()
            )
            var projectBinding = $project
            let displayedProject = Binding<StoryProject>(
                get: { projectBinding.wrappedValue },
                set: { projectBinding.wrappedValue = $0 }
            )
            let resumeCompletion = ProjectDetailResumeReconciler.makeCompletion(
                displayedProject: displayedProject,
                context: modelContext,
                localProjectID: project.id,
                lineageID: project.stableLineageID
            )
            durabilityCoordinator.resumePollingIfNeeded(
                for: project.stableLineageID,
                runOutlineService: RunOutlineService(),
                context: modelContext,
                onSyncCompleted: resumeCompletion
            )
        }
        // Rebind after the existing shared sync completion notification.
        // This covers coordinator-wrapped syncs and direct pullOutputs callers
        // without adding a second, competing notification seam.
        .onReceive(NotificationCenter.default.publisher(for: .cathedralOSGenerationOutputsChanged)) { _ in
            refreshProjectReferenceHandler(project.id, project.stableLineageID)
        }
        .sheet(isPresented: $showAddCharacter) {
            NavigationStack {
                CharacterFormView(project: project, character: nil)
            }
            .tint(CathedralTheme.Colors.accent)
        }
        .navigationDestination(item: $characterToEdit) { c in
            CharacterFormView(project: nil, character: c)
        }
        .sheet(isPresented: $showAddSpark) {
            StorySparkFormView(project: project, spark: nil)
        }
        .sheet(item: $sparkToEdit) { s in
            StorySparkFormView(project: nil, spark: s)
        }
        .sheet(isPresented: $showAddAftertaste) {
            AftertasteFormView(project: project, aftertaste: nil)
        }
        .sheet(item: $aftertasteToEdit) { a in
            AftertasteFormView(project: nil, aftertaste: a)
        }
        .sheet(isPresented: $showAddRelationship) {
            RelationshipFormView(project: project, relationship: nil)
        }
        .sheet(item: $relationshipToEdit) { r in
            RelationshipFormView(project: nil, relationship: r)
        }
        .sheet(isPresented: $showAddThemeQuestion) {
            ThemeQuestionFormView(project: project, themeQuestion: nil)
        }
        .sheet(item: $themeQuestionToEdit) { t in
            ThemeQuestionFormView(project: nil, themeQuestion: t)
        }
        .sheet(isPresented: $showAddMotif) {
            MotifFormView(project: project, motif: nil)
        }
        .sheet(item: $motifToEdit) { m in
            MotifFormView(project: nil, motif: m)
        }
        .sheet(isPresented: $showAddPromptPack) {
            PromptPackBuilderView(project: project, pack: nil)
        }
        .sheet(item: $packToEdit) { p in
            PromptPackBuilderView(project: project, pack: p)
        }
        .navigationDestination(item: $generationToView) { g in
            GenerationOutputDetailView(
                output: g,
                hidePager: true,
                onRead: { markLatestOutputRead(g) }
            )
        }
        .alert("Generate Chapter?", isPresented: $showChapterConfirm) {
            Button("Cancel", role: .cancel) {}
            Button("Generate") {
                guard !isGenerating else { return }
                isGenerating = true
                markFirstGenerateCompleted()
                Task { await triggerGenerationForProject() }
            }
        } message: {
            Text("Chapters are long. Make sure your credit balance can cover the generation.")
        }
        .alert("Delete All Generated Outputs?", isPresented: $showDeleteAllOutputsConfirm) {
            Button("Delete All", role: .destructive) {
                Task { await deleteAllOutputs() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Delete all \(pendingDeleteAllInputs.count) generated outputs from this project on this device and, when present, from the cloud? This cannot be undone.")
        }
        .alert("Output Deletion Failed", isPresented: Binding(
            get: { outputDeletionError != nil },
            set: { if !$0 { outputDeletionError = nil } }
        )) {
            Button("OK", role: .cancel) { outputDeletionError = nil }
        } message: {
            Text(outputDeletionError ?? "The output could not be deleted.")
        }
        .task {
            await loadGenerationModels()
            await performEstimate()
        }
        // Re-estimate when any cost-affecting picker changes. scheduleEstimate()
        // debounces 400ms so rapid picker drags don't flood the backend.
        .onChange(of: selectedModelId) { _, _ in scheduleEstimate() }
        .onChange(of: selectedContainer) { _, _ in scheduleEstimate() }
        .onChange(of: selectedPOV) { _, _ in scheduleEstimate() }
        .onChange(of: selectedLengthMode) { _, _ in scheduleEstimate() }
        .onDisappear {
            Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
        }
    }

    // MARK: - Mode Picker / First-run hint

    private var modePicker: some View {
        HStack(spacing: CathedralTheme.Spacing.xs) {
            workspaceTab("Story", mode: .story)
            workspaceTab("Build", mode: .build)
            workspaceTab("Write", mode: .compile)
            workspaceTab("Read", mode: .output)
        }
        .padding(.horizontal, CathedralTheme.Spacing.base)
        .padding(.top, CathedralTheme.Spacing.xs)
        .padding(.bottom, CathedralTheme.Spacing.md)
    }

    private func workspaceTab(_ title: String, mode: StoryEditorMode) -> some View {
        let isSelected = !advancedMode && storyEditorMode == mode
        return Button {
            advancedMode = false
            storyEditorModeRaw = mode.rawValue
        } label: {
            Text(title.uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .bold))
                .tracking(0.8)
                .foregroundStyle(isSelected ? CathedralTheme.Colors.background : CathedralTheme.Colors.secondaryText)
                .frame(maxWidth: .infinity)
                .frame(height: 40)
                .background(isSelected ? CathedralTheme.Colors.primaryText : CathedralTheme.Colors.surface)
                .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.sm))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var storySections: some View {
        storyStepButton("STORY IDEA", icon: "lightbulb", step: .idea)
        if expandedStoryStep == .idea {
            summarySection
            sparksSection
            themeQuestionsSection
        }

        storyStepButton("STORY AUDIENCE", icon: "person.crop.circle", step: .audience)
        if expandedStoryStep == .audience {
            audienceSection
        }

        storyStepButton("STORY WORLD", icon: "globe.americas", step: .world)
        if expandedStoryStep == .world {
            settingSection
            motifsSection
            aftertastesSection
        }

        storyStepButton("STORY PEOPLE", icon: "person.2", step: .people)
        if expandedStoryStep == .people {
            charactersSection
            relationshipsSection
        }
    }

    private func storyStepButton(_ title: String, icon: String, step: StoryStep) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.2)) {
                expandedStoryStep = expandedStoryStep == step ? nil : step
            }
        } label: {
            collapseStepBlock(icon: icon, title: title, isExpanded: expandedStoryStep == step)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(
            top: CathedralTheme.Spacing.md,
            leading: CathedralTheme.Spacing.base,
            bottom: CathedralTheme.Spacing.xs,
            trailing: CathedralTheme.Spacing.base
        ))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var buildSections: some View {
        buildStepButton("STORY RECIPE", icon: "book.closed", step: .recipe)
        if expandedBuildStep == .recipe {
            buildRecipeOptions
        }

        buildStepButton("STORY SHAPE", icon: "point.topleft.down.curvedto.point.bottomright.up", step: .shape)
        if expandedBuildStep == .shape {
            StoryArcRegionView(project: project, modelContext: modelContext)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }

        buildStepButton("STORY OUTLINE", icon: "list.number", step: .outline)
        if expandedBuildStep == .outline {
            OutlineSectionsRegionView(
                project: project,
                modelContext: modelContext,
                generationLaunch: $pendingOutlineGeneration,
                isGenerationStarting: $isRunAllStarting,
                onGenerationCompleted: {
                    advancedMode = false
                    storyEditorModeRaw = StoryEditorMode.output.rawValue
                },
                onProjectRefreshed: refreshProjectReferenceHandler
            )
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    private func buildStepButton(_ title: String, icon: String, step: BuildStep) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.2)) {
                expandedBuildStep = expandedBuildStep == step ? nil : step
            }
        } label: {
            collapseStepBlock(icon: icon, title: title, isExpanded: expandedBuildStep == step)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(
            top: CathedralTheme.Spacing.xs,
            leading: CathedralTheme.Spacing.base,
            bottom: CathedralTheme.Spacing.xs,
            trailing: CathedralTheme.Spacing.base
        ))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var buildRecipeOptions: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
            Button {
                showAddPromptPack = true
            } label: {
                collapseStepBlock(
                    icon: "plus",
                    title: project.promptPacks.isEmpty ? "ADD A RECIPE" : "ADD ANOTHER RECIPE",
                    isExpanded: false
                )
            }
            .buttonStyle(.plain)

            ForEach(project.promptPacks.sorted { $0.name < $1.name }) { pack in
                RecipeCard(
                    project: project,
                    pack: pack,
                    onEdit: { packToEdit = pack },
                    onDelete: {
                        modelContext.delete(pack)
                        try? modelContext.save()
                        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
                    },
                    showOutputs: false,
                    isSelected: selectedRecipeID == pack.id,
                    onSelect: { selectRecipe(pack) }
                )
            }
        }
        .padding(.horizontal, CathedralTheme.Spacing.base)
        .padding(.vertical, CathedralTheme.Spacing.sm)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var writeSections: some View {
        writeStepButton("WRITE ALL", icon: "play.fill", step: .all)
        if expandedWriteStep == .all {
            compileGenerateCTA
        }

        writeStepButton("WRITE BY SECTION", icon: "list.number", step: .bySection)
        if expandedWriteStep == .bySection {
            writeBySectionContent
        }
    }

    private func writeStepButton(_ title: String, icon: String, step: WriteStep) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.2)) {
                expandedWriteStep = expandedWriteStep == step ? nil : step
            }
        } label: {
            collapseStepBlock(icon: icon, title: title, isExpanded: expandedWriteStep == step)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(
            top: CathedralTheme.Spacing.xs,
            leading: CathedralTheme.Spacing.base,
            bottom: CathedralTheme.Spacing.xs,
            trailing: CathedralTheme.Spacing.base
        ))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var writeBySectionContent: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
            if project.promptPacks.isEmpty {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
                    HStack(spacing: CathedralTheme.Spacing.sm) {
                        Image(systemName: "info.circle")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        Text("Add a recipe to enable generation.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                    CathedralPrimaryButton(
                        "Create first recipe",
                        systemImage: "plus.circle"
                    ) {
                        showAddPromptPack = true
                    }
                }
            } else {
                sectionsToRunSection(showAllAction: false, showIndividualSections: true)
            }
        }
        .padding(.horizontal, CathedralTheme.Spacing.base)
        .padding(.vertical, CathedralTheme.Spacing.sm)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var readSections: some View {
        readStepButton("READ eREADER", icon: "book.closed", step: .ereader)

        readStepButton("READ BY SECTION", icon: "list.number", step: .bySection)
        if expandedReadStep == .bySection {
            generationsSection
        }
    }

    private func readStepButton(_ title: String, icon: String, step: ReadStep) -> some View {
        Button {
            if step == .ereader {
                showKindleExport = true
            } else {
                withAnimation(.easeInOut(duration: 0.2)) {
                    expandedReadStep = expandedReadStep == step ? nil : step
                }
            }
        } label: {
            collapseStepBlock(
                icon: icon,
                title: title,
                isExpanded: step == .bySection && expandedReadStep == step
            )
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(
            top: CathedralTheme.Spacing.xs,
            leading: CathedralTheme.Spacing.base,
            bottom: CathedralTheme.Spacing.xs,
            trailing: CathedralTheme.Spacing.base
        ))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private func collapseStepBlock(icon: String, title: String, isExpanded: Bool) -> some View {
        HStack(spacing: CathedralTheme.Spacing.md) {
            Image(systemName: icon)
                .font(.system(size: 18, weight: .semibold))
                .frame(width: 24)
                .foregroundStyle(CathedralTheme.Colors.primaryText)
            Text(title)
                .font(CathedralTheme.Typography.headline(16, weight: .bold))
                .tracking(0.5)
                .foregroundStyle(CathedralTheme.Colors.primaryText)
            Spacer(minLength: CathedralTheme.Spacing.sm)
            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(CathedralTheme.Colors.primaryText)
        }
        .padding(.horizontal, CathedralTheme.Spacing.base)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 64)
        .background(CathedralTheme.Colors.surface)
        .overlay(
            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                .stroke(CathedralTheme.Colors.border, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
    }

    private var selectedRecipeID: UUID? {
        _ = recipeSelectionRevision
        return RecipeSelectionService().resolve(for: project).selectedRecipe?.id
    }

    private func selectRecipe(_ pack: PromptPack) {
        RecipeSelectionService().setSelectedRecipe(id: pack.id, for: project)
        recipeSelectionRevision += 1
    }

    private var outlineSections: [OutlineSection] {
        project.outlines.flatMap(\.sections)
    }

    @MainActor
    private func resumeRun(_ status: RunOutlineStatus) async {
        do {
            _ = try await runOutlineService.resume(runID: status.run_id)
            let resumed = try await runOutlineService.status(runID: status.run_id)
            var projectBinding = $project
            let displayedProject = Binding<StoryProject>(
                get: { projectBinding.wrappedValue },
                set: { projectBinding.wrappedValue = $0 }
            )
            let resumeCompletion = ProjectDetailResumeReconciler.makeCompletion(
                displayedProject: displayedProject,
                context: modelContext,
                localProjectID: project.id,
                lineageID: project.stableLineageID
            )
            durabilityCoordinator.startPolling(
                runID: status.run_id,
                initialStatus: resumed,
                projectLineageID: project.stableLineageID,
                runOutlineService: runOutlineService,
                context: modelContext,
                onSyncCompleted: resumeCompletion
            )
        } catch {
            durabilityCoordinator.setRunPollingError(error.localizedDescription)
        }
    }

    private func handleGenerationCompleted() {
        advancedMode = false
        storyEditorModeRaw = StoryEditorMode.output.rawValue
    }

    private var projectRunStatus: RunOutlineStatus? {
        guard durabilityCoordinator.activeRunProjectLineageID == project.stableLineageID else {
            return durabilityCoordinator.runStatus(for: project.stableLineageID)
        }
        return durabilityCoordinator.activeRunStatus
            ?? durabilityCoordinator.runStatus(for: project.stableLineageID)
    }

    @ViewBuilder
    private func runAllStatusSection(_ status: RunOutlineStatus) -> some View {
        Section {
            ActiveRunBanner(
                status: status,
                pollingError: durabilityCoordinator.activeRunProjectLineageID == project.stableLineageID
                    ? durabilityCoordinator.activeRunPollingError
                    : nil,
                onResume: { await self.resumeRun(status) },
                onNavigate: { storyEditorModeRaw = StoryEditorMode.build.rawValue }
            )
            .accessibilityLabel("View Run All status in Outline")
            .listRowBackground(CathedralTheme.Colors.background)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(
                top: CathedralTheme.Spacing.sm,
                leading: CathedralTheme.Spacing.base,
                bottom: CathedralTheme.Spacing.sm,
                trailing: CathedralTheme.Spacing.base
            ))
        }
    }

    // MARK: - Outputs jump section
    // Shown on the Story tab when the project already has at least one
    // generation. Provides a clear, tappable path to the Output tab so the
    // user doesn't have to hunt for it in the segmented picker.

    private var latestGeneration: GenerationOutput? {
        project.generations.sorted { $0.createdAt > $1.createdAt }.first
    }

    private static func readMarkerKey(for project: StoryProject) -> String {
        "cathedralos.novelWorkflow.readLatestOutput.\(project.stableLineageID.uuidString)"
    }

    private func markLatestOutputRead(_ output: GenerationOutput) {
        readLatestOutputID = output.id
        UserDefaults.standard.set(output.id.uuidString, forKey: Self.readMarkerKey(for: project))
    }

    @ViewBuilder
    private var outputsJumpSection: some View {
        if let latest = latestGeneration {
            Section {
                Button {
                    storyEditorModeRaw = StoryEditorMode.output.rawValue
                } label: {
                    CathedralCard {
                        HStack(spacing: CathedralTheme.Spacing.md) {
                            Image(systemName: "doc.text.fill")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundStyle(CathedralTheme.Colors.accent)
                                .frame(width: 36, height: 36)
                                .background(CathedralTheme.Colors.accent.opacity(0.12))
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 2) {
                                Text("View \(project.generations.count) output\(project.generations.count == 1 ? "" : "s")")
                                    .font(CathedralTheme.Typography.body(15, weight: .semibold))
                                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                                Text("Latest: \(latest.title)")
                                    .font(CathedralTheme.Typography.caption())
                                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                            Spacer(minLength: CathedralTheme.Spacing.sm)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        }
                    }
                }
                .buttonStyle(.plain)
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(
                    top: CathedralTheme.Spacing.sm,
                    leading: CathedralTheme.Spacing.base,
                    bottom: CathedralTheme.Spacing.sm,
                    trailing: CathedralTheme.Spacing.base
                ))
            }
        }
    }

    private var firstRunHint: some View {
        // Replaced by TutorialStepBanner (v2a.1). Kept as a stub so existing
        // references compile; safe to delete in v2b cleanup.
        EmptyView()
    }

    // MARK: Summary Section

    private var summarySection: some View {
        Section {
            CathedralObjectSurface {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
                    Text("STORY PREMISE")
                        .font(CathedralTheme.Typography.label(10, weight: .bold))
                        .tracking(1.8)
                        .foregroundStyle(CathedralTheme.Colors.accent)

                    TextField("What is this story about?", text: $project.summary, axis: .vertical)
                        .font(CathedralTheme.Typography.headline(18, weight: .semibold))
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .lineLimit(3...6)
                }
            }
            .listRowBackground(CathedralTheme.Colors.background)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(
                top: CathedralTheme.Spacing.sm,
                leading: CathedralTheme.Spacing.base,
                bottom: CathedralTheme.Spacing.sm,
                trailing: CathedralTheme.Spacing.base
            ))
        } header: {
            CathedralSectionHeader("Summary")
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Audience Section

    private static let readingLevels: [(label: String, value: String)] = [
        ("Not set", ""),
        ("Early Reader", "early_reader"),
        ("Middle Grade", "middle_grade"),
        ("Young Adult", "young_adult"),
        ("Adult", "adult"),
        ("Custom", "custom")
    ]

    private static let contentRatings: [(label: String, value: String)] =
        StoryContentAgeRating.allCases.map { ($0.displayName, $0.rawValue) }

    private static let intimacyRatings: [(label: String, value: String)] =
        StoryIntimacyRating.allCases.map { ($0.displayName, $0.rawValue) }

    private var audienceSection: some View {
        Section {
            CathedralObjectSurface {
                VStack(spacing: 0) {
                    audiencePickerRow("Reading level", value: readingLevelDisplayName) {
                        Picker("Reading Level", selection: $project.readingLevel) {
                            ForEach(Self.readingLevels, id: \.value) { item in
                                Text(item.label).tag(item.value)
                            }
                        }
                    }

                    audiencePickerRow("Content rating", value: StoryContentAgeRating.normalize(project.contentRating).displayName) {
                        Picker("Content Rating", selection: $project.contentRating) {
                            ForEach(Self.contentRatings, id: \.value) { item in
                                let age = StoryContentAgeRating.normalize(item.value)
                                Text(item.label).tag(item.value).disabled(!StoryIntimacyRating.normalize(project.intimacyRating).isCompatible(with: age))
                            }
                        }
                    }

                    audiencePickerRow("Intimacy level", value: StoryIntimacyRating.normalize(project.intimacyRating).displayName) {
                        Picker("Intimacy Level", selection: $project.intimacyRating) {
                            ForEach(Self.intimacyRatings, id: \.value) { item in
                                let intimacy = StoryIntimacyRating.normalize(item.value)
                                Text(item.label).tag(item.value).disabled(!intimacy.isCompatible(with: StoryContentAgeRating.normalize(project.contentRating)))
                            }
                        }
                    }

                    if !project.audienceNotes.isEmpty {
                        Divider()
                            .padding(.vertical, CathedralTheme.Spacing.sm)
                        TextField("Audience notes…", text: $project.audienceNotes, axis: .vertical)
                            .font(CathedralTheme.Typography.body())
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                            .lineLimit(2...5)
                    }
                }
            }
            .listRowBackground(CathedralTheme.Colors.background)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(
                top: CathedralTheme.Spacing.sm,
                leading: CathedralTheme.Spacing.base,
                bottom: CathedralTheme.Spacing.sm,
                trailing: CathedralTheme.Spacing.base
            ))
            .onAppear {
                project.contentRating = StoryContentAgeRating.storageValue(for: project.contentRating)
                project.intimacyRating = StoryIntimacyRating.storageValue(for: project.intimacyRating)
            }
        } header: {
            CathedralSectionHeader("Audience")
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    private func audiencePickerRow<PickerContent: View>(
        _ label: String,
        value: String,
        @ViewBuilder picker: () -> PickerContent
    ) -> some View {
        HStack(spacing: CathedralTheme.Spacing.sm) {
            Text(label)
                .font(CathedralTheme.Typography.body(15, weight: .semibold))
                .foregroundStyle(CathedralTheme.Colors.primaryText)

            Spacer(minLength: CathedralTheme.Spacing.sm)

            picker()
                .labelsHidden()
                .font(CathedralTheme.Typography.body(15, weight: .semibold))
                .tint(CathedralTheme.Colors.accent)
                .accessibilityValue(Text(value))
        }
        .frame(minHeight: 42)
    }

    private var readingLevelDisplayName: String {
        Self.readingLevels.first(where: { $0.value == project.readingLevel })?.label ?? "Not set"
    }

    // MARK: Characters Section

    private var charactersSection: some View {
        Section {
            let sorted = (project.characters).sorted { $0.name < $1.name }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "Who's in your story?",
                    description: "Cast your characters first — every generation runs through them."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { char in
                CathedralItemRow(
                    title: char.name,
                    subtitle: char.roles.joined(separator: ", ").nilIfEmpty
                ) { characterToEdit = char }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(characterID: char.id)
                        }
                        modelContext.delete(char)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Characters") { showAddCharacter = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Setting Section

    private var settingSection: some View {
        Section {
            NavigationLink {
                SettingEditorView(project: project)
            } label: {
                let s = project.projectSetting
                CathedralNavRowLabel(
                    title: "World & Setting",
                    subtitle: s?.summary.nilIfEmpty ?? (s == nil ? "Define where this story lives" : nil)
                )
            }
            .listRowBackground(CathedralTheme.Colors.background)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets())
        } header: {
            CathedralSectionHeader("Setting")
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Sparks Section

    private var sparksSection: some View {
        Section {
            let sorted = (project.storySparks).sorted { $0.title < $1.title }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "What's the inciting moment?",
                    description: "Sparks seed scenes. Add one to give the compiler somewhere to start."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { spark in
                CathedralItemRow(
                    title: spark.title,
                    subtitle: spark.situation.nilIfEmpty
                ) { sparkToEdit = spark }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(sparkID: spark.id)
                        }
                        modelContext.delete(spark)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Story Sparks") { showAddSpark = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Aftertastes Section

    private var aftertastesSection: some View {
        Section {
            let sorted = (project.aftertastes).sorted { $0.label < $1.label }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "How should it feel at the end?",
                    description: "Aftertastes shape what the reader carries away."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { a in
                CathedralItemRow(
                    title: a.label,
                    subtitle: a.note?.nilIfEmpty
                ) { aftertasteToEdit = a }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(aftertasteID: a.id)
                        }
                        modelContext.delete(a)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Aftertaste") { showAddAftertaste = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Recipes Section

    private var recipesSection: some View {
        Section {
            Text("A recipe is the story ingredients: the people, ideas, and instructions StoryDonkey should use.")
                .font(CathedralTheme.Typography.body(13))
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(
                    top: CathedralTheme.Spacing.xs,
                    leading: CathedralTheme.Spacing.base,
                    bottom: CathedralTheme.Spacing.xs,
                    trailing: CathedralTheme.Spacing.base
                ))
            let sorted = (project.promptPacks).sorted { $0.name < $1.name }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "Recipes turn your story into something the model can write from.",
                    description: "Each one bundles characters, sparks, and themes into a generation-ready set. Create your first to get started.",
                    actionLabel: "Create your recipe",
                    action: { showAddPromptPack = true }
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { pack in
                RecipeCard(
                    project: project,
                    pack: pack,
                    onEdit: { packToEdit = pack },
                    onDelete: {
                        modelContext.delete(pack)
                        try? modelContext.save()
                        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
                    },
                    showOutputs: false
                )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(
                    top: CathedralTheme.Spacing.sm,
                    leading: CathedralTheme.Spacing.base,
                    bottom: CathedralTheme.Spacing.sm,
                    trailing: CathedralTheme.Spacing.base
                ))
            }
        } header: {
            CathedralSectionHeader("1  CHOOSE A RECIPE") { showAddPromptPack = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    private var relationshipsSection: some View {
        Section {
            let sorted = project.relationships.sorted { $0.name < $1.name }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "Who connects to whom?",
                    description: "Relationships drive dialogue and subtext in generated scenes."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { r in
                CathedralItemRow(
                    title: r.name,
                    subtitle: r.relationshipType.nilIfEmpty
                ) { relationshipToEdit = r }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(relationshipID: r.id)
                        }
                        modelContext.delete(r)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Relationships") { showAddRelationship = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    private var themeQuestionsSection: some View {
        Section {
            let sorted = project.themeQuestions.sorted { $0.question < $1.question }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "What is the story arguing?",
                    description: "Theme questions give the compiler something to interrogate."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { t in
                CathedralItemRow(
                    title: t.question,
                    subtitle: t.coreTension?.nilIfEmpty
                ) { themeQuestionToEdit = t }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(themeQuestionID: t.id)
                        }
                        modelContext.delete(t)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Theme Questions") { showAddThemeQuestion = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    private var motifsSection: some View {
        Section {
            let sorted = project.motifs.sorted { $0.label < $1.label }
            if sorted.isEmpty {
                CathedralEmptyState(
                    label: "What images recur?",
                    description: "Motifs give your story texture — anchors the reader recognizes."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(sorted) { m in
                CathedralItemRow(
                    title: m.label,
                    subtitle: m.category.nilIfEmpty
                ) { motifToEdit = m }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        for pack in project.promptPacks {
                            pack.remove(motifID: m.id)
                        }
                        modelContext.delete(m)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            CathedralSectionHeader("Motifs") { showAddMotif = true }
                .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    // MARK: Generations Section

    private var filteredGenerations: [GenerationOutput] {
        let sorted = project.generations.sorted { $0.createdAt > $1.createdAt }
        switch outputFilter {
        case .all:
            return sorted
        case .favorites:
            return sorted.filter { $0.isFavorite }
        case .shared:
            return sorted.filter { $0.visibility != OutputVisibility.private.rawValue }
        }
    }

    private var generationsSection: some View {
        Section {
            // Filter picker
            if !project.generations.isEmpty {
                Picker("Filter", selection: $outputFilter) {
                    ForEach(OutputListFilter.allCases, id: \.self) { f in
                        Text(f.rawValue).tag(f)
                    }
                }
                .pickerStyle(.segmented)
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: CathedralTheme.Spacing.xs,
                                         leading: CathedralTheme.Spacing.base,
                                         bottom: CathedralTheme.Spacing.xs,
                                         trailing: CathedralTheme.Spacing.base))
            }

            if filteredGenerations.isEmpty {
                CathedralEmptyState(
                    label: project.generations.isEmpty
                        ? "No outputs yet."
                        : "No outputs match this filter.",
                    description: project.generations.isEmpty
                        ? "Generate from any pack to start filling this list."
                        : "Try a different filter or generate more outputs."
                )
                    .listRowBackground(CathedralTheme.Colors.background)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets())
            }
            ForEach(filteredGenerations) { gen in
                CathedralItemRow(
                    title: generationSectionTitle(gen) ?? gen.title,
                    subtitle: generationSubtitle(gen)
                ) { generationToView = gen }
                .listRowBackground(CathedralTheme.Colors.background)
                .listRowSeparatorTint(CathedralTheme.Colors.separator)
                .listRowInsets(EdgeInsets())
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button(role: .destructive) {
                        let input = GenerationOutputDeletionInput(output: gen)
                        let scope: SyncTombstone.DeletionScope = input.cloudGenerationOutputID.isEmpty ? .localOnly : .everywhere
                        Task { @MainActor in
                            do {
                                try await outputDeletionService.delete(input: input, scope: scope, context: modelContext)
                            } catch {
                                outputDeletionError = GenerationOutputDeletionError.displayMessage(from: error)
                            }
                        }
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
            }
        } header: {
            HStack {
                Text("GENERATED OUTPUTS")
                    .font(CathedralTheme.Typography.label(10, weight: .semibold))
                    .tracking(1.5)
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Spacer()
                if !project.generations.isEmpty {
                    Button {
                        // Capture scalar values before presenting confirmation so
                        // the deletion set cannot drift while the alert is open.
                        pendingDeleteAllInputs = project.generations.map(GenerationOutputDeletionInput.init(output:))
                        showDeleteAllOutputsConfirm = true
                    } label: {
                        Label("Delete All", systemImage: "trash")
                            .font(CathedralTheme.Typography.caption(weight: .semibold))
                    }
                    .foregroundStyle(.red)
                    .buttonStyle(.borderless)
                    .disabled(isDeletingAllOutputs)
                    .accessibilityLabel("Delete all generated outputs")
                }
            }
            .padding(.top, CathedralTheme.Spacing.xs)
            .listRowInsets(EdgeInsets(top: 0, leading: CathedralTheme.Spacing.base, bottom: 0, trailing: CathedralTheme.Spacing.base))
        }
    }

    @MainActor
    private func deleteAllOutputs() async {
        let inputs = pendingDeleteAllInputs
        pendingDeleteAllInputs = []
        guard !inputs.isEmpty else { return }
        isDeletingAllOutputs = true
        defer { isDeletingAllOutputs = false }
        do {
            try await outputDeletionService.deleteAll(inputs: inputs, context: modelContext)
        } catch {
            outputDeletionError = GenerationOutputDeletionError.displayMessage(from: error)
        }
    }

    private func generationSubtitle(_ gen: GenerationOutput) -> String? {
        var parts: [String] = []
        let status = GenerationStatus(rawValue: gen.status)?.displayName ?? gen.status
        parts.append(status)
        parts.append(gen.createdAt.formatted(date: .abbreviated, time: .shortened))
        let vis = OutputVisibility(rawValue: gen.visibility) ?? .private
        if vis != .private {
            parts.append(vis.displayName)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func generationSectionTitle(_ gen: GenerationOutput) -> String? {
        guard let sectionID = gen.outlineSectionID else { return nil }
        return project.outlines
            .flatMap(\.sections)
            .first(where: { $0.id == sectionID })?
            .title
            .nilIfEmpty
    }

    // MARK: - Compile tab CTA + generation helpers
    //
    // Generation state + service deps live here so the CTA in the Compile tab
    // owns the lifecycle (alert + .task + startGeneration). RecipeCard is now
    // a passive display — see `feat/ios/compile-tab-coherent` for context.

    private var compileGenerateCTA: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
            VStack(alignment: .leading, spacing: 3) {
                Text("WRITE")
                    .font(CathedralTheme.Typography.label(10, weight: .semibold))
                    .tracking(1.5)
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Text("Generate prose from your outline.")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if project.promptPacks.isEmpty {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
                    HStack(spacing: CathedralTheme.Spacing.sm) {
                        Image(systemName: "info.circle")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        Text("Add a recipe to enable generation.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                    CathedralPrimaryButton(
                        "Create first recipe",
                        systemImage: "plus.circle"
                    ) {
                        showAddPromptPack = true
                    }
                }
            } else {
                VStack(spacing: CathedralTheme.Spacing.md) {
                    // Model selection belongs to the existing generation
                    // confirmation sheet. POV is canonical per outline section
                    // and is surfaced in each section row below.
                    sectionsToRunSection(showAllAction: true, showIndividualSections: false)

                    if let errorMessage = generationError {
                        errorBanner(errorMessage)
                    }

                    if let output = lastGeneratedOutput,
                       output.status == GenerationStatus.complete.rawValue || (output.status == GenerationStatus.draft.rawValue && output.wasTruncated) {
                        successBanner(for: output)
                    }

                    if let diagnostics = generationDiagnostics {
                        diagnosticsBlock(diagnostics)
                    }
                }
            }
        }
        .listRowInsets(EdgeInsets(top: CathedralTheme.Spacing.sm,
                                 leading: CathedralTheme.Spacing.base,
                                 bottom: CathedralTheme.Spacing.sm,
                                 trailing: CathedralTheme.Spacing.base))
        .listRowBackground(CathedralTheme.Colors.background)
        .listRowSeparator(.hidden)
    }

    private var selectedModel: GenerationModelOption? {
        GenerationModelSelectionPolicy.proseModels(generationModels)
            .first(where: { $0.id == selectedModelId })
    }

    private var proseModels: [GenerationModelOption] {
        GenerationModelSelectionPolicy.proseModels(generationModels)
    }

    private var modelPicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("MODEL".uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .semibold))
                .tracking(1.5)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            if isLoadingGenerationModels {
                HStack(spacing: CathedralTheme.Spacing.xs) {
                    ProgressView()
                        .scaleEffect(0.7)
                    Text("Loading models…")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                }
            } else if let generationModelError {
                HStack(alignment: .top, spacing: CathedralTheme.Spacing.sm) {
                    Text(generationModelError)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Retry") {
                        Task { await loadGenerationModels() }
                    }
                    .font(CathedralTheme.Typography.caption(12, weight: .semibold))
                }
            } else if generationModels.isEmpty {
                HStack {
                    Text("No enabled models are available.")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    Spacer()
                    Button("Retry") {
                        Task { await loadGenerationModels() }
                    }
                    .font(CathedralTheme.Typography.caption(12, weight: .semibold))
                }
            } else {
                Picker("Model", selection: $selectedModelId) {
                    ForEach(proseModels) { model in
                        Text(model.displayName).tag(model.id)
                    }
                }
                .pickerStyle(.menu)
                if let selectedModel {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(selectedModel.description ?? "No description.")
                    }
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                } else if !selectedModelId.isEmpty {
                    Text("Saved model \(selectedModelId) is unavailable for prose. Choose an available model; no fallback will be used.")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.destructive)
                }
            }
            if let catalog = generationCatalog, catalog.status == "partial", let xaiStatus = catalog.xaiStatus,
               xaiStatus != "success" {
                Text("OpenAI remains available. Grok status: \(xaiStatus.replacingOccurrences(of: "_", with: " ")).")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                if let correlationID = catalog.xaiCorrelationID {
                    Text("Reference: \(correlationID)")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }
            }
        }
    }

    private var budgetPicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("BUDGET".uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .semibold))
                .tracking(1.5)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            HStack(spacing: CathedralTheme.Spacing.xs) {
                ForEach(BudgetPreset.allCases) { preset in
                    Button {
                        selectedBudgetPreset = preset
                        selectedLengthMode = preset.defaultLengthMode
                    } label: {
                        Text(budgetDetailLabel(for: preset))
                            .font(CathedralTheme.Typography.body(15, weight: .semibold))
                            .foregroundStyle(
                                selectedBudgetPreset == preset
                                    ? CathedralTheme.Colors.accent
                                    : CathedralTheme.Colors.primaryText
                            )
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, CathedralTheme.Spacing.sm)
                        .background(
                            selectedBudgetPreset == preset
                                ? CathedralTheme.Colors.accent.opacity(0.15)
                                : CathedralTheme.Colors.background
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CathedralTheme.Radius.sm)
                                .stroke(
                                    selectedBudgetPreset == preset
                                        ? CathedralTheme.Colors.accent
                                        : CathedralTheme.Colors.border,
                                    lineWidth: 1
                                )
                        )
                        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.sm))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func budgetDetailLabel(for preset: BudgetPreset) -> String {
        guard let model = selectedModel else { return preset.coverageHint }
        let baseCredits = Double(preset.defaultLengthMode.creditCost)
        let raw = baseCredits * model.outputCreditRate
        // Phase 3: keep math in Double so fractional credits from
        // generation_models.minimum_charge_credits (NUMERIC(18,6)) display
        // verbatim instead of silently rounding.
        let cost = max(model.minimumChargeCredits, raw)
        return "\(formattedCost(cost)) cr · \(preset.coverageHint)"
    }

    private func formattedCost(_ value: Double) -> String {
        // Trim trailing zeros after a fractional component; integer values
        // render as the integer itself (e.g. "1" not "1.0").
        if value.rounded() == value { return String(Int(value)) }
        let trimmed = String(format: "%g", value)
        return trimmed
    }

    private func sectionsToRunSection(showAllAction: Bool, showIndividualSections: Bool) -> some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
            if outlineSections.isEmpty {
                Text("Add sections in Outline before writing the novel.")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                CathedralPrimaryButton("Open Outline", systemImage: "list.number") {
                    storyEditorModeRaw = StoryEditorMode.build.rawValue
                }
            } else {
                if showAllAction {
                if let resumableRun = projectRunStatus, resumableRun.isResumable {
                    Button {
                        Task { await resumeRun(resumableRun) }
                    } label: {
                        HStack(spacing: CathedralTheme.Spacing.md) {
                            Image(systemName: "arrow.uturn.backward.circle.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .frame(width: 28, height: 28)
                                .foregroundStyle(CathedralTheme.Colors.background)
                                .background(CathedralTheme.Colors.primaryText)
                                .clipShape(Circle())

                            VStack(alignment: .leading, spacing: 3) {
                                Text("Resume Run")
                                    .font(CathedralTheme.Typography.body(16, weight: .semibold))
                                Text("Continue from the last saved section; completed sections will not be regenerated.")
                                    .font(CathedralTheme.Typography.caption())
                                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                                    .lineLimit(2)
                            }

                            Spacer()

                            Image(systemName: "arrow.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        }
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CathedralTheme.Spacing.md)
                        .background(CathedralTheme.Colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                                .stroke(CathedralTheme.Colors.borderSubtle, lineWidth: 1)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Resume Run")
                    .accessibilityHint("Continues the saved Run All checkpoint without regenerating completed sections")
                } else if let firstSection = outlineSections
                    .filter({ $0.parent == nil })
                    .sorted(by: { $0.position < $1.position })
                    .first {
                    Button {
                        launchOutlineGeneration(sectionID: firstSection.id, scope: "from_here")
                    } label: {
                        HStack(spacing: CathedralTheme.Spacing.md) {
                            Image(systemName: "play.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .frame(width: 28, height: 28)
                                .foregroundStyle(CathedralTheme.Colors.background)
                                .background(CathedralTheme.Colors.primaryText)
                                .clipShape(Circle())

                            VStack(alignment: .leading, spacing: 3) {
                                Text("Write all sections")
                                    .font(CathedralTheme.Typography.body(16, weight: .semibold))
                                Text("Starts with \(sectionLabel(firstSection)) and continues in outline order.")
                                    .font(CathedralTheme.Typography.caption())
                                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                                    .lineLimit(2)
                            }

                            Spacer()

                            Image(systemName: "arrow.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        }
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CathedralTheme.Spacing.md)
                        .background(CathedralTheme.Colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                                .stroke(CathedralTheme.Colors.borderSubtle, lineWidth: 1)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Write all sections")
                    .accessibilityHint("Opens generation confirmation for all sections starting with the first section")
                }
                }

                if showIndividualSections {
                    Text("INDIVIDUAL SECTIONS")
                        .font(CathedralTheme.Typography.label(10, weight: .semibold))
                        .tracking(1.5)
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        .padding(.top, CathedralTheme.Spacing.xs)

                    ForEach(outlineSections.sorted(by: { $0.position < $1.position })) { section in
                        CathedralObjectSurface {
                            VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(sectionLabel(section))
                                        .font(CathedralTheme.Typography.headline(16, weight: .semibold))
                                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                                        .lineLimit(2)
                                    Text(sectionSettingsLabel(section))
                                        .font(CathedralTheme.Typography.caption())
                                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                HStack(spacing: CathedralTheme.Spacing.sm) {
                                    Button {
                                        launchOutlineGeneration(sectionID: section.id, scope: "single")
                                    } label: {
                                        Label("Write", systemImage: "play.fill")
                                            .font(CathedralTheme.Typography.caption(12, weight: .semibold))
                                            .frame(maxWidth: .infinity)
                                            .frame(height: 40)
                                            .foregroundStyle(CathedralTheme.Colors.background)
                                            .background(CathedralTheme.Colors.primaryText)
                                            .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.sm))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Write \(sectionLabel(section))")

                                    Button {
                                        storyEditorModeRaw = StoryEditorMode.build.rawValue
                                    } label: {
                                        Label("Edit", systemImage: "pencil")
                                            .font(CathedralTheme.Typography.caption(12, weight: .semibold))
                                            .frame(height: 40)
                                            .padding(.horizontal, CathedralTheme.Spacing.md)
                                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                                            .background(CathedralTheme.Colors.surfaceRaised)
                                            .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.sm))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Edit \(sectionLabel(section)) in Outline")
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func sectionLabel(_ section: OutlineSection) -> String {
        section.title.isEmpty ? "Untitled section" : section.title
    }

    private func sectionSettingsLabel(_ section: OutlineSection) -> String {
        let container = section.container.flatMap(Container.init(rawValue:))?.displayName ?? "Container not set"
        let pov = section.pov.flatMap(POV.init(rawValue:))?.displayName ?? "POV not set"
        return "\(container) · \(pov)"
    }

    private func launchOutlineGeneration(sectionID: UUID, scope: String) {
        pendingOutlineGeneration = OutlineGenerationLaunch(
            sectionID: sectionID,
            scope: scope,
            modelID: selectedModelId
        )
    }

    private var containerPicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("CONTAINER".uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .semibold))
                .tracking(1.5)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            Picker("Container", selection: $selectedContainer) {
                ForEach(Container.allCases, id: \.self) { container in
                    Text(container.displayName).tag(container)
                }
            }
            .pickerStyle(.menu)
            Text(selectedContainer.oneLineDescription)
                .font(CathedralTheme.Typography.label(11, weight: .regular))
                .foregroundStyle(CathedralTheme.Colors.tertiaryText)
        }
    }

    private var povPicker: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text("POV".uppercased())
                .font(CathedralTheme.Typography.label(10, weight: .semibold))
                .tracking(1.5)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            Picker("POV", selection: $selectedPOV) {
                ForEach(POV.allCases, id: \.self) { pov in
                    Text(pov.displayName).tag(pov)
                }
            }
            .pickerStyle(.menu)
            Text(selectedPOV.oneLineDescription)
                .font(CathedralTheme.Typography.label(11, weight: .regular))
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
        }
    }

    @ViewBuilder
    private var creditEstimateRow: some View {
        if isEstimating {
            HStack(spacing: CathedralTheme.Spacing.xs) {
                ProgressView()
                    .scaleEffect(0.7)
                Text("Estimating cost…")
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.secondaryText)
                Spacer()
            }
        } else if let err = estimateError {
            HStack(alignment: .top, spacing: CathedralTheme.Spacing.sm) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                Text(err)
                    .font(CathedralTheme.Typography.caption())
                    .foregroundStyle(CathedralTheme.Colors.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else if let estimate = costEstimate {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: CathedralTheme.Spacing.xs) {
                    Image(systemName: "bolt.circle")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(estimate.allowed
                            ? CathedralTheme.Colors.secondaryText
                            : CathedralTheme.Colors.destructive)
                    if estimate.allowed {
                        let c = estimate.estimatedCredits
                        Text("Up to: \(c) \(c <= 1 ? "credit" : "credits")")
                            .font(CathedralTheme.Typography.label(11, weight: .regular))
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        Spacer()
                        Text("\(estimate.availableCredits) remaining")
                            .font(CathedralTheme.Typography.label(11, weight: .regular))
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    } else {
                        let needed = estimate.estimatedCredits
                        let have = estimate.availableCredits
                        Text("Need \(needed) \(needed <= 1 ? "credit" : "credits"), you have \(have)")
                            .font(CathedralTheme.Typography.label(11, weight: .regular))
                            .foregroundStyle(CathedralTheme.Colors.destructive)
                    }
                }
            }
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(alignment: .top, spacing: CathedralTheme.Spacing.sm) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(CathedralTheme.Colors.destructive)
            Text(message)
                .font(CathedralTheme.Typography.caption())
                .foregroundStyle(CathedralTheme.Colors.destructive)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(CathedralTheme.Spacing.sm)
        .background(CathedralTheme.Colors.surface)
        .overlay(
            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                .stroke(CathedralTheme.Colors.destructive.opacity(0.4), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
    }

    private func successBanner(for output: GenerationOutput) -> some View {
        CathedralObjectSurface {
            HStack(alignment: .top, spacing: CathedralTheme.Spacing.md) {
                Image(systemName: output.wasTruncated
                    ? "exclamationmark.triangle"
                    : (output.syncStatus == SyncStatus.failed.rawValue ? "exclamationmark.triangle" : "checkmark"))
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(output.wasTruncated || output.syncStatus == SyncStatus.failed.rawValue
                        ? CathedralTheme.Colors.destructive
                        : CathedralTheme.Colors.accent)
                    .frame(width: 24, height: 24)

                VStack(alignment: .leading, spacing: 3) {
                    Text(output.wasTruncated ? "Saved incomplete" : "Generation complete")
                        .font(CathedralTheme.Typography.headline(15, weight: .semibold))
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                    Text(output.title)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        .lineLimit(2)
                    if output.wasTruncated {
                        Text("This output hit the model length limit and may be incomplete.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.destructive)
                    }
                    if output.syncStatus == SyncStatus.failed.rawValue {
                        Text("Output Sync: Failed\(output.syncErrorMessage.flatMap { $0.nilIfEmpty }.map { " — \($0)" } ?? "")")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.destructive)
                    }
                }
            }
        }
    }

    private func diagnosticsBlock(_ diagnostics: String) -> some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Label("Diagnostics", systemImage: "antennaradiowaves.left.and.right")
                .font(CathedralTheme.Typography.caption())
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
            Text(diagnostics)
                .font(CathedralTheme.Typography.mono(12))
                .foregroundStyle(CathedralTheme.Colors.primaryText)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
        }
        .padding(CathedralTheme.Spacing.sm)
        .background(CathedralTheme.Colors.surface)
        .overlay(
            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                .stroke(CathedralTheme.Colors.border, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
    }

    @MainActor
    private func triggerGenerationForProject() async {
        generationError = nil
        generationDiagnostics = nil

        guard !isLoadingGenerationModels,
              generationCatalog?.status == "complete" || generationCatalog?.status == "partial",
              let selectedModel,
              selectedModel.id == selectedModelId,
              GenerationModelSelectionPolicy.canSubmit(
                  selectedID: selectedModelId,
                  models: generationModels,
                  catalogStatus: generationCatalog?.status,
                  isRefreshing: isLoadingGenerationModels
              ) else {
            generationError = "Refresh model availability and choose a verified prose model before starting."
            isGenerating = false
            return
        }

        let mode = selectedLengthMode

        if case .unknown = authService.authState {
            await authService.checkSession()
        }

        let preflight = usageLimitService.checkPreflight(lengthMode: mode, authState: authService.authState)
        switch preflight {
        case .signedOut:
            generationError = GenerationBackendServiceError.notSignedIn.errorDescription
            isGenerating = false
            return
        case .backendConfigMissing, .allowed, .unknown, .insufficientCredits:
            break
        }

        guard let pack = project.promptPacks.sorted(by: { $0.name < $1.name }).first else {
            generationError = "Add a recipe to generate."
            isGenerating = false
            return
        }

        let frozenPayload = PromptPackExportBuilder.build(pack: pack, project: project)
        let frozenJSON = PromptPackJSONAssembler.jsonString(payload: frozenPayload)

        GenerationUsageTracker.shared.record(
            action: "generate",
            lengthMode: mode,
            sourcePromptPackID: pack.id
        )

        // PR-fix/ios-rendered-container-provenance: capture the Container
        // buildPrompt() will use (the kickoff scope picker resolution) onto
        // the GenerationOutput row at creation. Source of truth per Kevin
        // 2026-08-23 08:21 EDT — the prompt's Container, not the user's
        // Length Mode pick, is what the model is told.
        let gen = GenerationOutput(
            title: "\(pack.name) — \(project.name)",
            outputText: "",
            status: GenerationStatus.generating.rawValue,
            modelName: "",
            sourcePromptPackID: pack.id,
            sourcePromptPackName: pack.name,
            sourcePayloadJSON: frozenJSON,
            outputType: GenerationOutputType.story.rawValue,
            generationLengthMode: mode.rawValue,
            outputBudget: mode.outputBudget,
            renderedContainer: selectedContainer.rawValue
        )
        gen.project = project
        modelContext.insert(gen)
        do {
            try modelContext.save()
        } catch {
            appendGenerationDiagnostic("SwiftData save failed after creating the output: \(error.localizedDescription)")
            generationError = "Could not save the new output locally."
            modelContext.delete(gen)
            isGenerating = false
            return
        }
        _ = LocalProjectBackupService.shared.backup(project: project, context: modelContext)
        lastGeneratedOutput = gen

        defer { isGenerating = false }

        do {
            let response = try await generationService.generate(
                project: project,
                pack: pack,
                requestedOutputType: .story,
                lengthMode: mode,
                selectedContainer: selectedContainer,
                selectedPOV: selectedPOV,
                terminalBeat: terminalBeat.isEmpty ? nil : terminalBeat,
                selectedModelId: selectedModelId,
                // PR-360-Z smoke-test fix: explicit canonical section POV. Project-level
                // generation has no specific section in scope here — caller passes nil
                // and the backend falls back to selectedPOV (the kickoff-sheet choice)
                // for both the Section Contract block and the actual POV.
                pov: nil,
                // PR-360-Z: canonical section context fields. Project-level
                // generation has no specific section in scope here — caller
                // passes nil and the backend degrades gracefully (no
                // Section Contract block in the prompt).
                sectionTitle: nil,
                sectionSummary: nil,
                sectionEntryState: nil,
                sectionDramaticEvent: nil,
                sectionResultingChange: nil,
                sectionTerminalState: nil,
                // PR-360-Z cleanup pass (Kevin 2026-08-21 17:47 EDT): outline
                // section identity. Project-level direct-gen has no specific
                // OutlineSection in scope — pass nil per spec ("Keep nil for
                // genuinely non-section generation"). Backend degrades gracefully.
                outlineSectionID: nil
            )
            mergeGenerationDiagnostics(await GenerationRequestDiagnosticsStore.shared.latestVisibleText())

            gen.outputText = response.generatedText
            gen.modelName = response.modelName
            gen.title = response.title ?? "\(pack.name) — \(project.name)"
            gen.finishReason = response.finishReason
            gen.wasTruncated = response.wasTruncated ?? false
            if gen.wasTruncated {
                gen.status = GenerationStatus.draft.rawValue
                gen.notes = "This output hit the model length limit and may be incomplete."
            } else {
                gen.status = GenerationStatus.complete.rawValue
                gen.notes = nil
            }
            gen.updatedAt = Date()
            gen.syncErrorMessage = nil
            let serverOutputID = response.cloudGenerationOutputID?.nilIfEmpty
            if let cloudID = serverOutputID {
                gen.cloudGenerationOutputID = cloudID
                gen.cloudOwnerUserID = authService.authState.currentUser?.id ?? ""
                gen.syncStatus = SyncStatus.synced.rawValue
                gen.lastSyncedAt = Date()
                OutputSyncActivityStore.shared.recordSuccess("Output synced during generation.")
            }
            let protected = DataDurabilityCoordinator.shared.checkpointGeneratedOutput(gen, in: modelContext)
            if !protected {
                generationError = "Couldn’t verify a local copy of this draft. Keep the app open and export the text before leaving."
                appendGenerationDiagnostic("Local output checkpoint could not be verified.")
            } else if serverOutputID == nil {
                do {
                    try await outputSyncService.pushOutput(gen)
                    try? persistGeneration(stage: "saving sync status for the completed output")
                } catch {
                    appendGenerationDiagnostic("Output sync failed: \(localizedSyncError(error))")
                }
            }

            usageLimitService.recordSuccessfulGeneration(
                creditCost: response.creditCostCharged ?? 0.0,
                lengthMode: mode
            )
            await refreshBackendCreditState()
        } catch {
            mergeGenerationDiagnostics(await GenerationRequestDiagnosticsStore.shared.latestVisibleText())
            gen.status = GenerationStatus.failed.rawValue
            gen.notes = error.localizedDescription
            gen.updatedAt = Date()
            try? persistGeneration(stage: "saving the failed output")
            generationError = localizedGenerationError(error)
        }
        _ = LocalProjectBackupService.shared.backup(project: project, context: modelContext)
    }

    private func scheduleEstimate() {
        estimateTask?.cancel()
        estimateTask = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            await performEstimate()
        }
    }

    @MainActor
    private func performEstimate() async {
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        guard authService.authState.isSignedIn else {
            estimateError = "Sign in to see the estimated cost."
            costEstimate = nil
            return
        }
        guard SupabaseConfiguration.isConfigured else {
            estimateError = nil
            costEstimate = nil
            return
        }

        guard !isLoadingGenerationModels, generationModelError == nil,
              generationCatalog?.status == "complete" || generationCatalog?.status == "partial",
              let selectedModel, selectedModel.id == selectedModelId else {
            costEstimate = nil
            estimateError = "Refresh model availability before submitting a paid generation."
            return
        }

        isEstimating = true
        estimateError = nil
        defer { isEstimating = false }

        guard let pack = project.promptPacks.sorted(by: { $0.name < $1.name }).first else {
            costEstimate = nil
            return
        }

        do {
            let estimate = try await estimateService.estimateGenerationCost(
                project: project,
                pack: pack,
                lengthMode: selectedLengthMode,
                selectedContainer: selectedContainer,
                selectedPOV: selectedPOV,
                terminalBeat: terminalBeat.isEmpty ? nil : terminalBeat,
                selectedModelId: selectedModelId
            )
            costEstimate = estimate
            estimateError = nil
        } catch let error as GenerationBackendServiceError {
            costEstimate = nil
            switch error {
            case .notSignedIn:
                estimateError = "Sign in to see the estimated cost."
            case .notConfigured:
                estimateError = nil
            default:
                estimateError = "Could not estimate cost — \(error.errorDescription ?? error.localizedDescription)"
            }
        } catch {
            costEstimate = nil
            estimateError = "Could not estimate cost — \(error.localizedDescription)"
        }
    }

    @MainActor
    private func loadGenerationModels() async {
        guard !isLoadingGenerationModels else { return }
        generationRequestGeneration += 1
        let requestGeneration = generationRequestGeneration
        isLoadingGenerationModels = true
        generationModelError = nil
        generationCatalog = nil
        generationModels = []
        defer { isLoadingGenerationModels = false }
        do {
            let catalog = try await generationModelService.fetchCatalog()
            guard requestGeneration == generationRequestGeneration else { return }
            generationCatalog = catalog
            let models = catalog.models
            generationModels = models
            if models.isEmpty {
                generationModelError = "No enabled models are available."
                return
            }
            // Migrate the pre-model-picker fallback without overriding an
            // explicit model choice the user has already made.
            if selectedModelId.isEmpty || selectedModelId == "gpt-4o-mini" {
                selectedModelId = models.first(where: { $0.id == "gpt-5.6-luna" })?.id
                    ?? models.first?.id
                    ?? "gpt-5.6-luna"
            } else if !models.contains(where: { $0.id == selectedModelId }) {
                // Preserve a persisted model identity when the provider is
                // temporarily unavailable; never silently reinterpret an
                // existing preference as another provider/model.
                generationModelError = "Saved model \(selectedModelId) is currently unavailable. Choose another model to continue."
            }
        } catch {
            guard requestGeneration == generationRequestGeneration else { return }
            generationCatalog = nil
            generationModels = []
            generationModelError = (error as? GenerationModelServiceError)?.errorDescription ?? error.localizedDescription
        }
    }

    @MainActor
    private func refreshBackendCreditState() async {
        guard SupabaseConfiguration.isConfigured else { return }
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        guard authService.authState.isSignedIn else { return }
        do {
            let state = try await creditStateService.fetchCreditState()
            usageLimitService.applyBackendCreditState(state)
        } catch {
            // Non-fatal.
        }
    }

    private func localizedGenerationError(_ error: Error) -> String {
        if let backendError = error as? GenerationBackendServiceError {
            return backendError.errorDescription ?? backendError.localizedDescription
        }
        if let serviceError = error as? GenerationServiceError {
            return serviceError.errorDescription ?? serviceError.localizedDescription
        }
        return error.localizedDescription
    }

    private func localizedSyncError(_ error: Error) -> String {
        (error as? GenerationOutputSyncError)?.errorDescription ?? error.localizedDescription
    }

    private func mergeGenerationDiagnostics(_ diagnostics: String?) {
        let trimmed = diagnostics?.trimmingCharacters(in: .whitespacesAndNewlines)
        generationDiagnostics = trimmed?.isEmpty == true ? nil : trimmed
    }

    private func appendGenerationDiagnostic(_ message: String) {
        let existing = generationDiagnostics?.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = [existing?.isEmpty == false ? existing : nil, message.nilIfEmpty].compactMap { $0 }
        generationDiagnostics = parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    private func persistGeneration(stage: String) throws {
        do {
            try modelContext.save()
        } catch {
            appendGenerationDiagnostic("SwiftData save failed after \(stage): \(error.localizedDescription)")
            throw error
        }
    }
}


// MARK: - Tutorial Step Banner

/// Persistent step indicator shown while in tutorial mode (firstGenerateCompleted == false).
/// Advances as the user fills Story / Cast / Themes sections.
struct TutorialStepBanner: View {
    let step: Int

    private var copy: (title: String, subtitle: String) {
        switch step {
        case 1:
            return ("Step 1 of 4 · Tutorial Mode",
                    "Add a Story item — summary, audience, setting, or motif.")
        case 2:
            return ("Step 2 of 4 · Tutorial Mode",
                    "Add at least one character or relationship.")
        case 3:
            return ("Step 3 of 4 · Tutorial Mode",
                    "Add at least one spark, aftertaste, or theme question.")
        default:
            return ("Step 4 of 4 · Ready to Write",
                    "Tap Write to generate your first scene.")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.sm) {
            HStack(spacing: CathedralTheme.Spacing.sm) {
                ForEach(1...4, id: \.self) { i in
                    Circle()
                        .fill(i <= step ? CathedralTheme.Colors.accent : CathedralTheme.Colors.border)
                        .frame(width: 8, height: 8)
                }
                Text(copy.title)
                    .font(CathedralTheme.Typography.caption(13, weight: .semibold))
                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                Spacer()
            }
            Text(copy.subtitle)
                .font(CathedralTheme.Typography.caption())
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(CathedralTheme.Spacing.md)
        .background(CathedralTheme.Colors.surface)
        .overlay(
            RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                .stroke(CathedralTheme.Colors.accent.opacity(0.3), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
        .padding(.horizontal, CathedralTheme.Spacing.base)
        .padding(.bottom, CathedralTheme.Spacing.xs)
    }
}

private struct HiddenOutlineTabView: View {
    let project: StoryProject
    @Binding var generationLaunch: OutlineGenerationLaunch?
    @Binding var isGenerationStarting: Bool
    let isVisible: Bool
    let onProjectRefreshed: ((UUID, UUID?) -> Void)?
    let onGenerationCompleted: (() -> Void)?

    var body: some View {
        Group {
            if isVisible {
                OutlineTabView(
                    project: project,
                    generationLaunch: $generationLaunch,
                    isGenerationStarting: $isGenerationStarting,
                    onGenerationCompleted: onGenerationCompleted,
                    onProjectRefreshed: onProjectRefreshed
                )
                .hidden()
            }
        }
    }
}
