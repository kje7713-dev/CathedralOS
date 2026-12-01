# Experimental Kokoro narration

This is an isolated Phase 1 proof of concept. It is reachable from Account →
Developer Tools and does not replace Readium narration or reading-position
persistence.

## Runtime

The POC vendors the Apache-2.0 `KokoroAne` pipeline from
`tarasChernysh/OnDeviceTTS`, including Core ML grapheme-to-phoneme conversion,
Kokoro inference, voice packs, and 24 kHz mono PCM output. Model files are
downloaded once from the configured static asset manifest, verified by SHA-256,
and cached on the device. This is model provisioning, not a cloud TTS service;
the production decision should bundle or otherwise formally host these assets.

The bundled `us_gold.json` pronunciation lexicon is the Apache-2.0 Misaki US
gold lexicon from `hexgrad/misaki`. It is consulted before the on-device G2P
fallback so its stress markers are retained for known words.

The current repository deployment target is iOS 17.0. The POC currently
supports English voices and is not production-integrated.

## Required device validation

CI can verify compilation and deterministic segmentation/state logic, but it
cannot prove Core ML speed, thermal behavior, lock-screen synthesis, or voice
quality. Those require a physical iPhone: start playback, lock for 30 minutes,
confirm new passages are synthesized while locked, test lock-screen controls,
interruptions, route changes, airplane mode, cancellation, and repeated
start/stop cycles.
