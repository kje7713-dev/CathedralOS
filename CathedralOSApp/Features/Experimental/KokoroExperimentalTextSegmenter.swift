import Foundation

/// Pure, deterministic segmentation for the experimental player.
/// It preserves spoken source order and content while removing quote delimiters and normalizing boundary
/// whitespace and keeping synthesis requests bounded by sentence count and approximate character length.
enum KokoroExperimentalTextSegmenter {
    static let maximumCharacters = 700

    static func segments(from source: String) -> [String] {
        let passages = dialoguePassages(from: source)
        var sentences: [String] = []
        for passage in passages {
            passage.enumerateSubstrings(
                in: passage.startIndex..<passage.endIndex,
                options: [.bySentences, .substringNotRequired]
            ) { _, range, _, _ in
                let value = String(passage[range]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty { sentences.append(value) }
            }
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

    /// Gives quoted dialogue its own synthesis request. Kokoro then gets a
    /// complete conversational phrase instead of trying to perform prose,
    /// attribution, and quote delimiters in one acoustic span.
    private static func dialoguePassages(from source: String) -> [String] {
        var passages: [String] = []
        var outside = ""
        var dialogue = ""
        var inDialogue = false
        var quoteStyle: QuoteStyle?
        var quoteDepth = 0

        func appendOutside() {
            let value = spokenBoundary(outside)
            if !value.isEmpty { passages.append(value) }
            outside = ""
        }

        func appendDialogue() {
            let value = spokenBoundary(dialogue)
            if !value.isEmpty { passages.append(value) }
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
