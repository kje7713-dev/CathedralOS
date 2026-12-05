# StoryDonkey integrated blueprint experiment

## Architecture

The legacy `outline-from-recipe` path remains the default (`legacy_v1`). The
isolated `integrated_blueprint_v1` path performs one creative provider call,
persists the complete `cathedralos.story_blueprint` response, and then uses
deterministic packaging to populate the existing section contract. Packaging
does not invent, repair, expand, or reorder narrative events.

The blueprint is carried through the durable suggestion response and Accept
All request. Integrated acceptance uses
`commit_integrated_outline_accept_run`, which validates the completed source
run and commits sections, blueprint, planning path, and stable
`outline_sections.blueprint_section_id` mappings in one transaction.
`generate-story` resolves the persisted database section UUID through that
mapping before injecting bounded current/prior/future story knowledge into
the prose prompt. Future events are labeled as planned and not realized.

The path is selected by the explicit request field
`planningPath: "integrated_blueprint_v1"`; omitted or `legacy_v1` preserves the
existing architecture. The iOS service exposes the field without changing the
default UI flow.

## Requirement-to-evidence matrix

| Requirement | Implementation | Evidence | Status |
|---|---|---|---|
| One holistic creative call | `_integrated_blueprint.ts`, `outline-from-recipe/index.ts` | Integrated worker dispatches `integrated-blueprint-creative`; no legacy stages in branch | Verified by code/type-check; live provider unverified |
| Complete blueprint and original response retained before settlement | `outline_suggestion_runs.story_blueprint`, `story_blueprint_raw_response`, `beforeSettlement` | Integrated provider response is captured before settlement; parsed blueprint is persisted before packaging; resume reuses the checkpoint | Implemented; DB/provider integration unverified |
| Deterministic technical packaging | `packageBlueprint` | Order, event text, and beat identity assertions | Verified: focused test |
| Existing section contract compatibility | packaged `BlueprintSectionContract`, `AcceptAllRequestBuilder` | Title, summary, entry/event/change/terminal state, POV, function, arc, recipe IDs, and scale-derived word ranges are forwarded | Verified by focused tests/type-check; live acceptance unverified |
| Authored recipe and selected arc reach creative call | `integratedBlueprintPrompt` | Prompt test checks canonical recipe and arc payload | Verified: focused test |
| Stable blueprint-to-persisted-section identity | `blueprint_section_id`, `AcceptAllRequestBuilder`, integrated acceptance RPC | Database UUID is persisted separately from originating blueprint ID; generation resolves the mapping before context lookup | Implemented; DB/RPC integration unverified |
| Atomic acceptance and authority validation | `commit_integrated_outline_accept_run`, acceptance worker | Source run, user, project, outline, planning path, and exact blueprint are checked inside the transaction | Implemented; DB/RPC integration unverified |
| Generated planning facts survive acceptance | acceptance request + `outlines.story_blueprint` | Integrated requests no longer perform a post-RPC blueprint update | Implemented; DB/RPC integration unverified |
| Generated facts reach individual and Run All prose | `fetchGeneratedStoryKnowledgeContext`, `buildPrompt` | Production resolver uses persisted mapping; handoff test asserts world rule, character, and current event in prompt | Verified for formatter/focused path; DB integration unverified |
| Future events are not presented as realized | `blueprintContextForSection` | Context labels future developments as planned/not realized | Verified: focused test |
| Legacy path unchanged by default | `planningPath` default and isolated branch | Existing outline suite: 332 passed | Verified by existing suite |
| Durable resume does not repeat paid creative call | raw/parsed checkpoints and integrated worker | Raw provider response is reusable after pre-settlement capture; parsed blueprint is reusable before dispatch | Implemented; interruption/billing integration unverified |
| Provider output contract and parser integrity | `BLUEPRINT_OUTPUT_CONTRACT`, `parseStoryBlueprint` | Explicit schema is sent as `json_schema`; parser rejects missing required fields, duplicate IDs, bad enums, unknown references, and missing dramatic outcomes | Verified by focused parser tests/type-check |
| Author-selected character diagnostics | `assessAuthoredCharacterCoverage` | Coverage is recorded without silently rewriting a paid result | Verified by code/type-check; representative recipe integration unverified |
| Novel length and structural protections | existing container ranges plus integrated prompt target | Novel prompt uses the existing 115,000-word preferred floor; packaging preserves scale-specific ranges and does not expand | Implemented; full integrated length fixtures pending |
| iOS request/recovery/Accept All handoff | `OutlineSuggestionResult`, review view, coordinator, request builder, protocol | Planning path, run ID, blueprint, and section identity are forwarded through recovery and acceptance | iOS build pending on final head |
| Legacy compatibility | `legacy_v1` default branch | Existing outline suite remains green and integrated path is opt-in | Verified: 350/350 outline-from-recipe tests with required permissions |
| Controlled New Street Boys live experiment | integrated worker invocation | Exact persisted recipe/model run has not been executed; no live spend is claimed | Blocked pending canonical live fixture/provider access and budget confirmation |
| Physical device/TestFlight validation | N/A to backend experiment | No device/build execution in this task | Not applicable to software path; physical validation remains separate |

## Validation

- `deno check` passes for modified Edge Functions.
- Integrated blueprint and prose handoff tests pass: 5/5.
- Existing outline-from-recipe suite passes: 350/350 with `--allow-read` and
  `--allow-net`.
- The exact same `generate-story` command on `origin/main` produced 212 passed /
  62 failed; the corrected head produced 213 passed / 62 failed. The 62
  failures are therefore pre-existing under this equivalent environment; the
  additional head pass is the integrated handoff test.
- Final CI is authoritative for iOS compilation. Local Swift/Xcode validation
  is unavailable on this Linux host.

No live model call or credit charge has been performed by this branch. No
merge or deployment was performed.
