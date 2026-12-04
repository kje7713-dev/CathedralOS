//
//  TTSModelsManager.swift
//  OnDeviceTTS
//

import Foundation
import Combine

/// The public entry point for on-device neural text-to-speech.
///
/// `TTSModelsManager` is an `ObservableObject` you create once and keep for the
/// lifetime of the feature that needs speech. It owns three things:
///
/// - **Provisioning** — downloading the CoreML model snapshot from a host you
///   supply (``init(modelURL:cacheDirectory:)``) and caching it on disk.
/// - **State** — observable flags (``isDownloading``, ``downloadProgress``,
///   ``isModelReady``, …) you can bind directly to SwiftUI.
/// - **Synthesis** — turning text into 24 kHz mono PCM via ``generateSpeech(text:)``.
///
/// ### Model hosting contract
///
/// The package never ships models. You host them yourself and pass the base URL.
/// The host must expose a `manifest.json` at the base URL of the form:
///
/// ```json
/// {
///   "version": "1",
///   "sampleRate": 24000,
///   "files": [ { "path": "Models/kokoro/...", "bytes": 123, "sha256": "abc..." } ]
/// }
/// ```
///
/// Each `path` is resolved relative to the base URL, downloaded, SHA-256 verified,
/// and written under the cache directory. The engine then loads the acoustic
/// chain, vocab, G2P models, and voice packs from `Models/kokoro/` within the
/// cache directory.
///
/// ### Example
///
/// ```swift
/// let tts = TTSModelsManager(
///     modelURL: URL(string: "https://my-bucket.example.com/kokoro/v1/")!
/// )
/// tts.selectedVoice = .afHeart
/// let samples = try await tts.generateSpeech(text: "Hello, world.")
/// // Feed `samples` (24 kHz mono Float) to your audio player.
/// ```
public final class TTSModelsManager: ObservableObject {

    /// `true` while the first-run asset download is in progress.
    @Published public var isDownloading = false
    /// Download progress in the range `0...1`. Resets to `0` after ``removeModels()``.
    @Published public var downloadProgress: Double = 0
    /// `true` once the models are provisioned and loaded and synthesis can run.
    @Published public var isModelReady = false
    /// A user-facing description of the last failure, or `nil` if none.
    @Published public var errorMessage: String?
    /// `true` while a ``generateSpeech(text:)`` call is running.
    @Published public var isGenerateSpeechInProgress = false
    /// The language/accent shown in your settings UI. Informational today
    /// (the accent is derived from ``selectedVoice``); see ``Language``.
    @Published public var selectedLanguage: Language = .englishUS
    /// The voice used by the next ``generateSpeech(text:)`` call.
    @Published public var selectedVoice: VoiceStyle = .afHeart
    /// Playback rate multiplier (`1.0` = natural). Typical range `0.5...2.0`.
    @Published public var speechSpeed: Float = 1.0

    private let modelURL: URL
    private let cacheDirectory: URL

    /// TTS backend (CoreML, vendored KokoroAne). Provisioning (download/verify/
    /// cache) + inference (G2P → CoreML pipeline) live behind this seam.
    private lazy var engine: KokoroTTSSynthesizing = KokoroTTSEngine(
        baseURL: modelURL,
        cacheDirectory: cacheDirectory
    )

    /// Creates a manager bound to a model host.
    ///
    /// - Parameters:
    ///   - modelURL: The base URL serving `manifest.json` and the model files it
    ///     references (see the type's discussion). Must end in a trailing slash.
    ///   - cacheDirectory: Where provisioned assets are stored. Defaults to an
    ///     `OnDeviceTTS` folder in the app's Documents directory. Pass a custom
    ///     directory to share or relocate the cache.
    public init(modelURL: URL, cacheDirectory: URL? = nil) {
        self.modelURL = modelURL
        self.cacheDirectory = cacheDirectory ?? Self.defaultCacheDirectory
    }

    private static var defaultCacheDirectory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return docs.appendingPathComponent("OnDeviceTTS")
    }

    // MARK: - Public

    /// Loads assets from the local cache if already provisioned (no network).
    ///
    /// Call this on launch so the UI reflects readiness without forcing a
    /// download. If nothing is cached yet it returns quietly and ``isModelReady``
    /// stays `false` — the user can then trigger ``startDownloading()``.
    public func preloadIfCached() async {
        guard !isModelReady else {
            return
        }
        do {
            try await provision(offlineOnly: true)
            try await engine.warmUp()
            await MainActor.run { isModelReady = true }
        } catch {
            // Not provisioned / not loadable yet — the user can trigger a download.
        }
    }

    /// Triggers the first-run asset download (from ``modelURL``) and loads it.
    ///
    /// Progress is reported via ``downloadProgress``; completion flips
    /// ``isModelReady``. No-ops if a download is already running or the models
    /// are ready. Errors surface on ``errorMessage``.
    public func startDownloading() {
        guard !isDownloading, !isModelReady else {
            return
        }
        Task {
            await downloadAndLoad()
        }
    }

    /// Deletes all cached assets and resets readiness, so the next synthesis
    /// re-downloads from ``modelURL``.
    public func removeModels() {
        let engine = self.engine
        Task { try? await engine.removeAssets() }
        downloadProgress = 0
        isModelReady = false
        errorMessage = nil
    }

    /// Synthesizes `text` into 24 kHz mono PCM samples using ``selectedVoice``
    /// and ``speechSpeed``.
    ///
    /// If the models are not yet ready this provisions them first (downloading
    /// if necessary), so the call may block on network on first use.
    ///
    /// - Parameter text: The text to speak.
    /// - Returns: Float samples at 24 kHz, mono. Feed them to your audio engine.
    /// - Throws: A provisioning or synthesis error.
    public func generateSpeech(text: String) async throws -> [Float] {
        if !isModelReady {
            try await provision(offlineOnly: false)
            try await engine.warmUp()
            await MainActor.run { isModelReady = true }
        }

        await MainActor.run {
            isGenerateSpeechInProgress = true
        }

        let voice = selectedVoice.rawValue
        let speed = speechSpeed

        do {
            // The engine is an actor; synthesis runs off the main thread.
            let samples = try await engine.synthesize(
                text: text, voice: voice, speed: speed, onRecovery: nil
            )
            await MainActor.run {
                isGenerateSpeechInProgress = false
            }
            return samples
        } catch {
            await MainActor.run {
                isGenerateSpeechInProgress = false
            }
            throw error
        }
    }

    // MARK: - Private

    private func downloadAndLoad() async {
        await MainActor.run {
            isDownloading = true
            downloadProgress = 0
            errorMessage = nil
        }

        do {
            try await provision(offlineOnly: false)
            try await engine.warmUp()
            await MainActor.run { isModelReady = true }
        } catch {
            await MainActor.run {
                errorMessage = error.localizedDescription
            }
        }

        await MainActor.run {
            isDownloading = false
        }
    }

    private func provision(offlineOnly: Bool) async throws {
        try await engine.provision(offlineOnly: offlineOnly) { [weak self] progress in
            Task { @MainActor in
                self?.downloadProgress = progress
            }
        }
    }
}
