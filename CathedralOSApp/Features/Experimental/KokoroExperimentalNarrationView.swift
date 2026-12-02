import AVFoundation
import MediaPlayer
import SwiftUI
import UniformTypeIdentifiers

/// Experimental-only Kokoro proof of concept. This screen is deliberately
/// independent from the Readium reader and its production narration state.
struct KokoroExperimentalNarrationView: View {
    @StateObject private var controller = KokoroExperimentalNarrationController()

    var body: some View {
        Form {
            Section("Text") {
                Picker("Sample", selection: $controller.sampleSelection) {
                    Text("Short fiction sample").tag(KokoroSampleSelection.short)
                    Text("Custom text").tag(KokoroSampleSelection.custom)
                }
                if controller.sampleSelection == .custom {
                    TextEditor(text: $controller.text)
                        .frame(minHeight: 180)
                } else {
                    Text(controller.text)
                        .font(.callout)
                        .frame(maxHeight: 180, alignment: .topLeading)
                }
            }

            Section("Voice") {
                Picker("Narration voice", selection: $controller.voice) {
                    ForEach(VoiceStyle.allCases, id: \.self) { voice in
                        Text(voice.displayLabel).tag(voice)
                    }
                }
                Picker("Dialogue voice", selection: $controller.dialogueVoice) {
                    ForEach(VoiceStyle.allCases, id: \.self) { voice in
                        Text(voice.displayLabel).tag(voice)
                    }
                }
                Slider(value: $controller.speed, in: 0.5...2.0, step: 0.05) {
                    Text("Speed")
                }
                Text(String(format: "%.2fx", controller.speed))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Playback") {
                HStack {
                    Button(controller.isPlaying ? "Pause" : "Play") {
                        controller.isPlaying ? controller.pause() : controller.play()
                    }
                    .buttonStyle(.borderedProminent)
                    Button("Stop", role: .destructive) { controller.stop() }
                        .disabled(!controller.hasStarted)
                }
                if controller.isPreparing {
                    ProgressView("Preparing Kokoro…")
                }
                Text(controller.status)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Inference") {
                Picker("Compute", selection: $controller.computeMode) {
                    Text("Device optimized (CPU + Neural Engine)").tag(KokoroTTSEngine.ComputeMode.deviceOptimized)
                    Text("CPU only").tag(KokoroTTSEngine.ComputeMode.cpuOnly)
                }
                Text("Changing compute mode applies to the next narration run.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Diagnostics") {
                Button("Choose prerecorded audio (≥120 seconds)") {
                    controller.isChoosingPrerecordedAudio = true
                }
                Button("Play pregenerated PCM (120 seconds)") {
                    controller.playPregeneratedPCM()
                }
                ShareLink(item: controller.diagnosticHistoryURL, subject: Text("StoryDonkey Kokoro diagnostics")) {
                    Label("Export diagnostic log", systemImage: "square.and.arrow.up")
                }
                ForEach(controller.diagnosticLines, id: \.self) { line in
                    Text(line)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                }
            }
        }
        .navigationTitle("Kokoro Experiment")
        .navigationBarTitleDisplayMode(.inline)
        .fileImporter(
            isPresented: $controller.isChoosingPrerecordedAudio,
            allowedContentTypes: [.audio],
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                if let url = urls.first { controller.playPrerecordedAudio(url: url) }
            case .failure(let error):
                controller.setStatus("Audio selection failed: \(error.localizedDescription)")
            }
        }
    }
}

private enum KokoroSampleSelection: Hashable {
    case short
    case custom
}

@MainActor
private final class KokoroExperimentalNarrationController: ObservableObject {
    @Published var sampleSelection: KokoroSampleSelection = .short {
        didSet {
            if sampleSelection == .short { text = Self.shortSample }
        }
    }
    @Published var text = ""
    @Published var voice: VoiceStyle = .afHeart
    @Published var dialogueVoice: VoiceStyle = .afBella
    @Published var speed: Float = 1.0
    @Published var computeMode: KokoroTTSEngine.ComputeMode = .deviceOptimized
    @Published var isChoosingPrerecordedAudio = false
    @Published private(set) var status = "Ready. The first run downloads the on-device model snapshot."
    @Published private(set) var diagnosticLines: [String] = []
    @Published private(set) var isPreparing = false
    @Published private(set) var isPlaying = false
    @Published private(set) var hasStarted = false

    private var modelActor: KokoroExperimentalModelActor
    private var modelActorComputeMode: KokoroTTSEngine.ComputeMode = .deviceOptimized
    private let audioEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var generationTask: Task<Void, Never>?
    private var generationID = UUID()
    private var segments: [KokoroExperimentalTextSegmenter.Passage] = []
    private var nextSegmentIndex = 0
    private var bufferedSeconds = 0.0
    private var generatedPassages = 0
    private var playedPassages = 0
    private var underruns = 0
    private var firstAudioAt: Date?
    private var playbackStartedAt: Date?
    private var observers: [NSObjectProtocol] = []
    private var remoteTargets: [(MPRemoteCommand, Any)] = []
    private var wasInterrupted = false
    private var wasPlayingBeforeInterruption = false
    private var shouldResumeAfterInterruption = false
    private var wasPlayingBeforeBackground = false
    private var enteredBackgroundAt: Date?
    private var recoveryTask: Task<Void, Never>?
    private var prerecordedPlayer: AVAudioPlayer?
    private var diagnosticPlayback: DiagnosticPlayback?
    private var userPaused = false
    let diagnosticHistoryURL: URL

    private let lowerBufferSeconds = 30.0
    private let upperBufferSeconds = 60.0
    private let sampleRate = 24_000.0

    init() {
        let modelURL = URL(string: "https://justr-kokoro-tts.s3.us-east-1.amazonaws.com/kokoro/v1/")!
        let cacheURL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("StoryDonkeyKokoro", isDirectory: true)
        modelActor = KokoroExperimentalModelActor(modelURL: modelURL, cacheDirectory: cacheURL)
        diagnosticHistoryURL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("StoryDonkeyKokoro", isDirectory: true)
            .appendingPathComponent("playback-diagnostics.log")
        text = Self.shortSample
        audioEngine.attach(playerNode)
        // AVAudioEngine requires every attached player to be connected before
        // prepare()/start(). Leaving this graph implicit causes AVFAudio to
        // raise an Objective-C exception on physical devices.
        let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)!
        audioEngine.connect(playerNode, to: audioEngine.mainMixerNode, format: playbackFormat)
        configureObservers()
        configureRemoteCommands()
        diagnosticLines = [
            "device: \(Self.deviceDescription)",
            "iOS: \(UIDevice.current.systemVersion)",
            "engine: Core ML KokoroAne + Core ML G2P",
            "compute: device default; simulator CPU-only",
            "buffer: lower 30s / upper 60s",
        ]
        recordDiagnostic("controller initialized")
    }

    deinit {
        recoveryTask?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
        remoteTargets.forEach { $0.0.removeTarget($0.1) }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    func play() {
        userPaused = false
        if isPlaying {
            return
        }
        if diagnosticPlayback != nil {
            activateAndPlay()
            prerecordedPlayer?.play()
            playerNode.play()
            status = diagnosticPlayback == .prerecorded
                ? "Resumed prerecorded AVAudioPlayer diagnostic."
                : "Resumed pregenerated PCM diagnostic."
            recordDiagnostic("diagnostic playback resumed")
            refreshDiagnostics()
            return
        }
        if hasStarted, !segments.isEmpty {
            if KokoroPlaybackRun.needsReplay(
                isPlaying: isPlaying,
                nextSegmentIndex: nextSegmentIndex,
                segmentCount: segments.count
            ) {
                generationTask = nil
                generationID = UUID()
                nextSegmentIndex = 0
                bufferedSeconds = 0
                generatedPassages = 0
                playedPassages = 0
                underruns = 0
                firstAudioAt = nil
                playbackStartedAt = Date()
            }
            activateAndPlay()
            startGenerationIfNeeded()
            return
        }
        let source = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !source.isEmpty else {
            status = "Enter text before playing."
            return
        }
        segments = KokoroExperimentalTextSegmenter.boundedPassages(from: source)
        guard !segments.isEmpty else {
            status = "Enter spoken text before playing."
            return
        }
        nextSegmentIndex = 0
        bufferedSeconds = 0
        generatedPassages = 0
        playedPassages = 0
        underruns = 0
        firstAudioAt = nil
        playbackStartedAt = Date()
        hasStarted = true
        activateAndPlay()
        startGenerationIfNeeded()
    }

    func pause() {
        guard isPlaying else { return }
        recoveryTask?.cancel()
        playerNode.pause()
        prerecordedPlayer?.pause()
        generationTask?.cancel()
        isPlaying = false
        wasPlayingBeforeBackground = false
        wasPlayingBeforeInterruption = false
        wasInterrupted = false
        shouldResumeAfterInterruption = false
        status = "Paused."
        userPaused = true
        recordDiagnostic("user pause")
        refreshDiagnostics()
    }

    func stop() {
        recoveryTask?.cancel()
        generationID = UUID()
        generationTask?.cancel()
        generationTask = nil
        playerNode.stop()
        prerecordedPlayer?.stop()
        prerecordedPlayer = nil
        diagnosticPlayback = nil
        userPaused = false
        audioEngine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        isPlaying = false
        wasPlayingBeforeBackground = false
        wasPlayingBeforeInterruption = false
        wasInterrupted = false
        shouldResumeAfterInterruption = false
        hasStarted = false
        segments = []
        nextSegmentIndex = 0
        bufferedSeconds = 0
        status = "Stopped."
        recordDiagnostic("user stop")
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        refreshDiagnostics()
    }

    func setStatus(_ value: String) {
        status = value
        recordDiagnostic(value)
        refreshDiagnostics()
    }

    func playPrerecordedAudio(url: URL) {
        stop()
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let destination = FileManager.default.temporaryDirectory
            .appendingPathComponent("kokoro-diagnostic-\(UUID().uuidString)-\(url.lastPathComponent)")
        do {
            try FileManager.default.copyItem(at: url, to: destination)
            let player = try AVAudioPlayer(contentsOf: destination)
            guard player.duration >= 120 else {
                setStatus(String(format: "Select an audio file at least 120 seconds long (selected %.1fs).", player.duration))
                return
            }
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio, options: [])
            try session.setActive(true)
            player.numberOfLoops = 0
            player.prepareToPlay()
            player.play()
            prerecordedPlayer = player
            diagnosticPlayback = .prerecorded
            hasStarted = true
            isPlaying = true
            status = String(format: "Playing prerecorded AVAudioPlayer audio (%.1fs).", player.duration)
            recordDiagnostic(String(format: "prerecorded AVAudioPlayer started; duration=%.1fs", player.duration))
            updateNowPlaying()
        } catch {
            setStatus("Could not play prerecorded audio: \(error.localizedDescription)")
        }
    }

    func playPregeneratedPCM() {
        stop()
        let duration = 120.0
        let sampleCount = Int(sampleRate * duration)
        let samples = (0..<sampleCount).map { index in
            Float(sin(2.0 * .pi * 440.0 * Double(index) / sampleRate) * 0.12)
        }
        let id = UUID()
        generationID = id
        diagnosticPlayback = .pregeneratedPCM
        hasStarted = true
        segments = []
        nextSegmentIndex = 0
        bufferedSeconds = 0
        activateAndPlay()
        schedule(samples: samples, id: id)
        isPreparing = false
        status = "Playing pregenerated PCM diagnostic (120.0s)."
        recordDiagnostic("pregenerated PCM diagnostic started; duration=120.0s")
        refreshDiagnostics()
    }

    private func activateAndPlay() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio, options: [])
            try session.setActive(true)
            UIApplication.shared.beginReceivingRemoteControlEvents()
            if !audioEngine.isRunning {
                audioEngine.prepare()
                try audioEngine.start()
            }
            playerNode.play()
            isPlaying = true
            status = "Generating on device…"
            recordDiagnostic("play activated; session=\(session.category.rawValue), mode=\(session.mode.rawValue), engineRunning=\(audioEngine.isRunning)")
            updateNowPlaying()
        } catch {
            status = "Audio session failed: \(error.localizedDescription)"
            recordDiagnostic("play activation failed: \(error.localizedDescription)")
            isPlaying = false
        }
    }

    private func startGenerationIfNeeded() {
        guard generationTask == nil || generationTask?.isCancelled == true else { return }
        if modelActorComputeMode != computeMode {
            modelActor = KokoroExperimentalModelActor(
                modelURL: URL(string: "https://justr-kokoro-tts.s3.us-east-1.amazonaws.com/kokoro/v1/")!,
                cacheDirectory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                    .appendingPathComponent("StoryDonkeyKokoro", isDirectory: true),
                computeMode: computeMode
            )
            modelActorComputeMode = computeMode
            recordDiagnostic("selected compute mode: \(computeMode.rawValue)")
        }
        let id = UUID()
        generationID = id
        let model = modelActor
        let selectedNarrationVoice = voice.rawValue
        let selectedDialogueVoice = dialogueVoice.rawValue
        let selectedSpeed = speed
        isPreparing = true
        generationTask = Task { [weak self] in
            guard let self else { return }
            await self.generate(
                id: id,
                model: model,
                narrationVoice: selectedNarrationVoice,
                dialogueVoice: selectedDialogueVoice,
                speed: selectedSpeed
            )
        }
    }

    private func generate(
        id: UUID,
        model: KokoroExperimentalModelActor,
        narrationVoice: String,
        dialogueVoice: String,
        speed: Float
    ) async {
        // Provisioning downloads a large snapshot in many requests. Keep that
        // work independent from the cancellable playback task so a SwiftUI
        // lifecycle cancellation does not strand a partially provisioned model.
        let provisioningTask = Task.detached(priority: .userInitiated) {
            try await model.provision { _ in }
        }

        do {
            status = "Preparing on-device model…"
            try await provisioningTask.value
        } catch {
            isPreparing = false
            if !Task.isCancelled {
                status = "Model preparation failed: \(error.localizedDescription)"
            }
            return
        }

        guard !Task.isCancelled, id == generationID else {
            isPreparing = false
            return
        }

        while !Task.isCancelled, id == generationID, nextSegmentIndex < segments.count {
            if bufferedSeconds >= upperBufferSeconds {
                try? await Task.sleep(for: .milliseconds(250))
                continue
            }

            let segment = segments[nextSegmentIndex]
            let selectedVoice = KokoroExperimentalVoiceSelection.rawValue(
                for: segment.kind,
                narrationVoice: narrationVoice,
                dialogueVoice: dialogueVoice
            )
            let started = Date()
            do {
                let samples = try await model.synthesize(
                    text: segment.text,
                    voice: VoiceStyle(rawValue: selectedVoice) ?? .afHeart,
                    speed: speed
                )
                guard !Task.isCancelled, id == generationID else { return }
                let latency = Date().timeIntervalSince(started)
                schedule(samples: samples, id: id)
                nextSegmentIndex += 1
                generatedPassages += 1
                if firstAudioAt == nil { firstAudioAt = Date() }
                isPreparing = false
                status = "Playing; generated \(generatedPassages)/\(segments.count) passages."
                diagnosticLines.append(String(format: "generation: %.0fms, audio %.1fs", latency * 1000, Double(samples.count) / sampleRate))
                recordDiagnostic(String(format: "generation complete; latency=%.0fms audio=%.1fs buffered=%.1fs", latency * 1000, Double(samples.count) / sampleRate, bufferedSeconds))
                if diagnosticLines.count > 8 { diagnosticLines.removeFirst() }
                refreshDiagnostics()
            } catch {
                isPreparing = false
                status = "Kokoro failed: \(error.localizedDescription)"
                recordDiagnostic("generation failed: \(error.localizedDescription)")
                return
            }
        }
        isPreparing = false
    }

    private func schedule(samples: [Float], id: UUID) {
        guard !samples.isEmpty else { return }
        guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else { return }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            buffer.floatChannelData?.pointee.update(from: source.baseAddress!, count: samples.count)
        }
        let duration = Double(samples.count) / sampleRate
        bufferedSeconds += duration
        playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, id == self.generationID else { return }
                self.bufferedSeconds = max(0, self.bufferedSeconds - duration)
                self.playedPassages += 1
                self.recordDiagnostic("buffer played; remaining=\(String(format: "%.1f", self.bufferedSeconds))s")
                if self.nextSegmentIndex >= self.segments.count, self.bufferedSeconds <= 0.05 {
                    self.isPlaying = false
                    self.wasPlayingBeforeBackground = false
                    self.status = "Finished."
                }
                self.refreshDiagnostics()
            }
        }
        if !playerNode.isPlaying { playerNode.play() }
    }

    private func configureObservers() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            Task { @MainActor [weak self] in self?.handleInterruption(note) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.refreshDiagnostics() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.recoverAudioSession() }
        })
        observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.wasPlayingBeforeBackground = self.isPlaying
                self.enteredBackgroundAt = Date()
                self.recordDiagnostic("will resign active; isPlaying=\(self.isPlaying), engineRunning=\(self.audioEngine.isRunning), buffered=\(String(format: "%.1f", self.bufferedSeconds))s")
                if KokoroBackgroundPlayback.shouldResume(
                    wasPlayingBeforeBackground: self.wasPlayingBeforeBackground,
                    isPlaying: self.isPlaying
                ) {
                    self.recoverAudioSession()
                    self.scheduleRecovery()
                }
            }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.wasPlayingBeforeBackground = self.wasPlayingBeforeBackground || self.isPlaying
                self.enteredBackgroundAt = self.enteredBackgroundAt ?? Date()
                self.recordDiagnostic("did enter background; isPlaying=\(self.isPlaying), engineRunning=\(self.audioEngine.isRunning), playerPlaying=\(self.playerNode.isPlaying), buffered=\(String(format: "%.1f", self.bufferedSeconds))s")
                // If the lock also generated an audio interruption, the
                // interruption-ended notification is the safe recovery point.
                // Retrying here covers devices that do not emit a matching
                // interruption for the lock-screen transition.
                if KokoroBackgroundPlayback.shouldScheduleRecovery(
                    wasPlayingBeforeBackground: self.wasPlayingBeforeBackground,
                    wasPlayingBeforeInterruption: self.wasPlayingBeforeInterruption,
                    isPlaying: self.isPlaying
                ) {
                    self.recoverAudioSession()
                    self.scheduleRecovery()
                }
                self.refreshDiagnostics()
            }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if KokoroBackgroundPlayback.shouldScheduleRecovery(
                    wasPlayingBeforeBackground: self.wasPlayingBeforeBackground,
                    wasPlayingBeforeInterruption: self.wasPlayingBeforeInterruption,
                    isPlaying: self.isPlaying
                ) { self.scheduleRecovery() }
                self.enteredBackgroundAt = nil
                self.refreshDiagnostics()
            }
        })
    }

    private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            recoveryTask?.cancel()
            wasInterrupted = true
            wasPlayingBeforeInterruption = isPlaying
            isPlaying = false
            status = "Interrupted; waiting to recover…"
            recordDiagnostic("audio interruption began; wasPlaying=\(wasPlayingBeforeInterruption), reason=\(note.userInfo?[AVAudioSessionInterruptionReasonKey] ?? "unknown")")
            refreshDiagnostics()
        }
        if type == .ended, wasInterrupted {
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map(AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
            let shouldResume = KokoroBackgroundPlayback.shouldResumeAfterInterruption(
                wasPlayingBeforeInterruption: wasPlayingBeforeInterruption,
                wasPlayingBeforeBackground: wasPlayingBeforeBackground,
                systemRequestedResume: options.contains(.shouldResume)
            )
            wasInterrupted = false
            wasPlayingBeforeInterruption = false
            shouldResumeAfterInterruption = shouldResume
            recordDiagnostic("audio interruption ended; shouldResume=\(shouldResume), options=\(options.rawValue)")
            if shouldResume { scheduleRecovery() }
        }
    }

    private func scheduleRecovery() {
        recoveryTask?.cancel()
        recoveryTask = Task { @MainActor [weak self] in
            // iOS can deliver background/interruption notifications before the
            // audio session has finished deactivating. Let that transition
            // settle before reactivating the engine and player node.
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            guard let self,
                  !self.wasInterrupted || self.wasPlayingBeforeInterruption || self.shouldResumeAfterInterruption
            else { return }
            self.recoverAudioSession()
        }
    }

    private func recoverAudioSession() {
        guard !wasInterrupted || wasPlayingBeforeInterruption || shouldResumeAfterInterruption else { return }
        guard hasStarted,
              KokoroBackgroundPlayback.shouldResume(
                  wasPlayingBeforeBackground: wasPlayingBeforeBackground,
                  isPlaying: isPlaying
              ) || wasPlayingBeforeInterruption || shouldResumeAfterInterruption,
              !userPaused,
              nextSegmentIndex < segments.count || bufferedSeconds > 0.05 || prerecordedPlayer != nil
        else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio, options: [])
            try session.setActive(true)
            if !audioEngine.isRunning {
                audioEngine.prepare()
                try audioEngine.start()
            }
        } catch {
            status = "Audio recovery failed: \(error.localizedDescription)"
            recordDiagnostic("audio recovery failed: \(error.localizedDescription)")
            refreshDiagnostics()
            return
        }
        playerNode.play()
        prerecordedPlayer?.play()
        isPlaying = true
        wasInterrupted = false
        wasPlayingBeforeInterruption = false
        wasPlayingBeforeBackground = false
        shouldResumeAfterInterruption = false
        updateNowPlaying()
        recordDiagnostic("audio recovery succeeded; engineRunning=\(audioEngine.isRunning), playerPlaying=\(playerNode.isPlaying), buffered=\(String(format: "%.1f", bufferedSeconds))s")
        if diagnosticPlayback == nil {
            startGenerationIfNeeded()
        }
    }

    private func refreshDiagnostics() {
        diagnosticLines = [
            "device: \(Self.deviceDescription)",
            "thermal: \(ProcessInfo.processInfo.thermalState)",
            String(format: "buffered: %.1fs", bufferedSeconds),
            "generated: \(generatedPassages) / played: \(playedPassages)",
            "underruns: \(underruns)",
            "first audio: \(firstAudioAt.map { String(format: "%.2fs", $0.timeIntervalSince(playbackStartedAt ?? $0)) } ?? "pending")",
            status,
        ]
        if let enteredBackgroundAt {
            diagnosticLines.append("background since: \(enteredBackgroundAt.formatted(date: .omitted, time: .standard))")
        }
        recordDiagnostic("snapshot; isPlaying=\(isPlaying), engineRunning=\(audioEngine.isRunning), playerPlaying=\(playerNode.isPlaying), buffered=\(String(format: "%.1f", bufferedSeconds))s, generated=\(generatedPassages), played=\(playedPassages), underruns=\(underruns), status=\(status)")
    }

    private func recordDiagnostic(_ event: String) {
        let directory = diagnosticHistoryURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let line = "\(ISO8601DateFormatter().string(from: Date())) \(event)\n"
        guard let data = line.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: diagnosticHistoryURL.path),
           let handle = try? FileHandle(forWritingTo: diagnosticHistoryURL) {
            defer { try? handle.close() }
            try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        } else {
            try? data.write(to: diagnosticHistoryURL, options: .atomic)
        }
    }

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        let pause = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.pause() }
            return .success
        }
        let play = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.play() }
            return .success
        }
        let stop = center.stopCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.stop() }
            return .success
        }
        remoteTargets = [(center.pauseCommand, pause), (center.playCommand, play), (center.stopCommand, stop)]
        center.pauseCommand.isEnabled = true
        center.playCommand.isEnabled = true
        center.stopCommand.isEnabled = true
    }

    private func updateNowPlaying() {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: "Kokoro narration",
            MPMediaItemPropertyAlbumTitle: "StoryDonkey experimental",
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: 0.0,
        ]
    }

    private static var deviceDescription: String {
        #if targetEnvironment(simulator)
        return "Simulator"
        #else
        return UIDevice.current.model
        #endif
    }

    private static let shortSample = """
    The lantern swung above the station door while rain threaded silver lines through the dark. Mara checked the brass watch in her palm, then looked toward the empty road. Somewhere beyond the pines, a bell answered once.

    “You came after all,” said Thomas from the shadows. He carried a weathered map, three folded letters, and the expression of a man who had finally run out of excuses.

    Their journey would cross the old railway, the flooded valley, and a town whose name appeared differently in every surviving record. By dawn they would need to choose between the safe road and the true one.
    """
}

extension VoiceStyle {
    var displayLabel: String {
        "\(displayName) (\(gender.displayName.lowercased()), \(language == .englishUS ? "US" : "GB"))"
    }
}

private enum DiagnosticPlayback: Equatable {
    case prerecorded
    case pregeneratedPCM
}

enum KokoroExperimentalVoiceSelection {
    static func rawValue(
        for kind: KokoroExperimentalTextSegmenter.PassageKind,
        narrationVoice: String,
        dialogueVoice: String
    ) -> String {
        kind == .dialogue ? dialogueVoice : narrationVoice
    }
}

/// Identifies a completed narration that can be started again from its first
/// segment. Paused playback has not exhausted its segment list and therefore
/// continues from its current position.
enum KokoroPlaybackRun {
    static func needsReplay(isPlaying: Bool, nextSegmentIndex: Int, segmentCount: Int) -> Bool {
        !isPlaying && segmentCount > 0 && nextSegmentIndex >= segmentCount
    }
}

enum KokoroBackgroundPlayback {
    static func shouldResume(wasPlayingBeforeBackground: Bool, isPlaying: Bool) -> Bool {
        wasPlayingBeforeBackground || isPlaying
    }

    static func shouldScheduleRecovery(
        wasPlayingBeforeBackground: Bool,
        wasPlayingBeforeInterruption: Bool,
        isPlaying: Bool
    ) -> Bool {
        shouldResume(
            wasPlayingBeforeBackground: wasPlayingBeforeBackground,
            isPlaying: isPlaying
        ) || wasPlayingBeforeInterruption
    }

    static func shouldResumeAfterInterruption(
        wasPlayingBeforeInterruption: Bool,
        wasPlayingBeforeBackground: Bool,
        systemRequestedResume _: Bool
    ) -> Bool {
        return wasPlayingBeforeInterruption || wasPlayingBeforeBackground
    }
}
