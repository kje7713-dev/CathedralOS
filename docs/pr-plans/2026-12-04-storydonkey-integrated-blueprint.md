# StoryDonkey integrated blueprint experiment

## Architecture

The legacy `outline-from-recipe` path remains the default (`legacy_v1`). The
isolated `integrated_blueprint_v1` path performs one creative provider call,
persists the complete `cathedralos.story_blueprint` response, and then uses
deterministic packaging to populate the existing section contract. Packaging
does not invent, repair, expand, or reorder narrative events.

The blueprint is carried through the durable suggestion response and Accept
All request. Acceptance stores it separately from authored recipe provenance
on `outlines.story_blueprint`. `generate-story` reads it server-side by
outline section and injects bounded current/prior/future story knowledge into
the prose prompt. Future events are labeled as planned and not realized.

The path is selected by the explicit request field
`planningPath: "integrated_blueprint_v1"`; omitted or `legacy_v1` preserves the
existing architecture. The iOS service exposes the field without changing the
default UI flow.

## Requirement-to-evidence matrix

| Requirement | Implementation | Evidence | Status |
|---|---|---|---|
| One holistic creative call | `_integrated_blueprint.ts`, `outline-from-recipe/index.ts` | Integrated worker dispatches `integrated-blueprint-creative`; no legacy stages in branch | Verified by code/type-check; live provider unverified |
| Complete blueprint retained before packaging | `outline_suggestion_runs.story_blueprint`, planning checkpoint | Worker persists blueprint before `packageBlueprint`; resume reuses persisted checkpoint | Verified by code/type-check; DB integration unverified |
| Deterministic technical packaging | `packageBlueprint` | Order, event text, and beat identity assertions | Verified: focused test |
| Existing section contract compatibility | packaged `BlueprintSectionContract` | Existing Accept All schema receives title/summary/container/POV/contract fields | Verified by type-check; live acceptance unverified |
| Authored recipe and selected arc reach creative call | `integratedBlueprintPrompt` | Prompt test checks canonical recipe and arc payload | Verified: focused test |
| Generated planning facts survive acceptance | acceptance request + `outlines.story_blueprint` | Backend update is gated to integrated path | Implemented but DB/RPC integration unverified |
| Generated facts reach individual and Run All prose | `fetchGeneratedStoryKnowledgeContext`, `buildPrompt` | Handoff test asserts world rule, character, and current event in prompt | Verified: focused test |
| Future events are not presented as realized | `blueprintContextForSection` | Context labels future developments as planned/not realized | Verified: focused test |
| Legacy path unchanged by default | `planningPath` default and isolated branch | Existing outline suite: 332 passed | Verified by existing suite |
| Durable resume does not repeat paid creative call | persisted `story_blueprint` reuse | Branch rehydrates checkpoint before provider dispatch | Implemented; worker integration test still needed |
| Controlled New Street Boys live experiment | experiment artifact | No live recipe/model run performed in this environment | Blocked pending canonical fixture/model budget |
| Physical device/TestFlight validation | N/A to backend experiment | No device/build execution in this task | Not applicable to software path; physical validation remains separate |

## Validation

- `deno check` passes for modified Edge Functions.
- Integrated blueprint and prose handoff tests pass: 5/5.
- Existing outline-from-recipe suite passes: 332/332.
- Existing acceptance suite passes: 41/41.
- Existing generate-story suite is not a clean gate in this Linux environment:
  its current test fixtures report `LLMContent`/string type mismatches and 62
  runtime assertion failures. This branch does not claim those failures are
  unrelated without a clean origin/main comparison; the focused handoff test
  passes.
- Swift/Xcode validation is unavailable on this Linux host (`swiftc` is not installed).

No live model call, credit charge, merge, deployment, or TestFlight action was
performed by this branch.
