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
| C3 | Integrated packaging/completion tests | Focused integrated tests | Core heterogeneous/target/completion fixtures pass; full requested 40/45/impossible/short-story matrix is not separately complete | BLOCKED |
| D1–D2 | `StoryBlueprintKnowledge`; authored recipe retention; parser | Parser/context fixtures | Authored, planned, character-boundary, relationship, world, revelation, consequence, climax, final-state, and unresolved-thread fields are represented | PASS |
| D3–D4 | Dependency-aware `blueprintContextForSection` | Context and prose handoff tests | Distant dependencies and top-level objects remain discoverable; future facts are explicitly not realized | PASS |
| D5 | `fetchGeneratedStoryKnowledgeContext` fail-closed integrated lookup | Resolver handoff test and source audit | Legacy returns empty; integrated lookup/mapping/blueprint failures throw | PASS |
| D6 | Resolver → production prompt assembly | Resolver handoff test | Resolver path passes; full real DB multi-section individual/Run All/resume/regenerate matrix remains unexecuted | BLOCKED |
| E1–E2 | `assessAuthoredCharacterCoverage`; canonical recipe JSON | Coverage and prompt tests | Stable IDs are authoritative; ambiguous names are not coverage; authored source remains separate | PASS |
| E3 | Coverage diagnostics and authored material tests | Full outline suite | Sparse/detailed/provenance fixtures pass; dedicated similar-name matrix remains limited | BLOCKED |
| F1 | `BLUEPRINT_OUTPUT_CONTRACT`; parser; provider request | Strict schema/parser tests and fixture worker | Required knowledge/arc IDs/nullable future fields and malformed-reference rejection pass; live provider unexecuted | PASS |
| F2 | Raw/parsed checkpoints; explicit path; worker recovery | Worker suite and integrated lifecycle fixture | 334/334 outline tests pass, including checkpoint/recovery/no-repair behavior; integrated interruption matrix incomplete | BLOCKED |
| F3 | Worker checkpoint/reclaim machinery | Existing recovery tests | Legacy interruption/reclaim/billing tests pass; all ten new integrated boundary injections are not separately implemented | BLOCKED |
| G | Swift models/service/request builder | Accept All source tests; hosted iOS workflow 47467206905 | Final head compiled; CathedralOSApp XCTest and StoreKit suites passed | PASS |
| H | Explicit `planningPath` and integrated worker branch | Fixture invocation and CI discovery | Invocation needs no DB edits and emits one creative action; canonical New Street Boys live experiment lacks authorized recipe/provider access | BLOCKED (external) |
| I1 | CI workflow additions and repository commands | GitHub runs 47467206925, 47467206904, 47467206905 | Final head Deno, Release Guards, iOS build, CathedralOSApp XCTest, and StoreKit suites passed | PASS |
| I2 | This document | Current implementation and actual commands | Matrix records PASS/BLOCKED rather than treating code inspection as runtime proof | PASS |
| I3 | Final diff/self-review | `git diff --check`, source audit, focused/full tests; autoreview helper | Local self-review and tests complete; independent autoreview was blocked by reviewer 401 invalid_refresh_token | BLOCKED |

## Executed validation

* `deno check supabase/functions/outline-from-recipe/index.ts supabase/functions/outline-from-recipe/_integrated_blueprint.ts supabase/functions/generate-story/index.ts supabase/functions/accept-outline-sections/index.ts` — PASS.
* `deno test --no-check -A supabase/functions/outline-from-recipe/index_test.ts` — 334/334 PASS.
* `deno test --no-check -A supabase/functions/accept-outline-sections/index_test.ts supabase/functions/outline-from-recipe/_integrated_blueprint_test.ts supabase/functions/generate-story/_integrated_blueprint_handoff_test.ts` — 49/49 PASS.
* `supabase db test --local supabase/tests/database/integrated_story_blueprint_acceptance.test.sql` — 18/18 PASS against actual disposable migrations/RPC. The repository's existing disposable-reset workaround was used for two pre-existing historical migration-order issues and restored afterward.
* `git diff --check` — PASS.
* GitHub exact-head run `47467206925` — PASS (Deno source suite and disposable migration/pgTAP suite).
* GitHub exact-head run `47467206904` — PASS (Release Guards).
* GitHub exact-head run `47467206905` — PASS (iOS build, CathedralOSApp XCTest, StoreKit regression suites).

No live model call or credit charge has been performed. No merge, deployment,
or TestFlight action has been performed. The implementation introduces no
additional creative planning, expansion, repair, or reinterpretation stage.
