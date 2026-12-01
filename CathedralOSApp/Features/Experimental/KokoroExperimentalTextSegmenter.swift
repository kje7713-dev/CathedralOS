import Foundation

/// Pure, deterministic segmentation for the experimental player.
/// It preserves spoken source order and content while removing quote delimiters and normalizing boundary
/// whitespace and keeping synthesis requests bounded by sentence count and approximate character length.
enum KokoroExperimentalTextSegmenter {
    static let maximumCharacters = 700

    enum PassageKind: Equatable {
        case narration
        case dialogue
    }

    struct Passage: Equatable {
        let text: String
        let kind: PassageKind
    }

    static func segments(from source: String) -> [String] {
        boundedPassages(from: source).map(\.text)
    }

    static func boundedPassages(from source: String) -> [Passage] {
        passages(from: source).flatMap { boundedPassages(from: $0) }
    }

    private static func boundedPassages(from passage: Passage) -> [Passage] {
        var sentences: [String] = []
        passage.text.enumerateSubstrings(
                in: passage.text.startIndex..<passage.text.endIndex,
                options: [.bySentences, .substringNotRequired]
            ) { _, range, _, _ in
                let value = String(passage.text[range]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty { sentences.append(value) }
            }

        var result: [Passage] = []
        for sentence in sentences {
            if sentence.count <= maximumCharacters {
                result.append(Passage(text: sentence, kind: passage.kind))
                continue
            }
            var current = ""
            for word in sentence.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
                let candidate = current.isEmpty ? String(word) : "\(current) \(word)"
                if candidate.count > maximumCharacters, !current.isEmpty {
                    result.append(Passage(text: current, kind: passage.kind))
                    current = String(word)
                } else {
                    current = candidate
                }
            }
            if !current.isEmpty { result.append(Passage(text: current, kind: passage.kind)) }
        }
        return result
    }

    /// Gives quoted dialogue its own synthesis request. Kokoro then gets a
    /// complete conversational phrase instead of trying to perform prose,
    /// attribution, and quote delimiters in one acoustic span.
    static func passages(from source: String) -> [Passage] {
        var passages: [Passage] = []
        var outside = ""
        var dialogue = ""
        var inDialogue = false
        var quoteStyle: QuoteStyle?
        var quoteDepth = 0

        func appendOutside() {
            let value = spokenBoundary(outside)
            if !value.isEmpty { passages.append(Passage(text: value, kind: .narration)) }
            outside = ""
        }

        func appendDialogue() {
            let value = spokenDialogue(dialogue)
            if !value.isEmpty { passages.append(Passage(text: value, kind: .dialogue)) }
            dialogue = ""
        }

        for character in source {
            if let style = quoteStyle {
                if character == style.openingDelimiter {
                    quoteDepth += 1
                    dialogue.append(character)
                    continue
                }
                guard character == style.closingDelimiter else {
                    dialogue.append(character)
                    continue
                }
                quoteDepth -= 1
                if quoteDepth == 0 {
                    quoteStyle = nil
                    inDialogue = false
                    appendOutside()
                    appendDialogue()
                } else {
                    dialogue.append(character)
                }
                continue
            }
            if let style = QuoteStyle(openingDelimiter: character) {
                quoteStyle = style
                quoteDepth = 1
                inDialogue = true
            } else {
                outside.append(character)
            }
        }

        if inDialogue {
            outside.append(contentsOf: dialogue)
            dialogue = ""
        }
        appendDialogue()
        appendOutside()
        return passages
    }

    private static func spokenBoundary(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func spokenDialogue(_ value: String) -> String {
        spokenBoundary(value)
            .replacingOccurrences(of: "“", with: "")
            .replacingOccurrences(of: "”", with: "")
            .replacingOccurrences(of: "\"", with: "")
    }

    private enum QuoteStyle {
        case curly
        case straight

        init?(openingDelimiter: Character) {
            switch openingDelimiter {
            case "“": self = .curly
            case "\"": self = .straight
            default: return nil
            }
        }

        var closingDelimiter: Character {
            switch self {
            case .curly: return "”"
            case .straight: return "\""
            }
        }

        var openingDelimiter: Character {
            switch self {
            case .curly: return "“"
            case .straight: return "\""
            }
        }
    }
}
