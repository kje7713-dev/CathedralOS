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
}
