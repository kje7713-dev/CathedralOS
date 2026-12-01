import Foundation

/// Pure, deterministic segmentation for the experimental player.
/// It preserves source order and content while keeping synthesis requests
/// bounded by sentence count and approximate character length.
enum KokoroExperimentalTextSegmenter {
    static let maximumCharacters = 700

    static func segments(from source: String) -> [String] {
        var sentences: [String] = []
        source.enumerateSubstrings(
            in: source.startIndex..<source.endIndex,
            options: [.bySentences, .substringNotRequired]
        ) { _, range, _, _ in
            let value = String(source[range]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !value.isEmpty { sentences.append(value) }
        }

        var result: [String] = []
        for sentence in sentences {
            if sentence.count <= maximumCharacters {
                result.append(sentence)
                continue
            }
            var current = ""
            for word in sentence.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
                let candidate = current.isEmpty ? String(word) : "\(current) \(word)"
                if candidate.count > maximumCharacters, !current.isEmpty {
                    result.append(current)
                    current = String(word)
                } else {
                    current = candidate
                }
            }
            if !current.isEmpty { result.append(current) }
        }
        return result
    }
}

/// Prepares visible prose for speech without changing the words the user
/// entered. Quotation marks are typography, not spoken content; leaving them
/// in the acoustic input can create an unnatural pause or a clipped onset.
enum KokoroSpeechTextNormalizer {
    static func normalize(_ source: String) -> String {
        source.replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "“", with: "")
            .replacingOccurrences(of: "”", with: "")
            .replacingOccurrences(of: "‘", with: "'")
            .replacingOccurrences(of: "’", with: "'")
    }
}
