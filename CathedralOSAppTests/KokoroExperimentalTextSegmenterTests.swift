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
}
