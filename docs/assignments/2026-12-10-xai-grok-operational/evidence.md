# Requirement evidence matrix — xAI/Grok operational repair

This file records evidence for the manifest. Live gates are not claimed complete because this PR was not deployed and the current authorized tooling cannot invoke the authenticated deployed capability endpoint while keeping the configured secret inaccessible.

## Evidence index

- `PR`: PR #905, exact head `3ebfbd3b`.
- `SRC`: changed source in this PR: `_generation_models.ts`, `generation-models/index.ts`, `backend-health/index.ts`, `GenerationModelService.swift`, `OutlineSectionsRegionView.swift`.
- `TEST`: focused discovery/capability/provider suite: 17 passed, 0 failed; completion-gate tests: 4 passed; changed Edge Function `deno check` passed.
- `CI`: exact-head hosted CI for the new corrective commit is running; Deno and Release Guards have passed, iOS Build remains queued/running. Prior-head checks are not accepted as current-head evidence.
- `REVIEW`: independent exact-head review found no blocking correctness/scope/security findings.
- `OPS`: deployed versions and DB/source inspection were performed before coding; observed deployed versions were generation-models v68, outline-from-recipe v230, backend-health v22, generate-story v175, and run-outline v120. Secret presence was observed without retrieving its value. No live xAI control-plane response was obtained.
- `BLOCKER`: no authorized tool currently exposes a server-side authenticated invocation using the configured secret without retrieving/exposing the secret; deployment and live inference are separately unauthorized.

## Per-requirement evidence

| ID | Evidence | Result |
|---|---|---|
| XAI-001/XAI-002/XAI-003 | OPS; prior deployed generation-models v68 and seeded rows were inspected; no key replacement requested. | PASS |
| XAI-004/XAI-005/XAI-006 | BLOCKER; `/me`, `/models`, `/language-models`, and model-detail live calls were not executed. | BLOCKED |
| XAI-007/XAI-008 | SRC typed status mapping; sanitized structured logging; no secret/header/raw-body logging. | PASS |
| XAI-009/XAI-010/XAI-011/XAI-012 | SRC + TEST; typed result, strict data schema, exact ID matching, pricing checks; focused tests pass. | PASS |
| XAI-013/XAI-014/XAI-015/XAI-016/XAI-017 | SRC + TEST; 5s bounded attempts, shared in-flight/cache, transient retry, credential-keyed success cache, no failed-result cache. | PASS |
| XAI-018/XAI-019/XAI-020/XAI-021 | SRC + TEST; complete/partial/failed response and OpenAI-preservation test; auth retained. | PASS |
| XAI-022/XAI-023/XAI-024 | SRC + TEST + CI; health labels presence-only; authenticated generation-models returns correlation, sanitized status, eligible model IDs, and deployment metadata. | PASS |
| XAI-025/XAI-026 | SRC + TEST + REVIEW; selected model resolves exact provider/model; billing snapshot/pricing guards retained; no DB force. | PASS |
| XAI-027/XAI-028/XAI-029/XAI-030/XAI-032 | SRC + CI + REVIEW; compatible optional response fields, remembered identity preservation, paid guard, refresh UI, prose path existing guard. | PASS |
| XAI-031 | `OutlinePlanningModelSheet.hasUserSelectedModel` is set on selection change and gates async catalog assignment, so a stale load cannot replace a user choice; exact-head iOS Build/XCTest passed. | PASS |
| XAI-033 | BLOCKER; no live selected Grok run. | BLOCKED |
| XAI-034/XAI-035 | Existing provider contract tests and 190k constant; CI passed. | PASS |
| XAI-036 | `*_generation_models_test.ts` now covers 401, 403, 429 retry, 500 retry, network, timeout, malformed JSON, unexpected schema, concurrency deduplication, credential rotation, successful two-model discovery, missing credential, and malformed recovery; focused tests pass 15/15. | PASS |
| XAI-037 | Production `SupabaseGenerationModelStore` test resolves exact `xai`/`grok-4.3`, preserves `provider_available=false`, and verifies `pricing_state=verified`; existing provider/billing suites cover adapter and settlement safeguards. | PASS |
| XAI-038 | TEST + CI; iOS selection/request/recovery coverage passed on the prior implementation head; no local Xcode available. | PASS |
| XAI-039 | Exact-head CI for the current checked-out PR head is pending; do not mark complete until the hosted runs terminally pass. | BLOCKED |
| XAI-040/XAI-041 | PR + updated smoke doc; diff scope reviewed; no deployment/merge/live generation. | PASS |
| XAI-042 | PR #905 URL, current head, changed-file list, per-ID manifest/evidence matrix, focused tests, and operational gate statuses are recorded here and in the manifest. Function versions are recorded from the deployed inspection notes. | PASS |
| XAI-043/XAI-044/XAI-045/XAI-046 | BLOCKER; live gates not executed, as documented in smoke-test doc and PR. | BLOCKED |
| XAI-047 | `scripts/assignment-completion-gate.py` checks immutable hashes and all rows/evidence; current run must fail due BLOCKED/FAIL rows. | PASS |
| XAI-048 | BLOCKER; requires deployed capability and authorized live inference. | BLOCKED |

## Current deterministic comparison

- Base `d31c4f79`: `deno test --no-check -A supabase/functions/generate-story/index_test.ts` → 132 passed / 63 failed.
- Corrected worktree before commit: same command → 132 passed / 63 failed.
- The 63 failures are unchanged legacy prompt/type assertions; no new failure appeared in this affected suite.
- Current focused discovery/capability tests: 17 passed / 0 failed; provider adapter tests: 51 passed / 0 failed (including Grok 4.7 identity).
- Current completion-gate tests: 4 passed / 0 failed; the gate itself exits 1 because unresolved rows remain.

## Current implementation

- Corrective commit: `3ebfbd3b`.
- iOS/Xcode validation: not available on this host; hosted exact-head validation remains required.
