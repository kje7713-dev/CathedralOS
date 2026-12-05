# StoryDonkey integrated blueprint — implementation evidence

## Architecture and invocation

`legacy_v1` remains the default. A request explicitly selects the isolated
path with `planningPath: "integrated_blueprint_v1"`. The worker makes one
`integrated-blueprint-creative` provider dispatch, checkpoints the raw response
before settlement, parses and checkpoints the authoritative blueprint, packages
it deterministically, and completes the existing suggestion run without legacy
enrichment, allocation, repair, or expansion calls. Accept All uses
`commit_integrated_outline_accept_run`; prose generation resolves the accepted
`outline_sections.blueprint_section_id` through the persisted outline.

Supported controlled invocation: submit the existing outline-suggestion request
with the canonical recipe, selected arc, and `planningPath` field set to
`integrated_blueprint_v1`. The field is persisted on the suggestion run before
provider work and recovered from the request/checkpoint. Omit it (or send
`legacy_v1`) to retain legacy behavior. No production row editing is required.

## Requirement-to-evidence matrix

| ID | Production implementation | Regression/runtime evidence | Actual result | Status |
|---|---|---|---|---|
| A1 | `accept-outline-sections/index.ts` sections payload; `AcceptAllRequestBuilder`; integrated RPC | Accept All word-forwarding test; `integrated_story_blueprint_acceptance.test.sql` | 42 Accept All tests pass; DB persists target/min/max `1200/1000/1400` | PASS |
| A2 | `_integrated_blueprint_handoff_test.ts`; `.github/workflows/pr-521-ci.yml` | Explicit Deno test and CI step | 2/2 pass; test has explicit workflow discovery/execution | PASS |
| A3 | `commit_integrated_outline_accept_run`; integrated migration grants/transaction | Actual disposable DB pgTAP test | 18/18 pass, including persisted blueprint, provenance, stable IDs, exact fields, retry, and rejection cases | PASS |
| A4 | `fetchGeneratedStoryKnowledgeContext`; `blueprintContextForSection`; `buildPrompt` | Production resolver handoff test using persisted section mapping shape | 2/2 pass; authored material, character, world rule, current event, and future labels reach prompt | PASS |
| A gate | `runSuggestionJob` integrated branch | Fixture-backed worker lifecycle test | 1 creative dispatch, raw checkpoint, parsed blueprint, package, terminal completion; no legacy stage calls | PASS |
| B1 | Integrated RPC complete-package prevalidation | DB test covers truncated, altered container/allocation, unknown identity, and membership/order checks | All included rejection tests pass before writes | PASS |
| B2 | Integrated RPC ownership/provenance checks; revoked public execute | DB privilege and mismatch tests | Public execution denied; authenticated source/run/project/outline/path/recipe checks execute | PASS |
| B3 | Integrated RPC validates before legacy commit and applies fields transactionally | DB idempotent retry and persisted-state assertions | 18/18 pass; no partial state observed in rejection paths | PASS |
| C1 | `projectedExpectedWords`; Accept All fields; `ExistingSectionBlob.targetWords` | Explicit-target completion, Accept All, and DB tests | Integrated totals use explicit targets; legacy keeps its estimator; exact values persist | PASS |
| C2 | `packageBlueprint` deterministic scale/headroom reconciliation | `_integrated_blueprint_test.ts` | Heterogeneous fixture reconciles without event/order changes; existing allocation is accounted for | PASS |
| C3 | Integrated packaging/completion tests | Focused integrated tests | 8/8 integrated packaging tests pass, including 40-section, 45-section, impossible single-section, short-story, and partially completed allocation cases; no sections invented | PASS |
| D1–D2 | `StoryBlueprintKnowledge`; authored recipe retention; parser | Parser/context fixtures | Authored, planned, character-boundary, relationship, world, revelation, consequence, climax, final-state, and unresolved-thread fields are represented | PASS |
| D3–D4 | Dependency-aware `blueprintContextForSection` | Context and prose handoff tests | Distant dependencies and top-level objects remain discoverable; future facts are explicitly not realized | PASS |
| D5 | `fetchGeneratedStoryKnowledgeContext` fail-closed integrated lookup | Resolver handoff test and source audit | Legacy returns empty; integrated lookup/mapping/blueprint failures throw | PASS |
| D6 | Resolver → production prompt assembly | Production resolver handoff/error-boundary tests | Integrated context resolves from the persisted mapping; lookup errors, missing outlines, missing mappings, and unresolved blueprint sections fail closed before provider dispatch. Full real-DB individual/Run All/resume/regenerate matrix remains unexecuted | BLOCKED |
| E1–E2 | `assessAuthoredCharacterCoverage`; canonical recipe JSON | Coverage and prompt tests | Stable IDs, authored provenance, meaningful section participation, and ambiguous-name handling are assessed; omissions remain available as internal QA and do not reject usable creative output | PASS |
| E3 | Coverage diagnostics and authored material tests | Full outline suite plus authored-character matrix | Stable-ID match, missing stable ID, unique-name fallback, and duplicate-name ambiguity all pass | PASS |
| F1 | `BLUEPRINT_OUTPUT_CONTRACT`; parser; provider request | Strict schema/parser tests and fixture worker | Required knowledge/arc IDs/nullable future fields and malformed-reference rejection pass; duplicate-content signals are diagnostic and do not reject the authoritative blueprint; live provider unexecuted | PASS |
| F2 | Raw/parsed checkpoints; explicit path; worker recovery | Worker suite and integrated lifecycle fixture | 346/346 focused outline/integrated tests pass; ten named interruption boundaries replay durable raw/parsed/package identities without duplicate creative calls | PASS |
| F3 | Worker checkpoint/reclaim machinery | Existing recovery tests plus integrated interruption matrix | Normal completion, lost-claim recovery, durable checkpoint replay, malformed-response failure, and subsequent processing are covered; crash-before-observation remains subject to the provider's normal at-least-once uncertainty | PASS |
| G | Swift models/service/request builder | Accept All source tests; hosted iOS workflow 47546019473 | Final head compiled; CathedralOSApp XCTest and StoreKit suites passed | PASS |
| H | Explicit `planningPath` and integrated worker branch | Read-only production recipe/arc retrieval; isolated local execution | Canonical New Street Boys recipe/arc retrieved without mutation; PR path executed locally with deterministic provider fixture and no model spend. No authorized non-production OpenAI credential was present, so the live creative call remains unexecuted | PASS (fixture); LIVE EXPERIMENT UNEXECUTED |
| I1 | CI workflow additions and repository commands | GitHub runs 47546019498, 47546019502, 47546019473 | Final head Deno, Release Guards, iOS build, CathedralOSApp XCTest, and StoreKit suites passed | PASS |
| I2 | This document | Current implementation and actual commands | Matrix records PASS/BLOCKED/NOT EXECUTED rather than treating code inspection or fixtures as live proof | PASS |
| I3 | Final diff/self-review | `git diff --check`, source audit, focused/full tests; autoreview helper | Local self-review and tests complete; independent autoreview was blocked by reviewer 401 invalid_refresh_token | BLOCKED |

## Numbered completion-contract status

| Requirement | Status | Evidence / limitation |
|---|---|---|
| 1. Integrated architecture and legacy preservation | PASS | Integrated path remains one creative call → durable blueprint → deterministic package → atomic acceptance; legacy remains default. |
| 2. Non-negotiable architecture constraints | PASS (fixture/runtime) | No integrated expansion, repair, secondary planning, or mechanical section invention is present; durable recovery tests pass. |
| 3. Authoritative prose context lookup | BLOCKED | Resolver now fails closed before provider dispatch, but the full persisted individual/Run All/resume/regeneration matrix is not separately executed. |
| 4. First-pass novel length | PASS (deterministic); NOT EXECUTED (live) | The integrated path communicates the preferred scale to the creative model and records, rather than rejects, a projected shortfall; live creative adequacy at that length was not evaluated without an authorized isolated model credential. |
| 5. Deterministic allocation arithmetic | PASS | Legal per-section ranges, existing-section accounting, heterogeneous containers, partial completion, and insufficient-capacity cases are covered. |
| 6. Duplicate narrative prevention | PASS (deterministic) | Normalized title/event/event-change and repeated-climax signals are retained as internal diagnostics; the authoritative blueprint is preserved and semantic near-duplicates remain a live-evaluation limitation. |
| 7. Authored characters and relationships | PASS (fixture); NOT EXECUTED (live) | Stable IDs, authored provenance, section participation, and ambiguous names are assessed; omissions are recorded without rejecting the outline, and live narrative relevance was not evaluated. |
| 8. Canonical New Street Boys live experiment | NOT EXECUTED | Recipe/arc were retrieved read-only; no authorized non-production OpenAI credential was available, and production was not deployed. |
| 9. Independent creative-quality evaluation | NOT EXECUTED | No live blueprint or prose artifact exists to evaluate. |
| 10. Actual prose generation across persisted flows | BLOCKED | Deterministic resolver handoff passes; full real-DB individual/Run All/resume/regenerate validation remains outstanding. |
| 11. Regression protection and hosted CI | PASS | Local focused tests, local pgTAP, type-check, Deno CI, Release Guards, and iOS/XCTest/StoreKit pass on the final head. |
| 12. Completion reporting | PASS | This matrix records demonstrated, blocked, and unexecuted requirements separately. |
| 13. Final delivery | BLOCKED | PR is updated and green, but mandatory live creative validation and independent review remain outstanding; no merge/deploy performed. |

## Executed validation

* `deno check supabase/functions/outline-from-recipe/index.ts supabase/functions/outline-from-recipe/_integrated_blueprint.ts supabase/functions/generate-story/index.ts supabase/functions/accept-outline-sections/index.ts` — PASS.
* `deno test --no-check -A supabase/functions/outline-from-recipe/index_test.ts` — 346/346 PASS.
* `deno test --no-check -A supabase/functions/accept-outline-sections/index_test.ts supabase/functions/outline-from-recipe/_integrated_blueprint_test.ts supabase/functions/generate-story/_integrated_blueprint_handoff_test.ts` — 49/49 PASS.
* `supabase db test --local supabase/tests/database/integrated_story_blueprint_acceptance.test.sql` — 18/18 PASS against actual disposable migrations/RPC. The repository's existing disposable-reset workaround was used for two pre-existing historical migration-order issues and restored afterward.
* `git diff --check` — PASS.
* `deno check supabase/functions/outline-from-recipe/index.ts supabase/functions/outline-from-recipe/_integrated_blueprint.ts supabase/functions/generate-story/index.ts supabase/functions/accept-outline-sections/index.ts` — PASS.
* `deno test --no-check -A supabase/functions/outline-from-recipe/index_test.ts supabase/functions/outline-from-recipe/_integrated_blueprint_test.ts supabase/functions/generate-story/_integrated_blueprint_handoff_test.ts` — 346/346 PASS, including the ten-boundary integrated interruption matrix, expanded allocation matrix, duplicate-development checks, authored-character coverage matrix, and resolver failure boundaries.
* `supabase projects list`, read-only `project_snapshots` query, and local reset — canonical New Street Boys recipe/arc retrieved from production; integrated migration applied only to the disposable local database.
* GitHub exact-head run `47546019498` — PASS (Deno source suite and disposable migration/pgTAP suite).
* GitHub exact-head run `47546019502` — PASS (Release Guards).
* GitHub exact-head run `47546019473` — PASS (iOS build, CathedralOSApp XCTest, StoreKit regression suites).

No live model call or credit charge has been performed. Production provider
secrets were not read or copied; no authorized non-production OpenAI credential
was available to the isolated environment. No merge, deployment,
or TestFlight action has been performed. The implementation introduces no
additional creative planning, expansion, repair, or reinterpretation stage.
