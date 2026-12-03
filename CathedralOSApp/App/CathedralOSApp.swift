import SwiftUI
import SwiftData
import os

@main
struct CathedralOSApp: App {

    private let persistenceBootstrap: PersistenceBootstrapResult

    // MARK: StoreKit transaction listener
    // Starts at app launch to handle renewals, revocations, and refunds
    // while the app is running. The listener runs for the lifetime of the app.
    //
    // Backend validation and the credit ledger are authoritative for monetized
    // purchases; local StoreKit state is only a responsive UI projection.
    // See docs/storekit-entitlements.md.

    init() {
        // Production purchases must be server-validated before the transaction
        // is finished or the UI reports that credits were updated.
        StoreKitEntitlementService.shared.validationService =
            BackendStoreKitValidationService(authService: BackendAuthService.shared)
        StoreKitEntitlementService.shared.startTransactionListener()
        persistenceBootstrap = PersistenceBootstrap.bootstrap()
        PersistenceLaunchDiagnosticsStore.shared.update(persistenceBootstrap.diagnostics)
    }

    var body: some Scene {
        WindowGroup {
            if let container = persistenceBootstrap.container {
                AppRootView(
                    firstLaunchAfterUpdate: persistenceBootstrap.firstLaunchAfterUpdate,
                    recoveryContext: persistenceBootstrap.recoveryContext
                )
                .modelContainer(container)
            } else {
                PersistenceFailureView(message: persistenceBootstrap.blockingMessage)
            }
        }
    }
}

private struct AppRootView: View {
    @Environment(\.modelContext) private var modelContext
    @ObservedObject private var durabilityCoordinator: DataDurabilityCoordinator = .shared

    let firstLaunchAfterUpdate: Bool
    let recoveryContext: PersistenceRecoveryContext?

    @State private var hasRunLaunchTasks = false
    @State private var syncSplashTimedOut = false
    @State private var selectedTab = 0
    @State private var projectCreationIntent: ProjectCreationIntent?

    var body: some View {
        ZStack {
            TabView(selection: $selectedTab) {
                HomeView(
                    onWriteQuickStory: {
                        projectCreationIntent = .quickStory
                        selectedTab = 1
                    },
                    onBuildNovel: {
                        projectCreationIntent = .novel
                        selectedTab = 1
                    }
                )
                    .tabItem {
                        Label("Home", systemImage: "house")
                    }
                    .tag(0)
                ProjectsListView(creationIntent: $projectCreationIntent)
                    .tabItem {
                        Label("My Stories", systemImage: "books.vertical")
                    }
                    .tag(1)
                if PublicSharingServiceConfiguration.isEnabled {
                    SharedOutputsView()
                        .tabItem {
                            Label("Shared", systemImage: "globe")
                        }
                        .tag(2)
                }
                AccountView(recoveryContext: recoveryContext)
                    .tabItem {
                        Label("Account", systemImage: "person.circle")
                    }
                    .tag(PublicSharingServiceConfiguration.isEnabled ? 3 : 2)
            }
            .tint(CathedralTheme.Colors.accent)

            if showsLaunchSyncSplash {
                SyncSplashView()
                    .transition(.opacity)
                    .zIndex(1)
            }
        }
        .animation(.easeInOut(duration: 0.45), value: showsLaunchSyncSplash)
        .task(id: isSyncOperationActive) {
            syncSplashTimedOut = false
            guard isSyncOperationActive else { return }
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            guard !Task.isCancelled else { return }
            syncSplashTimedOut = true
        }
        .task {
            guard !hasRunLaunchTasks else { return }
            hasRunLaunchTasks = true
            Task.detached(priority: .utility) {
                try? await KokoroModelProvisioner.shared.provision { _ in }
            }
            await performLaunchRecoveryTasks()
        }
    }

    private var isSyncOperationActive: Bool {
        switch durabilityCoordinator.operationState {
        case .running(.appLaunch), .running(.signIn), .running(.restoreAll):
            return true
        default:
            return false
        }
    }

    private var showsLaunchSyncSplash: Bool {
        isSyncOperationActive && !syncSplashTimedOut
    }

    private func performLaunchRecoveryTasks() async {
        // Proactively refresh the JWT before any data durability work. Eliminates
        // the cold-launch 401/PGRST303 "JWT expired" window: the stored JWT in the
        // keychain may be past its TTL by the time the first PostgREST query runs.
        // Mid-session expiry is still handled by
        // AuthSessionResolver.retryOnceAfterExpiredJWT.
        _ = try? await AuthSessionResolver.shared.refreshSessionIfNeeded()
        let launchResult = await DataDurabilityCoordinator.shared.performAppLaunch(
            context: modelContext,
            isFirstLaunchAfterUpdate: firstLaunchAfterUpdate,
            recoveryContext: recoveryContext
        )

        // A successful authoritative restore has made the fallback store the
        // repaired local source. Persist that store as the next launch target;
        // otherwise bootstrap retries the damaged primary SQLite file forever
        // and sends the user back into Recovery DB on every app open.
        if launchResult.succeeded,
           recoveryContext != nil,
           DataDurabilityCoordinator.shared.recoveryState == .ready,
           let recoveryStoreURL = recoveryContext?.recoveryStoreURL {
            PersistenceBootstrap.promoteRecoveredStore(recoveryStoreURL)
        }

        // Reattach Accept All only after app launch has completed its
        // restore-first gate. A persisted job must never make output/project
        // uploads race ahead of authoritative recovery.
        if launchResult.succeeded {
            DataDurabilityCoordinator.shared.resumeAcceptAllIfNeeded(context: modelContext)
            DataDurabilityCoordinator.shared.resumeAllSuggestionRuns()
        }

        // PR #286: sync-on-launch hook (follow-up to PR #285). Catches arcs
        // that were created before the sync fix wired up — beats stayed local-only
        // in iOS SwiftData, and any accept against those arcs hit the FK violation
        // server-side. Sync runs once per launch; future enhancements (foreground
        // hook, scenePhase observer) can be follow-ups if needed. Recovery must
        // be ready first because StoryArcSyncService is upload-capable too.
        if launchResult.succeeded,
           BackendAuthService.shared.authState.isSignedIn,
           DataDurabilityCoordinator.shared.isRecoveryReadyForUploads {
            await syncUnsyncedArcs()
        }
    }

    /// Sync any StoryArc whose beats never reached the server (lastSyncedAt == nil).
    /// Best-effort: failures are logged but don't block app launch. Arcs without a
    /// parent project are skipped (orphans — no server-side target to upsert).
    private func syncUnsyncedArcs() async {
        let descriptor = FetchDescriptor<StoryArc>()
        let allArcs = (try? modelContext.fetch(descriptor)) ?? []
        let unsyncedArcs = allArcs.filter { $0.lastSyncedAt == nil }
        guard !unsyncedArcs.isEmpty else { return }

        let service = StoryArcSyncService()
        for arc in unsyncedArcs {
            guard arc.project != nil else { continue }
            do {
                _ = try await service.syncArc(arc: arc, modelContext: modelContext)
                arc.lastSyncedAt = Date()
            } catch {
                print("[CathedralOSApp] sync-on-launch failed for arc \(arc.id): \(error)")
            }
        }
    }
}

// MARK: - Persistence launch diagnostics

struct PersistenceLaunchDiagnostics {
    let projectCount: Int?
    let generationCount: Int?
    let swiftDataStoreURL: String?
    let appVersion: String
    let appBuild: String
    let firstLaunchAfterUpdate: Bool
    let failedToLoadStore: Bool
    let storeLoadErrorMessage: String?
}

final class PersistenceLaunchDiagnosticsStore {
    static let shared = PersistenceLaunchDiagnosticsStore()
    private(set) var latest = PersistenceLaunchDiagnostics(
        projectCount: nil,
        generationCount: nil,
        swiftDataStoreURL: nil,
        appVersion: "?",
        appBuild: "?",
        firstLaunchAfterUpdate: false,
        failedToLoadStore: false,
        storeLoadErrorMessage: nil
    )

    private init() {}

    func update(_ diagnostics: PersistenceLaunchDiagnostics) {
        latest = diagnostics
    }
}

struct PersistenceBootstrapResult {
    enum Mode {
        case normal
        case recovery(primaryStoreFailed: Bool)
    }

    let mode: Mode
    let container: ModelContainer?
    let primaryStoreURL: URL
    let recoveryStoreURL: URL?
    let preservedArtifactDirectory: URL?
    let storeLoadErrorMessage: String?
    let firstLaunchAfterUpdate: Bool
    let appVersion: String
    let appBuild: String
    let projectCount: Int?
    let generationCount: Int?

    var recoveryContext: PersistenceRecoveryContext? {
        guard case .recovery = mode else { return nil }
        return PersistenceRecoveryContext(
            primaryStoreURL: primaryStoreURL,
            recoveryStoreURL: recoveryStoreURL,
            preservedArtifactDirectory: preservedArtifactDirectory,
            storeLoadErrorMessage: storeLoadErrorMessage
        )
    }

    var diagnostics: PersistenceLaunchDiagnostics {
        let failedToLoadStore: Bool
        switch mode {
        case .normal:
            failedToLoadStore = false
        case .recovery(let primaryStoreFailed):
            failedToLoadStore = primaryStoreFailed
        }
        return PersistenceLaunchDiagnostics(
            projectCount: projectCount,
            generationCount: generationCount,
            swiftDataStoreURL: primaryStoreURL.path,
            appVersion: appVersion,
            appBuild: appBuild,
            firstLaunchAfterUpdate: firstLaunchAfterUpdate,
            failedToLoadStore: failedToLoadStore,
            storeLoadErrorMessage: storeLoadErrorMessage
        )
    }

    var blockingMessage: String {
        let header = "Your local project database could not be opened."
        let body = "Do not reinstall the app. Capture this error message and contact support for recovery guidance."
        if let storeLoadErrorMessage {
            return "\(header)\n\(body)\nError: \(storeLoadErrorMessage)"
        }
        return "\(header)\n\(body)"
    }
}

enum PersistenceBootstrap {
    private static let logger = Logger(subsystem: "CathedralOS", category: "Persistence")
    private static let lastSeenBuildDefaultsKey = "cathedralos.last_seen_app_build"
    private static let activeStoreURLDefaultsKey = "cathedralos.active_store_url"
    private static let recoveryFolderName = "SwiftDataRecovery"

    static func bootstrap() -> PersistenceBootstrapResult {
        let info = Bundle.main.infoDictionary
        let appVersion = info?["CFBundleShortVersionString"] as? String ?? "?"
        let appBuild = info?["CFBundleVersion"] as? String ?? "?"
        let defaults = UserDefaults.standard
        let previousBuild = defaults.string(forKey: lastSeenBuildDefaultsKey)
        let firstLaunchAfterUpdate = previousBuild != nil && previousBuild != appBuild
        defaults.set(appBuild, forKey: lastSeenBuildDefaultsKey)

        let primaryStoreURL = defaultStoreURL()
        let storeURL = selectedStoreURL(defaultStoreURL: primaryStoreURL)
        let schema = Schema([
            Role.self, Domain.self, Goal.self, Constraint.self,
            CathedralProfile.self, Secret.self,
            StoryProject.self, ProjectSetting.self, StoryCharacter.self,
            StorySpark.self, Aftertaste.self, PromptPack.self,
            StoryRelationship.self, ThemeQuestion.self, Motif.self,
            GenerationOutput.self,
            // Novel-building (Phase 0/1, see docs/novel-building.md)
            StoryArc.self, StoryArcBeat.self,
            Outline.self, OutlineSection.self
        ])

        do {
            let configuration = ModelConfiguration(url: storeURL)
            let container = try ModelContainer(for: schema, configurations: configuration)
            let context = ModelContext(container)
            let projectCount = try? context.fetchCount(FetchDescriptor<StoryProject>())
            let generationCount = try? context.fetchCount(FetchDescriptor<GenerationOutput>())

            logger.log(
                "Persistence diagnostics: version=\(appVersion, privacy: .public) build=\(appBuild, privacy: .public) firstLaunchAfterUpdate=\(firstLaunchAfterUpdate, privacy: .public) projects=\(projectCount ?? -1, privacy: .public) generations=\(generationCount ?? -1, privacy: .public) storeURL=\(storeURL.path, privacy: .public)"
            )

            return PersistenceBootstrapResult(
                mode: .normal,
                container: container,
                primaryStoreURL: storeURL,
                recoveryStoreURL: nil,
                preservedArtifactDirectory: nil,
                storeLoadErrorMessage: nil,
                firstLaunchAfterUpdate: firstLaunchAfterUpdate,
                appVersion: appVersion,
                appBuild: appBuild,
                projectCount: projectCount,
                generationCount: generationCount
            )
        } catch {
            let preservedArtifactDirectory = preserveStoreArtifacts(storeURL: storeURL)
            logger.error(
                "SwiftData store failed to load at \(storeURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )

            let fallbackStoreURL = recoveryStoreURL(primaryStoreURL: storeURL)
            do {
                let fallbackConfiguration = ModelConfiguration(url: fallbackStoreURL)
                let fallbackContainer = try ModelContainer(for: schema, configurations: fallbackConfiguration)
                logger.log(
                    "Loaded fallback SwiftData recovery store at \(fallbackStoreURL.path, privacy: .public)"
                )
                return PersistenceBootstrapResult(
                    mode: .recovery(primaryStoreFailed: true),
                    container: fallbackContainer,
                    primaryStoreURL: storeURL,
                    recoveryStoreURL: fallbackStoreURL,
                    preservedArtifactDirectory: preservedArtifactDirectory,
                    storeLoadErrorMessage: error.localizedDescription,
                    firstLaunchAfterUpdate: firstLaunchAfterUpdate,
                    appVersion: appVersion,
                    appBuild: appBuild,
                    projectCount: nil,
                    generationCount: nil
                )
            } catch {
                logger.error(
                    "SwiftData fallback recovery store failed to load at \(fallbackStoreURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
            }

            return PersistenceBootstrapResult(
                mode: .recovery(primaryStoreFailed: true),
                container: nil,
                primaryStoreURL: storeURL,
                recoveryStoreURL: fallbackStoreURL,
                preservedArtifactDirectory: preservedArtifactDirectory,
                storeLoadErrorMessage: error.localizedDescription,
                firstLaunchAfterUpdate: firstLaunchAfterUpdate,
                appVersion: appVersion,
                appBuild: appBuild,
                projectCount: nil,
                generationCount: nil
            )
        }
    }

    /// Makes a successfully restored fallback store the next normal launch
    /// target. The damaged primary remains preserved under SwiftDataRecovery
    /// for diagnostics/manual extraction; it is never overwritten in place.
    static func promoteRecoveredStore(
        _ recoveryStoreURL: URL,
        defaults: UserDefaults = .standard
    ) {
        guard FileManager.default.fileExists(atPath: recoveryStoreURL.path) else {
            logger.error("Cannot promote missing recovery store at \(recoveryStoreURL.path, privacy: .public)")
            return
        }
        defaults.set(recoveryStoreURL.path, forKey: activeStoreURLDefaultsKey)
        logger.log("Promoted recovered SwiftData store for next launch: \(recoveryStoreURL.path, privacy: .public)")
    }

    static func clearSelectedStoreSelection(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: activeStoreURLDefaultsKey)
    }

    static func selectedStoreURL(
        defaultStoreURL: URL,
        defaults: UserDefaults = .standard
    ) -> URL {
        guard let activePath = defaults.string(forKey: activeStoreURLDefaultsKey),
              !activePath.isEmpty else {
            return defaultStoreURL
        }
        let activeURL = URL(fileURLWithPath: activePath)
        guard FileManager.default.fileExists(atPath: activeURL.path) else {
            defaults.removeObject(forKey: activeStoreURLDefaultsKey)
            return defaultStoreURL
        }
        return activeURL
    }

    private static func defaultStoreURL() -> URL {
        let fileManager = FileManager.default
        let appSupport = (try? fileManager.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )) ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        return appSupport.appendingPathComponent("CathedralOS.sqlite")
    }

    private static func preserveStoreArtifacts(storeURL: URL) -> URL {
        let fileManager = FileManager.default
        let timestamp = Int(Date().timeIntervalSince1970)
        let recoveryDirectory = storeURL.deletingLastPathComponent().appendingPathComponent(recoveryFolderName, isDirectory: true)
        if !fileManager.fileExists(atPath: recoveryDirectory.path) {
            try? fileManager.createDirectory(at: recoveryDirectory, withIntermediateDirectories: true)
        }

        let artifactURLs = [storeURL] + sidecarURLs(for: storeURL)
        for source in artifactURLs where fileManager.fileExists(atPath: source.path) {
            let destination = recoveryDirectory.appendingPathComponent("\(source.lastPathComponent).failed-migration-\(timestamp)")
            guard !fileManager.fileExists(atPath: destination.path) else { continue }
            try? fileManager.copyItem(at: source, to: destination)
        }
        return recoveryDirectory
    }

    private static func recoveryStoreURL(primaryStoreURL: URL) -> URL {
        let fileManager = FileManager.default
        let baseDirectory = primaryStoreURL.deletingLastPathComponent()
        let preferred = baseDirectory.appendingPathComponent("CathedralOS-Recovery.sqlite")
        if !fileManager.fileExists(atPath: preferred.path) {
            return preferred
        }
        let timestamp = Int(Date().timeIntervalSince1970)
        return baseDirectory.appendingPathComponent("CathedralOS-Recovered-\(timestamp).sqlite")
    }

    private static func sidecarURLs(for storeURL: URL) -> [URL] {
        [
            URL(fileURLWithPath: storeURL.path + "-shm"),
            URL(fileURLWithPath: storeURL.path + "-wal")
        ]
    }
}

struct PersistenceRecoveryContext {
    let primaryStoreURL: URL
    let recoveryStoreURL: URL?
    let preservedArtifactDirectory: URL?
    let storeLoadErrorMessage: String?
}

private struct RecoveryModeView: View {
    @Environment(\.modelContext) private var modelContext

    let context: PersistenceRecoveryContext

    @State private var authState: AuthState = .unknown
    @State private var statusMessage: String?
    @State private var errorMessage: String?
    @State private var isWorking = false

    private let authService: any AuthService = BackendAuthService.shared
    private let outputSyncService: any GenerationOutputSyncServiceProtocol = SupabaseGenerationOutputSyncService.shared

    var body: some View {
        NavigationStack {
            List {
                Section("Recovery Mode") {
                    Text("Your original SwiftData store could not be opened, so CathedralOS started with a clean recovery database.")
                        .font(.caption)
                        .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    if let recoveryStoreURL = context.recoveryStoreURL {
                        Text("Recovery store: \(recoveryStoreURL.lastPathComponent)")
                            .font(.caption)
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                    if let preservedArtifactDirectory = context.preservedArtifactDirectory {
                        Text("Preserved artifacts: \(preservedArtifactDirectory.path)")
                            .font(.caption2)
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                    if let storeLoadErrorMessage = context.storeLoadErrorMessage {
                        Text("Original load error: \(storeLoadErrorMessage)")
                            .font(.caption2)
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                }

                Section("Account") {
                    if authState.isSignedIn {
                        Label("Signed in", systemImage: "checkmark.circle.fill")
                            .foregroundStyle(CathedralTheme.Colors.accent)
                    } else {
                        Button {
                            Task { await signInWithApple() }
                        } label: {
                            Label("Sign in with Apple", systemImage: "applelogo")
                        }
                        .disabled(isWorking || !SupabaseConfiguration.isConfigured)
                    }
                }

                Section("Restore Projects") {
                    Button {
                        restoreProjectsFromLocalBackup()
                    } label: {
                        Label("Restore Latest Local Project Backup", systemImage: "clock.arrow.circlepath")
                    }
                    .disabled(isWorking)

                    Button {
                        Task { await restoreProjectsFromCloud() }
                    } label: {
                        Label("Restore Projects from Cloud", systemImage: "icloud.and.arrow.down")
                    }
                    .disabled(isWorking)
                }

                Section("Restore Generated Outputs") {
                    Button {
                        restoreOutputsFromLocalBackup()
                    } label: {
                        Label("Restore Outputs from Local Backup", systemImage: "externaldrive.badge.timemachine")
                    }
                    .disabled(isWorking)

                    Button {
                        Task { await restoreOutputsFromCloud() }
                    } label: {
                        Label("Restore Outputs from Cloud", systemImage: "icloud.and.arrow.down")
                    }
                    .disabled(isWorking)
                }

                if let statusMessage {
                    Section("Status") {
                        Text(statusMessage)
                            .font(.caption)
                            .foregroundStyle(CathedralTheme.Colors.accent)
                    }
                }
                if let errorMessage {
                    Section("Error") {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(CathedralTheme.Colors.destructive)
                    }
                }
            }
            .navigationTitle("Recovery")
            .navigationBarTitleDisplayMode(.large)
            .task {
                await authService.checkSession()
                authState = authService.authState
            }
        }
    }

    private func signInWithApple() async {
        statusMessage = nil
        errorMessage = nil
        isWorking = true
        defer { isWorking = false }
        do {
            try await authService.signInWithApple()
            authState = authService.authState
            statusMessage = "Signed in. You can now restore cloud data."
        } catch AuthServiceError.cancelled {
            statusMessage = "Sign in cancelled."
        } catch {
            errorMessage = (error as? AuthServiceError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func restoreProjectsFromLocalBackup() {
        statusMessage = nil
        errorMessage = nil
        do {
            _ = try LocalProjectBackupService.shared.restoreLatestProject(into: modelContext)
            statusMessage = "A local project backup was restored."
        } catch {
            errorMessage = (error as? LocalProjectBackupError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func restoreOutputsFromLocalBackup() {
        statusMessage = nil
        errorMessage = nil
        do {
            let restoredCount = try LocalGenerationOutputBackupService.shared.restoreLatestOutputs(into: modelContext)
            statusMessage = restoredCount == 1
                ? "Restored 1 generated output from local backup."
                : "Restored \(restoredCount) generated outputs from local backup."
        } catch {
            errorMessage = (error as? LocalGenerationOutputBackupError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func restoreProjectsFromCloud() async {
        statusMessage = nil
        errorMessage = nil
        isWorking = true
        defer { isWorking = false }
        do {
            guard await ensureSignedIn() else {
                errorMessage = "Sign in is required to restore cloud projects."
                return
            }
            let report = try await ProjectCloudSyncService.shared.restoreAllProjects(into: modelContext)
            statusMessage = report.summaryMessage
        } catch {
            let message = (error as? ProjectCloudSyncError)?.errorDescription ?? error.localizedDescription
            if AuthSessionResolver.isSessionExpiredError(error)
                || message.localizedCaseInsensitiveContains("jwt expired")
                || message.localizedCaseInsensitiveContains("pgrst303")
                || message.localizedCaseInsensitiveContains("session expired") {
                errorMessage = "Session expired. Please sign out and sign back in."
            } else {
                errorMessage = message
            }
        }
    }

    private func restoreOutputsFromCloud() async {
        statusMessage = nil
        errorMessage = nil
        isWorking = true
        defer { isWorking = false }
        do {
            guard await ensureSignedIn() else {
                errorMessage = "Sign in is required to restore cloud outputs."
                return
            }
            try await outputSyncService.pullOutputs(into: modelContext)
            statusMessage = "Generated outputs restored from cloud."
        } catch {
            let message = (error as? GenerationOutputSyncError)?.errorDescription ?? error.localizedDescription
            if AuthSessionResolver.isSessionExpiredError(error)
                || message.localizedCaseInsensitiveContains("jwt expired")
                || message.localizedCaseInsensitiveContains("pgrst303")
                || message.localizedCaseInsensitiveContains("session expired") {
                errorMessage = "Session expired. Please sign out and sign back in."
            } else {
                errorMessage = message
            }
        }
    }

    private func ensureSignedIn() async -> Bool {
        if case .unknown = authService.authState {
            await authService.checkSession()
        }
        authState = authService.authState
        return authState.isSignedIn
    }
}

private struct SyncSplashView: View {
    private let cinematicCharcoal = Color(red: 0.055, green: 0.052, blue: 0.048)
    private let warmCharcoal = Color(red: 0.13, green: 0.115, blue: 0.095)
    private let softWarmGray = Color(red: 0.91, green: 0.88, blue: 0.81)
    private let amberHighlight = Color(red: 0.88, green: 0.54, blue: 0.22)

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                // A tonal, full-screen backdrop keeps the splash cinematic
                // without turning the experience into a generic system sheet.
                LinearGradient(
                    colors: [cinematicCharcoal, warmCharcoal, Color(red: 0.075, green: 0.085, blue: 0.09)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                .ignoresSafeArea()

                // A restrained amber lift echoes the sunset artwork without
                // competing with its warm highlights.
                RadialGradient(
                    colors: [amberHighlight.opacity(0.16), .clear],
                    center: .bottomTrailing,
                    startRadius: 8,
                    endRadius: max(proxy.size.width, proxy.size.height) * 0.9
                )
                .ignoresSafeArea()

                VStack(spacing: CathedralTheme.Spacing.sm) {
                    Image("StoryDonkeySplash")
                        .resizable()
                        .scaledToFit()
                        .frame(
                            width: min(proxy.size.width - 64, 320),
                            height: min(proxy.size.height * 0.42, 360)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .shadow(color: .black.opacity(0.48), radius: 24, y: 12)

                    ProgressView()
                        .tint(amberHighlight)
                    Text("Syncing your stories…")
                        .font(CathedralTheme.Typography.body(16, weight: .semibold))
                        .foregroundStyle(softWarmGray)
                }
                .padding(CathedralTheme.Spacing.lg)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Syncing your stories")
    }
}

private struct PersistenceFailureView: View {
    let message: String

    var body: some View {
        VStack(spacing: CathedralTheme.Spacing.lg) {
            Image(systemName: "externaldrive.badge.exclamationmark")
                .font(.system(size: 48, weight: .light))
                .foregroundStyle(CathedralTheme.Colors.destructive)
            Text("Recovery Required")
                .font(CathedralTheme.Typography.headline(22))
                .foregroundStyle(CathedralTheme.Colors.primaryText)
            Text(message)
                .font(CathedralTheme.Typography.body())
                .multilineTextAlignment(.center)
                .foregroundStyle(CathedralTheme.Colors.secondaryText)
                .padding(.horizontal, CathedralTheme.Spacing.xl)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CathedralTheme.Colors.background.ignoresSafeArea())
    }
}



