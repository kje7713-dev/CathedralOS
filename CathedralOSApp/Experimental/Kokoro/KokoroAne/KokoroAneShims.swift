//
//  KokoroAneShims.swift
//  OnDeviceTTS
//
//  Thin replacements for the FluidAudio infrastructure symbols the vendored
//  KokoroAne sources reference (logging, model filenames, resource resolution).
//  Assets are provisioned by `KokoroTTSEngine` into the caller-supplied cache
//  directory, so the "downloader" here only resolves local paths — it never
//  hits the network.
//

import Foundation
import OSLog

/// Unified OSLog subsystem for the whole package.
let ttsLogSubsystem = "com.ondevicetts"

// MARK: - Logging

struct AppLogger: Sendable {
    private let logger: Logger
    init(category: String) { logger = Logger(subsystem: ttsLogSubsystem, category: category) }
    func info(_ message: String) { logger.info("\(message, privacy: .public)") }
    func warning(_ message: String) { logger.warning("\(message, privacy: .public)") }
    func error(_ message: String) { logger.error("\(message, privacy: .public)") }
    func debug(_ message: String) { logger.debug("\(message, privacy: .public)") }
}

// MARK: - Asset filenames (we control both these and the S3 layout)

enum ModelNames {
    enum KokoroAne {
        static let vocab = "acoustic_vocab.json"
    }
    enum G2P {
        static let vocabularyFile = "g2p_vocab.json"
        static let encoderFile = "G2PEncoder.mlmodelc"
        static let decoderFile = "G2PDecoder.mlmodelc"
    }
}

// MARK: - Repo (all English assets live in one flat folder)

enum Repo {
    case kokoro
    case kokoroAne
    case kokoroAneZh

    var folderName: String { "kokoro" }
}

// MARK: - Compute-unit preset (CLI parity; only used by ModelStore.init(preset:))

enum TtsComputeUnitPreset {
    case `default`
    case allAne
    case cpuAndGpu
    case cpuOnly
}

// MARK: - Resource resolver (assets are pre-provisioned; resolve local paths only)

enum KokoroAneResourceDownloader {

    static func ensureModels(variant: KokoroAneVariant, directory: URL) async throws -> URL {
        guard FileManager.default.fileExists(atPath: directory.path) else {
            throw KokoroAneError.modelNotLoaded("assets not provisioned at \(directory.path)")
        }
        return directory
    }

    static func ensureVoicePack(
        _ voice: String, repoDirectory: URL, variant: KokoroAneVariant
    ) async throws -> URL {
        let url = repoDirectory.appendingPathComponent("voices").appendingPathComponent("\(voice).json")
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw KokoroAneError.voicePackMissing(url)
        }
        return url
    }
}
