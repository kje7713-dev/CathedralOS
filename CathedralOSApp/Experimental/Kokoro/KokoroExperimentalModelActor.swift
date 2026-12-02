import Foundation

/// Serializes model loading and inference for the experimental screen.
///
/// The actor is intentionally separate from SwiftUI and from Readium. It keeps
/// Core ML work off the main actor and prevents concurrent model calls from
/// racing over the shared model resources.
actor KokoroExperimentalModelActor {
    private let engine: KokoroTTSEngine

    init(
        modelURL: URL,
        cacheDirectory: URL,
        computeMode: KokoroTTSEngine.ComputeMode = .deviceOptimized
    ) {
        engine = KokoroTTSEngine(baseURL: modelURL, cacheDirectory: cacheDirectory, computeMode: computeMode)
    }

    func provision(
        allowDownload: Bool,
        progress: @Sendable @escaping (Double) -> Void
    ) async throws {
        try await engine.provision(offlineOnly: !allowDownload, progress: progress)
        try await engine.warmUp()
    }

    func synthesize(text: String, voice: VoiceStyle, speed: Float) async throws -> [Float] {
        try await engine.synthesize(text: text, voice: voice.rawValue, speed: speed)
    }
}
