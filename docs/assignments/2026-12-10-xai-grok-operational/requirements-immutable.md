# Immutable requirement content

| ID | Atomic requirement | Acceptance criterion |
|---|---|---|
| XAI-001 | Inspect source and deployed functions before changes. | Source trace and deployed versions/evidence recorded. |
| XAI-002 | Interpret seeded rows and null timestamps correctly. | No claim that null timestamps prove auth failure; implementation does not depend on them. |
| XAI-003 | Do not request key replacement without provider evidence. | No key replacement requested; manifest records why. |
| XAI-004 | Execute `/me` with configured credential. | Sanitized live status/duration/category recorded. |
| XAI-005 | Execute `/models` with configured credential. | Sanitized live status and exact returned IDs recorded. |
| XAI-006 | Execute `/language-models` and applicable model-detail requests. | Sanitized responses and applicability recorded. |
| XAI-007 | Distinguish all runtime failure categories. | Typed mapping and live evidence for actual category; unsupported categories covered by tests. |
| XAI-008 | Preserve credential secrecy. | No key/header/raw body/account identifier in code, logs, artifacts, or report. |
| XAI-009 | Provide typed discovery result. | Result contains status, IDs, timestamp, HTTP status, category, duration, correlation. |
| XAI-010 | Remove silent discovery failure. | No empty-set catch; failed discovery remains distinguishable. |
| XAI-011 | Validate complete response and exact IDs/aliases. | Malformed/schema tests fail closed; no fuzzy aliasing. |
| XAI-012 | Retain verified pricing/catalog guards. | Unpriced/unverified rows never become eligible. |
| XAI-013 | Meet timeout budget. | Bounded discovery completes within iOS 15s budget in tests/design. |
| XAI-014 | One discovery operation shared across rows. | Multi-row test observes one logical operation. |
| XAI-015 | Retry only transient failures. | 5xx/429/network/timeout bounded retry; 401/403 no retry. |
| XAI-016 | Deduplicate concurrent and warm-runtime discovery. | Concurrency and success-cache tests pass. |
| XAI-017 | Invalidate on credential rotation/no stale positives. | Credential-keyed cache and failure behavior tested. |
| XAI-018 | Capability response distinguishes complete/partial/failed. | Contract tests cover each status. |
| XAI-019 | Preserve OpenAI during xAI failure. | Partial response test retains OpenAI model. |
| XAI-020 | Distinguish DB failure from empty catalog. | Diagnostics/status and regression test distinguish them. |
| XAI-021 | Preserve auth requirements and sanitize diagnostics. | Existing auth tests pass; emitted diagnostics contain no secrets/raw bodies. |
| XAI-022 | Health key check is presence-only. | Response explicitly labels presence-only. |
| XAI-023 | Provide protected actual-discovery diagnostic mechanism. | Authenticated capability endpoint/protected logs provide discovery status/correlation. |
| XAI-024 | Emit structured discovery diagnostics. | Provider/op/category/status/duration/cache/eligibility/correlation recorded. |
| XAI-025 | Audit downstream eligibility and identity. | Source audit and tests show selected xAI reaches adapter without DB force. |
| XAI-026 | Preserve pricing/reservation/settlement safeguards. | Pricing tests and no-preflight-charge behavior pass. |
| XAI-027 | Decode capability contract compatibly on iOS. | Older response and new provider fields decode. |
| XAI-028 | Preserve remembered/explicit Grok; no Luna substitution. | Picker code/test/CI demonstrate identity preservation. |
| XAI-029 | Block paid submission until selected model verified. | Existing kickoff guard and iOS tests/CI pass. |
| XAI-030 | Show availability/refresh and preserve reasoning. | UI code retains unavailable ID, offers refresh, preserves effort. |
| XAI-031 | Prevent stale catalog response overwriting explicit choice. | `hasUserSelectedModel` prevents async load from applying after user interaction; exact-head iOS CI passes. |
| XAI-032 | Apply no-fallback behavior to outline and prose. | Both picker paths verified. |
| XAI-033 | Verify exact identity end-to-end/no fallback. | Provider request/persisted attempt/settlement evidence for live Grok run. |
| XAI-034 | Verify xAI adapter request contract separately for both models. | Adapter tests/docs evidence for endpoint, reasoning, schema, limits, usage. |
| XAI-035 | Preserve 190k input limit. | Limit constant and regression test retained. |
| XAI-036 | Add discovery error/partial/recovery/dedup/cache tests. | Deterministic production-path tests pass. |
| XAI-037 | Add downstream/preflight/settlement identity tests. | Affected billing/provider tests pass with zero preflight charge coverage. |
| XAI-038 | Add iOS selection/request/recovery tests. | iOS CI tests pass; exact request/identity behavior covered. |
| XAI-039 | Run affected regression suites. | Exact-head CI and focused results recorded. |
| XAI-040 | Update four-gate smoke-test document. | Doc has A/B/C/D and statuses. |
| XAI-041 | Preserve prohibited-scope constraints. | Diff contains no creative/pipeline/billing redesign, forced DB availability, key rotation, or deployment. |
| XAI-042 | Produce focused PR and evidence matrix. | PR URL/head, files, tests, versions, and per-ID evidence exist. |
| XAI-043 | Gate A live credential/discovery acceptance. | Actual authorized provider responses recorded. |
| XAI-044 | Gate B deployed capability acceptance. | Deployed endpoint returns both Groks with correct version. |
| XAI-045 | Gate C minimal live inference acceptance. | Authorized bounded inference confirms provider/model/usage. |
| XAI-046 | Gate D TestFlight workflow acceptance. | Authorized app flow confirms exact Grok identity and accounting. |
| XAI-047 | No completion until all mandatory rows PASS. | Deterministic gate exits nonzero for current manifest. |
| XAI-048 | Valid key alone activates without manual DB changes. | Live deployed capability/inference evidence. |
