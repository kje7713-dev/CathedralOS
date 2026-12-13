# Delegated outline correction — implementation/evidence matrix

| Requirement | Implementation evidence | Deterministic evidence |
|---|---|---|
| Grok owns complete creative narrative | `buildHolisticOutlinePrompt`; selected `modelID` remains `stageModels.creative` | `holistic prompt contains the actual authored package...`; delegated worker routing test |
| Luna owns narrative development | `buildDelegatedDevelopmentPrompt`; development stage receives creative artifact and length deficit | `delegated responsibilities target novel-scale development...`; delegated worker routing test |
| GPT-5.4 owns technical packaging | `DELEGATED_METADATA_MODEL = gpt-5.4`; `buildOutlineStructurePrompt` receives creative + developed narrative | delegated budget and routing tests |
| Novel scale is enforced | 115k–125k target in creative/development prompts; targeted recovery and final fail-closed guard | novel scale and targeted-development prompt tests |
| No unnecessary recovery call | recovery dispatch is conditional on missing beats or projected novel deficit | short-format three-stage worker test |
| Narrative/recipe material is preserved | technical prompt forbids invention/sanitization; canonical packaging remains source-owned | authored package and preservation tests |
| Checkpoint/billing identity is preserved | existing `getStage` artifact hash/settlement fence used for normal and targeted stages | delegated checkpoint/replay tests |
| Telemetry records before/after/final state | `delegatedProjectedWords`, `delegatedSectionsAdded`, `delegatedRequirementCorrections`, `delegatedFinalCoverage` | delegated worker diagnostics assertions |
| Non-novel formats remain unchanged | novel-only deficit and final length guards | short-format delegated worker test |

Validation on this branch: focused outline suite `388 passed, 0 failed`; `deno check supabase/functions/outline-from-recipe/index.ts` passed; `git diff --check` passed. No live provider calls or deployment were performed.
