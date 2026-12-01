import XCTest
@testable import CathedralOSApp

final class KokoroExperimentalTextSegmenterTests: XCTestCase {
    func testPreservesSentenceOrderAndContent() {
        let input = "First sentence. Second sentence with a number 42. Third sentence."
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: input).joined(separator: " "),
            input
        )
    }

    func testSplitsLongSentenceAtWordBoundaries() {
        let input = String(repeating: "word ", count: 180) + "finished."
        let segments = KokoroExperimentalTextSegmenter.segments(from: input)
        XCTAssertGreaterThan(segments.count, 1)
        XCTAssertTrue(segments.allSatisfy { $0.count <= KokoroExperimentalTextSegmenter.maximumCharacters })
        XCTAssertEqual(segments.joined(separator: " "), input)
    }

    func testTextNormalizerSeparatesPunctuationFromG2PWords() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "“You came,” said Thomas."),
            [
                .punctuation("\""), .word("You"), .word("came"),
                .punctuation(","), .punctuation("\""),
                .word("said"), .word("Thomas"), .punctuation("."),
            ]
        )
    }

    func testTextNormalizerPreservesContractionsAndHyphenatedWords() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "They’d re-check it."),
            [.word("They'd"), .word("re-check"), .word("it"), .punctuation(".")]
        )
    }

    func testAcousticVocabRejectsUnknownPhonemesInsteadOfDroppingThem() {
        let vocab = KokoroAneVocab(map: ["a": 1, " ": 2])
        XCTAssertThrowsError(try vocab.encode("a?")) { error in
            guard case KokoroAneError.unknownPhoneme("?") = error else {
                return XCTFail("Expected unknown phoneme error, got \(error)")
            }
        }
    }

    func testUSLexiconPreservesStressForKnownWords() {
        let lexicon = KokoroUSLexicon(entries: ["record": "ɹˈɛkɚd"])

        XCTAssertEqual(lexicon.pronunciation(for: "record"), "ɹˈɛkɚd")
        XCTAssertEqual(lexicon.pronunciation(for: "Record"), "ɹˈɛkɚd")
    }

    func testUSLexiconReturnsNilForOOVFallback() {
        let lexicon = KokoroUSLexicon(entries: ["station": "stˈeɪʃən"])

        XCTAssertNil(lexicon.pronunciation(for: "unlistedword"))
    }

    func testUSLexiconSupportsDefaultVariantForHeteronyms() throws {
        let data = try JSONSerialization.data(withJSONObject: [
            "record": ["DEFAULT": "ɹˈɛkəɹd", "VERB": "ɹəkˈɔɹd"]
        ])
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("kokoro-us-gold-test.json")
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let lexicon = KokoroUSLexicon.load(from: url)
        XCTAssertEqual(lexicon.pronunciation(for: "record"), "ɹˈɛkəɹd")
    }

    func testCompletedPlaybackCanReplayFromFirstSegment() {
        XCTAssertTrue(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 3, segmentCount: 7
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: true, nextSegmentIndex: 7, segmentCount: 7
        ))
    }

    func testSpeechNormalizerRemovesQuoteDelimitersButPreservesDialogue() {
        XCTAssertEqual(
            KokoroSpeechTextNormalizer.normalize("“You came after all,” said Thomas."),
            "You came after all, said Thomas."
        )
        XCTAssertTrue(
            KokoroSpeechTextNormalizer.normalize("“”")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .isEmpty
        )
    }

    func testBackgroundPlaybackResumesOnlyForActiveNarration() {
        XCTAssertTrue(KokoroBackgroundPlayback.shouldResume(
            wasPlayingBeforeBackground: true, isPlaying: false
        ))
        XCTAssertFalse(KokoroBackgroundPlayback.shouldResume(
            wasPlayingBeforeBackground: false, isPlaying: false
        ))
    }
}
