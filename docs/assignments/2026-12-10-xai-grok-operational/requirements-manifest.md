# Requirements manifest — xAI/Grok operational repair

**Assignment:** `original-assignment.md`
**Status:** INCOMPLETE until every row is `PASS`.
**Rule:** A row is `PASS` only with specific code/test/operational evidence recorded in `evidence.md`. `BLOCKED`, `NOT IMPLEMENTED`, `FAIL`, or blank evidence fails the completion gate.

| ID | Atomic requirement | Acceptance criterion | Status | Evidence reference |
|---|---|---|---|---|
| XAI-001 | Inspect source and deployed functions before changes. | Source trace and deployed versions/evidence recorded. | PASS | evidence.md#XAI-001 |
| XAI-002 | Interpret seeded rows and null timestamps correctly. | No claim that null timestamps prove auth failure; implementation does not depend on them. | PASS | evidence.md#XAI-002 |
| XAI-003 | Do not request key replacement without provider evidence. | No key replacement requested; manifest records why. | PASS | evidence.md#XAI-003 |
| XAI-004 | Execute `/me` with configured credential. | Sanitized live status/duration/category recorded. | OWNER_HANDOFF | evidence.md#XAI-004 |
| XAI-005 | Execute `/models` with configured credential. | Sanitized live status and exact returned IDs recorded. | OWNER_HANDOFF | evidence.md#XAI-005 |
| XAI-006 | Execute `/language-models` and applicable model-detail requests. | Sanitized responses and applicability recorded. | OWNER_HANDOFF | evidence.md#XAI-006 |
| XAI-007 | Distinguish all runtime failure categories. | Typed mapping and live evidence for actual category; unsupported categories covered by tests. | PASS | evidence.md#XAI-007 |
| XAI-008 | Preserve credential secrecy. | No key/header/raw body/account identifier in code, logs, artifacts, or report. | PASS | evidence.md#XAI-008 |
| XAI-009 | Provide typed discovery result. | Result contains status, IDs, timestamp, HTTP status, category, duration, correlation. | PASS | evidence.md#XAI-009 |
| XAI-010 | Remove silent discovery failure. | No empty-set catch; failed discovery remains distinguishable. | PASS | evidence.md#XAI-010 |
| XAI-011 | Validate complete response and exact IDs/aliases. | Malformed/schema tests fail closed; no fuzzy aliasing. | PASS | evidence.md#XAI-011 |
| XAI-012 | Retain verified pricing/catalog guards. | Unpriced/unverified rows never become eligible. | PASS | evidence.md#XAI-012 |
| XAI-013 | Meet timeout budget. | Bounded discovery completes within iOS 15s budget in tests/design. | PASS | evidence.md#XAI-013 |
| XAI-014 | One discovery operation shared across rows. | Multi-row test observes one logical operation. | PASS | evidence.md#XAI-014 |
| XAI-015 | Retry only transient failures. | 5xx/429/network/timeout bounded retry; 401/403 no retry. | PASS | evidence.md#XAI-015 |
| XAI-016 | Deduplicate concurrent and warm-runtime discovery. | Concurrency and success-cache tests pass. | PASS | evidence.md#XAI-016 |
| XAI-017 | Invalidate on credential rotation/no stale positives. | Credential-keyed cache and failure behavior tested. | PASS | evidence.md#XAI-017 |
| XAI-018 | Capability response distinguishes complete/partial/failed. | Contract tests cover each status. | PASS | evidence.md#XAI-018 |
| XAI-019 | Preserve OpenAI during xAI failure. | Partial response test retains OpenAI model. | PASS | evidence.md#XAI-019 |
| XAI-020 | Distinguish DB failure from empty catalog. | Diagnostics/status and regression test distinguish them. | PASS | evidence.md#XAI-020 |
| XAI-021 | Preserve auth requirements and sanitize diagnostics. | Existing auth tests pass; emitted diagnostics contain no secrets/raw bodies. | PASS | evidence.md#XAI-021 |
| XAI-022 | Health key check is presence-only. | Response explicitly labels presence-only. | PASS | evidence.md#XAI-022 |
| XAI-023 | Provide protected actual-discovery diagnostic mechanism. | Authenticated capability endpoint/protected logs provide discovery status/correlation. | PASS | evidence.md#XAI-023 |
| XAI-024 | Emit structured discovery diagnostics. | Provider/op/category/status/duration/cache/eligibility/correlation recorded. | PASS | evidence.md#XAI-024 |
| XAI-025 | Audit downstream eligibility and identity. | Source audit and tests show selected xAI reaches adapter without DB force. | PASS | evidence.md#XAI-025 |
| XAI-026 | Preserve pricing/reservation/settlement safeguards. | Pricing tests and no-preflight-charge behavior pass. | PASS | evidence.md#XAI-026 |
| XAI-027 | Decode capability contract compatibly on iOS. | Older response and new provider fields decode. | PASS | evidence.md#XAI-027 |
| XAI-028 | Preserve remembered/explicit Grok; no Luna substitution. | Picker code/test/CI demonstrate identity preservation. | PASS | evidence.md#XAI-028 |
| XAI-029 | Block paid submission until selected model verified. | Existing kickoff guard and iOS tests/CI pass. | PASS | evidence.md#XAI-029 |
| XAI-030 | Show availability/refresh and preserve reasoning. | UI code retains unavailable ID, offers refresh, preserves effort. | PASS | evidence.md#XAI-030 |
| XAI-031 | Prevent stale catalog response overwriting explicit choice. | `hasUserSelectedModel` prevents async load from applying after user interaction; exact-head iOS CI passes. | BLOCKED | evidence.md#XAI-031 |
| XAI-032 | Apply no-fallback behavior to outline and prose. | Both picker paths verified. | PASS | evidence.md#XAI-032 |
| XAI-033 | Verify exact identity end-to-end/no fallback. | Provider request/persisted attempt/settlement evidence for live Grok run. | OWNER_HANDOFF | evidence.md#XAI-033 |
| XAI-034 | Verify xAI adapter request contract separately for both models. | Adapter tests/docs evidence for endpoint, reasoning, schema, limits, usage. | PASS | evidence.md#XAI-034 |
| XAI-035 | Preserve 190k input limit. | Limit constant and regression test retained. | PASS | evidence.md#XAI-035 |
| XAI-036 | Add discovery error/partial/recovery/dedup/cache tests. | Deterministic production-path tests pass. | PASS | evidence.md#XAI-036 |
| XAI-037 | Add downstream/preflight/settlement identity tests. | Affected billing/provider tests pass with zero preflight charge coverage. | PASS | evidence.md#XAI-037 |
| XAI-038 | Add iOS selection/request/recovery tests. | iOS CI tests pass; exact request/identity behavior covered. | PASS | evidence.md#XAI-038 |
| XAI-039 | Run affected regression suites. | Exact-head CI and focused results recorded. | BLOCKED | evidence.md#XAI-039 |
| XAI-040 | Update four-gate smoke-test document. | Doc has A/B/C/D and statuses. | PASS | evidence.md#XAI-040 |
| XAI-041 | Preserve prohibited-scope constraints. | Diff contains no creative/pipeline/billing redesign, forced DB availability, key rotation, or deployment. | PASS | evidence.md#XAI-041 |
| XAI-042 | Produce focused PR and evidence matrix. | PR URL/head, files, tests, versions, and per-ID evidence exist. | PASS | evidence.md#XAI-042 |
| XAI-043 | Gate A live credential/discovery acceptance. | Actual authorized provider responses recorded. | OWNER_HANDOFF | evidence.md#XAI-043 |
| XAI-044 | Gate B deployed capability acceptance. | Deployed endpoint returns both Groks with correct version. | OWNER_HANDOFF | evidence.md#XAI-044 |
| XAI-045 | Gate C minimal live inference acceptance. | Authorized bounded inference confirms provider/model/usage. | OWNER_HANDOFF | evidence.md#XAI-045 |
| XAI-046 | Gate D TestFlight workflow acceptance. | Authorized app flow confirms exact Grok identity and accounting. | OWNER_HANDOFF | evidence.md#XAI-046 |
| XAI-047 | No completion until all mandatory rows PASS. | Deterministic gate rejects incomplete manifests and never declares completion while mandatory engineering requirements remain unresolved. | PASS | evidence.md#XAI-047 |
| XAI-048 | Valid key alone activates without manual DB changes. | Live deployed capability/inference evidence. | OWNER_HANDOFF | evidence.md#XAI-048 |

Rows are intentionally not collapsed: each is independently reviewable.
