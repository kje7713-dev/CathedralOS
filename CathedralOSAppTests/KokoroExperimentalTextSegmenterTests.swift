import XCTest
@testable import CathedralOSApp
import ReadiumShared

final class KokoroExperimentalTextSegmenterTests: XCTestCase {
    func testEdgeCaseCorpusContainsNamedRepeatableInputs() {
        let cases = KokoroEdgeCaseCorpus.cases

        XCTAssertGreaterThanOrEqual(cases.count, 10)
        XCTAssertEqual(Set(cases.map(\.name)).count, cases.count)
        XCTAssertTrue(cases.allSatisfy { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    }

    func testEdgeCaseCorpusStaysWithinSegmentBoundaries() {
        for edgeCase in KokoroEdgeCaseCorpus.cases {
            let segments = KokoroExperimentalTextSegmenter.segments(from: edgeCase.text)

            XCTAssertFalse(segments.isEmpty, edgeCase.name)
            XCTAssertTrue(
                segments.allSatisfy { $0.count <= KokoroExperimentalTextSegmenter.maximumCharacters },
                edgeCase.name
            )
        }
    }

    func testEdgeCaseCorpusMarkdownMarkersAreNotPhonemeInput() {
        let emphasis = KokoroEdgeCaseCorpus.cases.first { $0.name == "markdown-emphasis" }!
        let parts = KokoroTextNormalizer.parts(from: emphasis.text)

        XCTAssertFalse(parts.contains { part in
            if case .punctuation("*") = part { return true }
            return false
        })
        XCTAssertTrue(parts.contains(.word("Quiet")))
        XCTAssertTrue(parts.contains(.word("warning")))
    }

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
                .word("You"), .word("came"),
                .punctuation(","),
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

    func testOOVApostropheWordsSplitBeforeG2P() {
        XCTAssertEqual(KokoroG2PWordFallback.pieces(of: "O'Connor"), ["O", "Connor"])
        XCTAssertEqual(KokoroG2PWordFallback.pieces(of: "mother-in-law's"), ["mother", "in", "law", "s"])
        XCTAssertTrue(KokoroG2PWordFallback.pieces(of: "'").isEmpty)
        XCTAssertEqual(KokoroG2PWordFallback.joined(["A", nil, "C"]), "A C")
        XCTAssertNil(KokoroG2PWordFallback.joined([]))
    }

    func testTextNormalizerDropsMarkdownEmphasisMarkers() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "*quiet* **warning**"),
            [.word("quiet"), .word("warning")]
        )
    }

    func testTextNormalizerDropsNonSpeechSymbols() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "Price $19.99 ~ 20% ★ ⚠️ [draft] {retry} foo/bar"),
            [
                .word("Price"), .word("nineteen"), .word("dollars"), .word("and"), .word("ninety-nine"), .word("cents"),
                .word("twenty"), .word("percent"), .word("draft"), .word("retry"),
                .word("foo"), .punctuation(" "), .word("bar"),
            ]
        )
    }

    func testTextNormalizerSpeaksUnambiguousMathAndMeasurementSymbols() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "2 + 2 = 4; 5 × 8; 10 ÷ 2; ±0.5 mm; 98°F"),
            [
                .word("2"), .word("plus"), .word("2"), .word("equals"), .word("4"), .punctuation(";"),
                .word("5"), .word("times"), .word("8"), .punctuation(";"),
                .word("10"), .word("divided"), .word("by"), .word("2"), .punctuation(";"),
                .word("plus"), .word("or"), .word("minus"), .word("zero"), .word("point"), .word("five"), .word("mm"), .punctuation(";"),
                .word("ninety-eight"), .word("degrees"), .word("Fahrenheit"),
            ]
        )
    }

    func testTextNormalizerDoesNotTrapOnNonDecimalUnicodeNumbers() {
        let input = "Beginning 1.² 1.½ 1.Ⅷ 1.٣ 1.９ 1.𝟠 $1.² 1.Ⅷ% ending."
        let words = KokoroTextNormalizer.parts(from: input).compactMap { part -> String? in
            if case .word(let value) = part { return value }
            return nil
        }
        XCTAssertEqual(words.first, "Beginning")
        XCTAssertEqual(words.last, "ending")
    }

    func testTextNormalizerVerbalizesNegativeCelsiusWithoutDroppingSurroundingText() {
        let words = KokoroTextNormalizer.parts(from: "Before −5°C after.").compactMap { part -> String? in
            if case .word(let value) = part { return value }
            return nil
        }
        XCTAssertEqual(words.first, "Before")
        XCTAssertTrue(words.contains("minus"))
        XCTAssertTrue(words.contains("Celsius"))
        XCTAssertEqual(words.last, "after")
    }

    func testSeededUnicodeAnomaliesPreserveReadableSentinels() {
        // Fixed seed keeps failures reproducible while exercising the real
        // narration normalizer rather than a disconnected string helper.
        var state: UInt64 = 0x5EED_889
        let anomalies = ["²", "½", "Ⅷ", "٣", "９", "𝟠", "\u{200B}", "\u{2066}", "★", "🧑‍🚀", "\u{E000}", "�", "×", "—"]
        for _ in 0..<128 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let anomaly = anomalies[Int(state % UInt64(anomalies.count))]
            let parts = KokoroTextNormalizer.parts(from: "Beginning \(anomaly) ending.")
            let words = parts.compactMap { part -> String? in
                if case .word(let value) = part { return value }
                return nil
            }
            XCTAssertEqual(words.first, "Beginning")
            XCTAssertEqual(words.last, "ending")
        }
    }

    func testTextNormalizerFoldsAccentedLatinLettersForEnglishG2P() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "Élodie’s café in Zürich, Straße, cœur, and smørrebrød."),
            [
                .word("Elodie's"), .word("cafe"), .word("in"),
                .word("Zurich"), .punctuation(","), .word("Strasse"), .punctuation(","),
                .word("coeur"), .punctuation(","),
                .word("and"), .word("smorrebrod"),
                .punctuation("."),
            ]
        )
    }

    func testTextNormalizerTransliteratesCommonCyrillicLetters() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "Привет"),
            [.word("Privet")]
        )
    }

    func testDecorativeOnlyCorpusIsExplicitlyNonLexical() {
        let decorative = KokoroEdgeCaseCorpus.cases.first { $0.name == "decorative-only" }!
        XCTAssertTrue(KokoroTextNormalizer.parts(from: decorative.text).isEmpty)
    }

    func testTextNormalizerExpandsEllipsisToSupportedPeriods() {
        XCTAssertEqual(
            KokoroTextNormalizer.parts(from: "Wait… really?"),
            [
                .word("Wait"), .punctuation("."), .punctuation("."),
                .punctuation("."), .word("really"), .punctuation("?"),
            ]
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

    func testAcousticVocabValidationUsesLoadedMapBeforeEncoding() {
        let vocab = KokoroAneVocab(map: ["a": 1, " ": 2])
        XCTAssertTrue(vocab.validates("a a"))
        XCTAssertFalse(vocab.validates("a?"))
        XCTAssertFalse(vocab.validates("!!!"))
        XCTAssertFalse(vocab.validates(""))
        XCTAssertTrue(vocab.contains("a"))
        XCTAssertFalse(vocab.contains("?"))
    }

    func testG2PSkipsEmptyWhitespaceAndFormatArtifacts() {
        XCTAssertNil(KokoroG2POutput.speechPhoneme(from: ""))
        XCTAssertNil(KokoroG2POutput.speechPhoneme(from: " \u{200B}"))
        XCTAssertEqual(KokoroG2POutput.speechPhoneme(from: "ə"), "ə")
    }

    func testUnknownInvisiblePhonemeHasScalarDiagnostic() {
        let error = KokoroAneError.unknownPhoneme("\u{200B}")
        XCTAssertEqual(
            error.errorDescription,
            "KokoroAne acoustic vocabulary is missing phoneme 'U+200B'."
        )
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

    func testUSLexiconSupportsKevinPronunciation() {
        let lexicon = KokoroUSLexicon(entries: ["Kevin": "ˈkɛvɪn"])

        XCTAssertEqual(lexicon.pronunciation(for: "Kevin"), "ˈkɛvɪn")
        XCTAssertEqual(lexicon.pronunciation(for: "kevin"), "ˈkɛvɪn")
    }

    func testPossessiveUsesLexicalBaseAndVoicedSuffix() {
        let lexicon = KokoroUSLexicon(entries: [
            "it's": "ɪts",
            "it": "ɪt",
            "church": "ʧˈɜɹʧ",
            "judge": "ʤˈʌʤ",
            "manager": "mˈænɪʤəɹ",
            "Hester": "hˈɛstəɹ",
            "cat": "kˈæt",
            "class": "klˈæs",
        ])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "it's", nextWord: "ready", lexicon: lexicon
            ),
            "ɪts"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "church's", nextWord: "bell", lexicon: lexicon
            ),
            "ʧˈɜɹʧɪz"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "judge's", nextWord: "ruling", lexicon: lexicon
            ),
            "ʤˈʌʤɪz"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "manager's", nextWord: "office", lexicon: lexicon
            ),
            "mˈænɪʤəɹz"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "Hester's", nextWord: "voice", lexicon: lexicon
            ),
            "hˈɛstəɹz"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "cat's", nextWord: "toy", lexicon: lexicon
            ),
            "kˈæts"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "class's", nextWord: "rules", lexicon: lexicon
            ),
            "klˈæsɪz"
        )
    }

    func testBundledLexiconPreservesParametersAsOneWord() {
        let bundle = Bundle(for: type(of: self))
        let url = bundle.url(forResource: "us_gold", withExtension: "json")
            ?? Bundle.main.url(forResource: "us_gold", withExtension: "json")
        let lexicon = KokoroUSLexicon.load(from: url)

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "parameters", nextWord: "matter", lexicon: lexicon
            ),
            "pəɹˈæməɾəɹz"
        )
    }

    func testBundledLexiconContainsKevinPronunciation() {
        let bundle = Bundle(for: type(of: self))
        let url = bundle.url(forResource: "us_gold", withExtension: "json")
            ?? Bundle.main.url(forResource: "us_gold", withExtension: "json")
        let lexicon = KokoroUSLexicon.load(from: url)

        XCTAssertEqual(lexicon.pronunciation(for: "Kevin"), "ˈkɛvɪn")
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

    func testTheUsesWeakFormBeforeConsonantSound() {
        let lexicon = KokoroUSLexicon(entries: ["station": "stˈeɪʃən"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "station", lexicon: lexicon
            ),
            "ðə"
        )
    }

    func testContextualArticlesOverrideTheirLexiconEntries() {
        let lexicon = KokoroUSLexicon(entries: [
            "the": "ði",
            "a": "eɪ",
            "station": "stˈeɪʃən",
            "room": "ɹˈuːm",
        ])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "station", lexicon: lexicon
            ),
            "ðə"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "a", nextWord: "room", lexicon: lexicon
            ),
            "ə"
        )
    }

    func testTheUsesStrongFormBeforeVowelSound() {
        let lexicon = KokoroUSLexicon(entries: ["old": "ˈOld"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "old", lexicon: lexicon
            ),
            "ði"
        )
    }

    func testTheUsesStrongFormForKokoroDiphthongSymbol() {
        let lexicon = KokoroUSLexicon(entries: ["hour": "ˈWəɹ"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "hour", lexicon: lexicon
            ),
            "ði"
        )
    }

    func testTheUsesWeakFormWhenNextWordIsOutOfVocabulary() {
        let lexicon = KokoroUSLexicon(entries: [:])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "university", lexicon: lexicon
            ),
            "ðə"
        )
    }

    func testTheContextRulePreservesOtherLexiconWords() {
        let lexicon = KokoroUSLexicon(entries: ["record": "ɹˈɛkɚd"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "record", nextWord: nil, lexicon: lexicon
            ),
            "ɹˈɛkɚd"
        )
    }

    func testAUsesWeakFormInRunningProse() {
        let lexicon = KokoroUSLexicon(entries: ["room": "ɹˈuːm"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "a", nextWord: "room", lexicon: lexicon
            ),
            "ə"
        )
    }

    func testSentenceInitialUppercaseArticleUsesWeakForm() {
        let lexicon = KokoroUSLexicon(entries: ["A": "ˈA", "room": "ɹˈuːm"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "A", nextWord: "room", previousWord: nil, lexicon: lexicon
            ),
            "ə"
        )
    }

    func testUppercaseArticleIsStrongInLabelsAndStandaloneLetters() {
        let lexicon = KokoroUSLexicon(entries: ["A": "ˈA"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "A", nextWord: nil, previousWord: "Plan", lexicon: lexicon
            ),
            "ˈA"
        )
        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "A", nextWord: "B", previousWord: nil, lexicon: lexicon
            ),
            "ˈA"
        )
    }

    func testArticleContextUsesAdjacentPunctuationAndCaseInsensitiveLabels() {
        let lexicon = KokoroUSLexicon(entries: ["A": "ˈA", "a": "ˈA"])

        func pronunciation(_ text: String, word: String) -> String? {
            let tokens = KokoroTextNormalizer.tokens(from: text)
            for (tokenIndex, token) in tokens.enumerated() {
                for (partIndex, part) in token.enumerated() {
                    if case .word(let value) = part, value == word {
                        return KokoroContextualPronunciation.pronunciation(
                            for: value,
                            context: KokoroContextualPronunciation.context(atToken: tokenIndex, part: partIndex, in: tokens),
                            lexicon: lexicon
                        )
                    }
                }
            }
            return nil
        }

        XCTAssertEqual(pronunciation("A room", word: "A"), "ə")
        XCTAssertEqual(pronunciation("Plan A", word: "A"), "ˈA")
        XCTAssertEqual(pronunciation("grade a", word: "a"), "ˈA")
        XCTAssertEqual(pronunciation("A. first objective", word: "A"), "ˈA")
        XCTAssertEqual(pronunciation("a. first objective", word: "a"), "ˈA")
    }

    func testFailureRecoveryPreservesUnderlyingReason() {
        XCTAssertEqual(
            KokoroFailureRecovery.message(reason: "The audio engine stopped."),
            "Kokoro narration stopped: The audio engine stopped. Continue with Apple narration from the last spoken position."
        )
    }

    func testFailureRecoveryFallsBackToGenericMessageForBlankReason() {
        XCTAssertEqual(
            KokoroFailureRecovery.message(reason: "  "),
            "Kokoro narration stopped. Continue with Apple narration from the last spoken position."
        )
    }

    @MainActor
    func testRecoveryDoesNotSubdivideSuccessfulSynthesis() async throws {
        let probe = SynthesisRecoveryProbe()
        let output = try await KokoroSynthesisRecovery.recover(text: "one sentence", synthesize: { text in
            await probe.record(text)
            return text.utf8.map { Float($0) }
        })

        XCTAssertEqual(output, "one sentence".utf8.map { Float($0) })
        let calls = await probe.values()
        XCTAssertEqual(calls, ["one sentence"])
    }

    @MainActor
    func testRecoveryHandlesShortAcousticFailureAndPreservesOrder() async throws {
        let probe = SynthesisRecoveryProbe()
        let input = "alpha beta gamma delta"
        let output = try await KokoroSynthesisRecovery.recover(text: input, synthesize: { text in
            await probe.record(text)
            if text.count > 12 {
                throw KokoroAneError.acousticFramesExceedCap(have: 2_001, cap: 2_000)
            }
            return text.utf8.map { Float($0) }
        })

        XCTAssertEqual(output, input.utf8.map { Float($0) })
        let calls = await probe.values()
        XCTAssertGreaterThan(calls.count, 1)
    }

    @MainActor
    func testRecoveryRecursivelyHandlesAcousticAndPhonemeFailures() async throws {
        for error in [
            KokoroAneError.acousticFramesExceedCap(have: 2_001, cap: 2_000),
            KokoroAneError.phonemeSequenceTooLong(511),
        ] {
            let probe = SynthesisRecoveryProbe()
            let input = "one two three four five six seven eight"
            let output = try await KokoroSynthesisRecovery.recover(text: input, synthesize: { text in
                await probe.record(text)
                if text.split(separator: " ").count > 1 {
                    throw error
                }
                return text.utf8.map { Float($0) }
            })

            XCTAssertEqual(output, input.utf8.map { Float($0) })
            let calls = await probe.values()
            XCTAssertGreaterThan(calls.count, 3)
        }
    }

    @MainActor
    func testRecoveryPrefersSentencesAndPreservesPunctuation() async throws {
        let input = "First sentence! Second sentence?"
        let probe = SynthesisRecoveryProbe()
        let output = try await KokoroSynthesisRecovery.recover(text: input, synthesize: { text in
            await probe.record(text)
            if text == input { throw KokoroAneError.phonemeSequenceTooLong(511) }
            return text.utf8.map { Float($0) }
        })

        XCTAssertEqual(output, input.utf8.map { Float($0) })
        let calls = await probe.values()
        XCTAssertEqual(calls, [input, "First sentence! ", "Second sentence?"])
    }

    @MainActor
    func testRecoverySubdividesPostAlbertPredictionFailures() async throws {
        let input = "First sentence! Second sentence?"
        let probe = SynthesisRecoveryProbe()
        let output = try await KokoroSynthesisRecovery.recover(text: input, synthesize: { text in
            await probe.record(text)
            if text == input {
                throw KokoroAneError.predictionFailed(
                    stage: KokoroAneStage.postAlbert.rawValue,
                    underlying: NSError(domain: "CoreML", code: 1))
            }
            return text.utf8.map { Float($0) }
        }, classifyTextLocal: { _ in true })

        XCTAssertEqual(output, input.utf8.map { Float($0) })
        let calls = await probe.values()
        XCTAssertEqual(calls, [input, "First sentence! ", "Second sentence?"])
    }

    @MainActor
    func testPersistentPostAlbertFailurePropagatesWithoutSubdivision() async {
        let probe = SynthesisRecoveryProbe()
        let events = RecoveryEventProbe()
        let failure = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.postAlbert.rawValue,
            underlying: NSError(domain: "CoreML", code: 99))
        do {
            _ = try await KokoroSynthesisRecovery.recover(
                text: "alpha beta",
                synthesize: { text in
                    await probe.record(text)
                    throw failure
                },
                classifyTextLocal: { _ in false },
                onRecovery: { event in events.record(event) }
            )
            XCTFail("Expected systemic postAlbert failure")
        } catch let error as KokoroAneError {
            guard case .predictionFailed(let stage, _) = error else {
                return XCTFail("Wrong error: \(error)")
            }
            XCTAssertEqual(stage, KokoroAneStage.postAlbert.rawValue)
            let calls = await probe.values()
            XCTAssertEqual(calls, ["alpha beta"])
            XCTAssertFalse(events.values().contains { $0.category == .subdivision })
            XCTAssertFalse(events.values().contains { $0.category == .skippedText })
        } catch {
            XCTFail("Wrong error: \(error)")
        }
    }

    @MainActor
    func testSystemicPostAlbertFailureNeverSubdividesAtDepthOrAfterBudget() async {
        for (depth, budget) in [(8, KokoroRecoveryBudget()), (0, KokoroRecoveryBudget())] {
            if depth == 0 {
                while budget.consume() {}
            }
            let probe = SynthesisRecoveryProbe()
            let events = RecoveryEventProbe()
            let failure = KokoroAneError.predictionFailed(
                stage: KokoroAneStage.postAlbert.rawValue,
                underlying: NSError(domain: "CoreML", code: 100 + depth))
            do {
                _ = try await KokoroSynthesisRecovery.recover(
                    text: "alpha beta",
                    synthesize: { text in
                        await probe.record(text)
                        throw failure
                    },
                    depth: depth,
                    budget: budget,
                    classifyTextLocal: { _ in false },
                    onRecovery: { event in events.record(event) }
                )
                XCTFail("Expected systemic postAlbert failure")
            } catch {
                let calls = await probe.values()
                XCTAssertEqual(calls, ["alpha beta"])
                XCTAssertTrue(events.values().isEmpty)
            }
        }
    }

    @MainActor
    func testG2PHealthCheckDoesNotReusePositiveEvidenceAfterRuntimeFailure() async throws {
        let probe = SequencedHealthProbe(outcomes: [
            .success(["AH"]),
            .success(["AH"]),
        ])
        let model = G2PModel(modelsDirectory: URL(fileURLWithPath: "/unused"), healthProbe: {
            try probe.next()
        })

        let initialHealth = try await model.healthCheck()
        XCTAssertTrue(initialHealth)
        await model.invalidateHealthCheck()
        let revalidatedHealth = try await model.healthCheck(afterRuntimeFailure: true)
        XCTAssertTrue(revalidatedHealth)
        XCTAssertEqual(probe.count(), 2)
    }

    @MainActor
    func testG2PHealthCheckPropagatesEncoderAndDecoderFailures() async {
        for failure in [G2PModel.G2PModelError.encoderPredictionFailed,
                        G2PModel.G2PModelError.decoderPredictionFailed] {
            let model = G2PModel(modelsDirectory: URL(fileURLWithPath: "/unused"), healthProbe: {
                throw failure
            })
            do {
                _ = try await model.healthCheck(afterRuntimeFailure: true)
                XCTFail("Expected runtime failure to propagate")
            } catch let error as G2PModel.G2PModelError {
                XCTAssertEqual(error.localizedDescription, failure.localizedDescription)
            } catch {
                XCTFail("Wrong error: \(error)")
            }
        }
    }

    @MainActor
    func testG2PHealthCheckHonorsCancellationBeforeProbe() async {
        let probe = SequencedHealthProbe(outcomes: [.success(["AH"])])
        let model = G2PModel(modelsDirectory: URL(fileURLWithPath: "/unused"), healthProbe: {
            try probe.next()
        })
        let task = Task {
            try await model.healthCheck(afterRuntimeFailure: true)
        }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
        XCTAssertEqual(probe.count(), 0)
    }

    @MainActor
    func testCancelledG2PHealthProbeDoesNotContaminateNextValidation() async throws {
        let probe = SequencedHealthProbe(outcomes: [
            .failure(CancellationError()),
            .success(["AH"]),
        ])
        let model = G2PModel(modelsDirectory: URL(fileURLWithPath: "/unused"), healthProbe: {
            try probe.next()
        })

        do {
            _ = try await model.healthCheck(afterRuntimeFailure: true)
            XCTFail("Expected cancellation")
        } catch is CancellationError {
        }
        let recovered = try await model.healthCheck(afterRuntimeFailure: true)
        XCTAssertTrue(recovered)
        XCTAssertEqual(probe.count(), 2)
    }

    @MainActor
    func testPreviouslyUnhealthyG2PRuntimeCanRecoverAfterHealthReset() async throws {
        let probe = SequencedHealthProbe(outcomes: [
            .failure(G2PModel.G2PModelError.encoderPredictionFailed),
            .success(["AH"]),
        ])
        let model = G2PModel(modelsDirectory: URL(fileURLWithPath: "/unused"), healthProbe: {
            try probe.next()
        })

        do {
            _ = try await model.healthCheck(afterRuntimeFailure: true)
            XCTFail("Expected initial runtime failure")
        } catch is G2PModel.G2PModelError {
        }
        await model.resetHealthState()
        let recovered = try await model.healthCheck(afterRuntimeFailure: true)
        XCTAssertTrue(recovered)
        XCTAssertEqual(probe.count(), 2)
    }

    @MainActor
    func testUnsupportedAndEmptyG2PResultsDoNotInvokeHealthProbe() async throws {
        let probe = SequencedHealthProbe(outcomes: [.success(["AH"])])
        let model = G2PModel(
            modelsDirectory: URL(fileURLWithPath: "/unused"),
            healthProbe: { try probe.next() },
            phonemizeProbe: { word in word == "unsupported" ? nil : [] }
        )

        let unsupported = try await model.phonemize(word: "unsupported")
        XCTAssertNil(unsupported)
        let empty = try await model.phonemize(word: "empty")
        XCTAssertEqual(empty ?? ["unexpected"], [])
        XCTAssertEqual(probe.count(), 0)
    }

    func testInvalidAcousticVocabularyResultIsRejectedWithoutRuntimeProbe() {
        let vocab = KokoroAneVocab(map: ["a": 1])
        XCTAssertFalse(KokoroG2POutput.validatedSequence(["?"], against: vocab) != nil)
        XCTAssertThrowsError(try vocab.encode("?"))
    }

    @MainActor
    func testAcousticHealthProbeRevalidatesAfterPreviouslyHealthyFailure() async throws {
        let probe = SequencedAudioHealthProbe(outcomes: [
            .success([0.1]),
            .failure(NSError(domain: "CoreML", code: 99)),
        ])
        let engine = KokoroTTSEngine(
            baseURL: URL(fileURLWithPath: "/unused"),
            cacheDirectory: URL(fileURLWithPath: "/unused"),
            acousticHealthProbe: { text, voice, speed in
                try await probe.next(text: text, voice: voice, speed: speed)
            }
        )
        let failure = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.postAlbert.rawValue,
            underlying: NSError(domain: "CoreML", code: 1))

        let firstClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        XCTAssertTrue(firstClassification)
        let secondClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        XCTAssertFalse(secondClassification)
        let probeCount = await probe.count()
        XCTAssertEqual(probeCount, 2)
    }

    @MainActor
    func testAcousticHealthEvidenceIsIsolatedByVoiceAndSpeed() async throws {
        let probe = SequencedAudioHealthProbe(outcomes: [
            .failure(NSError(domain: "CoreML", code: 10)),
            .success([0.1]),
            .success([0.1]),
        ])
        let engine = KokoroTTSEngine(
            baseURL: URL(fileURLWithPath: "/unused"),
            cacheDirectory: URL(fileURLWithPath: "/unused"),
            acousticHealthProbe: { text, voice, speed in
                try await probe.next(text: text, voice: voice, speed: speed)
            }
        )
        let failure = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.postAlbert.rawValue,
            underlying: NSError(domain: "CoreML", code: 11))

        let firstClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        let repeatedClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        let otherVoiceClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "bf", speed: 1)
        let otherSpeedClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1.25)
        XCTAssertFalse(firstClassification)
        XCTAssertFalse(repeatedClassification)
        XCTAssertTrue(otherVoiceClassification)
        XCTAssertTrue(otherSpeedClassification)
        let configurations = await probe.configurations()
        XCTAssertEqual(configurations.count, 3)
        XCTAssertEqual(configurations[0].voice, "af")
        XCTAssertEqual(configurations[0].speed, 1)
        XCTAssertEqual(configurations[1].voice, "bf")
        XCTAssertEqual(configurations[1].speed, 1)
        XCTAssertEqual(configurations[2].voice, "af")
        XCTAssertEqual(configurations[2].speed, 1.25)
    }

    @MainActor
    func testAcousticHealthEvidenceResetsForAHealthyRuntime() async throws {
        let probe = SequencedAudioHealthProbe(outcomes: [
            .failure(NSError(domain: "CoreML", code: 12)),
            .success([0.1]),
        ])
        let engine = KokoroTTSEngine(
            baseURL: URL(fileURLWithPath: "/unused"),
            cacheDirectory: URL(fileURLWithPath: "/unused"),
            acousticHealthProbe: { text, voice, speed in
                try await probe.next(text: text, voice: voice, speed: speed)
            }
        )
        let failure = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.postAlbert.rawValue,
            underlying: NSError(domain: "CoreML", code: 13))

        let initialClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        XCTAssertFalse(initialClassification)
        await engine.resetAcousticHealthEvidence()
        let recoveredClassification = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        XCTAssertTrue(recoveredClassification)
        let probeCount = await probe.count()
        XCTAssertEqual(probeCount, 2)
    }

    @MainActor
    func testCancelledAcousticHealthProbeDoesNotContaminateNextValidation() async throws {
        let probe = SequencedAudioHealthProbe(outcomes: [.success([0.1])])
        let engine = KokoroTTSEngine(
            baseURL: URL(fileURLWithPath: "/unused"),
            cacheDirectory: URL(fileURLWithPath: "/unused"),
            acousticHealthProbe: { text, voice, speed in
                try await Task.sleep(nanoseconds: 50_000_000)
                try Task.checkCancellation()
                return try await probe.next(text: text, voice: voice, speed: speed)
            }
        )
        let failure = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.postAlbert.rawValue,
            underlying: NSError(domain: "CoreML", code: 14))
        let task = Task {
            try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        }
        try await Task.sleep(nanoseconds: 5_000_000)
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {
        }
        let recovered = try await engine.isTextLocalAcousticFailure(failure, voice: "af", speed: 1)
        XCTAssertTrue(recovered)
        let probeCount = await probe.count()
        XCTAssertEqual(probeCount, 1)
    }

    @MainActor
    func testInputSpecificPostAlbertFailureAfterBudgetExhaustionPreservesOrder() async throws {
        let budget = KokoroRecoveryBudget()
        while budget.consume() {}
        let input = "alpha broken omega"
        let output = try await KokoroSynthesisRecovery.recover(
            text: input,
            synthesize: { text in
                if text.contains("broken") {
                    throw KokoroAneError.predictionFailed(
                        stage: KokoroAneStage.postAlbert.rawValue,
                        underlying: NSError(domain: "CoreML", code: 1))
                }
                return text.utf8.map(Float.init)
            },
            budget: budget,
            classifyTextLocal: { _ in true }
        )
        XCTAssertEqual(
            String(decoding: output.map { UInt8($0) }, as: UTF8.self),
            "alpha omega"
        )
    }

    @MainActor
    func testInputSpecificPostAlbertFailureAtDepthLimitIsIsolated() async throws {
        let input = "alpha broken omega"
        let output = try await KokoroSynthesisRecovery.recover(
            text: input,
            synthesize: { text in
                if text.contains("broken") {
                    throw KokoroAneError.predictionFailed(
                        stage: KokoroAneStage.postAlbert.rawValue,
                        underlying: NSError(domain: "CoreML", code: 1))
                }
                return text.utf8.map(Float.init)
            },
            depth: 8,
            classifyTextLocal: { _ in true }
        )
        XCTAssertEqual(
            String(decoding: output.map { UInt8($0) }, as: UTF8.self),
            "alpha omega"
        )
    }

    @MainActor
    func testRecoveryDoesNotSubdivideLaterStagePredictionFailures() async {
        let unrelated = KokoroAneError.predictionFailed(
            stage: KokoroAneStage.alignment.rawValue,
            underlying: NSError(domain: "CoreML", code: 1))
        do {
            _ = try await KokoroSynthesisRecovery.recover(text: "one two", synthesize: { _ in throw unrelated })
            XCTFail("Expected later-stage prediction failure")
        } catch let error as KokoroAneError {
            guard case .predictionFailed(let stage, _) = error else {
                return XCTFail("Wrong error: \(error)")
            }
            XCTAssertEqual(stage, KokoroAneStage.alignment.rawValue)
        } catch {
            XCTFail("Wrong error: \(error)")
        }
    }

    @MainActor
    func testRecoverySkipsSingleTextLocalFragmentButPropagatesInfrastructureErrors() async {
        let unrelated = KokoroAneError.unknownPhoneme("?")
        do {
            let skipped = try await KokoroSynthesisRecovery.recover(text: "one", synthesize: { _ in throw unrelated })
            XCTAssertEqual(skipped, [])
        } catch {
            XCTFail("Text-local recovery should return an explicit empty result: \(error)")
        }

        let infrastructure = KokoroAneError.modelNotLoaded("test")
        do {
            _ = try await KokoroSynthesisRecovery.recover(text: "one", synthesize: { _ in throw infrastructure })
            XCTFail("Expected infrastructure error")
        } catch let error as KokoroAneError {
            guard case .modelNotLoaded = error else { return XCTFail("Wrong error: \(error)") }
        } catch {
            XCTFail("Wrong error: \(error)")
        }
    }

    func testLongUnbrokenWordsAreBoundedIntoGraphemeSafePassages() {
        let input = String(repeating: "x", count: KokoroExperimentalTextSegmenter.maximumCharacters + 37)
        let passages = KokoroExperimentalTextSegmenter.boundedPassages(from: input)
        XCTAssertGreaterThan(passages.count, 1)
        XCTAssertTrue(passages.allSatisfy { $0.text.count <= KokoroExperimentalTextSegmenter.maximumCharacters })
        XCTAssertEqual(passages.map(\.text).joined(), input)
    }

    func testRecoveryEmitsStructuredEventsForSubdivisionAndSkippedText() async throws {
        let events = RecoveryEventProbe()
        let output = try await KokoroSynthesisRecovery.recover(
            text: "good bad", synthesize: { text in
                if text.contains("bad") { throw KokoroAneError.unknownPhoneme("?") }
                return text.utf8.map(Float.init)
            },
            onRecovery: { event in events.record(event) }
        )
        XCTAssertEqual(output, "good ".utf8.map(Float.init))
        let recorded = events.values()
        XCTAssertTrue(recorded.contains { $0.category == .subdivision })
        XCTAssertTrue(recorded.contains { $0.category == .skippedText })
    }

    func testRecoveryBoundsSingleUnbrokenTextLocalFailureWithoutThrowing() async throws {
        let probe = SynthesisRecoveryProbe()
        let input = String(repeating: "x", count: 40)
        let output = try await KokoroSynthesisRecovery.recover(text: input, synthesize: { text in
            await probe.record(text)
            throw KokoroAneError.phonemeSequenceTooLong(text.count)
        })

        XCTAssertTrue(output.isEmpty)
        let calls = await probe.values()
        XCTAssertTrue(calls.contains { $0.count < input.count })
        XCTAssertTrue(calls.allSatisfy { $0.count <= input.count })
    }

    @MainActor
    func testRecoveryPreservesValidAudioBeforeAndAfterTextLocalFailure() async throws {
        let probe = SynthesisRecoveryProbe()
        let output = try await KokoroSynthesisRecovery.recover(text: "alpha broken gamma", synthesize: { text in
            await probe.record(text)
            if text.contains("broken") { throw KokoroAneError.unknownPhoneme("?") }
            return text.utf8.map { Float($0) }
        })

        XCTAssertEqual(output, "alpha ".utf8.map { Float($0) } + "gamma".utf8.map { Float($0) })
        let calls = await probe.values()
        XCTAssertTrue(calls.contains("alpha "))
        XCTAssertTrue(calls.contains("gamma"))
    }

    @MainActor
    func testRecoveryBudgetExhaustionStillSynthesizesReadableTrailingText() async throws {
        let events = RecoveryEventProbe()
        let probe = SynthesisRecoveryProbe()
        let input = "alpha " + String(repeating: "broken ", count: 280) + "omega"
        let output = try await KokoroSynthesisRecovery.recover(
            text: input,
            synthesize: { text in
                await probe.record(text)
                if text.contains("broken") { throw KokoroAneError.unknownPhoneme("?") }
                return text.utf8.map(Float.init)
            },
            onRecovery: { event in events.record(event) }
        )
        let rendered = String(decoding: output.map { UInt8($0) }, as: UTF8.self)
        XCTAssertTrue(rendered.contains("alpha"))
        XCTAssertTrue(rendered.contains("omega"))
        let recorded = events.values()
        XCTAssertTrue(recorded.contains { $0.category == .budgetExhausted })
        let calls = await probe.values()
        XCTAssertGreaterThan(calls.count, 256)
        XCTAssertLessThan(calls.count, 1_024)
    }

    @MainActor
    func testRecoveryHonorsCancellationBeforeSynthesis() async {
        let task = Task {
            try await KokoroSynthesisRecovery.recover(text: "one two", synthesize: { _ in
                throw KokoroAneError.acousticFramesExceedCap(have: 2_001, cap: 2_000)
            })
        }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {
            // Expected.
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    @MainActor
    func testRecoveryPropagatesCancellationAfterInitialSynthesis() async {
        let task = Task {
            try await KokoroSynthesisRecovery.recover(text: "one", synthesize: { _ in
                withUnsafeCurrentTask { $0?.cancel() }
                return [1]
            })
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    @MainActor
    func testRecoveryPropagatesCancellationAfterRecursiveSubdivision() async {
        let task = Task {
            try await KokoroSynthesisRecovery.recover(text: "one two", synthesize: { text in
                if text == "one two" {
                    throw KokoroAneError.acousticFramesExceedCap(have: 2_001, cap: 2_000)
                }
                withUnsafeCurrentTask { $0?.cancel() }
                return text.utf8.map { Float($0) }
            })
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    @MainActor
    func testRecoveryPropagatesCancellationFromDegradedChildSynthesis() async {
        let budget = KokoroRecoveryBudget()
        for _ in 0..<256 { XCTAssertTrue(budget.consume()) }
        let task = Task {
            try await KokoroSynthesisRecovery.recover(
                text: "one two",
                synthesize: { text in
                    if text == "one two" {
                        throw KokoroAneError.acousticFramesExceedCap(have: 2_001, cap: 2_000)
                    }
                    withUnsafeCurrentTask { $0?.cancel() }
                    return text.utf8.map(Float.init)
                },
                budget: budget
            )
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation from degraded child synthesis")
        } catch is CancellationError {
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    func testCompletedPlaybackCanReplayFromFirstSegment() {
        XCTAssertTrue(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, outstandingPlaybackBuffers: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 3, segmentCount: 7, outstandingPlaybackBuffers: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: true, nextSegmentIndex: 7, segmentCount: 7, outstandingPlaybackBuffers: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, outstandingPlaybackBuffers: 1
        ))
    }

    func testShortOutstandingBuffersNeverTriggerReplay() {
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, outstandingPlaybackBuffers: 1
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, outstandingPlaybackBuffers: 3
        ))
    }

    func testGenerationGateRejectsLateCanceledWork() {
        let current = UUID()
        XCTAssertTrue(KokoroGenerationGate.accepts(id: current, currentID: current, isCancelled: false))
        XCTAssertFalse(KokoroGenerationGate.accepts(id: UUID(), currentID: current, isCancelled: false))
        XCTAssertFalse(KokoroGenerationGate.accepts(id: current, currentID: current, isCancelled: true))
    }

    func testProviderTransitionPreservesStoppedPausedAndPlayingIntent() {
        XCTAssertFalse(EPUBNarrationTransitionIntent.stopped.shouldPlay)
        XCTAssertFalse(EPUBNarrationTransitionIntent.stopped.shouldPrepare)
        XCTAssertFalse(EPUBNarrationTransitionIntent.paused.shouldPlay)
        XCTAssertTrue(EPUBNarrationTransitionIntent.paused.shouldPrepare)
        XCTAssertTrue(EPUBNarrationTransitionIntent.playing.shouldPlay)
        XCTAssertFalse(EPUBNarrationTransitionIntent.playing.shouldPrepare)
    }

    func testNarrationResumeSeparatesSpokenCheckpointFromVisualNavigation() {
        let visual = Locator(href: URL(string: "chapter-one.xhtml")!, mediaType: .xhtml)
        let spoken = Locator(href: URL(string: "chapter-two.xhtml")!, mediaType: .xhtml)
        let manual = Locator(href: URL(string: "chapter-three.xhtml")!, mediaType: .xhtml)

        XCTAssertEqual(
            KokoroNarrationResumePolicy.contentStart(
                manualNavigation: nil,
                explicitCheckpoint: nil,
                narrationCheckpoint: spoken,
                visualLocation: visual
            ),
            spoken
        )
        XCTAssertNil(
            KokoroNarrationResumePolicy.resumeAfter(
                manualNavigation: manual,
                explicitCheckpoint: nil,
                narrationCheckpoint: spoken,
                checkpoint: .completed(spoken)
            )
        )
        XCTAssertEqual(
            KokoroNarrationResumePolicy.resumeAfter(
                manualNavigation: nil,
                explicitCheckpoint: nil,
                narrationCheckpoint: spoken,
                checkpoint: .completed(spoken)
            ),
            spoken
        )
        XCTAssertNil(
            KokoroNarrationResumePolicy.resumeAfter(
                manualNavigation: nil,
                explicitCheckpoint: nil,
                narrationCheckpoint: spoken,
                checkpoint: .partial(spoken)
            )
        )
    }

    @MainActor
    func testProductionLazyStartClearsUserPauseAfterPreparing() async {
        let controller = KokoroNarrationController(ownsRemoteCommands: false)
        let passage = KokoroExperimentalTextSegmenter.Passage(text: "A sentence.", kind: .narration)
        controller.prepare(passages: { passage })
        XCTAssertTrue(controller.userPaused)

        controller.play(passages: { passage })
        XCTAssertFalse(controller.userPaused)
        controller.stop()
    }

    func testLocalProvisioningWinsWithoutDownloadAuthorization() {
        XCTAssertEqual(
            KokoroProvisioningSource.choose(localAssetsValid: true, downloadAuthorized: false),
            .local
        )
        XCTAssertEqual(
            KokoroProvisioningSource.choose(localAssetsValid: false, downloadAuthorized: false),
            .unavailable
        )
        XCTAssertEqual(
            KokoroProvisioningSource.choose(localAssetsValid: false, downloadAuthorized: true),
            .remote
        )
    }

    func testCompletionWaitsForBothSourceExhaustionAndAudioDrain() {
        XCTAssertFalse(KokoroPlaybackCompletion.shouldComplete(
            sourceExhausted: false, nextSegmentIndex: 1, segmentCount: 1,
            bufferedSeconds: 0, outstandingPlaybackBuffers: 0, alreadyCompleted: false
        ))
        XCTAssertFalse(KokoroPlaybackCompletion.shouldComplete(
            sourceExhausted: true, nextSegmentIndex: 1, segmentCount: 1,
            bufferedSeconds: 1, outstandingPlaybackBuffers: 1, alreadyCompleted: false
        ))
        XCTAssertTrue(KokoroPlaybackCompletion.shouldComplete(
            sourceExhausted: true, nextSegmentIndex: 1, segmentCount: 1,
            bufferedSeconds: 0, outstandingPlaybackBuffers: 0, alreadyCompleted: false
        ))
        XCTAssertFalse(KokoroPlaybackCompletion.shouldComplete(
            sourceExhausted: true, nextSegmentIndex: 1, segmentCount: 1,
            bufferedSeconds: 0, outstandingPlaybackBuffers: 0, alreadyCompleted: true
        ))
        XCTAssertFalse(KokoroPlaybackCompletion.shouldComplete(
            sourceExhausted: true, nextSegmentIndex: 1, segmentCount: 1,
            bufferedSeconds: 0, outstandingPlaybackBuffers: 1, alreadyCompleted: false
        ))
    }

    func testDiagnosticBackendsKeepPrerecordedAudioOffTheAudioEngine() {
        XCTAssertFalse(KokoroPlaybackBackend.prerecorded.usesAudioEngine)
        XCTAssertTrue(KokoroPlaybackBackend.pregeneratedPCM.usesAudioEngine)
        XCTAssertTrue(KokoroPlaybackBackend.kokoro.usesAudioEngine)
    }

    func testPauseIntentIsRecordedDuringAnInterruption() {
        XCTAssertTrue(KokoroPlaybackIntent.shouldRecordPause(
            isPlaying: false,
            wasInterrupted: true,
            wasPlayingBeforeBackground: false,
            wasPlayingBeforeInterruption: true,
            hasDiagnosticPlayback: false
        ))
        XCTAssertFalse(KokoroPlaybackIntent.shouldRecordPause(
            isPlaying: false,
            wasInterrupted: false,
            wasPlayingBeforeBackground: false,
            wasPlayingBeforeInterruption: false,
            hasDiagnosticPlayback: false
        ))
    }

    func testQuotedDialogueGetsItsOwnSpeechPassage() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: "“You came after all,” said Thomas."),
            ["You came after all,", "said Thomas."]
        )
    }

    func testDialoguePreservesQuestionAndExclamationCadence() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: "She asked, “Are you ready?” He shouted, “Run!”"),
            ["She asked,", "Are you ready?", "He shouted,", "Run!"]
        )
    }

    func testQuoteOnlyInputProducesNoEmptySegments() {
        XCTAssertEqual(KokoroExperimentalTextSegmenter.segments(from: "“”"), [])
    }

    func testNestedStraightQuotesInsideCurlyDialogueStayInOnePassage() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: "“She said \"run\" and left.”"),
            ["She said run and left."]
        )
    }

    func testUnmatchedCurlyQuoteKeepsAttributionWithDialogue() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: "He said “hello."),
            ["He said hello."]
        )
    }

    func testNestedCurlyQuotesStayInOnePassage() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.segments(from: "“She whispered “run” and left.”"),
            ["She whispered run and left."]
        )
    }

    func testPassagesExposeNarrationAndDialogueKinds() {
        XCTAssertEqual(
            KokoroExperimentalTextSegmenter.passages(from: "She said, “Run!”"),
            [
                .init(text: "She said,", kind: .narration),
                .init(text: "Run!", kind: .dialogue),
            ]
        )
    }

    func testBoundedPassagesPreserveDialogueKindAndCharacterLimit() {
        let input = "“" + String(repeating: "word ", count: 180) + "finished.”"
        let passages = KokoroExperimentalTextSegmenter.boundedPassages(from: input)

        XCTAssertGreaterThan(passages.count, 1)
        XCTAssertTrue(passages.allSatisfy { $0.kind == .dialogue })
        XCTAssertTrue(passages.allSatisfy {
            $0.text.count <= KokoroExperimentalTextSegmenter.maximumCharacters
        })
    }

    func testBoundedReadiumPassagesPreserveTheirLocator() {
        let locator = Locator(href: URL(string: "chapter.xhtml")!, mediaType: .xhtml)
        let passages = KokoroExperimentalTextSegmenter.boundedPassages(
            from: .init(text: "The first sentence. The second sentence.", kind: .narration, locator: locator)
        )

        XCTAssertEqual(passages.count, 2)
        XCTAssertTrue(passages.allSatisfy { $0.locator == locator })
    }

    func testReadiumPassageLocatorsIdentifyTheCompletedSentence() {
        let elementLocator = Locator(href: URL(string: "chapter.xhtml")!, mediaType: .xhtml)
        let locator = KokoroReadiumPassageLocator.make(
            text: "The second sentence.",
            before: "The first sentence.",
            from: elementLocator
        )

        XCTAssertEqual(locator.href, elementLocator.href)
        XCTAssertEqual(locator.locations, elementLocator.locations)
        XCTAssertEqual(locator.text.highlight, "The second sentence.")
        XCTAssertEqual(locator.text.before, "The first sentence.")
    }

    func testPausedLazyReadiumPlaybackCanResumeBeforeFirstPassageIsGenerated() {
        XCTAssertTrue(KokoroPlaybackRun.shouldResumeLazySource(
            isPlaying: false,
            hasStarted: true,
            hasPassageProvider: true,
            sourceExhausted: false
        ))
        XCTAssertFalse(KokoroPlaybackRun.shouldResumeLazySource(
            isPlaying: false,
            hasStarted: true,
            hasPassageProvider: false,
            sourceExhausted: false
        ))
        XCTAssertFalse(KokoroPlaybackRun.shouldResumeLazySource(
            isPlaying: false,
            hasStarted: true,
            hasPassageProvider: true,
            sourceExhausted: true
        ))
    }

    func testProductionNarrationProviderKeepsAppleFallbackAvailable() {
        XCTAssertEqual(EPUBNarrationProvider.allCases, [.kokoro, .apple])
        XCTAssertEqual(VoiceStyle.allCases.count, 28)
    }

    @MainActor
    func testNarrationCheckpointRoundTripsWithoutReplacingReadingProgressKey() {
        let suiteName = "KokoroNarrationCheckpointTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = EPUBReadingProgressStore(defaults: defaults)
        let locator = Locator(href: URL(string: "chapter.xhtml")!, mediaType: .xhtml)
        store.saveNarrationCheckpoint(locator, kind: .partial, publicationKey: "book")

        XCTAssertEqual(
            store.loadNarrationCheckpoint(publicationKey: "book"),
            locator
        )
        XCTAssertEqual(
            store.loadNarrationCheckpointKind(publicationKey: "book"),
            .partial
        )

        store.saveNarrationCheckpoint(locator, kind: .completed, publicationKey: "book")
        XCTAssertEqual(
            store.loadNarrationCheckpointKind(publicationKey: "book"),
            .completed
        )

        store.clearNarrationCheckpoint(publicationKey: "book")
        XCTAssertNil(store.loadNarrationCheckpoint(publicationKey: "book"))
    }

    @MainActor
    func testCanceledReadiumPassageRequestRetainsTheConsumedElementForResume() async throws {
        let locator = Locator(href: URL(string: "chapter.xhtml")!, mediaType: .xhtml)
        let element = TextContentElement(
            locator: locator,
            role: .body,
            segments: [.init(locator: locator, text: "The unread passage remains available.")]
        )
        let iterator = DelayedContentIterator()
        let stream = KokoroReadiumPassageStream(iterator: iterator)

        let pending = Task { try await stream.next() }
        await iterator.waitUntilReady()
        pending.cancel()
        await iterator.resume(with: element)
        _ = try await pending.value

        let resumed = try await stream.next()
        XCTAssertEqual(resumed?.text, "The unread passage remains available.")
    }

    func testVoiceSelectionUsesDialogueVoiceOnlyForDialoguePassages() {
        XCTAssertEqual(
            KokoroExperimentalVoiceSelection.rawValue(
                for: .narration,
                narrationVoice: "narrator",
                dialogueVoice: "character"
            ),
            "narrator"
        )
        XCTAssertEqual(
            KokoroExperimentalVoiceSelection.rawValue(
                for: .dialogue,
                narrationVoice: "narrator",
                dialogueVoice: "character"
            ),
            "character"
        )
    }

    func testVoiceSelectorsExposeAllProvisionedGenders() {
        XCTAssertTrue(VoiceStyle.allCases.contains(.amAdam))
        XCTAssertTrue(VoiceStyle.allCases.contains(.bmDaniel))
        XCTAssertEqual(VoiceStyle.allCases.filter { $0.gender == .male }.count, 13)
        XCTAssertEqual(VoiceStyle.allCases.filter { $0.gender == .female }.count, 15)
    }

    func testInterruptionDoesNotResumeExplicitlyPausedNarration() {
        XCTAssertFalse(KokoroBackgroundPlayback.shouldResumeAfterInterruption(
            wasPlayingBeforeInterruption: false,
            wasPlayingBeforeBackground: false,
            systemRequestedResume: true
        ))
    }

    func testBackgroundPlaybackResumesOnlyForActiveNarration() {
        XCTAssertTrue(KokoroBackgroundPlayback.shouldResume(
            wasPlayingBeforeBackground: true, isPlaying: false
        ))
        XCTAssertFalse(KokoroBackgroundPlayback.shouldResume(
            wasPlayingBeforeBackground: false, isPlaying: false
        ))
    }

    func testBackgroundRecoveryPreservesPreInterruptionPlaybackIntent() {
        XCTAssertTrue(KokoroBackgroundPlayback.shouldScheduleRecovery(
            wasPlayingBeforeBackground: false,
            wasPlayingBeforeInterruption: true,
            isPlaying: false
        ))
        XCTAssertTrue(KokoroBackgroundPlayback.shouldScheduleRecovery(
            wasPlayingBeforeBackground: true,
            wasPlayingBeforeInterruption: false,
            isPlaying: false
        ))
        XCTAssertFalse(KokoroBackgroundPlayback.shouldScheduleRecovery(
            wasPlayingBeforeBackground: false,
            wasPlayingBeforeInterruption: false,
            isPlaying: false
        ))
    }

    func testInterruptionRecoveryDoesNotDependOnShouldResumeOption() {
        XCTAssertTrue(KokoroBackgroundPlayback.shouldResumeAfterInterruption(
            wasPlayingBeforeInterruption: true,
            wasPlayingBeforeBackground: false,
            systemRequestedResume: false
        ))
        XCTAssertTrue(KokoroBackgroundPlayback.shouldResumeAfterInterruption(
            wasPlayingBeforeInterruption: false,
            wasPlayingBeforeBackground: true,
            systemRequestedResume: false
        ))
        XCTAssertFalse(KokoroBackgroundPlayback.shouldResumeAfterInterruption(
            wasPlayingBeforeInterruption: false,
            wasPlayingBeforeBackground: false,
            systemRequestedResume: false
        ))
    }
}

private final class RecoveryEventProbe: @unchecked Sendable {
    private let lock = NSLock()
    private var recordedEvents: [KokoroRecoveryEvent] = []

    func record(_ event: KokoroRecoveryEvent) {
        lock.lock(); defer { lock.unlock() }
        recordedEvents.append(event)
    }

    func values() -> [KokoroRecoveryEvent] {
        lock.lock(); defer { lock.unlock() }
        return recordedEvents
    }
}

private actor SynthesisRecoveryProbe {
    private var recordedValues: [String] = []

    func record(_ value: String) {
        recordedValues.append(value)
    }

    func values() -> [String] {
        recordedValues
    }
}

private final class SequencedHealthProbe: @unchecked Sendable {
    private let lock = NSLock()
    private var outcomes: [Result<[String]?, Error>]
    private(set) var invocationCount = 0

    init(outcomes: [Result<[String]?, Error>]) {
        self.outcomes = outcomes
    }

    func next() throws -> [String]? {
        lock.lock(); defer { lock.unlock() }
        invocationCount += 1
        guard !outcomes.isEmpty else { return ["AH"] }
        return try outcomes.removeFirst().get()
    }

    func count() -> Int {
        lock.lock(); defer { lock.unlock() }
        return invocationCount
    }
}

private actor SequencedAudioHealthProbe {
    private var outcomes: [Result<[Float], Error>]
    private var invocationCount = 0
    private var recordedConfigurations: [(text: String, voice: String, speed: Float)] = []

    init(outcomes: [Result<[Float], Error>]) {
        self.outcomes = outcomes
    }

    func next() throws -> [Float] {
        try next(text: "the", voice: "", speed: 0)
    }

    func next(text: String, voice: String, speed: Float) throws -> [Float] {
        invocationCount += 1
        recordedConfigurations.append((text, voice, speed))
        guard !outcomes.isEmpty else { return [0.1] }
        return try outcomes.removeFirst().get()
    }

    func count() -> Int { invocationCount }

    func configurations() -> [(text: String, voice: String, speed: Float)] {
        recordedConfigurations
    }
}

private actor DelayedContentIterator: ContentIterator {
    private var continuation: CheckedContinuation<ContentElement?, Error>?
    private var readyContinuation: CheckedContinuation<Void, Never>?

    func next() async throws -> ContentElement? {
        try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            readyContinuation?.resume()
            readyContinuation = nil
        }
    }

    func previous() async throws -> ContentElement? { nil }

    func waitUntilReady() async {
        if continuation != nil { return }
        await withCheckedContinuation { readyContinuation = $0 }
    }

    func resume(with element: ContentElement) {
        continuation?.resume(returning: element)
        continuation = nil
    }
}
