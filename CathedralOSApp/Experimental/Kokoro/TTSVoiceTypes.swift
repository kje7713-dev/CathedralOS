//
//  TTSVoiceTypes.swift
//  OnDeviceTTS
//
//  Voice / language / gender types keyed by the standard Kokoro string IDs
//  (e.g. "af_heart"), passed directly to the synthesizer.
//

import Foundation

/// The speaking gender of a ``VoiceStyle``, derived from its Kokoro ID.
public enum Gender: String, CaseIterable, Hashable {
    case female
    case male

    /// A capitalized, display-ready label (e.g. `"Female"`).
    public var displayName: String {
        rawValue.capitalized
    }
}

/// A language / accent for synthesis.
///
/// Only ``englishUS`` and ``englishGB`` are implemented today; the accent is
/// selected by the voice ID prefix (`a*` = American, `b*` = British). The
/// remaining cases are placeholders — supporting them requires hosting a
/// language-specific grapheme-to-phoneme model, lexicon, and voice packs at your
/// model URL (see the README's "Adding languages" section).
public enum Language: String, CaseIterable, Hashable {
    case englishUS = "en-us"
    case englishGB = "en-gb"
    case french = "fr-fr"
    case spanish = "es-es"
    case italian = "it-it"
    case portuguese = "pt-br"
    case hindi = "hi"
    case japanese = "ja"
    case chinese = "zh"
}

/// A Kokoro voice. The `rawValue` is the standard Kokoro voice ID passed to the
/// engine (e.g. `"af_heart"`). US voices are prefixed `a*`, British `b*`;
/// `*f*` are female, `*m*` male.
public enum VoiceStyle: String, CaseIterable, Hashable {
    // American female (af_*)
    case afHeart = "af_heart"
    case afAlloy = "af_alloy"
    case afAoede = "af_aoede"
    case afBella = "af_bella"
    case afJessica = "af_jessica"
    case afKore = "af_kore"
    case afNicole = "af_nicole"
    case afNova = "af_nova"
    case afRiver = "af_river"
    case afSarah = "af_sarah"
    case afSky = "af_sky"
    // American male (am_*)
    case amAdam = "am_adam"
    case amEcho = "am_echo"
    case amEric = "am_eric"
    case amFenrir = "am_fenrir"
    case amLiam = "am_liam"
    case amMichael = "am_michael"
    case amOnyx = "am_onyx"
    case amPuck = "am_puck"
    case amSanta = "am_santa"
    // British female (bf_*)
    case bfAlice = "bf_alice"
    case bfEmma = "bf_emma"
    case bfIsabella = "bf_isabella"
    case bfLily = "bf_lily"
    // British male (bm_*)
    case bmDaniel = "bm_daniel"
    case bmFable = "bm_fable"
    case bmGeorge = "bm_george"
    case bmLewis = "bm_lewis"

    /// Capitalized given name, e.g. `"af_heart"` -> `"Heart"`.
    public var displayName: String {
        guard let name = rawValue.split(separator: "_").last else {
            return rawValue
        }
        return name.capitalized
    }

    /// Region encoded by the first prefix letter: `"a"` = American, `"b"` = British.
    public var language: Language {
        rawValue.hasPrefix("a") ? .englishUS : .englishGB
    }

    /// Gender encoded by the second prefix letter: `"f"` = female, `"m"` = male.
    public var gender: Gender {
        rawValue.prefix(2).hasSuffix("f") ? .female : .male
    }
}
