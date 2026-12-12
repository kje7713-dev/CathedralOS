import SwiftUI
import SwiftData
import UniformTypeIdentifiers

enum ProjectCreationIntent: Equatable {
    case quickStory
    case novel
}

struct ProjectsListView: View {
    @Environment(\.modelContext) private var modelContext
    @Binding private var creationIntent: ProjectCreationIntent?
    @Query(sort: \StoryProject.name) private var projects: [StoryProject]

    @State private var navigationPath = NavigationPath()
    @State private var projectCreationRoute: ProjectCreationRoute?
    @State private var newProjectName = ""
    @State private var projectToRename: StoryProject?
    @State private var renameText = ""
    @State private var projectToDelete: StoryProject?
    @State private var showImportProject = false
    @State private var showLocalBackups = false
    @State private var pendingNavigationProject: StoryProject?
    private let schemaExampleJSON = ProjectSchemaTemplateBuilder.buildExampleJSON()
    @State private var showCopiedLLMPrompt = false
    @State private var hasLocalBackups = false
    @State private var hasCloudSnapshots = false
    @State private var restoreErrorMessage: String?
    @State private var restoreSuccessMessage: String?
    @State private var deleteErrorMessage: String?
    private let projectDeletionService: any ProjectDeletionServiceProtocol = ProjectDeletionService.shared

    init(creationIntent: Binding<ProjectCreationIntent?> = .constant(nil)) {
        self._creationIntent = creationIntent
    }

    private enum ProjectCreationRoute: Identifiable {
        case choices
        case name
        case quickStory(StoryProject)

        var id: String {
            switch self {
            case .choices: return "choices"
            case .name: return "name"
            case .quickStory(let project): return "quick-story-\(project.id.uuidString)"
            }
        }
    }

    // MARK: - Top-of-list summary

    private var welcomeSummary: some View {
        VStack(alignment: .center, spacing: CathedralTheme.Spacing.xl) {
            Image("StoryDonkeyWordmark")
                .resizable()
                .scaledToFit()
                .frame(maxWidth: 340)
            Text("YOUR STORIES.")
                .font(CathedralTheme.Typography.display(34, weight: .black))
                .tracking(-0.5)
                .foregroundStyle(CathedralTheme.Colors.primaryText)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, CathedralTheme.Spacing.xl)
        .padding(.horizontal, CathedralTheme.Spacing.base)
    }

    // MARK: - Dedupe

    /// Projects with duplicate `id` values hidden: shows only the first occurrence from the
    /// sorted @Query result. The one-time cleanup in `.task` removes stored duplicates.
    private var dedupedProjects: [StoryProject] {
        var seen = Set<UUID>()
        return projects.filter { seen.insert($0.id).inserted }
    }

    private var orderedProjects: [StoryProject] {
        dedupedProjects.sorted {
            let leftActivity = activityDate(for: $0)
            let rightActivity = activityDate(for: $1)
            if leftActivity != rightActivity { return leftActivity > rightActivity }
            return $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
    }

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ScrollView {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.lg) {
                    welcomeSummary
                    newStoryButton

                    if orderedProjects.isEmpty {
                        emptyState
                    } else {
                        projectList
                    }
                }
                .padding(.horizontal, CathedralTheme.Spacing.base)
                .padding(.top, CathedralTheme.Spacing.xl)
                .padding(.bottom, CathedralTheme.Spacing.xxl)
            }
            .background(CathedralTheme.Colors.background.ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    HStack(spacing: CathedralTheme.Spacing.sm) {
                        Menu {
                            Button {
                                showLocalBackups = true
                            } label: {
                                Label("Local Backups", systemImage: "clock.arrow.circlepath")
                            }
                            Button {
                                showImportProject = true
                            } label: {
                                Label("Import Project", systemImage: "square.and.arrow.down")
                            }
                            Button {
                                UIPasteboard.general.string = ProjectSchemaTemplateBuilder.buildLLMPrompt(mode: .annotated)
                                showCopiedLLMPrompt = true
                            } label: {
                                Label("Copy LLM Prompt", systemImage: "text.badge.plus")
                            }
                            ShareLink(
                                item: schemaExampleJSON,
                                subject: Text("CathedralOS Example Project Schema"),
                                message: Text("Use this as a reference example when authoring a new project with an LLM.")
                            ) {
                                Label("Export Example Schema", systemImage: "doc.text")
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .foregroundStyle(CathedralTheme.Colors.accent)
                        }


                        Button { projectCreationRoute = .choices } label: {
                            Image(systemName: "plus")
                                .foregroundStyle(CathedralTheme.Colors.accent)
                        }
                    }
                }
            }
            .navigationDestination(for: StoryProject.self) { project in
                ProjectDetailView(project: project)
            }
        }
        .tint(CathedralTheme.Colors.accent)
        .onChange(of: creationIntent) { _, intent in
            guard let intent else { return }
            launchCreation(for: intent)
            creationIntent = nil
        }
        .sheet(isPresented: $showLocalBackups) {
            NavigationStack { LocalBackupsView(showsDone: true) }
        }
        .sheet(isPresented: $showImportProject, onDismiss: {
            if let project = pendingNavigationProject {
                navigationPath.append(project)
                pendingNavigationProject = nil
            }
        }) {
            ProjectImportView(onImported: { project in
                pendingNavigationProject = project
            })
        }
        .sheet(item: $projectCreationRoute, onDismiss: {
            if let project = pendingNavigationProject {
                navigationPath.append(project)
                pendingNavigationProject = nil
            }
        }) { route in
            switch route {
            case .choices:
                creationChoicesSheet
            case .name:
                addProjectSheet
            case .quickStory(let project):
                QuickStoryView(project: project) {
                    pendingNavigationProject = project
                    projectCreationRoute = nil
                }
            }
        }
        .sheet(item: $projectToRename) { project in
            renameProjectSheet(project: project)
        }
        .alert("Delete Project", isPresented: Binding(
            get: { projectToDelete != nil },
            set: { if !$0 { projectToDelete = nil } }
        )) {
            Button("Delete Everywhere", role: .destructive) {
                if let p = projectToDelete {
                    Task { await deleteProjectEverywhere(p) }
                }
            }
            Button("Cancel", role: .cancel) { projectToDelete = nil }
        } message: {
            Text("Delete \"\(projectToDelete?.name ?? "this project")\" from the cloud and this device? Your local copy is kept if cloud deletion cannot be confirmed.")
        }
        .alert("Copied", isPresented: $showCopiedLLMPrompt) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("LLM prompt copied to clipboard.")
        }
        .alert("Restore Failed", isPresented: Binding(
            get: { restoreErrorMessage != nil },
            set: { if !$0 { restoreErrorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { restoreErrorMessage = nil }
        } message: {
            Text(restoreErrorMessage ?? "The local backup could not be restored.")
        }
        .alert("Backup Restored", isPresented: Binding(
            get: { restoreSuccessMessage != nil },
            set: { if !$0 { restoreSuccessMessage = nil } }
        )) {
            Button("OK", role: .cancel) { restoreSuccessMessage = nil }
        } message: {
            Text(restoreSuccessMessage ?? "A backup was restored successfully.")
        }
        .alert("Delete Failed", isPresented: Binding(
            get: { deleteErrorMessage != nil },
            set: { if !$0 { deleteErrorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { deleteErrorMessage = nil }
        } message: {
            Text(deleteErrorMessage ?? "The project could not be deleted.")
        }
        .task {
            await deduplicateLocalProjects()
            await refreshRecoveryAvailability()
        }
    }

    private var newStoryButton: some View {
        CathedralPrimaryButton("New Story", systemImage: "plus") {
            projectCreationRoute = .choices
        }
    }

    // MARK: Empty State

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.md) {
            Text("NO STORIES YET.")
                .font(CathedralTheme.Typography.display(24, weight: .black))
                .foregroundStyle(CathedralTheme.Colors.primaryText)

            if hasLocalBackups {
                Button {
                    showLocalBackups = true
                } label: {
                    Label("Browse Local Backups", systemImage: "clock.arrow.circlepath")
                }
                .buttonStyle(.borderedProminent)
                .tint(CathedralTheme.Colors.secondaryText.opacity(0.8))
                .padding(.horizontal, CathedralTheme.Spacing.xxl)
            }

            if hasCloudSnapshots {
                Button {
                    Task { await restoreFromCloud() }
                } label: {
                    Label("Restore from Cloud", systemImage: "icloud.and.arrow.down")
                }
                .buttonStyle(.borderedProminent)
                .tint(CathedralTheme.Colors.accent)
            }
        }
        .padding(.vertical, CathedralTheme.Spacing.xl)
    }

    // MARK: Project List

    private var projectList: some View {
        VStack(spacing: 0) {
            ForEach(Array(orderedProjects.enumerated()), id: \.element.id) { index, project in
                NavigationLink(value: project) {
                    projectRow(project)
                }
                .buttonStyle(.plain)
                .padding(.horizontal, CathedralTheme.Spacing.base)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button(role: .destructive) {
                        projectToDelete = project
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    Button {
                        renameText = project.name
                        projectToRename = project
                    } label: {
                        Label("Rename", systemImage: "pencil")
                    }
                    .tint(CathedralTheme.Colors.accent)
                }

                if index < orderedProjects.count - 1 {
                    Divider()
                        .padding(.leading, CathedralTheme.Spacing.base)
                }
            }
        }
        .background(CathedralTheme.Colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.lg))
    }

    @ViewBuilder
    private func projectRow(_ project: StoryProject) -> some View {
        VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
            Text(project.name)
                .font(CathedralTheme.Typography.headline(18, weight: .bold))
                .foregroundStyle(CathedralTheme.Colors.primaryText)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, CathedralTheme.Spacing.md)
    }

    private func activityDate(for project: StoryProject) -> Date {
        project.generations.map(\.updatedAt).max() ?? .distantPast
    }

    // MARK: Creation

    private var creationChoicesSheet: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: CathedralTheme.Spacing.lg) {
                VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
                    Text("What are you making?")
                        .font(CathedralTheme.Typography.headline(22))
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                    Text("Choose the outcome you want to start with. You can use every CathedralOS tool later.")
                        .font(CathedralTheme.Typography.body())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(spacing: CathedralTheme.Spacing.sm) {
                    creationChoiceButton(
                        title: "Write a Quick Story",
                        subtitle: "Get useful prose quickly from one idea.",
                        systemImage: "bolt.fill"
                    ) {
                        startQuickStory()
                    }
                    creationChoiceButton(
                        title: "Build a Novel",
                        subtitle: "Develop your story deliberately over time.",
                        systemImage: "books.vertical.fill"
                    ) {
                        projectCreationRoute = .name
                    }
                }

                Spacer()
            }
            .padding(CathedralTheme.Spacing.base)
            .background(CathedralTheme.Colors.background.ignoresSafeArea())
            .navigationTitle("New Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { projectCreationRoute = nil }
                }
            }
        }
    }

    private func creationChoiceButton(
        title: String,
        subtitle: String,
        systemImage: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: CathedralTheme.Spacing.md) {
                Image(systemName: systemImage)
                    .font(.title3)
                    .foregroundStyle(CathedralTheme.Colors.accent)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(CathedralTheme.Typography.body(16, weight: .semibold))
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                    Text(subtitle)
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CathedralTheme.Colors.tertiaryText)
            }
            .padding(CathedralTheme.Spacing.base)
            .background(CathedralTheme.Colors.surface)
            .clipShape(RoundedRectangle(cornerRadius: CathedralTheme.Radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: CathedralTheme.Radius.md)
                    .stroke(CathedralTheme.Colors.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    // MARK: Add Sheet

    private var addProjectSheet: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Project Name", text: $newProjectName)
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                } footer: {
                    Text("A novel project gathers one story's characters, setting, sparks, and a generation-ready pack. Start with a name — you can rename anytime.")
                        .font(CathedralTheme.Typography.caption())
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                }
            }
            .cathedralFormStyle()
            .navigationTitle("New Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        newProjectName = ""
                        projectCreationRoute = nil
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") { createProject() }
                        .disabled(newProjectName.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(!newProjectName.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    // MARK: Rename Sheet

    private func renameProjectSheet(project: StoryProject) -> some View {
        NavigationStack {
            Form {
                TextField("Project Name", text: $renameText)
                    .foregroundStyle(CathedralTheme.Colors.primaryText)
            }
            .cathedralFormStyle()
            .navigationTitle("Rename Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { projectToRename = nil }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let trimmed = renameText.trimmingCharacters(in: .whitespaces)
                        guard !trimmed.isEmpty else { return }
                        project.name = trimmed
                        projectToRename = nil
                        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
                    }
                    .disabled(renameText.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(true)
    }

    // MARK: Actions

    private func createProject() {
        let trimmed = newProjectName.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return }
        let p = StoryProject(name: trimmed)
        modelContext.insert(p)
        // Defer the navigation push to the sheet's onDismiss callback — same
        // pattern the import flow uses. The synchronous push before dismissal
        // raced with sheet teardown and popped the new project back to the list.
        pendingNavigationProject = p
        newProjectName = ""
        projectCreationRoute = nil
        Task { await DataDurabilityCoordinator.shared.saveProject(p, context: modelContext) }
    }

    private func startQuickStory() {
        let project = StoryProject(name: "Quick Story")
        let pack = PromptPack(name: "Quick Story")
        modelContext.insert(project)
        modelContext.insert(pack)
        project.promptPacks.append(pack)
        pack.project = project
        pendingNavigationProject = nil
        projectCreationRoute = .quickStory(project)
        Task { await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) }
    }

    private func launchCreation(for intent: ProjectCreationIntent) {
        switch intent {
        case .quickStory:
            startQuickStory()
        case .novel:
            projectCreationRoute = .name
        }
    }

    private func refreshBackupAvailability() {
        hasLocalBackups = LocalProjectBackupService.shared.hasBackups()
    }

    private func refreshCloudBackupAvailability() async {
        let presence = await ProjectCloudSyncService.shared.cloudSnapshotPresence()
        hasCloudSnapshots = presence.hasSnapshots
    }

    private func refreshRecoveryAvailability() async {
        refreshBackupAvailability()
        await refreshCloudBackupAvailability()
    }

    /// One-time cleanup: deduplicates StoryProject records that share the same `id` UUID.
    /// Keeps the most complete record (most children), merges children from duplicates into
    /// the keeper, then deletes the duplicate records and saves the context.
    /// After cleanup, syncs surviving projects to cloud if the user is signed in.
    private func deduplicateLocalProjects() async {
        let descriptor = FetchDescriptor<StoryProject>()
        guard let allProjects = try? modelContext.fetch(descriptor) else { return }

        let grouped = Dictionary(grouping: allProjects, by: { $0.id })
        var didChange = false

        for (_, group) in grouped where group.count > 1 {
            // Pick keeper: highest child entity count (most complete record).
            let sorted = group.sorted { a, b in
                let aScore = a.characters.count + a.storySparks.count + a.aftertastes.count
                    + a.promptPacks.count + a.relationships.count + a.themeQuestions.count + a.motifs.count
                let bScore = b.characters.count + b.storySparks.count + b.aftertastes.count
                    + b.promptPacks.count + b.relationships.count + b.themeQuestions.count + b.motifs.count
                return aScore > bScore
            }
            let keeper = sorted[0]
            for duplicate in sorted.dropFirst() {
                // Merge each child collection into keeper before deletion so cascade
                // delete does not destroy entities that should be preserved.
                for c in duplicate.characters       { keeper.characters.append(c) }
                for s in duplicate.storySparks      { keeper.storySparks.append(s) }
                for a in duplicate.aftertastes      { keeper.aftertastes.append(a) }
                for p in duplicate.promptPacks      { keeper.promptPacks.append(p) }
                for r in duplicate.relationships    { keeper.relationships.append(r) }
                for t in duplicate.themeQuestions   { keeper.themeQuestions.append(t) }
                for m in duplicate.motifs           { keeper.motifs.append(m) }
                for g in duplicate.generations      { keeper.generations.append(g) }
                if keeper.projectSetting == nil, let s = duplicate.projectSetting {
                    keeper.projectSetting = s
                }
                modelContext.delete(duplicate)
                didChange = true
            }
        }

        if didChange {
            try? modelContext.save()
        }

        // Sync surviving projects to cloud if signed in.
        //
        // Run the pre-upload tombstone reconciliation first so that any
        // tombstoned project reintroduced into the local store by an older
        // build is removed before the survivors are pushed. This is the
        // recovery-path counterpart of the gate in DataDurabilityCoordinator.
        //
        // This path is fail-open with backstop: if the tombstone fetch
        // itself fails, we still proceed with syncAllProjects because its
        // inline tombstone checks prevent the cloud-row resurrection we
        // care about. Failing closed here would block a manual recovery
        // action on a transient Supabase error.
        if BackendAuthService.shared.authState.isSignedIn {
            do {
                _ = try await ProjectCloudSyncService.shared.reconcileProjectTombstonesBeforeUpload(
                    backupDeletionService: LocalProjectBackupService.shared,
                    in: modelContext
                )
            } catch {
                print("Pre-upload tombstone reconciliation failed in ProjectsListView recovery path: \(error)")
            }
            try? await ProjectCloudSyncService.shared.syncAllProjects(in: modelContext)
        }
    }

    private func restoreFromCloud() async {
        do {
            let report = try await ProjectCloudSyncService.shared.restoreAllProjects(into: modelContext)
            await refreshRecoveryAvailability()
            guard let firstProject = report.projects.first else {
                if report.cloudProjectCountBefore > 0 {
                    restoreSuccessMessage = report.summaryMessage
                    return
                }
                restoreErrorMessage = "No cloud snapshots were available to restore."
                return
            }
            navigationPath.append(firstProject)
            restoreSuccessMessage = report.summaryMessage
        } catch {
            let message = (error as? ProjectCloudSyncError)?.errorDescription ?? error.localizedDescription
            if AuthSessionResolver.isSessionExpiredError(error)
                || message.localizedCaseInsensitiveContains("jwt expired")
                || message.localizedCaseInsensitiveContains("pgrst303")
                || message.localizedCaseInsensitiveContains("session expired") {
                restoreErrorMessage = "Session expired. Please sign out and sign back in."
            } else {
                restoreErrorMessage = message
            }
        }
    }

    @MainActor
    private func deleteProjectLocalOnly(_ project: StoryProject) async {
        do {
            try await projectDeletionService.deleteLocal(project: project, context: modelContext)
            projectToDelete = nil
            await refreshRecoveryAvailability()
        } catch {
            deleteErrorMessage = (error as? ProjectDeletionError)?.errorDescription ?? error.localizedDescription
        }
    }

    @MainActor
    private func deleteProjectEverywhere(_ project: StoryProject) async {
        do {
            try await projectDeletionService.deleteEverywhere(project: project, context: modelContext)
            projectToDelete = nil
            await refreshRecoveryAvailability()
        } catch {
            deleteErrorMessage = (error as? ProjectDeletionError)?.errorDescription ?? error.localizedDescription
        }
    }
}

// MARK: - Targeted local recovery

/// A read-only catalog. Decode only a page of metadata on a background task;
/// a phone can have thousands of full-prose backup files.
enum LocalBackupCatalog {
    enum Kind: String, CaseIterable, Identifiable, Sendable {
        case projects = "Stories"
        case outputs = "Drafts & Chapters"

        var id: String { rawValue }
        var folder: String { self == .projects ? "ProjectBackups" : "GenerationOutputBackups" }
        var prefix: String { self == .projects ? "project-" : "generation-output-" }
    }

    struct Entry: Identifiable, Sendable {
        let url: URL
        let createdAt: Date
        let title: String
        let projectName: String?
        let kind: Kind

        var id: URL { url }
    }

    struct Page: Sendable {
        let entries: [Entry]
        let inspected: Int
        let unreadable: Int
        let hasMore: Bool
    }

    private struct StoryMetadata: Decodable {
        struct Story: Decodable { let name: String }
        let project: Story
    }

    private struct OutputMetadata: Decodable {
        let title: String
        let projectName: String

        enum CodingKeys: String, CodingKey {
            case title
            case projectName = "project_name"
        }
    }

    enum ReadError: LocalizedError {
        case unreadable
        case invalidStory
        case invalidDraft
        case markedDeleted

        var errorDescription: String? {
            switch self {
            case .unreadable: return "This backup could not be read."
            case .invalidStory: return "This story backup cannot be restored safely. You can still export the original backup file."
            case .invalidDraft: return "This draft backup could not be opened."
            case .markedDeleted: return "This work was marked for deletion. It won’t be restored."
            }
        }
    }

    nonisolated static func load(kind: Kind, offset: Int, limit: Int = 40, baseDirectory: URL? = nil) -> Page {
        let manager = FileManager.default
        let appSupport = baseDirectory ?? manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        guard let directory = appSupport?.appendingPathComponent(kind.folder, isDirectory: true) else {
            return Page(entries: [], inspected: 0, unreadable: 0, hasMore: false)
        }
        let keys: Set<URLResourceKey> = [.creationDateKey, .contentModificationDateKey, .isRegularFileKey, .isSymbolicLinkKey]
        let paths = (try? manager.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles]
        )) ?? []
        let backups = paths.compactMap { url -> (URL, Date)? in
            guard url.pathExtension.lowercased() == "json",
                  url.lastPathComponent.lowercased().hasPrefix(kind.prefix),
                  let attr = try? url.resourceValues(forKeys: keys),
                  attr.isRegularFile == true, attr.isSymbolicLink != true else { return nil }
            return (url, attr.creationDate ?? attr.contentModificationDate ?? .distantPast)
        }
        .sorted { lhs, rhs in
            lhs.1 != rhs.1 ? lhs.1 > rhs.1 : lhs.0.lastPathComponent > rhs.0.lastPathComponent
        }

        let slice = backups.dropFirst(max(0, offset)).prefix(max(1, limit))
        let decoder = JSONDecoder()
        let entries = slice.compactMap { url, date -> Entry? in
            guard let data = try? read(url) else { return nil }
            switch kind {
            case .projects:
                guard let header = try? decoder.decode(StoryMetadata.self, from: data) else { return nil }
                return Entry(url: url, createdAt: date, title: header.project.name, projectName: nil, kind: kind)
            case .outputs:
                guard let header = try? decoder.decode(OutputMetadata.self, from: data) else { return nil }
                return Entry(url: url, createdAt: date, title: header.title, projectName: header.projectName, kind: kind)
            }
        }
        return Page(
            entries: entries,
            inspected: slice.count,
            unreadable: slice.count - entries.count,
            hasMore: max(0, offset) + slice.count < backups.count
        )
    }

    nonisolated static func read(_ url: URL) throws -> Data {
        let attr = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard attr.isRegularFile == true, attr.isSymbolicLink != true,
              let size = attr.fileSize, size > 0, size <= 32 * 1_024 * 1_024 else {
            throw ReadError.unreadable
        }
        return try Data(contentsOf: url, options: .mappedIfSafe)
    }

    nonisolated static func draftText(from url: URL) throws -> String {
        try decodeDraft(from: read(url)).outputText
    }

    private nonisolated static func decodeDraft(from data: Data) throws -> LocalGenerationOutputBackupPayload {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let output = try? decoder.decode(LocalGenerationOutputBackupPayload.self, from: data),
              !output.outputText.isEmpty else { throw ReadError.invalidDraft }
        return output
    }

    @MainActor
    static func restoreStoryCopy(
        from data: Data,
        into context: ModelContext,
        pendingDeletions: [SyncTombstone] = PendingSyncTombstoneStore.shared.all()
    ) throws -> StoryProject {
        guard let json = String(data: data, encoding: .utf8),
              case .success(let (payload, _)) = ProjectImportValidator.validate(jsonString: json),
              supportsIndependentCopy(payload) else { throw ReadError.invalidStory }
        let originalIDs = Set([payload.project.id, payload.project.lineageID].compactMap { $0?.lowercased() })
        guard !pendingDeletions.contains(where: { marker in
            marker.entityType == .project
                && [marker.localEntityID, marker.cloudEntityID].contains {
                    $0.map { originalIDs.contains($0.lowercased()) } ?? false
                }
        }) else { throw ReadError.markedDeleted }
        let project = ProjectImportMapper.map(payload, asIndependentRecoveryCopy: true)
        context.insert(project)
        do {
            try context.save()
            return project
        } catch {
            context.rollback()
            throw error
        }
    }

    @MainActor
    static func restoreDraftCopy(
        from data: Data,
        into context: ModelContext,
        pendingDeletions: [SyncTombstone] = PendingSyncTombstoneStore.shared.all()
    ) throws -> StoryProject {
        let draft = try decodeDraft(from: data)
        let outputIDs = Set([Optional(draft.localOutputID), draft.cloudGenerationOutputID].compactMap { $0?.lowercased() })
        let originalProjectID = draft.projectID?.lowercased()
        guard !pendingDeletions.contains(where: { marker in
            let markerIDs = [marker.localEntityID, marker.cloudEntityID].compactMap { $0?.lowercased() }
            switch marker.entityType {
            case .project:
                return originalProjectID.map { markerIDs.contains($0) } ?? false
            case .generationOutput:
                return markerIDs.contains(where: { outputIDs.contains($0) })
            default:
                return false
            }
        }) else { throw ReadError.markedDeleted }

        let oldName = draft.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = oldName.isEmpty ? "Recovered Draft" : "\(oldName) (Recovered Draft)"
        let project = StoryProject(name: name)
        // Preserve the selected text, not the original run, section, cloud
        // owner, source prompt, visibility, or publication identity.
        let output = GenerationOutput(title: draft.title, outputText: draft.outputText)
        project.generations = [output]
        context.insert(project)
        do {
            try context.save()
            return project
        } catch {
            context.rollback()
            throw error
        }
    }

    /// Refuse malformed internal section graphs rather than silently dropping
    /// a child or trying to save a cycle. The original file remains exportable.
    nonisolated static func supportsIndependentCopy(_ payload: ProjectImportExportPayload) -> Bool {
        for outline in payload.outlines {
            var parents: [String: String] = [:]
            var ids: Set<String> = []
            for section in outline.sections {
                if let id = section.id {
                    guard ids.insert(id).inserted else { return false }
                    if let parent = section.parentID { parents[id] = parent }
                } else if section.parentID != nil {
                    return false
                }
            }
            var validated: Set<String> = []
            for id in parents.keys {
                var visited: Set<String> = []
                var cursor: String? = id
                while let node = cursor, !validated.contains(node) {
                    guard ids.contains(node), visited.insert(node).inserted else { return false }
                    cursor = parents[node]
                }
                validated.formUnion(visited)
            }
        }
        return true
    }
}

private struct LocalBackupDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json, .plainText] }
    var data: Data

    init(data: Data = Data()) { self.data = data }
    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw LocalBackupCatalog.ReadError.unreadable }
        self.data = data
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

struct LocalBackupsView: View {
    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss
    var showsDone = false

    @State private var kind = LocalBackupCatalog.Kind.projects
    @State private var query = ""
    @State private var entries: [LocalBackupCatalog.Entry] = []
    @State private var selected: LocalBackupCatalog.Entry?
    @State private var offset = 0
    @State private var hasMore = false
    @State private var unreadable = 0
    @State private var loading = true
    @State private var operationInProgress = false
    @State private var loadToken = UUID()
    @State private var restoreStatus: String?
    @State private var errorMessage: String?
    @State private var exportDocument = LocalBackupDocument()
    @State private var exportType = UTType.json
    @State private var exportName = "storydonkey-backup"
    @State private var isExporting = false

    private var matching: [LocalBackupCatalog.Entry] {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return entries }
        return entries.filter {
            $0.title.localizedCaseInsensitiveContains(query)
                || ($0.projectName?.localizedCaseInsensitiveContains(query) ?? false)
        }
    }

    var body: some View {
        List {
            Section {
                Picker("Backup type", selection: $kind) {
                    ForEach(LocalBackupCatalog.Kind.allCases) { kind in
                        Text(kind.rawValue).tag(kind)
                    }
                }
                .pickerStyle(.segmented)
            } footer: {
                Text("Opening this list does not change your stories. Restore a story or draft as a separate copy.")
            }

            if let restoreStatus {
                Section {
                    Label(restoreStatus, systemImage: "checkmark.circle")
                }
            }

            Section {
                ForEach(matching) { entry in
                    Button {
                        selected = entry
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(entry.title.isEmpty ? "Untitled" : entry.title)
                                .foregroundStyle(CathedralTheme.Colors.primaryText)
                            if let project = entry.projectName, !project.isEmpty {
                                Text(project).font(.subheadline).foregroundStyle(.secondary)
                            }
                            if entry.createdAt > .distantPast {
                                Text(entry.createdAt, format: .dateTime.year().month().day().hour().minute().second())
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .disabled(operationInProgress)
                }

                if loading {
                    ProgressView("Reading backups…")
                } else if matching.isEmpty {
                    Text(entries.isEmpty ? "No readable backups in this list." : "No matching backups in the loaded versions.")
                        .foregroundStyle(.secondary)
                }

                if hasMore, !loading {
                    Button("Load Older Backups") {
                        Task { await loadPage(for: kind, reset: false) }
                    }
                }
            } footer: {
                if unreadable > 0 {
                    Text("\(unreadable) backup file(s) couldn’t be read. No files were removed.")
                } else if hasMore {
                    Text("Searches the loaded versions. Load older backups to check earlier versions.")
                }
            }
        }
        .navigationTitle("Local Backups")
        .searchable(text: $query, prompt: "Find a story or draft")
        .toolbar {
            if showsDone {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
            }
        }
        .task(id: kind) { await loadPage(for: kind, reset: true) }
        .confirmationDialog("Selected Backup", isPresented: Binding(
            get: { selected != nil },
            set: { if !$0 { selected = nil } }
        ), titleVisibility: .visible, presenting: selected) { entry in
            Button("Restore as a Separate Copy") { Task { await restore(entry) } }
            Button(entry.kind == .projects ? "Export Backup File" : "Export Draft as Text") {
                Task { await export(entry) }
            }
            Button("Cancel", role: .cancel) { selected = nil }
        } message: { entry in
            Text(entry.kind == .projects
                 ? "Restore “\(entry.title)” without replacing any current story or backup."
                 : "Restore “\(entry.title)” in a new story without changing or replacing any draft.")
        }
        .fileExporter(isPresented: $isExporting, document: exportDocument, contentType: exportType, defaultFilename: exportName) { result in
            if case .failure = result { errorMessage = "The backup couldn’t be exported." }
        }
        .alert("Backup Not Recovered", isPresented: Binding(
            get: { errorMessage != nil },
            set: { if !$0 { errorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { errorMessage = nil }
        } message: {
            Text(errorMessage ?? "An unknown backup error occurred.")
        }
    }

    @MainActor
    private func loadPage(for requestedKind: LocalBackupCatalog.Kind, reset: Bool) async {
        if reset {
            entries = []
            offset = 0
            hasMore = false
            unreadable = 0
        } else if loading { return }
        let startingOffset = offset
        let requestToken = UUID()
        loadToken = requestToken
        loading = true
        let page = await Task.detached(priority: .utility) {
            LocalBackupCatalog.load(kind: requestedKind, offset: startingOffset)
        }.value
        guard !Task.isCancelled, loadToken == requestToken, kind == requestedKind,
              offset == startingOffset else { return }
        let existingURLs = Set(entries.map(\.id))
        entries += page.entries.filter { !existingURLs.contains($0.id) }
        offset += page.inspected
        unreadable += page.unreadable
        hasMore = page.hasMore
        loading = false
    }

    @MainActor
    private func restore(_ entry: LocalBackupCatalog.Entry) async {
        guard !operationInProgress else { return }
        operationInProgress = true
        defer { operationInProgress = false }
        do {
            let data = try await Task.detached(priority: .utility) { try LocalBackupCatalog.read(entry.url) }.value
            // Separate transaction: a failed restore must not roll back edits
            // in any currently displayed project.
            let recoveryContext = ModelContext(modelContext.container)
            let copy = try entry.kind == .projects
                ? LocalBackupCatalog.restoreStoryCopy(from: data, into: recoveryContext)
                : LocalBackupCatalog.restoreDraftCopy(from: data, into: recoveryContext)
            restoreStatus = "Saved “\(copy.name)” as a separate local story."
        } catch {
            errorMessage = (error as? LocalBackupCatalog.ReadError)?.errorDescription
                ?? "A new story copy couldn’t be saved. Your existing stories and backups were not changed."
        }
    }

    @MainActor
    private func export(_ entry: LocalBackupCatalog.Entry) async {
        guard !operationInProgress else { return }
        operationInProgress = true
        defer { operationInProgress = false }
        do {
            let data = try await Task.detached(priority: .utility) {
                switch entry.kind {
                case .projects: return try LocalBackupCatalog.read(entry.url)
                case .outputs: return Data(try LocalBackupCatalog.draftText(from: entry.url).utf8)
                }
            }.value
            exportDocument = LocalBackupDocument(data: data)
            exportType = entry.kind == .projects ? .json : .plainText
            exportName = entry.kind == .projects ? "storydonkey-project-backup" : "storydonkey-recovered-draft"
            isExporting = true
        } catch {
            errorMessage = "This backup couldn’t be read for export."
        }
    }
}
