import Foundation

enum KokoroModelProvisioner {
    static let modelURL = URL(string: "https://justr-kokoro-tts.s3.us-east-1.amazonaws.com/kokoro/v1/")!
    static let cacheDirectory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("StoryDonkeyKokoro", isDirectory: true)
    static let shared = SharedProvisioner()

    actor SharedProvisioner {
        private let engine = KokoroTTSEngine(
            baseURL: KokoroModelProvisioner.modelURL,
            cacheDirectory: KokoroModelProvisioner.cacheDirectory
        )
        private var activeTask: Task<Void, Error>?

        func provision(progress: @Sendable @escaping (Double) -> Void) async throws {
            if let activeTask {
                try await activeTask.value
                return
            }

            let engine = self.engine
            let task = Task {
                try await engine.provision(offlineOnly: false, progress: progress)
            }
            activeTask = task
            defer { activeTask = nil }
            try await task.value
        }
    }
}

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
        if allowDownload {
            try await KokoroModelProvisioner.shared.provision(progress: progress)
        } else {
            try await engine.provision(offlineOnly: true, progress: progress)
        }
        try await engine.warmUp()
    }

    func synthesize(
        text: String,
        voice: VoiceStyle,
        speed: Float,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)? = nil
    ) async throws -> [Float] {
        try await engine.synthesize(
            text: text,
            voice: voice.rawValue,
            speed: speed,
            onRecovery: onRecovery
        )
    }
}
