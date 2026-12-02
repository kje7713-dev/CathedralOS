import XCTest
@testable import CathedralOSApp
import ReadiumShared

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

    func testTheUsesWeakFormBeforeConsonantSound() {
        let lexicon = KokoroUSLexicon(entries: ["station": "stˈeɪʃən"])

        XCTAssertEqual(
            KokoroContextualPronunciation.pronunciation(
                for: "the", nextWord: "station", lexicon: lexicon
            ),
            "ðə"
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

    func testCompletedPlaybackCanReplayFromFirstSegment() {
        XCTAssertTrue(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, bufferedSeconds: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 3, segmentCount: 7, bufferedSeconds: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: true, nextSegmentIndex: 7, segmentCount: 7, bufferedSeconds: 0
        ))
        XCTAssertFalse(KokoroPlaybackRun.needsReplay(
            isPlaying: false, nextSegmentIndex: 7, segmentCount: 7, bufferedSeconds: 1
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

    func testModelDownloadPromptOnlyCoversMissingProvisionedAssets() {
        XCTAssertTrue(KokoroModelProvisioningRecovery.shouldPromptForDownload(
            error: KokoroTTSError.notProvisioned,
            allowModelDownload: false
        ))
        XCTAssertFalse(KokoroModelProvisioningRecovery.shouldPromptForDownload(
            error: KokoroTTSError.badManifest,
            allowModelDownload: false
        ))
        XCTAssertFalse(KokoroModelProvisioningRecovery.shouldPromptForDownload(
            error: KokoroTTSError.notProvisioned,
            allowModelDownload: true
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
        store.saveNarrationCheckpoint(locator, publicationKey: "book")

        XCTAssertEqual(
            store.loadNarrationCheckpoint(publicationKey: "book"),
            locator
        )

        store.clearNarrationCheckpoint(publicationKey: "book")
        XCTAssertNil(store.loadNarrationCheckpoint(publicationKey: "book"))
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
