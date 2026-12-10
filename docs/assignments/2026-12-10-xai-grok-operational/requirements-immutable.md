# Immutable requirement content

The class is part of the owner-authorized assignment definition. `owner_handoff` rows require a prepared procedure and evidence package; live execution is reserved for Kevin.

| ID | Class | Atomic requirement | Acceptance criterion |
|---|---|---|---|
| XAI-001 | engineering | Inspect source and deployed functions before changes. | Source trace and deployed versions/evidence recorded. |
| XAI-002 | engineering | Interpret seeded rows and null timestamps correctly. | No claim that null timestamps prove auth failure; implementation does not depend on them. |
| XAI-003 | engineering | Do not request key replacement without provider evidence. | No key replacement requested; manifest records why. |
| XAI-004 | owner_handoff | Execute `/me` with configured credential. | Sanitized live status/duration/category recorded. |
| XAI-005 | owner_handoff | Execute `/models` with configured credential. | Sanitized live status and exact returned IDs recorded. |
| XAI-006 | owner_handoff | Execute `/language-models` and applicable model-detail requests. | Sanitized responses and applicability recorded. |
| XAI-007 | engineering | Distinguish all runtime failure categories. | Typed mapping and live evidence for actual category; unsupported categories covered by tests. |
| XAI-008 | engineering | Preserve credential secrecy. | No key/header/raw body/account identifier in code, logs, artifacts, or report. |
| XAI-009 | engineering | Provide typed discovery result. | Result contains status, IDs, timestamp, HTTP status, category, duration, correlation. |
| XAI-010 | engineering | Remove silent discovery failure. | No empty-set catch; failed discovery remains distinguishable. |
| XAI-011 | engineering | Validate complete response and exact IDs/aliases. | Malformed/schema tests fail closed; no fuzzy aliasing. |
| XAI-012 | engineering | Retain verified pricing/catalog guards. | Unpriced/unverified rows never become eligible. |
| XAI-013 | engineering | Meet timeout budget. | Bounded discovery completes within iOS 15s budget in tests/design. |
| XAI-014 | engineering | One discovery operation shared across rows. | Multi-row test observes one logical operation. |
| XAI-015 | engineering | Retry only transient failures. | 5xx/429/network/timeout bounded retry; 401/403 no retry. |
| XAI-016 | engineering | Deduplicate concurrent and warm-runtime discovery. | Concurrency and success-cache tests pass. |
| XAI-017 | engineering | Invalidate on credential rotation/no stale positives. | Credential-keyed cache and failure behavior tested. |
| XAI-018 | engineering | Capability response distinguishes complete/partial/failed. | Contract tests cover each status. |
| XAI-019 | engineering | Preserve OpenAI during xAI failure. | Partial response test retains OpenAI model. |
| XAI-020 | engineering | Distinguish DB failure from empty catalog. | Diagnostics/status and regression test distinguish them. |
| XAI-021 | engineering | Preserve auth requirements and sanitize diagnostics. | Existing auth tests pass; emitted diagnostics contain no secrets/raw bodies. |
| XAI-022 | engineering | Health key check is presence-only. | Response explicitly labels presence-only. |
| XAI-023 | engineering | Provide protected actual-discovery diagnostic mechanism. | Authenticated capability endpoint/protected logs provide discovery status/correlation. |
| XAI-024 | engineering | Emit structured discovery diagnostics. | Provider/op/category/status/duration/cache/eligibility/correlation recorded. |
| XAI-025 | engineering | Audit downstream eligibility and identity. | Source audit and tests show selected xAI reaches adapter without DB force. |
| XAI-026 | engineering | Preserve pricing/reservation/settlement safeguards. | Pricing tests and no-preflight-charge behavior pass. |
| XAI-027 | engineering | Decode capability contract compatibly on iOS. | Older response and new provider fields decode. |
| XAI-028 | engineering | Preserve remembered/explicit Grok; no Luna substitution. | Picker code/test/CI demonstrate identity preservation. |
| XAI-029 | engineering | Block paid submission until selected model verified. | Existing kickoff guard and iOS tests/CI pass. |
| XAI-030 | engineering | Show availability/refresh and preserve reasoning. | UI code retains unavailable ID, offers refresh, preserves effort. |
| XAI-031 | engineering | Prevent stale catalog response overwriting explicit choice. | `hasUserSelectedModel` prevents async load from applying after user interaction; exact-head iOS CI passes. |
| XAI-032 | engineering | Apply no-fallback behavior to outline and prose. | Both picker paths verified. |
| XAI-033 | owner_handoff | Verify exact identity end-to-end/no fallback. | Provider request/persisted attempt/settlement evidence for live Grok run. |
| XAI-034 | engineering | Verify xAI adapter request contract separately for both models. | Adapter tests/docs evidence for endpoint, reasoning, schema, limits, usage. |
| XAI-035 | engineering | Preserve 190k input limit. | Limit constant and regression test retained. |
| XAI-036 | engineering | Add discovery error/partial/recovery/dedup/cache tests. | Deterministic production-path tests pass. |
| XAI-037 | engineering | Add downstream/preflight/settlement identity tests. | Affected billing/provider tests pass with zero preflight charge coverage. |
| XAI-038 | engineering | Add iOS selection/request/recovery tests. | iOS CI tests pass; exact request/identity behavior covered. |
| XAI-039 | engineering | Run affected regression suites. | Exact-head CI and focused results recorded. |
| XAI-040 | engineering | Update four-gate smoke-test document. | Doc has A/B/C/D and statuses. |
| XAI-041 | engineering | Preserve prohibited-scope constraints. | Diff contains no creative/pipeline/billing redesign, forced DB availability, key rotation, or deployment. |
| XAI-042 | engineering | Produce focused PR and evidence matrix. | PR URL/head, files, tests, versions, and per-ID evidence exist. |
| XAI-043 | owner_handoff | Gate A live credential/discovery acceptance. | Actual authorized provider responses recorded. |
| XAI-044 | owner_handoff | Gate B deployed capability acceptance. | Deployed endpoint returns both Groks with correct version. |
| XAI-045 | owner_handoff | Gate C minimal live inference acceptance. | Authorized bounded inference confirms provider/model/usage. |
| XAI-046 | owner_handoff | Gate D TestFlight workflow acceptance. | Authorized app flow confirms exact Grok identity and accounting. |
| XAI-047 | engineering | No completion until all mandatory rows PASS. | Deterministic gate rejects incomplete manifests and never declares completion while mandatory engineering requirements remain unresolved. |
| XAI-048 | owner_handoff | Valid key alone activates without manual DB changes. | Live deployed capability/inference evidence. |
