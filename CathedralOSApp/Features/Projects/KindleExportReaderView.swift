import Foundation
import AVFoundation
import MediaPlayer
import UIKit
import ReadiumNavigator
import ReadiumShared
import ReadiumStreamer
import SwiftUI

enum EPUBNarrationProvider: String, CaseIterable {
    case kokoro
    case apple

    var title: String { rawValue.capitalized }
}

enum EPUBNarrationTransitionIntent: Equatable {
    case stopped
    case paused
    case playing

    var shouldPlay: Bool { self == .playing }
    var shouldPrepare: Bool { self == .paused }
}

enum KokoroNarrationCheckpoint: Equatable {
    case completed(Locator)
    case partial(Locator)

    var locator: Locator {
        switch self {
        case let .completed(locator), let .partial(locator): return locator
        }
    }
}

enum KokoroNarrationResumePolicy {
    static func contentStart(
        manualNavigation: Locator?,
        explicitCheckpoint: Locator?,
        narrationCheckpoint: Locator?,
        visualLocation: Locator?
    ) -> Locator? {
        manualNavigation ?? explicitCheckpoint ?? narrationCheckpoint ?? visualLocation
    }

    static func resumeAfter(
        manualNavigation: Locator?,
        explicitCheckpoint: Locator?,
        narrationCheckpoint: Locator?,
        checkpoint: KokoroNarrationCheckpoint?
    ) -> Locator? {
        guard manualNavigation == nil else { return nil }
        if let checkpoint {
            if case let .completed(locator) = checkpoint { return locator }
            return nil
        }
        return explicitCheckpoint ?? narrationCheckpoint
    }
}

@MainActor
private final class EPUBSpeechModel: ObservableObject {
    enum State: Equatable {
        case unavailable
        case ready
        case playing
        case paused
    }

    @Published var state: State = .unavailable
    @Published var voices: [TTSVoice] = []
    @Published var selectedVoiceIdentifier: String?
    @Published var provider: EPUBNarrationProvider = .kokoro
    @Published var kokoroNarrationVoice: VoiceStyle = .afHeart
    @Published var kokoroDialogueVoice: VoiceStyle = .afBella
    @Published var kokoroDownloadRequired = false
    @Published var kokoroDownloadProgress = 0.0
    @Published var kokoroFailureMessage: String?
    @Published var kokoroSupported = true
    weak var reader: ReadiumEPUBViewController?

    var isAvailable: Bool { state != .unavailable }

    func toggle() {
        reader?.toggleSpeech()
    }

    func stop() {
        reader?.stopSpeech()
    }

    func selectVoice(_ voice: TTSVoice) {
        selectedVoiceIdentifier = voice.identifier
        UserDefaults.standard.set(voice.identifier, forKey: "cathedralos.reader.voice")
        reader?.selectVoice(voice)
    }

    func selectProvider(_ provider: EPUBNarrationProvider) {
        if let reader {
            reader.selectProvider(provider)
        } else {
            self.provider = provider
            UserDefaults.standard.set(provider.rawValue, forKey: "cathedralos.reader.narration-provider")
        }
    }

    func selectKokoroNarrationVoice(_ voice: VoiceStyle) {
        kokoroNarrationVoice = voice
        UserDefaults.standard.set(voice.rawValue, forKey: "cathedralos.reader.kokoro-narration-voice")
        reader?.selectKokoroNarrationVoice(voice)
    }

    func selectKokoroDialogueVoice(_ voice: VoiceStyle) {
        kokoroDialogueVoice = voice
        UserDefaults.standard.set(voice.rawValue, forKey: "cathedralos.reader.kokoro-dialogue-voice")
        reader?.selectKokoroDialogueVoice(voice)
    }
}

/// In-app EPUB reader backed by Readium's EPUB navigator.
///
/// Limited to read/share — no library, bookmark, or highlight features.
struct KindleExportReaderView: View {
    let fileURL: URL
    let bookTitle: String
    let publicationKey: String?

    @Environment(\.dismiss) private var dismiss
    @State private var loadError: String?
    @State private var showingVoicePicker = false
    @State private var showingProviderPicker = false
    @StateObject private var speech = EPUBSpeechModel()

    init(fileURL: URL, bookTitle: String, publicationKey: String? = nil) {
        self.fileURL = fileURL
        self.bookTitle = bookTitle
        self.publicationKey = publicationKey
    }

    @ViewBuilder
    private func voiceRow(_ label: String, selected: Bool) -> some View {
        HStack {
            Text(label).foregroundStyle(.primary)
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
        }
    }

    private func kokoroVoiceButton(_ voice: VoiceStyle, dialogue: Bool) -> some View {
        Button {
            if dialogue {
                speech.selectKokoroDialogueVoice(voice)
            } else {
                speech.selectKokoroNarrationVoice(voice)
            }
        } label: {
            voiceRow(
                voice.displayName,
                selected: dialogue
                    ? voice == speech.kokoroDialogueVoice
                    : voice == speech.kokoroNarrationVoice
            )
        }
    }

    var body: some View {
        NavigationStack {
            ReadiumEPUBView(fileURL: fileURL, bookTitle: bookTitle, speech: speech, publicationKey: publicationKey) { message in
                loadError = message
            }
            .ignoresSafeArea()
            .navigationTitle(bookTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        speech.stop()
                        dismiss()
                    }
                }
                if speech.isAvailable {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button {
                            showingProviderPicker = true
                        } label: {
                            Label(speech.provider.title, systemImage: "waveform")
                        }
                        if speech.provider == .kokoro || !speech.voices.isEmpty {
                            Button {
                                showingVoicePicker = true
                            } label: {
                                Label("Voice", systemImage: "person.wave.2")
                            }
                        }
                        Button {
                            speech.toggle()
                        } label: {
                            Label(
                                speech.state == .playing ? "Pause" : "Listen",
                                systemImage: speech.state == .playing ? "pause.fill" : "play.fill"
                            )
                        }
                        Button {
                            speech.stop()
                        } label: {
                            Label("Stop", systemImage: "stop.fill")
                        }
                        .disabled(speech.state == .ready)
                        if speech.kokoroDownloadProgress > 0 && speech.kokoroDownloadProgress < 1 {
                            ProgressView(value: speech.kokoroDownloadProgress)
                                .frame(width: 70)
                        }
                    }
                }
            }
            .alert("Unable to open EPUB", isPresented: .constant(loadError != nil)) {
                Button("Done") {
                    loadError = nil
                    dismiss()
                }
            } message: {
                Text(loadError ?? "The EPUB could not be opened.")
            }
            .alert("Kokoro narration stopped", isPresented: Binding(
                get: { speech.kokoroFailureMessage != nil },
                set: { if !$0 { speech.kokoroFailureMessage = nil } }
            )) {
                Button("Use Apple narration") {
                    speech.reader?.acceptAppleFallback()
                }
                Button("Dismiss", role: .cancel) {
                    speech.kokoroFailureMessage = nil
                }
            } message: {
                Text(speech.kokoroFailureMessage ?? "Kokoro narration stopped.")
            }
            .sheet(isPresented: $showingVoicePicker) {
                NavigationStack {
                    Group {
                        if speech.provider == .kokoro {
                            List {
                                Section("Narration voice") {
                                    ForEach(VoiceStyle.allCases, id: \.self) { voice in
                                        kokoroVoiceButton(voice, dialogue: false)
                                    }
                                }
                                Section("Dialogue voice") {
                                    ForEach(VoiceStyle.allCases, id: \.self) { voice in
                                        kokoroVoiceButton(voice, dialogue: true)
                                    }
                                }
                            }
                        } else {
                            List(speech.voices, id: \.identifier) { voice in
                                Button {
                                    speech.selectVoice(voice)
                                    showingVoicePicker = false
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(voice.name).foregroundStyle(.primary)
                                            Text("\(voice.language.code.bcp47) · \(voice.qualityLabel)")
                                                .font(.caption).foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        if voice.identifier == speech.selectedVoiceIdentifier { Image(systemName: "checkmark").foregroundStyle(.tint) }
                                    }
                                }
                            }
                        }
                    }
                    .navigationTitle("Narrator Voice")
                    .navigationBarTitleDisplayMode(.inline)
                }
                .presentationDetents([.medium, .large])
            }
            .confirmationDialog(
                "Download Kokoro narration model?",
                isPresented: $speech.kokoroDownloadRequired,
                titleVisibility: .visible
            ) {
                Button("Download (~159 MB)") {
                    speech.reader?.confirmKokoroDownload()
                }
                Button("Use Apple narration") {
                    speech.selectProvider(.apple)
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Kokoro runs on this iPhone after a one-time model download. You can use Apple narration while it is unavailable.")
            }
            .sheet(isPresented: $showingProviderPicker) {
                NavigationStack {
                    List(EPUBNarrationProvider.allCases.filter { $0 == .apple || speech.kokoroSupported }, id: \.self) { provider in
                        Button {
                            speech.selectProvider(provider)
                            showingProviderPicker = false
                        } label: {
                            HStack {
                                Text(provider.title)
                                Spacer()
                                if provider == speech.provider { Image(systemName: "checkmark") }
                            }
                        }
                    }
                    .navigationTitle("Narration Provider")
                    .navigationBarTitleDisplayMode(.inline)
                }
                .presentationDetents([.medium])
            }
        }
    }
}

private struct ReadiumEPUBView: UIViewControllerRepresentable {
    let fileURL: URL
    let bookTitle: String
    let speech: EPUBSpeechModel
    let publicationKey: String?
    let onError: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> ReadiumEPUBViewController {
        ReadiumEPUBViewController(fileURL: fileURL, bookTitle: bookTitle, speech: speech, publicationKey: publicationKey, onError: onError)
    }

    func updateUIViewController(_ viewController: ReadiumEPUBViewController, context: Context) {}
}

/// Gives Apple's on-device speech voices a calmer audiobook-style delivery.
/// Readium exposes this hook so we can tune AVSpeechUtterance without replacing
/// the engine or adding a billable voice provider.
@MainActor
private final class AppleNarrationUtteranceDelegate: NSObject, AVTTSEngineDelegate {
    private let rate: Float

    init(rate: Float = AVSpeechUtteranceDefaultSpeechRate * 0.92) {
        self.rate = rate
        super.init()
    }

    func avTTSEngine(_ engine: AVTTSEngine, didCreateUtterance utterance: AVSpeechUtterance) {
        utterance.rate = rate
        utterance.pitchMultiplier = 1.0
        utterance.preUtteranceDelay = 0.04
        utterance.postUtteranceDelay = 0.08
    }
}

@MainActor
private final class ReadiumEPUBViewController: UIViewController {
    private let fileURL: URL
    private let bookTitle: String
    private let speech: EPUBSpeechModel
    private let publicationKey: String?
    private let progressStore = EPUBReadingProgressStore()
    private let onError: @MainActor (String) -> Void
    private var navigator: EPUBNavigatorViewController?
    private var publication: Publication?
    private var speechSynthesizer: PublicationSpeechSynthesizer?
    private var kokoroController: KokoroNarrationController?
    private var kokoroPassageStream: KokoroReadiumPassageStream?
    private var narrationUtteranceDelegate: AppleNarrationUtteranceDelegate?
    private var loadTask: Task<Void, Never>?
    private var interruptionObserver: NSObjectProtocol?
    private var lifecycleObservers: [NSObjectProtocol] = []
    private var remoteCommandTokens: [(MPRemoteCommand, Any)] = []
    private var wasPlayingBeforeInterruption = false
    private var lastSpeechLocator: Locator?
    private var lastKokoroLocator: Locator?
    private var spokenCheckpoint: KokoroNarrationCheckpoint?
    private var pauseAppleAfterStart = false
    private var applePreparedLocator: Locator?
    private var fallbackCheckpoint: Locator?
    private var manualNavigationLocator: Locator?
    private var ignoreNextNavigatorLocation = false

    init(fileURL: URL, bookTitle: String, speech: EPUBSpeechModel, publicationKey: String?, onError: @escaping @MainActor (String) -> Void) {
        self.fileURL = fileURL
        self.bookTitle = bookTitle
        self.speech = speech
        self.publicationKey = publicationKey
        self.onError = onError
        super.init(nibName: nil, bundle: nil)
        speech.reader = self
        let savedProvider = UserDefaults.standard.string(forKey: "cathedralos.reader.narration-provider")
        speech.provider = EPUBNarrationProvider(rawValue: savedProvider ?? "kokoro") ?? .kokoro
        let kokoro = KokoroNarrationController(ownsRemoteCommands: false)
        kokoro.allowModelDownload = false
        kokoro.onModelDownloadRequired = { [weak speech] in
            speech?.kokoroDownloadRequired = true
            speech?.state = .ready
        }
        kokoro.onModelDownloadProgress = { [weak speech] progress in
            speech?.kokoroDownloadProgress = progress
        }
        kokoro.onPassagePlayed = { [weak self] locator in
            self?.saveKokoroLocator(locator)
        }
        kokoro.onPlaybackFinished = { [weak self, weak speech] in
            speech?.state = .ready
            self?.lastKokoroLocator = nil
            self?.spokenCheckpoint = nil
            self?.kokoroPassageStream = nil
            if let self, let publicationKey = self.publicationKey {
                self.progressStore.clearNarrationCheckpoint(publicationKey: publicationKey)
            }
        }
        kokoro.onPlaybackFailed = { [weak speech] in
            speech?.reader?.offerAppleFallback()
        }
        kokoroController = kokoro
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            Task { @MainActor [weak self] in
                self?.handleAudioInterruption(notification)
            }
        }
        let notificationCenter = NotificationCenter.default
        lifecycleObservers = [
            UIApplication.willResignActiveNotification,
            UIApplication.didEnterBackgroundNotification,
            UIApplication.willEnterForegroundNotification,
        ].map { name in
            notificationCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
                Task { @MainActor [weak self] in
                    self?.handleAppLifecycle(notification)
                }
            }
        }
        configureRemoteCommands()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        loadTask = Task { [weak self] in
            await self?.loadPublication()
        }
    }

    deinit {
        loadTask?.cancel()
        if let interruptionObserver {
            NotificationCenter.default.removeObserver(interruptionObserver)
        }
        lifecycleObservers.forEach(NotificationCenter.default.removeObserver)
        remoteCommandTokens.forEach { $0.0.removeTarget($0.1) }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        persistLatestSpeechPosition()
        progressStore.flush()
    }

    private func configureRemoteCommands() {
        let commandCenter = MPRemoteCommandCenter.shared()
        commandCenter.playCommand.isEnabled = true
        commandCenter.pauseCommand.isEnabled = true
        commandCenter.stopCommand.isEnabled = true
        remoteCommandTokens = [
            (commandCenter.playCommand, commandCenter.playCommand.addTarget { [weak self] _ in
                guard let self else { return .commandFailed }
                Task { @MainActor [weak self] in
                    if self?.speech.state == .paused { self?.toggleSpeech() }
                }
                return .success
            }),
            (commandCenter.pauseCommand, commandCenter.pauseCommand.addTarget { [weak self] _ in
                guard let self else { return .commandFailed }
                Task { @MainActor [weak self] in
                    if self?.speech.state == .playing { self?.toggleSpeech() }
                }
                return .success
            }),
            (commandCenter.stopCommand, commandCenter.stopCommand.addTarget { [weak self] _ in
                guard let self else { return .commandFailed }
                Task { @MainActor [weak self] in
                    self?.stopSpeech()
                }
                return .success
            }),
        ]
    }

    private func updateNowPlaying(isPlaying: Bool) {
        guard speech.provider == .apple else { return }
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyTitle] = bookTitle
        info[MPMediaItemPropertyArtist] = "StoryDonkey"
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? 1.0 : 0.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func clearNowPlaying() {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    func toggleSpeech() {
        if speech.provider == .kokoro {
            switch speech.state {
            case .ready:
                startKokoroNarration()
            case .playing:
                kokoroController?.pause()
                speech.state = .paused
            case .paused:
                if kokoroPassageStream != nil {
                    kokoroController?.resumePreparedSource()
                } else {
                    startKokoroNarration()
                }
                speech.state = .playing
            case .unavailable:
                break
            }
            return
        }
        guard let speechSynthesizer else { return }
        switch speech.state {
        case .ready:
            UIApplication.shared.beginReceivingRemoteControlEvents()
            speechSynthesizer.start(from: navigator?.currentLocation)
        case .playing:
            speechSynthesizer.pause()
        case .paused:
            if let applePreparedLocator {
                self.applePreparedLocator = nil
                startAppleNarration(from: applePreparedLocator, shouldPlay: true)
            } else {
                speechSynthesizer.resume()
            }
        case .unavailable:
            break
        }
    }

    func stopSpeech() {
        persistLatestSpeechPosition()
        speechSynthesizer?.stop()
        kokoroController?.stop()
        kokoroPassageStream = nil
        applePreparedLocator = nil
        manualNavigationLocator = nil
        clearNowPlaying()
        speech.state = .ready
        progressStore.flush()
    }

    private func persistLatestSpeechPosition() {
        guard let lastSpeechLocator, let publicationKey else { return }
        progressStore.save(lastSpeechLocator, publicationKey: publicationKey)
    }

    private func handleAudioInterruption(_ notification: Notification) {
        guard speech.provider == .apple else { return }
        guard
            let userInfo = notification.userInfo,
            let rawType = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: rawType)
        else { return }

        switch type {
        case .began:
            wasPlayingBeforeInterruption = speech.state == .playing
            if wasPlayingBeforeInterruption {
                speechSynthesizer?.pause()
            }
        case .ended:
            guard wasPlayingBeforeInterruption else { return }
            wasPlayingBeforeInterruption = false
            if let optionsRaw = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt,
               AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume) {
                speechSynthesizer?.resume()
            }
        @unknown default:
            break
        }
    }

    private func handleAppLifecycle(_ notification: Notification) {
        guard speech.provider == .apple else { return }
        switch notification.name {
        case UIApplication.willResignActiveNotification:
            persistLatestSpeechPosition()
            progressStore.flush()
        case UIApplication.didEnterBackgroundNotification where speech.state == .playing:
            // Readium owns the session lifecycle. This is a recovery activation only:
            // it never deactivates or changes the category while narration is running.
            UIApplication.shared.beginReceivingRemoteControlEvents()
            try? AVAudioSession.sharedInstance().setActive(true)
        case UIApplication.willEnterForegroundNotification where speech.state == .playing:
            try? AVAudioSession.sharedInstance().setActive(true)
        default:
            break
        }
    }

    func selectVoice(_ voice: TTSVoice) {
        speechSynthesizer?.config.voiceIdentifier = voice.identifier
    }

    func selectProvider(
        _ provider: EPUBNarrationProvider,
        checkpoint transitionCheckpoint: Locator? = nil,
        shouldPlay: Bool? = nil,
        persistPreference: Bool = true
    ) {
        if speech.provider == provider {
            if persistPreference {
                UserDefaults.standard.set(provider.rawValue, forKey: "cathedralos.reader.narration-provider")
            }
            return
        }
        let intent: EPUBNarrationTransitionIntent
        if let shouldPlay {
            intent = shouldPlay ? .playing : .paused
        } else {
            switch speech.state {
            case .playing: intent = .playing
            case .paused: intent = .paused
            case .ready, .unavailable: intent = .stopped
            }
        }
        let checkpoint = transitionCheckpoint ?? currentNarrationCheckpoint()
        let kokoroCheckpoint = checkpoint.map { locator in
            speech.provider == .apple
                ? KokoroNarrationCheckpoint.partial(locator)
                : KokoroNarrationCheckpoint.completed(locator)
        }
        let oldSpeechSynthesizer = speechSynthesizer
        speechSynthesizer = nil
        oldSpeechSynthesizer?.stop()
        kokoroController?.stop()
        kokoroPassageStream = nil
        applePreparedLocator = nil
        clearNowPlaying()
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        if provider == .apple {
            guard let replacement = makeAppleSynthesizer() else {
                speech.state = .unavailable
                return
            }
            speechSynthesizer = replacement
            if let selectedVoiceIdentifier = speech.selectedVoiceIdentifier {
                replacement.config.voiceIdentifier = selectedVoiceIdentifier
            }
        }
        let previousProvider = speech.provider
        speech.provider = provider
        if provider == .kokoro {
            lastKokoroLocator = checkpoint
            spokenCheckpoint = kokoroCheckpoint
        } else {
            lastSpeechLocator = checkpoint
            if let checkpoint { spokenCheckpoint = .completed(checkpoint) }
        }
        speech.state = provider == .kokoro ? .ready : (speechSynthesizer == nil ? .unavailable : .ready)
        guard speech.state != .unavailable else { return }
        if persistPreference {
            UserDefaults.standard.set(provider.rawValue, forKey: "cathedralos.reader.narration-provider")
        }
        if intent.shouldPlay {
            let started = provider == .kokoro
                ? startKokoroNarration(from: checkpoint, resumeAfter: kokoroCheckpoint, shouldPlay: true)
                : startAppleNarration(from: checkpoint, shouldPlay: true)
            guard started else {
                speech.provider = previousProvider
                speechSynthesizer = nil
                speech.state = .unavailable
                return
            }
        } else if intent.shouldPrepare {
            let prepared = provider == .kokoro
                ? startKokoroNarration(from: checkpoint, resumeAfter: kokoroCheckpoint, shouldPlay: false)
                : startAppleNarration(from: checkpoint, shouldPlay: false)
            guard prepared else {
                speech.provider = previousProvider
                speechSynthesizer = nil
                speech.state = .unavailable
                return
            }
            speech.state = .paused
        }
    }

    private func makeAppleSynthesizer() -> PublicationSpeechSynthesizer? {
        guard let publication, let narrationUtteranceDelegate else { return nil }
        return PublicationSpeechSynthesizer(
            publication: publication,
            audioSessionConfig: .init(
                category: .playback,
                mode: .spokenAudio,
                routeSharingPolicy: .longFormAudio,
                options: [.duckOthers]
            ),
            engineFactory: { AVTTSEngine(delegate: narrationUtteranceDelegate) },
            delegate: self
        )
    }

    private func currentNarrationCheckpoint() -> Locator? {
        spokenCheckpoint?.locator ?? navigator?.currentLocation
    }

    private func startAppleNarration(from locator: Locator?, shouldPlay: Bool) -> Bool {
        guard let speechSynthesizer else {
            speech.state = .unavailable
            return false
        }
        guard shouldPlay else {
            applePreparedLocator = locator
            pauseAppleAfterStart = false
            return true
        }
        applePreparedLocator = nil
        pauseAppleAfterStart = false
        UIApplication.shared.beginReceivingRemoteControlEvents()
        speechSynthesizer.start(from: locator)
        return true
    }

    func offerAppleFallback() {
        fallbackCheckpoint = spokenCheckpoint?.locator ?? navigator?.currentLocation
        kokoroController?.stop()
        kokoroPassageStream = nil
        clearNowPlaying()
        speech.state = .ready
        speech.kokoroFailureMessage = "Kokoro narration stopped. Continue with Apple narration from the last spoken position."
    }

    func acceptAppleFallback() {
        speech.kokoroFailureMessage = nil
        let checkpoint = fallbackCheckpoint
        fallbackCheckpoint = nil
        selectProvider(.apple, checkpoint: checkpoint, shouldPlay: true, persistPreference: false)
    }

    func confirmKokoroDownload() {
        kokoroController?.confirmModelDownload()
        if speech.provider == .kokoro, speech.state == .ready {
            startKokoroNarration()
        }
    }

    private func startKokoroNarration(
        from explicitLocator: Locator? = nil,
        resumeAfter: KokoroNarrationCheckpoint? = nil,
        shouldPlay: Bool = true
    ) -> Bool {
        let currentLocation = navigator?.currentLocation
        let manualLocator = manualNavigationLocator
        manualNavigationLocator = nil
        let contentStart = KokoroNarrationResumePolicy.contentStart(
            manualNavigation: manualLocator,
            explicitCheckpoint: explicitLocator,
            narrationCheckpoint: lastKokoroLocator,
            visualLocation: currentLocation
        )
        let resumeLocator = KokoroNarrationResumePolicy.resumeAfter(
            manualNavigation: manualLocator,
            explicitCheckpoint: explicitLocator,
            narrationCheckpoint: lastKokoroLocator,
            checkpoint: resumeAfter ?? spokenCheckpoint
        )
        guard let publication,
              let content = publication.content(from: contentStart),
              let kokoroController else { return false }
        let stream = KokoroReadiumPassageStream(
            iterator: content.iterator(),
            resumeAfter: resumeLocator
        )
        kokoroPassageStream = stream
        if shouldPlay {
            kokoroController.play(passages: { try await stream.next() })
            speech.state = .playing
        } else {
            kokoroController.prepare(passages: { try await stream.next() })
            speech.state = .paused
        }
        return true
    }

    private func saveKokoroLocator(_ locator: Locator) {
        lastKokoroLocator = locator
        spokenCheckpoint = .completed(locator)
        guard let publicationKey else { return }
        progressStore.saveNarrationCheckpoint(locator, kind: .completed, publicationKey: publicationKey)
    }

    private func saveSpeechLocator(_ locator: Locator) {
        lastSpeechLocator = locator
        spokenCheckpoint = .partial(locator)
        guard let publicationKey else { return }
        progressStore.saveNarrationCheckpoint(locator, kind: .partial, publicationKey: publicationKey)
        progressStore.save(locator, publicationKey: publicationKey)
    }

    private func loadPublication() async {
        guard let readiumFileURL = FileURL(url: fileURL) else {
            onError("The cached EPUB URL is invalid.")
            return
        }

        let httpClient = DefaultHTTPClient(configuration: .ephemeral)
        let assetRetriever = AssetRetriever(httpClient: httpClient)
        let assetResult = await assetRetriever.retrieve(
            url: readiumFileURL,
            hints: FormatHints(mediaType: .epub)
        )

        guard case let .success(asset) = assetResult else {
            onError("Readium could not read the downloaded EPUB.")
            return
        }

        let opener = PublicationOpener(parser: EPUBParser())
        let publicationResult = await opener.open(
            asset: asset,
            allowUserInteraction: false
        )

        guard case let .success(publication) = publicationResult else {
            onError("Readium could not parse the downloaded EPUB.")
            return
        }

        guard !publication.readingOrder.isEmpty else {
            onError("The EPUB contains no readable content.")
            return
        }

        self.publication = publication
        let supportsKokoro = publication.metadata.languages.isEmpty
            || publication.metadata.languages.contains { $0.lowercased().hasPrefix("en") }
        speech.kokoroSupported = supportsKokoro
        if !supportsKokoro {
            speech.provider = .apple
        }

        do {
            ignoreNextNavigatorLocation = true
            let savedLocation: Locator?
            if let publicationKey {
                let narrationCheckpoint = progressStore.loadNarrationCheckpoint(publicationKey: publicationKey)
                let narrationKind = progressStore.loadNarrationCheckpointKind(publicationKey: publicationKey)
                let readingLocation = await progressStore.loadLocator(publicationKey: publicationKey)
                if let narrationCheckpoint {
                    spokenCheckpoint = narrationKind == .partial
                        ? .partial(narrationCheckpoint)
                        : .completed(narrationCheckpoint)
                    lastKokoroLocator = narrationCheckpoint
                    lastSpeechLocator = narrationCheckpoint
                }
                savedLocation = narrationCheckpoint ?? readingLocation
            } else {
                savedLocation = nil
            }
            let navigator = try EPUBNavigatorViewController(
                publication: publication,
                initialLocation: savedLocation
            )
            navigator.delegate = self
            addChild(navigator)
            view.addSubview(navigator.view)
            navigator.view.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                navigator.view.topAnchor.constraint(equalTo: view.topAnchor),
                navigator.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                navigator.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                navigator.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ])
            navigator.didMove(toParent: self)
            self.navigator = navigator

            let narrationUtteranceDelegate = AppleNarrationUtteranceDelegate()
            if let synthesizer = PublicationSpeechSynthesizer(
                publication: publication,
                audioSessionConfig: .init(
                    category: .playback,
                    mode: .spokenAudio,
                    routeSharingPolicy: .longFormAudio,
                    options: [.duckOthers]
                ),
                engineFactory: { AVTTSEngine(delegate: narrationUtteranceDelegate) },
                delegate: self
            ) {
                speechSynthesizer = synthesizer
                self.narrationUtteranceDelegate = narrationUtteranceDelegate
                let preferredLanguage = (Locale.current.languageCode ?? "en").lowercased()
                let voices = synthesizer.availableVoices
                    .filter { $0.language.code.bcp47.lowercased().hasPrefix(preferredLanguage) }
                    .sorted { $0.qualityRank > $1.qualityRank }
                speech.voices = voices
                if let saved = UserDefaults.standard.string(forKey: "cathedralos.reader.voice"),
                   voices.contains(where: { $0.identifier == saved }) {
                    speech.selectedVoiceIdentifier = saved
                    synthesizer.config.voiceIdentifier = saved
                } else if let preferred = voices.first(where: { $0.qualityRank >= 4 }) ?? voices.first {
                    speech.selectedVoiceIdentifier = preferred.identifier
                    synthesizer.config.voiceIdentifier = preferred.identifier
                }
            }
            if let saved = UserDefaults.standard.string(forKey: "cathedralos.reader.kokoro-narration-voice"),
               let voice = VoiceStyle(rawValue: saved) {
                speech.kokoroNarrationVoice = voice
            }
            if let saved = UserDefaults.standard.string(forKey: "cathedralos.reader.kokoro-dialogue-voice"),
               let voice = VoiceStyle(rawValue: saved) {
                speech.kokoroDialogueVoice = voice
            }
            kokoroController?.voice = speech.kokoroNarrationVoice
            kokoroController?.dialogueVoice = speech.kokoroDialogueVoice
            speech.state = (speech.provider == .kokoro && supportsKokoro) || speechSynthesizer != nil ? .ready : .unavailable
        } catch {
            onError("Readium could not create the EPUB reader.")
        }
    }

    func selectKokoroNarrationVoice(_ voice: VoiceStyle) {
        let shouldPlay = speech.state == .playing
        let checkpoint = lastKokoroLocator
        kokoroController?.voice = voice
        restartKokoroIfNeeded(checkpoint: checkpoint, shouldPlay: shouldPlay)
    }

    func selectKokoroDialogueVoice(_ voice: VoiceStyle) {
        let shouldPlay = speech.state == .playing
        let checkpoint = lastKokoroLocator
        kokoroController?.dialogueVoice = voice
        restartKokoroIfNeeded(checkpoint: checkpoint, shouldPlay: shouldPlay)
    }

    private func restartKokoroIfNeeded(checkpoint: Locator?, shouldPlay: Bool) {
        guard speech.provider == .kokoro,
              speech.state == .playing || speech.state == .paused else { return }
        kokoroController?.stop()
        speech.state = .ready
        startKokoroNarration(from: checkpoint, shouldPlay: shouldPlay)
    }
}

private extension TTSVoice {
    var qualityRank: Int {
        switch quality {
        case .some(.higher): return 5
        case .some(.high): return 4
        case .some(.medium): return 3
        case .some(.low): return 2
        case .some(.lower): return 1
        case .none: return 0
        }
    }

    var qualityLabel: String {
        switch quality {
        case .some(.higher), .some(.high): return "Enhanced"
        case .some(.medium): return "Standard"
        case .some(.low), .some(.lower), .none: return "Basic"
        }
    }
}

extension ReadiumEPUBViewController: EPUBNavigatorDelegate, PublicationSpeechSynthesizerDelegate {
    func navigator(_ navigator: Navigator, presentError error: NavigatorError) {}

    func navigator(_ navigator: Navigator, locationDidChange locator: Locator) {
        if ignoreNextNavigatorLocation {
            ignoreNextNavigatorLocation = false
        } else if speech.provider == .kokoro && speech.state == .ready {
            manualNavigationLocator = locator
        }
        guard let publicationKey else { return }
        progressStore.save(locator, publicationKey: publicationKey)
    }

    func publicationSpeechSynthesizer(
        _ synthesizer: PublicationSpeechSynthesizer,
        stateDidChange state: PublicationSpeechSynthesizer.State
    ) {
        guard speech.provider == .apple, let activeSynthesizer = speechSynthesizer, synthesizer === activeSynthesizer else { return }
        switch state {
        case .stopped:
            updateNowPlaying(isPlaying: false)
            speech.state = .ready
        case let .paused(utterance):
            saveSpeechLocator(utterance.locator)
            updateNowPlaying(isPlaying: false)
            speech.state = .paused
        case let .playing(utterance, range):
            saveSpeechLocator(range ?? utterance.locator)
            updateNowPlaying(isPlaying: true)
            if pauseAppleAfterStart {
                pauseAppleAfterStart = false
                synthesizer.pause()
            } else {
                speech.state = .playing
            }
        }
    }

    func publicationSpeechSynthesizer(
        _ synthesizer: PublicationSpeechSynthesizer,
        utterance: PublicationSpeechSynthesizer.Utterance,
        didFailWithError error: PublicationSpeechSynthesizer.Error
    ) {
        guard speech.provider == .apple, let activeSynthesizer = speechSynthesizer, synthesizer === activeSynthesizer else { return }
        speech.state = .paused
    }
}
