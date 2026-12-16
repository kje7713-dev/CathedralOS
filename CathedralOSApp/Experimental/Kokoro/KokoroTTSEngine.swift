//
//  KokoroTTSEngine.swift
//  JustR
//
//  CoreML-only Kokoro TTS backend.
//
//  - Provisioning: downloads the asset snapshot from S3, sha256-verifies, caches
//    under Documents/KokoroTTSModel/ (manifest paths place files at Models/kokoro/…).
//  - Inference: text → CoreML G2P → vocab tokens → voice embedding slices →
//    vendored KokoroAne 7-stage CoreML pipeline → [Float] @ 24 kHz.
//
//  Assets: https://justr-kokoro-tts.s3.us-east-1.amazonaws.com/kokoro/v1/
//

import Foundation
import CryptoKit

/// Returns 24 kHz mono float samples, matching `JRAudioPlayer.loadAudio(samples:sampleRate:)`.
protocol KokoroTTSSynthesizing: Sendable {
    func provision(offlineOnly: Bool, progress: @Sendable @escaping (Double) -> Void) async throws
    func warmUp() async throws
    func synthesize(
        text: String,
        voice: String,
        speed: Float,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?
    ) async throws -> [Float]
    func removeAssets() async throws
}

enum KokoroTTSError: LocalizedError {
    case notProvisioned
    case checksumMismatch(path: String)
    case badManifest

    var errorDescription: String? {
        switch self {
        case .notProvisioned:
            return "Voice models aren't downloaded yet."
        case .checksumMismatch(let path):
            return "A downloaded voice file was corrupted (\(path)). Please try again."
        case .badManifest:
            return "Could not read the voice model manifest."
        }
    }
}

enum KokoroProvisioningSource: Equatable {
    case local
    case remote
    case unavailable

    static func choose(localAssetsValid: Bool, downloadAuthorized: Bool) -> Self {
        if localAssetsValid { return .local }
        return downloadAuthorized ? .remote : .unavailable
    }
}

actor KokoroTTSEngine: KokoroTTSSynthesizing {

    private struct AcousticHealthConfiguration: Hashable, Sendable {
        let voice: String
        let speedBits: UInt32

        init(voice: String, speed: Float) {
            self.voice = voice
            self.speedBits = speed.bitPattern
        }
    }

    private struct AcousticHealthEvidence: Sendable {
        let date: Date
        let healthy: Bool
    }

    private static let maximumAcousticHealthEvidence = 16

    enum ComputeMode: String, CaseIterable, Sendable, Equatable, Hashable {
        case deviceOptimized
        case cpuOnly
    }

    private let baseURL: URL
    private let cacheDirectory: URL
    private let store: KokoroAneModelStore
    private let g2p: G2PModel
    private let lexicon: KokoroUSLexicon
    private let acousticHealthProbe: (@Sendable (String, String, Float) async throws -> [Float])?
    private var didWarmUp = false
    private var acousticHealthEvidence: [AcousticHealthConfiguration: AcousticHealthEvidence] = [:]

    init(
        baseURL: URL,
        cacheDirectory: URL,
        computeMode: ComputeMode = .deviceOptimized,
        acousticHealthProbe: (@Sendable (String, String, Float) async throws -> [Float])? = nil
    ) {
        self.baseURL = baseURL
        self.cacheDirectory = cacheDirectory
        self.acousticHealthProbe = acousticHealthProbe
        // Flat asset directory the provisioned snapshot unpacks into.
        let modelsDir = cacheDirectory
            .appendingPathComponent("Models")
            .appendingPathComponent("kokoro")
        // The Simulator lacks the ANE/MPSGraph backend, so the default per-stage
        // compute units (which use `.all`/GPU) throw "MpsGraph backend ... incompatible OS".
        // Force CPU-only there so synthesis is testable in the Simulator; real devices
        // use the optimal Neural-Engine config.
        #if targetEnvironment(simulator)
        self.store = KokoroAneModelStore(directory: modelsDir, computeUnits: .cpuOnly, variant: .english)
        #else
        // The default profile sends Prosody, Noise, and Tail through `.all`.
        // On iPhone15,4/iOS 27.2.1 that selected MPSGraph's GPU reshape path,
        // which aborts inside Metal during inference. Keep the device POC on
        // CPU + Neural Engine for stability; the simulator remains CPU-only.
        self.store = KokoroAneModelStore(
            directory: modelsDir,
            computeUnits: computeMode == .cpuOnly ? .cpuOnly : .allAne,
            variant: .english
        )
        #endif
        self.g2p = G2PModel(modelsDirectory: modelsDir)
        self.lexicon = KokoroUSLexicon.load(from: Bundle.main.url(
            forResource: "us_gold", withExtension: "json"))
    }

    private var localManifestURL: URL {
        cacheDirectory.appendingPathComponent("manifest.json")
    }

    // MARK: - KokoroTTSSynthesizing

    func warmUp() async throws {
        guard !didWarmUp else { return }
        try await store.loadIfNeeded()       // loads 7 CoreML models + vocab + default voice
        try await g2p.ensureModelsAvailable()
        didWarmUp = true
    }

    /// English-only KokoroAne. The US/GB accent is determined by the voice id
    /// prefix (`a*` = American, `b*` = British), so no language argument is needed.
    func synthesize(
        text: String,
        voice: String,
        speed: Float,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)? = nil
    ) async throws -> [Float] {
        try await warmUp()
        let budget = KokoroRecoveryBudget()

        return try await KokoroSynthesisRecovery.recover(
            text: text,
            synthesize: { [self] chunk in
                try await synthesizeSingle(
                    text: chunk,
                    voice: voice,
                    speed: speed,
                    onRecovery: onRecovery,
                    budget: budget
                )
            },
            budget: budget,
            classifyTextLocal: { [self] error in
                try await isTextLocalAcousticFailure(error, voice: voice, speed: speed)
            },
            onRecovery: { event in
                onRecovery?(event)
                AppLogger(category: "KokoroRecovery").warning(
                    "category=\(event.category.rawValue) length=\(event.textLength) depth=\(event.depth)"
                )
            }
        )
    }

    /// A postAlbert prediction failure is text-local only when a bounded,
    /// configuration-specific known-good probe still synthesizes. Coalesce
    /// repeated failures for that same configuration, but never let a prior
    /// success classify a newly broken runtime forever.
    func isTextLocalAcousticFailure(
        _ error: KokoroAneError,
        voice: String,
        speed: Float
    ) async throws -> Bool {
        guard case .predictionFailed(let stage, _) = error,
              stage == KokoroAneStage.postAlbert.rawValue else { return false }
        try Task.checkCancellation()
        let configuration = AcousticHealthConfiguration(voice: voice, speed: speed)
        if let evidence = acousticHealthEvidence[configuration],
           !evidence.healthy,
           Date().timeIntervalSince(evidence.date) < 2 {
            return evidence.healthy
        }
        // A new runtime failure always bypasses positive evidence. The
        // configuration-specific negative window above only coalesces
        // repeated failures for the same voice and speed.
        do {
            let probe: [Float]
            if let acousticHealthProbe {
                probe = try await acousticHealthProbe("the", voice, speed)
            } else {
                probe = try await synthesizeSingle(
                    text: "the",
                    voice: voice,
                    speed: speed,
                    onRecovery: nil,
                    budget: KokoroRecoveryBudget()
                )
            }
            let healthy = !probe.isEmpty
            try Task.checkCancellation()
            acousticHealthEvidence[configuration] = AcousticHealthEvidence(date: Date(), healthy: healthy)
            if acousticHealthEvidence.count > Self.maximumAcousticHealthEvidence,
               let oldest = acousticHealthEvidence.min(by: { $0.value.date < $1.value.date })?.key {
                acousticHealthEvidence.removeValue(forKey: oldest)
            }
            return healthy
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            try Task.checkCancellation()
            acousticHealthEvidence[configuration] = AcousticHealthEvidence(date: Date(), healthy: false)
            return false
        }
    }

    func resetAcousticHealthEvidence() {
        acousticHealthEvidence.removeAll(keepingCapacity: true)
    }

    private func synthesizeSingle(
        text: String,
        voice: String,
        speed: Float,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?,
        budget: KokoroRecoveryBudget
    ) async throws -> [Float] {

        let vocab = try await store.vocabulary()
        let phonemes = try await phonemize(
            text,
            vocab: vocab,
            budget: budget,
            onRecovery: onRecovery
        )
        // Formatting-only and whitespace-only passages are valid source
        // passages, but they are not acoustic input. Return an explicit empty
        // result so the controller can advance the locator without invoking
        // CoreML on BOS/EOS alone.
        // Punctuation may be present in the acoustic vocabulary for prosody,
        // but it is not spoken content by itself. Route decorative passages
        // through the controller's ordered silence path rather than CoreML.
        guard !phonemes.isEmpty, phonemes.contains(where: { $0.isLetter }) else { return [] }
        let inputIds = try vocab.encode(phonemes)

        let pack = try await store.voicePack(voice)
        let (styleS, styleTimbre) = pack.slice(for: inputIds.count)

        let result = try await KokoroAneSynthesizer.synthesize(
            inputIds: inputIds,
            styleS: styleS,
            styleTimbre: styleTimbre,
            speed: speed,
            store: store
        )
        return result.samples
    }

    func removeAssets() async throws {
        await store.cleanup()
        didWarmUp = false
        resetAcousticHealthEvidence()
        await g2p.resetHealthState()
        try? FileManager.default.removeItem(at: cacheDirectory)
    }

    // MARK: - G2P

    /// Phonemize text word-by-word via the CoreML G2P model and join to an IPA string.
    /// Punctuation is kept out of G2P input, then restored in the acoustic
    /// stream. A locally irrecoverable word is omitted with a bounded internal
    /// event so readable neighboring words can still be encoded and spoken.
    private func phonemize(
        _ text: String,
        vocab: KokoroAneVocab,
        budget: KokoroRecoveryBudget,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?
    ) async throws -> String {
        let tokens = KokoroTextNormalizer.tokens(from: text)
        var parts: [String] = []
        parts.reserveCapacity(tokens.count)
        for (tokenIndex, token) in tokens.enumerated() {
            try Task.checkCancellation()
            var tokenOutput = ""
            var previousPartWasWord = false
            for (partIndex, part) in token.enumerated() {
                try Task.checkCancellation()
                switch part {
                case .word(let word):
                    let separator = previousPartWasWord ? " " : ""
                    let context = KokoroContextualPronunciation.context(
                        atToken: tokenIndex,
                        part: partIndex,
                        in: tokens
                    )
                    if let pronunciation = KokoroContextualPronunciation.pronunciation(
                        for: word,
                        context: context,
                        lexicon: lexicon
                    ), vocab.validates(pronunciation) {
                        tokenOutput.append(contentsOf: separator + pronunciation)
                    } else if word.contains("'") || word.contains("-") {
                        // Keep known whole-word lexicon entries intact. For
                        // OOV names/compounds, recover each lexical piece and
                        // prefer the lexicon for each piece before CoreML G2P.
                        let pieces = KokoroG2PWordFallback.pieces(of: word)
                        var pronunciations: [String] = []
                        pronunciations.reserveCapacity(pieces.count)
                        for piece in pieces {
                            if let known = lexicon.pronunciation(for: piece), vocab.validates(known) {
                                pronunciations.append(known)
                                continue
                            }
                            guard let pronunciation = try await pronunciation(
                                for: piece,
                                vocab: vocab,
                                budget: budget,
                                onRecovery: onRecovery
                            ) else {
                                onRecovery?(KokoroRecoveryEvent(
                                    category: .skippedText,
                                    textLength: piece.count,
                                    depth: 0
                                ))
                                continue
                            }
                            pronunciations.append(pronunciation)
                        }
                        guard !pronunciations.isEmpty else {
                            onRecovery?(KokoroRecoveryEvent(
                                category: .skippedText,
                                textLength: word.count,
                                depth: 0
                            ))
                            continue
                        }
                        if let joined = KokoroG2PWordFallback.joined(
                            pronunciations.map { value in value as String? }
                        ) {
                            tokenOutput.append(contentsOf: separator + joined)
                        }
                    } else {
                        guard let pronunciation = try await pronunciation(
                            for: word,
                            vocab: vocab,
                            budget: budget,
                            onRecovery: onRecovery
                        ) else {
                            onRecovery?(KokoroRecoveryEvent(
                                category: .skippedText,
                                textLength: word.count,
                                depth: 0
                            ))
                            continue
                        }
                        tokenOutput.append(contentsOf: separator + pronunciation)
                    }
                    previousPartWasWord = true
                case .punctuation(let punctuation):
                    // Punctuation is prosodic only when the loaded acoustic
                    // vocabulary actually contains it. Never defer this
                    // check to encode after the whole passage is assembled.
                    if vocab.contains(punctuation) { tokenOutput.append(punctuation) }
                    previousPartWasWord = false
                }
            }
            if !tokenOutput.isEmpty { parts.append(tokenOutput) }
        }
        return parts.joined(separator: " ")
    }

    private func pronunciation(
        for word: String,
        vocab: KokoroAneVocab,
        budget: KokoroRecoveryBudget,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?
    ) async throws -> String? {
        try Task.checkCancellation()
        var candidates = [word]
        if let transliterated = word.applyingTransform(.toLatin, reverse: false), transliterated != word,
           budget.consume() {
            candidates.append(transliterated)
        }
        for candidate in candidates {
            try Task.checkCancellation()
            do {
                if let phs = try await g2p.phonemize(word: candidate),
                   let pronunciation = KokoroG2POutput.validatedSequence(phs, against: vocab) {
                    return pronunciation
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as G2PModel.G2PModelError {
                switch error {
                case .encoderPredictionFailed, .decoderPredictionFailed:
                    // Only continue when a known-valid probe demonstrates
                    // that the loaded inference runtime is healthy.
                    await g2p.invalidateHealthCheck()
                    guard try await g2p.healthCheck(afterRuntimeFailure: true) else { throw error }
                    continue
                case .vocabLoadFailed, .modelLoadFailed:
                    // A missing/corrupt model is systemic, not text-local.
                    throw error
                }
            }
        }

        if budget.consume(), let spelled = spellingPronunciation(for: word, vocab: vocab) {
            return spelled
        }

        // Long identifiers are divided into bounded grapheme-safe chunks.
        // Each chunk is strictly smaller and uses the same finite recovery
        // hierarchy without recursively retrying an identical candidate.
        guard word.count > 1, word.count > 16 else { return nil }
        let characters = Array(word)
        var recovered: [String] = []
        for start in stride(from: 0, to: characters.count, by: 12) {
            try Task.checkCancellation()
            let end = min(start + 12, characters.count)
            let chunk = String(characters[start..<end])
            guard budget.consume() else {
                onRecovery?(KokoroRecoveryEvent(
                    category: .budgetExhausted,
                    textLength: chunk.count,
                    depth: 0
                ))
                break
            }
            if let pronunciation = try await pronunciation(
                for: chunk,
                vocab: vocab,
                allowSubdivision: false,
                budget: budget,
                onRecovery: onRecovery
            ) {
                recovered.append(pronunciation)
            } else {
                onRecovery?(KokoroRecoveryEvent(
                    category: .skippedText,
                    textLength: chunk.count,
                    depth: 0
                ))
            }
        }
        return recovered.isEmpty ? nil : recovered.joined(separator: " ")
    }

    private func pronunciation(
        for word: String,
        vocab: KokoroAneVocab,
        allowSubdivision: Bool,
        budget: KokoroRecoveryBudget,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?
    ) async throws -> String? {
        try Task.checkCancellation()
        let candidate = word.applyingTransform(.toLatin, reverse: false) ?? word
        do {
            if let phs = try await g2p.phonemize(word: candidate),
               let pronunciation = KokoroG2POutput.validatedSequence(phs, against: vocab) {
                return pronunciation
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as G2PModel.G2PModelError {
            switch error {
            case .encoderPredictionFailed, .decoderPredictionFailed:
                await g2p.invalidateHealthCheck()
                guard try await g2p.healthCheck(afterRuntimeFailure: true) else { throw error }
            case .vocabLoadFailed, .modelLoadFailed:
                throw error
            }
        }
        if budget.consume(), let spelled = spellingPronunciation(for: word, vocab: vocab) { return spelled }
        guard allowSubdivision, word.count > 1 else { return nil }
        let characters = Array(word)
        var result: [String] = []
        for start in stride(from: 0, to: characters.count, by: 12) {
            try Task.checkCancellation()
            let end = min(start + 12, characters.count)
            let chunk = String(characters[start..<end])
            guard budget.consume() else {
                onRecovery?(KokoroRecoveryEvent(
                    category: .budgetExhausted,
                    textLength: chunk.count,
                    depth: 0
                ))
                break
            }
            if let part = try await pronunciation(
                for: chunk,
                vocab: vocab,
                allowSubdivision: false,
                budget: budget,
                onRecovery: onRecovery
            ) {
                result.append(part)
            } else {
                onRecovery?(KokoroRecoveryEvent(
                    category: .skippedText,
                    textLength: chunk.count,
                    depth: 0
                ))
            }
        }
        return result.isEmpty ? nil : result.joined(separator: " ")
    }

    private func spellingPronunciation(for word: String, vocab: KokoroAneVocab) -> String? {
        guard word.count <= 16 else { return nil }
        let spelled = word.compactMap { character -> String? in
            guard let pronunciation = lexicon.pronunciation(for: String(character)),
                  vocab.validates(pronunciation) else { return nil }
            return pronunciation
        }
        guard spelled.count == word.count else { return nil }
        return spelled.joined(separator: " ")
    }

    // MARK: - Provisioning (S3 → cache, sha256-verified)

    func provision(offlineOnly: Bool, progress: @Sendable @escaping (Double) -> Void) async throws {
        // Installed, verified assets are authoritative. Do not contact the
        // host on every playback merely because download authorization exists.
        let localAssetsValid = (try? loadManifestFromDisk()).map(localAssetsMatch) ?? false
        switch KokoroProvisioningSource.choose(
            localAssetsValid: localAssetsValid,
            downloadAuthorized: !offlineOnly
        ) {
        case .local:
            progress(1.0)
            return
        case .unavailable:
            throw KokoroTTSError.notProvisioned
        case .remote:
            break
        }

        let manifest: KokoroManifest
        do {
            manifest = try await loadManifest(offlineOnly: offlineOnly)
        } catch {
            throw error
        }
        let total = max(manifest.files.reduce(0) { $0 + $1.bytes }, 1)
        var done = 0

        for file in manifest.files {
            let dest = cacheDirectory.appendingPathComponent(file.path)

            if fileMatches(dest, sha256: file.sha256) {
                done += file.bytes
                progress(Double(done) / Double(total))
                continue
            }

            guard !offlineOnly else {
                throw KokoroTTSError.notProvisioned
            }

            try await downloadFile(file, to: dest)
            done += file.bytes
            progress(Double(done) / Double(total))
        }
    }

    private func loadManifestFromDisk() throws -> KokoroManifest {
        guard let data = try? Data(contentsOf: localManifestURL) else {
            throw KokoroTTSError.notProvisioned
        }
        return try decodeManifest(data)
    }

    private func localAssetsMatch(_ manifest: KokoroManifest) -> Bool {
        manifest.files.allSatisfy { file in
            fileMatches(cacheDirectory.appendingPathComponent(file.path), sha256: file.sha256)
        }
    }

    private func loadManifest(offlineOnly: Bool) async throws -> KokoroManifest {
        if offlineOnly {
            return try loadManifestFromDisk()
        }

        let (data, response) = try await fetch(baseURL.appendingPathComponent("manifest.json"))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw KokoroTTSError.badManifest
        }
        let manifest = try decodeManifest(data)
        try? FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
        try? data.write(to: localManifestURL, options: .atomic)
        return manifest
    }

    private func decodeManifest(_ data: Data) throws -> KokoroManifest {
        guard let manifest = try? JSONDecoder().decode(KokoroManifest.self, from: data) else {
            throw KokoroTTSError.badManifest
        }
        return manifest
    }

    private func downloadFile(_ file: KokoroManifest.File, to dest: URL) async throws {
        let (data, response) = try await fetch(baseURL.appendingPathComponent(file.path))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw KokoroTTSError.checksumMismatch(path: file.path)
        }
        guard Self.sha256(of: data) == file.sha256 else {
            throw KokoroTTSError.checksumMismatch(path: file.path)
        }
        try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: dest, options: .atomic)
    }

    /// S3 occasionally returns a URLSession cancellation for a large object
    /// without the app task itself being cancelled. Retry those transient
    /// transport failures, while respecting genuine task cancellation.
    private func fetch(_ url: URL, attempts: Int = 3) async throws -> (Data, URLResponse) {
        var lastError: Error?
        for attempt in 0..<attempts {
            do {
                return try await URLSession.shared.data(from: url)
            } catch {
                lastError = error
                if Task.isCancelled || attempt == attempts - 1 {
                    throw error
                }
                try await Task.sleep(for: .seconds(1 << attempt))
            }
        }
        throw lastError ?? KokoroTTSError.badManifest
    }

    private func fileMatches(_ url: URL, sha256: String) -> Bool {
        guard let actual = Self.sha256OfFile(url) else { return false }
        return actual == sha256
    }

    private static func sha256(of data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func sha256OfFile(_ url: URL) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try? handle.read(upToCount: 1 << 20), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

enum KokoroRecoveryCategory: String, Sendable {
    case subdivision
    case skippedText
    case budgetExhausted
}

struct KokoroRecoveryEvent: Sendable, Equatable {
    let category: KokoroRecoveryCategory
    let textLength: Int
    let depth: Int
}

final class KokoroRecoveryBudget: @unchecked Sendable {
    private let lock = NSLock()
    private var attempts = 0
    private let maximumAttempts = 256

    func consume() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard attempts < maximumAttempts else { return false }
        attempts += 1
        return true
    }
}

enum KokoroSynthesisRecovery {
    private static let maximumPostBudgetIsolationDepth = 16

    static func recover(
        text: String,
        synthesize: (String) async throws -> [Float],
        depth: Int = 0,
        budget: KokoroRecoveryBudget = KokoroRecoveryBudget(),
        classifyTextLocal: (@Sendable (KokoroAneError) async throws -> Bool)? = nil,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)? = nil
    ) async throws -> [Float] {
        try Task.checkCancellation()
        do {
            let samples = try await synthesize(text)
            try Task.checkCancellation()
            return samples
        } catch let error as KokoroAneError {
            guard isRecoverable(error) else {
                throw error
            }
            let textLocal = try await isTextLocal(error, classifier: classifyTextLocal)

            // A classifier-negative postAlbert failure is confirmed systemic.
            // Propagate it before any depth handling or subdivision so a
            // broken runtime is never retried against child inputs or
            // converted into a text omission.
            guard textLocal else { throw error }

            if depth >= 8 {
                onRecovery?(KokoroRecoveryEvent(category: .budgetExhausted, textLength: text.count, depth: depth))
                return try await recoverAfterBudget(
                    text: text,
                    synthesize: synthesize,
                    depth: depth,
                    classifyTextLocal: classifyTextLocal,
                    onRecovery: onRecovery
                )
            }

            guard let parts = subdivisions(of: text), parts.count > 1 else {
                // A single irrecoverable lexical fragment cannot block the
                // surrounding passage. The caller records this as a bounded
                // non-spoken fragment; infrastructure failures still throw.
                onRecovery?(KokoroRecoveryEvent(category: .skippedText, textLength: text.count, depth: depth))
                return []
            }

            // The budget limits exceptional recovery work, not the ordinary
            // attempt for each independently processable subdivision. Once it
            // is exhausted, keep trying each bounded child once so readable
            // text after a difficult fragment is not discarded wholesale.
            guard budget.consume() else {
                onRecovery?(KokoroRecoveryEvent(
                    category: .budgetExhausted,
                    textLength: text.count,
                    depth: depth
                ))
                var degraded: [Float] = []
                for part in parts {
                    try Task.checkCancellation()
                    do {
                        let partSamples = try await recoverAfterBudget(
                            text: part,
                            synthesize: synthesize,
                            depth: depth + 1,
                            classifyTextLocal: classifyTextLocal,
                            onRecovery: onRecovery
                        )
                        degraded.append(contentsOf: partSamples)
                    } catch let childError as KokoroAneError {
                        if try await isTextLocal(childError, classifier: classifyTextLocal) {
                            onRecovery?(KokoroRecoveryEvent(
                                category: .skippedText,
                                textLength: part.count,
                                depth: depth + 1
                            ))
                        } else {
                            throw childError
                        }
                    }
                }
                try Task.checkCancellation()
                return degraded
            }

            onRecovery?(KokoroRecoveryEvent(category: .subdivision, textLength: text.count, depth: depth))

            var samples: [Float] = []
            for part in parts {
                try Task.checkCancellation()
                let partSamples = try await recover(
                    text: part,
                    synthesize: synthesize,
                    depth: depth + 1,
                    budget: budget,
                    classifyTextLocal: classifyTextLocal,
                    onRecovery: onRecovery
                )
                try Task.checkCancellation()
                samples.append(contentsOf: partSamples)
            }
            try Task.checkCancellation()
            return samples
        }
    }

    /// After exceptional recovery is exhausted, isolate only text-local
    /// failures. This bounded path still makes one ordinary synthesis attempt
    /// per independently processable child, so a readable leaf after a bad
    /// leaf is not discarded with it.
    private static func recoverAfterBudget(
        text: String,
        synthesize: (String) async throws -> [Float],
        depth: Int,
        classifyTextLocal: (@Sendable (KokoroAneError) async throws -> Bool)?,
        onRecovery: (@Sendable (KokoroRecoveryEvent) -> Void)?
    ) async throws -> [Float] {
        try Task.checkCancellation()
        do {
            let samples = try await synthesize(text)
            try Task.checkCancellation()
            return samples
        } catch let error as KokoroAneError {
            let textLocal = try await isTextLocal(error, classifier: classifyTextLocal)
            guard textLocal, depth < maximumPostBudgetIsolationDepth,
                  let parts = subdivisions(of: text), parts.count > 1 else {
                if textLocal {
                    onRecovery?(KokoroRecoveryEvent(
                        category: .skippedText,
                        textLength: text.count,
                        depth: depth
                    ))
                    return []
                }
                throw error
            }

            var samples: [Float] = []
            for part in parts {
                try Task.checkCancellation()
                let partSamples = try await recoverAfterBudget(
                    text: part,
                    synthesize: synthesize,
                    depth: depth + 1,
                    classifyTextLocal: classifyTextLocal,
                    onRecovery: onRecovery
                )
                try Task.checkCancellation()
                samples.append(contentsOf: partSamples)
            }
            try Task.checkCancellation()
            return samples
        }
    }

    private static func isRecoverable(_ error: KokoroAneError) -> Bool {
        switch error {
        case .acousticFramesExceedCap, .phonemeSequenceTooLong,
             .unknownPhoneme, .phonemizationFailed:
            return true
        case .predictionFailed(let stage, _):
            // Core ML reports some valid-but-too-large text shapes as a
            // generic ML Program input failure. PostAlbert is the first stage
            // that sees the full text-dependent tensor set, so retry that
            // passage in smaller bounded pieces. Do not retry later stages,
            // where subdivision would hide a model/runtime defect.
            return stage == KokoroAneStage.postAlbert.rawValue
        default:
            return false
        }
    }

    private static func isTextLocal(
        _ error: KokoroAneError,
        classifier: (@Sendable (KokoroAneError) async throws -> Bool)?
    ) async throws -> Bool {
        switch error {
        case .acousticFramesExceedCap, .phonemeSequenceTooLong,
             .unknownPhoneme, .phonemizationFailed:
            return true
        case .predictionFailed(let stage, _)
            where stage == KokoroAneStage.postAlbert.rawValue:
            return try await classifier?(error) ?? false
        default:
            return false
        }
    }

    /// Prefer sentence boundaries, then split at the midpoint between words.
    /// Each returned part is strictly shorter than the input when subdivision
    /// is possible; split whitespace remains attached to the preceding part.
    static func subdivisions(of text: String) -> [String]? {
        let sentences = text
            .splitSentences()
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if sentences.count > 1 { return sentences }

        let words = text.split(whereSeparator: { $0.isWhitespace })
        guard words.count > 1 else {
            // A single unbroken identifier/name still needs a bounded
            // recovery opportunity. Split by Character so we never cut a
            // grapheme cluster in half, and ensure both halves make progress.
            let characters = Array(text)
            // Short lexical units should reach the leaf recovery path so a
            // real pronunciation failure is recorded as one fragment. Only
            // subdivide genuinely long unbroken identifiers/names.
            guard characters.count > 16 else { return nil }
            let midpoint = characters.count / 2
            let first = String(characters[..<midpoint])
            let second = String(characters[midpoint...])
            guard !first.isEmpty, !second.isEmpty else { return nil }
            return [first, second]
        }
        let midpoint = words.count / 2
        let first = String(text[text.startIndex..<words[midpoint].startIndex])
        let second = String(text[words[midpoint].startIndex..<text.endIndex])
        guard !first.isEmpty, !second.isEmpty, first.count < text.count, second.count < text.count else {
            return nil
        }
        return [first, second]
    }
}

private extension String {
    func splitSentences() -> [String] {
        var ranges: [Range<String.Index>] = []
        enumerateSubstrings(in: startIndex..<endIndex, options: [.bySentences, .substringNotRequired]) {
            _, range, _, _ in
            ranges.append(range)
        }
        return ranges.enumerated().map { index, range in
            let end = index + 1 < ranges.count ? ranges[index + 1].lowerBound : endIndex
            return String(self[range.lowerBound..<end])
        }
    }
}

/// The CoreML G2P model accepts lexical words, not attached quote and comma
/// characters. Keep punctuation as its own part so it survives synthesis.
enum KokoroTextPart: Equatable, Sendable {
    case word(String)
    case punctuation(Character)
}

enum KokoroTextNormalizer {
    static func parts(from text: String) -> [KokoroTextPart] {
        tokens(from: text).flatMap { $0 }
    }

    static func tokens(from text: String) -> [[KokoroTextPart]] {
        expandedSemanticSymbols(in: text)
            .split(whereSeparator: { $0.isWhitespace })
            .map(partsInWhitespaceToken)
    }

    /// Convert unambiguous symbols to ordinary speech words before lexical
    /// tokenization. This keeps the meaning-bearing fragment instead of
    /// treating every non-ASCII symbol as decoration. Numeric verbalization
    /// remains deliberately conservative; the existing digits stay intact.
    private static func expandedSemanticSymbols(in text: String) -> String {
        let characters = Array(text)
        var result = String(); result.reserveCapacity(text.count)
        var index = 0
        while index < characters.count {
            let character = characters[index]
            if character == "$",
               index + 1 < characters.count,
               characters[index + 1].isNumber {
                var end = index + 1
                var sawDecimal = false
                while end < characters.count {
                    if characters[end].isNumber { end += 1; continue }
                    if characters[end] == "." && !sawDecimal,
                       end + 1 < characters.count, characters[end + 1].isNumber {
                        sawDecimal = true; end += 1; continue
                    }
                    break
                }
                let raw = String(characters[(index + 1)..<end])
                result += KokoroNumberSpeech.currency(raw) ?? "\(raw) dollars "
                index = end
                continue
            }
            if character.isNumber {
                var end = index
                var sawDecimal = false
                while end < characters.count {
                    if characters[end].isNumber { end += 1; continue }
                    if characters[end] == "." && !sawDecimal,
                       end + 1 < characters.count, characters[end + 1].isNumber {
                        sawDecimal = true; end += 1; continue
                    }
                    break
                }
                let raw = String(characters[index..<end])
                if end < characters.count, characters[end] == "%",
                   let spoken = KokoroNumberSpeech.number(raw) {
                    result += " \(spoken) percent "
                    index = end + 1
                    continue
                }
                if end < characters.count, characters[end] == "°",
                   let spoken = KokoroNumberSpeech.number(raw) {
                    result += " \(spoken) degrees"
                    index = end + 1
                    if index < characters.count, characters[index] == "F" {
                        result += " Fahrenheit"; index += 1
                    } else if index < characters.count, characters[index] == "C" {
                        result += " Celsius"; index += 1
                    }
                    result += " "
                    continue
                }
                if raw.contains("."), let spoken = KokoroNumberSpeech.number(raw) {
                    result += " \(spoken) "
                    index = end
                    continue
                }
                result.append(contentsOf: raw)
                index = end
                continue
            }
            switch character {
            case "$": result += " dollars "
            case "%": result += " percent "
            case "°": result += " degrees "
            case "+": result += " plus "
            case "=": result += " equals "
            case "×": result += " times "
            case "÷": result += " divided by "
            case "±": result += " plus or minus "
            case "&": result += " and "
            case "§": result += " section "
            case "−": result += " minus "
            default: result.append(character)
            }
            index += 1
        }
        return result
    }

    private enum KokoroNumberSpeech {
        private static let small = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
        private static let tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]

        private static func decimalDigits(_ value: Substring) -> [Int]? {
            var digits: [Int] = []
            digits.reserveCapacity(value.count)
            for character in value {
                guard character.unicodeScalars.count == 1,
                      let scalar = character.unicodeScalars.first,
                      scalar.properties.numericType == .decimal,
                      let numericValue = scalar.properties.numericValue,
                      numericValue.rounded() == numericValue,
                      (0...9).contains(Int(numericValue)) else { return nil }
                digits.append(Int(numericValue))
            }
            return digits
        }

        private static func boundedInteger(_ value: Substring) -> Int? {
            guard let digits = decimalDigits(value), !digits.isEmpty, digits.count <= 9 else { return nil }
            return digits.reduce(0) { $0 * 10 + $1 }
        }

        private static func digitWords(_ value: Substring) -> String? {
            guard let digits = decimalDigits(value), !digits.isEmpty, digits.count <= 64 else { return nil }
            return digits.map { small[$0] }.joined(separator: " ")
        }

        static func number(_ raw: String) -> String? {
            let components = raw.split(separator: ".", omittingEmptySubsequences: false)
            guard components.count <= 2 else { return nil }
            let fractionalDigits: [Int]?
            if components.count == 2 {
                guard let digits = decimalDigits(components[1]), !digits.isEmpty, digits.count <= 32 else { return nil }
                fractionalDigits = digits
            } else {
                fractionalDigits = nil
            }
            var result: String
            if let integer = boundedInteger(components[0]) {
                result = integerWords(integer)
            } else {
                guard let digits = digitWords(components[0]) else { return nil }
                result = digits
            }
            if let fractionalDigits {
                result += " point " + fractionalDigits.map { small[$0] }.joined(separator: " ")
            }
            return result
        }

        static func currency(_ raw: String) -> String? {
            let components = raw.split(separator: ".", omittingEmptySubsequences: false)
            guard components.count <= 2, let dollars = boundedInteger(components[0]) else {
                return number(raw).map { "\($0) dollars " }
            }
            let cents: Int
            if components.count == 2 {
                guard let fraction = decimalDigits(components[1]), !fraction.isEmpty else { return nil }
                if fraction.count > 2 { return number(raw).map { "\($0) dollars " } }
                cents = fraction[0] * 10 + (fraction.count == 2 ? fraction[1] : 0)
            } else {
                cents = 0
            }
            var result = "\(integerWords(dollars)) \(dollars == 1 ? "dollar" : "dollars")"
            if cents > 0 { result += " and \(integerWords(cents)) \(cents == 1 ? "cent" : "cents")" }
            return result + " "
        }

        private static func integerWords(_ value: Int) -> String {
            if value < 20 { return small[value] }
            if value < 100 { return tens[value / 10] + (value % 10 == 0 ? "" : "-\(small[value % 10])") }
            if value < 1_000 { return "\(small[value / 100]) hundred" + (value % 100 == 0 ? "" : " \(integerWords(value % 100))") }
            let unit = value >= 1_000_000 ? 1_000_000 : 1_000
            let label = unit == 1_000_000 ? "million" : "thousand"
            return "\(integerWords(value / unit)) \(label)" + (value % unit == 0 ? "" : " \(integerWords(value % unit))")
        }
    }

    private static func partsInWhitespaceToken(_ token: Substring) -> [KokoroTextPart] {
        let characters = Array(token)
        var result: [KokoroTextPart] = []
        var word = ""

        func flushWord() {
            guard !word.isEmpty else { return }
            result.append(.word(word))
            word.removeAll(keepingCapacity: true)
        }

        for index in characters.indices {
            let character = normalized(characters[index])
            // Story text may contain Markdown emphasis markers. They are
            // formatting, not spoken punctuation, and `*` is not part of
            // KokoroAne's acoustic vocabulary.
            if character.isEmpty {
                flushWord()
                continue
            }
            if character == "..." {
                flushWord()
                result.append(.punctuation("."))
                result.append(.punctuation("."))
                result.append(.punctuation("."))
                continue
            }
            if character.allSatisfy({ $0.isLetter || $0.isNumber }) {
                word.append(contentsOf: character)
                continue
            }

            let isConnector = (character == "'" || character == "-")
                && !word.isEmpty
                && characters.indices.contains(index + 1)
                && normalized(characters[index + 1]).first?.isLetter == true
            if isConnector {
                word.append(contentsOf: character)
            } else if let punctuation = character.first, speechPunctuation.contains(punctuation) {
                flushWord()
                result.append(.punctuation(punctuation))
            } else {
                // A dropped symbol can separate two lexical words (for
                // example `foo/bar` or `alpha★beta`). Preserve that boundary
                // without sending the unsupported symbol to the acoustic
                // vocabulary.
                let nextCharacter = characters.indices.contains(index + 1)
                    ? normalized(characters[index + 1])
                    : ""
                if !word.isEmpty,
                   nextCharacter.first?.isLetter == true || nextCharacter.first?.isNumber == true {
                    flushWord()
                    result.append(.punctuation(" "))
                }
            }
        }
        flushWord()
        return result
    }

    /// Only punctuation with a useful prosodic effect is sent to the acoustic
    /// model. Kokoro's vocabulary is intentionally small; decorative symbols,
    /// Markdown delimiters, emoji, currency signs, and code punctuation are
    /// formatting rather than speech and must not become phoneme input.
    private static let speechPunctuation: Set<Character> = [
        "'", "-", ".", ",", "!", "?", ";", ":", "(", ")"
    ]

    /// Normalize Unicode presentation characters and fold accented Latin
    /// letters to the ASCII graphemes supported by the English G2P model.
    /// Returning a String allows one source character such as `…` to become
    /// several supported periods.
    private static func normalized(_ character: Character) -> String {
        switch character {
        case "’", "‘", "′": return "'"
        case "“", "”", "„", "«", "»": return ""
        case "–", "—", "‑", "−": return "-"
        case "…": return "..."
        case "ß", "ẞ": return "ss"
        case "æ", "Æ": return "ae"
        case "œ", "Œ": return "oe"
        case "ø", "Ø": return "o"
        case "ð", "Ð": return "d"
        case "þ", "Þ": return "th"
        case "ł", "Ł": return "l"
        case "đ", "Đ": return "d"
        default:
            let transliterated = String(character).applyingTransform(.toLatin, reverse: false) ?? String(character)
            return transliterated.folding(
                options: [.diacriticInsensitive, .widthInsensitive],
                locale: Locale(identifier: "en_US_POSIX")
            )
        }
    }
}

enum KokoroG2PWordFallback {
    static func pieces(of word: String) -> [String] {
        word.split(whereSeparator: { $0 == "'" || $0 == "-" }).map(String.init)
    }

    /// Joins only validated, successfully recovered components. A failed
    /// component is represented by its omission while neighboring speech is
    /// preserved in source order.
    static func joined(_ pronunciations: [String?]) -> String? {
        let recovered = pronunciations.compactMap { $0 }
        return recovered.isEmpty ? nil : recovered.joined(separator: " ")
    }
}

/// Representative text cases for exercising Kokoro's text boundary behavior.
/// Non-speech symbols are expected to be removed by the shared normalizer;
/// words must be preserved before the text reaches G2P.
enum KokoroEdgeCaseCorpus {
    struct Case: Sendable {
        let name: String
        let text: String
    }

    static let cases: [Case] = [
        .init(name: "markdown-emphasis", text: "*Quiet* **warning** and ~~deleted~~ text."),
        .init(name: "nested-quotes", text: "“She said, ‘Don’t stop—run!’” Then he ran."),
        .init(name: "dashes-and-ellipsis", text: "Wait… no—wait—what? The answer is 42."),
        .init(name: "contractions-and-compounds", text: "It’s a well-known, mother-in-law’s problem."),
        .init(name: "numbers-and-measurements", text: "Room 221B held 3.14 liters at 98.6°F."),
        .init(name: "dates-and-times", text: "On 12/03/2026 at 4:05 p.m., Chapter 7 began."),
        .init(name: "currency-and-math", text: "The total was $19.99—roughly 20% off, or 2 + 2 = 4."),
        .init(name: "urls-and-addresses", text: "Visit https://example.com/a_b?x=1, or email hi@example.com."),
        .init(name: "brackets-and-code", text: "The note said [RETRY]; use `voice_id` (not <default>)."),
        .init(name: "symbols-and-emoji", text: "★ Signal lost. ⚠️ Reconnect… ♥ or leave it?"),
        .init(name: "proper-names", text: "Élodie met José, Nguyen, and O’Connor in Zürich."),
        .init(name: "accented-loanwords", text: "The café served déjà vu, résumé, naïve, and jalapeño."),
        .init(name: "typographic-symbols", text: "Use ©, ™, ®, §, ¶, №, ±, ×, ÷, ≠, →, and ~ as labels."),
        .init(name: "foreign-scripts", text: "She whispered 你好 before leaving. The sign read Привет and مرحبا."),
        .init(name: "mixed-script-name", text: "Élodie met XÆ-A12 beside the alien name Q'Zara-7."),
        .init(name: "invisible-formatting", text: "alpha\u{200B}beta co\u{00AD}operate\u{00A0}normally."),
        .init(name: "directional-controls", text: "safe\u{202E}text\u{202C} remains readable."),
        .init(name: "compound-emoji", text: "The signal 👩‍🚀⚠️ faded; ★ continue."),
        .init(name: "decorative-only", text: "*** ~~ ★ ⚠️ ~~ ***"),
        .init(name: "bounded-identifiers", text: "URL https://example.com/a_b and ID ABC-123-XYZ remain bounded."),
        .init(name: "abbreviations", text: "Dr. A. J. Smith lives in St. Louis, U.S.A."),
        .init(name: "bullet-like-lines", text: "— First: open the door. • Second: check the lock. #3 is optional."),
        .init(name: "long-run-boundary", text: String(repeating: "A careful sentence with ordinary words. ", count: 30)),
    ]
}

/// Kokoro's gold US lexicon is the authoritative pronunciation tier. It
/// includes stress markers; the Core ML G2P remains the OOV fallback.
struct KokoroUSLexicon: Sendable {
    private let entries: [String: String]

    init(entries: [String: String]) {
        var normalizedEntries = entries
        for (word, pronunciation) in entries {
            normalizedEntries[word.lowercased()] = normalizedEntries[word.lowercased()] ?? pronunciation
        }
        self.entries = normalizedEntries
    }

    static func load(from url: URL?) -> KokoroUSLexicon {
        guard let url,
              let data = try? Data(contentsOf: url),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return KokoroUSLexicon(entries: [:])
        }
        var entries: [String: String] = [:]
        entries.reserveCapacity(raw.count)
        for (word, value) in raw {
            if let pronunciation = value as? String {
                entries[word] = pronunciation
                entries[word.lowercased()] = pronunciation
            } else if let variants = value as? [String: Any],
                      let pronunciation = variants["DEFAULT"] as? String {
                entries[word] = pronunciation
                entries[word.lowercased()] = pronunciation
            }
        }
        return KokoroUSLexicon(entries: entries)
    }

    func pronunciation(for word: String) -> String? {
        entries[word] ?? entries[word.lowercased()]
    }
}

/// Applies the small amount of context that the word-level lexicon cannot
/// represent on its own. In normal English, "the" is usually weak before a
/// consonant sound ("thuh") and strong before a vowel sound ("thee").
enum KokoroContextualPronunciation {
    struct Context: Sendable {
        let nextWord: String?
        let previousWord: String?
        let nextPunctuation: Character?
        let previousPunctuation: Character?
    }

    static func pronunciation(
        for word: String,
        context: Context,
        lexicon: KokoroUSLexicon
    ) -> String? {
        let normalizedWord = word.lowercased()
        if let possessive = possessivePronunciation(for: word, lexicon: lexicon) {
            return possessive
        }
        guard normalizedWord == "the" || normalizedWord == "a" else {
            return lexicon.pronunciation(for: word)
        }

        if normalizedWord == "a" {
            // The indefinite article is normally weak in running prose. The
            // gold lexicon stores the emphatic /eɪ/ form, which makes phrases
            // such as “a room” sound like “aye room.”
            let isLabelLetter = context.previousWord?.lowercased() == "plan"
                || context.previousWord?.lowercased() == "grade"
                || context.nextPunctuation == "."
                || (word == "A" && context.nextWord?.first?.isUppercase == true)
                || (context.previousWord == nil && context.nextWord == nil)
            if !isLabelLetter { return "ə" }
            return lexicon.pronunciation(for: word)
        }

        guard let nextWord = context.nextWord, !nextWord.isEmpty else { return "ðə" }
        if let nextPronunciation = lexicon.pronunciation(for: nextWord) {
            return startsWithVowelSound(nextPronunciation) ? "ði" : "ðə"
        }

        // The bundled lexicon covers normal prose. For an OOV word, do not
        // guess from spelling: English initials such as "hour", "honest",
        // "one", and "university" do not reliably indicate the sound.
        return "ðə"
    }

    /// The bundled lexicon contains base words but not every inflected form.
    /// Kokoro's G2P can misread a lexical possessive as two independent words
    /// (for example, “manager's” as “manager s”). Reuse the authoritative base
    /// pronunciation and append the correctly voiced possessive suffix.
    private static func possessivePronunciation(
        for word: String,
        lexicon: KokoroUSLexicon
    ) -> String? {
        guard word.hasSuffix("'s") || word.hasSuffix("'S") else { return nil }
        // Exact lexicon entries are authoritative, including contractions such
        // as “it's”; only derive a possessive pronunciation when the complete
        // token is not already present in the lexicon.
        if let exactPronunciation = lexicon.pronunciation(for: word) {
            return exactPronunciation
        }
        let base = String(word.dropLast(2))
        guard !base.isEmpty, let basePronunciation = lexicon.pronunciation(for: base) else {
            return nil
        }
        let lastSound = basePronunciation.last(where: { !$0.isWhitespace && $0 != "ˈ" && $0 != "ˌ" })
        guard let lastSound else { return basePronunciation + "z" }
        if "szʃʒʧʤ".contains(lastSound) {
            return basePronunciation + "ɪz"
        }
        if "ptkfθ".contains(lastSound) {
            return basePronunciation + "s"
        }
        return basePronunciation + "z"
    }

    static func pronunciation(
        for word: String,
        nextWord: String?,
        previousWord: String? = nil,
        lexicon: KokoroUSLexicon
    ) -> String? {
        pronunciation(
            for: word,
            context: Context(nextWord: nextWord, previousWord: previousWord, nextPunctuation: nil, previousPunctuation: nil),
            lexicon: lexicon
        )
    }

    static func context(
        atToken tokenIndex: Int,
        part partIndex: Int,
        in tokens: [[KokoroTextPart]]
    ) -> Context {
        let following = Array(tokens[tokenIndex].dropFirst(partIndex + 1))
            + tokens.dropFirst(tokenIndex + 1).flatMap { $0 }
        let preceding = tokens[0...tokenIndex].enumerated().reversed().flatMap { index, token in
            token[..<(index == tokenIndex ? partIndex : token.count)].reversed()
        }
        var nextWord: String?
        var nextPunctuation: Character?
        for part in following {
            switch part {
            case .word(let word): nextWord = word
            case .punctuation(let punctuation) where nextPunctuation == nil: nextPunctuation = punctuation
            case .punctuation: continue
            }
            if nextWord != nil { break }
        }
        var previousWord: String?
        var previousPunctuation: Character?
        for part in preceding {
            if case .punctuation(let punctuation) = part,
               punctuation == "." || punctuation == "?" || punctuation == "!" {
                previousPunctuation = punctuation
                break
            }
            switch part {
            case .word(let word): previousWord = word
            case .punctuation(let punctuation) where previousPunctuation == nil:
                previousPunctuation = punctuation
            case .punctuation: continue
            }
            if previousWord != nil { break }
        }
        return Context(nextWord: nextWord, previousWord: previousWord, nextPunctuation: nextPunctuation, previousPunctuation: previousPunctuation)
    }

    static func nextWord(
        afterToken tokenIndex: Int,
        part partIndex: Int,
        in tokens: [[KokoroTextPart]]
    ) -> String? {
        let remainingParts = Array(tokens[tokenIndex].dropFirst(partIndex + 1))
            + tokens.dropFirst(tokenIndex + 1).flatMap { $0 }
        for part in remainingParts {
            if case .word(let word) = part { return word }
        }
        return nil
    }

    static func previousWord(
        beforeToken tokenIndex: Int,
        part partIndex: Int,
        in tokens: [[KokoroTextPart]]
    ) -> String? {
        let precedingParts = tokens[0...tokenIndex].enumerated().reversed().flatMap { index, token in
            token[..<(index == tokenIndex ? partIndex : token.count)].reversed()
        }
        for part in precedingParts {
            switch part {
            case .word(let word): return word
            case .punctuation("."), .punctuation("?"), .punctuation("!"): return nil
            case .punctuation: continue
            }
        }
        return nil
    }

    private static func startsWithVowelSound(_ pronunciation: String) -> Bool {
        let vowelSymbols: Set<Character> = [
            "a", "e", "i", "o", "u", "æ", "ɑ", "ɒ", "ɔ", "ə", "ɛ", "ɪ", "ʊ", "ʌ",
            "A", "E", "I", "O", "U", "W"
        ]
        return pronunciation.first(where: { !$0.isWhitespace && $0 != "ˈ" && $0 != "ˌ" })
            .map { vowelSymbols.contains($0) } ?? false
    }
}

enum KokoroFailureRecovery {
    static func message(reason: String) -> String {
        let detail = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        if detail.isEmpty {
            return "Kokoro narration stopped. Continue with Apple narration from the last spoken position."
        }
        return "Kokoro narration stopped: \(detail) Continue with Apple narration from the last spoken position."
    }
}

private struct KokoroManifest: Decodable {
    struct File: Decodable {
        let path: String
        let bytes: Int
        let sha256: String
    }
    let version: String
    let sampleRate: Int
    let files: [File]
}
