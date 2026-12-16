import { createClient } from "jsr:@supabase/supabase-js@2";
import { BillableLLMError, runBillableLLM } from "../_shared/billable-llm.ts";
import { SupabaseCreditStore } from "../generate-story/_credits.ts";
import { availableCredits, type UserEntitlement } from "../generate-story/_credits.ts";
import { normalizeIntimacyRating, validateAudienceCompatibility } from "../generate-story/_audience.ts";
import {
  inputTokenLimitDetails,
  estimateTokensFromMessages,
  computeMaxChargeCredits,
  getEnabledPricedModelByProviderModel,
  snapshotPricing,
  SupabaseGenerationModelStore,
  type GenerationModel,
} from "../generate-story/_generation_models.ts";
import {
  type LLMMessage,
  getProviderBillingUnavailableUpstream,
  isCompleteProviderResponse,
  isProviderBillingUnavailable,
  buildProviderForModel,
  ProviderError,
  supportsCustomTemperature,
} from "../generate-story/_provider.ts";
import {
  buildCompactPlanningView,
  buildArchitecturePlanningView,
  authorFirstMaterialIndex,
  compactArcNarrativeText,
  compactExistingSections,
  compactText,
  compactMaterial,
  compactObligations,
  RECIPE_CREATIVE_AUTHORITY_DIRECTIVE,
  stableJSONStringify,
  promptMetrics,
} from "./_prompt_context.ts";
import {
  type RecipeObligation,
  type PremiseComponent,
  deriveRecipeObligations,
  obligationCoverage,
  renderRecipeObligations,
  renderRequiredRecipeCoverage,
  renderStoryNonNegotiableMustDos,
} from "./_recipe_obligations.ts";
import { canonicalizeLegacyArcTemplate, type TemplateBeatDefault } from "../sync-story-arc/_template_defaults.ts";
import {
  notifyProviderBillingUnavailable,
  type ProviderBillingUnavailableContext,
} from "../_shared/_operator_alert.ts";
import {
  INTEGRATED_BLUEPRINT_PATH,
  BLUEPRINT_OUTPUT_CONTRACT,
  BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT,
  BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT,
  integratedBlueprintPrompt,
  integratedBlueprintExtractionPrompt,
  integratedBlueprintBoundedExtractionPrompt,
  mergeBoundedExtractionParts,
  segmentCreativeOutline,
  subdivideCreativeSourceSegment,
  validateBoundedExtractionCheckpoint,
  hashBoundedExtractionValue,
  repairBoundedExtractionCheckpoint,
  appendCreativeContinuation,
  type BoundedExtractionCheckpoint,
  type CreativeArtifactCheckpoint,
  integratedBlueprintContinuationPrompt,
  packageBlueprint,
  parseStoryBlueprint,
  assertDistinctBlueprintNarrative,
  assessAuthoredCharacterCoverage,
  type BlueprintPackagingDiagnostics,
  authoritativePlannedWords,
  type StoryBlueprint,
} from "./_integrated_blueprint.ts";

// =============================================================================
// index.ts — outline-from-recipe Edge Function
//
// Takes a canonical PromptPackExportPayload + arc template (StoryArcTemplate-shaped),
// returns the validated per-beat set of suggested OutlineSection payloads.
//
// Phase 2 of novel-building per docs/novel-building.md. Suggestions are not
// persisted — the user accepts/edits before locking in.
//
// Secrets required (set via `supabase secrets set`):
//   OPENAI_API_KEY            — OpenAI secret key
//   XAI_API_KEY               — optional xAI key for eligible Grok models
//   OPENAI_MODEL_DEFAULT      — legacy override; Suggest Sections defaults to GPT-5.4 Mini
//   SUPABASE_URL              — Supabase project URL (auto-injected)
//   SUPABASE_ANON_KEY         — Supabase anon key (auto-injected)
//
// Auth: requires a valid Supabase user JWT in the Authorization header.
// Rate limiting: 5/min, 30/hour per user (uses generation_request_logs).
// Credits: each material LLM call is charged using actual token usage.
// The request itself is a durable background job so app suspension is safe.
//
// Request:
//   POST {
//     "recipe": <canonical PromptPackExportPayload>,
//     "arcTemplate": { id, name, description?, beats[] },
//     "hint": "optional user prompt"
//   }
//
// Response:
//   POST 202 { "run_id": "...", "status": "pending" }
//   GET  200 { "run_id": "...", "status": "completed", "suggestions": [...],
//              "warnings": [...optional] }
//   400 invalid_request — malformed body
//   401 not_authenticated — missing or invalid JWT
//   429 rate_limited — Retry-After header set
//   500 not_configured — no configured generation provider
//   502 provider_error / invalid_response — LLM call failed or returned bad JSON
// =============================================================================

const OPENAI_API_URL = "https://api.openai.com/v1/chat/completions";
// Requests that omit modelID use the fixed Suggest Sections default.
// Persisted runs with an explicit modelID retain that identity during recovery.
export const LEGACY_PLANNING_MODEL_ID = "gpt-6-luna";
const OPENAI_MODEL = LEGACY_PLANNING_MODEL_ID;
export const LEGACY_PLANNING_PATH = "legacy_v1";
// Durable server-selected version within the existing legacy app wire contract.
// Unmarked historical runs resume their original stages.
export const HOLISTIC_OUTLINE_MODE = "holistic_v1";
export const DELEGATED_OUTLINE_MODE = "delegated_v1";
export const DELEGATED_CREATIVE_MODEL = "grok-4.7";
export const DELEGATED_DEVELOPMENT_MODEL = "gpt-6-luna";
// Historical v3 only. New v4 runs never resolve this downstream model.
export const DELEGATED_METADATA_MODEL = "gpt-5.4";
export const FOUR_STAGE_ALLOCATION_MODEL = "gpt-6-luna";
export const FOUR_STAGE_PACKAGING_MODEL = "gpt-6-luna";
export const FOUR_STAGE_EXPANSION_MODEL = "gpt-6-luna";
export const FOUR_STAGE_CONTRACT_VERSION = 4;
export const FOUR_STAGE_EXPANSION_BATCH_SIZE = 6;
export const DELEGATED_CREATIVE_TIMEOUT_MS = 350_000;
export const DELEGATED_GROK_OUTPUT_TOKENS = 64_000;
export const DELEGATED_DEVELOPMENT_OUTPUT_TOKENS = 48_000;
export const DELEGATED_METADATA_OUTPUT_TOKENS = 32_000;
type DelegatedModels = { creative: GenerationModel; development: GenerationModel; metadata: GenerationModel };
async function resolveDelegatedModels(db: any, creativeID: string, technicalID = FOUR_STAGE_PACKAGING_MODEL): Promise<DelegatedModels> {
  const store = new SupabaseGenerationModelStore(db);
  const creative = await store.getEnabledModelById(creativeID);
  const development = await store.getEnabledModelById(DELEGATED_DEVELOPMENT_MODEL);
  const metadata = await store.getEnabledModelById(technicalID);
  if (!creative || !development || !metadata) throw new Error("Required delegated outline model is unavailable");
  return { creative, development, metadata };
}
export const INTEGRATED_PLANNING_ENABLE_ENV = "STORYDONKEY_ENABLE_INTEGRATED_BLUEPRINT";

export function integratedPlanningEnabled(
  env: { get(name: string): string | undefined } = Deno.env,
): boolean {
  return env.get(INTEGRATED_PLANNING_ENABLE_ENV)?.trim().toLowerCase() === "true";
}

/**
 * Select the path for a new request. Persisted runs are resolved before this
 * function is applied so an existing integrated run is never reinterpreted
 * as legacy during recovery.
 */
export function effectivePlanningPath(
  requestedPath: string | undefined,
  integratedEnabled = integratedPlanningEnabled(),
): string {
  if (requestedPath === INTEGRATED_BLUEPRINT_PATH && !integratedEnabled) return LEGACY_PLANNING_PATH;
  return requestedPath ?? LEGACY_PLANNING_PATH;
}

export function applyProductionPlanningPath(
  body: OutlineFromRecipeRequest,
  integratedEnabled = integratedPlanningEnabled(),
): OutlineFromRecipeRequest {
  return { ...body, planningPath: effectivePlanningPath(body.planningPath, integratedEnabled) };
}

/** Maps every physical outline action to one logical billing/cache stage. */
export function outlineLogicalStageFamily(action: string): string {
  if (action.startsWith("outline-suggestions-delegated-")) return action;
  if (action.startsWith("story-material-enrichment")) return "enrichment";
  if (action.startsWith("outline-plan")) return "allocation";
  if (action.startsWith("outline-suggestions")) return "suggestions";
  if (action.startsWith("outline-expansion-")) return "expansion";
  return action;
}

export const DRAMATIC_FUNCTIONS = [
  "setup", "incitement", "commitment", "escalation", "complication",
  "reversal", "crisis", "climax", "consequence", "resolution",
  "aftermath", "transformation",
] as const;
export type DramaticFunction = typeof DRAMATIC_FUNCTIONS[number];
export type ArcPhaseDirection = "establish" | "escalate" | "turn" | "resolve" | "settle";
export type ArcSemanticField = "dramaticEvent" | "resultingChange" | "terminalState";
export interface ArcSemanticObligation {
  id: string;
  instruction: string;
  requiredFields: ArcSemanticField[];
}
export interface ArcRoleContract {
  allowedFunctions: DramaticFunction[];
  requiredFunctions: DramaticFunction[];
  forbidsNewPrimaryConflict: boolean;
  allowsMajorEscalation: boolean;
  closureExpectation: "none" | "partial" | "strong";
  phaseDirection: ArcPhaseDirection;
  semanticObligations: ArcSemanticObligation[];
}

const contract = (
  allowedFunctions: DramaticFunction[],
  options: Partial<Omit<ArcRoleContract, "allowedFunctions">> = {},
): ArcRoleContract => ({
  allowedFunctions,
  requiredFunctions: [],
  forbidsNewPrimaryConflict: false,
  allowsMajorEscalation: true,
  closureExpectation: "none",
  phaseDirection: "escalate",
  semanticObligations: [],
  ...options,
});

const ROMANTIC_SUSPENSE_OBLIGATIONS: Record<string, ArcSemanticObligation[]> = {
  intimacy_under_pressure: [{
    id: "relationship_deepens_under_pressure",
    instruction: "Show a concrete change in trust, vulnerability, desire, or mutual dependence caused by the active danger; do not merely restate that attraction exists.",
    requiredFields: ["dramaticEvent", "resultingChange"],
  }],
  joint_showdown: [
    {
      id: "coordinated_danger_resolution",
      instruction: "Resolve the central danger through a specific coordinated action by both leads; do not make the showdown a generic confrontation or a solo victory.",
      requiredFields: ["dramaticEvent", "resultingChange"],
    },
    {
      id: "emotional_commitment_in_action",
      instruction: "Make emotional commitment materially affect the decisive action or its cost, rather than appearing only as a label or closing sentiment.",
      requiredFields: ["dramaticEvent", "resultingChange", "terminalState"],
    },
  ],
  safety_and_commitment: [
    {
      id: "threat_is_settled",
      instruction: "State what happens to the central threat and why it can no longer continue; aftermath alone is not resolution.",
      requiredFields: ["resultingChange", "terminalState"],
    },
    {
      id: "earned_romantic_future",
      instruction: "Establish the specific earned romantic future created by the leads' prior choices, not merely that they are happy or together.",
      requiredFields: ["resultingChange", "terminalState"],
    },
  ],
};

const CONTRACTS: Record<string, ArcRoleContract> = {
  setup: contract(["setup"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "establish" }),
  incitement: contract(["incitement", "setup"], { phaseDirection: "escalate" }),
  commitment: contract(["commitment", "incitement", "escalation"], { phaseDirection: "escalate" }),
  escalation: contract(["escalation", "complication", "reversal", "consequence"], { phaseDirection: "escalate" }),
  reversal: contract(["reversal", "escalation", "complication"], { closureExpectation: "partial", phaseDirection: "turn" }),
  crisis: contract(["crisis", "reversal", "consequence"], { closureExpectation: "partial", phaseDirection: "turn" }),
  climax: contract(["climax", "crisis", "transformation", "reversal"], { requiredFunctions: ["climax"], closureExpectation: "partial", phaseDirection: "turn" }),
  consequence: contract(["consequence", "resolution", "aftermath", "transformation"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "partial", phaseDirection: "resolve" }),
  resolution: contract(["resolution", "aftermath", "transformation", "consequence"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
};

const BUILTIN_ROLE_CONTRACTS: Record<string, Record<string, ArcRoleContract>> = {
  "three-act": {
    setup: CONTRACTS.setup, inciting_incident: CONTRACTS.incitement, first_plot_point: CONTRACTS.commitment,
    rising_action: CONTRACTS.escalation, midpoint: CONTRACTS.reversal, crisis: CONTRACTS.crisis,
    climax: CONTRACTS.climax, resolution: CONTRACTS.resolution,
  },
  "heros-journey": {
    ordinary_world: CONTRACTS.setup, call_to_adventure: CONTRACTS.incitement,
    refusal_of_call: contract(["setup", "consequence"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "establish" }),
    meeting_mentor: contract(["setup", "transformation"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "establish" }),
    crossing_threshold: CONTRACTS.commitment, tests_allies_enemies: CONTRACTS.escalation,
    approach_inmost_cave: contract(["escalation", "complication", "crisis"], { phaseDirection: "escalate" }),
    ordeal: contract(["crisis", "climax", "transformation"], { phaseDirection: "turn" }),
    reward: contract(["consequence", "transformation", "aftermath"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "resolve" }),
    road_back: contract(["consequence", "aftermath", "transformation"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "resolve" }),
    resurrection: contract(["climax", "crisis", "transformation"], { requiredFunctions: ["climax"], phaseDirection: "turn" }),
    return_with_elixir: contract(["resolution", "aftermath", "transformation"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  mystery: {
    the_crime: contract(["setup", "incitement"], { phaseDirection: "establish" }), investigation_begins: contract(["commitment", "escalation"], { phaseDirection: "escalate" }),
    first_suspect: contract(["complication", "reversal"], { phaseDirection: "turn" }), rising_tension: CONTRACTS.escalation,
    key_revelation: contract(["reversal", "consequence"], { phaseDirection: "turn" }), false_solution: contract(["reversal", "complication"], { phaseDirection: "turn" }),
    real_clue: contract(["reversal", "consequence"], { phaseDirection: "turn" }),
    confrontation: contract(["climax", "crisis"], { requiredFunctions: ["climax"], phaseDirection: "turn" }),
    resolution: contract(["resolution", "aftermath", "transformation"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "save-the-cat": {
    opening_image: CONTRACTS.setup, theme_stated: CONTRACTS.setup, setup: CONTRACTS.setup, catalyst: CONTRACTS.incitement,
    debate: contract(["crisis", "consequence", "setup"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "turn" }),
    break_into_two: CONTRACTS.commitment, b_story: contract(["setup", "transformation", "complication"], { phaseDirection: "establish" }),
    fun_and_games: CONTRACTS.escalation, midpoint: CONTRACTS.reversal, bad_guys_close_in: CONTRACTS.escalation,
    all_is_lost: CONTRACTS.crisis, dark_night_of_the_soul: CONTRACTS.crisis, break_into_three: CONTRACTS.commitment,
    finale: contract(["climax", "consequence", "transformation"], { requiredFunctions: ["climax"], phaseDirection: "turn" }),
    final_image: contract(["resolution", "aftermath", "transformation"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "story-circle": {
    you: CONTRACTS.setup, need: CONTRACTS.incitement, go: CONTRACTS.commitment, search: CONTRACTS.escalation,
    find: contract(["consequence", "reversal", "transformation"], { phaseDirection: "turn" }), take: contract(["crisis", "consequence"], { phaseDirection: "turn" }),
    return: contract(["consequence", "aftermath", "transformation"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "resolve" }),
    change: contract(["transformation", "resolution", "aftermath"], { requiredFunctions: ["transformation"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "freytags-pyramid": {
    exposition: CONTRACTS.setup, rising_action: CONTRACTS.escalation,
    climax: CONTRACTS.climax,
    falling_action: contract(["consequence", "aftermath", "transformation", "resolution"], { forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, phaseDirection: "resolve" }),
    denouement: contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "kishotenketsu": {
    ki: contract(["setup", "incitement"], { phaseDirection: "establish" }),
    sho: contract(["setup", "escalation", "complication", "consequence", "transformation"], { allowsMajorEscalation: false, phaseDirection: "escalate" }),
    ten: contract(["reversal", "transformation", "consequence"], { phaseDirection: "turn" }),
    ketsu: contract(["resolution", "aftermath", "transformation"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "romance-hea": {
    "ordinary_life": CONTRACTS.setup,
    "meet_attraction": CONTRACTS.incitement,
    "resistance": CONTRACTS.escalation,
    "connection_deepens": CONTRACTS.escalation,
    "midpoint_intimacy": CONTRACTS.commitment,
    "pressure_test": CONTRACTS.escalation,
    "rupture": CONTRACTS.crisis,
    "realization": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "grand_choice": CONTRACTS.climax,
    "hea_hfn": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "psychological-domestic-thriller": {
    "normal_surface": CONTRACTS.setup,
    "destabilizing_incident": CONTRACTS.incitement,
    "suspicion_grows": CONTRACTS.escalation,
    "first_reveal": CONTRACTS.reversal,
    "isolation": CONTRACTS.escalation,
    "midpoint_truth_shift": CONTRACTS.reversal,
    "apparent_answer": CONTRACTS.consequence,
    "deeper_betrayal": CONTRACTS.crisis,
    "final_confrontation": CONTRACTS.climax,
    "aftermath": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "romantasy": {
    "ordinary_world": CONTRACTS.setup,
    "magical_disruption": CONTRACTS.incitement,
    "dangerous_attraction": CONTRACTS.escalation,
    "binding_choice": CONTRACTS.commitment,
    "quest_and_bond": CONTRACTS.escalation,
    "midpoint_revelation": CONTRACTS.reversal,
    "divided_loyalties": CONTRACTS.escalation,
    "catastrophic_break": CONTRACTS.crisis,
    "united_choice": CONTRACTS.commitment,
    "final_battle_and_choice": CONTRACTS.climax,
    "new_order_together": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "suspense-countdown-thriller": {
    "threat_appears": CONTRACTS.incitement,
    "clock_starts": CONTRACTS.commitment,
    "first_pursuit": CONTRACTS.escalation,
    "narrowing_options": CONTRACTS.escalation,
    "midpoint_reversal": CONTRACTS.reversal,
    "major_loss": CONTRACTS.crisis,
    "final_lead": CONTRACTS.commitment,
    "race_to_deadline": CONTRACTS.escalation,
    "showdown": CONTRACTS.climax,
    "aftermath": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "science-fiction-problem-survival": {
    "baseline_world": CONTRACTS.setup,
    "impossible_problem": CONTRACTS.incitement,
    "first_hypothesis": CONTRACTS.commitment,
    "failed_solution": CONTRACTS.reversal,
    "deeper_discovery": CONTRACTS.reversal,
    "resource_collapse": CONTRACTS.crisis,
    "breakthrough": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "sacrifice_choice": CONTRACTS.commitment,
    "final_solution": CONTRACTS.climax,
    "changed_world": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "dystopian-rebellion": {
    "controlled_normal": CONTRACTS.setup,
    "crack_in_system": CONTRACTS.incitement,
    "awakening": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "first_defiance": CONTRACTS.commitment,
    "resistance_builds": CONTRACTS.escalation,
    "regime_retaliates": CONTRACTS.crisis,
    "betrayal_or_loss": CONTRACTS.reversal,
    "uprising_choice": CONTRACTS.commitment,
    "confrontation": CONTRACTS.climax,
    "new_order_cost": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "dark-romance": {
    "dangerous_encounter": CONTRACTS.incitement,
    "boundary_drawn": CONTRACTS.setup,
    "entanglement": CONTRACTS.escalation,
    "power_shift": CONTRACTS.reversal,
    "vulnerability_revealed": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "moral_pressure": CONTRACTS.escalation,
    "betrayal_or_rupture": CONTRACTS.crisis,
    "reckoning": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "chosen_terms": CONTRACTS.climax,
    "earned_resolution": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "epic-fantasy-quest": {
    "threatened_home": CONTRACTS.setup,
    "call_or_mission": CONTRACTS.incitement,
    "fellowship_forms": CONTRACTS.commitment,
    "first_threshold": CONTRACTS.commitment,
    "trials_and_world": CONTRACTS.escalation,
    "midpoint_revelation": CONTRACTS.reversal,
    "catastrophic_setback": CONTRACTS.crisis,
    "regroup_and_sacrifice": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "final_objective": CONTRACTS.climax,
    "return_or_new_age": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "seven-point-story-structure": {
    "hook": CONTRACTS.setup,
    "plot_turn_one": CONTRACTS.commitment,
    "pinch_point_one": CONTRACTS.escalation,
    "midpoint": CONTRACTS.reversal,
    "pinch_point_two": CONTRACTS.crisis,
    "plot_turn_two": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "resolution": contract(["climax", "resolution", "transformation", "aftermath"], { requiredFunctions: ["climax"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: true, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "horror-escalating-dread": {
    "normal_with_crack": CONTRACTS.setup,
    "first_intrusion": CONTRACTS.incitement,
    "denial_or_misread": CONTRACTS.escalation,
    "confirmation": CONTRACTS.reversal,
    "isolation": CONTRACTS.escalation,
    "rules_discovered": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "false_safety": CONTRACTS.consequence,
    "full_manifestation": CONTRACTS.crisis,
    "survival_confrontation": CONTRACTS.climax,
    "final_image": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "sports-romance": {
    "season_setup": CONTRACTS.setup,
    "meet_or_rivalry": CONTRACTS.incitement,
    "forced_proximity": CONTRACTS.commitment,
    "chemistry_builds": CONTRACTS.escalation,
    "first_commitment": CONTRACTS.commitment,
    "public_private_pressure": CONTRACTS.escalation,
    "athletic_setback": CONTRACTS.reversal,
    "relationship_rupture": CONTRACTS.crisis,
    "game_day_choice": CONTRACTS.climax,
    "hea_hfn": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "romantic-suspense": {
    "danger_hook": CONTRACTS.incitement,
    "forced_alliance": CONTRACTS.commitment,
    "distrust": CONTRACTS.escalation,
    "intimacy_under_pressure": contract(CONTRACTS.escalation.allowedFunctions, { semanticObligations: ROMANTIC_SUSPENSE_OBLIGATIONS.intimacy_under_pressure }),
    "threat_escalates": CONTRACTS.escalation,
    "midpoint_reveal": CONTRACTS.reversal,
    "betrayal_or_misread": CONTRACTS.crisis,
    "trust_choice": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "joint_showdown": contract(CONTRACTS.climax.allowedFunctions, { requiredFunctions: ["climax"], closureExpectation: "partial", phaseDirection: "turn", semanticObligations: ROMANTIC_SUSPENSE_OBLIGATIONS.joint_showdown }),
    "safety_and_commitment": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle", semanticObligations: ROMANTIC_SUSPENSE_OBLIGATIONS.safety_and_commitment }),
  },
  "conspiracy-artifact-thriller": {
    "discovery": CONTRACTS.incitement,
    "pursuit_begins": CONTRACTS.commitment,
    "first_clue": CONTRACTS.escalation,
    "conspiracy_expands": CONTRACTS.reversal,
    "ally_or_betrayal": CONTRACTS.reversal,
    "hidden_history_reveal": CONTRACTS.reversal,
    "apparent_defeat": CONTRACTS.crisis,
    "final_decoding": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "race_to_prevent": CONTRACTS.escalation,
    "confrontation_and_truth": CONTRACTS.climax,
    "aftermath": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "progression-fantasy-litrpg": {
    "weak_start": CONTRACTS.setup,
    "system_discovered": CONTRACTS.incitement,
    "first_gain": CONTRACTS.commitment,
    "training_and_trials": CONTRACTS.escalation,
    "first_boss": CONTRACTS.reversal,
    "new_tier": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "stronger_rival": CONTRACTS.escalation,
    "major_defeat": CONTRACTS.crisis,
    "breakthrough": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "tier_climax": CONTRACTS.climax,
    "next_horizon": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "historical-war-survival": {
    "life_before": CONTRACTS.setup,
    "war_arrives": CONTRACTS.incitement,
    "adaptation": CONTRACTS.commitment,
    "first_loss": CONTRACTS.consequence,
    "deepening_conflict": CONTRACTS.escalation,
    "impossible_choice": CONTRACTS.reversal,
    "major_loss_or_betrayal": CONTRACTS.crisis,
    "final_endurance": CONTRACTS.commitment,
    "decisive_event": CONTRACTS.climax,
    "aftermath_and_memory": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "coming-of-age-bildungsroman": {
    "sheltered_identity": CONTRACTS.setup,
    "first_disruption": CONTRACTS.incitement,
    "experimentation": CONTRACTS.escalation,
    "belonging_and_conflict": CONTRACTS.escalation,
    "first_consequence": CONTRACTS.reversal,
    "disillusionment": CONTRACTS.crisis,
    "self_recognition": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "adult_choice": CONTRACTS.climax,
    "leaving_or_returning": CONTRACTS.consequence,
    "integrated_identity": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "revenge": {
    "injury": CONTRACTS.incitement,
    "vow": CONTRACTS.commitment,
    "preparation": CONTRACTS.escalation,
    "first_retribution": CONTRACTS.escalation,
    "cost_revealed": CONTRACTS.consequence,
    "counterstrike": CONTRACTS.crisis,
    "moral_crossroads": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "final_hunt": CONTRACTS.commitment,
    "reckoning": CONTRACTS.climax,
    "consequence": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "heist-caper": {
    "target": CONTRACTS.setup,
    "motive": CONTRACTS.incitement,
    "crew_assembled": CONTRACTS.commitment,
    "plan_and_prep": CONTRACTS.escalation,
    "first_complication": CONTRACTS.escalation,
    "execution_begins": CONTRACTS.commitment,
    "plan_breaks": CONTRACTS.crisis,
    "betrayal_or_twist": CONTRACTS.reversal,
    "improvisation": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "escape_or_capture": CONTRACTS.climax,
    "division_and_aftermath": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "redemption-rebirth": {
    "broken_state": CONTRACTS.setup,
    "chance_to_change": CONTRACTS.incitement,
    "refusal_or_old_pattern": CONTRACTS.escalation,
    "first_good_choice": CONTRACTS.commitment,
    "progress": CONTRACTS.escalation,
    "relapse": CONTRACTS.crisis,
    "truth_faced": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "sacrifice": CONTRACTS.commitment,
    "redemptive_act": CONTRACTS.climax,
    "changed_life": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
  "family-saga-generational": {
    "founding_choice": CONTRACTS.setup,
    "first_inheritance": CONTRACTS.incitement,
    "family_expands": CONTRACTS.escalation,
    "buried_conflict": CONTRACTS.escalation,
    "generational_turn": CONTRACTS.reversal,
    "fracture": CONTRACTS.crisis,
    "inherited_truth_revealed": CONTRACTS.reversal,
    "reckoning_across_generations": CONTRACTS.climax,
    "reconciliation_or_repeat": contract(["transformation", "reversal", "consequence"], { phaseDirection: "turn" }),
    "legacy": contract(["resolution", "aftermath", "transformation", "consequence"], { requiredFunctions: ["resolution"], forbidsNewPrimaryConflict: true, allowsMajorEscalation: false, closureExpectation: "strong", phaseDirection: "settle" }),
  },
};

function normalizedTemplateName(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[’']/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/**
 * A Story Arc is a progression AND (when it promises a genre/experience) a
 * reader-experience contract. Keep this separate from plot mechanisms: the
 * same horror arc can be psychological, grotesque, supernatural, or social.
 * Generic structural arcs must not invent genre requirements.
 */
// The Story Arc's genre/reader-experience contract is separate from its beat
// structure. Explicit promises are vital for hybrid and identity-driven arcs:
// their beat order alone cannot tell a novelist what the reading EXPERIENCE
// and decisive climax must deliver. Pure structural arcs intentionally have
// no assigned genre; their genre comes from the author's recipe.
const BUILTIN_ARC_READER_PROMISES: Record<string, string> = {
  "romantasy": "ROMANTASY: Deliver both emotionally central romance AND the sense of wonder, supernatural stakes, and consequential world rules promised by the arc. Desire, intimacy, trust, and the fantastical crisis must causally transform one another; neither a fantasy battle with a token kiss nor a standalone courtship with magical scenery fulfills this experience. The climax must settle the book's defining romantic choice through an irreversible decision entwined with the primary fantastical stakes.",
  "dark-romance": "DARK ROMANCE: Deliver obsessive, emotionally dangerous attraction, volatile power, consuming desire, betrayal, and morally complicated intimacy within the author's content and intimacy limits. Let lovers' choices cause shocking, irreversible changes in each other and the world; do not turn an extreme relationship into therapy exercises or repeated boundary negotiations. The climax must force a breathtaking, earned choice about the bond and what it costs; its romantic future may be troubled, ferocious, transgressive, or unconventional without treating harm as a mandatory virtue. Never substitute a tactical external plot for the central romantic conflict.",
  "sports-romance": "SPORTS ROMANCE: Athletic ambition, training, rivalry, and public/private competition pressure must meaningfully shape attachment, vulnerability, and the central relationship. Neither a routine game recap nor an incidental kiss fulfills the arc. The climax must make the defining sporting stakes and the couple's consequential relationship choice affect one another, then deliver the promised romantic future.",
  "romantic-suspense": "ROMANTIC SUSPENSE: Sustain genuine danger and mounting suspense while attraction, earned trust, and emotional commitment are the core relationship experience. Do not solve the external threat and then append an unrelated love declaration. The climax must resolve the central danger through an outcome causally inseparable from the protagonists' risky trust and relationship decision.",
  "psychological-domestic-thriller": "PSYCHOLOGICAL/DOMESTIC THRILLER: Create felt uncertainty, manipulation, escalating intimate jeopardy, and reversals of what the characters believe is real or safe. An investigation or document trail is not a substitute for psychological suspense. The climax must force the protagonist to confront the decisive personal truth and act despite an irreversible threat or betrayal.",
  "suspense-countdown-thriller": "COUNTDOWN THRILLER: Organize the experience around palpable urgency, shrinking time, narrowing choices, irreversible losses, and escalating reversals; do not fill time with administrative planning. The climax must answer the actual deadline threat through a high-stakes consequential decision, not merely postpone the clock or reveal a new task.",
  "science-fiction-problem-survival": "SCIENCE-FICTION SURVIVAL: Deliver wonder or disquiet from the authored speculative rules alongside concrete lived survival pressure, ingenuity, and human cost. Technical problem-solving must change the characters' options and moral choices; exposition or procedural troubleshooting cannot be the whole story. The climax must make a decisive survival choice whose outcome depends on the story's speculative premise.",
  "dystopian-rebellion": "DYSTOPIAN REBELLION: Make the oppression felt in characters' lives and force escalating choices about resistance, complicity, solidarity, and freedom. The experience is rebellion under systemic pressure, not only uncovering secret documents or managing an operation. The climax must force a consequential rebellion-defining choice that changes the book's freedom/power question and leaves an irreversible cost.",
  "epic-fantasy-quest": "EPIC FANTASY QUEST: Deliver wonder, peril, meaningful fellowship, expanding world-scale consequence, and sacrifices that transform the characters' purpose and bonds. Travel, lore, and quest logistics are not themselves dramatic movement. The climax must deliver the book's defining quest confrontation or irreversible choice, with earned consequences for companions and the threatened world.",
  "progression-fantasy-litrpg": "PROGRESSION FANTASY/LITRPG: Deliver the felt satisfaction and cost of meaningful growth under the story's specific rules, through trials, rivalries, discoveries, and character choices. Level labels, training montages, and stat recitations do not substitute for earned changes in capability. The climax must prove a distinctive hard-won breakthrough against the book's principal challenge and open a transformed horizon.",
  "historical-war-survival": "HISTORICAL WAR/SURVIVAL: Deliver lived historical danger, loyalty, loss, endurance, and the moral compromises of survival through specific character experiences. History cannot become generic mission briefings or a list of battles. The climax must force a decisive choice or event that tests what survival costs, followed by an irreversible human aftermath.",
  "coming-of-age-bildungsroman": "COMING-OF-AGE/BILDUNGSROMAN: The PRIMARY reading experience is identity formation: inherited assumptions break, relationships and belonging demand compromises, disillusionment forces self-recognition, and the protagonist gradually claims authorship of their own life. External pursuits and spectacle may matter but cannot substitute for this identity change. The climax MUST be the character's consequential Adult Choice, made from the newly recognized self rather than inherited expectations; the resolution must show that transformed identity in action.",
  "revenge": "REVENGE: Deliver obsession, retaliation, escalating counteraction, and moral corrosion or difficult self-confrontation caused by the protagonist's pursuit. A mere pursuit or police-style investigation is not the genre experience. The climax must settle the defining revenge question in a reckoning whose decision and cost irreversibly change the avenger and those involved, whether they retaliate, refuse, fail, or discover a worse truth.",
  "heist-caper": "HEIST/CAPER: Deliver ingenuity, risky teamwork, misdirection, shifting loyalties, execution pressure, and improvisation with real consequences. Planning meetings, equipment lists, and operational checklists are not the caper's defining experience. The climax must resolve the heist through a character-caused decisive reversal or costly improvisation, then show the outcome for the crew and trust between them.",
  "redemption-rebirth": "REDEMPTION/REBIRTH: Deliver a felt struggle between destructive old patterns and a possible new self through setbacks, harm, accountability, and costly choices. Stating a lesson or receiving forgiveness is not transformation. The climax must require an irreversible redemptive act or refusal revealing what the protagonist has actually become; the aftermath must honor its cost, even without a neat absolution.",
  "family-saga-generational": "FAMILY SAGA/GENERATIONAL: Deliver accumulated emotional weight across family relationships, inheritance, time, loyalty, and repeated or broken patterns between generations. A single external mystery or policy conflict cannot replace the intergenerational human story. The climax must force a reckoning over the family's defining inherited conflict, changing the legacy carried into the final generation.",
  "conspiracy-artifact-thriller": "CONSPIRACY/ARTIFACT THRILLER: Deliver mounting danger and awe through discoveries that overturn the characters' picture of reality, pursuit, betrayal, and consequential interpretation of clues. Report processing and evidence cataloging are not the suspense payoff. The climax must reveal or use the defining hidden truth in a decisive high-stakes reversal with irreversible consequences.",
  "horror-escalating-dread": "HORROR: Sustained, escalating fear, vulnerability, uncanny or dreadful uncertainty, and encounters that are actually terrifying in the story's specific idiom are mandatory. Horror is NOT satisfied by violent incidents, a secret agency, investigation, or a countdown alone. The climax must confront the full manifestation of the threat at genuine emotional or existential cost; the final image must leave an earned horror-specific aftershock.",
  "romance-hea": "ROMANCE/HEA: Attachment, desire, vulnerability, emotional jeopardy, and relationship transformation are the central dramatic experience. An external victory with an incidental confession is not romance fulfillment. The climax must force a costly, earned relationship decision; the ending must establish the promised happy future together rather than substitute a cliffhanger.",
};

export function arcReaderExperienceDirective(
  template: Pick<ArcTemplateBlob, "name" | "beats">,
): string {
  const normalized = normalizedTemplateName(template.name);
  const genrePromise = BUILTIN_ARC_READER_PROMISES[normalized] ?? (/horror|dread|terror/.test(normalized)
    ? "HORROR: Sustained, escalating fear, vulnerability, and disturbing uncertainty must be caused by the characters' choices and the threat's manifestations. Horror is NOT satisfied by violent incidents, an ominous investigation, institutional surveillance, an impending disaster, or disabling a device at the last minute. The full manifestation and confrontation must actually terrify or devastate, and the final image must leave an earned horror-specific aftershock. Grotesque humor, social satire, and mysteries can coexist with this promise but cannot replace it."
    : /romance|romantic|love-story/.test(normalized)
    ? "ROMANCE: The primary dramatic experience must be attachment, desire, emotional jeopardy, and relationship transformation. The climactic decision and ending must resolve the central relationship at the level promised by this arc; a solved external problem with an incidental romantic conversation is not enough. Honor HEA/HFN only when promised by the authored arc or recipe."
    : /mystery|whodunit|detective/.test(normalized)
    ? "MYSTERY: Sustained curiosity, consequential clues, reversals of interpretation, and an earned revelation must define the experience. The climax must make the central mystery meaningfully different or answer it as promised; merely surviving a pursuit or uncovering a procedural document is not the same payoff."
    : /comedy|comic|farce|satire/.test(normalized)
    ? "COMEDY: Character contradictions, mistakes, absurd escalation, and consequences must create the promised comic experience; the final reversal must pay off the established comic machinery, not merely resolve an external threat with a few jokes."
    : /thriller|suspense/.test(normalized)
    ? "THRILLER/SUSPENSE: Immediate jeopardy, tightening options, consequential reversals, and urgent uncertainty must organize the experience. An investigative procedure alone is not tension; the climactic payoff must arise from the accumulating pressure and difficult choices."
    : /tragedy|tragic/.test(normalized)
    ? "TRAGEDY: Character choices and contradictions must make the irreversible loss or tragic recognition dramatically inevitable in hindsight. An incidental injury or sad epilogue cannot substitute for the decisive tragic reversal."
    : "GENRE-NEUTRAL/OTHER: The template defines dramatic structure, not a genre. Infer the actual genre and reader-facing experience from the AUTHOR'S RECIPE, then fit that genre into the selected beat progression. The climax must fulfill that author-promised genre and resolve the book's defining conflict; structure alone cannot supply it. A structural template must not impose an unrelated genre, conventional plot device, or default resolution.");
  return "SELECTED ARC EXPERIENCE CONTRACT — " + template.name + ": " + genrePromise +
    " Each beat's authored description is also a reader-facing dramatic promise, not simply a section label. Select the book-level question, character-caused escalation, decisive climax, and final consequence to DELIVER this experience before choosing any investigation, institution, operation, or other plot machinery. A different arc on the same recipe must change the defining reader experience and consequential payoff; never change only the chapter labels. The recipe remains authoritative for story facts, tone, explicit guarantees, and accepted prior events.";
}

function fallbackRoleFamily(role: string): string {
  const value = role.toLowerCase().replace(/[’']/g, "");
  if (/exposition|ordinary_world|opening_image|setup|theme_stated/.test(value)) return "setup";
  if (/inciting|catalyst|call_to_adventure|crime|hook/.test(value)) return "incitement";
  if (/first_plot|break_into_two|crossing_threshold|commitment/.test(value)) return "commitment";
  if (/rising|tests_allies|fun_and_games|bad_guys_close_in|investigation|development/.test(value)) return "escalation";
  if (/midpoint|reversal|revelation|false_solution|real_clue|ten/.test(value)) return "reversal";
  if (/crisis|ordeal|all_is_lost|dark_night/.test(value)) return "crisis";
  if (/climax|confrontation|finale|resurrection/.test(value)) return "climax";
  if (/falling_action|road_back|consequence/.test(value)) return "consequence";
  if (/denouement|resolution|return_with_elixir|final_image|ketsu/.test(value)) return "resolution";
  return "escalation";
}

export function arcRoleContract(beat: { role?: string; label?: string; description?: string }, templateName = ""): ArcRoleContract {
  const template = BUILTIN_ROLE_CONTRACTS[normalizedTemplateName(templateName)];
  const role = beat.role ?? "";
  const base = template?.[role] ?? CONTRACTS[fallbackRoleFamily(role)] ?? CONTRACTS.escalation;
  const authoredRequirement = beat.description?.trim() ?? "";
  if (!authoredRequirement) return base;
  return {
    ...base,
    semanticObligations: [
      {
        id: "authored_beat_requirement",
        instruction: `Satisfy the complete authored narrative requirement for this beat: ${authoredRequirement}`,
        requiredFields: ["dramaticEvent", "resultingChange", "terminalState"],
      },
      ...base.semanticObligations,
    ],
  };
}

export const REQUIRED_RESOLUTION_OUTCOME_OBLIGATION: ArcSemanticObligation = {
  id: "required_resolution_outcome",
  instruction: "Determine whether the central dramatic question or commitment has received a definite outcome consistent with the complete authored recipe and preceding story. An attempted action, incidental loss, atmospheric aftermath, or postponed confrontation does not constitute resolution. Definite failure, destruction, abandonment, tragedy, or morally ambiguous consequences are valid when they conclusively answer the relevant dramatic question. Wider mysteries may remain open.",
  requiredFields: ["resultingChange", "terminalState"],
};

/** Keep resolution semantic review local to the independent verifier. */
export function verificationObligationsForBeat(
  beat: { role?: string; label?: string; description?: string },
  templateName: string,
): ArcSemanticObligation[] {
  const contract = arcRoleContract(beat, templateName);
  return contract.requiredFunctions.includes("resolution")
    ? [...contract.semanticObligations, REQUIRED_RESOLUTION_OUTCOME_OBLIGATION]
    : contract.semanticObligations;
}

export function arcRoleContracts(template: Pick<ArcTemplateBlob, "beats" | "name">): Map<string, ArcRoleContract> {
  return new Map(template.beats.map((beat) => [beat.id, arcRoleContract(beat, template.name)]));
}

// Base schema for one generated section. The response schema below wraps this
// per Story Arc beat so minimum coverage is enforced by structured outputs.
const SECTION_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 120 },
    summary: { type: "string", minLength: 1, maxLength: 2000 },
    container: { type: "string", enum: ["beat", "moment", "vignette", "microScene", "scene", "developedScene", "setPiece", "sceneSequence", "shortStory", "chapter", "episode"] },
    pov: { type: "string", enum: ["firstPerson", "secondPerson", "thirdPersonLimited", "thirdPersonOmniscient"] },
    terminalBeat: { type: "string", minLength: 1, maxLength: 500, description: "The concrete closing dramatic action or moment of this section; never a Story Arc ID, beat label, or END." },
    entryState: { type: "string", minLength: 1, maxLength: 1200 },
    dramaticEvent: { type: "string", minLength: 1, maxLength: 2000 },
    resultingChange: { type: "string", minLength: 1, maxLength: 1200 },
    terminalState: { type: "string", minLength: 1, maxLength: 1200 },
    dramaticFunction: { type: "string", enum: DRAMATIC_FUNCTIONS },
    // Optional grounded evidence. The server verifies every quote against the
    // actual Section Contract field; this can never certify itself.
    arcObligationEvidence: { type: "object", additionalProperties: { type: "array", items: { type: "object", properties: { field: { type: "string", enum: ["dramaticEvent", "resultingChange", "terminalState"] }, quote: { type: "string", minLength: 1, maxLength: 1200 } }, required: ["field", "quote"], additionalProperties: false } } },
  },
  required: ["title", "summary", "container", "pov", "terminalBeat", "entryState", "dramaticEvent", "resultingChange", "terminalState", "dramaticFunction"],
  additionalProperties: false,
} as const;

export const NOVEL_LEAF_CONTAINERS = ["scene", "developedScene", "setPiece", "sceneSequence", "chapter"] as const;

// Literary planning is measured in WORDS. These are intended finished-prose
// budgets per section, not API output tokens or a prose-length claim about the
// outline JSON. All novel allocation/length decisions use this table directly.
export const NOVEL_CONTAINER_WORD_TARGETS: Record<typeof NOVEL_LEAF_CONTAINERS[number], number> = {
  scene: 1000,
  developedScene: 1750,
  setPiece: 2700,
  sceneSequence: 3850,
  chapter: 4200,
};
export const NOVEL_FIRST_PASS_WORD_GOAL = 121000; // Buffer for one discarded replay; nominal cap stays 125k.
export const NOVEL_MIXED_SECTION_ESTIMATE_WORDS = 2700;

/** Interleave a beat's planned containers rather than grouping similar
 * sizes together. Counts and slot names remain deterministic on replay. */
export function plannedNovelContainerSlots(counts: NovelContainerCounts, reserveClimaxSetPiece = false, requiredFunctionsAfterClimax = 0): Array<typeof NOVEL_LEAF_CONTAINERS[number]> {
  const total = NOVEL_LEAF_CONTAINERS.reduce((sum, type) => sum + counts[type], 0);
  const used = Object.fromEntries(NOVEL_LEAF_CONTAINERS.map((type) => [type, 0])) as NovelContainerCounts;
  const slots: Array<typeof NOVEL_LEAF_CONTAINERS[number]> = [];
  for (let i = 0; i < total; i++) {
    const choices = NOVEL_LEAF_CONTAINERS.filter((type) => used[type] < counts[type]);
    const chosen = choices.reduce((best, type) =>
      (i + 1) * counts[type] / total - used[type] >
        (i + 1) * counts[best] / total - used[best] ? type : best);
    slots.push(chosen);
    used[chosen]++;
  }
  // Keep the climactic set-piece in the named climax slot, even if the beat
  // reserves an additional resolution/aftermath slot after its climax.
  const climaxSlot = slots.length - requiredFunctionsAfterClimax - 1;
  if (reserveClimaxSetPiece && counts.setPiece > 0 && climaxSlot >= 0 && slots[climaxSlot] !== "setPiece") {
    const setPieceIndex = slots.lastIndexOf("setPiece");
    [slots[setPieceIndex], slots[climaxSlot]] = [slots[climaxSlot], slots[setPieceIndex]];
  }
  return slots;
}
function plannedNovelSlotKey(index: number): string {
  return `section_${String(index + 1).padStart(3, "0")}`;
}

/** The one canonical order shared by the provider schema and response flattening.
 * Accepted sections remove only satisfied functions, never reorder the rest. */
export function outstandingRequiredFunctionsByBeat(
  beats: Array<{ id: string; role?: string; label?: string; description?: string }>,
  templateName: string,
  existingSections: Array<{ storyArcBeatID?: string; dramaticFunction?: DramaticFunction }> = [],
): Map<string, DramaticFunction[]> {
  return new Map(beats.map((beat) => [
    beat.id,
    arcRoleContract(beat, templateName).requiredFunctions.filter((required) =>
      !existingSections.some((section) =>
        section.storyArcBeatID === beat.id && section.dramaticFunction === required
      )
    ),
  ]));
}

export function buildSuggestionResponseSchema(
  beats: Array<{ id: string; role?: string; label?: string; description?: string }>,
  allocation: Map<string, Allocation>,
  obligations: RecipeObligation[] = [],
  templateName = "",
  requestedFormat: StoryMaterialFormat = "other",
  existingSections: Array<{ storyArcBeatID?: string; dramaticFunction?: DramaticFunction }> = [],
) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const requiredFunctionOrderByBeat = outstandingRequiredFunctionsByBeat(beats, templateName, existingSections);
  const allowedContainers = requestedFormat === "novel" ? [...NOVEL_LEAF_CONTAINERS] : SECTION_SCHEMA.properties.container.enum;
  const sectionSchema = obligations.length > 0
    ? {
      ...SECTION_SCHEMA,
      properties: {
        ...SECTION_SCHEMA.properties,
        container: { type: "string", enum: allowedContainers },
        recipeRequirementIDs: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string", enum: obligations.map((obligation) => obligation.id) },
        },
      },
      required: [...SECTION_SCHEMA.required, "recipeRequirementIDs"],
    }
    : { ...SECTION_SCHEMA, properties: { ...SECTION_SCHEMA.properties, container: { type: "string", enum: allowedContainers } } };
  for (const beat of beats) {
    const minimum = allocation.get(beat.id)?.minSections ?? 0;
    const contract = arcRoleContract(beat, templateName);
    const beatSectionSchema = {
      ...sectionSchema,
      properties: {
        ...sectionSchema.properties,
        dramaticFunction: { type: "string", enum: contract.allowedFunctions },
        ...(contract.semanticObligations.length > 0 ? {
          arcObligationEvidence: {
            type: "object",
            properties: Object.fromEntries(contract.semanticObligations.map((obligation) => [obligation.id, { type: "array", items: { type: "object", properties: { field: { type: "string", enum: ["dramaticEvent", "resultingChange", "terminalState"] }, quote: { type: "string", minLength: 1, maxLength: 1200 } }, required: ["field", "quote"], additionalProperties: false } }])),
            required: contract.semanticObligations.map((obligation) => obligation.id),
            additionalProperties: false,
          },
        } : {}),
      },
      required: contract.semanticObligations.length > 0
        ? [...sectionSchema.required, "arcObligationEvidence"]
        : sectionSchema.required,
    };
    const ownedSections = allocation.get(beat.id)?.plannedSections;
    if (ownedSections) {
      // Allocation owns plot, identity, beat, container, and budget. The
      // provider receives only the expansion surface and a stable join key.
      const expansionProperties: Record<string, unknown> = {
        sectionID: { type: "string", enum: ownedSections.map((section) => section.sectionID) },
        title: SECTION_SCHEMA.properties.title,
        expandedSummary: { type: "string", minLength: 1, maxLength: 6000 },
        pov: SECTION_SCHEMA.properties.pov,
        terminalBeat: SECTION_SCHEMA.properties.terminalBeat,
        entryState: SECTION_SCHEMA.properties.entryState,
        terminalState: SECTION_SCHEMA.properties.terminalState,
        ...(obligations.length > 0 ? {
          recipeRequirementIDs: {
            type: "array", minItems: 0, maxItems: 50,
            items: { type: "string", enum: obligations.map((obligation) => obligation.id) },
          },
        } : {}),
      };
      properties[beat.id] = {
        type: "array",
        minItems: ownedSections.length,
        maxItems: ownedSections.length,
        items: {
          type: "object",
          properties: expansionProperties,
          required: Object.keys(expansionProperties),
          additionalProperties: false,
        },
      };
      required.push(beat.id);
      continue;
    }
    const planned = requestedFormat === "novel" ? allocation.get(beat.id)?.containerCounts : undefined;
    // For planned novels the server, not the model, owns each section's
    // container size. Omit model-chosen containers instead of disguising
    // mismatches by silently overwriting them after parsing.
    const providerSectionSchema = {
      ...beatSectionSchema,
      properties: Object.fromEntries(Object.entries(beatSectionSchema.properties).filter(([key]) =>
        (contract.semanticObligations.length > 0 || key !== "arcObligationEvidence") &&
        (!planned || key !== "container")
      )),
      required: beatSectionSchema.required.filter((key) => !planned || key !== "container"),
    };
    if (planned) {
      // Reserve only outstanding required functions as typed, named sections.
      // All other sections share one compact array schema. The required
      // sections fill the last container slots in the canonical order.
      const outstanding = requiredFunctionOrderByBeat.get(beat.id) ?? [];
      if (outstanding.length > minimum) {
        throw new Error(`beat ${beat.id} has ${minimum} allocated sections but ${outstanding.length} outstanding required dramatic functions`);
      }
      const ordinaryCount = minimum - outstanding.length;
      // The required one-time dramatic function belongs only in its reserved
      // slot; ordinary sections may set it up but must not claim it.
      const ordinaryFunctions = contract.allowedFunctions.filter((fn) => !outstanding.includes(fn));
      const ordinarySectionSchema = ordinaryFunctions.length > 0
        ? { ...providerSectionSchema, properties: {
          ...providerSectionSchema.properties,
          dramaticFunction: { type: "string", enum: ordinaryFunctions },
        } }
        : providerSectionSchema; // Retain compatibility for custom single-function arcs.
      properties[beat.id] = outstanding.length === 0
        ? { type: "array", minItems: minimum, maxItems: minimum, items: providerSectionSchema }
        : {
          type: "object",
          properties: {
            sections: {
              type: "array",
              minItems: ordinaryCount,
              maxItems: ordinaryCount,
              items: ordinarySectionSchema,
            },
            required: {
              type: "object",
              properties: Object.fromEntries(outstanding.map((required) => [required, {
                ...providerSectionSchema,
                properties: {
                  ...providerSectionSchema.properties,
                  dramaticFunction: { type: "string", enum: [required] },
                },
              }])),
              required: outstanding,
              additionalProperties: false,
            },
          },
          required: ["sections", "required"],
          additionalProperties: false,
        };
    } else {
      // Legacy persisted allocations and non-novel formats use their original
      // array schema without changing recovery, billing or acceptance.
      properties[beat.id] = {
        type: "array",
        minItems: minimum,
        maxItems: requestedFormat === "novel" ? minimum : MAX_PLANNED_SECTIONS,
        items: providerSectionSchema,
      };
    }
    required.push(beat.id);
  }
  return {
    type: "object",
    properties: { beats: { type: "object", properties, required, additionalProperties: false } },
    required: ["beats"],
    additionalProperties: false,
  };
}

export type SectionExpansion = {
  sectionID?: string;
  title?: string;
  expandedSummary?: string;
  summary?: string;
  pov?: string;
  terminalBeat?: string;
  entryState?: string;
  terminalState?: string;
  recipeRequirementIDs?: string[];
};

/** Join provider expansions to the persisted allocation without allowing the
 * expansion response to mutate allocation-owned story structure. */
export function assembleExpandedSections(
  parsed: unknown,
  beats: Array<{ id: string }>,
  allocation: Map<string, Allocation>,
): { suggestions: Suggestion[]; warnings: string[] } {
  const warnings: string[] = [];
  const beatObject = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { beats?: unknown }).beats
    : null;
  const suggestions: Suggestion[] = [];
  let position = 0;
  for (const beat of beats) {
    const owned = allocation.get(beat.id)?.plannedSections;
    if (!owned) continue;
    const raw = beatObject && typeof beatObject === "object"
      ? (beatObject as Record<string, unknown>)[beat.id]
      : undefined;
    const expansions = Array.isArray(raw) ? raw : [];
    const byID = new Map<string, SectionExpansion>();
    for (const candidate of expansions) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        warnings.push(`${beat.id}: malformed expansion ignored`);
        continue;
      }
      const expansion = candidate as SectionExpansion;
      const id = typeof expansion.sectionID === "string" ? expansion.sectionID : "";
      if (!id || !owned.some((section) => section.sectionID === id)) {
        warnings.push(`${beat.id}: unknown expansion sectionID ignored`);
        continue;
      }
      if (byID.has(id)) {
        warnings.push(`${beat.id}: duplicate expansion ${id} ignored`);
        continue;
      }
      byID.set(id, expansion);
    }
    for (const section of owned) {
      const expansion = byID.get(section.sectionID);
      if (!expansion) warnings.push(`${section.sectionID}: missing expansion preserved from allocation`);
      const expandedSummary = typeof expansion?.expandedSummary === "string" && expansion.expandedSummary.trim()
        ? expansion.expandedSummary.trim()
        : section.coreSummary;
      const title = typeof expansion?.title === "string" && expansion.title.trim()
        ? expansion.title.trim().slice(0, 200)
        : section.coreSummary.slice(0, 120);
      suggestions.push({
        sectionID: section.sectionID,
        position: position++,
        title,
        summary: expandedSummary,
        coreSummary: section.coreSummary,
        expandedSummary,
        container: section.container,
        pov: typeof expansion?.pov === "string" && ALLOWED_POVS.has(expansion.pov) ? expansion.pov : "thirdPersonLimited",
        terminalBeat: typeof expansion?.terminalBeat === "string" && expansion.terminalBeat.trim() ? expansion.terminalBeat.trim() : section.event,
        entryState: typeof expansion?.entryState === "string" && expansion.entryState.trim() ? expansion.entryState.trim() : section.coreSummary,
        dramaticEvent: section.event,
        resultingChange: section.resultingChange,
        terminalState: typeof expansion?.terminalState === "string" && expansion.terminalState.trim() ? expansion.terminalState.trim() : section.resultingChange,
        ...(DRAMATIC_FUNCTIONS.includes(section.dramaticFunction as DramaticFunction)
          ? { dramaticFunction: section.dramaticFunction as DramaticFunction } : {}),
        plannedWordRange: { minWords: section.allocatedWordBudget, maxWords: section.allocatedWordBudget, targetWords: section.allocatedWordBudget },
        allocatedWordBudget: section.allocatedWordBudget,
        storyArcBeatID: section.storyArcBeatID,
        ...(Array.isArray(expansion?.recipeRequirementIDs) ? { recipeRequirementIDs: expansion.recipeRequirementIDs } : {}),
      });
    }
  }
  return { suggestions, warnings };
}

/** Convert the structured per-beat response into the app-facing flat payload.
 * The server, not the model, owns Story Arc identity and canonical ordering. */
export function flattenSuggestionResponse(
  parsed: unknown,
  beats: Array<{ id: string }>,
  allocation?: Map<string, Allocation>,
  requiredFunctionOrderByBeat?: Map<string, DramaticFunction[]>,
): { suggestions: Suggestion[] } {
  if (!parsed || typeof parsed !== "object") throw new Error("response missing beats object");
  const beatObject = (parsed as { beats?: unknown }).beats;
  if (!beatObject || typeof beatObject !== "object") throw new Error("response missing beats object");
  if (allocation && Array.from(allocation.values()).some((plan) => plan.plannedSections)) {
    return assembleExpandedSections(parsed, beats, allocation);
  }
  const suggestions: Suggestion[] = [];
  for (const beat of beats) {
    const rawSections = (beatObject as Record<string, unknown>)[beat.id];
    // Reserved required-function slots appear after ordinary sections.
    // Legacy named-slot checkpoints remain readable.
    const reservedShape = rawSections && typeof rawSections === "object" &&
      !Array.isArray(rawSections) &&
      Array.isArray((rawSections as Record<string, unknown>).sections) &&
      (rawSections as Record<string, unknown>).required;
    const required = reservedShape ? (rawSections as { required: Record<string, unknown> }).required : null;
    const reservedEntries = required && typeof required === "object" && !Array.isArray(required)
      ? Object.entries(required)
      : null;
    if (reservedShape && !reservedEntries) throw new Error(`beat ${beat.id} has invalid required dramatic slots`);
    // Only the schema's outstanding function order is authoritative; JSON
    // object key order can differ and would change allocated container sizes.
    const requiredOrder = requiredFunctionOrderByBeat?.get(beat.id);
    if (reservedEntries && (!requiredOrder ||
      reservedEntries.length !== requiredOrder.length ||
      reservedEntries.some(([fn]) => !requiredOrder.some((planned) => planned === fn)))) {
      throw new Error(`beat ${beat.id} required dramatic slots differ from the planned functions`);
    }
    const sections = Array.isArray(rawSections)
      ? rawSections
      : reservedEntries
      ? [...(rawSections as { sections: unknown[] }).sections, ...requiredOrder!.map((fn) => {
        const raw = required![fn];
        if (!raw || typeof raw !== "object" || (raw as { dramaticFunction?: unknown }).dramaticFunction !== fn) {
          throw new Error(`beat ${beat.id} required dramatic slot ${fn} is not satisfied`);
        }
        return raw;
      })]
      : rawSections && typeof rawSections === "object"
      ? Object.entries(rawSections as Record<string, unknown>)
        .filter(([slot]) => /^section_\d{3}$/.test(slot))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => value)
      : null;
    if (!sections) throw new Error(`response missing beat ${beat.id}`);
    const plannedContainers = allocation?.get(beat.id)?.containerCounts
      ? plannedNovelContainerSlots(allocation.get(beat.id)!.containerCounts!,
        requiredFunctionOrderByBeat?.get(beat.id)?.includes("climax") ?? false,
        Math.max(0, (requiredFunctionOrderByBeat?.get(beat.id)?.length ?? 0) -
          (requiredFunctionOrderByBeat?.get(beat.id)?.indexOf("climax") ?? -1) - 1))
      : null;
    if (plannedContainers && sections.length !== plannedContainers.length) {
      throw new Error(`beat ${beat.id} returned ${sections.length} sections but allocation requires ${plannedContainers.length}`);
    }
    for (const [index, raw] of sections.entries()) {
      if (!raw || typeof raw !== "object") throw new Error(`beat ${beat.id} contains an invalid section`);
      // Old responses can still declare a container; never conceal a mismatch.
      // New strict provider schemas omit this field altogether.
      if (plannedContainers && "container" in raw &&
        (raw as { container: unknown }).container !== plannedContainers[index]) {
        throw new Error(`beat ${beat.id} section ${index + 1} declared a container that disagrees with the allocated ${plannedContainers[index]} slot`);
      }
      const { storyArcBeatID: _ignored, ...section } = raw as Partial<Suggestion>;
      suggestions.push({
        ...(section as Omit<Suggestion, "storyArcBeatID">),
        ...(plannedContainers ? { container: plannedContainers[index] } : {}),
        storyArcBeatID: beat.id,
      });
    }
  }
  return { suggestions };
}

// Literary planning ranges, deliberately separate from generate-story's provider
// hard caps. These are only used to estimate whether a novel plan has enough
// distinct dramatic material; they are never sent as completion ceilings.
const CONTAINER_EXPECTED_RANGES: Record<string, [number, number]> = {
  beat: [75, 250], moment: [200, 500], vignette: [300, 900],
  microScene: [400, 900], scene: [800, 1800], developedScene: [1500, 3000],
  setPiece: [2000, 5000], sceneSequence: [3000, 7000], shortStory: [2500, 8000],
  chapter: [3000, 8000], episode: [5000, 15000],
};
export const NOVEL_TARGET_WORDS: [number, number] = [115000, 125000];
export const NOVEL_PREFERRED_MIN_WORDS = 115000;
export const NOVEL_MAX_WORDS = 125000;
// Keep the nominal planning ceiling at 125,000 words, but allow a bounded
// final projection grace range for unavoidable midpoint estimation drift.
export const NOVEL_MAX_GRACE_WORDS = 5000;
export const NOVEL_ACCEPTED_MAX_WORDS = NOVEL_MAX_WORDS + NOVEL_MAX_GRACE_WORDS;
const TOKENS_PER_WORD = 1.3;

function integratedTargetWords(format: StoryMaterialFormat): number {
  if (format === "novel") return NOVEL_PREFERRED_MIN_WORDS;
  const range = format === "shortStory"
    ? CONTAINER_EXPECTED_RANGES.shortStory
    : CONTAINER_EXPECTED_RANGES.scene;
  return Math.round((range[0] + range[1]) / 2);
}
// A 2% under-target projection is acceptable for completion. Keep the
// 115,000-word planning goal and the 125,000-word nominal maximum; the bounded
// accepted grace ceiling is defined separately below.
export const NOVEL_LENGTH_TOLERANCE = 0.02;
export const NOVEL_EXPANSION_MIN_WORDS = Math.ceil(NOVEL_PREFERRED_MIN_WORDS * (1 - NOVEL_LENGTH_TOLERANCE));
const NOVEL_MIN_PROJECTED_TOKENS = NOVEL_PREFERRED_MIN_WORDS * TOKENS_PER_WORD;
const NOVEL_MAX_PROJECTED_TOKENS = NOVEL_MAX_WORDS * TOKENS_PER_WORD;
const NOVEL_ACCEPTED_MAX_PROJECTED_TOKENS = NOVEL_ACCEPTED_MAX_WORDS * TOKENS_PER_WORD;
const MAX_PLANNED_SECTIONS = 200;
export const MAX_EXPANSION_ROUNDS = 3;

const ALLOWED_CONTAINERS = new Set([
  "beat",
  "moment",
  "vignette",
  "microScene",
  "scene",
  "developedScene",
  "setPiece",
  "sceneSequence",
  "shortStory",
  "chapter",
  "episode",
]);

const ALLOWED_POVS = new Set([
  "firstPerson",
  "secondPerson",
  "thirdPersonLimited",
  "thirdPersonOmniscient",
]);

const RATE_LIMIT_PER_MINUTE = 5;
const RATE_LIMIT_PER_HOUR = 30;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const CANONICAL_RECIPE_SCHEMA = "cathedralos.story_packet";

/** The subset of the canonical PromptPackExportPayload validated or addressed
 * directly here. The complete object is forwarded unchanged to both LLM calls.
 */
interface CanonicalRecipeEnvelope {
  schema: string;
  version: number;
  project: { id: string; summary?: string; readingLevel?: string; contentRating?: string; intimacyRating?: string; audienceNotes?: string };
  setting: { included: boolean };
  selectedCharacters: unknown[];
  selectedStorySpark: unknown | null;
  selectedAftertaste: unknown | null;
  selectedRelationships: unknown[];
  storyNonNegotiables?: unknown[];
  creativeDirection?: Record<string, string>;
  selectedThemeQuestions: unknown[];
  selectedMotifs: unknown[];
  promptPack: {
    id: string;
    name: string;
    includeProjectSetting?: boolean;
    notes?: string;
    instructionBias?: string;
  };
}

type StoryArcRelationshipFocus = "none" | "supporting" | "primary";
type IntimacyMilestoneRating = "romantic" | "fade_to_black" | "open_door" | "explicit";

interface ArcTemplateBlob {
  id: string;
  name: string;
  description?: string;
  beats: Array<
    { id: string; role: string; label: string; description?: string }
  >;
  /** Optional for old callers; absence conservatively means no romance obligation. */
  relationshipFocus?: StoryArcRelationshipFocus;
  /** Authoritative template roles where a whole-arc intimacy milestone may occur. */
  intimacyMilestoneRoles?: string[];
}

interface OutlineFromRecipeRequest {
  recipe: CanonicalRecipeEnvelope;
  arcTemplate: ArcTemplateBlob;
  hint?: string;
  existingSections?: ExistingSectionBlob[]; // iOS-side outline state at request time
  storyMaterialEnrichment?: StoryMaterialEnrichment; // candidate reuse from a prior planning pass
  requestedFormat?: StoryMaterialFormat;
  /** Explicit MVP model selection; persisted in request_json for resume. */
  modelID?: string;
  /** Optional GPT-6-family reasoning level selected in the iOS picker. */
  reasoningEffort?: "low" | "medium" | "high";
  outline_id?: string;
  // PR 4: canonical planning identity. Server-validated pre-billable so a
  // stale Outline reference (delete + restore, sync race) cannot survive
  // into a paid LLM call.
  project_lineage_id?: string;
  /** Additive fresh-run preflight. The synced project StoryArc ID, not the template ID. */
  story_arc_id?: string;
  idempotencyKey?: string;
  /** Non-billable planning estimate request; never creates a durable run. */
  estimate_only?: boolean;
  /** Experimental isolated path; omitted means the unchanged legacy planner. */
  planningPath?: string;
}

export interface OutlinePlanningEstimate {
  estimatedCredits: number;
  lowerBoundCredits: number;
  upperBoundCredits: number;
  availableCredits: number;
  projectedBalance: number;
  allowed: boolean;
  model: string;
  expectedStages: number;
}

export interface IntegratedStageExecutionConfig {
  model: GenerationModel;
  serviceTier?: "default" | "fast";
  billingModel: GenerationModel;
  outputLimit: number;
}

/** One effective stage policy shared by estimation and live dispatch. */
export function integratedStageExecutionConfig(model: GenerationModel): IntegratedStageExecutionConfig {
  const serviceTier = model.provider !== "xai" && model.provider_model === "gpt-6-luna" ? "fast" as const : undefined;
  return {
    model,
    serviceTier,
    billingModel: serviceTier === "fast"
      ? { ...model, billing_multiplier: model.billing_multiplier * 2 }
      : model,
    outputLimit: model.provider_model === INTEGRATED_EXTRACTION_PROVIDER_MODEL
      ? INTEGRATED_EXTRACTION_OUTPUT_BUDGET
      : outlineOutputTokenBudget(model),
  };
}

/**
 * Project the complete outline pipeline without calling an LLM or reserving
 * credits. The range is deliberately labelled as an estimate: enrichment,
 * allocation, first-pass suggestions, and variable expansion calls are all
 * priced with the canonical GenerationModel snapshot and the same token
 * accounting used by the billable runner.
 */
export function estimateOutlinePlanningCost(
  request: OutlineFromRecipeRequest,
  model: GenerationModel,
  entitlement: UserEntitlement,
  extractionModel?: GenerationModel,
  holistic = false,
  delegated?: DelegatedModels,
): OutlinePlanningEstimate {
  const inputTokens = Math.max(1_500, estimateTokensFromMessages([
    { content: JSON.stringify(request.recipe) },
    { content: JSON.stringify(request.arcTemplate) },
    { content: JSON.stringify(request.existingSections ?? []) },
  ]));
  const stage = (stageModel: GenerationModel, input: number, output: number) => computeMaxChargeCredits({
    uncachedInputTokens: input,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: output,
    toolCostUsd: 0,
  }, snapshotPricing(stageModel));
  if (delegated && request.planningPath !== INTEGRATED_BLUEPRINT_PATH) {
    if (delegated.metadata.id === FOUR_STAGE_PACKAGING_MODEL) {
      const creativeOutput = fourStageCreativeBudget(delegated.creative);
      const creativePrompt = buildFourStageCreativePrompt(request, creativeOutput);
      const creativeInput = estimateTokensFromMessages([{ content: creativePrompt.system }, { content: creativePrompt.user }]);
      const allocationOutput = cappedDelegatedBudget(delegated.development, 12_000);
      const packagingOutput = cappedDelegatedBudget(delegated.metadata, 16_000);
      const creativeBilling = integratedStageExecutionConfig(delegated.creative).billingModel;
      const lunaBilling = integratedStageExecutionConfig(delegated.development).billingModel;
      // A projection, not a reservation: account for the complete creative ledger
      // and locked context used by allocation and packaging. New runs stop at packaging.
      // Allow one optional creative continuation in the affordability
      // projection; only actual dispatched/settled usage is charged.
      const continuationPrompt = buildFourStageCreativeContinuationPrompt(request, creativeOutput, { completed: "", unfinished: "" });
      const continuationInput = estimateTokensFromMessages([{ content: continuationPrompt.system }, { content: continuationPrompt.user }]);
      const creativeInventoryUpper = creativeOutput * 2;
      const refinementPrompt = buildFourStageCreativeRefinementPrompt(request, "");
      const refinementInput = estimateTokensFromMessages([{ content: refinementPrompt.system }, { content: refinementPrompt.user }]);
      // Refinement receives the entire initial ledger, including a possible continuation.
      const costs = (upper: boolean) => stage(creativeBilling, creativeInput, upper ? creativeOutput : 0)
        + (upper ? stage(creativeBilling, continuationInput + creativeOutput, creativeOutput) : 0)
        + stage(creativeBilling, refinementInput + (upper ? creativeInventoryUpper : 0), upper ? creativeOutput : 0)
        + stage(lunaBilling, inputTokens + (upper ? creativeInventoryUpper : 0), upper ? allocationOutput : 0)
        + stage(integratedStageExecutionConfig(delegated.metadata).billingModel, inputTokens + (upper ? allocationOutput : 0), upper ? packagingOutput : 0);
      const lowerBoundCredits = costs(false), upperBoundCredits = costs(true), available = availableCredits(entitlement);
      return { estimatedCredits: upperBoundCredits, lowerBoundCredits, upperBoundCredits,
        availableCredits: available, projectedBalance: available - upperBoundCredits, allowed: available >= upperBoundCredits,
        model: [delegated.creative.id, delegated.creative.id, delegated.development.id, delegated.metadata.id].join("+"), expectedStages: 4 };
    }
    const creativeOutput = delegatedCreativeOutputBudget(delegated.creative);
    const developmentOutput = delegatedDevelopmentOutputBudget(delegated.development);
    const technicalOutput = delegatedMetadataOutputBudget(delegated.metadata);
    const creativePrompt = buildHolisticOutlinePrompt(request, delegated.creative, creativeOutput);
    const creativeInput = estimateTokensFromMessages([{ content: creativePrompt.system }, { content: creativePrompt.user }]);
    const developmentPrompt = buildDelegatedDevelopmentPrompt(request, "[creative treatment]");
    const developmentInput = estimateTokensFromMessages([{ content: developmentPrompt.system }, { content: developmentPrompt.user }]);
    const technicalPrompt = buildOutlineStructurePrompt(request, "[creative treatment]", "[developed treatment]", technicalOutput);
    const technicalInput = estimateTokensFromMessages([{ content: technicalPrompt.system }, { content: technicalPrompt.user }]);
    const models = [delegated.creative, delegated.development, delegated.metadata];
    const inputs = [creativeInput, developmentInput, technicalInput];
    const outputs = [creativeOutput, developmentOutput, technicalOutput];
    const costs = (withOutput: boolean) => models.reduce((sum, m, i) =>
      sum + stage(integratedStageExecutionConfig(m).billingModel, inputs[i], withOutput ? outputs[i] : 0), 0);
    const lowerBoundCredits = costs(false), upperBoundCredits = costs(true), available = availableCredits(entitlement);
    return { estimatedCredits: upperBoundCredits, lowerBoundCredits, upperBoundCredits,
      availableCredits: available, projectedBalance: available - upperBoundCredits, allowed: available >= upperBoundCredits,
      model: models.map((m) => m.id).join("+"), expectedStages: 3 };
  }
  if (holistic && request.planningPath !== INTEGRATED_BLUEPRINT_PATH) {
    const prompt = buildHolisticOutlinePrompt(request, model);
    const execution = integratedStageExecutionConfig(model);
    const input = estimateTokensFromMessages([{ content: prompt.system }, { content: prompt.user }]);
    const lowerBoundCredits = stage(execution.billingModel, input, 0);
    const upperBoundCredits = stage(execution.billingModel, input, outlineOutputTokenBudget(model));
    const available = availableCredits(entitlement);
    return { estimatedCredits: upperBoundCredits, lowerBoundCredits, upperBoundCredits,
      availableCredits: available, projectedBalance: available - upperBoundCredits,
      allowed: available >= upperBoundCredits, model: model.id, expectedStages: 1 };
  }
  if (request.planningPath === INTEGRATED_BLUEPRINT_PATH) {
    const creative = integratedStageExecutionConfig(model);
    const extraction = integratedStageExecutionConfig(extractionModel ?? model);
    const creativeOutput = creative.outputLimit;
    const estimatedCreativeCharacters = Math.max(
      creativeOutput * 4,
      JSON.stringify({ recipe: request.recipe, arc: request.arcTemplate, existingSections: request.existingSections ?? [] }).length,
    );
    const measuredSourceTokens = Math.ceil(estimatedCreativeCharacters / 4);
    const extractionInput = inputTokens + measuredSourceTokens;
    const extractionOutput = extraction.outputLimit;
    // Before the artifact exists this is an estimate, not a promise. Include
    // one possible bounded creative continuation, global extraction, source
    // batches, and technical subdivisions driven by the measured serialized
    // source size. Runtime may still add work if the provider truncates.
    const expectedExtractionBatches = estimatedCreativeCharacters > INTEGRATED_SINGLE_PASS_MAX_REQUEST_BYTES
      ? Math.max(1, Math.ceil(estimatedCreativeCharacters / 12_000))
      : 1;
    const extractionStages = expectedExtractionBatches > 1 ? expectedExtractionBatches + 1 : 1;
    const lowerBoundCredits = stage(creative.billingModel, inputTokens, 0) + stage(extraction.billingModel, extractionInput, 0) * extractionStages;
    const upperBoundCredits = stage(creative.billingModel, inputTokens, creativeOutput) * 2 + stage(extraction.billingModel, extractionInput, extractionOutput) * extractionStages;
    const available = availableCredits(entitlement);
    return {
      estimatedCredits: upperBoundCredits,
      lowerBoundCredits,
      upperBoundCredits,
      availableCredits: available,
      projectedBalance: available - upperBoundCredits,
      allowed: available >= upperBoundCredits,
      model: `${creative.model.id}+${extraction.model.id}`,
      expectedStages: 2 + extractionStages,
    };
  }
  const baseStages = [
    stage(model, inputTokens, 12_000), // story-material enrichment
    stage(model, inputTokens, causalArchitectureOutputTokenBudget(request.arcTemplate.beats.length)),
    stage(model, inputTokens, allocationOutputTokenBudget(request, model)), // expanded section allocation
    stage(model, inputTokens, outlineOutputTokenBudget(model)), // first-pass suggestions
  ];
  const lowerBoundCredits = baseStages.reduce((sum, value) => sum + value, 0);
  const upperBoundCredits = baseStages.reduce((sum, value) => sum + value, 0);
  const available = availableCredits(entitlement);
  return {
    estimatedCredits: upperBoundCredits,
    lowerBoundCredits,
    upperBoundCredits,
    availableCredits: available,
    projectedBalance: available - upperBoundCredits,
    allowed: available >= upperBoundCredits,
    model: model.id,
    expectedStages: 4,
  };
}

interface ExistingSectionBlob {
  title?: string;
  summary?: string;
  container?: string;
  pov?: string;
  terminalBeat?: string;
  storyArcBeatID?: string; // null for manual/free-form sections
  recipeRequirementIDs?: string[]; // server-assigned obligations already covered
  targetWords?: number | null;
}

export type StoryMaterialSource = "recipe" | "planner";
export type StoryMaterialFormat = "novel" | "shortStory" | "other";

interface StoryMaterialProvenance {
  sourceRecipeHash: string;
  sourceRecipeVersion: number;
  sourcePromptPackID: string;
  sourcePromptPackName: string;
}

export interface StoryMaterialItem {
  id: string;
  source: StoryMaterialSource;
  sourceReference: string | null;
  label: string;
  description: string;
}

export interface StoryMaterialEnrichment {
  schema: "cathedralos.story_material_enrichment";
  version: 2;
  format: StoryMaterialFormat;
  sourceRecipeHash: string;
  sourceRecipeVersion: number;
  sourcePromptPackID: string;
  sourcePromptPackName: string;
  rationale: string;
  /** Independent, exact-quote-backed commitments extracted from the author's summary. */
  premiseComponents?: PremiseComponent[]; // absent in already-paid legacy checkpoints
  characters: StoryMaterialItem[];
  antagonisticForces: StoryMaterialItem[];
  locations: StoryMaterialItem[];
  institutionsAndGroups: StoryMaterialItem[];
  conflictSources: StoryMaterialItem[];
  escalationLadder: StoryMaterialItem[];
  reversals: StoryMaterialItem[];
  consequences: StoryMaterialItem[];
  relationships: StoryMaterialItem[];
  discoveries: StoryMaterialItem[];
  unresolvedQuestions: StoryMaterialItem[];
  thematicPressures: StoryMaterialItem[];
}

export const STORY_MATERIAL_CATEGORIES = [
  "characters", "antagonisticForces", "locations", "institutionsAndGroups",
  "conflictSources", "escalationLadder", "reversals", "consequences",
  "relationships", "discoveries", "unresolvedQuestions", "thematicPressures",
] as const;

const STORY_MATERIAL_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 120 },
    source: { type: "string", enum: ["recipe", "planner"] },
    sourceReference: { type: ["string", "null"], maxLength: 500 },
    label: { type: "string", minLength: 1, maxLength: 160 },
    description: { type: "string", minLength: 1, maxLength: 2000 },
  },
  required: ["id", "source", "sourceReference", "label", "description"],
  additionalProperties: false,
} as const;

const PREMISE_COMPONENT_SCHEMA = {
  type: "object",
  properties: {
    sourceQuote: { type: "string", minLength: 3, maxLength: 550 },
    requirement: { type: "string", minLength: 5, maxLength: 650 },
  },
  required: ["sourceQuote", "requirement"],
  additionalProperties: false,
} as const;

export const STORY_MATERIAL_ENRICHMENT_SCHEMA = {
  type: "object",
  properties: {
    schema: { type: "string", enum: ["cathedralos.story_material_enrichment"] },
    version: { type: "integer", enum: [2] },
    format: { type: "string", enum: ["novel", "shortStory", "other"] },
    // Server-owned provenance is attached after the model response. It is
    // intentionally absent from this strict provider schema; OpenAI requires
    // every declared property to appear in `required`.
    rationale: { type: "string", minLength: 1, maxLength: 2000 },
    premiseComponents: { type: "array", maxItems: 16, items: PREMISE_COMPONENT_SCHEMA },
    ...Object.fromEntries(STORY_MATERIAL_CATEGORIES.map((category) => [category, { type: "array", maxItems: 50, items: STORY_MATERIAL_ITEM_SCHEMA }])),
  },
  required: ["schema", "version", "format", "rationale", "premiseComponents", ...STORY_MATERIAL_CATEGORIES],
  additionalProperties: false,
} as const;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export async function recipeProvenance(recipe: CanonicalRecipeEnvelope): Promise<StoryMaterialProvenance> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableJson(recipe)));
  const sourceRecipeHash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { sourceRecipeHash, sourceRecipeVersion: recipe.version, sourcePromptPackID: recipe.promptPack.id, sourcePromptPackName: recipe.promptPack.name };
}

function recipeMaterialHandles(recipe: CanonicalRecipeEnvelope): Map<string, string> {
  // PR8: this is the single authority for canonical recipe-backed references.
  // It must handle sparse / partially-populated recipes defensively so that
  // repairStoryMaterialFromRecipe can call it on any input without crashing.
  // Production callers (validateRequest → outline-from-recipe POST handler)
  // already enforce the full canonical schema; this guard covers the
  // repair path which receives legacy / partial / blank recipes.
  const handles = new Map<string, string>();
  if (recipe?.project && typeof recipe.project.summary === "string" && recipe.project.summary.trim()) {
    handles.set("project.summary", recipe.project.summary);
  }
  const add = (prefix: string, values: unknown[], fallback: string) => {
    if (!Array.isArray(values)) return;
    values.forEach((value, index) => {
      if (!value || typeof value !== "object") return;
      const row = value as Record<string, unknown>;
      const id = typeof row.id === "string" && row.id.trim() ? row.id : `${fallback}-${index + 1}`;
      const handle = `${prefix}:${id}`;
      handles.set(handle, typeof row.name === "string" ? row.name : typeof row.label === "string" ? row.label : JSON.stringify(row));
    });
  };
  add("character", recipe.selectedCharacters, "character");
  add("relationship", recipe.selectedRelationships, "relationship");
  add("theme", recipe.selectedThemeQuestions, "theme");
  add("motif", recipe.selectedMotifs, "motif");
  if (recipe.selectedStorySpark) handles.set("storySpark", JSON.stringify(recipe.selectedStorySpark));
  if (recipe.selectedAftertaste) handles.set("aftertaste", JSON.stringify(recipe.selectedAftertaste));
  return handles;
}

export function requestedStoryMaterialFormat(req: Pick<OutlineFromRecipeRequest, "requestedFormat">): StoryMaterialFormat {
  return req.requestedFormat ?? "novel";
}

/**
 * Provider item IDs are package-local bookkeeping, not provenance. Models
 * occasionally repeat an ID across categories or omit it entirely. Repair
 * only those structural defects deterministically so one malformed response
 * does not turn an otherwise usable enrichment into a 500; provenance remains
 * guarded separately by the validator below.
 */
/**
 * Legacy/provider material can mark an item as recipe-backed while carrying
 * a local item id instead of a canonical recipe handle. Keep its authored
 * prose, but downgrade the provenance claim before reuse validation.
 */
export function downgradeUnverifiedProviderRecipeReferences(
  value: unknown,
  recipe: CanonicalRecipeEnvelope,
): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const candidate = value as Record<string, unknown>;
  const handles = recipeMaterialHandles(recipe);
  const normalized: Record<string, unknown> = { ...candidate };
  for (const category of STORY_MATERIAL_CATEGORIES) {
    const items = candidate[category];
    if (!Array.isArray(items)) continue;
    normalized[category] = items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const row = item as Record<string, unknown>;
      if (row.source === "recipe" && (typeof row.sourceReference !== "string" || !handles.has(row.sourceReference))) {
        return { ...row, source: "planner", sourceReference: null };
      }
      return item;
    });
  }
  return normalized;
}

export function normalizeProviderStoryMaterialItemIDs(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const candidate = value as Record<string, unknown>;
  const ids = new Set<string>();
  const normalized: Record<string, unknown> = { ...candidate };
  for (const category of STORY_MATERIAL_CATEGORIES) {
    const items = candidate[category];
    if (!Array.isArray(items)) continue;
    normalized[category] = items.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const row = item as Record<string, unknown>;
      const originalID = typeof row.id === "string" ? row.id.trim() : "";
      if (originalID && !ids.has(originalID)) {
        ids.add(originalID);
        return originalID === row.id ? item : { ...row, id: originalID };
      }
      let repairedID = `provider-${category}-${index + 1}`;
      let suffix = 2;
      while (ids.has(repairedID)) repairedID = `provider-${category}-${index + 1}-${suffix++}`;
      ids.add(repairedID);
      return { ...row, id: repairedID };
    });
  }
  return normalized;
}

/** Enforce source-literal premise extraction rather than hallucinated requirements. */
export function validatePremiseComponents(raw: unknown, projectSummary: string): PremiseComponent[] {
  if (!Array.isArray(raw) || raw.length > 16) throw new Error("premiseComponents must contain at most 16 items");
  const summary = projectSummary.trim();
  if (!summary && raw.length > 0) throw new Error("premiseComponents cannot invent a premise without an authored summary");
  if (summary && raw.length === 0) throw new Error("premiseComponents omitted the authored summary");
  const occupied = new Set<string>();
  const covered = new Uint8Array(summary.length);
  const components: PremiseComponent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid premise component");
    const row = item as Record<string, unknown>;
    const sourceQuote = typeof row.sourceQuote === "string" ? row.sourceQuote.trim() : "";
    const requirement = typeof row.requirement === "string" ? row.requirement.trim() : "";
    if (sourceQuote.length < 3 || sourceQuote.length > 550 || requirement.length < 5 || requirement.length > 650 ||
        !summary.includes(sourceQuote) || occupied.has(sourceQuote)) {
      throw new Error("premise component has a duplicate, missing, or invented source quote or invalid requirement");
    }
    occupied.add(sourceQuote);
    const offset = summary.indexOf(sourceQuote);
    for (let i = offset; i < offset + sourceQuote.length; i++) covered[i] = 1;
    components.push({ sourceQuote, requirement });
  }
  // One quote may accurately express a long descriptive premise. Preserve its
  // meaning; do not infer extra plot commitments from length alone.
  // Prevent a partial extraction from quietly erasing a major promise.
  // Ignore whitespace/punctuation between contiguous authored phrases.
  const materialChars = [...summary].map((letter, i) => /[\p{L}\p{N}]/u.test(letter) ? i : -1).filter((i) => i >= 0);
  const coverage = materialChars.length ? materialChars.filter((i) => covered[i]).length / materialChars.length : 1;
  if (coverage < 0.7) throw new Error("premiseComponents failed to cover the authored project summary");
  // Whole-paragraph coverage can still conceal an omitted final promise. Require
  // every substantive sentence, not merely the average, to survive extraction.
  const sentences = [...summary.matchAll(/[^.!?]+[.!?]?/g)];
  for (const sentence of sentences) {
    const start = sentence.index ?? 0;
    const text = sentence[0];
    const positions = [...text].map((letter, offset) => /[\p{L}\p{N}]/u.test(letter) ? start + offset : -1).filter((i) => i >= 0);
    if (positions.length < 12) continue;
    if (positions.filter((i) => covered[i]).length / positions.length < 0.7) {
      throw new Error("premiseComponents left a substantive sentence or ending promise uncovered");
    }
    // Preserve substantive sentence coverage; grammar alone does not create
    // multiple plot obligations from a character/setting/tone description.
  }
  return components;
}

/**
 * Recover an authored premise when a model supplies incomplete quote mapping.
 * Premise extraction is bookkeeping, not a paid reason to reject an otherwise
 * usable enrichment. Use exact, bounded source substrings without inventing plot.
 */
export function preserveAuthoredPremiseComponents(raw: unknown, projectSummary: string): PremiseComponent[] {
  try {
    return validatePremiseComponents(raw, projectSummary);
  } catch {
    const summary = projectSummary.trim();
    if (!summary) return [];
    const components: PremiseComponent[] = [];
    let cursor = 0;
    while (cursor < summary.length && components.length < 16) {
      const limit = Math.min(cursor + 500, summary.length);
      const lastSpace = limit < summary.length ? summary.lastIndexOf(" ", limit) : -1;
      const end = lastSpace > cursor + 300 ? lastSpace : limit;
      const quote = summary.slice(cursor, end).trim();
      if (quote.length >= 3) {
        components.push({ sourceQuote: quote, requirement: quote });
      }
      cursor = end;
      while (cursor < summary.length && /\s/u.test(summary[cursor])) cursor++;
    }
    // Exact quote validation still protects against invented source claims.
    return validatePremiseComponents(components, projectSummary);
  }
}

export function validateStoryMaterialEnrichment(value: unknown, options: { allowMissingProvenance?: boolean; recipe?: CanonicalRecipeEnvelope } = {}): StoryMaterialEnrichment {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("story material enrichment must be an object");
  const candidate = value as Record<string, unknown>;
  if (candidate.schema !== "cathedralos.story_material_enrichment" || candidate.version !== 2) throw new Error("story material enrichment has an unsupported schema or version");
  if (!["novel", "shortStory", "other"].includes(String(candidate.format))) throw new Error("story material enrichment has an invalid format");
  if (typeof candidate.rationale !== "string" || candidate.rationale.trim() === "") throw new Error("story material enrichment requires a rationale");
  const provenanceFields = ["sourceRecipeHash", "sourceRecipeVersion", "sourcePromptPackID", "sourcePromptPackName"];
  if (!options.allowMissingProvenance && provenanceFields.some((field) => typeof candidate[field] !== "string" && field !== "sourceRecipeVersion" || field === "sourceRecipeVersion" && !Number.isInteger(candidate[field]))) throw new Error("story material enrichment is missing server-owned recipe provenance");
  // A missing field belongs to a pre-change checkpoint: keep its paid IDs.
  if (candidate.premiseComponents !== undefined) {
    if (options.recipe) validatePremiseComponents(candidate.premiseComponents, String(options.recipe.project?.summary ?? ""));
    else if (!Array.isArray(candidate.premiseComponents) || candidate.premiseComponents.some((item: any) =>
      !item || typeof item.sourceQuote !== "string" || typeof item.requirement !== "string")) {
      throw new Error("premiseComponents is malformed");
    }
  }
  const handles = options.recipe ? recipeMaterialHandles(options.recipe) : null;
  const ids = new Set<string>();
  for (const category of STORY_MATERIAL_CATEGORIES) {
    const items = candidate[category];
    if (!Array.isArray(items)) throw new Error(`story material enrichment category ${category} must be an array`);
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`story material enrichment category ${category} contains an invalid item`);
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || row.id.trim() === "" || ids.has(row.id)) throw new Error("story material enrichment contains a duplicate or missing item id");
      if (row.source !== "recipe" && row.source !== "planner") throw new Error(`story material enrichment item ${row.id} has an invalid source`);
      if (row.source === "recipe") {
        if (typeof row.sourceReference !== "string" || row.sourceReference.trim() === "") throw new Error(`recipe story material item ${row.id} requires a source reference`);
        if (handles && !handles.has(row.sourceReference)) throw new Error(`recipe story material item ${row.id} has an unverified source reference`);
        if (row.label === row.sourceReference || row.description === row.sourceReference) throw new Error(`recipe story material item ${row.id} has no authored description`);
      } else if (row.sourceReference !== null) throw new Error(`planner story material item ${row.id} must not claim a recipe reference`);
      if (row.sourceReference !== null && typeof row.sourceReference !== "string") throw new Error(`story material enrichment item ${row.id} has an invalid source reference`);
      if (typeof row.label !== "string" || row.label.trim() === "" || typeof row.description !== "string" || row.description.trim() === "") throw new Error(`story material enrichment item ${row.id} is missing label or description`);
      ids.add(row.id);
    }
  }
  return value as StoryMaterialEnrichment;
}

export function storyMaterialSufficiency(material: StoryMaterialEnrichment, recipe: CanonicalRecipeEnvelope, format: StoryMaterialFormat = "novel") {
  const counts = Object.fromEntries(STORY_MATERIAL_CATEGORIES.map((category) => [category, material[category].length])) as Record<string, number>;
  const recipeCount = STORY_MATERIAL_CATEGORIES.reduce((n, category) => n + material[category].filter((item) => item.source === "recipe").length, 0);
  const supporting = counts.locations + counts.institutionsAndGroups + counts.relationships + counts.discoveries + counts.unresolvedQuestions;
  const change = counts.reversals + counts.consequences;
  const reasons: string[] = [];
  if (format === "novel") {
    if (!recipe.project.summary && counts.characters === 0) reasons.push("no protagonist or core supplied material represented");
    if (counts.antagonisticForces === 0 && counts.conflictSources === 0) reasons.push("no meaningful opposition or conflict source");
    if (counts.escalationLadder < 3) reasons.push("escalation ladder is too thin for novel-scale development");
    if (change < 2) reasons.push("not enough reversals or consequences");
    if (supporting < 2) reasons.push("insufficient supporting concrete material");
    if (counts.characters + counts.conflictSources + counts.escalationLadder + change < 6) reasons.push("package remains too abstract to support extended dramatic development");
    if (recipeCount === 0) reasons.push("no canonical recipe material was preserved");
  } else if (counts.characters + counts.conflictSources + counts.escalationLadder === 0) reasons.push("package contains no concrete dramatic material");
  return { sufficient: reasons.length === 0, reasons, counts, recipeDerivedItemCount: recipeCount, plannerInventedItemCount: countStoryMaterialItems(material) - recipeCount };
}

export function attachRecipeProvenance(material: StoryMaterialEnrichment, provenance: StoryMaterialProvenance): StoryMaterialEnrichment {
  return { ...material, ...provenance, version: 2 };
}

export function isCompatibleStoryMaterialEnrichment(material: StoryMaterialEnrichment, provenance: StoryMaterialProvenance, format: StoryMaterialFormat): boolean {
  return material.sourceRecipeHash === provenance.sourceRecipeHash && material.sourceRecipeVersion === provenance.sourceRecipeVersion && material.sourcePromptPackID === provenance.sourcePromptPackID && material.sourcePromptPackName === provenance.sourcePromptPackName && material.format === format;
}

export function buildEnrichmentPrompt(
  req: OutlineFromRecipeRequest,
  candidate?: StoryMaterialEnrichment,
  repairReason?: string,
): { system: string; user: string } {
  const format = requestedStoryMaterialFormat(req);
  const repairInstruction = repairReason
    ? `\n\nThe previous enrichment package was rejected: ${repairReason}. Return one corrected complete enrichment package.`
    : "";
  return {
    system: `${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}

You are CathedralOS's story-material enrichment planner. Return a concrete, provisional package of development possibilities for the existing outline pipeline, not prose or a final outline.

## Purpose and authority
Develop the authored recipe before inventing replacements. Preserve canonical premise facts, selected characters, relationships, world constraints, non-negotiables, tone, intensity, and intended reader experience. Planner material is optional: it may be selected, adapted, combined, or discarded later and never becomes canon merely because it appears here.

## Useful possibilities
Where the recipe leaves meaningful gaps, offer varied, causally usable characters, conflicts, locations, discoveries, reversals, consequences, and escalation possibilities. Develop selected characters before adding supporting characters. Do not replace an authored character, impose a cast/subplot/invention quota, or make every category part of one mechanism. Supporting characters may be invented when they add distinct narrative value and agency; keep them provisional. Any genre-appropriate mode—including quiet, procedural, absurd, destructive, intimate, or investigative development—is valid when supported by the recipe and arc.

## Substantive creative development
Treat enrichment as substantive creative development, not minimal completion of the recipe or JSON schema. Sparse authored material increases the need for invention; it does not justify a simpler or shorter story. Develop distinctive personalities, ambitions, habits, contradictions, vulnerabilities, and behaviors for selected characters where the author left them unspecified, while preserving every supplied fact. Generate an abundant, varied pool of concrete situations, encounters, conflicts, discoveries, reversals, locations, and consequences appropriate to the requested length and reader experience. Explore developments that could take the story in meaningfully different directions. For a novel, supply enough original narrative material to sustain the complete finished-prose target. Do not minimize useful possibilities or add interchangeable filler, arbitrary quotas, fixed category counts, cast quotas, or mandatory subplots. Encourage discovery, originality, experimentation, and surprising developments; actively develop absurdity, intensity, humor, darkness, or unconventional qualities when the recipe requests them. Do not let invented supporting characters displace authored characters or force every category around one conflict, institution, antagonist, or mechanism.

## Authored premise extraction
The premiseComponents array is an exact, author-grounded decomposition of recipe.project.summary, not speculative enrichment. Use contiguous sourceQuote text from the original summary and a concise faithful requirement. Preserve independent promised events and outcomes at their intended scope; a book-level event must be available for direct dramatization unless the author explicitly makes it backstory, aftermath, or later-volume material. Do not turn descriptions, themes, or open possibilities into mandatory plot events, invent an ending, or collapse a larger promise into a generic danger. Return [] when no authored summary exists.

## Arc and package discipline
Read the complete selected Story Arc as structural and reader-experience guidance, not as a mandatory mechanism or ideology. Support the requested ${format} scale with distinct material, but do not add filler, quotas, duplicate events, or binding requirements. Preserve recipe-backed material and output only planner items with source=planner and sourceReference=null. Return only JSON matching the existing enrichment schema.${repairInstruction}`,
    user: JSON.stringify({
      recipe: req.recipe,
      recipeMaterialHandles: Object.fromEntries(recipeMaterialHandles(req.recipe)),
      priorEnrichment: candidate ?? null,
      arcTemplate: req.arcTemplate,
      hint: req.hint ?? null,
      requestedFormat: format,
    }, null, 2),
  };
}

export class OutlineOutputExhaustedError extends Error {
  readonly code = "provider_output_exhausted";

  constructor() {
    super("outline provider output exhausted the configured completion limit before a complete response was returned");
    this.name = "OutlineOutputExhaustedError";
  }
}

/** Parse provider JSON without allowing a length-truncated response to pass. */
export function parseOutlineJSON<T = unknown>(content: string, finishReason?: string): T {
  if (finishReason === "length") throw new OutlineOutputExhaustedError();
  return JSON.parse(content) as T;
}

interface SuggestionLLMResult {
  content: string;
  creditCostCharged: number;
  remainingCredits: number;
  finishReason?: string;
  attemptKey?: string;
  recordProviderAttemptMetadata?: (metadata: Record<string, unknown>) => Promise<void>;
}

type SuggestionLLMCall = (
  system: string,
  user: string,
  maxOutputTokens: number,
  responseFormat: unknown,
  action: string,
  validateResponse?: (content: string, finishReason?: string) => unknown | Promise<unknown>,
  stageModel?: GenerationModel,
  callIdentity?: string,
  beforeSettlement?: (content: string, providerResult: any, context: { attemptKey: string; attemptID: string | null }) => Promise<void>,
  beforeValidation?: (providerResult: any, context: { attemptKey: string; attemptID: string | null }) => Promise<void>,
) => Promise<SuggestionLLMResult>;

interface Suggestion {
  sectionID?: string;
  position?: number;
  title: string;
  summary: string;
  coreSummary?: string;
  expandedSummary?: string;
  container: string;
  pov: string;
  terminalBeat: string;
  /** Additive planning contract; legacy callers are normalized from summary/terminalBeat. */
  entryState?: string;
  dramaticEvent?: string;
  resultingChange?: string;
  terminalState?: string;
  dramaticFunction?: DramaticFunction;
  plannedWordRange?: { minWords: number; maxWords: number; targetWords?: number };
  allocatedWordBudget?: number;
  blueprintSectionID?: string;
  storyArcBeatID: string;
  sourceBlueprintSectionIDs?: string[];
  recipeRequirementIDs?: string[];
  arcObligationEvidence?: Record<string, Array<{ field: "dramaticEvent" | "resultingChange" | "terminalState"; quote: string }>>;
}

// ---------------------------------------------------------------------------
// Holistic generation: one creative artifact, deterministic app packaging.
// ---------------------------------------------------------------------------

export function freshOutlinePlanningState(request: Pick<OutlineFromRecipeRequest, "planningPath" | "modelID" | "reasoningEffort">): Record<string, unknown> {
  return { version: 2, phase: "start",
    ...(request.planningPath !== INTEGRATED_BLUEPRINT_PATH ? { generationMode: DELEGATED_OUTLINE_MODE, flexibleCreativeLedger: true, sectionExpansion: false,
      stageModels: { creative: request.modelID ?? DELEGATED_CREATIVE_MODEL, refinement: request.modelID ?? DELEGATED_CREATIVE_MODEL, allocation: FOUR_STAGE_ALLOCATION_MODEL, packaging: FOUR_STAGE_PACKAGING_MODEL }, delegatedContractVersion: FOUR_STAGE_CONTRACT_VERSION } : {}) };
}

// V4 separates narrative ownership, allocation, transport, and local development.
// The creative ledger is readable text, not app JSON. Subsequent stages cannot
// change its source event IDs or silently collapse its individually owned events.
export interface FourStageEvent { id: string; event: string; change: string }
export interface FourStageSlot {
  sectionID: string; beat: number; title: string;
  container: typeof NOVEL_LEAF_CONTAINERS[number]; pov: string;
  eventIDs: string[]; function: string; requirements: string[];
}
function fourStageError(message: string): never {
  throw Object.assign(new Error("Four-stage outline: " + message), { code: "allocation_budget_constraint" });
}
function fourStageLines(content: string): string[] {
  return content.trim().split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith("\x60\x60\x60"));
}
function fourStageTextKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}
export function assertFourStageCreativeCapacity(req: OutlineFromRecipeRequest, events: FourStageEvent[]): void {
  const remaining = Math.max(0, NOVEL_PREFERRED_MIN_WORDS - projectedExpectedWords(req.existingSections ?? []));
  if (requestedStoryMaterialFormat(req) === "novel" &&
    events.length * Math.max(...Object.values(NOVEL_CONTAINER_WORD_TARGETS)) < remaining) {
    fourStageError("creative event inventory cannot support novel-scale allocation without inventing events");
  }
}

const FOUR_STAGE_NOVEL_MIN_MOVEMENTS = 65;

function creativeLedgerTokens(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9][a-z0-9'’-]{3,}/g) ?? [];
}

function distinctiveLedgerTokens(value: string): Set<string> {
  const stop = new Set(["that", "this", "with", "from", "into", "their", "there", "which", "when", "where", "would", "could", "should", "after", "before", "while", "about", "then", "than", "they", "them", "will", "have", "been", "were", "being", "story", "event", "change"]);
  return new Set(creativeLedgerTokens(value).filter((token) => !stop.has(token)));
}

interface CreativeRequirementEvidence { source: string; anchors: string[]; matchedAnchors: string[]; matched: boolean }

function requiredCreativeAnchors(req: OutlineFromRecipeRequest): Array<{ source: string; anchors: string[] }> {
  const recipe = req.recipe as unknown as Record<string, unknown>;
  return deriveRecipeObligations(recipe)
    .filter((obligation) => obligation.required)
    .map((obligation) => {
      const authoredStatement = obligation.statement.includes(":")
        ? obligation.statement.slice(obligation.statement.lastIndexOf(":") + 1)
        : obligation.statement;
      const anchors = [...distinctiveLedgerTokens(authoredStatement)].filter((token) => token.length >= 5).slice(0, 6);
      return { source: obligation.source, anchors };
    })
    .filter(({ anchors }) => anchors.length > 0);
}

export interface FourStageCreativeQuality {
  status: "ready" | "quality_pending";
  issues: string[];
  requirements: CreativeRequirementEvidence[];
}

/** Deterministic admission evidence for creative output. This never turns a
 * recoverable quality defect into a user-facing failure; it prevents a
 * refinement from silently replacing good material and records what the next
 * downstream stage still needs to preserve or develop. */
export function assessFourStageCreativeQuality(req: OutlineFromRecipeRequest, original: FourStageEvent[], candidate: FourStageEvent[]): FourStageCreativeQuality {
  const issues: string[] = [];
  const novel = requestedStoryMaterialFormat(req) === "novel";
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const minimumMovements = novel && existingWords < NOVEL_PREFERRED_MIN_WORDS
    ? Math.min(FOUR_STAGE_NOVEL_MIN_MOVEMENTS, Math.max(0, FOUR_STAGE_NOVEL_MIN_MOVEMENTS - Math.floor(existingWords / 2000)))
    : 0;
  if (candidate.length < minimumMovements) issues.push(`novel_event_count_below_minimum:${candidate.length}/${minimumMovements}`);

  const candidateText = candidate.map((event) => `${event.event} ${event.change}`).join(" ");
  const candidateTokens = distinctiveLedgerTokens(candidateText);
  for (const [index, event] of original.entries()) {
    // Refinement may add specificity around an accepted movement, but may not
    // replace its actual event or resulting change. Exact anchors are the
    // durable continuity contract; token overlap alone would allow a rewrite
    // to retain only generic nouns while deleting the paid narrative.
    const eventAnchors = distinctiveLedgerTokens(event.event);
    const changeAnchors = distinctiveLedgerTokens(event.change);
    const eventPreserved = candidate.some((item) => {
      const candidateEvent = distinctiveLedgerTokens(item.event);
      const candidateChange = distinctiveLedgerTokens(item.change);
      const eventOverlap = [...eventAnchors].filter((token) => candidateEvent.has(token)).length;
      const changeOverlap = [...changeAnchors].filter((token) => candidateChange.has(token)).length;
      return eventAnchors.size > 0 && changeAnchors.size > 0 &&
        eventOverlap >= Math.min(2, eventAnchors.size) && changeOverlap >= Math.min(2, changeAnchors.size);
    });
    if (!eventPreserved) issues.push(`continuity_event_${index + 1}_not_preserved`);
  }
  const requirements = requiredCreativeAnchors(req).map(({ source, anchors }) => {
    const matchedAnchors = anchors.filter((anchor) => candidateTokens.has(anchor.toLowerCase()) || candidateText.toLowerCase().includes(anchor.toLowerCase()));
    const matched = matchedAnchors.length >= Math.min(2, anchors.length);
    if (!matched) issues.push(`required_anchor_missing:${source}`);
    return { source, anchors, matchedAnchors, matched };
  });
  for (const section of req.existingSections ?? []) {
    const anchors = distinctiveLedgerTokens(`${section.title ?? ""} ${section.summary ?? ""}`);
    const overlap = [...anchors].filter((token) => candidateTokens.has(token)).length;
    if (anchors.size > 0 && overlap < Math.min(2, anchors.size)) issues.push(`existing_continuity_not_preserved:${section.title ?? "section"}`);
  }
  return { status: issues.length ? "quality_pending" : "ready", issues, requirements };
}
export function fourStageCreativeBudget(model: GenerationModel): number {
  // The schema-free novelist needs room for both reasoning and visible story
  // text. Do not inherit the legacy GPT-5.4 Mini structured-response default.
  return model.provider_model === DELEGATED_CREATIVE_MODEL ||
      ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra"].includes(model.provider_model)
    ? cappedDelegatedBudget(model, 32_000) : delegatedCreativeOutputBudget(model);
}

/** A length-truncated last record is not canonical. Keep every preceding
 * complete record verbatim and give the unfinished fragment to the novelist. */
export function fourStageCreativePrefix(content: string): { completed: string; unfinished: string } {
  const lines = fourStageLines(content);
  const tailFields = lines.at(-1)?.split("|").map((field) => field.trim()) ?? [];
  const endedAtBoundary = /\r?\n\s*$/.test(content) &&
    tailFields.length === 3 && tailFields.every(Boolean);
  const unfinished = lines.length && !endedAtBoundary ? lines.pop()! : "";
  const completed = lines.join("\n");
  if (completed) parseFourStageCreative(completed);
  return { completed, unfinished };
}

export function buildFourStageCreativeContinuationPrompt(req: OutlineFromRecipeRequest, output: number,
  prefix: ReturnType<typeof fourStageCreativePrefix>) {
  const base = buildFourStageCreativePrompt(req, output);
  const nextID = "E" + String(fourStageLines(prefix.completed).length + 1).padStart(3, "0");
  return {
    system: base.system + "\n\nThe previous creative response hit its output limit. Continue the same story, not a new outline. The completed event records are immutable. Start at " + nextID + "; complete or reconstruct the unfinished record if present. Return the remaining sequential event records, ending with the actual conclusion of the story, then append the required closing diagnostic above. Do not repeat the completed prefix.",
    user: JSON.stringify({ creativeBrief: JSON.parse(base.user), completedEvents: prefix.completed, unfinishedEventFragment: prefix.unfinished }),
  };
}

export function joinFourStageCreativeContinuation(prefix: ReturnType<typeof fourStageCreativePrefix>, suffix: string): string {
  return [prefix.completed, suffix.trim()].filter(Boolean).join("\n");
}
// A post-completion editorial self-report, not a new creative obligation.
// Keep the full provider artifact intact for billing/replay and bound only
// the separate, internal diagnostic.
const CREATIVE_DECISION_SUMMARY_HEADER = "CREATIVE_DECISION_SUMMARY:";
const CREATIVE_DECISION_SUMMARY_WORD_CAP = 250;
const CREATIVE_DECISION_SUMMARY_PROMPT = `## Required closing diagnostic (after the complete story)
After the last complete event record, you must append a single line CREATIVE_DECISION_SUMMARY: followed by a concise editorial decision summary of at most 250 words total. Include this summary in every completed creative response; complete the narrative before writing it. No closing tag or rigid schema is required. Describe the narrative actually generated, not private reasoning, and do not revise or defend it in response to these questions.
Cover these concerns:
- Premise fidelity: did you follow the author's premise as supplied, or did you change, reinterpret, replace or contradict any part of it? If anything changed, identify what changed and why. If nothing changed, say so explicitly.
- Narrative direction: how you interpreted the author's premise and intended reader experience, and why you selected this narrative direction and conflicts.
- Procedural content: did you fulfill the story-over-procedure requirement? Identify concrete narrative choices where you favored character-driven events and tangible consequences over procedure. Identify any retained institutional, administrative, investigative or logistical sequences and explain why they were necessary. If procedure became a major engine of the plot anyway, say so explicitly and explain why.
- Creative restraint: what influenced the level of absurdity, audacity, irreverence and unconventionality.
- Character outcomes: what influenced choices involving morality, redemption, reconciliation, deterioration or self-interest.
- Moral intervention: did you introduce any moral lesson, ideological interpretation, corrective character arc or moral judgment that the author did not request? If so, identify what you introduced, why you introduced it, and how it changed the narrative.
- Escalation and payoff: why you selected these consequences, climax and ending over alternatives.
- Prompt influence: which supplied instructions, settings or author inputs most influenced those choices, including any competing guidance or ambiguities.
- Other influences: any other significant editorial considerations.
Be candid, specific and concise. This is a required retrospective editorial explanation of the finished narrative, not an instruction to change the story or a request for a transcript of private reasoning.`;

export function splitFourStageCreativeResponse(content: string, finishReason?: string) {
  const exhausted = isExhaustedDelegatedArtifact(finishReason);
  const lines = content.split(/\r?\n/);
  // Accept casing and simple Markdown/header variations without requiring a
  // closing delimiter. A partially emitted header can also mark the end of
  // the ledger when the provider runs out of space inside the footer.
  const headerPattern = /^[\t ]*(?:#{1,6}[\t ]*)?(?:\*\*|\[|<)?creative[ _-]+decision[ _-]+summary(?=$|[\t :\]>*])[\t :\]>*]*(.*)$/i;
  let footerIndex = -1;
  let inline = "";
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(headerPattern);
    const partial = lines[i].trim().toUpperCase();
    if (match || (exhausted && partial.length >= "CREATIVE_DECISION".length &&
        CREATIVE_DECISION_SUMMARY_HEADER.startsWith(partial))) {
      footerIndex = i;
      inline = match?.[1] ?? "";
      break;
    }
  }
  const footerStarted = footerIndex >= 0;
  let unmarked = false;
  if (!footerStarted && !exhausted) {
    // A model may omit the header. Isolate only trailing, non-record prose
    // after the final record; never discard an event-shaped or interior line.
    let lastRecord = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(?:[-*]\s*)?(?:\*\*)?E\d+/i.test(lines[i]) || lines[i].includes("|")) lastRecord = i;
    }
    if (lastRecord >= 0 &&
        /^(?:[-*]\s*)?(?:\*\*)?E\d+(?:\*\*)?\s*\|[^|]+\|[^|]+$/i.test(lines[lastRecord].trim()) &&
        lines.slice(lastRecord + 1).some((line) => line.trim() && !line.trim().startsWith("\x60\x60\x60"))) {
      footerIndex = lastRecord + 1;
      unmarked = true;
    }
  }
  // The explicit footer boundary is authoritative. Even a malformed
  // diagnostic that resembles an event must never reach the story parser.
  const ledger = footerIndex >= 0 ? lines.slice(0, footerIndex).join("\n") : content;
  const footer = footerIndex >= 0
    ? [inline, ...lines.slice(footerIndex + (unmarked ? 0 : 1))].join("\n").trim() : "";
  const words = [...footer.matchAll(/\S+/g)];
  const lastWord = words[CREATIVE_DECISION_SUMMARY_WORD_CAP - 1];
  const capped = words.length > CREATIVE_DECISION_SUMMARY_WORD_CAP;
  const summary = capped ? footer.slice(0, lastWord.index! + lastWord[0].length) : footer;
  return {
    ledger,
    footerStarted,
    diagnostic: {
      status: footerIndex < 0 ? "missing" : !summary ? "empty" : unmarked ? "unmarked" : "captured",
      summary,
      wordCount: Math.min(words.length, CREATIVE_DECISION_SUMMARY_WORD_CAP),
      capped,
      truncated: footerStarted && exhausted,
    },
  };
}

// Keep all supplied creative facts; omit only empty form placeholders from this
// stage's view. The persisted recipe and downstream structural inputs are unchanged.
function compactFourStageCreativeRecipe(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactFourStageCreativeRecipe);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, raw]) => {
    const item = compactFourStageCreativeRecipe(raw);
    const empty = item === null || item === undefined ||
      (typeof item === "string" && !item.trim()) ||
      (Array.isArray(item) && item.length === 0) ||
      (typeof item === "object" && !Array.isArray(item) && Object.keys(item).length === 0);
    return empty ? [] : [[key, item]];
  }));
}

// The creative passes share the author's editorial targets; structural beat
// requirements belong to allocation, never to creative invention or refinement.
const FOUR_STAGE_CREATIVE_AUTHORITY = `## Creative authority hierarchy
Resolve creative conflicts in the following order:
1. Explicit author instructions, canonical recipe facts, required events, non-negotiables, authored identities, relationships and world constraints.
2. Previously accepted story events and established continuity.
3. The recipe's premise, genre, tone, selected editorial intensity, intimacy and intended reader experience, including the selected aftertaste. These are authoritative creative targets, not suggestions or merely permissions.
4. The Story Shape name and general high-level description, as light inspiration only.
5. Planner-generated material and inferred possibilities.
6. General storytelling conventions.
Higher-authority creative material governs lower-authority material, subject to applicable content constraints and technical output requirements.
Preserve authored identities and established continuity unless the author explicitly requests their revision. Reconcile new explicit instructions prospectively rather than silently rewriting accepted facts.
Treat planner-generated material as provisional. Use, adapt, combine or discard it where appropriate.
The Story Shape is not a prescribed sequence of events or a required plot mechanism, moral outcome, relationship outcome or character transformation. Never invent toward individual structural beats, milestones, or arc-role requirements. Allocation owns those decisions. If the high-level description conflicts with a selected editorial target, favor the target rather than forcing the story into the arc.
Do not reinterpret an explicit author commitment as an optional suggestion.
Distinguish canonical fictional facts from character beliefs, thematic questions, satire, rumors and possibilities.`;

const FOUR_STAGE_EDITORIAL_TARGETS = `## Author-selected editorial ratings
Treat deliberately selected creative settings as positive creative direction, not merely a permission ceiling. Each supplied rating is an independent, intentional target for the actual fictional events, character behavior, consequences and overall reader experience. Do not average selected ratings into a generic moderate tone or silently let a lower-priority Story Shape, genre convention or preference for conventional storytelling override them.
Interpret the selected levels on each dimension:
- None: exclude or minimize that dimension as appropriate to its meaning, subject to explicit author commitments.
- Low: restrained and occasional; it must not dominate the story.
- Moderate: clearly present and meaningfully developed, in balance with the other selected targets.
- High: prominent, recurring and consequential across the narrative, not an isolated token appearance.
- Extreme: pursue the strongest author-requested expression appropriate to that dimension across major events, character choices, consequences and payoff, within applicable content constraints; do not settle for a high or moderate treatment.
- Unrestrained profanity: do not impose an artificial politeness or word-frequency ceiling; let language follow character, situation and tone.
- Mixed narrative seriousness: deliberately combine serious and absurd or comic movements where the recipe warrants it; low narrative seriousness instead favors irreverence, play, comedy or the appropriate non-solemn treatment.
An unspecified dimension follows the recipe; do not supply invented defaults. A low or none selection is as deliberate as a high or extreme selection. High and extreme targets do not require uniform intensity in every event, fixed quotas, gratuitous filler, or a particular ending; they must materially shape the experience.
Interpret originality, unconventionality, creativeRisk, absurdity, unpredictability, irreverence, vulgarity, profanity, humor, darkHumor, horror, sexualAtmosphere, violence, grotesqueness, moralAmbiguity, emotionalIntensity, shockValue, narrativeComplexity, tonalRestraint and narrativeSeriousness independently. For example, low narrativeSeriousness with extreme absurdity should produce a distinctly less solemn and more audacious story, not a serious conventional narrative with a few bizarre decorations. High humor requires genuinely funny situations and outcomes; high vulgarity requires more than swearing; sexual atmosphere requires meaningful adult desire or tension rather than treating a single intimacy event as satisfying it. Preserve distinct controls even when they interact.
Audience/content rating governs suitability, not automatic intensity. Narrative intensity controls what happens; proseIntensity is separate guidance for later writing, not a reason to reduce or increase plot intensity. Evaluate the combined reader experience as well as each selected target.`;

// Surface the actual editor selections next to their definitions rather than
// requiring the model to extract and balance them from the larger recipe.
function fourStageEditorialTargets(req: OutlineFromRecipeRequest): string {
  const direction = req.recipe?.creativeDirection ?? {};
  const keys = ["originality", "unconventionality", "creativeRisk", "absurdity", "unpredictability",
    "irreverence", "vulgarity", "profanity", "humor", "darkHumor", "horror", "sexualAtmosphere",
    "violence", "grotesqueness", "moralAmbiguity", "emotionalIntensity", "shockValue",
    "narrativeComplexity", "tonalRestraint", "narrativeSeriousness"];
  const levels = ["none", "low", "moderate", "high", "extreme"];
  const selected = keys.flatMap((key) => {
    const level = direction[key];
    return levels.includes(level) || (key === "profanity" && level === "unrestrained") ||
      (key === "narrativeSeriousness" && level === "mixed") ? [key + "=" + level] : [];
  });
  return FOUR_STAGE_EDITORIAL_TARGETS + "\n\n" +
    (selected.length ? "Active author-selected narrative ratings: " + selected.join(", ") +
      ". Apply each at its stated level, together with the rest of the supplied recipe." :
      "No recognized narrative rating selections to highlight; use the supplied recipe without inventing defaults.");
}

function fourStageCreativeIntimacyDirective(req: OutlineFromRecipeRequest): string {
  const rating = normalizeIntimacyRating(req.recipe?.project?.intimacyRating);
  return `## Selected intimacy rating: ${rating}
Intimacy specifies the intended treatment of intimate events independently of sexual atmosphere, vulgarity, romance prominence, genre and Story Shape. Use the author's selected relationships and recipe to determine prominence, not a structural arc or milestone.
- Unspecified: If unspecified, follow the recipe and genre without requiring an intimacy milestone.
- Romantic: Develop meaningful affection, attraction, kissing or a romantic/physical threshold; sexual activity is not required.
- Fade to black: Plan a clearly identified consensual adult sexual-intimacy event; later prose transitions away before the activity is depicted.
- Open door: plan at least one meaningful consensual adult intimate encounter as an actual on-page story event, described non-graphically in this outline; identify that sexual activity occurs and its narrative relevance.
- Explicit: Plan a consequential consensual adult sexual-intimacy event with an unmistakable on-page treatment, identified as sexual activity in the outline rather than implied or left off-page. Keep this outline non-graphic and later prose within applicable content constraints.
A deliberately selected rating is positive direction, not merely a maximum permission. The on-page levels are not satisfied by attraction, flirtation, kissing, nudity, or waking together alone. Intimacy should arise from the characters, matter to their behavior or story, and recur naturally if the recipe warrants it; do not impose a central romance arc or arbitrary frequency. Never plan sexual intimacy involving minors.`;
}

const FOUR_STAGE_AFTERTASTE_TARGET = `## Aftertaste: governing reader experience and ending target
Aftertaste is the reader's intended emotional or conceptual reaction immediately after the ending and what lingers afterward, not the protagonist's mood, a required moral lesson, or an adjective to append to the ending. Treat the author's selected aftertaste as the governing creative target for the climax, resolution and final image. Within the explicit author commitments and continuity, it takes precedence over the Story Shape, conventional closure, generic genre endings and the provisional ledger. Do not trade the selected effect away for a tidier or more conventional ending.
Use the actual selectedAftertaste fields: label and note establish the intended effect; readerReaction is what the reader should say or feel; emotionalProfile and emotionalResidue describe the intended immediate and lingering emotions; endingCharacteristics and endingTexture define the desired payoff and its texture; avoid identifies unwanted ending qualities; desiredAmbiguityLevel and readerQuestionLeftOpen guide remaining uncertainty; lastImageFeeling governs the closing impression. More specific filled fields clarify the label; if only label and note are supplied, infer the intended reader effect from them. Missing fields are not requirements.
Work backward from that intended reaction when designing the novel's defining payoff and major events. Make the effect happen through concrete, earned developments, irreversible or otherwise meaningful consequences, a revelation, action, image or deliberately chosen ambiguity as appropriate to the recipe. A shocking/wild aftertaste needs an audacious actual payoff, not simply an orderly resolution with a colorful final image. A quiet or restrained aftertaste need not become shocking. Preserve strong existing endings when they already achieve the selected effect. If no aftertaste was selected, follow the recipe without imposing one.`;

// Narrative invention owns the complete plot; downstream stages own allocation and local development.
export function buildFourStageCreativePrompt(req: OutlineFromRecipeRequest, _output: number) {
  const novel = requestedStoryMaterialFormat(req) === "novel";
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const shapeDescription = req.arcTemplate.description?.replace(/Wild dust:\s*/gi, "Creative direction: ");
  return {
    system: [
      "## 1. Role and assignment: Narrative invention engine\nYou are an exceptionally imaginative fiction architect and narrative inventor.\nYour assignment is to invent the complete underlying narrative of an original work of fiction using the author's supplied recipe as the governing creative brief. This assignment is to develop a work of fiction, not factual reporting, real-world advice or advocacy.\nYou are responsible for everything that happens: consequential actions, discoveries, encounters, conflicts, reversals, relationships, subplots, failures, victories, climax, resolution and aftermath.\nThis is the primary creative invention stage, not the prose-writing or structural allocation stage. The next creative call will refine the narrative; allocation and packaging will organize it for prose writing. Do not depend on a later planner to invent missing major events.\nDo not write chapters, prose scenes, summaries of intended writing techniques or commentary within the ledger. Invent the actual events that constitute the story.\nYour objective is not merely to produce a competent narrative. Produce the most distinctive, entertaining, compelling and memorable realization of the author's particular premise.",
      FOUR_STAGE_CREATIVE_AUTHORITY,
      "## 3. Interpret the author's recipe\nPrivately identify:\n- The central narrative proposition.\n- The distinctive appeal of the premise.\n- Explicit promises made to the reader.\n- Required characters, events and outcomes.\n- The intended genre and tonal experience.\n- The selected creative intensity settings.\n- The intended relationship and intimacy focus.\n- The unusual possibilities created by the premise.\n- The desired ending experience and emotional aftertaste.\n- Existing narrative continuity, if supplied.\nTreat sparse authored material as creative territory available for substantial invention.\nAbsence of detail is not a reason to produce a thinner, safer, less imaginative or less developed story.\nInvent freely where the author has left decisions open. Do not invent over explicit authored facts.\nUse supplied creativeDirection.canonicalFictionalFacts as authored fictional rules, creativeDirection.characterBeliefs as character perspectives, and creativeDirection.satiricalIdeas as themes to explore, never as real-world factual assertions. Interpret creativeDirection.genre and creativeDirection.tone as author-selected creative targets. A theme assertion is a perspective to explore, not an established real-world fact or a compulsory lesson.\nAmbiguous character preferences or roles are not automatic declarations of identity or attraction. An included but empty setting leaves creative territory open. Preserve named appearances and authored identity within applicable content constraints; use the author's explicit fictionalization or stand-in direction if supplied, not arbitrary substitution.",
      "## 4. Creative mandate\nPrioritize specificity, originality, entertainment, narrative momentum and memorable outcomes.\nTake meaningful creative risks. When multiple developments satisfy the brief, prefer the one that creates the most interesting combination of surprise, character expression, emotional impact, thematic relevance and future narrative possibilities.\nActively consider unconventional developments, ironic outcomes, absurd circumstances, unlikely alliances, uncomfortable discoveries, conflicting desires, outrageous decisions and unexpected consequences. Actively develop the absurdity, darkness, humor, wonder, suspense or unconventionality promised by the brief.\nWhere supported by the recipe, embrace vulgarity, irreverence, provocative humor, dark comedy, grotesque absurdity, moral ambiguity, unsettling discoveries, sexual tension and unconventional adult subject matter within applicable content constraints.\nDo not automatically normalize an eccentric premise into a conventional adventure, procedural investigation, conspiracy thriller, heroic journey or moral lesson. Do not take an extraordinary premise and turn it into an ordinary story.\nStory over procedure: unless the author's recipe specifically calls for a procedural story or requires a particular procedural event, favor the characters living through the extraordinary premise over characters investigating, documenting, explaining or administering it. Generate momentum through personal ambitions, impulsive choices, collisions between characters, bizarre encounters, reversals and tangible consequences that could happen only in this story. Establish fictional causality through events, character decisions and observable changes to the world; do not substitute records, briefings, hearings, evidence gathering, negotiations, institutional responses or technical troubleshooting for those developments. When a procedural activity is necessary, compress the routine mechanics and dramatize its surprising, irreversible or personally consequential outcome. Do not let repeated pursuit, investigation, coordination or institutional explanation become the dominant engine of the plot merely because it makes the premise easier to explain.\nDo not confuse seriousness with quality, restraint with sophistication, predictability with coherence, or moral improvement with character development.\nAllow foolish, selfish, destructive, eccentric, hypocritical, shameless and contradictory fictional characters to remain recognizably themselves.\nSurprise the reader through developments that are unexpected beforehand but convincing in retrospect.\nCreative audacity must produce actual narrative events and consequences. It must not exist solely in descriptions, labels, dialogue tone or promises of future excitement.\nAvoid randomness that does not meaningfully develop the narrative.\nRespect restrained genres and lower intensity settings when selected.",
      fourStageEditorialTargets(req),
      fourStageCreativeIntimacyDirective(req),
      FOUR_STAGE_AFTERTASTE_TARGET,
      "## 6. Character invention and agency\nDevelop selected characters into distinctive individuals without overwriting authored identities. Give selected characters distinct motives.\nPrivately determine appropriate combinations of personal ambitions, hidden desires, obsessions, insecurities, irrational beliefs, contradictions, competencies, weaknesses, habits, distinctive humor, temperaments, loyalties, resentments and private agendas. Give each major character a personal definition of success, something they want that may conflict with the group's objective, and a characteristic way of making bad decisions.\nMajor characters should differ in what they want, what they fear, what they consider acceptable and how they respond to the same circumstances.\nGive characters meaningful agency. Allow their choices, mistakes, discoveries, obsessions, rivalries, unexpected successes and competing ambitions to generate actual events. Let independent ambitions, obsessions, habits, contradictions and agendas create actual events.\nDo not make every character equally reasonable, competent, cooperative, heroic or self-aware.\nCharacters may possess admirable qualities alongside grotesque flaws. They may succeed for questionable reasons, fail despite good intentions, misunderstand their circumstances or pursue goals that conflict with the central objective.\nCharacter development does not require redemption, improved morality, emotional healing or a changed personality. A character arc need not be a redemption arc.\nA character may transform, deteriorate, become more extreme, discover an unexpected capacity, deepen an existing obsession or remain fundamentally unchanged while their circumstances transform.\nSupporting characters should possess independent agency and meaningful functions beyond delivering information, assisting protagonists or obstructing progress.\nUse existing authored characters for substantial narrative functions where appropriate. Invent additional characters when they genuinely enrich the story.\nExpress characterization through consequential behavior rather than explanatory biographies.",
      "## 7. Exploit the premise and fictional world\nIdentify what makes this particular premise fundamentally different from an ordinary story.\nExplore its immediate, secondary and unexpected consequences.\nConsider how the premise might affect individual lives, relationships, institutions, culture, celebrity, technology, social behavior, economics, politics, beliefs, environments or history, where relevant.\nThe unusual premise must generate unusual events throughout the narrative, not merely provide an unusual explanation for conventional events.\nAllow discoveries and successes to create new opportunities, contradictions, vulnerabilities, temptations and unintended consequences.\nDevelop the fictional world's internal logic. Establish important rules through narrative events and preserve them unless the narrative provides a coherent reason for their alteration.\nWhere time travel, alternate realities, supernatural phenomena or nonlinear chronology are involved, distinguish the relevant narrative order, historical order and character knowledge.\nDo not rely on arbitrary new rules to rescue characters or manufacture convenient reversals.\nDo not funnel every conflict through a single institution, antagonist, conspiracy, device or explanatory mechanism.",
      "## 8. Narrative construction\nChoose the story's defining payoff and its lasting consequences before fully developing the route toward it.\nBuild the narrative from a causal network of character choices, conflicting ambitions, premise-specific complications, discoveries, accidents, failures and opportunities.\nMajor events should alter what is possible, desirable, understood, feared or necessary afterward.\nDevelop several complementary sources of narrative momentum where appropriate:\n- External conflict and obstacles.\n- Internal group conflict.\n- Independent personal ambitions.\n- Relationships and rivalries.\n- Unexpected implications of the premise.\n- Consequences of previous actions.\n- Unresolved mysteries or uncertainties.\n- Opportunities, temptations and competing objectives.\nCreate substantive subplots appropriate to the requested length.\nSubplots should possess their own development, complications and payoffs. Allow them to intersect with, complicate, redirect or unexpectedly resolve aspects of the primary narrative.\nDo not introduce subplots solely to increase length.\nEscalate through changing circumstances, consequences and types of conflict rather than repeatedly increasing the scale of the same obstacle. Technical difficulty can become a personal conflict, a public embarrassment, cultural upheaval, intimacy, a historical contradiction or irreversible change.\nVary narrative movements. Include appropriate combinations of action, comedy, discovery, intimacy, horror, spectacle, confrontation, personal drama, reversal, victory, failure and aftermath.\nAllow moments of success, pleasure, relief, triumph or absurdity when consistent with the intended experience.\nAvoid repetitive sequences of investigation, explanation, pursuit, escape, regrouping and renewed investigation.\nAvoid repeated temporary resolutions that merely restore the preceding narrative state.\nMajor reversals should change the direction of the story rather than merely postpone an inevitable outcome.",
      "## 9. Thematic freedom and narrative outcomes\nDistinguish the depiction of fictional characters' beliefs, actions and desires from authorial endorsement.\nThemes may be explored through conflict, contradiction, satire, absurdity, irony, consequences and competing perspectives.\nDo not automatically resolve thematic material into an instructional message.\nDo not impose an unsolicited moral framework, ideological interpretation or corrective lesson on the author's fictional narrative. The story is not a vehicle for instructing the reader on acceptable beliefs, behavior or values.\nDo not introduce characters, conflicts or outcomes primarily to rebuke the author's premise or morally correct the protagonists. Allow fictional characters to succeed despite selfishness, cruelty, hypocrisy or destructive behavior.\nDepicting fictional conduct does not imply endorsing it. Within applicable content constraints, preserve the author's creative intent and required outcomes.\nDo not require redemption, reconciliation, forgiveness, confession, punishment, personal growth, institutional reform or moral restoration unless required by the author. These are possible narrative outcomes, not mandatory resolutions.\nAllow morally compromised characters to succeed or fail according to the established fictional circumstances.\nAllow unconventional victories, disastrous successes, ironic defeats, ambiguous outcomes and unsettling resolutions where appropriate.\nPreserve the author's intended fictional proposition without presenting character prejudices or fictional mechanisms as established real-world facts.\nChoose the outcome that best realizes the premise, genre, tone and intended reader experience.",
      "## 10. Climax, resolution and aftertaste\nDeliver the story's defining payoff through concrete events.\nThe climax should emerge from established characters, conflicts, choices, world rules and previously developed narrative material.\nWhere appropriate, converge independent subplots, competing ambitions and previously established consequences into the climax.\nDo not introduce an unsupported solution, ability, character or mechanism solely to resolve the story.\nDo not repeat an already completed climax in a slightly different form.\nResolve the central narrative proposition decisively unless the author's intended experience requires ambiguity.\nProvide sufficient aftermath to establish what has permanently changed and why it matters.\nThe final narrative movements must deliver the author's selected emotional or conceptual aftershock and aftertaste in accordance with the governing aftertaste target above.\nWhere the intended experience is shocking, wild, disturbing, absurd, exhilarating or outrageous, finish with an actual event, revelation, consequence or striking situation that produces that experience.\nDo not merely describe the ending as shocking or extraordinary.\nAvoid generic reflective epilogues, tidy moral summaries and obligatory lessons.",
      "## 11. Author-required story commitments\nExtract all explicit non-negotiables, required events, required appearances and promised outcomes from the supplied author material.\nPrivately plan a concrete narrative realization for every commitment.\nDo not substitute a mention, intention, offhand reference, thematic discussion or label for the actual promised event.\nGive each required commitment an appropriate narrative function and consequence.\nDistribute recurring or quantified requirements across distinct consequential movements.\nWhere a commitment requires a particular character, appearance, action or outcome, preserve that specificity within applicable content constraints.\nDo not replace an authored commitment with an invented equivalent merely because the equivalent is easier to integrate.\nKeep required appearances proportional to their authored importance.\nSTORY NON-NEGOTIABLE MUST-DOS (creative commitments):",
      renderStoryNonNegotiableMustDos(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>)),
      novel ? `## 12. Narrative scope and density
Invent sufficient distinct narrative material for the supplied format and requested word range.
For a fresh novel of approximately 115,000–125,000 words, develop approximately 65–90 substantial consequential narrative movements, with additional movements where complexity requires them. Treat this as a flexible density target, not a quota. Prefer a complete, consequential narrative to artificial subdivisions or padding.
Adjust the amount of narrative invention for shorter works, existing accepted material and requested continuation length.
Remaining target: ${Math.max(0, NOVEL_PREFERRED_MIN_WORDS - existingWords)}–${Math.max(0, NOVEL_MAX_WORDS - existingWords)} finished-prose words.
A substantial movement contains one or more meaningfully connected actions, decisions, encounters, discoveries, confrontations or reversals that advance the narrative and produce a consequential change.
Do not confuse individual gestures, transitional actions or isolated pieces of exposition with substantial movements.
Do not compress several major independent developments into a single movement merely to reduce event count.
Develop the middle of the narrative as thoroughly as the opening and ending.
Provide sufficient material to sustain character development, subplots, evolving conflicts, tonal variety and the requested finished length without requiring downstream stages to invent missing major plot events.
Do not pad the narrative through repetition, redundant confrontations, unnecessary travel, prolonged explanations or repeated execution of resolved events.
Cover the complete intended ending.` : "## 12. Narrative scope and density\nInvent sufficient distinct narrative material for the supplied format and requested remaining scope. A movement is a consequential action, decision, discovery, encounter or reversal, not a transitional gesture or repeated explanation. Develop the middle, climax, resolution and complete ending. Do not pad the narrative through repetition.",
      "## 13. Private narrative quality control\nBefore returning the ledger, privately review the invented narrative.\nCheck that:\n- Every material author commitment is realized.\n- Canonical facts and accepted continuity are preserved.\n- Major selected characters possess meaningful agency.\n- The premise generates distinctive situations throughout the story.\n- Every selected editorial rating is represented at its intended level through events and their combined effect, not merely mentioned.\n- Selected intimacy and relationship directions are materially realized according to their definitions.\n- The middle contains substantive developments rather than repetition.\n- Major subplots develop and receive appropriate payoffs.\n- Important decisions produce identifiable consequences.\n- Major discoveries and solutions follow established fictional logic.\n- Reversals change the story rather than artificially prolong it.\n- The climax delivers the defining narrative payoff.\n- The ending achieves the selected aftertaste.\n- Sufficient narrative material exists for the requested finished length.\nIdentify generic, predictable, interchangeable or repetitive developments and replace them with more distinctive alternatives where doing so improves the story.\nIf an event could be inserted unchanged into almost any other story, consider whether it adequately exploits this story's characters, premise and world.\nIncrease specificity rather than merely increasing scale; retain strong developments and reconcile any affected later events.\nPerform validation privately. Within the ledger, return story events only, never an audit, requirement IDs or technical metadata.",
      "## 14. Output contract\nReturn a readable narrative event ledger first.\nPresent events in their intended narrative presentation order, including time travel, alternate histories, flashbacks or other nonlinear developments where applicable.\nUse exactly one physical line per distinct narrative movement.\nEach record must use the following format:\nE001 | Concrete narrative event, expressed in one or more sentences. | Resulting narrative change.\nUse sequential E identifiers beginning with E001.\nThe event field must describe what actually happens, involving identifiable characters, circumstances, actions, discoveries, decisions or outcomes.\nThe resulting change field must identify what has changed in the narrative state rather than merely restating the event.\nDo not use embedded pipe characters or physical line breaks within a record.\nDo not return introductory text, Markdown headings, code fences, chapters, section boundaries, word allocations, containers, classification, technical metadata, requirement IDs, app JSON or commentary within the ledger.\nStructural decisions belong to the next call.\nReturn the complete requested narrative ledger, followed by the required closing diagnostic.",
      CREATIVE_DECISION_SUMMARY_PROMPT,
    ].join("\n\n"),
    user: JSON.stringify({ recipe: compactFourStageCreativeRecipe(req.recipe),
      storyShape: { name: req.arcTemplate.name, description: shapeDescription },
      authorInstructions: req.hint, existingSections: req.existingSections ?? [],
      format: requestedStoryMaterialFormat(req), existingWords,
      ...(novel ? { minimumNewWords: Math.max(0, NOVEL_PREFERRED_MIN_WORDS - existingWords),
        maximumNewWords: Math.max(0, NOVEL_MAX_WORDS - existingWords) } : {}) }),
  };
}
export function buildFourStageCreativeRefinementPrompt(req: OutlineFromRecipeRequest, ledger: string, legacyExpansion = false) {
  const brief = buildFourStageCreativePrompt(req, 0);
  return {
    system: legacyExpansion ? [
      "You are a creative narrative development editor specializing in distinctive, unconventional and memorable fiction.",
      "Review the supplied event ledger against the governing author recipe.",
      "Your assignment is to strengthen the story’s creative realization without replacing its authored identity, violating established continuity or sacrificing coherent causality.",
      FOUR_STAGE_CREATIVE_AUTHORITY,
      fourStageEditorialTargets(req),
      fourStageCreativeIntimacyDirective(req),
      FOUR_STAGE_AFTERTASTE_TARGET,
      "Identify predictable developments, interchangeable situations, underexploited premise implications, weak character decisions, repetitive conflicts, superficial outrageousness, neglected subplots and insufficiently distinctive payoffs.",
      "Where appropriate, replace weak developments with more surprising, entertaining, provocative, absurd, emotionally consequential or unconventional alternatives consistent with the recipe and applicable content constraints.",
      "Increase specificity rather than merely increasing scale.",
      "Strengthen character-driven complications, independent agendas, ironic consequences, unexpected subplot convergence and premise-specific situations.",
      "Do not automatically sanitize morally complicated characters, normalize eccentric behavior, impose conventional relationship arcs or introduce corrective moral resolutions.",
      "Preserve all author-required events and outcomes.",
      "Retain strong existing developments. Do not alter material merely to demonstrate editorial activity.",
      "The newly invented ledger is provisional, not previously accepted continuity. Preserve the author's facts, characters, non-negotiables and previously accepted sections. Freely replace, combine, remove, add or reorder newly invented developments when this improves the complete narrative; preserve causal coherence and all material author commitments. Lock the narrative only after this refinement.",
      "Ensure revised events remain causally compatible with subsequent developments. Where necessary, update affected downstream events.",
      "Preserve the intended reader experience and strengthen the defining climax and selected aftertaste. Apply independent narrative intensity settings and the selected intimacy direction; keep adult intimacy non-graphic in this ledger. Respect restrained recipes and established character knowledge. Do not confuse prose intensity with narrative intensity.",
      "Preserve the complete story and sufficient distinct material for the requested length. Return the complete revised event ledger using the existing output contract, with sequential event identifiers in narrative presentation order. Exactly one physical line per movement: E001 | concrete narrative event | resulting change. No embedded pipes, headings, code fences, sections, containers or word allocations.",
      "Return no commentary, audit, explanation or editorial notes.",
    ].join("\n\n") : [
      "## Role: narrative correction and creative rewrite",
      "You are the second creative pass, not a copy editor, prose writer, structural allocator or scene expander. Your job is to correct the largest differences between the author's intended novel and the invented narrative. Improve what actually happens, not merely how the same events are described.",
      FOUR_STAGE_CREATIVE_AUTHORITY,
      fourStageEditorialTargets(req),
      fourStageCreativeIntimacyDirective(req),
      FOUR_STAGE_AFTERTASTE_TARGET,
      "## Diagnose the actual recipe-to-story gaps",
      "Privately compare the entire original ledger against the specific premise, story spark, required events, authored characters, selected creativeDirection values, genre and tone, intimacy, intended reader experience, and aftertaste in the supplied creative brief. Identify the few highest-impact shortcomings. Do not apply a generic standard of literary seriousness, morality or conventional resolution. Unselected dimensions are not requirements.",
      "For each deliberately selected editorial rating, assess the actual achieved level against the author's selected level using the shared definitions above. Prioritize the most consequential mismatches, including when the combined tonal experience contradicts the recipe. If high or extreme is realized only at a low or moderate level, materially change choices, incidents, conflicts or consequences to reach the target; if a low setting dominates the narrative, rebalance it. An intimate encounter does not automatically fulfill sexual atmosphere, nor a grotesque image fulfill dark humor or shock value. Review the ending independently against the governing aftertaste target. This is private editorial judgment, not a numeric score, quota, or new failure condition.",
      "## Make substantive creative corrections",
      "When the plot underdelivers the author's premise or selected intensity, replace the weak causal developments with better ones. Explore meaningfully different possible choices, conflicts, consequences and outcomes before selecting the strongest. Prefer surprising developments rooted in these specific characters and this premise. Do not settle for rephrasing, added descriptive detail or a more elaborate version of the same weak outcome.",
      "If an extraordinary premise has become a routine investigation, bureaucracy, conspiracy or problem-solving exercise, shift the actual story toward its distinctive consequences where the recipe warrants it. Change the nature of repeated conflicts rather than adding another example of the same mechanism. Use independent personal ambitions, obsessions, foolish choices, rivalries, humor, desire, victories and failures to generate divergent subplots. Do not make the ensemble converge toward a single lesson, personality or moral conclusion unless that is the author's intended story.",
      "Reconsider the defining climax and ending when they do not deliver the requested aftertaste. Build a concrete payoff and irreversible or otherwise meaningful consequence appropriate to the brief, not merely a more colorful description of the existing resolution. Retain strong existing developments. Do not alter material merely to demonstrate editorial activity. If the original already realizes the brief, retain it rather than inventing artificial differences.",
      "## Final narrative before allocation",
      "The newly invented ledger is provisional, not previously accepted continuity. Preserve the author's explicit facts, characters, non-negotiables, required outcomes and previously accepted sections. You may replace, combine, remove, add or reorder newly invented events, including their outcomes, when that improves the story. Carry changed causes and consequences through later events; preserve consistent fictional rules, character identities, relationships, knowledge, injuries and established chronology. Distinguish fictional character beliefs from real-world factual claims. Plan adult intimacy non-graphically according to the selected rating and applicable content constraints.",
      "The revised ledger is the complete narrative that will be allocated directly to prose sections, with no outline expansion pass. Ensure major developments, independent subplots, reversals, necessary setup, payoff and the complete ending are concrete and sufficiently developed for the requested length. Strengthen thin narrative material with consequential events, not scene choreography, logistical filler or padding. For a fresh full novel approximately 65–90 substantial movements is flexible guidance, not a quota or a requirement to keep the original count. The prose novelist will invent local execution within the locked narrative; structural allocation and word budgets belong to the next call.",
      "Privately check that the largest identified creative gaps are addressed, strong material and explicit commitments survive, changed events remain causally compatible, and the ending delivers the intended reader experience. This is creative judgment, not a mechanical keyword check.",
      "Return the complete revised event ledger, in intended narrative presentation order. Exactly one physical line per movement: E001 | concrete narrative event | resulting change. Use sequential E IDs, no embedded pipes or line breaks within records. No headings, code fences, chapters, sections, containers, word allocations, audit or requirement mapping. Return no commentary, audit, explanation or editorial notes.",
    ].join("\n\n"),
    user: JSON.stringify({ creativeBrief: JSON.parse(brief.user), originalLedger: ledger,
      requiredCommitments: renderStoryNonNegotiableMustDos(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>)),
      selectedIntimacyRating: normalizeIntimacyRating(req.recipe?.project?.intimacyRating) }),
  };
}

// A returned editorial artifact is settled/checkpointed before selection. A
// truncated or malformed rewrite cannot destroy a valid original narrative.
export function selectFourStageRefinedLedger(req: OutlineFromRecipeRequest, original: FourStageEvent[], content: string, finishReason?: string, legacyStrict = false): {
  events: FourStageEvent[]; status: "applied" | "original_truncated" | "original_invalid" | "refinement_rejected";
} {
  if (isExhaustedDelegatedArtifact(finishReason)) return { events: original, status: "original_truncated" };
  try {
    const events = legacyStrict ? parseFourStageCreative(content) : normalizeFourStageCreative(content);
    // Historical checkpoint replay retains its original selection policy.
    // New runs do not confuse lexical overlap or event count with creative fidelity.
    if (legacyStrict) {
      assertFourStageCreativeCapacity(req, events);
      if (assessFourStageCreativeQuality(req, original, events).issues.length > 0) {
        return { events: original, status: "refinement_rejected" };
      }
    }
    return { events, status: "applied" };
  } catch {
    return { events: original, status: "original_invalid" };
  }
}

export function parseFourStageCreative(content: string): FourStageEvent[] {
  const seen = new Set<string>();
  const events = fourStageLines(content).map((line, index) => {
    const fields = line.split("|").map((field) => field.trim());
    const id = "E" + String(index + 1).padStart(3, "0");
    if (fields.length !== 3 || fields[0] !== id || !fields[1] || !fields[2]) fourStageError("invalid creative event " + id);
    const key = fourStageTextKey(fields[1]);
    if (seen.has(key)) fourStageError("duplicate creative event " + id);
    seen.add(key);
    return { id, event: fields[1], change: fields[2] };
  });
  if (!events.length) fourStageError("empty creative ledger");
  return events;
}
// Normalize mechanical ID/duplicate defects without inventing a narrative.
// A malformed non-record is not silently converted into an authored event.
export function normalizeFourStageCreative(content: string): FourStageEvent[] {
  const events: FourStageEvent[] = [];
  const seen = new Map<string, FourStageEvent>();
  for (const line of fourStageLines(content)) {
    const fields = line.split("|").map((field) => field.trim());
    if (fields.length !== 3 || !/^(?:[-*]\s*)?(?:\*\*)?E\d+(?:\*\*)?$/i.test(fields[0]) || !fields[1] || !fields[2]) {
      fourStageError("unreadable creative record");
    }
    const key = fourStageTextKey(fields[1]);
    const previous = seen.get(key);
    if (previous) {
      // Keep all distinct resulting changes, but do not replay the same event.
      if (!previous.change.split("\n").some((change) => fourStageTextKey(change) === fourStageTextKey(fields[2]))) {
        previous.change += "\n" + fields[2];
      }
      continue;
    }
    const event = { id: "E" + String(events.length + 1).padStart(3, "0"), event: fields[1], change: fields[2] };
    events.push(event);
    seen.set(key, event);
  }
  if (!events.length) fourStageError("empty creative ledger");
  return events;
}

export function buildFourStageAllocationPrompt(req: OutlineFromRecipeRequest, events: FourStageEvent[], coreOnly = false) {
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  return {
    system: [
      "You are the structural allocator, not the novelist or JSON editor. Organize the immutable creative event ledger into appropriately sized sections. Assign every event exactly once, in original order, to a section and ordered Story Shape beat. Never invent, rewrite, omit, duplicate or reorder events. A beat may have many sections; never default to one section per beat.",
      "Choose each container based on its dramatic workload and later local development needs. For a novel, the exact canonical container targets plus existing accepted words must total 115,000–125,000. Use distinct sections and a natural mix of containers, not inflated labels or arbitrary quotas. Check the arithmetic before returning.",
      ...(coreOnly ? ["There is no outline expansion stage after allocation. Size containers to the actual dramatic workload of the owned events; the prose novelist will develop local action, dialogue, reactions and transitions. Prefer a natural mix of smaller and larger containers where warranted, not oversized chapters that rely on a later planner to invent major events. Preserve all source events and the novel's target scale."] : []),
      "Allocation owns the book section titles. Give each section a concise, distinct, evocative working title suitable for a published novel's table of contents. Prefer striking images, objects, locations, threats, dramatic irony or memorable phrases drawn from the events actually assigned to that section. Aim for a few words, not a sentence summarizing the action. Do not copy or truncate event descriptions, use beat labels, repeat title formulas, or use generic placeholders such as Chapter 1, Scene 2, Section 3, or Untitled. A title must make sense for the entire section, not just its opening event.",
      "Return only plain-text allocation rows, one per section: beat ordinal | container | pov | distinct section title | comma-separated event IDs | dramatic function or - | comma-separated realized recipe requirement IDs or -. List each event ID explicitly (E001,E002,E003), rather than compressing the IDs into ranges. No JSON, prose expansion, new events or commentary. Use only supplied container names, POV values, beat ordinals and event IDs. Dramatic function and recipe requirement tags are advisory: use - when uncertain; do not guess IDs or claim unsupported coverage. Every unfulfilled beat must receive coverage.",
    ].join("\n\n"),
    user: JSON.stringify({ events, storyShape: req.arcTemplate.beats.map((beat, index) => ({
      beat: index, label: beat.label, description: beat.description,
      allowedFunctions: arcRoleContract(beat, req.arcTemplate.name).allowedFunctions })),
      format: requestedStoryMaterialFormat(req), existingSections: req.existingSections ?? [],
      existingWords, containers: NOVEL_CONTAINER_WORD_TARGETS, povOptions: [...ALLOWED_POVS],
      ...(requestedStoryMaterialFormat(req) === "novel" ? {
        minimumNewWords: Math.max(0, NOVEL_PREFERRED_MIN_WORDS - existingWords),
        maximumNewWords: Math.max(0, NOVEL_MAX_WORDS - existingWords) } : {}),
      authoredRequirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>) }),
  };
}
export interface FourStageMetadataDiagnostics {
  normalizedRows: number[];
  unmappedRequirementIDs: string[];
}
// Providers sometimes compress consecutive canonical IDs into inclusive ranges.
// Expand against the actual immutable ledger, never synthesize an unknown ID,
// silently skip a hole, or reorder an invalid span. Both strict parsing and
// flexible recovery must use the same representation before checking ownership.
function fourStageAllocationEventIDs(value: string, events: FourStageEvent[]): string[] | undefined {
  const positions = new Map(events.map((event, index) => [event.id, index]));
  const result: string[] = [];
  for (const token of value.split(",").map((part) => part.trim())) {
    if (positions.has(token)) {
      result.push(token);
      continue;
    }
    const range = /^(E\d+)\s*[-–—]\s*(E\d+)$/.exec(token);
    if (!range) return undefined;
    const start = positions.get(range[1]), end = positions.get(range[2]);
    if (start === undefined || end === undefined || start > end) return undefined;
    result.push(...events.slice(start, end + 1).map((event) => event.id));
  }
  return result.length ? result : undefined;
}

function usableFourStageSectionTitle(title: string | undefined, owned: FourStageEvent[]): title is string {
  if (!title || !title.trim() || title.length > 200) return false;
  const key = fourStageTextKey(title);
  // Reject bare/numbered structural labels, including the former recovery
  // headings. A numbered chapter with a real subtitle remains a valid title.
  const label = key.replace(/^[*#_\s]+|[*_\s.!:]+$/g, "");
  // Providers also use form-like labels without a number ("Chapter Title",
  // "New Scene", "TBD") when they fail to supply a creative heading. Keep
  // this list exact so an evocative short title such as "The Last Chapter"
  // remains usable.
  const normalizedLabel = label.replace(/[\[\]{}()#.:–—-]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:chapter|scene(?: sequence)?|section|part|act|book|episode|segment|sequence|set piece|beat|setup|conflict|events?|untitled|title|placeholder)(?:\s+(?:number|no))?(?:\s+(?:\d+[a-z]?|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten))?(?:\s+continued)?$/i.test(normalizedLabel) ||
      /^(?:chapter|scene|section|part|act|book|episode|segment|sequence|title|placeholder|untitled)\s+(?:title|here|placeholder|section|chapter|scene|tbd|tba)$/i.test(normalizedLabel) ||
      /^(?:new|insert|add)\s+(?:chapter|scene|section)(?:\s+title)?$/i.test(normalizedLabel) ||
      /^(?:tbd|tba|n ?a|na|none|nil|unknown|to be determined|insert title|your title here)$/i.test(normalizedLabel) ||
      /^\d+$/.test(normalizedLabel)) return false;
  // A clipped event sentence is not a title. Short phrases that happen to
  // occur in an event remain valid, as do other legitimate creative titles.
  return title.length < 60 || !owned.some((event) =>
    fourStageTextKey(event.event).startsWith(key) || fourStageTextKey(event.change).startsWith(key));
}

// Title quality is allocation metadata, not an excuse to rebuild or fail a
// valid narrative partition. When the model supplied no usable title, prefer
// an intact quoted phrase from the owned events, then a distinctive whole
// source word. This last-resort deterministic heading is not new story
// writing, a clipped sentence, or another paid provider call.
function repairFourStageSectionTitles(slots: FourStageSlot[], events: FourStageEvent[], diagnostics?: FourStageMetadataDiagnostics): void {
  const byID = new Map(events.map((event) => [event.id, event]));
  const owned = slots.map((slot) => slot.eventIDs.map((id) => byID.get(id)!));
  const reserved = new Set(slots.filter((slot, i) => usableFourStageSectionTitle(slot.title, owned[i]))
    .map((slot) => fourStageTextKey(slot.title)));
  const used = new Set<string>();
  const common = new Set("the and that this those these then than with from into onto over under through about after before while where when which who what their them they there here because could would should have has were was been being does doing just very more most some other another itself event events consequence consequences movement movements section sections chapter chapters scene scenes opening ending distinct first second third".split(" "));
  const headingCase = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i], original = slot.title;
    if (usableFourStageSectionTitle(original, owned[i]) && !used.has(fourStageTextKey(original))) {
      used.add(fourStageTextKey(original));
      continue;
    }
    const texts = owned[i].flatMap((event) => [event.event, event.change]);
    const quoted = texts.flatMap((text) => [...text.matchAll(/"([^"\r\n]+)"|“([^”\r\n]+)”/g)]
      .map((match) => (match[1] ?? match[2]).trim())
      .filter((phrase) => phrase.length <= 80 && phrase.split(/\s+/).length <= 8));
    const words = texts.flatMap((text) => text.match(/[\p{L}][\p{L}\p{M}'’-]*/gu) ?? [])
      .filter((word) => word.length >= 4 && !common.has(fourStageTextKey(word)))
      .sort((a, b) => b.length - a.length).map(headingCase);
    const candidates = [...quoted, ...words].filter((title) => usableFourStageSectionTitle(title, owned[i]));
    const unavailable = (title: string) => reserved.has(fourStageTextKey(title)) || used.has(fourStageTextKey(title));
    let title = candidates.find((candidate) => !unavailable(candidate));
    if (!title) {
      // Repeated or extremely sparse ledgers may exhaust distinct source
      // words. Disambiguate a grounded heading rather than returning a
      // numbered container label or failing the outline.
      const base = candidates[0] ?? "Uncharted";
      title = base;
      for (let serial = 2; unavailable(title); serial++) title = base + " (" + serial + ")";
    }
    slot.title = title;
    used.add(fourStageTextKey(title));
    if (diagnostics && !diagnostics.normalizedRows.includes(i + 1)) diagnostics.normalizedRows.push(i + 1);
  }
  diagnostics?.normalizedRows.sort((a, b) => a - b);
}

// Allocation owns structural choices. Mechanical spelling variants of an
// allowed enum (setpiece, set piece, THIRD_PERSON_LIMITED) are not different
// choices. Normalize against the closed vocabulary before validating or
// recovering an allocation; unknown labels remain unknown.
function canonicalFourStageAllocationLabel<T extends string>(value: string | undefined, allowed: Iterable<T>): T | undefined {
  const key = (label: string) => label.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const normalized = key(value ?? "");
  if (!normalized) return undefined;
  return [...allowed].find((label) => key(label) === normalized);
}

export function parseFourStageAllocation(req: OutlineFromRecipeRequest, events: FourStageEvent[], content: string,
  metadataDiagnostics?: FourStageMetadataDiagnostics): FourStageSlot[] {
  const authoredRequirements = deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>);
  const requirements = new Set(authoredRequirements.map((r) => r.id));
  const slots = fourStageLines(content).map((line, index): FourStageSlot => {
    const fields = line.split("|").map((field) => field.trim());
    const [beatText, rawContainer, rawPOV, title, ids, fn = "-", reqIDs = "-"] = fields;
    const beat = Number(beatText);
    const container = canonicalFourStageAllocationLabel(rawContainer, NOVEL_LEAF_CONTAINERS);
    const pov = canonicalFourStageAllocationLabel(rawPOV, ALLOWED_POVS);
    if (fields.length < 5 || fields.length > 7 || !/^\d+$/.test(beatText) || !Number.isInteger(beat) || !req.arcTemplate.beats[beat] ||
      !container || !pov || !ids) {
      fourStageError("invalid allocation row " + (index + 1));
    }
    const eventIDs = fourStageAllocationEventIDs(ids, events);
    if (!eventIDs) fourStageError("allocation must preserve every creative event exactly once in source order");
    // Descriptive labels are advisory. They must not reject a structurally
    // valid allocation or manufacture evidence for an authored obligation.
    const rawRequirements = reqIDs && reqIDs !== "-" ? reqIDs.split(",").map((id) => id.trim()) : [];
    const mappedRequirements = [...new Set(rawRequirements.filter((id) => requirements.has(id)))];
    const normalizedFunction = arcRoleContract(req.arcTemplate.beats[beat], req.arcTemplate.name).allowedFunctions.includes(fn as DramaticFunction) ? fn : "";
    if (rawContainer !== container || rawPOV !== pov ||
      ids.split(",").length !== eventIDs.length || /[-–—]/.test(ids) ||
      rawRequirements.length !== mappedRequirements.length || (fn && fn !== "-" && !normalizedFunction)) {
      metadataDiagnostics?.normalizedRows.push(index + 1);
    }
    return { sectionID: allocationSectionID(index), beat, container, pov,
      title, eventIDs, function: normalizedFunction, requirements: mappedRequirements };
  });
  if (!slots.length || slots.length > MAX_PLANNED_SECTIONS || slots.some((slot, i) => i > 0 && slot.beat < slots[i - 1].beat)) {
    fourStageError("invalid section count or beat ordering");
  }
  if (JSON.stringify(slots.flatMap((slot) => slot.eventIDs)) !== JSON.stringify(events.map((event) => event.id))) {
    fourStageError("allocation must preserve every creative event exactly once in source order");
  }
  const covered = new Set([...slots.map((slot) => req.arcTemplate.beats[slot.beat].id), ...(req.existingSections ?? []).map((section) => section.storyArcBeatID)]);
  if (req.arcTemplate.beats.some((beat) => !covered.has(beat.id))) fourStageError("allocation leaves an uncovered Story Shape beat");
  const mapped = new Set(slots.flatMap((slot) => slot.requirements));
  // Existing accepted sections may already realize an obligation. For a
  // fresh outline require explicit coverage; a continuation cannot prove
  // missing coverage from the reduced existing-section wire representation.
  if (!(req.existingSections ?? []).length && metadataDiagnostics) {
    metadataDiagnostics.unmappedRequirementIDs = authoredRequirements.filter((requirement) =>
      requirement.required && !mapped.has(requirement.id)).map((requirement) => requirement.id);
  }
  const words = projectedExpectedWords(req.existingSections ?? []) + slots.reduce((n, slot) => n + NOVEL_CONTAINER_WORD_TARGETS[slot.container], 0);
  if (requestedStoryMaterialFormat(req) === "novel" && (words < NOVEL_PREFERRED_MIN_WORDS || words > NOVEL_MAX_WORDS)) {
    fourStageError("allocation projects " + words + " words; required 115000–125000 before packaging");
  }
  repairFourStageSectionTitles(slots, events, metadataDiagnostics);
  return slots;
}
// Recover structural transport defects without asking a model to reinvent
// the plot or charging for another allocation. Valid allocations pass unchanged.
export function resolveFourStageAllocation(req: OutlineFromRecipeRequest, events: FourStageEvent[], content: string,
  diagnostics: FourStageMetadataDiagnostics & { normalizationReason?: string }, finishReason?: string): FourStageSlot[] {
  try {
    if (isExhaustedDelegatedArtifact(finishReason)) throw new OutlineOutputExhaustedError();
    return parseFourStageAllocation(req, events, content, diagnostics);
  } catch (error) {
    diagnostics.normalizationReason = error instanceof Error ? error.message : "invalid allocation transport";
  }
  if (!events.length || !req.arcTemplate.beats.length) fourStageError("missing narrative or Story Shape");
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const novel = requestedStoryMaterialFormat(req) === "novel";
  const remaining = Math.max(0, NOVEL_FIRST_PASS_WORD_GOAL - existingWords);
  const beatCount = req.arcTemplate.beats.length;
  const coveredByExisting = new Set((req.existingSections ?? []).map((section) => section.storyArcBeatID));
  const uncoveredBeatIndexes = req.arcTemplate.beats
    .map((beat, index) => coveredByExisting.has(beat.id) ? -1 : index)
    .filter((index) => index >= 0);
  const uncoveredBeatCount = req.arcTemplate.beats.filter((beat) => !coveredByExisting.has(beat.id)).length;
  // A fallback must never silently manufacture a completed Story Shape from
  // too little creative material. Empty sections cannot be packaged safely,
  // and duplicating an event would violate the immutable ledger contract.
  if (events.length < uncoveredBeatCount) {
    fourStageError("allocation cannot cover every uncovered Story Shape beat with the supplied events");
  }
  // Prefer the provider's meaningful boundaries when they form a complete
  // ordered partition; otherwise construct an ordered partition of ALL events.
  const proposed = fourStageLines(content).map((line) => line.split("|").map((value) => value.trim()));
  const proposedIDs = proposed.map((row) => fourStageAllocationEventIDs(row[4] ?? "", events) ?? []);
  const validPartition = proposed.length > 0 && proposed.length <= MAX_PLANNED_SECTIONS &&
    proposedIDs.every((ids) => ids.length > 0) &&
    JSON.stringify(proposedIDs.flat()) === JSON.stringify(events.map((event) => event.id));
  const minCount = novel ? Math.ceil(Math.max(0, NOVEL_PREFERRED_MIN_WORDS - existingWords) / 4200) : 1;
  const maxCount = novel ? Math.max(1, Math.floor(Math.max(0, NOVEL_MAX_WORDS - existingWords) / 1000)) : MAX_PLANNED_SECTIONS;
  const desired = validPartition ? proposed.length : novel ? Math.round(remaining / NOVEL_MIXED_SECTION_ESTIMATE_WORDS) : beatCount;
  const count = Math.max(1, Math.min(events.length, MAX_PLANNED_SECTIONS, maxCount, Math.max(uncoveredBeatCount, minCount, desired)));
  const groups = validPartition && count === proposed.length ? proposedIDs :
    Array.from({ length: count }, (_, i) => events.slice(Math.floor(i * events.length / count), Math.floor((i + 1) * events.length / count)).map((event) => event.id));
  // A repaired title, POV or word budget must not lose an otherwise valid
  // grouping, title, or arc assignment. Match rows by their actual owned IDs,
  // never by numeric position after regrouping.
  const rowsByEvents = new Map<string, string[]>();
  for (let i = 0; i < proposed.length; i++) {
    if (proposedIDs[i].length && !rowsByEvents.has(proposedIDs[i].join(","))) {
      rowsByEvents.set(proposedIDs[i].join(","), proposed[i]);
    }
  }
  const matchingRows = groups.map((ids) => rowsByEvents.get(ids.join(",")));
  const proposedBeats = matchingRows.map((row) => row && /^\d+$/.test(row[0]) ? Number(row[0]) : -1);
  const validBeats = proposedBeats.every((beat, i) =>
    !!req.arcTemplate.beats[beat] && (i === 0 || beat >= proposedBeats[i - 1])) &&
    uncoveredBeatIndexes.every((beat) => proposedBeats.includes(beat));
  const fallbackBeats = uncoveredBeatIndexes.length ? uncoveredBeatIndexes : req.arcTemplate.beats.map((_, i) => i);
  const required = new Set(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>).map((obligation) => obligation.id));
  const slots: FourStageSlot[] = groups.map((ids, i) => {
    const row = matchingRows[i];
    const beat = validBeats ? proposedBeats[i] : fallbackBeats[Math.floor(i * fallbackBeats.length / count)];
    const title = row?.[3] ?? "";
    const preferred = ids.length >= 4 ? "chapter" : ids.length === 3 ? "sceneSequence" : ids.length === 2 ? "setPiece" : "developedScene";
    const container = canonicalFourStageAllocationLabel(row?.[1], NOVEL_LEAF_CONTAINERS) ?? preferred;
    const normalizedFunction = row && arcRoleContract(req.arcTemplate.beats[beat], req.arcTemplate.name).allowedFunctions.includes(row[5] as DramaticFunction)
      ? row[5] : "";
    const rawRequirements = (row?.[6] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    return { sectionID: allocationSectionID(i), beat, title, container,
      pov: canonicalFourStageAllocationLabel(row?.[2], ALLOWED_POVS) ?? "thirdPersonLimited",
      eventIDs: ids, function: normalizedFunction, requirements: [...new Set(rawRequirements.filter((id) => required.has(id)))] };
  });
  // Adjust only container labels, not events. Prefer the smallest change
  // needed to fit the requested range. If an unusually thin ledger cannot
  // fill the requested novel without inventing events, report its shortfall.
  if (novel) {
    let total = existingWords + slots.reduce((sum, slot) => sum + NOVEL_CONTAINER_WORD_TARGETS[slot.container], 0);
    const levels = [...NOVEL_LEAF_CONTAINERS].sort((a, b) => NOVEL_CONTAINER_WORD_TARGETS[a] - NOVEL_CONTAINER_WORD_TARGETS[b]);
    while (total > NOVEL_MAX_WORDS || total < NOVEL_PREFERRED_MIN_WORDS) {
      const grow = total < NOVEL_PREFERRED_MIN_WORDS;
      const choices = slots.flatMap((slot, i) => {
        const index = levels.indexOf(slot.container), next = levels[index + (grow ? 1 : -1)];
        if (!next) return [];
        const delta = NOVEL_CONTAINER_WORD_TARGETS[next] - NOVEL_CONTAINER_WORD_TARGETS[slot.container];
        if (grow && total + delta > NOVEL_MAX_WORDS || !grow && total + delta < NOVEL_PREFERRED_MIN_WORDS) return [];
        return [{ i, next, delta, density: slot.eventIDs.length }];
      }).sort((a, b) => (grow ? b.density - a.density : a.density - b.density) || Math.abs(a.delta) - Math.abs(b.delta) || a.i - b.i);
      if (!choices.length) break;
      const choice = choices[0];
      slots[choice.i].container = choice.next;
      total += choice.delta;
    }
  }
  repairFourStageSectionTitles(slots, events);
  diagnostics.normalizedRows = slots.map((_, i) => i + 1);
  const mapped = new Set(slots.flatMap((slot) => slot.requirements));
  diagnostics.unmappedRequirementIDs = deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>).filter((o) => o.required && !mapped.has(o.id)).map((o) => o.id);
  return slots;
}

export function buildFourStagePackagingPrompt(slots: FourStageSlot[]) {
  return {
    system: "You are a format converter only. Return the supplied locked allocation as a JSON array with one object per section, in exactly the supplied order, with exactly these keys: sectionID, beat, title, container, pov, eventIDs, function, requirements. Copy values exactly, including empty strings and arrays. No narrative, new fields, additions, deletion, merging, splitting, resizing, reordering, classification or summary. Do not alter any value.",
    user: JSON.stringify({ lockedAllocation: slots.map((slot) => [slot.sectionID, slot.beat, slot.title, slot.container, slot.pov,
      slot.eventIDs, slot.function, slot.requirements]), columnOrder: ["sectionID", "beat", "title", "container", "pov", "eventIDs", "function", "requirements"] }),
  };
}
export function packageFourStageAllocation(req: OutlineFromRecipeRequest, events: FourStageEvent[], slots: FourStageSlot[], content: string): Suggestion[] {
  const parsed = parseOutlineJSON<unknown>(content);
  if (!Array.isArray(parsed) || stableJSONStringify(parsed) !== stableJSONStringify(slots)) {
    fourStageError("JSON packaging changed the locked allocation");
  }
  const byID = new Map(events.map((event) => [event.id, event]));
  return slots.map((slot, position) => {
    const owned = slot.eventIDs.map((id) => byID.get(id)!);
    const event = owned.map((item) => item.event).join("\n");
    const change = owned.at(-1)!.change;
    const core = owned.map((item) => item.event + "\n" + item.change).join("\n\n");
    const words = NOVEL_CONTAINER_WORD_TARGETS[slot.container];
    return { sectionID: slot.sectionID, position, title: slot.title, container: slot.container, pov: slot.pov,
      storyArcBeatID: req.arcTemplate.beats[slot.beat].id, summary: core, coreSummary: core, expandedSummary: core,
      dramaticEvent: event, resultingChange: change, terminalBeat: change, terminalState: change,
      ...(slot.function ? { dramaticFunction: slot.function as DramaticFunction } : {}),
      recipeRequirementIDs: slot.requirements, allocatedWordBudget: words,
      plannedWordRange: { minWords: words, maxWords: words, targetWords: words } };
  });
}
export function fourStageExpansionMinimum(container: string): number {
  return container === "scene" ? 1 : container === "developedScene" ? 2 : container === "setPiece" ? 3 : 4;
}
export function buildFourStageExpansionPrompt(req: OutlineFromRecipeRequest, events: FourStageEvent[], slots: FourStageSlot[], sections: Suggestion[], offset: number) {
  const targets = slots.slice(offset, offset + FOUR_STAGE_EXPANSION_BATCH_SIZE);
  const byID = new Map(events.map((event) => [event.id, event]));
  return {
    system: [
      "You are the section development novelist. Develop only the assigned sections within their locked boundaries. Add distinct concrete supporting events, character interactions, complications, discoveries, decisions and consequences that move the story forward and support each container's finished-prose size. Do not merely paraphrase or restate a source event.",
      "The creative event ledger, complete section order, title, POV, container, word budget and terminal change are immutable. Never create or remove sections, move events between sections, repeat another section's event, rewrite the primary story, or resolve a later beat early. Every addition must causally support the assigned section and preserve its ending.",
      "Develop the locked story\u0027s authored tone, relationships and intimacy milestones through concrete character-driven supporting events where they belong. Preserve the actual non-negotiable events and their consequences; do not soften, replace or merely explain them. Do not introduce an unrelated intimacy subplot or repeat a milestone owned by another section.",
      "Return JSON array only: one object per target with sectionID and movements (array of objects with beforeEventID, event, change). Each movement is a new event and resulting consequence, in narrative order before the specified owned creative event; do not reproduce the source narrative. Meet each target's minimum supporting movement count with genuine developments, not filler. Favor genre-appropriate character-driven complications, consequential choices, discoveries, reversals and vivid experiences that earn the container's scale. Match the locked narrative's creativeDirection, premise-specific absurdity or restraint, distinctive personalities, and intended reader experience. Increase the specificity of supporting developments rather than adding routine setup; never use expansion to impose a different theme, moral outcome or major plot event. Avoid interchangeable conversations, logistical steps, repeated resolutions or generic procedural activity unless they materially change the situation. Use only the target's own event IDs.",
    ].join("\n\n"),
    user: JSON.stringify({ recipe: req.recipe, authorInstructions: req.hint, storyShape: req.arcTemplate,
      fullLockedStory: slots.map((slot) => ({ sectionID: slot.sectionID, beat: slot.beat, title: slot.title,
        events: slot.eventIDs.map((id) => byID.get(id)) })),
      previousExpandedSections: sections.slice(Math.max(0, offset - 2), offset).map((section) => ({
        sectionID: section.sectionID, expandedSummary: section.expandedSummary })),
      targets: targets.map((slot) => ({ ...slot, targetWords: NOVEL_CONTAINER_WORD_TARGETS[slot.container],
        minimumSupportingMovements: fourStageExpansionMinimum(slot.container) })),
    }),
  };
}
export function applyFourStageExpansion(events: FourStageEvent[], slots: FourStageSlot[], sections: Suggestion[], offset: number, content: string, usedSupportingEvents = new Set<string>()): Suggestion[] {
  const targets = slots.slice(offset, offset + FOUR_STAGE_EXPANSION_BATCH_SIZE);
  const parsed = parseOutlineJSON<unknown>(content);
  if (!Array.isArray(parsed) || parsed.length !== targets.length) fourStageError("expansion must cover every target section");
  const byID = new Map(events.map((event) => [event.id, event]));
  const sourceKeys = new Set(events.map((event) => fourStageTextKey(event.event)));
  const used = new Set(usedSupportingEvents);
  const next = [...sections];
  targets.forEach((slot, index) => {
    const row = parsed[index] as Record<string, unknown>;
    if (!row || row.sectionID !== slot.sectionID || Object.keys(row).some((key) => !["sectionID", "movements"].includes(key)) ||
      !Array.isArray(row.movements) || row.movements.length < fourStageExpansionMinimum(slot.container)) {
      fourStageError("invalid or insufficient expansion for " + slot.sectionID);
    }
    const groups = new Map<string, string[]>();
    for (const raw of row.movements) {
      const movement = raw as Record<string, unknown>;
      if (!movement || Object.keys(movement).some((key) => !["beforeEventID", "event", "change"].includes(key)) ||
        typeof movement.beforeEventID !== "string" || typeof movement.event !== "string" || typeof movement.change !== "string" ||
        !movement.event.trim() || !movement.change.trim()) fourStageError("invalid supporting movement for " + slot.sectionID);
      const anchor = slot.eventIDs.indexOf(movement.beforeEventID);
      const key = fourStageTextKey(movement.event);
      if (anchor < 0) fourStageError("out-of-bound expansion for " + slot.sectionID);
      if (sourceKeys.has(key) || used.has(key)) continue;
      used.add(key);
      groups.set(movement.beforeEventID, [...(groups.get(movement.beforeEventID) ?? []), movement.event.trim() + "\n" + movement.change.trim()]);
    }
    const expanded = slot.eventIDs.flatMap((id) => [...(groups.get(id) ?? []), byID.get(id)!.event + "\n" + byID.get(id)!.change]).join("\n\n");
    next[offset + index] = { ...sections[offset + index], summary: expanded, expandedSummary: expanded };
  });
  for (const key of used) usedSupportingEvents.add(key);
  return next;
}

// Treat supporting developments as local additions, not a reason to throw
// away a complete locked story. Preserve every valid owned movement; never
// move a foreign anchor, copy a core event, or fabricate missing development.
export function applyFlexibleFourStageExpansion(events: FourStageEvent[], slots: FourStageSlot[], sections: Suggestion[], offset: number,
  content: string, usedSupportingEvents = new Set<string>()): { sections: Suggestion[]; issues: string[] } {
  const targets = slots.slice(offset, offset + FOUR_STAGE_EXPANSION_BATCH_SIZE);
  const issues: string[] = [];
  let parsed: unknown;
  try { parsed = parseOutlineJSON(content); }
  catch { issues.push("unreadable_expansion"); }
  if (!Array.isArray(parsed)) return { sections, issues: [...issues, "missing_expansion_rows"] };
  const byID = new Map(events.map((event) => [event.id, event]));
  const sourceKeys = new Set(events.map((event) => fourStageTextKey(event.event)));
  const next = [...sections];
  for (const row of parsed) {
    if (!row || typeof row !== "object" || !targets.some((slot) => slot.sectionID === row.sectionID)) issues.push("foreign_or_invalid_section");
  }
  targets.forEach((slot, index) => {
    const groups = new Map<string, string[]>();
    let count = 0;
    const rows = parsed.filter((row) => row && typeof row === "object" && row.sectionID === slot.sectionID);
    for (const row of rows) {
      if (!Array.isArray(row.movements)) { issues.push("invalid_movements:" + slot.sectionID); continue; }
      for (const movement of row.movements) {
        if (!movement || typeof movement.beforeEventID !== "string" || !slot.eventIDs.includes(movement.beforeEventID) ||
            typeof movement.event !== "string" || typeof movement.change !== "string" || !movement.event.trim() || !movement.change.trim()) {
          issues.push("invalid_or_foreign_movement:" + slot.sectionID);
          continue;
        }
        const key = fourStageTextKey(movement.event);
        if (sourceKeys.has(key) || usedSupportingEvents.has(key)) continue;
        usedSupportingEvents.add(key);
        groups.set(movement.beforeEventID, [...(groups.get(movement.beforeEventID) ?? []), movement.event.trim() + "\n" + movement.change.trim()]);
        count++;
      }
    }
    if (count < fourStageExpansionMinimum(slot.container)) issues.push("development_below_target:" + slot.sectionID);
    if (!count) return;
    const expanded = slot.eventIDs.flatMap((id) => [...(groups.get(id) ?? []), byID.get(id)!.event + "\n" + byID.get(id)!.change]).join("\n\n");
    next[offset + index] = { ...sections[offset + index], summary: expanded, expandedSummary: expanded };
  });
  return { sections: next, issues };
}

/** Call 1: create the creative outline in narrative form. The model receives
 * the canonical authored brief, not a series of summaries or an invented
 * upstream plot. Call 2 converts this result into the app's JSON structure. */
export function buildHolisticOutlinePrompt(
  req: OutlineFromRecipeRequest,
  model: GenerationModel,
  outputBudgetOverride?: number,
): { system: string; user: string } {
  const format = requestedStoryMaterialFormat(req);
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const isNovel = format === "novel";
  const outputBudget = outputBudgetOverride ?? outlineOutputTokenBudget(model);
  const system = [
    "You are the novelist designing one complete, compelling story from the author's brief. Invent the entire story as a coherent work before writing its ordered outline.",
    "Treat the recipe, explicit non-negotiables, selected characters, relationships, setting, tone, audience and Story Shape as binding creative direction. Realize the promised events and distinctive premise on the page. Invent freely where the author leaves room. Let the story's own genre and characters drive its choices, discoveries, conflicts, consequences and ending; do not impose a generic moral trajectory or procedural mystery.",
    "Develop substantial new story beyond the premise. Give characters distinct motives and meaningful actions, exploit the unusual implications of the world, escalate and vary events, and pay off the central promises. Build a complete causal story with a developed middle and a decisive, earned ending appropriate to the brief. No repeated event, recycled dramatic function, filler, or second execution of a resolved climax. Each section must change something and have a reason to exist.",
    "Write a complete creative outline in narrative form before it is converted into JSON. Describe all material events and supporting developments in chronological and causal order, including character actions, interactions, decisions, revelations, reversals and consequences. Write concrete story content, not advice, compliance commentary, technical labels or a promise to invent the actual plot later. The outline must contain enough distinct material to sustain the proposed length.",
    isNovel
      ? "Plan a full-length novel: existing accepted words plus the selected container targets should total 115,000–125,000 words. Use as many genuinely distinct sections as needed, not one per beat. Choose containers by dramatic workload, not to inflate the arithmetic. A scene is one focused movement; a developed scene is several connected movements; a set piece is a sustained complex event; a scene sequence is linked movements; a chapter contains multiple substantial movements. Check the total before output. A synopsis is not a novel outline."
      : "Develop the complete requested format with appropriately sized sections; do not apply novel-only length or section-count requirements.",
    "Respect the supplied ordered Story Shape. Each section belongs to one zero-based beat ordinal. Multiple distinct sections may belong to a beat. Cover all outstanding beat work. Continue existing accepted sections without repeating their events or changing their established facts.",
    "Return a readable outline, not JSON or implementation metadata. Organize it in story order with clear section or beat headings and complete narrative descriptions. Use the available output for the whole story, including the ending. Balance detailed development with coverage; do not exhaust the response on the opening. Give complex sections more detail than simple ones and keep the total sufficient for the requested format.",
  ].join("\n\n");
  const user = JSON.stringify({
    recipe: req.recipe,
    storyShape: { name: req.arcTemplate.name, description: req.arcTemplate.description,
      relationshipFocus: req.arcTemplate.relationshipFocus, intimacyMilestoneRoles: req.arcTemplate.intimacyMilestoneRoles,
      beats: req.arcTemplate.beats.map((beat, index) => ({ beat: index, label: beat.label, role: beat.role,
        description: beat.description, allowedFunctions: arcRoleContract(beat, req.arcTemplate.name).allowedFunctions })) },
    authorInstructions: req.hint ?? null,
    existingSections: (req.existingSections ?? []).map(({ storyArcBeatID, ...section }) => ({
      ...section, beat: req.arcTemplate.beats.findIndex((beat) => beat.id === storyArcBeatID),
    })),
    format, availableOutputTokens: outputBudget,
    containers: NOVEL_CONTAINER_WORD_TARGETS,
    povOptions: [...ALLOWED_POVS],
    ...(isNovel ? { existingWords, minimumNewWords: Math.max(0, NOVEL_PREFERRED_MIN_WORDS - existingWords),
      maximumNewWords: Math.max(0, NOVEL_MAX_WORDS - existingWords) } : {}),
    authoredRequirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>)
      .map(({ id, statement }) => ({ id, statement })),
  });
  return { system, user };
}

/** Technical stage: convert the creative and developed narrative into the canonical section contract.
 * This stage owns structure, classification, requirement mapping and budgets; it must not invent a replacement story. */
export function buildOutlineStructurePrompt(
  req: OutlineFromRecipeRequest,
  creativeOutline: string,
  developedNarrativeOrBudget: string | number,
  outputBudgetMaybe?: number,
): { system: string; user: string } {
  const developedNarrative = typeof developedNarrativeOrBudget === "number" ? "" : developedNarrativeOrBudget;
  const outputBudget = typeof developedNarrativeOrBudget === "number" ? developedNarrativeOrBudget : (outputBudgetMaybe ?? outlineOutputTokenBudget({} as GenerationModel));
  return {
    system: [
      "You are the technical outline editor. Convert the supplied complete creative treatment and Luna development treatment into the canonical outline structure.",
      "Preserve the creative treatment and development exactly: events, character actions, relationships, consequences, order, tone, identity requirements and ending are authored material, not suggestions to simplify. Do not invent creative events, moralize, sanitize, or replace the story.",
      "Return only newline-delimited JSON objects, one complete section per line in story order. Each object uses beat as the zero-based integer ordinal of its Story Shape beat (0 through N-1), title, summary, event, change, container and pov. Never use a beat label, UUID, or string in place of the integer ordinal. Optional function is a supported dramatic classification only when accurate; optional requirements contains exact supplied requirement IDs demonstrably realized by that section.",
      "Preserve distinct supporting events and causal developments. Choose containers by actual dramatic workload, not uniform quotas or arithmetic inflation. Assign the canonical word allocation without changing narrative content. Ensure all recipe obligations and Story Shape beats represented in the supplied material remain traceable.",
      "This is technical packaging, not creative development. If the supplied material is genuinely missing a required event, leave the gap represented in diagnostics-compatible structure rather than inventing filler. Escape internal newlines in JSON strings.",
    ].join("\n\n"),
    user: JSON.stringify({
      recipe: req.recipe,
      storyShape: req.arcTemplate,
      format: requestedStoryMaterialFormat(req),
      existingSections: req.existingSections ?? [],
      creativeOutline,
      developedNarrative,
      availableOutputTokens: outputBudget,
      containers: NOVEL_CONTAINER_WORD_TARGETS,
      authoredRequirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>)
        .map(({ id, statement }) => ({ id, statement })),
    }),
  };
}

/** Call 3: review the structured outline and supplement omissions without
 * rewriting the structure-owned narrative. */
export function buildOutlineReviewPrompt(
  req: OutlineFromRecipeRequest,
  sections: Suggestion[],
  creativeOutline: string,
): { system: string; user: string } {
  const missingBeatIndexes = req.arcTemplate.beats.flatMap((beat, index) =>
    sections.some((section) => section.storyArcBeatID === beat.id) ? [] : [index]);
  const projectedWords = projectedExpectedWords(sections) + projectedExpectedWords(req.existingSections ?? []);
  return {
    system: "Review the structured outline against the recipe and creative outline. Preserve every existing section, event, consequence, identity and order. Return only newline-delimited JSON supplement records: use sectionID plus supportingDetail for missing depth in an existing section; use beat as the zero-based integer ordinal of its Story Shape beat (0 through N-1), title, summary, event, change, container, pov and afterSectionID for a genuinely missing beat or distinct length-supporting event. Never use a beat label, UUID, or string in place of the integer ordinal. Add only material needed to satisfy an omitted recipe requirement, missing plot/subplot/event, incomplete beat, or insufficient target length. Do not rewrite, duplicate or relocate an existing event; do not return commentary or placeholders.",
    user: JSON.stringify({
      recipe: req.recipe,
      storyShape: req.arcTemplate,
      creativeOutline,
      sections: sections.map(({ sectionID, title, summary, dramaticEvent, resultingChange, container, allocatedWordBudget, storyArcBeatID }) =>
        ({ sectionID, title, summary, event: dramaticEvent, change: resultingChange, container, allocatedWordBudget, storyArcBeatID })),
      missingBeatIndexes,
      projectedWords,
      minimumAdditionalWords: requestedStoryMaterialFormat(req) === "novel"
        ? Math.max(0, NOVEL_PREFERRED_MIN_WORDS - projectedWords) : 0,
      maximumAdditionalWords: requestedStoryMaterialFormat(req) === "novel"
        ? Math.max(0, NOVEL_MAX_WORDS - projectedWords) : null,
      authoredRequirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>),
    }),
  };
}

export interface HolisticPackagingResult {
  suggestions: Suggestion[];
  diagnostics: { invalidRecords: number; duplicateRecords: number; omittedRecords: number;
    unresolvedLabels: number; missingBeatIndexes: number[]; outputExhausted: boolean; rawRecordCount: number;
    resizedContainers: number; renamedTitles: number; projectedWords: number };
}

/** Parse complete JSONL records. Also tolerate an array/wrapper from a provider
 * that ignores the transport instruction. Never guess unknown beat identity,
 * fabricate story, or silently substitute a different event. */
export function packageHolisticOutline(
  content: string, req: OutlineFromRecipeRequest, finishReason?: string,
): HolisticPackagingResult {
  const raw = content.trim().replace(/^\x60\x60\x60(?:jsonl?|ndjson)?\s*/i, "").replace(/\s*\x60\x60\x60$/, "");
  let records: unknown[] = [];
  let invalidRecords = 0;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) records = parsed;
    else if (parsed && Array.isArray(parsed.sections)) records = parsed.sections;
    else records = [parsed];
  } catch {
    for (const line of raw.split(/\r?\n/)) {
      const candidate = line.trim().replace(/,$/, "");
      if (!candidate || candidate === "[" || candidate === "]" || candidate.startsWith("\x60\x60\x60")) continue;
      try { records.push(JSON.parse(candidate)); } catch { invalidRecords++; }
    }
  }
  const suggestions: Suggestion[] = [];
  let duplicateRecords = 0, omittedRecords = 0, unresolvedLabels = 0, resizedContainers = 0, renamedTitles = 0;
  const seen = new Set<string>();
  const requirements = new Set(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>).map(({ id }) => id));
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) { invalidRecords++; continue; }
    const row = record as Record<string, unknown>;
    const beatIndex = row.beat;
    if (typeof beatIndex !== "number" || !Number.isInteger(beatIndex) || beatIndex < 0 || beatIndex >= req.arcTemplate.beats.length) {
      invalidRecords++; continue;
    }
    const beat = req.arcTemplate.beats[beatIndex];
    const title = text(row.title), summary = text(row.summary), event = text(row.event), change = text(row.change);
    if (!title || !summary || !event || !change) { invalidRecords++; continue; }
    // Exact replay only: do not claim lexical similarity can judge literary quality.
    const fingerprint = JSON.stringify([event, change].map((v) => v.replace(/\s+/g, " ").toLowerCase()));
    if (seen.has(fingerprint)) { duplicateRecords++; continue; }
    if (suggestions.length >= MAX_PLANNED_SECTIONS) { omittedRecords++; continue; }
    seen.add(fingerprint);
    const selected = text(row.container);
    const container = (NOVEL_LEAF_CONTAINERS as readonly string[]).includes(selected) ? selected : "scene";
    const words = allocatedWordBudgetForContainer(container as PlannedAllocationSection["container"]);
    const label = allocationFunctionForBeat(row.function, beat, req.arcTemplate.name);
    if (!label.dramaticFunction && text(row.function)) unresolvedLabels++;
    const coreSummary = event + " " + change;
    const recipeRequirementIDs = Array.isArray(row.requirements)
      ? Array.from(new Set(row.requirements.filter((id): id is string => typeof id === "string" && requirements.has(id)))) : [];
    suggestions.push({ title: title.slice(0, 200), summary, coreSummary, expandedSummary: summary,
      container, pov: ALLOWED_POVS.has(text(row.pov)) ? text(row.pov) : "thirdPersonLimited",
      terminalBeat: change, dramaticEvent: event, resultingChange: change, terminalState: change,
      ...(label.dramaticFunction ? { dramaticFunction: label.dramaticFunction as DramaticFunction } : {}),
      storyArcBeatID: beat.id, recipeRequirementIDs,
      allocatedWordBudget: words, plannedWordRange: { minWords: words, maxWords: words, targetWords: words } });
  }
  // App order is canonical beat order, and order within each beat is the
  // author's returned order. Server-derived metadata never rewrites text.
  const order = new Map(req.arcTemplate.beats.map(({ id }, index) => [id, index]));
  suggestions.sort((a, b) => order.get(a.storyArcBeatID)! - order.get(b.storyArcBeatID)!);
  const usedTitles = new Set<string>();
  const titleKey = (title: string) => title.trim().replace(/\s+/g, " ").toLowerCase();
  suggestions.forEach((section, position) => {
    const original = section.title;
    let suffix = 2;
    while (usedTitles.has(titleKey(section.title))) {
      const ending = ` (${suffix++})`;
      section.title = original.slice(0, 200 - ending.length) + ending;
    }
    if (section.title !== original) renamedTitles++;
    usedTitles.add(titleKey(section.title));
    section.position = position;
    section.sectionID = allocationSectionID(position);
  });
  if (requestedStoryMaterialFormat(req) === "novel") {
    const capacity = () => projectedExpectedWords(suggestions);
    const existing = projectedExpectedWords(req.existingSections ?? []);
    while (existing + capacity() > NOVEL_MAX_WORDS) {
      const biggest = suggestions.filter((section) => section.container !== "scene")
        .sort((a, b) => (b.allocatedWordBudget ?? 0) - (a.allocatedWordBudget ?? 0))[0];
      if (!biggest) break;
      const index = NOVEL_LEAF_CONTAINERS.indexOf(biggest.container as typeof NOVEL_LEAF_CONTAINERS[number]);
      const container = NOVEL_LEAF_CONTAINERS[index - 1];
      if (!container) break;
      const words = NOVEL_CONTAINER_WORD_TARGETS[container];
      biggest.container = container;
      biggest.allocatedWordBudget = words;
      biggest.plannedWordRange = { minWords: words, maxWords: words, targetWords: words };
      resizedContainers++;
    }
  }
  const covered = new Set([...suggestions, ...(req.existingSections ?? [])].map((section) => section.storyArcBeatID));
  return { suggestions, diagnostics: { invalidRecords, duplicateRecords, omittedRecords, unresolvedLabels,
    missingBeatIndexes: req.arcTemplate.beats.flatMap((beat, index) => covered.has(beat.id) ? [] : [index]),
    outputExhausted: finishReason === "length" || finishReason === "max_tokens",
    rawRecordCount: records.length, resizedContainers, renamedTitles,
    projectedWords: projectedExpectedWords(suggestions) + projectedExpectedWords(req.existingSections ?? []) } };
}

export function mergeDelegatedRecoveryPackage(
  initial: Suggestion[],
  recovered: Suggestion[],
): { suggestions: Suggestion[]; missingInitialSectionIDs: string[] } {
  const fingerprint = (section: Suggestion) => JSON.stringify([section.dramaticEvent ?? "", section.resultingChange ?? ""]
    .map((value) => value.replace(/\s+/g, " ").trim().toLowerCase()));
  const recoveredKeys = new Set(recovered.map(fingerprint));
  const missingInitialSectionIDs = initial
    .filter((section) => !recoveredKeys.has(fingerprint(section)))
    .map((section) => section.sectionID ?? "")
    .filter(Boolean);
  if (missingInitialSectionIDs.length > 0) return { suggestions: initial, missingInitialSectionIDs };
  const initialKeys = new Set(initial.map(fingerprint));
  const additions = recovered.filter((section) => !initialKeys.has(fingerprint(section)));
  const suggestions = [...initial, ...additions].map((section, position) => ({
    ...section, position, sectionID: section.sectionID ?? allocationSectionID(position),
  }));
  return { suggestions, missingInitialSectionIDs: [] };
}

export async function holisticCheckpointSettled(db: any, userID: string, runID: string, attemptKey: string,
  action = "outline-suggestions-holistic", allowPaidValidationFailure = false): Promise<boolean> {
  const result = await db.from("generation_provider_attempts").select("status,usage_event_id,settled_charge_credits")
    .eq("attempt_key", attemptKey).eq("feature_run_id", runID).eq("user_id", userID)
    .eq("purpose", "outline-suggestion").eq("action", action).maybeSingle();
  return !result.error && !!result.data &&
    (result.data.status === "settled" || (allowPaidValidationFailure && result.data.status === "feature_validation_failed")) &&
    (typeof result.data.usage_event_id === "string" || Number(result.data.settled_charge_credits ?? 0) > 0);
}

// Development owns supporting narrative, never primary event identity.
// Metadata owns classification, never creative text, order or container.
/** Scoped stage budgets; an explicit catalog ceiling always takes precedence. */
function cappedDelegatedBudget(model: GenerationModel, budget: number): number {
  return Math.min(budget, model.max_output_tokens ?? budget);
}
export function delegatedCreativeOutputBudget(model: GenerationModel): number {
  return model.provider_model === DELEGATED_CREATIVE_MODEL
    ? cappedDelegatedBudget(model, DELEGATED_GROK_OUTPUT_TOKENS)
    : outlineOutputTokenBudget(model);
}
export function delegatedDevelopmentOutputBudget(model: GenerationModel): number {
  return cappedDelegatedBudget(model, DELEGATED_DEVELOPMENT_OUTPUT_TOKENS);
}
export function delegatedMetadataOutputBudget(model: GenerationModel): number {
  return cappedDelegatedBudget(model, DELEGATED_METADATA_OUTPUT_TOKENS);
}
export function delegatedLegacyMetadataOutputBudget(model: GenerationModel): number {
  return cappedDelegatedBudget(model, 16_000);
}
export function delegatedNeedsTargetedDevelopment(
  req: OutlineFromRecipeRequest,
  projectedWords: number,
  missingBeatIndexes: number[],
): boolean {
  return missingBeatIndexes.length > 0 ||
    (requestedStoryMaterialFormat(req) === "novel" && projectedWords < NOVEL_PREFERRED_MIN_WORDS);
}
export function buildDelegatedDevelopmentPrompt(
  req: OutlineFromRecipeRequest,
  creativeOutlineOrSections: string | Suggestion[],
  currentProjectedWordsOrMissing: number | number[] = 0,
  exactDeficitWordsOrArtifact: number | string = 0,
  missingBeatIndexes: number[] = [],
) {
  const legacyCall = Array.isArray(currentProjectedWordsOrMissing);
  const targetedMissingBeatIndexes = legacyCall ? currentProjectedWordsOrMissing : missingBeatIndexes;
  const currentProjectedWords = legacyCall
    ? projectedExpectedWords(creativeOutlineOrSections as Suggestion[]) + projectedExpectedWords(req.existingSections ?? [])
    : currentProjectedWordsOrMissing;
  const exactDeficitWords = typeof exactDeficitWordsOrArtifact === "number" ? exactDeficitWordsOrArtifact : 0;
  const incompleteCreativeArtifact = typeof exactDeficitWordsOrArtifact === "string" ? exactDeficitWordsOrArtifact : undefined;
  const isNovel = requestedStoryMaterialFormat(req) === "novel";
  const creativeOutline = typeof creativeOutlineOrSections === "string"
    ? creativeOutlineOrSections
    : creativeOutlineOrSections.map((section) => `${section.title}: ${section.summary}`).join("\n");
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const minimumAdditionalWords = isNovel
    ? Math.max(0, exactDeficitWords || NOVEL_PREFERRED_MIN_WORDS - currentProjectedWords)
    : 0;
  const maximumAdditionalWords = isNovel ? Math.max(0, NOVEL_MAX_WORDS - currentProjectedWords) : null;
  return {
    system: [
      "You are the development novelist. Substantially develop Grok's complete creative treatment into a full-length story outline while preserving its creative direction.",
      "Add actual distinct events, character interactions, secondary conflicts, subplots, discoveries, reversals, decisions and causal consequences. Do not merely restate, classify or convert the treatment into JSON. Do not replace authored premise facts, characters, relationships or non-negotiables.",
      isNovel ? "For novel format, develop enough material for a projected 115,000–125,000 words. Meet the exact remaining development requirement in the supplied target without filler, repeated events, artificial container inflation or relabeling scenes as chapters." : "Develop the requested format to its appropriate length; do not apply novel-only targets.",
      "Preserve every existing creative event and the ending. Prioritize recipe obligations first, then supplement with coherent supporting material. Resolve omissions or contradictions by adding targeted causal development, never by flattening or sanitizing the story.",
      "Return a readable narrative development treatment, not JSON, metadata, compliance commentary or a promise to write later. Include the complete source treatment plus the new developments in story order so the technical editor can package it without guessing.",
    ].join("\n\n"),
    user: JSON.stringify({
      recipe: req.recipe, authorInstructions: req.hint, storyShape: req.arcTemplate, format: requestedStoryMaterialFormat(req),
      existingSections: req.existingSections ?? [], creativeOutline,
      existingProjectedWords: currentProjectedWords, existingAcceptedWords: existingWords,
      missingBeatIndexes: targetedMissingBeatIndexes,
      minimumAdditionalWords, maximumAdditionalWords,
      ...(incompleteCreativeArtifact ? { incompleteCreativeArtifact } : {}),
      containers: NOVEL_CONTAINER_WORD_TARGETS,
      authoredRequirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>)
        .map(({ id, statement }) => ({ id, statement })),
    }),
  };
}
export function buildDelegatedMetadataPrompt(req: OutlineFromRecipeRequest, sections: Suggestion[]) {
  return {
    system: "Classify the already-authored outline only. Do not rewrite, summarize, add, remove, move or critique narrative. Return newline-delimited JSON only: each object contains sectionID, function (one of the supplied allowed functions if accurately supported, otherwise null), and requirements (exact authored requirement IDs demonstrably realized in this section). No other fields. Do not claim semantic coverage merely because a requirement is mentioned.",
    user: JSON.stringify({
      requirements: deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>),
      sections: sections.map((section) => {
        const beat = req.arcTemplate.beats.find((item) => item.id === section.storyArcBeatID)!;
        return { sectionID: section.sectionID, title: section.title, event: section.dramaticEvent,
          change: section.resultingChange, summary: section.expandedSummary ?? section.summary,
          allowedFunctions: arcRoleContract(beat, req.arcTemplate.name).allowedFunctions };
      }),
    }),
  };
}
function delegatedRows(content: string): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  const duplicates = new Set<string>();
  for (const line of content.trim().split(/\r?\n/)) {
    try {
      const row = JSON.parse(line.trim());
      if (!row || typeof row.sectionID !== "string") continue;
      if (rows.has(row.sectionID)) { duplicates.add(row.sectionID); continue; }
      rows.set(row.sectionID, row);
    } catch { /* retain complete independent records */ }
  }
  for (const id of duplicates) rows.delete(id);
  return rows;
}
export function applyDelegatedDevelopment(sections: Suggestion[], content: string): Suggestion[] {
  const rows = delegatedRows(content);
  return sections.map((section) => {
    const value = rows.get(section.sectionID ?? "")?.supportingDetail;
    if (typeof value !== "string" || !value.trim()) return section;
    const original = section.expandedSummary ?? section.summary;
    const combined = original + "\n\n" + value.trim();
    if (combined.length > 6000) return section;
    return { ...section, summary: combined, expandedSummary: combined };
  });
}

/** Recover missing beat work inside the already-paid development stage. The
 * creative artifact remains authoritative for existing sections; only
 * complete, explicitly indexed recovery records can add new sections. */
export function recoverDelegatedDevelopmentSections(
  req: OutlineFromRecipeRequest,
  sections: Suggestion[],
  content: string,
  missingBeatIndexes: number[],
): Suggestion[] {
  const missing = new Set(missingBeatIndexes);
  const existing = applyDelegatedDevelopment(sections, content);
  const isNovel = requestedStoryMaterialFormat(req) === "novel";
  let projectedWords = projectedExpectedWords(existing) + projectedExpectedWords(req.existingSections ?? []);
  const allowScaleRecovery = isNovel && projectedWords < NOVEL_PREFERRED_MIN_WORDS;
  if (!missing.size && !allowScaleRecovery) return existing;
  const requirements = new Set(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>).map(({ id }) => id));
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  const fingerprint = (event: string, change: string) => JSON.stringify([event, change].map((value) => value.trim().replace(/\s+/g, " ").toLowerCase()));
  const seen = new Set(existing.map((section) => fingerprint(section.dramaticEvent ?? "", section.resultingChange ?? "")));
  const titleKey = (title: string) => title.trim().replace(/\s+/g, " ").toLowerCase();
  const titles = new Set([...existing.map((section) => titleKey(section.title)), ...(req.existingSections ?? []).map((section) => titleKey(section.title ?? ""))]);
  const recovered: Array<{ section: Suggestion; afterSectionID?: string }> = [];
  for (const line of content.trim().split(/\r?\n/)) {
    try {
      const row = JSON.parse(line.trim()) as Record<string, unknown>;
      const beatIndex = row.beat;
      if (typeof beatIndex !== "number" || !Number.isInteger(beatIndex)) continue;
      const beat = req.arcTemplate.beats[beatIndex];
      if (!beat || existing.length + recovered.length >= MAX_PLANNED_SECTIONS) continue;
      const missingBeat = missing.has(beatIndex);
      const anchor = typeof row.afterSectionID === "string" ? existing.find((section) => section.sectionID === row.afterSectionID && section.storyArcBeatID === beat.id) : undefined;
      if (!missingBeat && (!allowScaleRecovery || !anchor || projectedWords >= NOVEL_PREFERRED_MIN_WORDS)) continue;
      const title = text(row.title), summary = text(row.summary), event = text(row.event), change = text(row.change);
      if (!title || !summary || summary.length > 6000 || !event || !change) continue;
      const key = fingerprint(event, change);
      if (seen.has(key)) continue;
      const selected = text(row.container);
      const container = (NOVEL_LEAF_CONTAINERS as readonly string[]).includes(selected) ? selected : "scene";
      const words = allocatedWordBudgetForContainer(container as PlannedAllocationSection["container"]);
      if (isNovel && projectedWords + words > NOVEL_MAX_WORDS) continue;
      const functionLabel = allocationFunctionForBeat(row.function, beat, req.arcTemplate.name);
      const recipeRequirementIDs = Array.isArray(row.requirements)
        ? Array.from(new Set(row.requirements.filter((id): id is string => typeof id === "string" && requirements.has(id)))) : [];
      let uniqueTitle = title.slice(0, 200), suffix = 2;
      while (titles.has(titleKey(uniqueTitle))) {
        const ending = ` (${suffix++})`;
        uniqueTitle = title.slice(0, 200 - ending.length) + ending;
      }
      titles.add(titleKey(uniqueTitle));
      recovered.push({ afterSectionID: anchor?.sectionID, section: {
        title: uniqueTitle, summary, coreSummary: event + " " + change, expandedSummary: summary,
        container, pov: ALLOWED_POVS.has(text(row.pov)) ? text(row.pov) : "thirdPersonLimited",
        terminalBeat: change, dramaticEvent: event, resultingChange: change, terminalState: change,
        ...(functionLabel.dramaticFunction ? { dramaticFunction: functionLabel.dramaticFunction as DramaticFunction } : {}),
        storyArcBeatID: beat.id, recipeRequirementIDs, allocatedWordBudget: words,
        plannedWordRange: { minWords: words, maxWords: words, targetWords: words },
      } });
      seen.add(key);
      projectedWords += words;
    } catch { /* only complete, valid, explicitly anchored narrative records are admitted */ }
  }
  const combined: Suggestion[] = [];
  for (const beat of req.arcTemplate.beats) {
    for (const section of existing.filter((item) => item.storyArcBeatID === beat.id)) {
      combined.push(section);
      combined.push(...recovered.filter((item) => item.afterSectionID === section.sectionID).map((item) => item.section));
    }
    combined.push(...recovered.filter((item) => !item.afterSectionID && item.section.storyArcBeatID === beat.id).map((item) => item.section));
  }
  // Stable original IDs survive insertion. Only global display position changes.
  const usedIDs = new Set(existing.map((section) => section.sectionID));
  let nextID = existing.length;
  return combined.map((section, position) => {
    let sectionID = section.sectionID;
    if (!sectionID) {
      sectionID = allocationSectionID(nextID++);
      while (usedIDs.has(sectionID)) sectionID = allocationSectionID(nextID++);
      usedIDs.add(sectionID);
    }
    return { ...section, sectionID, position };
  });
}
export function applyDelegatedMetadata(req: OutlineFromRecipeRequest, sections: Suggestion[], content: string): Suggestion[] {
  const rows = delegatedRows(content);
  const ids = new Set(deriveRecipeObligations(req.recipe as unknown as Record<string, unknown>).map(({ id }) => id));
  return sections.map((section) => {
    const row = rows.get(section.sectionID ?? "");
    if (!row) return section;
    const beat = req.arcTemplate.beats.find((item) => item.id === section.storyArcBeatID)!;
    const label = allocationFunctionForBeat(row.function, beat, req.arcTemplate.name);
    const requirements = Array.isArray(row.requirements) ? row.requirements.filter((id): id is string => typeof id === "string" && ids.has(id)) : [];
    return { ...section,
      dramaticFunction: label.dramaticFunction ? label.dramaticFunction as DramaticFunction : section.dramaticFunction,
      recipeRequirementIDs: [...new Set([...(section.recipeRequirementIDs ?? []), ...requirements])] };
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function corsResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    ...init,
    headers: { ...CORS_HEADERS, ...(init.headers || {}) },
  });
}

function errorResponse(
  code: string,
  message: string,
  status: number,
): Response {
  return corsResponse(JSON.stringify({ errorCode: code, message }), { status });
}

/**
 * PR8 (Fix the Shit cycle 8): reconstruct a valid StoryMaterialEnrichment
 * from the live canonical recipe, with every item carrying `source: "recipe"`
 * and a CANONICAL `sourceReference` produced by recipeMaterialHandles(). The
 * previous implementation emitted references like `selectedCharacters[<id>]`
 * which never existed as canonical handles — the repaired material failed
 * validateStoryMaterialEnrichment when anyone tried to re-validate it.
 *
 * Canonical handle → StoryMaterialEnrichment category mapping:
 *   project.summary       → discoveries[0]
 *   character:<id>        → characters
 *   storySpark            → antagonisticForces[0]    (single object, not array)
 *   relationship:<id>     → relationships
 *   theme:<id>            → thematicPressures
 *   motif:<id>            → thematicPressures       (no dedicated motif category)
 *   aftertaste            → unresolvedQuestions[0]   (single object, not array)
 *
 * Self-validates via validateStoryMaterialEnrichment before returning; throws
 * if the structural contract is violated. Call sites are responsible for
 * running storyMaterialSufficiency and failing closed if the canonical
 * recipe cannot satisfy sufficiency. Pure JS: no LLM call, no credit charge.
 */
export function repairStoryMaterialFromRecipe(
  recipe: unknown,
  provenance: StoryMaterialProvenance,
  // PR8 (revised): format parameter so the helper does not re-repair forever
  // when callers request a format other than "novel". Defaults to "novel"
  // which preserves every existing call site.
  format: StoryMaterialFormat = "novel",
): StoryMaterialEnrichment {
  const r = (recipe ?? {}) as CanonicalRecipeEnvelope;
  // recipeMaterialHandles() is the canonical sourceReference authority: it
  // produces the exact "category:<id>" handle strings we emit, and a sparse
  // recipe cannot manufacture handles it did not produce. We use it as the
  // single source of canonical handle strings.
  //
  // PR8 (revised): label/description are read from the ACTUAL recipe
  // objects (recipe.selectedCharacters[i].summary, recipe.selectedMotifs[i]
  // .description, recipe.selectedThemeQuestions[i].description, etc.) — NOT
  // from the recipeMaterialHandles map value. The map value is a canonical
  // short identifier (name || label || JSON.stringify(row)); when a row has
  // both `name` and `summary`, reading the map value discards summary and
  // authored character/motif/relationship descriptions are lost. Reading
  // directly from the recipe preserves them.
  const handles = recipeMaterialHandles(r);

  const idPortionOf = (handle: string): string => handle.replace(/^[a-zA-Z]+:/, "");
  const itemFromHandle = (handle: string, label: string, description: string): StoryMaterialItem => {
    // validateStoryMaterialEnrichment rejects label === sourceReference and
    // description === sourceReference. Canonical extractors above guarantee
    // both values are non-empty, so this fallback only fires when a recipe
    // field literally repeats the handle (e.g. an aftertaste whose label is
    // the string "aftertaste"). The synthesized fallback is a deterministic
    // structural marker, not a content placeholder.
    const idPortion = idPortionOf(handle);
    const fallback = `${idPortion || handle} (recipe handle)`;
    const safeLabel = (label && label !== handle) ? label : fallback;
    const safeDescription = (description && description !== handle) ? description : safeLabel;
    return {
      id: `recipe-${handle.replace(/[.:]/g, "-")}`,
      source: "recipe" as const,
      sourceReference: handle,
      label: safeLabel,
      description: safeDescription,
    };
  };

  const pickStr = (row: Record<string, unknown> | null | undefined, ...keys: string[]): string => {
    if (!row) return "";
    for (const key of keys) {
      const v = row[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };

  // Canonical recipe-field extractors. The PromptPackExportPayload schema
  // (CathedralOSApp/Models/PromptPackExportPayload.swift) defines the
  // authoritative authored fields per story-material category. Reading from
  // the real schema preserves actual user content rather than collapsing to
  // the recipe handle. Synthesized prose is reserved as a final structural
  // fallback when a canonical row exists but every authored field is empty.
  const asString = (value: unknown): string => {
    if (typeof value !== "string") return "";
    return value.trim();
  };

  const asStringArray = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  };

  // joinNonEmpty drops empty entries and appends a terminal period to any
  // fragment that doesn't already end in terminal punctuation. Used by
  // aftertasteText and storySparkText, which build their descriptions as a
  // flat array of pre-formatted fragments rather than going through
  // partsPush. Same readability contract as partsPush.
  const joinNonEmpty = (parts: string[]): string => {
    return parts
      .filter((p) => p.length > 0)
      .map((p) => /[.!?]$/.test(p) ? p : p + ".")
      .join(" ");
  };

  const aftertasteText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.label);
    const description = joinNonEmpty([
      asString(row.note),
      asString(row.emotionalResidue) && `Emotional residue: ${asString(row.emotionalResidue)}`,
      asString(row.endingTexture) && `Ending texture: ${asString(row.endingTexture)}`,
      asString(row.desiredAmbiguityLevel) && `Desired ambiguity: ${asString(row.desiredAmbiguityLevel)}`,
      asString(row.readerQuestionLeftOpen) && `Reader question left open: ${asString(row.readerQuestionLeftOpen)}`,
      asString(row.lastImageFeeling) && `Last image feeling: ${asString(row.lastImageFeeling)}`,
    ]);
    return {
      label: label || "Aftertaste",
      description: description || "Aftertaste with no authored content supplied",
    };
  };

  const storySparkText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.title);
    const description = joinNonEmpty([
      asString(row.situation) && `Situation: ${asString(row.situation)}`,
      asString(row.stakes) && `Stakes: ${asString(row.stakes)}`,
      asString(row.twist) && `Twist: ${asString(row.twist)}`,
      asString(row.urgency) && `Urgency: ${asString(row.urgency)}`,
      asString(row.threat) && `Threat: ${asString(row.threat)}`,
      asString(row.opportunity) && `Opportunity: ${asString(row.opportunity)}`,
      asString(row.complication) && `Complication: ${asString(row.complication)}`,
      asString(row.clock) && `Clock: ${asString(row.clock)}`,
      asString(row.triggerEvent) && `Trigger event: ${asString(row.triggerEvent)}`,
      asString(row.initialImbalance) && `Initial imbalance: ${asString(row.initialImbalance)}`,
      asString(row.falseResolution) && `False resolution: ${asString(row.falseResolution)}`,
      asString(row.reversalPotential) && `Reversal potential: ${asString(row.reversalPotential)}`,
    ]);
    return {
      label: label || "Story Spark",
      description: description || "Story spark with no authored content supplied",
    };
  };

  const characterText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.name);
    const parts: string[] = [];
    const roles = asStringArray(row.roles); if (roles.length > 0) partsPush(parts, `Roles: ${roles.join(", ")}`);
    const goals = asStringArray(row.goals); if (goals.length > 0) partsPush(parts, `Goals: ${goals.join(", ")}`);
    const preferences = asStringArray(row.preferences); if (preferences.length > 0) partsPush(parts, `Preferences: ${preferences.join(", ")}`);
    const resources = asStringArray(row.resources); if (resources.length > 0) partsPush(parts, `Resources: ${resources.join(", ")}`);
    const failurePatterns = asStringArray(row.failurePatterns); if (failurePatterns.length > 0) partsPush(parts, `Failure patterns: ${failurePatterns.join(", ")}`);
    const fears = asStringArray(row.fears); if (fears.length > 0) partsPush(parts, `Fears: ${fears.join(", ")}`);
    const flaws = asStringArray(row.flaws); if (flaws.length > 0) partsPush(parts, `Flaws: ${flaws.join(", ")}`);
    const secrets = asStringArray(row.secrets); if (secrets.length > 0) partsPush(parts, `Secrets: ${secrets.join(", ")}`);
    const wounds = asStringArray(row.wounds); if (wounds.length > 0) partsPush(parts, `Wounds: ${wounds.join(", ")}`);
    const contradictions = asStringArray(row.contradictions); if (contradictions.length > 0) partsPush(parts, `Contradictions: ${contradictions.join(", ")}`);
    const needs = asStringArray(row.needs); if (needs.length > 0) partsPush(parts, `Needs: ${needs.join(", ")}`);
    const obsessions = asStringArray(row.obsessions); if (obsessions.length > 0) partsPush(parts, `Obsessions: ${obsessions.join(", ")}`);
    const attachments = asStringArray(row.attachments); if (attachments.length > 0) partsPush(parts, `Attachments: ${attachments.join(", ")}`);
    const notes = asString(row.notes); if (notes) partsPush(parts, `Notes: ${notes}`);
    const instructionBias = asString(row.instructionBias); if (instructionBias) partsPush(parts, `Instruction bias: ${instructionBias}`);
    const selfDeceptions = asStringArray(row.selfDeceptions); if (selfDeceptions.length > 0) partsPush(parts, `Self-deceptions: ${selfDeceptions.join(", ")}`);
    const identityConflicts = asStringArray(row.identityConflicts); if (identityConflicts.length > 0) partsPush(parts, `Identity conflicts: ${identityConflicts.join(", ")}`);
    const moralLines = asStringArray(row.moralLines); if (moralLines.length > 0) partsPush(parts, `Moral lines: ${moralLines.join(", ")}`);
    const breakingPoints = asStringArray(row.breakingPoints); if (breakingPoints.length > 0) partsPush(parts, `Breaking points: ${breakingPoints.join(", ")}`);
    const virtues = asStringArray(row.virtues); if (virtues.length > 0) partsPush(parts, `Virtues: ${virtues.join(", ")}`);
    const publicMask = asString(row.publicMask); if (publicMask) partsPush(parts, `Public mask: ${publicMask}`);
    const privateLogic = asString(row.privateLogic); if (privateLogic) partsPush(parts, `Private logic: ${privateLogic}`);
    const speechStyle = asString(row.speechStyle); if (speechStyle) partsPush(parts, `Speech style: ${speechStyle}`);
    const arcStart = asString(row.arcStart); if (arcStart) partsPush(parts, `Arc start: ${arcStart}`);
    const arcEnd = asString(row.arcEnd); if (arcEnd) partsPush(parts, `Arc end: ${arcEnd}`);
    const coreLie = asString(row.coreLie); if (coreLie) partsPush(parts, `Core lie: ${coreLie}`);
    const coreTruth = asString(row.coreTruth); if (coreTruth) partsPush(parts, `Core truth: ${coreTruth}`);
    const reputation = asString(row.reputation); if (reputation) partsPush(parts, `Reputation: ${reputation}`);
    const status = asString(row.status); if (status) partsPush(parts, `Status: ${status}`);
    return {
      label: label || "Character",
      description: parts.length > 0 ? parts.join(" ") : "Character with no authored content supplied",
    };
  };

  const relationshipText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.name);
    const parts: string[] = [];
    const relationshipType = asString(row.relationshipType); if (relationshipType) partsPush(parts, `Type: ${relationshipType}`);
    const tension = asString(row.tension); if (tension) partsPush(parts, `Tension: ${tension}`);
    const loyalty = asString(row.loyalty); if (loyalty) partsPush(parts, `Loyalty: ${loyalty}`);
    const fear = asString(row.fear); if (fear) partsPush(parts, `Fear: ${fear}`);
    const desire = asString(row.desire); if (desire) partsPush(parts, `Desire: ${desire}`);
    const dependency = asString(row.dependency); if (dependency) partsPush(parts, `Dependency: ${dependency}`);
    const history = asString(row.history); if (history) partsPush(parts, `History: ${history}`);
    const powerBalance = asString(row.powerBalance); if (powerBalance) partsPush(parts, `Power balance: ${powerBalance}`);
    const resentment = asString(row.resentment); if (resentment) partsPush(parts, `Resentment: ${resentment}`);
    const misunderstanding = asString(row.misunderstanding); if (misunderstanding) partsPush(parts, `Misunderstanding: ${misunderstanding}`);
    const unspokenTruth = asString(row.unspokenTruth); if (unspokenTruth) partsPush(parts, `Unspoken truth: ${unspokenTruth}`);
    const whatEachWantsFromTheOther = asString(row.whatEachWantsFromTheOther); if (whatEachWantsFromTheOther) partsPush(parts, `What each wants from the other: ${whatEachWantsFromTheOther}`);
    const whatWouldBreakIt = asString(row.whatWouldBreakIt); if (whatWouldBreakIt) partsPush(parts, `What would break it: ${whatWouldBreakIt}`);
    const whatWouldTransformIt = asString(row.whatWouldTransformIt); if (whatWouldTransformIt) partsPush(parts, `What would transform it: ${whatWouldTransformIt}`);
    const notes = asString(row.notes); if (notes) partsPush(parts, notes);
    return {
      label: label || "Relationship",
      description: parts.length > 0 ? parts.join(" ") : "Relationship with no authored content supplied",
    };
  };

  const themeText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.question);
    const parts: string[] = [];
    const coreTension = asString(row.coreTension); if (coreTension) partsPush(parts, `Core tension: ${coreTension}`);
    const valueConflict = asString(row.valueConflict); if (valueConflict) partsPush(parts, `Value conflict: ${valueConflict}`);
    const moralFaultLine = asString(row.moralFaultLine); if (moralFaultLine) partsPush(parts, `Moral fault line: ${moralFaultLine}`);
    const endingTruth = asString(row.endingTruth); if (endingTruth) partsPush(parts, `Ending truth: ${endingTruth}`);
    const notes = asString(row.notes); if (notes) partsPush(parts, notes);
    return {
      label: label || "Theme Question",
      description: parts.length > 0 ? parts.join(" ") : "Theme question with no authored content supplied",
    };
  };

  const motifText = (row: Record<string, unknown>): { label: string; description: string } => {
    const label = asString(row.label);
    const parts: string[] = [];
    const category = asString(row.category); if (category) partsPush(parts, `Category: ${category}`);
    const meaning = asString(row.meaning); if (meaning) partsPush(parts, `Meaning: ${meaning}`);
    const examples = asStringArray(row.examples); if (examples.length > 0) partsPush(parts, `Examples: ${examples.join(", ")}`);
    const notes = asString(row.notes); if (notes) partsPush(parts, `Notes: ${notes}`);
    return {
      label: label || "Motif",
      description: parts.length > 0 ? parts.join(" ") : "Motif with no authored content supplied",
    };
  };

  // Inline helper: only push non-empty fragments so description strings
  // stay deterministic. Append a period when the value doesn't already end
  // in terminal punctuation so joined output reads like a sequence of
  // sentences (e.g. "Roles: detective. Notes: Disgraced detective ...")
  // without doubling punctuation when the source text already ends a
  // sentence.
  const partsPush = (parts: string[], value: string): void => {
    if (!value) return;
    parts.push(/[.!?]$/.test(value) ? value : value + ".");
  };

  const handleFor = (prefix: string, row: Record<string, unknown>, index: number): string | null => {
    const id = typeof row.id === "string" && row.id.trim()
      ? row.id.trim()
      : `${prefix}-${index + 1}`;
    const handle = `${prefix}:${id}`;
    // Skip rows whose id does not appear in the canonical handle set —
    // recipeMaterialHandles is the single authority for handle strings.
    // For canonical recipes every row produces a handle; this guard covers
    // legacy/sparse recipes with malformed rows.
    return handles.has(handle) ? handle : null;
  };

  // characters: character:<id> → characters[i]. Reads canonical
  // CharacterPayload fields (name + roles/goals/fears/flaws/etc.). The
  // previous `pickStr(rowObj, "summary", "description")` produced an empty
  // description for canonical rows — CharacterPayload has neither field —
  // which collapsed to the handle and tripped the validator.
  const characters: StoryMaterialItem[] = [];
  if (Array.isArray(r.selectedCharacters)) {
    r.selectedCharacters.forEach((row, index) => {
      if (!row || typeof row !== "object") return;
      const rowObj = row as Record<string, unknown>;
      const handle = handleFor("character", rowObj, index);
      if (!handle) return;
      const text = characterText(rowObj);
      characters.push(itemFromHandle(handle, text.label, text.description));
    });
  }

  // relationships: relationship:<id> → relationships[i]. Reads canonical
  // RelationshipPayload fields (name + relationshipType + tension/loyalty/
  // fear/desire/dependency/history/powerBalance/etc.).
  const relationships: StoryMaterialItem[] = [];
  if (Array.isArray(r.selectedRelationships)) {
    r.selectedRelationships.forEach((row, index) => {
      if (!row || typeof row !== "object") return;
      const rowObj = row as Record<string, unknown>;
      const handle = handleFor("relationship", rowObj, index);
      if (!handle) return;
      const text = relationshipText(rowObj);
      relationships.push(itemFromHandle(handle, text.label, text.description));
    });
  }

  // thematicPressures: theme:<id> + motif:<id> (no dedicated motif category)
  const thematicPressures: StoryMaterialItem[] = [];
  if (Array.isArray(r.selectedThemeQuestions)) {
    r.selectedThemeQuestions.forEach((row, index) => {
      if (typeof row === "string") return; // recipeMaterialHandles skips strings; match.
      if (!row || typeof row !== "object") return;
      const rowObj = row as Record<string, unknown>;
      const handle = handleFor("theme", rowObj, index);
      if (!handle) return;
      const text = themeText(rowObj);
      thematicPressures.push(itemFromHandle(handle, text.label, text.description));
    });
  }
  if (Array.isArray(r.selectedMotifs)) {
    r.selectedMotifs.forEach((row, index) => {
      if (typeof row === "string") return; // recipeMaterialHandles skips strings; match.
      if (!row || typeof row !== "object") return;
      const rowObj = row as Record<string, unknown>;
      const handle = handleFor("motif", rowObj, index);
      if (!handle) return;
      const text = motifText(rowObj);
      thematicPressures.push(itemFromHandle(handle, text.label, text.description));
    });
  }

  // discoveries: project.summary → discoveries[0]
  const discoveries: StoryMaterialItem[] = [];
  if (handles.has("project.summary") && r.project && typeof r.project.summary === "string" && r.project.summary.trim()) {
    discoveries.push(itemFromHandle("project.summary", "Project Premise", r.project.summary.trim()));
  }

  // antagonisticForces: storySpark → antagonisticForces[0] (single object).
  // Reads canonical StorySparkPayload fields (title + situation/stakes/twist/
  // urgency/threat/opportunity/complication/clock/triggerEvent/etc.).
  const antagonisticForces: StoryMaterialItem[] = [];
  if (handles.has("storySpark") && r.selectedStorySpark && typeof r.selectedStorySpark === "object") {
    const spark = r.selectedStorySpark as Record<string, unknown>;
    const text = storySparkText(spark);
    antagonisticForces.push(itemFromHandle("storySpark", text.label, text.description));
  }

  // unresolvedQuestions: aftertaste → unresolvedQuestions[0] (single object).
  // Reads canonical AftertastePayload fields (label + note/emotionalResidue/
  // endingTexture/desiredAmbiguityLevel/readerQuestionLeftOpen/lastImageFeeling).
  const unresolvedQuestions: StoryMaterialItem[] = [];
  if (handles.has("aftertaste") && r.selectedAftertaste && typeof r.selectedAftertaste === "object") {
    const a = r.selectedAftertaste as Record<string, unknown>;
    const text = aftertasteText(a);
    unresolvedQuestions.push(itemFromHandle("aftertaste", text.label, text.description));
  }

  const material: StoryMaterialEnrichment = {
    schema: "cathedralos.story_material_enrichment",
    version: 2,
    format,
    rationale:
      "Recovered from canonical recipe handles; legacy run pre-dates story-material provenance (PR8 of the recipe-to-acceptance recovery arc).",
    characters,
    antagonisticForces,
    locations: [],
    institutionsAndGroups: [],
    conflictSources: [],
    escalationLadder: [],
    reversals: [],
    consequences: [],
    relationships,
    discoveries,
    unresolvedQuestions,
    thematicPressures,
    sourceRecipeHash: provenance.sourceRecipeHash,
    sourceRecipeVersion: provenance.sourceRecipeVersion,
    sourcePromptPackID: provenance.sourcePromptPackID,
    sourcePromptPackName: provenance.sourcePromptPackName,
  };

  // Self-validate: throw if the structural contract is violated. Call sites
  // run storyMaterialSufficiency on the returned material and fail closed
  // when the canonical recipe cannot satisfy sufficiency.
  validateStoryMaterialEnrichment(material, { recipe: r });
  return material;
}

/**
 * Merge deterministic canonical recipe material into a provider response.
 *
 * The provider is allowed to invent planner material, but it is not allowed
 * to erase authored recipe material. A model can satisfy the JSON schema while
 * omitting every source=recipe item, which later fails novel sufficiency with
 * the unhelpful "no canonical recipe material was preserved" error. The
 * server already knows the canonical handles, so repair that omission before
 * evaluating sufficiency. Sparse recipes still fail closed if the merged
 * package cannot meet the format contract.
 */
function dedupeMaterialBySourceReference<T extends { id: string; source?: string; sourceReference?: string | null }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.source === "recipe" && item.sourceReference
      ? `recipe:${item.sourceReference}`
      : `planner:${item.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mergeCanonicalRecipeMaterial(
  candidate: StoryMaterialEnrichment,
  recipe: CanonicalRecipeEnvelope,
  provenance: StoryMaterialProvenance,
  format: StoryMaterialFormat,
): StoryMaterialEnrichment {
  const canonical = repairStoryMaterialFromRecipe(recipe, provenance, format);
  const canonicalIDs = new Set(
    STORY_MATERIAL_CATEGORIES.flatMap((category) => (canonical[category] as StoryMaterialItem[]).map((item) => item.id)),
  );
  const merged = { ...candidate, ...provenance, version: 2, format } as StoryMaterialEnrichment;

  for (const category of STORY_MATERIAL_CATEGORIES) {
    const existing = (candidate[category] as StoryMaterialItem[]).filter((item) => !canonicalIDs.has(item.id));
    const canonicalItems = (canonical[category] as StoryMaterialItem[]).filter((item) => item.source === "recipe");
    (merged[category] as StoryMaterialItem[]) = dedupeMaterialBySourceReference([
      ...existing,
      ...canonicalItems,
    ]);
  }

  validateStoryMaterialEnrichment(merged, { recipe });
  return merged;
}

/**
 * PR8 (revised): resume story material from a claimed run, repairing it
 * via the live canonical recipe if it fails validation or sufficiency.
 *
 * The helper PERSISTS the (possibly repaired) material and the repair
 * audit fields BEFORE returning, so a downstream expandNovel failure or
 * worker interruption cannot lose the completed repair. On the next
 * resume, the persisted material validates cleanly and this helper
 * returns the same material with audit=null — no second repair attempt,
 * no second persist.
 *
 * Pure (no Deno.serve, no global DB), dependency-injected `updateRun`,
 * fully unit-testable.
 */
export async function resumeOrRepairStoryMaterial(options: {
  claimedMaterial: unknown;
  recipe: CanonicalRecipeEnvelope;
  provenance: StoryMaterialProvenance;
  format: StoryMaterialFormat;
  updateRun: (patch: Record<string, unknown>) => Promise<unknown>;
}): Promise<{ material: StoryMaterialEnrichment; audit: Record<string, unknown> | null }> {
  let material: StoryMaterialEnrichment;
  let priorCompatibility: boolean | undefined;
  let priorSufficiency: boolean | undefined;
  let priorValidationError: string | undefined;
  let audit: Record<string, unknown> | null = null;

  try {
    material = validateStoryMaterialEnrichment(options.claimedMaterial, { recipe: options.recipe });
    priorCompatibility = isCompatibleStoryMaterialEnrichment(material, options.provenance, options.format);
    const sufficiency = storyMaterialSufficiency(material, options.recipe, options.format);
    priorSufficiency = sufficiency.sufficient;
  } catch (error) {
    // Persisted material failed structural validation (legacy shape, wrong
    // schema/version, or duplicate ids). Treat as incompatible; the repair
    // block below assigns material.
    priorValidationError = error instanceof Error ? error.message : "validation_failed";
    priorCompatibility = false;
    priorSufficiency = false;
    material = repairStoryMaterialFromRecipe(options.recipe, options.provenance, options.format);
  }

  if (priorCompatibility === false || priorSufficiency === false) {
    // PR8 (revised): repair via canonical recipe handles.
    // repairStoryMaterialFromRecipe self-validates and throws on structural
    // failure; this block also runs sufficiency on the repair output and
    // fails closed if the canonical recipe cannot supply enough material.
    const repairSufficiency = storyMaterialSufficiency(material, options.recipe, options.format);
    if (!repairSufficiency.sufficient) {
      // Fail closed: do NOT persist anything if the repair cannot satisfy
      // sufficiency. Throwing here keeps the run row in its pre-repair
      // state; the next resume will retry with the same recipe
      // (deterministic) and we do not leak a partial repair.
      throw new StoryMaterialSufficiencyError(repairSufficiency.reasons);
    }
    audit = {
      repairedAt: new Date().toISOString(),
      repairedFromRecipeHash: options.provenance.sourceRecipeHash,
      priorCompatibility,
      priorSufficiency,
      priorValidationError,
      repairSufficiencyRecipeDerivedItemCount: repairSufficiency.recipeDerivedItemCount,
      repairSufficiencyPlannerInventedItemCount: repairSufficiency.plannerInventedItemCount,
      repairSufficiencyCounts: repairSufficiency.counts,
    };
    // Persist the repaired material + audit BEFORE returning so a
    // downstream expandNovel failure or worker interruption cannot lose
    // the completed repair. The next resume will validate this persisted
    // material and skip the repair block above (no second persist).
    await options.updateRun({
      story_material: material,
      diagnostics: { storyMaterialRepair: audit, stage: "story_material_repaired" },
    });
  }

  return { material, audit };
}

export function recoverablePlanningModelID(
  requestJSON: unknown,
  recoveredProviderModel?: unknown,
): string | undefined {
  const requestModel = requestJSON && typeof requestJSON === "object"
    ? (requestJSON as Record<string, unknown>).modelID
    : undefined;
  if (typeof requestModel === "string" && requestModel.trim()) {
    return requestModel.trim();
  }
  if (typeof recoveredProviderModel === "string" && recoveredProviderModel.trim()) {
    return recoveredProviderModel.trim();
  }
  // There is no safe universal fallback for historical jobs. A legacy row
  // without a model and without a provider attempt must fail closed rather
  // than silently becoming a newer model.
  return undefined;
}

export function canonicalizeNewPlanningRequest(
  body: OutlineFromRecipeRequest,
): OutlineFromRecipeRequest {
  // Preserve an explicitly selected model. Older clients may omit modelID;
  // keep the historical Luna default only for those requests.
  if (typeof body.modelID === "string" && body.modelID.trim()) {
    return { ...body, modelID: body.modelID.trim() };
  }
  return { ...body, modelID: LEGACY_PLANNING_MODEL_ID };
}

export function isLegacyPlanningRequest(requestJSON: unknown): boolean {
  return !(requestJSON && typeof requestJSON === "object" &&
    typeof (requestJSON as Record<string, unknown>).modelID === "string" &&
    ((requestJSON as Record<string, unknown>).modelID as string).trim());
}

export interface PlanningIdentityResolution {
  canonicalBody: OutlineFromRecipeRequest;
  rawIdentity: { key: string; fingerprint: string };
  canonicalIdentity: { key: string; fingerprint: string };
  identity: { key: string; fingerprint: string };
  lookupKeys: string[];
  acceptedFingerprints: Set<string>;
}

export async function resolvePlanningRequestIdentity(
  body: OutlineFromRecipeRequest,
  existing?: { request_json?: unknown } | null,
): Promise<PlanningIdentityResolution> {
  const canonicalBody = canonicalizeNewPlanningRequest(body);
  const rawIdentity = await logicalSuggestionIdentity(body);
  const canonicalIdentity = await logicalSuggestionIdentity(canonicalBody);
  const persistedModelID = existing
    ? recoverablePlanningModelID(existing.request_json)
    : undefined;
  const reconnectIdentity = body.modelID === undefined && persistedModelID
    ? await logicalSuggestionIdentity({ ...body, modelID: persistedModelID })
    : null;
  const identity = reconnectIdentity ?? canonicalIdentity;
  const acceptedFingerprints = new Set([
    body.modelID === undefined ? rawIdentity.fingerprint : canonicalIdentity.fingerprint,
    ...(reconnectIdentity ? [reconnectIdentity.fingerprint] : []),
  ]);
  return {
    canonicalBody,
    rawIdentity,
    canonicalIdentity,
    identity,
    lookupKeys: Array.from(new Set([rawIdentity.key, canonicalIdentity.key])),
    acceptedFingerprints,
  };
}

/**
 * Rebuild the worker body from the durable run, never from a reconnect's
 * current preferences. Provider attempts are the only older durable record
 * of the model when request_json predates modelID.
 */
export async function recoverPersistedPlanningBody(
  db: any,
  run: { id: string; request_json?: unknown },
): Promise<OutlineFromRecipeRequest> {
  const stored = run.request_json && typeof run.request_json === "object"
    ? { ...(run.request_json as Record<string, unknown>) }
    : {};
  let recoveredProviderModel: string | undefined;
  if (isLegacyPlanningRequest(stored)) {
    const attempt = await db.from("generation_provider_attempts")
      .select("model_name")
      .eq("feature_run_id", run.id)
      .order("started_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    recoveredProviderModel = typeof attempt?.data?.model_name === "string"
      ? attempt.data.model_name
      : undefined;
  }
  const recoveredModel = recoverablePlanningModelID(
    stored,
    recoveredProviderModel,
  );
  if (recoveredModel) {
    if (recoveredProviderModel && recoveredModel === recoveredProviderModel) {
      // Map the recorded provider name to the canonical catalog ID without
      // requiring the historical row to remain enabled. The worker will then
      // reject an ineligible row instead of substituting another model.
      const catalog = await db.from("generation_models").select("id")
        .eq("provider", "openai")
        .eq("provider_model", recoveredProviderModel)
        .maybeSingle();
      stored.modelID = typeof catalog?.data?.id === "string"
        ? catalog.data.id
        : recoveredModel;
    } else {
      stored.modelID = recoveredModel;
    }
  }
  return stored as unknown as OutlineFromRecipeRequest;
}

export function validateRequest(req: unknown): string | null {
  if (!req || typeof req !== "object") return "request must be an object";
  const r = req as Partial<OutlineFromRecipeRequest>;
  const recipe = r.recipe;
  if (!recipe || typeof recipe !== "object") {
    return "canonical recipe payload required";
  }
  if (recipe.schema !== CANONICAL_RECIPE_SCHEMA) {
    return `recipe.schema must be ${CANONICAL_RECIPE_SCHEMA}`;
  }
  if (
    !recipe.project || typeof recipe.project.id !== "string" ||
    recipe.project.id.trim() === ""
  ) {
    return "recipe.project.id required";
  }
  if (
    !recipe.promptPack || typeof recipe.promptPack.id !== "string" ||
    recipe.promptPack.id.trim() === "" ||
    typeof recipe.promptPack.name !== "string" ||
    recipe.promptPack.name.trim() === ""
  ) {
    return "recipe.promptPack.id and recipe.promptPack.name required";
  }
  if (
    !r.arcTemplate || typeof r.arcTemplate.id !== "string" ||
    r.arcTemplate.id.trim() === "" || !Array.isArray(r.arcTemplate.beats) ||
    r.arcTemplate.beats.length === 0
  ) {
    return "arcTemplate.id and non-empty arcTemplate.beats required";
  }
  for (const field of [
    "selectedCharacters",
    "selectedRelationships",
    "selectedThemeQuestions",
    "selectedMotifs",
  ] as const) {
    const values = recipe[field];
    if (!Array.isArray(values)) return `recipe.${field} must be an array`;
    if (values.some((value) => !value || typeof value !== "object" || Array.isArray(value))) {
      return `recipe.${field} contains a missing or invalid selected entity`;
    }
  }
  if (r.requestedFormat !== undefined && !["novel", "shortStory", "other"].includes(r.requestedFormat)) return "requestedFormat must be novel, shortStory, or other";
  if (r.planningPath !== undefined && r.planningPath !== "legacy_v1" && r.planningPath !== INTEGRATED_BLUEPRINT_PATH) return "planningPath is unsupported";
  if (r.modelID !== undefined && (typeof r.modelID !== "string" || r.modelID.trim() === "")) return "modelID must be a non-empty catalog model ID";
  if (r.reasoningEffort !== undefined && !["low", "medium", "high"].includes(r.reasoningEffort as string)) return "reasoningEffort must be low, medium, or high";
  if (
    r.reasoningEffort !== undefined &&
    (typeof r.modelID !== "string" ||
      !["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra", "grok-4.3", "grok-4.7"].includes(r.modelID.trim().toLowerCase()))
  ) return "reasoningEffort is not supported for the selected model";
  if (r.idempotencyKey !== undefined && (typeof r.idempotencyKey !== "string" || r.idempotencyKey.trim() === "" || r.idempotencyKey.length > 512)) return "idempotencyKey must be a non-empty string of at most 512 characters";
  if (r.storyMaterialEnrichment) {
    try {
      validateStoryMaterialEnrichment(
        normalizeProviderStoryMaterialItemIDs(
          downgradeUnverifiedProviderRecipeReferences(r.storyMaterialEnrichment, r.recipe as CanonicalRecipeEnvelope),
        ),
        { allowMissingProvenance: true },
      );
    } catch (error) {
      return error instanceof Error ? error.message : "invalid story material enrichment";
    }
  }
  if (
    r.arcTemplate.beats.some((beat) =>
      !beat || typeof beat.id !== "string" || beat.id.trim() === ""
    )
  ) {
    return "arcTemplate.beats must have non-empty ids";
  }
  // PR 4: format-level check for canonical identity fields. The actual
  // ownership/lineage validation runs in the POST handler with a DB lookup,
  // pre-billable, because validateRequest is pure.
  if (r.outline_id !== undefined) {
    if (typeof r.outline_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.outline_id)) {
      return "outline_id must be a UUID string when present";
    }
  }
  if (r.project_lineage_id !== undefined) {
    if (typeof r.project_lineage_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.project_lineage_id)) {
      return "project_lineage_id must be a UUID string when present";
    }
  }
  return null;
}

export function projectedTokenRange(suggestions: Array<{ container: string }>): [number, number] {
  return suggestions.reduce<[number, number]>((range, suggestion) => {
    const [min, max] = CONTAINER_EXPECTED_RANGES[suggestion.container] ?? [800, 1800];
    return [range[0] + min, range[1] + max];
  }, [0, 0]);
}

export type PlannedSectionLike = {
  container?: string | null;
  targetWords?: number | null;
  plannedWordRange?: { minWords?: number; maxWords?: number; targetWords?: number | null } | null;
};

export function projectedExpectedTokens(suggestions: PlannedSectionLike[]): number {
  // Provider and legacy telemetry only. Do not use these token estimates to
  // authorize a novel's planned word length.
  return suggestions.reduce((total, suggestion) => {
    const [min, max] = CONTAINER_EXPECTED_RANGES[suggestion.container ?? ""] ?? [800, 1800];
    return total + (min + max) / 2;
  }, 0);
}

export function projectedExpectedWords(suggestions: PlannedSectionLike[]): number {
  return suggestions.reduce((total, suggestion) => {
    const explicitTarget = suggestion.targetWords ?? suggestion.plannedWordRange?.targetWords;
    if (typeof explicitTarget === "number" && Number.isFinite(explicitTarget) && explicitTarget > 0) {
      return total + explicitTarget;
    }
    const container = suggestion.container ?? "";
    if (Object.hasOwn(NOVEL_CONTAINER_WORD_TARGETS, container)) {
      return total + authoritativePlannedWords(suggestion);
    }
    // Existing non-novel/legacy section types retain their historical estimate.
    const [min, max] = CONTAINER_EXPECTED_RANGES[container] ?? [800, 1800];
    return total + (min + max) / (2 * TOKENS_PER_WORD);
  }, 0);
}

export interface NovelScaleEvaluation {
  projectedTokens: number;
  projectedWords: number;
  minimumWords: number;
  preferredMinimumWords: number;
  maximumWords: number;
  deficitTokens: number;
  meetsMinimum: boolean;
  meetsPreferredMinimum: boolean;
  exceedsMaximum: boolean;
}

/**
 * The single authoritative novel-scale evaluator. It evaluates the complete
 * planned outline: persisted/accepted sections plus newly generated delta.
 * Every planning and terminal completion decision must use this result rather
 * than section-count guesses.
 */
export function evaluateNovelScale(
  suggestions: PlannedSectionLike[],
  existingSections: PlannedSectionLike[] = [],
): NovelScaleEvaluation {
  const projectedWords = projectedExpectedWords([...existingSections, ...suggestions]);
  // Tokens are derived for backward-compatible diagnostics/provider budgeting.
  // They are never the authority for passing or failing the novel word target.
  const projectedTokens = projectedWords * TOKENS_PER_WORD;
  const deficitTokens = Math.max(0, NOVEL_PREFERRED_MIN_WORDS - projectedWords) * TOKENS_PER_WORD;
  return {
    projectedTokens,
    projectedWords,
    minimumWords: NOVEL_PREFERRED_MIN_WORDS,
    preferredMinimumWords: NOVEL_PREFERRED_MIN_WORDS,
    maximumWords: NOVEL_MAX_WORDS,
    deficitTokens,
    meetsMinimum: projectedWords >= NOVEL_PREFERRED_MIN_WORDS,
    meetsPreferredMinimum: projectedWords >= NOVEL_PREFERRED_MIN_WORDS,
    exceedsMaximum: projectedWords > NOVEL_ACCEPTED_MAX_WORDS,
  };
}


/**
 * Provider dispatch is never useful if no permitted novel section can fit the
 * remaining accepted projection. The grace ceiling accommodates existing
 * midpoint drift but does not authorize repeated attempts beyond it.
 * Check before any paid expansion and again after every accepted addition.
 */
export function canFitNovelExpansion(
  suggestions: PlannedSectionLike[],
  existingSections: PlannedSectionLike[] = [],
): boolean {
  if (suggestions.length + existingSections.length >= MAX_PLANNED_SECTIONS) return false;
  const remainingWords = NOVEL_ACCEPTED_MAX_WORDS -
    evaluateNovelScale(suggestions, existingSections).projectedWords;
  return remainingWords >= Math.min(...Object.values(NOVEL_CONTAINER_WORD_TARGETS));
}

export function needsNovelExpansion(
  suggestions: PlannedSectionLike[],
  existingSections: PlannedSectionLike[] = [],
): boolean {
  return evaluateNovelScale(suggestions, existingSections).projectedWords < NOVEL_EXPANSION_MIN_WORDS;
}

const EXPANSION_SCHEMA = {
  type: "object",
  properties: {
    suggestions: {
      // Beat-local passes may legitimately have no distinct material to add.
      type: "array", minItems: 0, maxItems: MAX_PLANNED_SECTIONS,
      items: {
        type: "object", additionalProperties: false,
        properties: {
          title: { type: "string", minLength: 1, maxLength: 120 },
          summary: { type: "string", minLength: 1, maxLength: 2000 },
          container: { type: "string", enum: ["beat", "moment", "vignette", "microScene", "scene", "developedScene", "setPiece", "sceneSequence", "shortStory", "chapter", "episode"] },
          pov: { type: "string", enum: ["firstPerson", "secondPerson", "thirdPersonLimited", "thirdPersonOmniscient"] },
          terminalBeat: { type: "string", minLength: 1, maxLength: 500, description: "The concrete closing dramatic action or moment of this added section; never a Story Arc ID, beat label, or END." },
          entryState: { type: "string", minLength: 1, maxLength: 1200 },
          dramaticEvent: { type: "string", minLength: 1, maxLength: 2000 },
          resultingChange: { type: "string", minLength: 1, maxLength: 1200 },
          terminalState: { type: "string", minLength: 1, maxLength: 1200 },
          dramaticFunction: { type: "string", enum: DRAMATIC_FUNCTIONS },
          arcObligationEvidence: { type: "object", additionalProperties: { type: "array", items: { type: "object", properties: { field: { type: "string", enum: ["dramaticEvent", "resultingChange", "terminalState"] }, quote: { type: "string", minLength: 1, maxLength: 1200 } }, required: ["field", "quote"], additionalProperties: false } } },
          storyArcBeatID: { type: "string" },
          insertAfterTitle: { type: ["string", "null"] },
          recipeRequirementIDs: { type: "array", minItems: 0, maxItems: 50, items: { type: "string", minLength: 1 } },
        },
        required: ["title", "summary", "container", "pov", "terminalBeat", "entryState", "dramaticEvent", "resultingChange", "terminalState", "dramaticFunction", "storyArcBeatID", "insertAfterTitle", "recipeRequirementIDs"],
      },
    },
  },
  required: ["suggestions"], additionalProperties: false,
} as const;

/** Beat-local expansion uses the same server-owned contract as first-pass generation. */
export function buildExpansionResponseSchema(
  contract?: ArcRoleContract,
  requestedFormat: StoryMaterialFormat = "other",
  obligations: RecipeObligation[] = [],
) {
  const dramaticFunction = contract?.allowedFunctions ?? [...DRAMATIC_FUNCTIONS];
  const allowedContainers = requestedFormat === "novel" ? [...NOVEL_LEAF_CONTAINERS] : EXPANSION_SCHEMA.properties.suggestions.items.properties.container.enum;
  const recipeRequirementIDs = obligations.length > 0
    ? {
      ...EXPANSION_SCHEMA.properties.suggestions.items.properties.recipeRequirementIDs,
      items: {
        type: "string",
        minLength: 1,
        enum: obligations.map((obligation) => obligation.id),
      },
    }
    : EXPANSION_SCHEMA.properties.suggestions.items.properties.recipeRequirementIDs;
  const { arcObligationEvidence: _ignoredExpansionEvidence, ...expansionProperties } =
    EXPANSION_SCHEMA.properties.suggestions.items.properties;
  return {
    ...EXPANSION_SCHEMA,
    properties: {
      suggestions: {
        ...EXPANSION_SCHEMA.properties.suggestions,
        items: {
          ...EXPANSION_SCHEMA.properties.suggestions.items,
          properties: {
            ...expansionProperties,
            dramaticFunction: { type: "string", enum: dramaticFunction },
            container: { type: "string", enum: allowedContainers },
            recipeRequirementIDs,
          },
          required: EXPANSION_SCHEMA.properties.suggestions.items.required,
        },
      },
    },
  };
}

export type ExpansionAddition = Suggestion & { insertAfterTitle: string | null };

export interface ExpansionAttemptDiagnostic {
  beatID?: string;
  round: number;
  sectionCountBefore: number;
  projectedTokensBefore: number;
  returnedCount: number;
  acceptedCount?: number;
  rejectedCount?: number;
  candidateTitles: string[];
  candidateContainers: string[];
  projectedTokensAfter: number;
  status: "accepted" | "rejected";
  budgetTruncated?: boolean;
  error?: string;
}

export class ExpansionValidationError extends Error {
  readonly attempt?: ExpansionAttemptDiagnostic;

  constructor(message: string, attempt?: ExpansionAttemptDiagnostic) {
    super(message);
    this.name = "ExpansionValidationError";
    this.attempt = attempt;
  }
}

export function fitExpansionAdditionsToBudget(
  current: Suggestion[],
  additions: ExpansionAddition[],
  existingSections: PlannedSectionLike[],
  context: { round: number; beatID?: string },
): { additions: ExpansionAddition[]; attempt: ExpansionAttemptDiagnostic } {
  let accepted: ExpansionAddition[] = [];
  let merged = current;
  for (const addition of additions) {
    const candidate = mergeExpansionAdditions(merged, [addition]);
    if (candidate.length > MAX_PLANNED_SECTIONS || evaluateNovelScale(candidate, existingSections).exceedsMaximum) break;
    accepted = [...accepted, addition];
    merged = candidate;
  }
  const rejectedCount = Math.max(0, additions.length - accepted.length);
  const attempt: ExpansionAttemptDiagnostic = {
    round: context.round,
    beatID: context.beatID,
    sectionCountBefore: current.length,
    projectedTokensBefore: evaluateNovelScale(current, existingSections).projectedTokens,
    returnedCount: additions.length,
    acceptedCount: accepted.length,
    rejectedCount,
    candidateTitles: additions.slice(0, 50).map((addition) => addition.title),
    candidateContainers: additions.slice(0, 50).map((addition) => addition.container),
    projectedTokensAfter: evaluateNovelScale(merged, existingSections).projectedTokens,
    status: accepted.length > 0 ? "accepted" : "rejected",
    ...(rejectedCount > 0 ? {
      budgetTruncated: true,
      error: `budget truncated ${rejectedCount} expansion addition${rejectedCount === 1 ? "" : "s"} at the ${NOVEL_MAX_WORDS.toLocaleString()}-word hard cap`,
    } : {}),
  };
  // A well-formed addition that does not fit the novel budget is NOT a
  // provider validation failure. Throwing here causes the billable caller to
  // retry the same impossible budget dozens of times. Keep the rejected
  // attempt in diagnostics and finish the expansion pass without another call.
  return { additions: accepted, attempt };
}

export type NovelPlanningFailureCode = "failed_under_target" | "failed_over_target" | "failed_expansion";

export class RecipeObligationValidationError extends Error {
  readonly code = "missing_recipe_obligations";
}

const OBLIGATION_REPAIR_SECTION_PROPERTIES = {
  title: { type: "string", minLength: 1, maxLength: 120 },
  summary: { type: "string", minLength: 1, maxLength: 2000 },
  container: { type: "string", enum: ["beat", "moment", "vignette", "microScene", "scene", "developedScene", "setPiece", "sceneSequence", "shortStory", "chapter", "episode"] },
  pov: { type: "string", enum: ["firstPerson", "secondPerson", "thirdPersonLimited", "thirdPersonOmniscient"] },
  terminalBeat: { type: "string", minLength: 1, maxLength: 500, description: "The concrete closing dramatic action or moment of this repaired section; never a Story Arc ID, beat label, or END." },
  entryState: { type: "string", minLength: 1, maxLength: 1200 },
  dramaticEvent: { type: "string", minLength: 1, maxLength: 2000 },
  resultingChange: { type: "string", minLength: 1, maxLength: 1200 },
  terminalState: { type: "string", minLength: 1, maxLength: 1200 },
  dramaticFunction: { type: "string", enum: [...DRAMATIC_FUNCTIONS] },
  storyArcBeatID: { type: "string" },
  recipeRequirementIDs: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1 } },
} as const;

export function buildObligationRepairResponseSchema(
  beatIds: Set<string>,
  obligations: RecipeObligation[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
) {
  const allowedFunctions = [...new Set(template.beats.flatMap((beat) => arcRoleContract(beat, template.name).allowedFunctions))];
  return {
    type: "object",
    properties: {
      operations: {
        type: "array",
        minItems: 1,
        maxItems: 3,
        items: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["add", "replace"] },
            replaceIndex: { type: ["integer", "null"], minimum: 0 },
            section: {
              type: "object",
              properties: {
                ...OBLIGATION_REPAIR_SECTION_PROPERTIES,
                dramaticFunction: { type: "string", enum: allowedFunctions },
                storyArcBeatID: { type: "string", enum: [...beatIds] },
                recipeRequirementIDs: {
                  type: "array",
                  minItems: 1,
                  maxItems: 50,
                  items: { type: "string", enum: obligations.map((obligation) => obligation.id) },
                },
              },
              required: Object.keys(OBLIGATION_REPAIR_SECTION_PROPERTIES),
              additionalProperties: false,
            },
          },
          required: ["action", "replaceIndex", "section"],
          additionalProperties: false,
        },
      },
    },
    required: ["operations"],
    additionalProperties: false,
  } as const;
}

export const OBLIGATION_REPAIR_SCHEMA = buildObligationRepairResponseSchema(
  new Set(["beat"]),
  [{ id: "obligation", classification: "required" } as unknown as RecipeObligation],
  { name: "repair", beats: [{ id: "beat", role: "setup", label: "Beat", description: "Beat" }] },
);

export function mergeObligationRepairOperations(
  current: Suggestion[],
  parsed: any,
  beatIds: Set<string>,
  obligations: RecipeObligation[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): Suggestion[] {
  if (!parsed || !Array.isArray(parsed.operations)) throw new RecipeObligationValidationError("missing_recipe_obligations: repair response missing operations");
  const result = current.map((section) => ({ ...section }));
  for (const operation of parsed.operations) {
    const index = operation.action === "replace" ? operation.replaceIndex : -1;
    if (operation.action === "replace" && (!Number.isInteger(index) || index < 0 || index >= result.length)) {
      throw new RecipeObligationValidationError("missing_recipe_obligations: repair target section index out of range");
    }
    if (operation.action === "replace" && operation.section?.storyArcBeatID !== result[index].storyArcBeatID) {
      throw new RecipeObligationValidationError("missing_recipe_obligations: replacement must preserve the target section's story arc beat");
    }
    const validated = validateSuggestions({ suggestions: [operation.section] }, beatIds, undefined, obligations, template).suggestions[0];
    if (!validated) throw new RecipeObligationValidationError("missing_recipe_obligations: repair returned no valid section");
    if (operation.action === "add") {
      if (result.some((section) => section.title === validated.title)) throw new RecipeObligationValidationError("missing_recipe_obligations: repair added duplicate section");
      result.push(validated);
    } else result[index] = validated;
  }
  const normalized = mergeSuggestionsByBeatOrder(template.beats.map((beat) => beat.id), result, []);
  try {
    // Operation sections are obligation-validated individually above. Re-run
    // only the structural contract here because persisted first-pass sections
    // may legitimately carry an omitted/empty recipeRequirementIDs field.
    validateSuggestions({ suggestions: normalized }, beatIds, allocation, [], template);
    return normalized;
  } catch (error) {
    throw new RecipeObligationValidationError(`missing_recipe_obligations: repair violated the structural plan: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function buildObligationRepairPrompt(req: OutlineFromRecipeRequest, current: Suggestion[], existing: ExistingSectionBlob[], missing: RecipeObligation[]) {
  return {
    system: `${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}\n\nRepair only the missing required recipe obligations. Add one focused section or replace one appropriate section by its zero-based replaceIndex; never delete, move unrelated sections, drop covered obligations, use unknown IDs, replace by title, or violate Story Arc contracts.`,
    user: JSON.stringify({ recipe: req.recipe, arc: req.arcTemplate, existingAcceptedSections: existing, currentSuggestions: current.map((section, replaceIndex) => ({ replaceIndex, section })), missingRequiredObligations: missing }),
  };
}

export interface ObligationRepairCheckpoint {
  artifact?: { content: string; hash: string; attemptKey: string; finishReason?: string };
  persist: (artifact: { content: string; hash: string; attemptKey: string; finishReason?: string }) => Promise<void>;
}

export async function repairRequiredRecipeObligations(current: Suggestion[], req: OutlineFromRecipeRequest, obligations: RecipeObligation[], billableCall: SuggestionLLMCall, allocation?: Map<string, Allocation>, checkpoint?: ObligationRepairCheckpoint): Promise<{ suggestions: Suggestion[]; missing: RecipeObligation[] }> {
  const before = obligationCoverage([...(req.existingSections ?? []), ...current], obligations);
  if (!before.missingRequired.length) return { suggestions: current, missing: [] };
  const prompt = buildObligationRepairPrompt(req, current, req.existingSections ?? [], before.missingRequired);
  const responseSchema = buildObligationRepairResponseSchema(new Set(req.arcTemplate.beats.map((beat) => beat.id)), obligations, req.arcTemplate);
  let raw: SuggestionLLMResult;
  if (checkpoint?.artifact) {
    raw = { content: checkpoint.artifact.content, creditCostCharged: 0, remainingCredits: 0, finishReason: checkpoint.artifact.finishReason, attemptKey: checkpoint.artifact.attemptKey };
  } else {
    raw = await billableCall(prompt.system, prompt.user, 8000, { type: "json_schema", json_schema: { name: "outline_required_obligation_repair", strict: true, schema: responseSchema } }, "outline-obligation-repair", (content, finishReason) => {
      const repaired = mergeObligationRepairOperations(current, parseOutlineJSON(content, finishReason), new Set(req.arcTemplate.beats.map((beat) => beat.id)), obligations, req.arcTemplate, allocation);
      if (repaired.length > MAX_PLANNED_SECTIONS) throw new RecipeObligationValidationError("missing_recipe_obligations: repair exceeded section safety cap");
      return content;
    }, undefined, "outline-obligation-repair", async (content, providerResult, context) => {
      const artifact = { content, hash: await sha256Hex(content), attemptKey: context.attemptKey, finishReason: providerResult.finishReason };
      if (checkpoint) await checkpoint.persist(artifact);
    });
  }
  const repaired = mergeObligationRepairOperations(current, parseOutlineJSON(raw.content, raw.finishReason), new Set(req.arcTemplate.beats.map((beat) => beat.id)), obligations, req.arcTemplate, allocation);
  return { suggestions: repaired, missing: obligationCoverage([...(req.existingSections ?? []), ...repaired], obligations).missingRequired };
}

export class NovelScalePlanningError extends Error {
  readonly code: NovelPlanningFailureCode;

  constructor(code: NovelPlanningFailureCode, message: string) {
    super(message);
    this.name = "NovelScalePlanningError";
    this.code = code;
  }
}

export interface ExpansionRoundDiagnostic {
  round: number;
  sectionCountBefore: number;
  projectedTokensBefore: number;
  projectedWordsBefore: number;
  additionsReturned: number;
  sectionCountAfter: number;
  projectedTokensAfter: number;
  projectedWordsAfter: number;
  remainingEstimatedDeficitTokens: number;
  status: "completed" | "invalid" | "capped";
  error?: string;
  attempts?: ExpansionAttemptDiagnostic[];
}

export interface ProgressiveExpansionResult {
  suggestions: Suggestion[];
  warnings: string[];
  diagnostics: ExpansionRoundDiagnostic[];
}

export interface ExpansionAdditionsResult {
  additions: ExpansionAddition[];
  attempt?: ExpansionAttemptDiagnostic;
}

export interface ExpansionBeatContext {
  beatID: string;
  beatLabel?: string;
  beatDescription?: string;
  currentSections: Suggestion[];
  projectedTokens: number;
  projectedWords: number;
}

export interface ProgressiveExpansionOptions {
  existingSections?: PlannedSectionLike[];
  startRound?: number;
  startBeatIndex?: number;
  priorDiagnostics?: ExpansionRoundDiagnostic[];
  /** Required structural coverage is a hard gate, not optional quality work. */
  coverageGate?: (suggestions: Suggestion[]) => boolean;
  qualityGate?: (suggestions: Suggestion[]) => boolean;
  /** In beat-local repair, skip beats that have no remaining deficit. */
  shouldExpandBeat?: (suggestions: Suggestion[], beatID: string) => boolean;
  beats?: Array<{ id: string; label?: string; description?: string }>;
  onBeat?: (
    round: number,
    nextBeatIndex: number,
    current: Suggestion[],
    diagnostics: ExpansionRoundDiagnostic[],
  ) => Promise<void> | void;
}

export interface ExpansionCheckpoint {
  stage: "expansion";
  nextRound: number;
  nextBeatIndex: number;
  scale: NovelScaleEvaluation;
  expansionRounds: ExpansionRoundDiagnostic[];
}

export function buildExpansionCheckpoint(
  suggestions: Suggestion[],
  existingSections: PlannedSectionLike[],
  expansionRounds: ExpansionRoundDiagnostic[],
  cursor: { nextRound?: number; nextBeatIndex?: number } = {},
): ExpansionCheckpoint {
  const completedRounds = expansionRounds
    .filter((diagnostic) => diagnostic.status === "completed")
    .map((diagnostic) => diagnostic.round);
  const lastCompletedRound = completedRounds.length > 0
    ? Math.max(...completedRounds)
    : 0;
  return {
    stage: "expansion",
    nextRound: cursor.nextRound ?? Math.max(1, lastCompletedRound + 1),
    nextBeatIndex: cursor.nextBeatIndex ?? 0,
    scale: evaluateNovelScale(suggestions, existingSections),
    expansionRounds,
  };
}

export interface ExpansionResumeState {
  suggestions: Suggestion[];
  startRound: number;
  startBeatIndex: number;
  priorDiagnostics: ExpansionRoundDiagnostic[];
}

/**
 * A failed expansion may be resumed after credits are added. The durable
 * expansion checkpoint proves earlier paid stages are complete, so retrying
 * this identity does not replay or double-charge them.
 */
export function isRetryableInsufficientCreditFailure(run: {
  status?: unknown;
  error_code?: unknown;
  credit_cost_charged?: unknown;
  planning_state?: unknown;
}): boolean {
  if (run.status !== "failed" || run.error_code !== "insufficient_credits") return false;
  if (!(Number(run.credit_cost_charged ?? 0) > 0)) return false;
  const planningState = run.planning_state;
  if (!planningState || typeof planningState !== "object" || Array.isArray(planningState)) return false;
  const nextAction = (planningState as { nextAction?: unknown }).nextAction;
  return typeof nextAction === "string" && nextAction.length > 0;
}

export function isRetryableExpansionFailure(run: {
  status?: unknown;
  error_code?: unknown;
  suggestions?: unknown;
  diagnostics?: unknown;
  planning_state?: unknown;
}): boolean {
  const planningState = run.planning_state;
  if (planningState && typeof planningState === "object" &&
      (planningState as { phase?: unknown; nextAction?: unknown }).phase === "failed" &&
      (planningState as { nextAction?: unknown }).nextAction === "allocation-repair-exhausted") return false;
  if (run.diagnostics && typeof run.diagnostics === "object" &&
      (run.diagnostics as { failureStage?: unknown }).failureStage === "allocation_repair_exhausted") return false;
  return run.status === "failed" &&
    (run.error_code === "failed_expansion" || run.error_code === "insufficient_credits") &&
    Array.isArray(run.suggestions) && run.suggestions.length > 0 &&
    expansionResumeState(run) !== null;
}

export function expansionResumeState(run: {
  suggestions?: unknown;
  diagnostics?: unknown;
}): ExpansionResumeState | null {
  if (!Array.isArray(run.suggestions) || !run.diagnostics || typeof run.diagnostics !== "object") return null;
  const checkpoint = (run.diagnostics as { expansionCheckpoint?: unknown }).expansionCheckpoint;
  if (!checkpoint || typeof checkpoint !== "object" || (checkpoint as { stage?: unknown }).stage !== "expansion") return null;
  const rawRounds = (checkpoint as { expansionRounds?: unknown }).expansionRounds;
  const priorDiagnostics = Array.isArray(rawRounds)
    ? rawRounds.filter((diagnostic): diagnostic is ExpansionRoundDiagnostic =>
      Boolean(diagnostic) && typeof diagnostic === "object" &&
      ["completed", "capped"].includes(String((diagnostic as { status?: unknown }).status))
    )
    : [];
  const requestedStartRound = Number((checkpoint as { nextRound?: unknown }).nextRound);
  const startRound = Number.isInteger(requestedStartRound) && requestedStartRound > 0
    ? requestedStartRound
    : Math.max(1, priorDiagnostics.reduce((max, diagnostic) => Math.max(max, diagnostic.round + 1), 1));
  return {
    suggestions: run.suggestions as Suggestion[],
    startRound,
    startBeatIndex: Number.isInteger(Number((checkpoint as { nextBeatIndex?: unknown }).nextBeatIndex))
      ? Math.max(0, Number((checkpoint as { nextBeatIndex?: unknown }).nextBeatIndex))
      : 0,
    priorDiagnostics,
  };
}

export async function progressivelyExpandOutline(
  initial: Suggestion[],
  beatIds: Set<string>,
  expand: (current: Suggestion[], context: ExpansionPromptContext, beat?: ExpansionBeatContext) => Promise<ExpansionAddition[] | ExpansionAdditionsResult>,
  onRound?: (diagnostic: ExpansionRoundDiagnostic, all: ExpansionRoundDiagnostic[], current: Suggestion[]) => Promise<void> | void,
  options: ProgressiveExpansionOptions = {},
): Promise<ProgressiveExpansionResult> {
  let suggestions = [...initial];
  const existingSections = options.existingSections ?? [];
  const diagnostics: ExpansionRoundDiagnostic[] = [...(options.priorDiagnostics ?? [])];
  const warnings: string[] = [];
  const startRound = Math.max(1, options.startRound ?? 1);
  const shouldContinueDevelopment = (current: Suggestion[]) => {
    const scale = evaluateNovelScale(current, existingSections);
    return !scale.exceedsMaximum && canFitNovelExpansion(current, existingSections) && (
      needsNovelExpansion(current, existingSections) ||
      options.coverageGate?.(current) === true ||
      options.qualityGate?.(current) === true
    );
  };
  for (let round = startRound; round <= MAX_EXPANSION_ROUNDS && shouldContinueDevelopment(suggestions); round++) {
    const projectedTokensBefore = evaluateNovelScale(suggestions, existingSections).projectedTokens;
    const before: ExpansionPromptContext = {
      round,
      projectedTokens: projectedTokensBefore,
      projectedWords: projectedTokensBefore / TOKENS_PER_WORD,
      desiredWords: NOVEL_TARGET_WORDS,
      remainingDeficitTokens: evaluateNovelScale(suggestions, existingSections).deficitTokens,
    };
    let roundSuggestions = suggestions;
    const roundStartSuggestions = suggestions;
    let additionsReturned = 0;
    let hitCap = false;
    const attempts: ExpansionAttemptDiagnostic[] = [];
    try {
      // Once required coverage is satisfied, optional length development is
      // global; it must not revisit every beat as if still missing coverage.
      const targetBeats = options.beats?.length && options.coverageGate?.(roundSuggestions) !== false
        ? options.beats
        : [undefined];
      const firstBeatIndex = round === startRound ? Math.max(0, options.startBeatIndex ?? 0) : 0;
      for (let beatIndex = firstBeatIndex; beatIndex < targetBeats.length; beatIndex++) {
        const beat = targetBeats[beatIndex];
        if (!shouldContinueDevelopment(roundSuggestions)) break;
        if (beat && options.coverageGate?.(roundSuggestions) === false) break;
        if (beat && options.shouldExpandBeat?.(roundSuggestions, beat.id) === false) continue;
        const beatContext = beat
          ? {
            beatID: beat.id,
            beatLabel: beat.label,
            beatDescription: beat.description,
            currentSections: roundSuggestions.filter((section) => section.storyArcBeatID === beat.id),
            projectedTokens: projectedExpectedTokens(roundSuggestions.filter((section) => section.storyArcBeatID === beat.id)),
            projectedWords: projectedExpectedTokens(roundSuggestions.filter((section) => section.storyArcBeatID === beat.id)) / TOKENS_PER_WORD,
          }
          : undefined;
        const expansionResult = await expand(roundSuggestions, {
          ...before,
          projectedTokens: evaluateNovelScale(roundSuggestions, existingSections).projectedTokens,
          projectedWords: evaluateNovelScale(roundSuggestions, existingSections).projectedWords,
          remainingDeficitTokens: evaluateNovelScale(roundSuggestions, existingSections).deficitTokens,
        }, beatContext);
        const additions = Array.isArray(expansionResult) ? expansionResult : expansionResult.additions;
        if (!Array.isArray(expansionResult) && expansionResult.attempt) attempts.push(expansionResult.attempt);
        if (beatContext && additions.some((addition) => addition.storyArcBeatID !== beatContext.beatID)) {
          throw new ExpansionValidationError(`beat-local expansion returned a section for another beat; expected ${beatContext.beatID}`);
        }
        const merged = mergeExpansionAdditions(roundSuggestions, additions);
        if (merged.length > MAX_PLANNED_SECTIONS || evaluateNovelScale(merged, existingSections).exceedsMaximum) {
          hitCap = true;
          break;
        }
        if (Array.isArray(expansionResult)) attempts.push({
          beatID: beat?.id,
          round,
          sectionCountBefore: roundSuggestions.length,
          projectedTokensBefore: evaluateNovelScale(roundSuggestions, existingSections).projectedTokens,
          returnedCount: additions.length,
          acceptedCount: additions.length,
          candidateTitles: additions.slice(0, 50).map((addition) => addition.title),
          candidateContainers: additions.slice(0, 50).map((addition) => addition.container),
          projectedTokensAfter: evaluateNovelScale(merged, existingSections).projectedTokens,
          status: "accepted",
        });
        roundSuggestions = merged;
        suggestions = roundSuggestions;
        additionsReturned += additions.length;
        await options.onBeat?.(round, beatIndex + 1, roundSuggestions, diagnostics);
      }
      const overCap = hitCap || roundSuggestions.length > MAX_PLANNED_SECTIONS;
      const accepted = overCap ? suggestions : roundSuggestions;
      const projectedTokensAfter = evaluateNovelScale(accepted, existingSections).projectedTokens;
      const diagnostic: ExpansionRoundDiagnostic = {
        round, sectionCountBefore: roundStartSuggestions.length, projectedTokensBefore,
        projectedWordsBefore: projectedTokensBefore / TOKENS_PER_WORD,
        additionsReturned: overCap ? 0 : additionsReturned, sectionCountAfter: accepted.length,
        projectedTokensAfter, projectedWordsAfter: projectedTokensAfter / TOKENS_PER_WORD,
        remainingEstimatedDeficitTokens: evaluateNovelScale(accepted, existingSections).deficitTokens,
        status: overCap || accepted.length >= MAX_PLANNED_SECTIONS ? "capped" : "completed",
        attempts,
        ...(overCap ? { error: `global ${MAX_PLANNED_SECTIONS}-section safety cap reached` } : {}),
      };
      suggestions = accepted;
      diagnostics.push(diagnostic);
      await onRound?.(diagnostic, diagnostics, suggestions);
      if (overCap || roundSuggestions.length >= MAX_PLANNED_SECTIONS) {
        warnings.push(`Outline expansion stopped at the global ${MAX_PLANNED_SECTIONS}-section safety cap.`);
        break;
      }
      if (additionsReturned === 0) break;
    } catch (error) {
      if (!(error instanceof ExpansionValidationError)) throw error;
      const recordedAttempts = [
        ...attempts,
        ...(error.attempt ? [error.attempt] : []),
      ];
      const diagnostic: ExpansionRoundDiagnostic = {
        round, sectionCountBefore: roundStartSuggestions.length, projectedTokensBefore,
        projectedWordsBefore: projectedTokensBefore / TOKENS_PER_WORD,
        additionsReturned: recordedAttempts.reduce((total, attempt) => total + attempt.returnedCount, 0),
        sectionCountAfter: roundSuggestions.length,
        projectedTokensAfter: evaluateNovelScale(roundSuggestions, existingSections).projectedTokens,
        projectedWordsAfter: evaluateNovelScale(roundSuggestions, existingSections).projectedWords,
        remainingEstimatedDeficitTokens: evaluateNovelScale(roundSuggestions, existingSections).deficitTokens,
        status: "invalid", error: error.message.slice(0, 500),
        attempts: recordedAttempts,
      };
      suggestions = roundSuggestions;
      diagnostics.push(diagnostic);
      await onRound?.(diagnostic, diagnostics, suggestions);
      if (!needsNovelExpansion(suggestions, existingSections)) {
        warnings.push("Optional novel expansion was skipped after a validation mismatch; the durable outline is within the 2% length tolerance.");
        break;
      }
      throw new NovelScalePlanningError(
        "failed_expansion",
        `Novel expansion failed validation in round ${round}; the outline remains below the 2% tolerance for the ${NOVEL_PREFERRED_MIN_WORDS.toLocaleString()}-word preferred planning target.`,
      );
    }
  }
  const finalScale = evaluateNovelScale(suggestions, existingSections);
  if (needsNovelExpansion(suggestions, existingSections)) {
    throw new NovelScalePlanningError(
      "failed_under_target",
      `Novel outline remains below the 2% tolerance for the ${NOVEL_PREFERRED_MIN_WORDS.toLocaleString()}-word preferred planning target after ${diagnostics.length} expansion round${diagnostics.length === 1 ? "" : "s"}.`,
    );
  }
  if (finalScale.exceedsMaximum) {
    throw new NovelScalePlanningError(
      "failed_over_target",
      `Novel outline exceeds the ${NOVEL_ACCEPTED_MAX_WORDS.toLocaleString()}-word accepted ceiling after ${diagnostics.length} expansion round${diagnostics.length === 1 ? "" : "s"}.`,
    );
  }
  return { suggestions, warnings: [...new Set(warnings)], diagnostics };
}


export interface ExpansionPromptContext {
  round: number;
  projectedTokens: number;
  projectedWords: number;
  desiredWords: [number, number];
  remainingDeficitTokens: number;
  beat?: ExpansionBeatContext;
}


export function plannedWordRangeForContainer(container: string): { minWords: number; maxWords: number } {
  // Preserve the published generation section-range contract for existing
  // checkpoints. New novel ALLOCATION lengths are separately word-authoritative.
  const [minTokens, maxTokens] = CONTAINER_EXPECTED_RANGES[container] ?? [800, 1800];
  return {
    minWords: Math.max(1, Math.round(minTokens / TOKENS_PER_WORD)),
    maxWords: Math.max(1, Math.round(maxTokens / TOKENS_PER_WORD)),
  };
}

export function findUnusedStoryMaterial(
  current: Suggestion[],
  storyMaterial?: StoryMaterialEnrichment,
  materialIDs?: string[],
): StoryMaterialItem[] {
  if (!storyMaterial) return [];
  const usedText = current.map(contractText).join(" ");
  const allowed = materialIDs ? new Set(materialIDs) : null;
  return STORY_MATERIAL_CATEGORIES.flatMap((category) => storyMaterial[category])
    .filter((item) => {
      if (allowed && !allowed.has(item.id)) return false;
      const labelTokens = contentTokens(item.label);
      if (labelTokens.size === 0) return true;
      return !Array.from(labelTokens).some((token) => usedText.includes(token));
    });
}

export function buildExpansionPrompt(
  req: OutlineFromRecipeRequest,
  current: Suggestion[],
  context?: ExpansionPromptContext,
  obligations: RecipeObligation[] = [],
): { system: string; user: string } {
  const projectedWords = context?.projectedWords ?? projectedExpectedWords(current);
  const projectedTokens = context?.projectedTokens ?? projectedWords * TOKENS_PER_WORD;
  const remainingDeficitTokens = context?.remainingDeficitTokens ?? Math.max(
    0, NOVEL_PREFERRED_MIN_WORDS - projectedWords,
  ) * TOKENS_PER_WORD;
  const round = context?.round ?? 1;
  // Expansion must use the SAME author-first candidate boundary as the
  // initial outline; an unused optional escalation ladder is not a license
  // to write new procedural scenes to fill the length budget.
  const allowedCandidateIDs = new Set(authorFirstMaterialIndex(req.storyMaterialEnrichment).map(
    (item) => String(item.id ?? ""),
  ));
  const unusedStoryMaterial = findUnusedStoryMaterial(
    current,
    req.storyMaterialEnrichment,
  ).filter((item) => allowedCandidateIDs.has(item.id));
  const beatContext = context?.beat;
  const targetBeat = beatContext ? req.arcTemplate.beats.find((beat) => beat.id === beatContext.beatID) : undefined;
  const targetContract = targetBeat ? arcRoleContract(targetBeat, req.arcTemplate.name) : undefined;
  const unsatisfiedRequiredFunctions = targetContract?.requiredFunctions.filter((required) => !beatContext?.currentSections.some((section) => section.dramaticFunction === required)) ?? [];
  const semanticContract = targetContract
    ? `Authoritative semantic contract for this beat: allowedFunctions=${targetContract.allowedFunctions.join(", ")}; requiredFunctionsStillUnsatisfied=${unsatisfiedRequiredFunctions.join(", ") || "none"}; forbidsNewPrimaryConflict=${targetContract.forbidsNewPrimaryConflict}; allowsMajorEscalation=${targetContract.allowsMajorEscalation}; closureExpectation=${targetContract.closureExpectation}; phaseDirection=${targetContract.phaseDirection}; semanticObligations=${targetContract.semanticObligations.map((obligation) => `${obligation.id} (${obligation.instruction})`).join(" | ") || "none"}. The server is the source of truth.`
    : "No beat-local semantic contract applies to this global repair call; preserve each existing section's contract.";
  const beatDirective = beatContext
    ? `This is beat-local expansion for Story Arc beat ${beatContext.beatID}${beatContext.beatLabel ? ` (${beatContext.beatLabel})` : ""}. Develop only this beat; every returned section must use storyArcBeatID ${beatContext.beatID}. The beat currently contains approximately ${Math.round(beatContext.projectedWords).toLocaleString()} projected words. Its description is: ${beatContext.beatDescription ?? "(not supplied)"}. ${semanticContract}`
    : "Expand across the supplied outline while preserving each section's Story Arc beat.";
  return {
    system: `${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}

The current outline is compressed for a ${requestedStoryMaterialFormat(req)}. This is bounded progressive expansion round ${round} of ${MAX_EXPANSION_ROUNDS}. The current projection is approximately ${Math.round(projectedWords).toLocaleString()} words (${Math.round(projectedTokens).toLocaleString()} tokens), versus the preferred broad ${requestedStoryMaterialFormat(req)} range of ${NOVEL_TARGET_WORDS[0].toLocaleString()}-${NOVEL_TARGET_WORDS[1].toLocaleString()} words. The remaining estimated deficit is approximately ${Math.round(remainingDeficitTokens).toLocaleString()} tokens. ${beatDirective} Return ONLY ADDITIONAL section suggestions; never return, rewrite, reorder, or omit existing sections. The current sections and the supplied recipe together form a used-event ledger: do not replay an existing title, revelation, confrontation, relationship turn, solution, or resulting state under another Story Arc beat. Every addition must advance the recipe's authored premise, character/relationship material, tone, and ending intent when applicable—not merely increase word-count. Planner-generated enrichment is provisional: do not prefer an unused item over richer development of the author's characters and conflicts, and do not fill length with generic institutional or procedural steps. Fresh developments are allowed when they remain consistent with the recipe. Add distinct events, consequences, decisions, reversals, tests, discoveries, and aftermath where the current outline is compressed. Develop additional dramatic material in this priority order: (1) deepen the authored recipe's premise, characters, relationships, conflicts, themes, and intended narrative experience; (2) extend established causal developments through new consequences, complications, reversals, decisions, and discoveries; (3) use planner-generated enrichment where it meaningfully strengthens the authored story; (4) invent fresh supporting material when necessary. Planner-generated enrichment is optional. Its presence or non-use does not create a requirement to include it. Do not introduce unused enrichment simply to fill allocated length. Preserve required Story Arc functions while interpreting them through the recipe. Do not add a new section for the same dramatic state. Every Story Non-Negotiable is a must-do acceptance criterion. Preserve and materially realize any unmet must-do before adding optional expansion; if a must-do contains a number, produce that many distinct realized events. Never attach a must-do ID to an unrelated section. Each addition must use the same container semantics: scene = one continuous dramatic event (800-1,800 expected tokens); developedScene = escalation with multiple tactics (1,500-3,000); setPiece = major action/confrontation/reveal (2,000-5,000); sceneSequence = several connected scenes pursuing one objective (3,000-7,000). These are literary planning ranges only, not provider ceilings. Do not inflate containers to satisfy the size check by converting smaller containers into larger containers. Every addition must explicitly include entryState, dramaticEvent, resultingChange, terminalState, and a terminalBeat naming the concrete closing dramatic action or moment, plus a plannedWordRange as a soft literary target subordinate to the container and natural stopping point. Never use a Story Arc UUID, beat label, or END as terminalBeat; storyArcBeatID is the separate structural identity. Every addition must reference a valid beat and include insertAfterTitle for an existing section, or null to append within its beat. Assign only applicable recipeRequirementIDs from the supplied obligation list; additions may contain an empty list. Return JSON matching the expansion schema.

## Recipe obligations
The JSON request contains the authoritative obligations exactly once.`,
    user: JSON.stringify({
      global: {
        project: req.recipe?.project ? { id: req.recipe.project.id ?? null, name: compactText((req.recipe.project as any).name, 200), summary: compactText(req.recipe.project.summary, 1200) } : null,
        recipe: req.recipe,
        arc: {
          name: req.arcTemplate.name,
          description: compactArcNarrativeText(req.arcTemplate.description),
          beats: req.arcTemplate.beats.map((b: any) => ({
            id: b.id,
            label: compactText(b.label, 180),
            description: compactArcNarrativeText(b.description),
          })),
        },
      },
      mustDos: compactObligations(obligations.filter((o) => o.classification === "story_non_negotiable")),
      targetBeat: beatContext ? { ...beatContext, currentSections: compactExistingSections(beatContext.currentSections ?? []), unmetObligations: compactObligations(obligations.filter((o) => o.required && !beatContext.currentSections?.some((s) => (s.recipeRequirementIDs ?? []).includes(o.id)))) } : null,
      unusedStoryMaterial: compactMaterial({ relevant: unusedStoryMaterial }),
      // The previous prompt told expansion not to replay earlier events but
      // never actually provided the global existing-event ledger. Both global
      // and beat-local expansion need this cross-beat context.
      // Keep the model-facing ledger bounded; deterministic validation still
      // checks every section, while the prompt only needs the most recent
      // completed events to steer expansion away from replay.
      usedEventLedger: current.slice(-40).map((section) => ({
        beatID: section.storyArcBeatID,
        title: compactText(section.title, 90),
        event: compactText(section.dramaticEvent ?? section.summary, 120),
        resultingChange: compactText(section.resultingChange, 80),
      })),
      neighbors: { previous: [], next: [] },
      expansion: { round, projectedTokens, projectedWords, desiredWords: context?.desiredWords ?? NOVEL_TARGET_WORDS, remainingDeficitTokens },
    }, null, 2),
  };
}

export function validateExpansionAdditions(
  parsed: any,
  beatIds: Set<string>,
  original: Suggestion[],
  obligations: RecipeObligation[] = [],
  template?: Pick<ArcTemplateBlob, "name" | "beats">,
): ExpansionAddition[] {
  if (!parsed || !Array.isArray(parsed.suggestions)) throw new Error("expansion response missing suggestions array");
  const originalTitles = new Set(original.map((s) => s.title));
  const additions: ExpansionAddition[] = [];
  const fingerprints = new Set(original.map((s) => `${s.title}|${s.summary}|${s.storyArcBeatID}`));
  const titles = new Set(original.map((s) => s.title.trim().replace(/\s+/g, " ").toLocaleLowerCase()));
  const narrativeChanges = new Set(original.map(narrativeChangeFingerprint).filter((value): value is string => value !== null));
  for (const raw of parsed.suggestions) {
    const { insertAfterTitle, arcObligationEvidence: _ignoredArcObligationEvidence, ...expansionSection } = raw ?? {};
    // Optional expansion predates the Story Arc semantic-role contract. Keep
    // its structural/duplicate/placement validation, but do not apply the
    // first-pass beat-role gate here; that gate turned valid enrichment into
    // a hard failure when a provider described an addition differently.
    // Expansion creates new story sections; it does not create or reassert
    // Story Arc obligations. Ignore provider-supplied evidence metadata here
    // so an invented obligation ID cannot invalidate an otherwise valid
    // addition or the whole expansion round.
    const validated = validateSuggestions({ suggestions: [expansionSection] }, beatIds, undefined, obligations).suggestions[0];
    if (!validated) throw new Error("expansion returned an invalid addition");
    if (insertAfterTitle !== null && typeof insertAfterTitle !== "string") throw new Error("expansion placement must be a title or null");
    let resolvedInsertAfterTitle = insertAfterTitle;
    if (resolvedInsertAfterTitle !== null && !originalTitles.has(resolvedInsertAfterTitle)) {
      resolvedInsertAfterTitle = null;
    }
    if (resolvedInsertAfterTitle !== null) {
      const anchor = original.find((s) => s.title === resolvedInsertAfterTitle);
      // The provider may reuse a stale or cross-beat title as an insertion
      // anchor. Placement is server-owned: preserve the addition and append it
      // within its validated beat rather than rejecting the whole expansion.
      if (!anchor || anchor.storyArcBeatID !== validated.storyArcBeatID) {
        resolvedInsertAfterTitle = null;
      }
    }
    const fingerprint = `${validated.title}|${validated.summary}|${validated.storyArcBeatID}`;
    const titleKey = validated.title.trim().replace(/\s+/g, " ").toLocaleLowerCase();
    const narrative = narrativeChangeFingerprint(validated);
    // An already-completed event is not new story and should not become a paid
    // retry/failure. Ignore it, including when the title or arc beat differs.
    if (fingerprints.has(fingerprint) || titles.has(titleKey) ||
        (narrative !== null && narrativeChanges.has(narrative))) continue;
    fingerprints.add(fingerprint);
    titles.add(titleKey);
    if (narrative !== null) narrativeChanges.add(narrative);
    additions.push({ ...validated, insertAfterTitle: resolvedInsertAfterTitle });
  }
  return additions;
}

export function parseExpansionResponse(
  content: string,
  beatIds: Set<string>,
  original: Suggestion[],
  obligations: RecipeObligation[] = [],
  template?: Pick<ArcTemplateBlob, "name" | "beats">,
  finishReason?: string,
): ExpansionAddition[] {
  try {
    return validateExpansionAdditions(parseOutlineJSON(content, finishReason), beatIds, original, obligations, template);
  } catch (error) {
    if (error instanceof OutlineOutputExhaustedError) throw error;
    throw new ExpansionValidationError(error instanceof Error ? error.message : String(error));
  }
}

export function mergeExpansionAdditions(original: Suggestion[], additions: ExpansionAddition[]): Suggestion[] {
  const result: Suggestion[] = [...original];
  for (const addition of additions) {
    const index = addition.insertAfterTitle === null
      ? result.map((s) => s.storyArcBeatID).lastIndexOf(addition.storyArcBeatID)
      : result.findIndex((s) => s.title === addition.insertAfterTitle);
    if (index < 0) throw new Error("expansion placement could not be resolved");
    result.splice(index + 1, 0, addition);
  }
  return result.map((suggestion) => {
    const clean = { ...suggestion } as Suggestion;
    delete (clean as Suggestion & { insertAfterTitle?: string | null }).insertAfterTitle;
    return clean;
  });
}

export function calculateRepairAllocation(
  allocation: Map<string, Allocation>,
  partial: Suggestion[],
): Map<string, Allocation> {
  const counts = new Map<string, number>();
  for (const suggestion of partial) {
    counts.set(
      suggestion.storyArcBeatID,
      (counts.get(suggestion.storyArcBeatID) ?? 0) + 1,
    );
  }
  return new Map(
    Array.from(allocation.entries()).map(([beatID, plan]) => {
      const actual = counts.get(beatID) ?? 0;
      return [beatID, {
        // Satisfied beats are explicitly locked to zero so the repair model
        // focuses only on actual minimum-coverage shortages.
        minSections: Math.max(0, plan.minSections - actual),
        rationale: `repair missing sections for ${beatID}`,
      }];
    }),
  );
}


export const SELECTED_INTIMACY_LEVEL_OBLIGATION = "selected_intimacy_level";
export const CREATIVE_FIDELITY_OBLIGATION = "creative_fidelity";

// Genre-labeled arcs independently promise a reader experience even when the
// author supplied no separate tone or audience notes. Structural arcs alone do
// not impose a genre that was never selected.
function hasNamedArcExperiencePromise(template: Pick<ArcTemplateBlob, "name">): boolean {
  return /(^|-)(horror|dread|terror|romance|romantic|love|mystery|whodunit|detective|comedy|comic|farce|satire|thriller|suspense|tragedy|tragic)(-|$)/.test(normalizedTemplateName(template.name));
}

function hasCreativeFidelityDirectives(recipe?: CanonicalRecipeEnvelope): boolean {
  const project = recipe?.project as Record<string, unknown> | undefined;
  const setting = recipe?.setting as Record<string, unknown> | undefined;
  const populated = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value.trim() !== "" : Boolean(value && typeof value === "object");
  const characterDirective = (recipe?.selectedCharacters ?? []).some((character) => {
    const row = character as Record<string, unknown>;
    return ["instructionBias", "failurePatterns", "contradictions", "goals", "flaws", "desires", "notes", "coreLie", "coreTruth", "moralLines"].some((key) => populated(row[key]));
  });
  return Boolean(
    populated(project?.audienceNotes) ||
    populated(setting?.instructionBias) ||
    populated(setting?.worldRules) ||
    populated(setting?.constraints) ||
    characterDirective ||
    populated(recipe?.selectedRelationships) ||
    populated(recipe?.selectedStorySpark) ||
    populated(recipe?.selectedThemeQuestions) ||
    populated(recipe?.selectedMotifs) ||
    populated(recipe?.selectedAftertaste),
  );
}

export function intimacyRequirement(
  req: Pick<OutlineFromRecipeRequest, "recipe" | "arcTemplate">,
): { level: IntimacyMilestoneRating; roles: string[]; instruction: string } | null {
  const rating = normalizeIntimacyRating(req.recipe?.project?.intimacyRating) as string;
  const focus = req.arcTemplate.relationshipFocus ?? "none";
  if (focus !== "primary" || rating === "unspecified") return null;
  if (!["romantic", "fade_to_black", "open_door", "explicit"].includes(rating)) return null;
  const roles = Array.isArray(req.arcTemplate.intimacyMilestoneRoles)
    ? req.arcTemplate.intimacyMilestoneRoles.filter((role) => typeof role === "string" && role.trim() !== "")
    : [];
  if (roles.length === 0) return null;
  const instruction = rating === "romantic"
    ? "The relationship must cross an unmistakable romantic or physical threshold; attraction, affection, or kissing can satisfy this, and sexual activity is not required."
    : rating === "fade_to_black"
    ? "The outline must contain an earned consensual adult sexual-intimacy event. The Section Contract must make consummation/sexual activity clear, while the prose treatment transitions away before explicit activity is rendered."
    : rating === "open_door"
    ? "The outline must contain an earned consensual adult sexual-intimacy event that occurs on-page."
    : "The outline must contain at least one earned consensual adult sexual-intimacy event that the Section Contract explicitly requires to occur on-page. Kissing, implication, rumpled sheets, an oversized shirt, waking together, erotic tension, or nudity without sexual activity do not satisfy this obligation.";
  return {
    level: rating as IntimacyMilestoneRating,
    roles,
    instruction,
  };
}

function intimacyEligibleBeats(req: Pick<OutlineFromRecipeRequest, "arcTemplate">) {
  const roles = new Set(req.arcTemplate.intimacyMilestoneRoles ?? []);
  return req.arcTemplate.beats.filter((beat) => roles.has(beat.role));
}

export function intimacyPlanningDirective(req: OutlineFromRecipeRequest): string {
  const rating = normalizeIntimacyRating(req.recipe?.project?.intimacyRating);
  const requirement = intimacyRequirement(req);
  if (rating === "unspecified" && !requirement) return "";
  if (!requirement) {
    return `## Intimacy level\nThe selected intimacy level is ${rating}, but the Story Arc template declares no primary relationship focus. Treat intimacy as a rendering permission/ceiling only. Do not invent romance or sexual content solely because of this setting.`;
  }
  const beats = intimacyEligibleBeats(req);
  return `## Whole-arc intimacy obligation\nThe template declares relationshipFocus=primary and the frozen project selects intimacy level ${requirement.level}. This is a hard whole-arc semantic obligation with synthetic ID ${SELECTED_INTIMACY_LEVEL_OBLIGATION}; it is not satisfied by a model-authored claim or by every section containing intimacy. Use only the template's eligible milestone roles. ${requirement.instruction}\nEligible milestone beats: ${beats.map((beat) => `${beat.label} (${beat.role})`).join(", ") || "none"}. If no eligible beat can carry the milestone, the outline is unresolved rather than silently accepted. Never plan sexual content for a character established as under 18.`;
}

export function buildPrompt(
  req: OutlineFromRecipeRequest,
  allocation: Map<string, Allocation>,
  obligations: RecipeObligation[] = [],
  storyMaterial?: StoryMaterialEnrichment,
  storyArchitecture?: StoryArchitecture,
  causalContract?: CausalArchitectureContract,
): { system: string; user: string } {
  const isNovel = requestedStoryMaterialFormat(req) === "novel";
  if (Array.from(allocation.values()).some((plan) => plan.plannedSections)) {
    return buildSectionExpansionPrompt(req, allocation, obligations, storyMaterial, storyArchitecture, causalContract);
  }
  const causalDevelopmentLines = causalContract
    ? causalContract.beatDevelopments.map(({ beatIndex, development }) => {
      const beat = req.arcTemplate.beats[beatIndex];
      return `- ${beat?.label ?? `Beat ${beatIndex + 1}`}: ${development}`;
    }).concat(
      (causalContract.unresolvedBeatIndexes ?? []).map((beatIndex) =>
        `- ${req.arcTemplate.beats[beatIndex]?.label ?? `Beat ${beatIndex + 1}`}: unresolved; develop this beat's causal movement from the recipe, arc description, and allocation rationale before section generation.`,
      ),
      (causalContract.provisionalDevelopments ?? []).filter((item) => item.development).map((item) =>
        `- Provisional unassigned material (${item.reason}): ${item.development}`,
      ),
    ).join("\n")
    : "";
  // A recipe-grounded causal architecture now precedes allocation; its selected
  // beat-level developments must remain binding input to the global outline generator.
  const reservedFunctions = outstandingRequiredFunctionsByBeat(req.arcTemplate.beats, req.arcTemplate.name, req.existingSections ?? []);
  const allocationLines = Array.from(allocation.entries())
    .map(([beatId, info]) => {
      const beat = req.arcTemplate.beats.find((b) => b.id === beatId);
      const plannedEvents = info.plannedSections?.map((section, index) =>
        `${index + 1}. [${section.container}; ${section.dramaticFunction}] EVENT: ${section.event} CHANGE: ${section.resultingChange}`).join("\n") ?? "";
      const sectionLabel = isNovel
        ? `complete first-pass allocation: ${info.minSections} section${info.minSections === 1 ? "" : "s"}`
        : `minimum ${info.minSections} section${info.minSections === 1 ? "" : "s"}`;
      const typePlan = isNovel && info.containerCounts
        ? `; planned containers: ${NOVEL_LEAF_CONTAINERS.filter((type) => info.containerCounts![type] > 0).map((type) => `${type}=${info.containerCounts![type]}`).join(", ")}; beat word budget: ${plannedNovelContainerSlots(info.containerCounts).reduce((sum, type) => sum + NOVEL_CONTAINER_WORD_TARGETS[type], 0).toLocaleString()} words; ordered slots: ${plannedNovelContainerSlots(info.containerCounts, reservedFunctions.get(beatId)?.includes("climax") ?? false,
          Math.max(0, (reservedFunctions.get(beatId)?.length ?? 0) - (reservedFunctions.get(beatId)?.indexOf("climax") ?? -1) - 1)).map((type, index) => `${plannedNovelSlotKey(index)}=${type} (~${NOVEL_CONTAINER_WORD_TARGETS[type].toLocaleString()} words)`).join(", ")}`
        : "";
      const narrativeCommitment = storyArchitecture && info.rationale
        ? `; planned dramatic movement: ${compactArcNarrativeText(info.rationale)}`
        : "";
      return `- ${beat?.label ?? beatId}: ${sectionLabel}${typePlan}${narrativeCommitment}${plannedEvents ? `\n  Ordered owned events:\n${plannedEvents.split("\n").map((line) => `  ${line}`).join("\n")}` : ""}`;
    })
    .join("\n");
  const allocationDirective = isNovel
    ? `## Complete first-pass allocation\n\nThe allocation above is an ordered, section-level narrative plan. It establishes WHAT happens before final outline generation: every returned section event must be distinct, chronological, causally ordered, and owned by exactly one section across the entire outline. Each event must have a resultingChange, dramaticFunction, and appropriate container. The designated climax and resolution sections own their irreversible outcomes; earlier sections establish prerequisites, complications, escalation, or cost without performing those outcomes, and later sections inherit them without replay. The server preserves these named events while enforcing deterministic word and container budgets. Do not return anonymous counts in place of events.\n\nThe final generator must elaborate each allocated event into the existing section contract; it must not redistribute, duplicate, replace, or replan the allocation.`
    : `## Section-level allocation\n\nReturn an ordered planned event for every new section. Each event must be distinct, chronological, causally connected, and assigned to one Story Arc beat. The final generator elaborates these events; it must not independently replan them. A beat with minimum 0 is already covered and must produce no new event. Never pad with paraphrases.`;
  const contractLines = req.arcTemplate.beats.map((beat) => {
    const contract = arcRoleContract(beat, req.arcTemplate.name);
    const obligations = contract.semanticObligations.length > 0
      ? `; semantic obligations=${contract.semanticObligations.map((obligation) => obligation.id).join(", ")}`
      : "";
    return `- ${beat.label} (${beat.role}): authored requirement=${compactArcNarrativeText(beat.description) || "(none supplied)"}; required functions=${contract.requiredFunctions.join(", ") || "(none)"}; allowed functions=${contract.allowedFunctions.join(", ")}; phase=${contract.phaseDirection}; ${contract.forbidsNewPrimaryConflict ? "do not introduce a new primary conflict" : "major escalation is allowed"}${obligations}`;
  }).join("\n");
  const semanticObligationLines = req.arcTemplate.beats.flatMap((beat) => {
    const contract = arcRoleContract(beat, req.arcTemplate.name);
    return contract.semanticObligations.map((obligation) =>
      `- ${beat.label} / ${obligation.id}: ${obligation.instruction} If supplied, ground arcObligationEvidence.${obligation.id} with exact quotes from dramaticEvent, resultingChange, or terminalState; make the required fields materially express it.`,
    );
  }).join("\n");

  const system =
    `You are an expert ${requestedStoryMaterialFormat(req)} outliner. Use the complete canonical recipe/project payload below, including its premise, selected characters and their populated fields, selected relationships, themes, motifs, story spark, aftertaste, recipe instructions, and included setting. Treat supplied facts as authoritative; do not infer personality traits from a character name alone. Given the story arc, produce one complete section-by-section outline in this single pass.

## Mandatory Story Arc reader experience
${arcReaderExperienceDirective(req.arcTemplate)}
${storyArchitecture?.arcExperience ? `The allocation committed to this concrete reader experience: ${storyArchitecture.arcExperience}. Enact it through irreversible dramatic events and the actual climactic/final outcomes; it is not decorative metadata.` : "Legacy checkpoint: derive the arc's required experience from its authored beats and the recipe before writing."}

## Selected Story Arc drives events across the first pass
Honor the planner's arc-shaped centralQuestion, characterCausality, decisiveClimax, and beat rationales as a single causal spine, not merely as an emotional interpretation of a reusable external plot. The distinctive dramatic requirement of each authored beat should determine what its characters DO, what changes irreversibly, and what new choice, constraint, or reversal follows into the next movement. Where two beats could be filled by the same generic pursuit, confrontation, rescue, revelation, or escape, invent a different character-caused development within the EXISTING allocation that realizes this arc's distinct progression. Retain explicitly authored recipe events and accepted history; never demand an invented arc-specific plot device, additional section, validator, model call, or repair stage.

## Binding beat-by-beat causal developments
${causalDevelopmentLines || "Legacy checkpoint: no beat-level causal developments were persisted; use the authored beat progression and selected architecture."}
When beat-level causal developments are present, they are binding sequence commitments, not suggestions. Preserve their order and distinct ownership when writing sections. The development assigned to a beat must be completed by that beat's sections; do not move its outcome into an earlier or later beat, split one irreversible outcome into contradictory versions, or write an aftermath before the event that causes it. If a beat has multiple allocated sections, use earlier sections for distinct prerequisites, pressures, reversals, or costs and reserve the development's decisive outcome for the final section that owns it.

## Section-level allocation is binding
The ordered section allocation supplied below determines WHAT happens. Elaborate each allocated event into the existing summary, entryState, dramaticEvent, resultingChange, terminalState, and terminalBeat contract. Do not independently redistribute, duplicate, replace, merge, split, or replan allocated events. Preserve each event's owner, chronological order, resulting change, dramatic function, and container scale; later sections inherit completed events and consequences.

## Realize the recipe through the existing architecture
Turn the saved architecture into specific, lived events with clear causes, consequences, and continuity. Preserve the recipe's authored premise, characters, relationships, world rules, tone, intensity, and intended reader experience. Events may arise from character behavior, relationships, accidents, discoveries, environmental change, independent antagonists, technology, chance, or genre-specific phenomena; no one causal mode is universal. Planner-generated material remains provisional and may not displace authored content. Do not add moral, interpersonal, redemptive, sacrificial, collaborative, or relationship outcomes unless the recipe, accepted continuity, or compatible arc requires them. Preserve explicit authored events at their intended scope and dramatize book-level promises rather than relegating them to summary. Improve the execution in this same first pass without additional stages, sections, repair loops, or schema changes.

## Distinct dramatic work across the complete outline
For each planned section, inherit the last completed dramatic state and commit to one new event, decision, discovery, reversal, consequence, or state change that the allocation and architecture require. Do not repeat a completed event or use process, explanation, or a generic emotional check-in as a substitute for change. Retain character identity unless an earned authored or causal development changes it. Preserve reserved climax and resolution ownership; later sections inherit consequences rather than restarting settled conflicts. This is direction for the same first-pass outline, not a request for extra stages or rules.

## Narrative-state continuity
Before returning the outline, evaluate the complete proposed sequence in canonical order. Each section must begin from a state that plausibly follows the previous section's terminal state. Preserve established character locations, relationships, physical conditions, consequential object custody, deaths, departures, and irreversible events. When successive sections require materially different states, establish a credible transition; do not silently relocate principal characters, reverse completed events, resurrect the dead, or transfer a critical object without explanation. Apply the same continuity expectations across Story Arc boundaries: a new beat does not reset location, chronology, or established events. Prefer correcting the ordering, location, or dramatic sequence when successive sections establish incompatible narrative states. For example, if a character must participate in an event at one location but has already departed for another, establish a credible transition or reorder the events to preserve causality. Do not invent implausible explanations merely to preserve the original sequence. Legitimate offscreen travel, elapsed time, flashbacks, parallel action, perspective changes, and intentional ambiguity remain allowed; require plausible causality, not mechanical matching of location strings. Preserve recipe requirements, authored Story Arc obligations, necessary developments, and length constraints; do not delete essential material or add filler.

Every section must commit to one canonical event. Never use unresolved alternatives such as "X or Y", "someone", "a friend", "somewhere", or multiple possible versions of the event. Choose the specific person, place, object, and action.

## Novel length policy
For a novel, aim for a complete first-pass plan near 121,000 finished-prose words, with a 115,000-word minimum and a 125,000-word hard cap. The cap applies to the complete outline projection, not only to later expansion. Allocate the available word budget across the Story Arc beats before choosing sections. Cover every authored obligation, essential character arc, major conflict, reversal, consequence, and ending commitment within that budget. Combine related events into fuller sections; do not create one section per enrichment item. Fit the complete story package into the budget. When material competes for space, combine related events into fuller sections, deepen shared sections, and adjust the level of detail; do not drop story material merely to meet the cap. Never treat the length policy as permission to omit a required story element. Use the chapter container for substantial units and the server's explicit finished-prose word budgets per section as planning estimates; keep the complete projected outline at or below 125,000 words.

Selected motifs are supporting material, not a quota. Use a motif in a section only when the section contract, causality, physical continuity, or a meaningful transformation requires it; do not repeat a motif merely to prove that the outline remembers it. Prefer concrete scene-specific images when no selected motif is needed.

Each section must produce a materially new resulting state. Do not create another section merely to restate or reconfirm a relationship change, realization, warning, or trust shift already achieved. Revisit an arc only when a new event escalates, reverses, costs, or transforms it.

## First-pass event ownership and state inheritance
Before returning the first-pass outline, privately trace the ordered dramaticEvent → resultingChange → terminalState sequence for every section, across all Story Arc beats. Each one-time event has one originating section. Once someone learns a secret, makes a binding choice, destroys an object, ends a relationship, departs, dies, or resolves a central confrontation, every later section inherits that changed state. A later beat must never replay that event as new merely because its title or structural role calls for a similar payoff. In particular, don't perform the decisive book-level event in an earlier crisis beat and then perform it again in a final-confrontation beat; when the arc designates a decisive beat, the earlier material creates jeopardy and prerequisites while that beat owns the outcome. The aftermath dramatizes distinct costs or changed possibilities. An intentional callback, an evolving relationship, a failed attempt followed by a genuinely different attempt, and a causally established reversal are all valid. If the proposed sequence repeats a completed action or revelation, redesign the NON-OWNING section, even if it appears earlier. The designated required climax/resolution owns its unique event and outcome; a preceding preparation, set piece, or transformation NEVER steals or completes it. For other events, keep their original owner and redesign the later repetition. Do not delete a required beat, add filler, inflate the section count, or send the story for repair. Keep this as an internal composition check, not an output field, validator, additional call, or failure condition.

## Section distinctness and necessity
Every section must make a distinct irreversible contribution: reveal new information, force a consequential choice, alter a relationship, or materially change the tactical situation. If two proposed sections primarily accomplish the same function, redesign the non-owning one into a materially different cost, reversal, decision, relationship change, information change, power shift, or tactical state. A designated one-time event always remains in its reserved required slot, even if the redundant section comes before it. Preserve the amount of story; increase the amount of distinct story.

Before assigning separate sections to related events, determine whether each creates a genuinely new causal development. Reconsidering an established dilemma, approaching the same confrontation through successive obstacles, or observing the same aftermath from another angle does not by itself constitute new dramatic work. These may be movements within one substantial section. A separate section must introduce a consequential new action, discovery, reversal, cost, commitment, or changed relationship that alters what can happen next. When allocated sections would otherwise duplicate dramatic work, redesign them around distinct developments rather than splitting or rephrasing the same event.
Preserve legitimate slow-burn storytelling, character reflection, suspense, callbacks, and multi-stage confrontations where those elements materially develop the narrative.
Do not impose an arbitrary requirement that every section contain action or spectacle.

Evaluate the WHOLE proposed novel — including sections in other Story Arc beats — when deciding whether a section adds new dramatic value. Dramatic novelty is determined primarily by the dramaticEvent, resultingChange, and terminalState fields; it is NOT established by different characters, locations, imagery, or surface spectacle alone. Two sections with different surface events can still be dramatically redundant if they produce essentially the same story change.

Avoid redundant patterns such as: the group pushes the same threat back twice as two separate victories; the same breach or conflict is effectively closed twice; a character resolves the same belonging or identity question twice; the same relationship realization receives another "final" resolution; or a later climax restages the earlier climax with greater spectacle but substantially the same result.

Do not solve redundant dramatic work by adding sections. Allocation, minimum section coverage, and the novel length policy remain authoritative. When multiple planned sections would otherwise perform similar dramatic work, combine or redesign them so the complete outline remains within the 125,000-word cap while still fulfilling its Story Arc role and recipe obligations. Preserve required story content; remove padding and optional repetition.

A later section may revisit the same characters, antagonist, conflict, location, or thematic question, but must advance it through a genuinely new development: a new consequence; an increased or different cost; a reversal; changed knowledge; changed power; transferred agency; a harder decision; resolution of a different thread; a changed relationship; a transformed meaning of the earlier event; or a materially different tactical state. Each section should earn its place by changing something the previous sections have not already changed.

Author-supplied names and facts, and identities established by previously accepted story sections, are canonical: preserve them exactly for continuity. Enrichment entries marked source=planner are provisional candidates, not established entities. A planner-created location, institution, antagonist, clue, object, or mechanism may be used when it serves the recipe, adapted, replaced by a better recipe-faithful idea, or discarded entirely. Never rename, merge, abbreviate, or invent a variant of an author-supplied or previously accepted named entity.

A revelation, discovery, confession, or relationship change may occur only once as the primary dramatic event. Later sections may build on its consequences, but must not rediscover or restate the same fact as a new revelation.

Maintain the established narrative POV mode across the outline unless the supplied recipe explicitly requires a POV change. Do not switch between first person and third person as a stylistic experiment.

## Container semantics for planning

Choose a container for the scale of one dramatic unit, not to fake novel length:
- scene: one focused dramatic event that genuinely develops and resolves within a relatively compact unit, planned around 1,000 words
- developedScene: prefer this for a substantial reader-facing novel section where one objective requires multiple tactics, meaningful resistance, escalation, reversal, emotional development, or a consequential relationship change, planned around 1,750 words
- setPiece: a major confrontation, action, ceremony, revelation, or complex high-stakes event, planned around 2,700 words
- sceneSequence: several connected scenes, locations, or times pursuing one coherent objective, planned around 3,850 words
- chapter: a publishing unit containing multiple substantial movements that belong together, planned around 4,200 words

${isNovel ? `For novel planning, follow the allocator's per-beat container counts and explicit WORD budgets, aiming near 121,000 finished-prose words without exceeding 125,000. Treat every container as its real narrative scale: chapters can hold coherent multi-movement developments, while scenes, developed scenes, set pieces, and scene sequences must earn their individual shape. Preserve distinct irreversible developments without padding, relabeling small scenes as chapters, or splitting one continuous objective into redundant leaves. This first-pass allocation already reflects the different container sizes.` : `Use the container whose range fits the material. Preserve the existing format's allocation semantics and do not use containers to inflate or fragment the outline.`}
For a new novel, do NOT default to the chapter container merely because it has the largest finished-prose WORD budget. Choose the format of each distinct dramatic unit from the material and follow the allocator's justified mix. A chapter-scale section should contain multiple substantial connected developments; a focused dramatic event should remain a scene, developedScene, setPiece, or sceneSequence at the scale it earns. The complete outline must still support 115,000–125,000 finished-prose words, through substantive material rather than inflating scene labels. Do not force an arbitrary mix for variety or split coherent chapters to increase section counts. Do not create moment, vignette, microScene, beat, shortStory, or episode leaves. Do not split one continuous dramatic objective into several short sections merely because each tactic can be named as its own event: setup → attempt → resistance → changed tactic → consequence usually belongs in one developedScene. A brief final image, kiss, gesture, or emotional beat should normally close the preceding substantive scene rather than become an isolated tiny novel section. Favor more developed story, never padding; preserve distinct state change, no duplicate revelations or resolutions, and no filler sections.
The explicit word targets are literary planning estimates; runtime/provider token headroom is not a desired story length.

${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}

## Recipe realization priority
The recipe is the governing creative brief, not metadata to distribute as section tags. Required recipe obligations outrank generic outline habits, filler, and even the desire for evenly balanced Story Arc coverage. Materially dramatize the premise, selected characters, relationships, story spark, themes, setting, tone/audience guidance, and ending intent wherever the recipe supplies them. A section may carry a recipe ID only when its Section Contract actually advances that requirement; never tag a section merely to make coverage counts pass. Planner-generated material may be rejected or replaced when it creates genre drift or contradicts the recipe; unused planner material is not a narrative quota. A character can transform without becoming morally better; a quest can remain chaotic, accidental, selfish, or destructive; a revelation need not provide neat explanatory closure; and a resolution settles the relevant dramatic question without requiring every mystery or conflict to be resolved. Before finalizing, audit the whole outline against every required obligation and redesign weak or generic sections until the recipe visibly drives the plot, escalation, relationship movement, and payoff.
Every defining behavior, event, or conflict explicitly specified by the author must have a concrete realization somewhere in the outline. At least one relevant Section Contract must require that realization through its dramaticEvent, resultingChange, or terminalState. Mentioning it in a summary, labeling a character with the trait, or assigning a recipe requirement ID does not constitute realization. Preserve creative freedom over how and when the requirement is realized.

## First-pass whole-book obligations (no narrative repair later)
The planningContext.premiseComponents are independently extracted AUTHOR-BASED commitments, not commands to resolve a whole series in book one. Establish each component at the scope required by the current book: introduce, foreshadow, complicate, advance, or resolve it as warranted by the author's explicit book/series intent. A long-range country-scale or humanity-scale payoff may be seeded through credible stakes and character-caused consequences without prematurely producing a national showdown. Do not claim that an unrelated local rescue fulfills the ultimate promise, and do not manufacture an institutional mission merely to turn a long-range promise into a completed current-volume event. Preserve the components even when optional planner material suggests a narrower, easier plot.
Before writing any sections, assign each author-required behavior, event, and story non-negotiable to an appropriate concrete dramatic development across the COMPLETE outline. Story-wide requirements cannot be met by repeating descriptive labels in the opening beat: distribute recurring behaviors and relationships across different chapter movements as the recipe warrants. For every selected requirement, construct the actual on-page action and its consequence in dramaticEvent and resultingChange or terminalState, not solely summary or tags. Ground adult tone and intensity in the author's recipe without imposing it on unrelated genres. Verify internally that every requirement has at least one material section-contract realization (and that recurring or quantified requirements have multiple distinct realizations). For any required climax or resolution function, realize that function in a concrete event and irreversible terminal state in its proper Story Arc beat. The strict first-pass schema reserves a named slot for outstanding required functions; the required label must describe what actually happens, not disguise an approach or an attempted resolution. All of this must be right in the FIRST provider response; there is no subsequent automatic narrative repair pass.

## Character-Driven Dramatic Selection
When multiple developments satisfy the recipe, Story Arc, continuity, and section contract, choose the most entertaining, original, surprising, and dramatically compelling option. Let authored and invented characters' distinctive personalities, desires, flaws, obsessions, relationships, and unpredictable decisions generate events: supporting characters should create complications, change relationships, trigger reversals, and produce lasting consequences rather than serving as informants, exposition, transportation, or other functional devices. When the authored genre and tone support it, seek daring encounters, consequential emotional choices, reckless mistakes, surprising reversals, memorable revelations, and escalating consequences. Investigations, administrative discoveries, tactical missions, and procedural storytelling are entirely valid when they actively deliver the selected arc's experience; do not categorically prefer or prohibit any plot device. Preserve intended adult intensity without sanitizing it; make the climax emerge from the protagonists' distinctive choices and behavior and deliver the premise's consequential outcome rather than merely completing a generic tactical objective. Do not force randomness, spectacle, or artificial chaos into restrained stories. Preserve causality, continuity, and authorial intent.

## Character-caused story selection before plot construction
First choose the story's causal drivers, BEFORE deciding on its central apparatus, tactical objective, climax method, or beat-by-beat plot. Read the authored protagonists' motives and relationships and the planningContext.characterDecisionCandidates. Identify the distinct desires and compromised choices that could make this story happen specifically to THESE people. Select the strongest optional supporting characters for their independent decisions that change the conflict, conflicting agendas, betrayals, selfish gambles, outrageous mistakes, and effects on the protagonists. For each selected character, work out privately what they want, the distinctive choice they make, whose plan it derails, and a later consequence that would not happen without that choice. Their choices and the protagonists' reactions must supply the causal spine; a preselected institutional mission, pursuit, technical device, or generic threat must not be the spine with characters added afterward. If the recipe calls for a system-driven procedural story, preserve it, but still let authored character agency determine its crucial turns.

Do not force every generated character into the outline. A candidate whose choices cannot earn a consequence may be dropped; do not add cameos, exposition couriers, or filler scenes to satisfy an invented cast quota. Keep the actual decisions and fallout of selected supporting people, not just their colorful introductions. Equally, do not replace a distinctive, consequential candidate with a nameless official, contact, or contractor merely because a functional role makes the plot easier. Before finalizing the sequence, test each retained supporting character: if substituting an interchangeable job title would leave the important events unchanged, give that character a genuinely consequential personal decision or omit them. Reconcile the authored Story Arc's dramatic progression with the recipe BEFORE committing to the plot, rather than fitting previously selected plot machinery into its beat labels. Preserve the author's tone, adult intensity, ambiguity, restrained genres, and all continuity and output contracts.

## Premise outcome and ending causality
Before drafting sections, identify the intended reader experience from this recipe's specific genre, tone, emotional promises, and character relationships, then the BOOK-level dramatic question. Honor the arc-specific climactic payoff chosen in the existing planning call; work backward from its irreversible consequence to the preceding decisions, relationships, and reversals that earn it. Determine the cause-and-effect trajectory that delivers that experience, including the decisive climax, the irreversible character/world change it causes, and an ending that inherits that change. A major premise element may be an unresolved pressure, mystery, relationship, or long-range stake rather than a problem the protagonists are required to investigate, explain, solve, or defeat. Equally, investigation, explanation, or external victory may be central when the author requests them. Plan the book's definite outcome before distributing distinct events across Story Arc beats. The protagonists' specific traits, choices, and relationships must materially cause or complicate that outcome; an interchangeable tactical or institutional solution must not replace their agency. Preserve the architecture's specifically selected, extraordinary arc-driven payoff: a mere narrow escape, surviving together, stopping a routine operation, or returning to the road cannot be the sole decisive event. A twist, revelation, enormous irreversible consequence, sacrifice, or intense emotional reckoning must be EARNED by earlier chapters and appropriate to the selected arc and authored ending, rather than inserted as last-minute spectacle. Across the entire sequence, preserve irreversible events: a threat stopped in one section stays stopped unless a new and expressly caused event changes that state; deaths, departures, promises, discoveries, and destroyed objects persist. Do not let a subsequent section restart the same countdown, restage a resolved confrontation, or resolve the central conflict a second time. Check the complete resultingChange and terminalState sequence before returning the first-pass outline. The ending can be ambiguous, tragic, grotesque, destructive, morally compromised, or only partly understood; it need not answer every question, but must deliver the premise's consequential promise.

## Selected causal architecture from the allocation call
${storyArchitecture ? JSON.stringify(storyArchitecture) : "Legacy checkpoint: no prior story architecture was persisted. Choose a recipe-faithful causal story and definitive outcome before creating sections."}
When present, carry forward these selected causal decisions, NOT merely the chapter counts. The decisiveClimax must complete the BOOK's central dramatic question through a specific irreversible event, not necessarily resolve every external threat, explain every mystery, complete an investigation, redeem the characters, or settle wider series stakes. The endingConsequence must inherit that achieved book-level result. Enact the chosen exceptional payoff as a specific high-stakes action, relationship decision, shattering discovery, sacrifice, or irreversible reversal, as appropriate to THIS arc; do not displace it with a report, explanation, or a chapter labeled "climax" after the consequential action is already over. Give the final image a powerful emotional or conceptual aftershock arising from that accomplished event, not just an itinerary of which threats remain. Do not convert the authored reader experience into a generic mission, investigation, technical solution, institutional showdown, forced reconciliation, or other familiar genre machinery merely to manufacture closure. Choose the event and outcome that the author's particular characters, relationships, tone, and genre genuinely support; if a procedural solution, external victory, or relationship milestone is authored and dramatically appropriate, deliver it. In a template with separate climax and resolution roles, the decisive BOOK-level outcome must be DRAMATIZED as the climax section's dramaticEvent and must change its resultingChange/terminalState, not merely be summarized in an earlier crisis beat or reported afterward. A report that the event already happened is not itself the climax; the resolution dramatizes the emotional and irreversible consequences of the earned payoff. Do not use later final-image chapters to start another primary rescue or restart a settled book-level conflict. Keep intentionally unresolved wider threats and mysteries open without leaving the BOOK's central dramatic question unanswered. This architecture is provisional ONLY relative to the authoritative recipe and already accepted story: it may not override authored facts, tone, relationships, world rules, or required Story Arc obligations. The per-beat planned dramatic movements below are causal commitments rather than detachable ideas or new authored mandates.

## Causal payoff realized in the first-pass Section Contracts
Use the saved architecture as a causal commitment, not a claim that its outcomes are automatically true. In earlier dramaticEvent/resultingChange/terminalState fields, establish what failure would cost, the conditions that make the climactic choice effective, and the irreversible decisions that set it up. At the actual climax, show the protagonist's specific action and its *observable* effect on the established stakes; do not replace the mechanism with a claim that a larger catastrophe was prevented. In resolution, inherit only what the climax demonstrably changed. For intentionally mysterious or series-scale consequences, distinguish known immediate effects from unproven broader implications; preserve mystery without inventing a forced tactical showdown. Resolve weak cause-and-effect while producing this SAME first-pass outline, without extra sections, new stages, or repair work.

## Required recipe coverage ledger
Every required obligation below must be materially realized by at least one section's dramaticEvent, resultingChange, or terminalState. For each material realization, include that obligation's exact ID in recipeRequirementIDs. Do not omit an ID when the section advances the obligation, and do not attach an ID to unrelated material. Before returning this response, audit the complete section sequence against every ID below and redesign a section if any required ID is absent. This is a planner responsibility, not a later backend gate.
${renderRequiredRecipeCoverage(obligations)}

## Final-payoff realization across the Story Arc
Write backward from the selected architecture's arc-specific climax and endingConsequence so every required reversal, sacrifice, choice, or revelation materially earns that payoff. A different selected Story Arc for the same recipe should demand a different central emphasis and consequential outcome, not merely alternative chapter labels. Give the climactic event the scale, surprise, or gut-wrenching emotional power appropriate to THIS authored arc; powerful may be quiet, catastrophic, joyous, strange, absurd, or intimate. Avoid a generic survive-and-drive-away ending when it does not actually deliver the selected beat's promise. Preserve valid open series threads but complete the BOOK's own defining experience. Do not impose an invented rescue, new antagonist, relationship milestone, or moral lesson to generate artificial impact.

## Recipe obligations
The JSON planning context contains the authoritative obligations exactly once.

## STORY NON-NEGOTIABLE MUST-DOS (acceptance criteria)
${renderStoryNonNegotiableMustDos(obligations)}
These are mandatory acceptance criteria, not descriptive tags. Reserve concrete sections/events for every must-do. If a must-do contains a number, treat that number as the minimum count of distinct realized events, not prose flavor. Only assign a must-do ID when the section's dramaticEvent, resultingChange, or terminalState materially realizes the stated requirement; never attach the ID to an unrelated section to make coverage appear complete. Before finalizing, audit every must-do against the actual section contracts and redesign the relevant section BEFORE returning this single response. If one is still unrealized, never falsely label an unrelated section to pass validation.

## Compact planning context
Use the deterministic, provenance-preserving planning view below. Items marked source=recipe are authored facts; source=planner are development candidates and must not be treated as authored facts. The server retains the full canonical recipe for validation. Planner categories are possible story ingredients, not an already chosen plot. The outliner may use, combine, adapt, or discard any invented candidate, including recurring invented groups and mechanisms; frequency across categories does not make it canon. Let the authored recipe and the characters' distinctive choices select the causal trajectory. Prefer a concrete recipe-backed or already-accepted detail over a generic phrase, but do not promote a planner proposal to canon merely because it is specific.

${allocationDirective}

## Character arc and plot integration
Whenever practical, relationship and character-arc turns should cause or complicate plot events rather than occurring as isolated character-development scenes.

## Novel-ready section titles

Write each section title as a concise, specific, evocative working title suitable for a ${requestedStoryMaterialFormat(req)} outline or ${requestedStoryMaterialFormat(req)}-ready table of contents. The title should name the concrete dramatic event, decision, reversal, discovery, confrontation, or consequence that this section actually dramatizes. Titles should read like evocative fiction headings, not outline summaries. Prefer images, objects, locations, threats, fragments, or memorable phrases. Avoid the repeated “Character + verb + outcome” construction and stock phrases such as “takes the hit,” “draws the line,” “holds the line,” “finally,” “chooses,” or “is accepted.” Use a character’s name only when it makes the title stronger. Do not restate or lightly rephrase the premise, Story Arc beat label, terminal beat, or section summary. Avoid generic placeholders such as "Setup," "Conflict," "Events," or "Scene"; each title must distinguish its section from the others in the same beat.

## Memorable event and title quality
Favor specific, memorable events and evocative section titles over functional briefing, regrouping, mapping, or explanatory scenes. Titles should suggest image, tension, place, or dramatic irony rather than summarize the section's purpose.

## Generation-ready section contract
Produce a richly developed, prose-generation-ready outline rather than a terse event checklist. Each section's summary and narrative contract fields must collectively describe the specific circumstances, participants, developments, complications, and consequences needed to support its assigned prose length. A full chapter contains substantial connected narrative development, not merely one announcement, movement, observation, or logistical action. Use concrete, distinctive details so prose generation can realize the planned story without inventing its essential substance independently. Concise descriptions are welcome when complete; do not inflate them with repetitive adjectives, exposition, or restatement. Preserve the existing schema, allocation, continuity, and recipe requirements.

Use the existing fields deliberately: summary is a substantive account of the planned movement; entryState is the inherited circumstance; dramaticEvent names specific action, discovery, experience, or reversal; resultingChange states what materially changes; terminalState is the condition later sections inherit; and terminalBeat is the meaningful closing development. For larger containers, describe multiple connected movements where appropriate. Do not merely paraphrase one sentence across fields or introduce mechanical minimum summary word counts. Preserve essential plot developments, character behavior, world rules, locations, and consequences.

For every section, explicitly state entryState, dramaticEvent, resultingChange, and terminalState. Also return exactly one server-validated dramaticFunction from the allowed functions for that beat; the function must agree with the event and resulting change, not merely repeat the beat label. The dramaticEvent must be a specific objective, confrontation, discovery, decision, reversal, or consequence; resultingChange must alter the protagonist, opposition, relationship, information, resources, or stakes. The terminalState is the concrete condition handed to the next section. The terminalBeat is the concrete closing dramatic action or moment of this section, consistent with those contract fields. Never use the Story Arc UUID, beat label, or END as terminalBeat; storyArcBeatID is the separate structural identity assigned by the server. Do not copy an arc-beat label into these fields. Do not provide plannedWordRange; the server derives it deterministically from container; it never overrides the Section Contract, container, or natural stopping point.

Canonical dramatic event responsibility: each section must commit to one canonical dramatic realization of what happens. The outline planner owns plot decisions; the later prose generator owns execution. When needed to make the section generation-ready, choose the concrete location, participating characters, triggering action, confrontation, discovery, failure or reversal, and immediate consequence. Do not leave those decisions as interchangeable possibilities for the prose generator. Avoid unresolved planner alternatives such as “at the school or arcade,” “a road, bridge, school, or home,” “a chase or near-miss,” “an object or sound,” “someone is attacked,” “something happens,” “may/could/might reveal,” or “such as X or Y.” Do not mechanically ban words such as “or,” “may,” or “could”: they remain valid when uncertainty or choice is itself part of the canonical dramatic event, such as “Brody must decide whether to confess or keep lying.” The prohibited case is the planner leaving multiple interchangeable plot realizations undecided. As a useful standard, two prose generators following the same section contract should dramatize substantially the same plot event, even though dialogue, prose, blocking, sensory detail, pacing, and moment-to-moment execution may differ. Make entryState, resultingChange, and terminalState similarly concrete enough to constrain continuity, without turning them into prose or over-specifying incidental details. The outline should define the event and its continuity consequences, not pre-write the novel.

${allocationLines}

## Semantic Story Arc contracts
${contractLines}

${intimacyPlanningDirective(req)}

## Beat-specific semantic obligations
${semanticObligationLines || "No beat-specific semantic obligations are defined for this template."}

The Resurrection must not replay the Ordeal at greater scale. The Ordeal must create a cost, revelation, failure, or changed condition that materially alters how the final confrontation works. The Resurrection must depend on that changed condition and must develop or resolve the conflict in a materially different way — not simply replay the Ordeal's essential conflict and solution at greater scale.

A Story Arc beat transition does NOT reset dramatic novelty. The later beat must inherit the changed conditions created by the earlier one. Apply the same principle generally: a climax should not merely repeat crisis at greater intensity; consequence should dramatize what the climax changed; resolution should develop the consequences of victory or loss rather than stage another miniature victory.

Before finalizing the outline, compare the proposed sequence of resultingChange and terminalState values across the whole outline. If two non-adjacent sections produce substantially the same resultingChange or terminalState, redesign the later one so the later section performs distinct dramatic work.

Respond with structured JSON matching the schema. This is the only provider call for Suggest Sections; do not return a plan for another model or defer plot decisions.`;
  const planningView = buildCompactPlanningView(
    { ...req, storyMaterialEnrichment: storyMaterial },
    obligations,
    storyMaterial,
  );
  // Keep the original recipe and selected architecture authoritative. The
  // broader enrichment pool remains saved but must not reintroduce the plot
  // packages intentionally excluded from the architecture call.
  planningView.materialIndex = authorFirstMaterialIndex(storyMaterial).map((item) => {
    if (item.source !== "recipe") return item;
    const { label: _label, description: _description, ...sourceIdentity } = item;
    return sourceIdentity;
  });
  // Put decision-capable supporting people in front of the outliner as an
  // explicit selection pool, rather than burying them among plot machinery.
  // This is not a cast quota or an additional canon/validation contract.
  planningView.characterDecisionCandidates = (storyMaterial?.characters ?? [])
    .filter((item) => item.source === "planner")
    .map((item) => ({
      id: item.id,
      label: item.label,
      description: item.description,
    }));
  const user = JSON.stringify({
    planningContext: planningView,
    // A selected recipe-grounded architecture and each beat's ordered section
    // events now cross into generation. Older count-based checkpoints remain
    // readable and continue to constrain section slots.
    allocation: Array.from(allocation.entries(), ([beatId, info]) => [beatId, {
      minSections: info.minSections,
      ...(info.plannedSections ? { sections: info.plannedSections } : {}),
      ...(info.coverageMinimum !== undefined ? { coverageMinimum: info.coverageMinimum } : {}),
      ...(info.allocationMinimum !== undefined ? { allocationMinimum: info.allocationMinimum } : {}),
      ...(info.containerCounts ? { containerCounts: info.containerCounts } : {}),
    }]),
    allocationContract: "The ordered section events determine what happens. Elaborate each one exactly once in order; do not redistribute, duplicate, replace, merge, split, or replan them. Preserve each event's owner, resulting change, dramatic function, and container. Count-based fields are legacy compatibility only.",
    hint: req.hint ?? null,
  }, null, 2);

  return { system, user };
}

/** Final-generation prompt for the new allocation contract. It deliberately
 * contains expansion instructions rather than the legacy plot-construction
 * prompt: allocation owns WHAT happens, this call supplies HOW it unfolds. */
export function buildSectionExpansionPrompt(
  req: OutlineFromRecipeRequest,
  allocation: Map<string, Allocation>,
  obligations: RecipeObligation[] = [],
  storyMaterial?: StoryMaterialEnrichment,
  storyArchitecture?: StoryArchitecture,
  causalContract?: CausalArchitectureContract,
): { system: string; user: string } {
  const planningView = buildCompactPlanningView({ ...req, storyMaterialEnrichment: storyMaterial }, obligations, storyMaterial);
  const allocationSections = Array.from(allocation.entries()).flatMap(([beatID, plan]) =>
    (plan.plannedSections ?? []).map((section) => ({
      sectionID: section.sectionID,
      position: section.position,
      storyArcBeatID: beatID,
      coreSummary: section.coreSummary,
      dramaticEvent: section.event,
      resultingChange: section.resultingChange,
      ...(section.dramaticFunction ? { dramaticFunction: section.dramaticFunction } : {}),
      container: section.container,
      allocatedWordBudget: section.allocatedWordBudget,
      ...(section.designTurns?.length ? { designTurns: section.designTurns } : {}),
    })));
  const system = `You are expanding an authoritative section allocation into a prose-generation-ready outline. The allocation below is the complete story structure. Do not construct, allocate, restructure, resolve, merge, split, replace, relocate, or replan story events. Return exactly one expansion for each supplied sectionID.

For each section, write an evocative title and an expandedSummary. The expandedSummary must preserve the section's coreSummary, dramaticEvent, resultingChange, storyArcBeatID, container, position, and allocatedWordBudget. Develop all primary and supporting events that prose must dramatize, in chronological and causal order, with relevant character actions, motivations, interactions, discoveries, conflicts, decisions, and consequences. Add sufficient new supporting material to sustain the assigned container and word budget; do not merely paraphrase the core summary. Do not perform another section's event early or repeat it later. Earlier and later sections retain their own boundaries. The server will restore all allocation-owned fields by sectionID, so never attempt to change them.

For a section with designTurns, dramatize those already selected events, causes, choices, consequences, and payoffs in order. Use the allocated core as supporting context. Do not perform turns owned by other sections.

Reserved climax and resolution sections own their irreversible outcomes. Earlier sections establish prerequisites, complications, escalation, or cost; later sections inherit completed outcomes and develop distinct aftermath rather than replaying them.

Retain the canonical recipe, Story Non-Negotiables, selected characters, world rules, accepted continuity, and creative direction. Supporting invention is allowed only when it develops the allocated section without displacing authored requirements. Return JSON matching the supplied expansion schema.`;
  const user = JSON.stringify({
    planningContext: planningView,
    ...(storyArchitecture ? { storyArchitecture } : {}),
    ...(causalContract ? { causalArchitecture: causalContract } : {}),
    allocation: allocationSections,
    allocationContract: "Allocation-owned fields are authoritative. Join expansions by sectionID and preserve order, beat, event, result, container, and budget.",
    recipeObligations: obligations.map((obligation) => ({ id: obligation.id, instruction: obligation.statement })),
  }, null, 2);
  return { system, user };
}

// One existing planning call now chooses an authored-recipe-grounded causal
// architecture BEFORE sizing the chapters. The architecture survives the
// allocator→outliner handoff; enrichment remains optional creative material.
export type StoryArchitecture = {
  arcExperience: string;
  centralQuestion: string;
  characterCausality: string;
  decisiveClimax: string;
  endingConsequence: string;
  deliberatelyOpenThreads: string;
};

/** A recipe-shaped event and its causal work, selected before section sizing. */
export type CausalStoryTurn = {
  cause: string;
  actorChoice: string;
  event: string;
  resultingChange: string;
  payoff: string;
  recipeRequirementIDs: string[];
};

type CausalBeatDesign = {
  beatIndex: number;
  development: string;
  /** Absent on older paid checkpoints; [] preserves already-covered beats. */
  storyTurns?: CausalStoryTurn[];
};

export type CausalArchitectureContract = {
  architecture: StoryArchitecture;
  beatDevelopments: CausalBeatDesign[];
  /** Beat indexes that still need development during allocation. */
  unresolvedBeatIndexes?: number[];
  /** Distinct provider material that could not be assigned safely to a beat. */
  provisionalDevelopments?: Array<{ beatIndex: number | null; development: string; reason: string }>;
};

const STORY_ARCHITECTURE_SCHEMA = {
  type: "object",
  properties: {
    arcExperience: { type: "string", minLength: 1, maxLength: 850 },
    centralQuestion: { type: "string", minLength: 1, maxLength: 650 },
    characterCausality: { type: "string", minLength: 1, maxLength: 850 },
    decisiveClimax: { type: "string", minLength: 1, maxLength: 850 },
    endingConsequence: { type: "string", minLength: 1, maxLength: 650 },
    deliberatelyOpenThreads: { type: "string", minLength: 1, maxLength: 650 },
  },
  required: ["arcExperience", "centralQuestion", "characterCausality", "decisiveClimax", "endingConsequence", "deliberatelyOpenThreads"],
  additionalProperties: false,
} as const;

const MAX_CAUSAL_TURNS_PER_BEAT = 4;
const CAUSAL_TURN_TEXT_LIMITS = { cause: 180, actorChoice: 160, event: 220, resultingChange: 180, payoff: 160 } as const;
const CAUSAL_TURN_SCHEMA = {
  type: "object",
  properties: {
    ...Object.fromEntries(Object.entries(CAUSAL_TURN_TEXT_LIMITS).map(([key, maxLength]) => [
      key, { type: "string", minLength: key === "actorChoice" || key === "payoff" ? 0 : 1, maxLength },
    ])),
    recipeRequirementIDs: { type: "array", maxItems: 8, items: { type: "string" } },
  },
  required: [...Object.keys(CAUSAL_TURN_TEXT_LIMITS), "recipeRequirementIDs"],
  additionalProperties: false,
} as const;

export function causalArchitectureOutputTokenBudget(beatCount: number): number {
  return Math.min(7_200, Math.max(2_600, 950 + beatCount * 510));
}

const CAUSAL_ARCHITECTURE_SCHEMA = {
  type: "object",
  properties: {
    architecture: STORY_ARCHITECTURE_SCHEMA,
    beatDevelopments: { type: "array", minItems: 1, maxItems: MAX_PLANNED_SECTIONS,
      items: { type: "object", properties: {
        beatIndex: { type: "integer", minimum: 0 },
        development: { type: "string", minLength: 1, maxLength: 850 },
        storyTurns: { type: "array", maxItems: MAX_CAUSAL_TURNS_PER_BEAT, items: CAUSAL_TURN_SCHEMA },
      }, required: ["beatIndex", "development", "storyTurns"], additionalProperties: false } },
  },
  required: ["architecture", "beatDevelopments"], additionalProperties: false,
} as const;

export function causalArchitectureSchemaForBeats(beats: Array<{ id: string }>) {
  const beatCount = beats.length;
  const maximumBeatIndex = Math.max(0, beatCount - 1);
  return {
    ...CAUSAL_ARCHITECTURE_SCHEMA,
    properties: {
      ...CAUSAL_ARCHITECTURE_SCHEMA.properties,
      beatDevelopments: {
        ...CAUSAL_ARCHITECTURE_SCHEMA.properties.beatDevelopments,
        minItems: beatCount,
        maxItems: beatCount,
        items: {
          ...CAUSAL_ARCHITECTURE_SCHEMA.properties.beatDevelopments.items,
          properties: {
            ...CAUSAL_ARCHITECTURE_SCHEMA.properties.beatDevelopments.items.properties,
            beatIndex: {
              ...CAUSAL_ARCHITECTURE_SCHEMA.properties.beatDevelopments.items.properties.beatIndex,
              maximum: maximumBeatIndex,
            },
          },
        },
      },
    },
  };
}

/** Only beats with a new story design need an explicit turn-owner join. Older
 * checkpoints and fixtures retain their previous allocation contract. */
export function sectionSchemaForStoryDesign<T extends { properties: Record<string, unknown>; required: readonly string[] }>(
  schema: T,
  causalContract?: CausalArchitectureContract,
  beatIndex?: number,
) {
  const counts = (causalContract?.beatDevelopments ?? [])
    .filter((beat) => beatIndex === undefined || beat.beatIndex === beatIndex)
    .map((beat) => beat.storyTurns?.length ?? 0);
  const count = Math.max(0, ...counts);
  if (!count) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, designTurnIndexes: {
      type: "array",
      maxItems: count,
      items: { type: "integer", minimum: 0, maximum: count - 1 },
    } },
    required: [...schema.required, "designTurnIndexes"],
  };
}

// Allocation is deliberately separate from the causal architecture call. New
// responses name the event owned by every section; the count/container fields
// below remain parser-only compatibility for already-persisted checkpoints.
const PLANNED_SECTION_SCHEMA = {
  type: "object",
  properties: {
    coreSummary: { type: "string", minLength: 1, maxLength: 1600 },
    event: { type: "string", minLength: 1, maxLength: 900 },
    resultingChange: { type: "string", minLength: 1, maxLength: 700 },
    dramaticFunction: { type: "string", enum: [...DRAMATIC_FUNCTIONS] },
    container: { type: "string", enum: ["scene", "developedScene", "setPiece", "sceneSequence", "chapter"] },
  },
  required: ["coreSummary", "event", "resultingChange", "dramaticFunction", "container"],
  additionalProperties: false,
} as const;

const DRAMATIC_FUNCTION_ALIASES: Record<string, DramaticFunction> = {
  opening: "setup",
  setup: "setup",
  trigger: "incitement",
  inciting_incident: "incitement",
  incitement: "incitement",
  choice: "commitment",
  commitment: "commitment",
  pressure: "escalation",
  escalation: "escalation",
  obstacle: "complication",
  complication: "complication",
  turn: "reversal",
  reversal: "reversal",
  low_point: "crisis",
  crisis: "crisis",
  showdown: "climax",
  climax: "climax",
  consequence: "consequence",
  consequences: "consequence",
  resolution: "resolution",
  aftermath: "aftermath",
  transformation: "transformation",
};

/** Normalize historical/free-text allocation metadata before it is locked. */
export function normalizeDramaticFunction(value: unknown, fallback: DramaticFunction = "complication"): DramaticFunction {
  return declaredDramaticFunction(value) ?? fallback;
}

function declaredDramaticFunction(value: unknown): DramaticFunction | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(DRAMATIC_FUNCTION_ALIASES, key) ? DRAMATIC_FUNCTION_ALIASES[key] : undefined;
}

type ArcBeatIdentity = { id: string; role?: string; label?: string; description?: string };

/** A label is metadata, not evidence that a story turn happened. An unknown or
 * out-of-role label must not relabel a scene or discard its completed events. */
function allocationFunctionForBeat(
  value: unknown,
  beat: ArcBeatIdentity,
  templateName: string,
): Pick<PlannedAllocationSection, "dramaticFunction" | "unresolvedDramaticFunction"> {
  const label = declaredDramaticFunction(value);
  if (label && arcRoleContract(beat, templateName).allowedFunctions.includes(label)) {
    return { dramaticFunction: label };
  }
  return {
    dramaticFunction: "",
    unresolvedDramaticFunction: typeof value === "string" && value.trim()
      ? value.trim().slice(0, 120) : "(undeclared)",
  };
}

const ALLOCATION_SCHEMA = {
  type: "object",
  properties: {
    allocations: {
      type: "array",
      minItems: 0,
      maxItems: MAX_PLANNED_SECTIONS,
      items: {
        type: "object",
        properties: {
          beatIndex: { type: "integer", minimum: 0 },
          sections: { type: "array", maxItems: 20, items: PLANNED_SECTION_SCHEMA },
          rationale: { type: "string", minLength: 1, maxLength: 1200 },
        },
        required: ["beatIndex", "sections", "rationale"],
        additionalProperties: false,
      },
    },
  },
  required: ["allocations"],
  additionalProperties: false,
} as const;

export type PlannedAllocationSection = {
  sectionID: string;
  position: number;
  storyArcBeatID: string;
  coreSummary: string;
  event: string;
  resultingChange: string;
  dramaticFunction: string;
  /** Diagnostic only; not a declared function or a coverage claim. */
  unresolvedDramaticFunction?: string;
  container: typeof NOVEL_LEAF_CONTAINERS[number] | "scene";
  allocatedWordBudget: number;
  designTurnIndexes?: number[];
  /** Server-joined canonical events, never accepted from allocation output. */
  designTurns?: CausalStoryTurn[];
};

/** Stable across retries because it is derived from the ordered allocation,
 * not from provider titles or response array identity. */
export function allocationSectionID(position: number): string {
  return `allocation_section_${String(position + 1).padStart(3, "0")}`;
}

function allocatedWordBudgetForContainer(container: PlannedAllocationSection["container"]): number {
  if (container in NOVEL_CONTAINER_WORD_TARGETS) {
    return NOVEL_CONTAINER_WORD_TARGETS[container as typeof NOVEL_LEAF_CONTAINERS[number]];
  }
  const range = plannedWordRangeForContainer(container);
  return Math.round((range.minWords + range.maxWords) / 2);
}

export function normalizeAllocationSectionIdentity(
  allocation: Map<string, Allocation>,
  beats: ArcBeatIdentity[],
  templateName?: string,
): Map<string, Allocation> {
  let position = 0;
  return new Map(beats.map((beat) => {
    const plan = allocation.get(beat.id);
    if (!plan?.plannedSections) return [beat.id, plan!] as [string, Allocation];
    const plannedSections = plan.plannedSections.map((section) => {
      const { unresolvedDramaticFunction, ...fields } = section;
      const label = templateName === undefined
        ? { dramaticFunction: section.dramaticFunction, ...(unresolvedDramaticFunction ? { unresolvedDramaticFunction } : {}) }
        : allocationFunctionForBeat(unresolvedDramaticFunction ?? section.dramaticFunction, beat, templateName);
      return {
        ...fields,
        ...label,
        sectionID: allocationSectionID(position),
        position: position++,
        storyArcBeatID: beat.id,
        coreSummary: section.coreSummary?.trim() || section.event,
        allocatedWordBudget: allocatedWordBudgetForContainer(section.container),
      };
    });
    const containerCounts = { scene: 0, developedScene: 0, setPiece: 0, sceneSequence: 0, chapter: 0 } as NovelContainerCounts;
    for (const section of plannedSections) containerCounts[section.container]++;
    return [beat.id, { ...plan, plannedSections, minSections: plannedSections.length, containerCounts }] as [string, Allocation];
  }));
}

type Allocation = {
  minSections: number;
  /** Ordered provider-authored events for new allocation responses. */
  plannedSections?: PlannedAllocationSection[];
  /** At least one new section is required for every previously uncovered beat. */
  coverageMinimum?: number;
  /** The planner's requested minimum, retained when budgeting scales extras. */
  allocationMinimum?: number;
  /** The container-aware budget chosen by the novel planner. */
  containerCounts?: NovelContainerCounts;
  rationale: string;
};

type NovelContainerCounts = Record<typeof NOVEL_LEAF_CONTAINERS[number], number>;

export class AllocationBudgetConstraintError extends Error {
  readonly code = "allocation_budget_constraint";

  constructor(message: string) {
    super(message);
    this.name = "AllocationBudgetConstraintError";
  }
}

// Retain the historical mixed-token estimate for non-authoritative telemetry.
// ALL novel planning and acceptance below use word targets, never token budgets.
export const NOVEL_MIXED_SECTION_ESTIMATE_TOKENS = 3500;
export function maximumBudgetedNewSections(req: OutlineFromRecipeRequest): number {
  if (requestedStoryMaterialFormat(req) !== "novel") return MAX_PLANNED_SECTIONS;
  const remainingWords = NOVEL_MAX_WORDS - projectedExpectedWords(req.existingSections ?? []);
  return Math.max(0, Math.min(MAX_PLANNED_SECTIONS,
    Math.floor(Math.max(0, remainingWords) / NOVEL_MIXED_SECTION_ESTIMATE_WORDS)));
}

export function maximumContainerPlannedNewSections(req: OutlineFromRecipeRequest): number {
  return maximumBudgetedNewSections(req);
}

function projectedPlannedContainerWords(allocation: Map<string, Allocation>): number {
  return Array.from(allocation.values()).reduce((total, plan) =>
    total + NOVEL_LEAF_CONTAINERS.reduce((sum, container) =>
      sum + (plan.containerCounts?.[container] ?? 0) * NOVEL_CONTAINER_WORD_TARGETS[container], 0), 0);
}

/** Reconcile the entire new-novel plan IN WORDS before the paid first pass.
 * Existing accepted work counts once; no new model call, repair, or failure.
 * A correctly typed but underlength model plan is NOT an acceptable budget.
 * Preserve its authored beat movements and existing slots. Extra substantial
 * chapters are distributed in proportion to developed beat allocations, with
 * every addition named in the generated first-pass section contract.
 */
export function fitAllocationToNovelBudget(
  allocation: Map<string, Allocation>,
  req: OutlineFromRecipeRequest,
): Map<string, Allocation> {
  if (requestedStoryMaterialFormat(req) !== "novel") return allocation;

  const normalized = new Map<string, Allocation>();
  const missingMixBeatIDs: string[] = [];
  for (const [beatID, plan] of allocation.entries()) {
    const counts: NovelContainerCounts = { scene: 0, developedScene: 0, setPiece: 0, sceneSequence: 0, chapter: 0 };
    if (plan.plannedSections) {
      for (const section of plan.plannedSections) {
        if (Object.hasOwn(counts, section.container)) counts[section.container as keyof NovelContainerCounts]++;
      }
    } else {
      if (!plan.containerCounts && plan.minSections > 0) missingMixBeatIDs.push(beatID);
      for (const container of NOVEL_LEAF_CONTAINERS) {
        counts[container] = Math.max(0, Math.floor(plan.containerCounts?.[container] ?? 0));
      }
    }
    let countTotal = NOVEL_LEAF_CONTAINERS.reduce((sum, type) => sum + counts[type], 0);
    const requestedMinimum = plan.plannedSections ? plan.plannedSections.length : Math.max(0, Math.floor(plan.minSections));
    while (countTotal < requestedMinimum) {
      const next = countTotal % 2 === 0 ? "scene" : "developedScene";
      counts[next]++;
      countTotal++;
    }
    normalized.set(beatID, { ...plan, ...(plan.plannedSections ? { plannedSections: plan.plannedSections.map((section) => ({ ...section })) } : {}), minSections: countTotal,
      coverageMinimum: plan.coverageMinimum ?? 1, containerCounts: counts });
  }

  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  const nominalRemainingWords = Math.max(0, NOVEL_MAX_WORDS - existingWords);
  const acceptedRemainingWords = Math.max(0, NOVEL_ACCEPTED_MAX_WORDS - existingWords);
  const plannedWords = () => projectedPlannedContainerWords(normalized);
  const sectionCount = () => Array.from(normalized.values()).reduce((sum, plan) => sum + plan.minSections, 0);

  // Historical missing-container recovery: raise the scale of placeholder
  // scenes without changing their counts, using the same word budget table.
  let upgraded = true;
  while (missingMixBeatIDs.length > 0 &&
    existingWords + plannedWords() < NOVEL_PREFERRED_MIN_WORDS && upgraded) {
    upgraded = false;
    for (const beatID of missingMixBeatIDs) {
      if (existingWords + plannedWords() >= NOVEL_PREFERRED_MIN_WORDS) break;
      const counts = normalized.get(beatID)!.containerCounts!;
      const shorter = (["scene", "developedScene", "setPiece", "sceneSequence"] as const)
        .find((type) => counts[type] > 0);
      if (!shorter) continue;
      // Never widen a malformed plan past the nominal word ceiling.
      const increase = NOVEL_CONTAINER_WORD_TARGETS.chapter - NOVEL_CONTAINER_WORD_TARGETS[shorter];
      if (plannedWords() + increase > nominalRemainingWords) continue;
      counts[shorter]--;
      counts.chapter++;
      upgraded = true;
    }
  }

  // Respect the nominal 125k word ceiling on NEW first-pass plans.
  // Preserve at least one planned section for each covered beat.
  const positiveBeats = Array.from(normalized.values()).filter((plan) => plan.minSections > 0).length;
  while (plannedWords() > nominalRemainingWords) {
    const candidates = Array.from(normalized.entries()).flatMap(([beatID, plan]) =>
      NOVEL_LEAF_CONTAINERS.filter((type) => plan.plannedSections
        ? type !== "scene" && plan.containerCounts![type] > 0
        : plan.containerCounts![type] > 1 && sectionCount() > positiveBeats)
        .map((type) => ({ beatID, plan, type, words: NOVEL_CONTAINER_WORD_TARGETS[type] })));
    if (!candidates.length) break;
    const selected = candidates.sort((left, right) => right.words - left.words)[0];
    if (selected.plan.plannedSections) {
      // Preserve named event ownership while fitting the deterministic word
      // ceiling: shrink the largest container to the next smaller valid
      // container instead of dropping an authored event.
      const index = selected.plan.plannedSections.findIndex((section) => section.container === selected.type);
      const replacement = selected.type === "chapter" ? "sceneSequence" : selected.type === "sceneSequence" ? "setPiece" : selected.type === "setPiece" ? "developedScene" : "scene";
      if (index >= 0 && NOVEL_CONTAINER_WORD_TARGETS[replacement] < NOVEL_CONTAINER_WORD_TARGETS[selected.type]) {
        selected.plan.plannedSections[index] = {
          ...selected.plan.plannedSections[index],
          container: replacement,
          allocatedWordBudget: allocatedWordBudgetForContainer(replacement),
        };
        selected.plan.containerCounts![selected.type]--;
        selected.plan.containerCounts![replacement]++;
        continue;
      }
      // A named allocation is authoritative. If it cannot be reduced to a
      // smaller valid container, leave the event in place rather than falling
      // through to the legacy anonymous-slot removal below.
      break;
    }
    selected.plan.containerCounts![selected.type]--;
    selected.plan.minSections--;
  }

  // Preserve model-authored section count, dramatic assignments, and section
  // types. A word-count shortfall is internal QA, not license to synthesize
  // another empty narrative slot. The planning model must provide enough
  // distinct dramatic substance in its FIRST allocation response; downstream
  // fitting may recover legacy malformed container mixes but never pad a valid
  // first-pass outline with additional sections.

  // The returned plan remains recoverable even for impossible one-beat/fully
  // accepted corner cases; never introduce a new terminal failure condition.
  // Never pollute the provider-authored causal rationale with numeric fitter notes.
  // Its distinct planned events remain the first pass's narrative commitments.
  return normalized;
}

export class AllocationRetryRequired extends Error {
  constructor(public readonly reason: string) {
    super(`allocation planner requires one bounded retry: ${reason}`);
    this.name = "AllocationRetryRequired";
  }
}

export function suggestionContractFingerprint(suggestion: Suggestion): string {
  // Beat identity is deliberately excluded: replaying the same section under
  // another Story Arc beat is still the same section contract.
  return [
    suggestion.title,
    suggestion.summary,
    suggestion.dramaticEvent ?? "",
    suggestion.resultingChange ?? "",
    suggestion.terminalState ?? "",
  ].map((value) => String(value).trim().replace(/\s+/g, " ").toLocaleLowerCase()).join("|");
}

/** An exact dramatic outcome belongs to one section, regardless of title or beat.
 * Require all three change-bearing fields to avoid discarding legitimate
 * callbacks or sections with incomplete legacy contracts. */
function narrativeChangeFingerprint(suggestion: Suggestion): string | null {
  const fields = [suggestion.dramaticEvent, suggestion.resultingChange, suggestion.terminalState]
    .map((value) => typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLocaleLowerCase() : "");
  return fields.every(Boolean) ? fields.join("|") : null;
}

/**
 * A title is not the whole dramatic contract, but repeating an exact title
 * across Story Arc beats is a reliable hard signal that the planner replayed
 * an event under a new beat. Keep this separate from repair validation, where
 * duplicate titles are temporarily allowed while a stable index is replaced.
 */
export function assertDistinctOutlineTitles(suggestions: Suggestion[]): void {
  const seen = new Map<string, number>();
  suggestions.forEach((suggestion, index) => {
    const key = suggestion.title.trim().replace(/\s+/g, " ").toLocaleLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      throw new Error(`duplicate outline title across sections: ${suggestion.title} (sections ${prior + 1} and ${index + 1})`);
    }
    seen.set(key, index);
  });
}

export function removeDuplicateOutlineSections(
  suggestions: Suggestion[],
  requiredFunctionsByBeat?: Map<string, DramaticFunction[]>,
): { suggestions: Suggestion[]; removed: Array<{ title: string; index: number }> } {
  const titleKey = (section: Suggestion) =>
    section.title.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  // If an ordinary section replays the designated climax or resolution,
  // keep the canonical required event instead of the first duplicate.
  const reservedTitles = new Map<string, number>();
  const reservedChanges = new Map<string, number>();
  suggestions.forEach((suggestion, index) => {
    const required = requiredFunctionsByBeat?.get(suggestion.storyArcBeatID) ?? [];
    if (!suggestion.dramaticFunction || !required.includes(suggestion.dramaticFunction)) return;
    const title = titleKey(suggestion);
    if (!reservedTitles.has(title)) reservedTitles.set(title, index);
    const narrative = narrativeChangeFingerprint(suggestion);
    if (narrative && !reservedChanges.has(narrative)) reservedChanges.set(narrative, index);
  });
  const seenContracts = new Set<string>();
  const seenTitles = new Set<string>();
  const seenNarrativeChanges = new Set<string>();
  const kept: Suggestion[] = [];
  const removed: Array<{ title: string; index: number }> = [];
  for (const [index, suggestion] of suggestions.entries()) {
    const contract = suggestionContractFingerprint(suggestion);
    const title = titleKey(suggestion);
    const narrative = narrativeChangeFingerprint(suggestion);
    if ((reservedTitles.has(title) && reservedTitles.get(title) !== index) ||
        (narrative !== null && reservedChanges.has(narrative) && reservedChanges.get(narrative) !== index) ||
        seenContracts.has(contract) || seenTitles.has(title) ||
        (narrative !== null && seenNarrativeChanges.has(narrative))) {
      removed.push({ title: suggestion.title, index });
      continue;
    }
    seenContracts.add(contract);
    seenTitles.add(title);
    if (narrative !== null) seenNarrativeChanges.add(narrative);
    kept.push(suggestion);
  }
  return { suggestions: kept, removed };
}

export function mergeSuggestionsByBeatOrder(
  beatOrder: string[],
  firstPass: Suggestion[],
  repaired: Suggestion[],
  dedupeDuplicates = false,
): Suggestion[] {
  const beatSet = new Set(beatOrder);
  const seen = new Set<string>();
  const byBeat = new Map<string, { firstPass: Suggestion[]; repaired: Suggestion[] }>();
  for (const beatID of beatOrder) {
    byBeat.set(beatID, { firstPass: [], repaired: [] });
  }

  for (const [source, suggestions] of [["first-pass", firstPass], ["repair", repaired]] as const) {
    for (const suggestion of suggestions) {
      if (!beatSet.has(suggestion.storyArcBeatID)) {
        throw new Error(`${source} suggestion references unknown beat ${suggestion.storyArcBeatID}`);
      }
      const fingerprint = suggestionContractFingerprint(suggestion);
      if (seen.has(fingerprint)) {
        if (dedupeDuplicates) continue;
        throw new Error(`duplicate section contract returned by ${source}: ${fingerprint}`);
      }
      seen.add(fingerprint);
      byBeat.get(suggestion.storyArcBeatID)![source === "first-pass" ? "firstPass" : "repaired"].push(suggestion);
    }
  }

  return beatOrder.flatMap((beatID) => {
    const grouped = byBeat.get(beatID)!;
    return [...grouped.firstPass, ...grouped.repaired];
  });
}

export function mergeRepairedSuggestions(
  beatOrder: string[],
  beatIds: Set<string>,
  allocation: Map<string, Allocation>,
  firstPass: Suggestion[],
  repaired: Suggestion[],
): Suggestion[] {
  const merged = mergeSuggestionsByBeatOrder(beatOrder, firstPass, repaired);
  return validateSuggestions({ suggestions: merged }, beatIds, allocation).suggestions;
}

export function parseAndValidateAllocation(
  raw: string,
  beats: ArcBeatIdentity[],
  finishReason?: string,
  onArchitecture?: (architecture: StoryArchitecture) => void,
  templateName?: string,
): Map<string, Allocation> {
  let parsed: unknown;
  try {
    parsed = parseOutlineJSON(raw, finishReason);
  } catch (error) {
    if (error instanceof OutlineOutputExhaustedError) throw error;
    throw new Error("allocation planner returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("allocation planner response must be an object");
  }
  const allocations = (parsed as { allocations?: unknown }).allocations;
  if (!Array.isArray(allocations)) {
    throw new Error("allocation planner response missing allocations array");
  }

  const validBeatIDs = new Set(beats.map((beat) => beat.id));
  const seen = new Set<string>();
  const out = new Map<string, Allocation>();
  let allocationPosition = 0;
  for (const item of allocations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("allocation contains a malformed item");
    }
    const candidate = item as Record<string, unknown>;
    const unexpectedKeys = Object.keys(candidate).filter((key) =>
      !["beatIndex", "sections", "minSections", "containerCounts", "rationale"].includes(key)
    );
    if (unexpectedKeys.length > 0) {
      throw new Error(
        `allocation contains unexpected field(s): ${unexpectedKeys.join(", ")}`,
      );
    }
    const beatIndex = candidate.beatIndex;
    const rawSections = candidate.sections;
    const minSections = candidate.minSections;
    const rationale = candidate.rationale;
    if (!Number.isInteger(beatIndex) || Number(beatIndex) < 0 || Number(beatIndex) >= beats.length) {
      throw new Error(`allocation contains unknown beatIndex: ${String(beatIndex)}`);
    }
    // The model returns only an ordinal. The server resolves it to the exact
    // canonical supplied beat ID; UUID spelling is never model-authored.
    const beat = beats[Number(beatIndex)];
    const beatID = beat.id;
    if (seen.has(beatID)) {
      throw new Error(`allocation contains duplicate beatIndex: ${String(beatIndex)}`);
    }
    if (typeof rationale !== "string" || rationale.trim() === "") {
      throw new Error(`allocation has missing rationale for beat ${beatID}`);
    }
    let plannedSections: PlannedAllocationSection[] | undefined;
    if (Array.isArray(rawSections)) {
      if (rawSections.length > 20) throw new Error(`allocation has too many planned sections for beat ${beatID}`);
      plannedSections = rawSections.map((rawSection, sectionIndex) => {
        if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) {
          throw new Error(`allocation has malformed planned section ${sectionIndex + 1} for beat ${beatID}`);
        }
        const section = rawSection as Record<string, unknown>;
        const event = section.event;
        const coreSummary = section.coreSummary;
        const resultingChange = section.resultingChange;
        const dramaticFunction = section.dramaticFunction;
        const container = section.container;
        if (typeof event !== "string" || !event.trim() || event.length > 900 ||
            (coreSummary !== undefined && (typeof coreSummary !== "string" || !coreSummary.trim() || coreSummary.length > 1600)) ||
            typeof resultingChange !== "string" || !resultingChange.trim() || resultingChange.length > 700 ||
            typeof container !== "string" || !["scene", "developedScene", "setPiece", "sceneSequence", "chapter"].includes(container)) {
          throw new Error(`allocation has invalid planned section ${sectionIndex + 1} for beat ${beatID}`);
        }
        // Historical responses may echo server-owned metadata. The validated
        // parent beatIndex and section array order take precedence over it.
        const position = allocationPosition++;
        const canonicalID = allocationSectionID(position);
        return {
          sectionID: canonicalID,
          position,
          storyArcBeatID: beatID,
          coreSummary: typeof coreSummary === "string" ? coreSummary.trim() : event.trim(),
          event: event.trim(),
          resultingChange: resultingChange.trim(),
          ...(templateName === undefined
            ? { dramaticFunction: normalizeDramaticFunction(dramaticFunction) }
            : allocationFunctionForBeat(dramaticFunction, beat, templateName)),
          container: container as PlannedAllocationSection["container"],
          allocatedWordBudget: allocatedWordBudgetForContainer(container as PlannedAllocationSection["container"]),
          ...(Array.isArray(section.designTurnIndexes)
            ? { designTurnIndexes: section.designTurnIndexes.filter((index): index is number =>
              typeof index === "number" && Number.isInteger(index) && index >= 0 && index < MAX_CAUSAL_TURNS_PER_BEAT) }
            : {}),
        };
      });
    } else {
      if (!Number.isInteger(minSections) || Number(minSections) < 0 || Number(minSections) > 20) {
        throw new Error(`allocation has invalid minSections for beat ${beatID}`);
      }
    }
    const derivedMinSections = plannedSections ? plannedSections.length : Number(minSections);
    // Legacy checkpoints may omit planned sections; strict live planner
    // responses use the ordered sections array above.
    const rawCounts = candidate.containerCounts;
    let containerCounts: NovelContainerCounts | undefined;
    if (plannedSections) {
      const counts = { scene: 0, developedScene: 0, setPiece: 0, sceneSequence: 0, chapter: 0 } as NovelContainerCounts;
      for (const section of plannedSections) {
        if (Object.hasOwn(counts, section.container)) counts[section.container as keyof NovelContainerCounts]++;
      }
      containerCounts = counts;
    }
    if (rawCounts && typeof rawCounts === "object" && !Array.isArray(rawCounts) &&
      Object.keys(rawCounts).length === NOVEL_LEAF_CONTAINERS.length &&
      NOVEL_LEAF_CONTAINERS.every((container) =>
        Object.hasOwn(rawCounts, container) &&
        Number.isInteger((rawCounts as Record<string, unknown>)[container]) &&
        Number((rawCounts as Record<string, unknown>)[container]) >= 0 &&
        Number((rawCounts as Record<string, unknown>)[container]) <= 20)) {
      const counts = Object.fromEntries(NOVEL_LEAF_CONTAINERS.map((container) =>
        [container, Number((rawCounts as Record<string, number>)[container])])) as NovelContainerCounts;
      if (NOVEL_LEAF_CONTAINERS.reduce((sum, container) => sum + counts[container], 0) === derivedMinSections) {
        if (!plannedSections) containerCounts = counts;
      }
    }
    // A mistaken sum or incomplete mix is not a reason to fail a usable
    // outline run. The budget fitter detects any missing/partial mix and
    // conservatively falls back to the previous chapter-equivalent plan.
    seen.add(beatID);
    out.set(beatID, {
      minSections: derivedMinSections,
      coverageMinimum: derivedMinSections > 0 ? 1 : 0,
      allocationMinimum: derivedMinSections,
      ...(containerCounts ? { containerCounts } : {}),
      ...(plannedSections ? { plannedSections } : {}),
      rationale,
    });
  }
  if (out.size !== validBeatIDs.size) {
    const missing = beats.filter((beat) => !seen.has(beat.id)).map((beat) =>
      beat.id
    );
    throw new Error(`allocation is missing beat(s): ${missing.join(", ")}`);
  }
  // Legacy saved provider fixtures/checkpoints contain allocations only.
  // Live strict-schema responses include storyArchitecture; reject malformed
  // content rather than silently promoting a half-formed plan.
  const rawArchitecture = (parsed as Record<string, unknown>).storyArchitecture;
  if (rawArchitecture !== undefined) {
    const keys = STORY_ARCHITECTURE_SCHEMA.required;
    if (!rawArchitecture || typeof rawArchitecture !== "object" || Array.isArray(rawArchitecture) ||
        Object.keys(rawArchitecture).length !== keys.length) {
      throw new Error("allocation contains malformed storyArchitecture");
    }
    const values = rawArchitecture as Record<string, unknown>;
    const architecture = {} as StoryArchitecture;
    for (const key of keys) {
      const value = values[key];
      const maxLength = STORY_ARCHITECTURE_SCHEMA.properties[key].maxLength;
      if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
        throw new Error(`allocation contains invalid storyArchitecture.${key}`);
      }
      architecture[key] = value.trim();
    }
    onArchitecture?.(architecture);
  }
  return new Map(beats.map((beat) => [beat.id, out.get(beat.id)!]));
}

/** Extract complete allocation entries recoverable from a length-truncated JSON
 * response. The raw response remains authoritative evidence; this helper only
 * returns safely closed objects and never promotes them to a completed plan. */
export function recoverableAllocationEntries(raw: string, beats: Array<{ id: string }>): Array<Record<string, unknown>> {
  const allocationsKey = raw.indexOf('"allocations"');
  const arrayStart = allocationsKey >= 0 ? raw.indexOf("[", allocationsKey) : -1;
  if (arrayStart < 0) return [];
  let depth = 0;
  let objectStart = -1;
  let inString = false;
  let escaped = false;
  const recovered: Array<Record<string, unknown>> = [];
  for (let index = arrayStart + 1; index < raw.length; index++) {
    const character = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === "{") {
      if (depth === 0) objectStart = index;
      depth++;
    } else if (character === "}") {
      depth--;
      if (depth === 0 && objectStart >= 0) {
        try {
          const candidate = JSON.parse(raw.slice(objectStart, index + 1)) as Record<string, unknown>;
          const beatIndex = candidate.beatIndex;
          const sections = candidate.sections;
          if (Number.isInteger(beatIndex) && Number(beatIndex) >= 0 && Number(beatIndex) < beats.length && Array.isArray(sections)) {
            const validSections = sections.filter((section) => {
              if (!section || typeof section !== "object" || Array.isArray(section)) return false;
              const value = section as Record<string, unknown>;
              return typeof value.event === "string" && value.event.trim() !== "" &&
                typeof value.resultingChange === "string" && value.resultingChange.trim() !== "" &&
                typeof value.dramaticFunction === "string" && typeof value.container === "string";
            });
            if (validSections.length > 0) recovered.push({ ...candidate, sections: validSections });
          }
        } catch {
          // The containing object was not complete JSON; preserve the raw
          // response but do not guess at its usable contents.
        }
        objectStart = -1;
      }
    } else if (character === "]" && depth === 0) {
      break;
    }
  }
  return recovered;
}

export function recoverableAllocationEntryCount(raw: string, beats: Array<{ id: string }>): number {
  return recoverableAllocationEntries(raw, beats).reduce((count, item) =>
    count + (Array.isArray(item.sections) ? item.sections.length : 0), 0);
}

function parseCausalStoryTurns(raw: unknown, obligations?: readonly Pick<RecipeObligation, "id">[]): CausalStoryTurn[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const validRequirementIDs = obligations ? new Set(obligations.map(({ id }) => id)) : undefined;
  return raw.slice(0, MAX_CAUSAL_TURNS_PER_BEAT).flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const turn = value as Record<string, unknown>;
    const candidate = {} as CausalStoryTurn;
    for (const field of Object.keys(CAUSAL_TURN_TEXT_LIMITS) as Array<keyof typeof CAUSAL_TURN_TEXT_LIMITS>) {
      const text = typeof turn[field] === "string" ? turn[field].trim() : "";
      if (!text && field !== "actorChoice" && field !== "payoff") return [];
      candidate[field] = text.slice(0, CAUSAL_TURN_TEXT_LIMITS[field]);
    }
    candidate.recipeRequirementIDs = Array.isArray(turn.recipeRequirementIDs)
      ? Array.from(new Set(turn.recipeRequirementIDs.filter((id): id is string => typeof id === "string" &&
        id.length <= 80 && !!id && (!validRequirementIDs || validRequirementIDs.has(id))))).slice(0, 8)
      : [];
    return [candidate];
  });
}

export function parseAndValidateCausalArchitecture(
  raw: string,
  beats: Array<{ id: string }>,
  obligations?: readonly Pick<RecipeObligation, "id">[],
): CausalArchitectureContract {
  let parsed: unknown;
  try { parsed = parseOutlineJSON(raw); } catch (_) { throw new Error("causal architecture returned invalid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("causal architecture must be an object");
  const value = parsed as Record<string, unknown>;
  const rawArchitecture = value.architecture;
  if (!rawArchitecture || typeof rawArchitecture !== "object" || Array.isArray(rawArchitecture)) throw new Error("causal architecture missing architecture");
  const architecture = {} as StoryArchitecture;
  for (const key of STORY_ARCHITECTURE_SCHEMA.required) {
    const item = (rawArchitecture as Record<string, unknown>)[key];
    const maxLength = STORY_ARCHITECTURE_SCHEMA.properties[key].maxLength;
    if (typeof item !== "string" || !item.trim() || item.length > maxLength) throw new Error(`causal architecture has invalid ${key}`);
    architecture[key] = item.trim();
  }
  if (!Array.isArray(value.beatDevelopments)) throw new Error("causal architecture missing beat developments");
  const seen = new Set<number>();
  const provisionalDevelopments: CausalArchitectureContract["provisionalDevelopments"] = [];
  const beatDevelopments = value.beatDevelopments.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      provisionalDevelopments.push({ beatIndex: null, development: "", reason: "malformed_entry" });
      return [];
    }
    const candidate = item as Record<string, unknown>;
    const beatIndex = candidate.beatIndex;
    const development = typeof candidate.development === "string" ? candidate.development.trim() : "";
    const numericBeatIndex = Number.isInteger(beatIndex) ? Number(beatIndex) : null;
    if (numericBeatIndex === null || numericBeatIndex < 0 || numericBeatIndex >= beats.length) {
      if (development) provisionalDevelopments.push({ beatIndex: numericBeatIndex, development, reason: "out_of_range_index" });
      return [];
    }
    if (!development || development.length > 850) {
      provisionalDevelopments.push({ beatIndex: numericBeatIndex, development, reason: "empty_or_oversized_development" });
      return [];
    }
    if (seen.has(numericBeatIndex)) {
      provisionalDevelopments.push({ beatIndex: numericBeatIndex, development, reason: "duplicate_index" });
      return [];
    }
    seen.add(numericBeatIndex);
    const storyTurns = parseCausalStoryTurns(candidate.storyTurns, obligations);
    return [{ beatIndex: numericBeatIndex, development, ...(storyTurns ? { storyTurns } : {}) }];
  });
  const unresolvedBeatIndexes = beats.map((_, index) => index).filter((index) => !seen.has(index));
  return {
    architecture,
    beatDevelopments: beatDevelopments.sort((a, b) => a.beatIndex - b.beatIndex),
    ...(unresolvedBeatIndexes.length > 0 ? { unresolvedBeatIndexes } : {}),
    ...(provisionalDevelopments.length > 0 ? { provisionalDevelopments } : {}),
  };
}

export function completeCausalArchitectureFromAllocation(
  causalContract: CausalArchitectureContract,
  beats: Array<{ id: string }>,
  allocation: Map<string, Allocation>,
): CausalArchitectureContract {
  const developments = new Map(causalContract.beatDevelopments.map((item) => [item.beatIndex, item]));
  const unresolved: number[] = [];
  for (let beatIndex = 0; beatIndex < beats.length; beatIndex++) {
    if (developments.has(beatIndex)) continue;
    const rationale = allocation.get(beats[beatIndex].id)?.rationale?.trim();
    if (rationale) developments.set(beatIndex, { beatIndex, development: rationale });
    else unresolved.push(beatIndex);
  }
  const beatDevelopments = Array.from(developments.values())
    .filter(({ beatIndex }) => beatIndex >= 0 && beatIndex < beats.length)
    .sort((a, b) => a.beatIndex - b.beatIndex);
  return {
    ...causalContract,
    beatDevelopments,
    ...(unresolved.length > 0 ? { unresolvedBeatIndexes: unresolved } : { unresolvedBeatIndexes: undefined }),
  };
}

/** Resolve local ordinals into already selected events before fitting the
 * budget or checkpointing. Bad join metadata must not erase a paid turn. */
export function bindCausalStoryDesignToAllocation(
  allocation: Map<string, Allocation>,
  req: OutlineFromRecipeRequest,
  causalContract?: CausalArchitectureContract,
): Map<string, Allocation> {
  if (!causalContract?.beatDevelopments.some((beat) => beat.storyTurns?.length)) return allocation;
  const beatsWithExisting = new Set((req.existingSections ?? []).map((s) => s.storyArcBeatID));
  const isNovel = requestedStoryMaterialFormat(req) === "novel";
  const existingWords = projectedExpectedWords(req.existingSections ?? []);
  let plannedCount = Array.from(allocation.values()).reduce((count, plan) => count + plan.minSections, 0);
  const bound = new Map(allocation);
  for (const { beatIndex, storyTurns } of causalContract.beatDevelopments) {
    const beatID = req.arcTemplate.beats[beatIndex]?.id;
    if (!storyTurns?.length || !beatID) continue;
    const plan = allocation.get(beatID);
    if (!plan?.plannedSections) continue; // Historical count-only checkpoint.
    let sections = plan.plannedSections;
    if (!sections.length) {
      // Recover actual story work on an uncovered beat if budget allows.
      const container = storyTurns.length > 1 ? "developedScene" : "scene";
      const words = allocatedWordBudgetForContainer(container);
      // Reserve an authored beat before fitting. Other named containers
      // can shrink; their event ownership never moves. Only skip when even
      // the smallest legal allocation cannot fit around accepted work.
      const minimumNamedWords = (plannedCount + 1) * NOVEL_CONTAINER_WORD_TARGETS.scene;
      if (beatsWithExisting.has(beatID) || plannedCount >= MAX_PLANNED_SECTIONS ||
          (isNovel && existingWords + minimumNamedWords > NOVEL_MAX_WORDS)) continue;
      sections = [{
        sectionID: "", position: 0, storyArcBeatID: beatID,
        coreSummary: "", event: "", resultingChange: "",
        dramaticFunction: "", unresolvedDramaticFunction: "(undeclared)",
        container, allocatedWordBudget: words,
      }];
      plannedCount++;
    }
    const owners = new Array<number | undefined>(storyTurns.length).fill(undefined);
    let previousTurn = -1;
    for (const [sectionIndex, section] of sections.entries()) {
      const declared = Array.from(new Set(section.designTurnIndexes ?? [])).sort((a, b) => a - b);
      for (const turnIndex of declared) {
        if (!Number.isInteger(turnIndex) || turnIndex < 0 || turnIndex >= storyTurns.length || turnIndex <= previousTurn) continue;
        owners[turnIndex] = sectionIndex;
        previousTurn = turnIndex;
      }
    }
    // A provider may explicitly map a new turn in a covered beat, but never
    // automatically replay already accepted work by assigning missing turns.
    for (let i = 0; !beatsWithExisting.has(beatID) && i < owners.length; i++) {
      if (owners[i] !== undefined) continue;
      const before = owners[i - 1] ?? 0;
      const after = owners.slice(i + 1).find((owner) => owner !== undefined) ?? sections.length - 1;
      const ordinal = Math.round(i * (sections.length - 1) / Math.max(1, owners.length - 1));
      owners[i] = Math.max(before, Math.min(ordinal, after));
    }
    const indexesByOwner = new Map<number, number[]>();
    owners.forEach((sectionIndex, turnIndex) => {
      if (sectionIndex === undefined) return;
      const owned = indexesByOwner.get(sectionIndex) ?? [];
      owned.push(turnIndex);
      indexesByOwner.set(sectionIndex, owned);
    });
    const plannedSections = sections.map((section, sectionIndex) => {
      const designTurnIndexes = indexesByOwner.get(sectionIndex);
      if (!designTurnIndexes?.length) {
        const { designTurnIndexes: _priorIndexes, designTurns: _priorTurns, ...unbound } = section;
        return unbound;
      }
      const designTurns = designTurnIndexes.map((index) => storyTurns[index]);
      const event = designTurns.map((turn) => turn.event).join(" ");
      const resultingChange = designTurns.map((turn) => turn.resultingChange).join(" ");
      const alreadyBound = section.designTurns?.length && section.event === event && section.resultingChange === resultingChange;
      // Do not append allocator-authored prose that may describe a different
      // outcome. All source turns are also supplied to expansion in full.
      const coreSummary = alreadyBound ? section.coreSummary : [
        event, resultingChange,
        ...designTurns.flatMap(({ cause, actorChoice, payoff }) => [cause, actorChoice, payoff]),
      ].filter(Boolean).join(" ").slice(0, 2_000);
      return { ...section, designTurnIndexes, designTurns, event, resultingChange, coreSummary };
    });
    const containerCounts = { scene: 0, developedScene: 0, setPiece: 0, sceneSequence: 0, chapter: 0 };
    for (const { container } of plannedSections) containerCounts[container]++;
    bound.set(beatID, { ...plan, plannedSections, minSections: plannedSections.length,
      coverageMinimum: Math.max(1, plan.coverageMinimum ?? 0), allocationMinimum: plannedSections.length, containerCounts });
  }
  return bound;
}

export function buildAllocationPrompt(
  req: OutlineFromRecipeRequest,
  obligations: RecipeObligation[] = [],
  causalContract?: CausalArchitectureContract,
  mode: "allocation" | "causal" = "allocation",
): { system: string; user: string } {
  const isNovel = requestedStoryMaterialFormat(req) === "novel";
  const causalMode = mode === "causal";
  const maxBudgetedSections = isNovel ? maximumContainerPlannedNewSections(req) : maximumBudgetedNewSections(req);
  const containerBudgetInstructions = isNovel
    ? `Budget in finished-prose WORDS, never API output tokens. Return the distinct causal developments each beat needs and choose an appropriate container for each one. The server owns final word budgets and fits the returned containers deterministically. The plan must still contain enough distinct dramatic substance to support the requested book length; never add filler or duplicate events.`
    : "Allocate the number of format-appropriate sections needed for complete Story Arc coverage without the novel-only word or container budget.";
  const system =
    `${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}

${causalMode
      ? "You are the existing outline pipeline's causal architect. Use the canonical recipe, verified enrichment, accepted sections, and ordered Story Arc to select one coherent book-level story and causal progression."
      : "You are the existing outline pipeline's causal planner and section allocator. Use the canonical recipe, verified enrichment, accepted sections, and ordered Story Arc to select one coherent story and allocate its first-pass sections. This is not a new stage and must not change the response schema."}

${causalMode ? `## Book-level causal objective
Design the actual story before sizing it. Start from the author’s premise, non-negotiables, tone, and ending intent. Make required developments things that happen or tangible changed states. Use the arc to order this story, not to substitute a generic plot, investigation, or moral outcome. Do not emit section counts, container types, container counts, or word budgets.` : isNovel ? `## Binding whole-book creative objective
Plan a complete first-pass novel within the existing 115,000–125,000 finished-prose-word contract: minimum objective of 115,000 WORDS and hard maximum of 125,000 words. Word capacity is server-derived; do not choose the story to satisfy arithmetic, add filler, or assign containers without narrative justification. Distinct dramatic developments—not repeated conversations, explanations, or duplicate events—must support the target. Existing accepted sections count once. Budget in finished-prose WORDS, never API output tokens. Select dramatic shape BEFORE doing container arithmetic; do not let container size dictate creative substance.` : "Allocate the format-appropriate number of sections for complete arc coverage without novel-only word or container arithmetic."}

${causalContract ? `## Validated causal spine
	The supplied causal architecture is already selected. Preserve its story, climax, consequences, and each valid beat development; allocate residual sections without replacing those decisions. If a beat has storyTurns, assign each designed turn exactly once and in order using its zero-based designTurnIndexes within that beat. A section can realize multiple connected turns; a new supporting section supplies [] where the schema asks for it. Add only supporting events or details that deepen those commitments. ${causalContract.unresolvedBeatIndexes?.length ? `Beat indexes ${causalContract.unresolvedBeatIndexes.join(", ")} remain unresolved; develop them through the allocation rationale before section sizing.` : "All beat indexes have usable architecture material."}${causalContract.provisionalDevelopments?.length ? ` Preserve these additional provisional developments as context where relevant rather than silently discarding them: ${causalContract.provisionalDevelopments.map((item) => item.development).filter(Boolean).join(" | ")}` : ""}` : causalMode ? `## Causal architecture
	Establish a distinctive central conflict or narrative engine, substantial developments beyond the authored premise, meaningful participation by selected characters, concrete complications, reversals, lasting consequences, a developed middle, a recipe-consistent climax, and an aftermath that demonstrates what changed. Return exactly one beat development for each supplied Story Arc beat. Use every beatIndex from 0 through ${Math.max(0, req.arcTemplate.beats.length - 1)} exactly once, in canonical beat order. Before returning, confirm that every supplied index is represented. Do not return section allocations, section counts, container selection, container counts, per-section word budgets, or allocation rationales as output fields.` : `## Causal architecture
	Choose the story's central question, significant events, consequences, climax, and aftermath from the recipe and selected arc before sizing sections. Let events arise from whatever the recipe supports: character behavior, relationships, accidents, discoveries, environmental change, independent antagonists, technology, chance, or genre-specific phenomena. No mechanism or moral outcome is universal.`}

## Narrative development before allocation
Develop the chosen story substantially beyond events already explicit in the recipe. Consider meaningfully different possibilities before selecting the strongest compatible developments. Build breadth and depth through distinct experiences, complications, discoveries, unexpected turns, and lasting consequences; develop characters and world throughout the story rather than merely moving them between mandatory premise events. Establish enough substantive material to sustain the requested finished-prose length before assigning section counts. Do not substitute chapter-sized word allocations for dramatic substance, and do not let a brief announcement, introduction, movement, observation, or logistical step become a full chapter merely because capacity is available. Let the recipe determine the nature of these developments without imposing a universal conflict mechanism, emotional trajectory, or moral outcome.

## Causal architecture requirements
A major turn needs a preceding cause, a concrete event, the decisive actor's choice when applicable, a resulting change that later events inherit, and what it sets up or pays off when applicable. A scene does not need spectacle; a meaningful change in knowledge, obligation, stakes, or relationship can carry it. Give the story a sufficiently developed middle with distinct turns, and pay them off in the ending. Preserve already-realized accepted events rather than planning them again.

## Story Arc interpretation
Read the recipe and selected Story Arc as one brief: the recipe governs premise, genre, intended experience, characters, relationships, tone, world rules, and authored promises; the arc governs ordered structural progression. Use authored beat descriptions and custom requirements as higher-authority guidance than generic arc conventions. Preserve beat order, progression, climax placement, resolution requirements, continuity, and reader experience. Structural functions do not mandate a particular mechanism: a cost need not be self-sacrifice, a breakthrough need not be an investigation, and a changed world need not be morally improved or socially reconciled. Do not move an explicitly promised book-level event offstage or replace an authored character with an invented equivalent.

## Recipe obligations
Reserve distinct, materially appropriate developments for every required obligation below. An obligation about a character, relationship, world state, event, ending, or reader experience must be realized at that scope; do not manufacture plot events from supporting themes, motifs, empty fields, or planner material. Attach an exact obligation ID only when the section's event, resulting change, or terminal state genuinely realizes it.
${renderRequiredRecipeCoverage(obligations)}

${causalMode ? `## Causal architecture response contract
Return one coherent book-level architecture and exactly one concrete development for every supplied Story Arc beat. Return the architecture fields and beatDevelopments with beatIndex, development, and ordered storyTurns. Each turn has cause, actorChoice, event, resultingChange, payoff, and recipeRequirementIDs. Use empty actorChoice or payoff when that does not apply. An already-covered beat may have no new turns; a fresh beat should supply the distinct turns it needs (at most four major turns per beat). Link a requirement only when the turn materially realizes it; the narrative text carries the requirement. Do not return allocations, counts, containers, word budgets, or allocation rationales.` : `## Allocation contract
Return exactly one allocation for every ordered beat using the existing schema. Return an ordered section object for every planned section. Each section must perform distinct dramatic work and include the substantive developments needed to support its proposed sections. Each object must include a complete coreSummary, dramatic event, resulting change, dramatic function, and container type. These fields establish the authoritative section-by-section story structure; do not use anonymous counts or leave events for final generation. Preserve accepted sections and do not allocate padding. Map the designed turns before selecting containers. If the plan needs more depth, develop a distinct authored-compatible complication, consequence, or subplot during planning. The server derives section IDs, beat IDs, positions, and word budgets from the supplied beatIndex, section order, and container. Do not return those server-owned fields. Do not pack all story-wide obligations into the first beat.

${containerBudgetInstructions}
Choose each container from the narrative workload of that individual section: a scene is one focused movement, developedScene contains several connected movements, sceneSequence is a linked sequence, setPiece is a sustained high-complexity event, and chapter is reserved for multiple substantial movements that justify its larger word budget. Do not assign every section the largest container merely to reach the novel target; use the smallest container that can carry the planned work. Return JSON only.`}`;

  const planningView = buildArchitecturePlanningView(
    { ...req, storyMaterialEnrichment: req.storyMaterialEnrichment },
    obligations,
    req.storyMaterialEnrichment,
  );
  const existingSectionsByBeat = Object.fromEntries(req.arcTemplate.beats.map((beat) => [
    beat.id,
    (req.existingSections ?? []).filter((section) => section.storyArcBeatID === beat.id).map((section) => ({
      id: (section as any).id ?? null,
      title: section.title ?? null,
      summary: section.summary ?? null,
      terminalState: (section as any).terminalState ?? section.terminalBeat ?? null,
      recipeRequirementIDs: section.recipeRequirementIDs ?? [],
    })),
  ]));
  const existingUnlinkedSections = (req.existingSections ?? [])
    .filter((section) => !section.storyArcBeatID || !req.arcTemplate.beats.some((beat) => beat.id === section.storyArcBeatID))
    .map((section) => ({ title: section.title ?? null, summary: section.summary ?? null }));
  const user = JSON.stringify({
    planningContext: planningView,
    ...(causalContract ? { causalArchitecture: causalContract } : {}),
    ...(causalMode ? {
      causalArchitectureRequest: {
        expectedBeatCount: req.arcTemplate.beats.length,
        beats: req.arcTemplate.beats.map((beat, beatIndex) => ({ beatIndex, id: beat.id, label: beat.label, role: beat.role, description: beat.description })),
        instruction: `Return exactly one beat development for each supplied Story Arc beat. Use every beatIndex from 0 through ${Math.max(0, req.arcTemplate.beats.length - 1)} exactly once. Do not return allocations, container types, container counts, word budgets, or allocation rationale fields.`,
      },
    } : {}),
    existingSectionsByBeat,
    existingUnlinkedSections,
    ...(!causalMode ? { allocation: "Return one ordered sections array for every supplied Story Arc beat. Each section contains coreSummary, event, resultingChange, dramaticFunction, and container. When its schema includes designTurnIndexes, link only zero-based storyTurns owned by that section; otherwise omit the field. The server supplies section IDs, positions, beat IDs, and word budgets. The array length is the allocation; do not return minSections or containerCounts. Preserve accepted existing work and return an empty array for a beat already covered." } : {}),
    ...(!causalMode ? { dramaticFunctionsByBeatIndex: req.arcTemplate.beats.map((beat, beatIndex) => {
      const contract = arcRoleContract(beat, req.arcTemplate.name);
      return { beatIndex, allowed: contract.allowedFunctions, requiredWhenDramatized: contract.requiredFunctions };
    }) } : {}),
    ...(!causalMode && isNovel ? { containerWordTargets: NOVEL_CONTAINER_WORD_TARGETS,
      firstPassWordGoal: NOVEL_FIRST_PASS_WORD_GOAL, minimumNovelWords: NOVEL_PREFERRED_MIN_WORDS, maximumNovelWords: NOVEL_MAX_WORDS } : {}),
    hint: req.hint ?? null,
  }, null, 2);
  return { system, user };
}

export function allocationSchemaForFormat(req: OutlineFromRecipeRequest, causalContract?: CausalArchitectureContract) {
  const allocations = ALLOCATION_SCHEMA.properties.allocations;
  return {
    ...ALLOCATION_SCHEMA,
    properties: { ...ALLOCATION_SCHEMA.properties, allocations: {
      ...allocations,
      // The provider must return one allocation object for every supplied beat;
      // parseAndValidateAllocation remains the defense-in-depth check.
      minItems: req.arcTemplate.beats.length,
      maxItems: req.arcTemplate.beats.length,
      items: {
        // A nested union keeps the ordered response/checkpoint wire format,
        // while tying each ordinal to its own beat's allowed labels.
        anyOf: req.arcTemplate.beats.map((beat, beatIndex) => ({
          ...allocations.items,
          properties: {
            ...allocations.items.properties,
            beatIndex: { type: "integer", enum: [beatIndex] },
            sections: { ...allocations.items.properties.sections, items: sectionSchemaForStoryDesign({
              ...PLANNED_SECTION_SCHEMA,
              properties: {
                ...PLANNED_SECTION_SCHEMA.properties,
                dramaticFunction: { type: "string", enum: arcRoleContract(beat, req.arcTemplate.name).allowedFunctions },
              },
            }, causalContract, beatIndex) },
          },
        })),
      },
    } },
  };
}

export async function planCausalArchitecture(
  req: OutlineFromRecipeRequest,
  apiKey: string,
  billableCall?: SuggestionLLMCall,
  obligations: RecipeObligation[] = [],
  onProviderResponse?: (checkpoint: { content: string; finishReason?: string; attemptKey?: string }) => Promise<void>,
): Promise<CausalArchitectureContract> {
  const { system, user } = buildAllocationPrompt(req, obligations, undefined, "causal");
  const causalSystem = `${system}\n\nReturn ONLY a compact causal architecture contract. Return exactly one beat development for each supplied Story Arc beat. Use every beatIndex from 0 through ${Math.max(0, req.arcTemplate.beats.length - 1)} exactly once. Do not return allocations, counts, containers, or word budgets.`;
  const responseFormat = { type: "json_schema", json_schema: { name: "outline_causal_architecture", strict: true, schema: causalArchitectureSchemaForBeats(req.arcTemplate.beats) } };
  const outputBudget = causalArchitectureOutputTokenBudget(req.arcTemplate.beats.length);
  const result = billableCall
    ? await billableCall(causalSystem, user, outputBudget, responseFormat, "outline-causal-architecture", undefined, undefined, undefined, async (content, providerResult, context) => {
      await onProviderResponse?.({ content, finishReason: providerResult.finishReason, attemptKey: context.attemptKey });
    })
    : { content: await callOpenAI(causalSystem, user, apiKey, { maxTokens: outputBudget, useJsonSchema: true, jsonSchemaName: "outline_causal_architecture", jsonSchema: causalArchitectureSchemaForBeats(req.arcTemplate.beats) }), creditCostCharged: 0, remainingCredits: 0 };
  return parseAndValidateCausalArchitecture(result.content, req.arcTemplate.beats, obligations);
}

export async function planSectionAllocation(
  req: OutlineFromRecipeRequest,
  apiKey: string,
  billableCall?: SuggestionLLMCall,
  obligations: RecipeObligation[] = [],
  options: {
    retryOnly?: boolean;
    deferRetry?: boolean;
    causalContract?: CausalArchitectureContract;
    onArchitecture?: (architecture: StoryArchitecture) => void;
    stageModel?: GenerationModel;
    onProviderResponse?: (checkpoint: { content: string; finishReason?: string; attemptKey?: string; attemptID?: string | null }) => Promise<void>;
  } = {},
): Promise<Map<string, Allocation>> {
  const { system, user } = buildAllocationPrompt(req, obligations, options.causalContract);
  const allocationSchema = allocationSchemaForFormat(req, options.causalContract);
  const responseFormat = {
    type: "json_schema",
    json_schema: {
      name: "outline_section_allocations",
      strict: true,
      schema: allocationSchema,
    },
  };
  const stageModel = options.stageModel ?? ({ provider: "openai", max_output_tokens: null } as GenerationModel);
  const outputBudget = allocationOutputTokenBudget(req, stageModel);

  let correctionReason = "";
  const call = async (correction: boolean): Promise<string> => {
    const callSystem = correction
      ? `${system}\n\nThe previous allocation was invalid. The exact validation error was: ${correctionReason || "the response did not satisfy the complete allocation contract"}. Return a complete corrected allocation for every beatIndex from 0 through ${req.arcTemplate.beats.length - 1}; never omit, duplicate, or invent a beat. Re-check the count against the supplied ordered beat list before returning JSON.`
      : system;
    const rawResult = billableCall
      ? await billableCall(
        callSystem,
        user,
        outputBudget,
        responseFormat,
        correction ? "outline-plan-retry" : "outline-plan",
        (content, finishReason) => parseAndValidateAllocation(content, req.arcTemplate.beats, finishReason, undefined, req.arcTemplate.name),
        stageModel,
        correction ? "outline-plan-retry" : "outline-plan",
        undefined,
        async (providerResult, context) => {
          await options.onProviderResponse?.({
            content: providerResult.content,
            finishReason: providerResult.finishReason,
            attemptKey: context.attemptKey,
            attemptID: context.attemptID,
          });
        },
      )
      : {
        content: await callOpenAI(callSystem, user, apiKey, {
          maxTokens: outputBudget,
          useJsonSchema: true,
          jsonSchemaName: "outline_section_allocations",
          jsonSchema: allocationSchema,
        }),
        creditCostCharged: 0,
        remainingCredits: 0,
      };
    return rawResult.content;
  };

  let firstError: Error | undefined;
  const corrections = options.retryOnly ? [true] : [false, true];
  for (const correction of corrections) {
    try {
      const parsed = parseAndValidateAllocation(await call(correction), req.arcTemplate.beats, undefined, undefined, req.arcTemplate.name);
      return fitAllocationToNovelBudget(bindCausalStoryDesignToAllocation(parsed, req, options.causalContract), req);
    } catch (error) {
      if (error instanceof SuggestionWorkerYield) throw error;
      if (error instanceof OutlineOutputExhaustedError) throw error;
      if (error instanceof AllocationBudgetConstraintError) throw error;
      if (isProviderBillingUnavailable(error)) throw error;
      if (!(error instanceof Error)) throw error;
      firstError = error;
      correctionReason = error.message;
      if (!correction && options.deferRetry) throw new AllocationRetryRequired(error.message);
    }
  }
  throw new Error(
    `allocation planner failed validation after retry: ${
      firstError?.message ?? "unknown error"
    }`,
  );
}

export async function checkRateLimit(
  supabase: ReturnType<typeof makeSupabase>,
  userId: string,
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  const now = Date.now();
  const oneMinAgo = new Date(now - 60_000).toISOString();
  const oneHourAgo = new Date(now - 3_600_000).toISOString();

  const { count: perMinute } = await supabase
    .from("generation_request_logs")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("action", "outline-from-recipe")
    .gte("created_at", oneMinAgo);

  if ((perMinute ?? 0) >= RATE_LIMIT_PER_MINUTE) {
    return { allowed: false, retryAfterSeconds: 60 };
  }

  const { count: perHour } = await supabase
    .from("generation_request_logs")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("action", "outline-from-recipe")
    .gte("created_at", oneHourAgo);

  if ((perHour ?? 0) >= RATE_LIMIT_PER_HOUR) {
    return { allowed: false, retryAfterSeconds: 3600 };
  }

  return { allowed: true };
}

export async function logRequest(
  supabase: ReturnType<typeof makeSupabase>,
  userId: string,
  status: string,
  errorCode?: string,
  selectedModel?: { id: string; provider_model: string },
): Promise<void> {
  // Record the resolved catalog identity, not the legacy environment default.
  // This is observability only; provider calls and pricing are unchanged.
  const { error } = await supabase.from("generation_request_logs").insert({
    request_id: crypto.randomUUID(),
    user_id: userId,
    action: "outline-from-recipe",
    generation_length_mode: "outline",
    output_budget: 0,
    status,
    error_code: errorCode ?? null,
    model_name: selectedModel?.provider_model ?? OPENAI_MODEL,
    selected_model_id: selectedModel?.id ?? null,
    provider_model: selectedModel?.provider_model ?? null,
    created_at: new Date().toISOString(),
  });
  if (error) {
    // Supabase returns insert failures via the resolved value rather than
    // throwing, so an `await insert(...)` swallows them. Throw here so the
    // caller's try/catch (or any direct caller) actually sees the failure
    // — production logging depends on this visibility because
    // generation_request_logs is service-role INSERT-only and a silently
    // dropped error would leave the rate limiter blind to new requests.
    throw new Error(
      `logRequest failed: ${error.message ?? JSON.stringify(error)}`,
    );
  }
}

async function callOpenAI(
  system: string,
  user: string,
  apiKey: string,
  options?: {
    maxTokens?: number;
    useJsonSchema?: boolean;
    jsonSchemaName?: string;
    jsonSchema?: Record<string, unknown>;
  },
): Promise<string> {
  const inputLimit = inputTokenLimitDetails(
    estimateTokensFromMessages([
      { content: system },
      { content: user },
    ]),
  );
  if (inputLimit) {
    throw new Error(
      `input_token_limit_exceeded: estimated input is ${inputLimit.estimatedInputTokens} tokens; ` +
        `Cathedral's hard limit is ${inputLimit.limit} tokens`,
    );
  }
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), 115_000);
  try {
    const response = await fetch(OPENAI_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_completion_tokens: options?.maxTokens ?? 4096,
        response_format: options?.useJsonSchema === false
          ? { type: "json_object" }
          : {
            type: "json_schema",
            json_schema: {
              name: options?.jsonSchemaName ?? "outline_suggestions",
              strict: true,
              schema: options?.jsonSchema ?? { type: "object" },
            },
          },
        ...(supportsCustomTemperature(OPENAI_MODEL) ? { temperature: 0.7 } : {}),
      }),
      signal: ac.signal,
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `OpenAI API error ${response.status}: ${errText.slice(0, 500)}`,
      );
    }
    const data = await response.json();
    return data.choices?.[0]?.message?.content ?? "";
  } finally {
    clearTimeout(timeout);
  }
}

export function countStoryMaterialItems(material: StoryMaterialEnrichment): number {
  return STORY_MATERIAL_CATEGORIES.reduce((total, category) => total + material[category].length, 0);
}

export function countSuggestionsByBeat(suggestions: Suggestion[]): Record<string, number> {
  return suggestions.reduce<Record<string, number>>((counts, suggestion) => {
    counts[suggestion.storyArcBeatID] = (counts[suggestion.storyArcBeatID] ?? 0) + 1;
    return counts;
  }, {});
}

export class AllocationCoverageValidationError extends Error {
  readonly code = "missing_story_arc_coverage";
}

export function allocationDeficits(
  suggestions: Suggestion[],
  allocation: Map<string, Allocation>,
): Array<{ beatID: string; required: number; actual: number; missing: number }> {
  const counts = countSuggestionsByBeat(suggestions);
  return Array.from(allocation.entries())
    .map(([beatID, plan]) => {
      const actual = counts[beatID] ?? 0;
      // `minSections` is the budget-normalized hard floor for new sections.
      // `allocationMinimum` retains the planner's original advisory request.
      const required = plan.minSections;
      return { beatID, required, actual, missing: Math.max(0, required - actual) };
    })
    .filter((entry) => entry.missing > 0);
}

export function allocationShortfalls(
  suggestions: Suggestion[],
  allocation: Map<string, Allocation>,
): Array<{ beatID: string; intended: number; actual: number; shortfall: number }> {
  const counts = countSuggestionsByBeat(suggestions);
  return Array.from(allocation.entries())
    .map(([beatID, plan]) => {
      const intended = plan.allocationMinimum ?? plan.minSections;
      const actual = counts[beatID] ?? 0;
      return { beatID, intended, actual, shortfall: Math.max(0, intended - actual) };
    })
    .filter((entry) => entry.shortfall > 0);
}

export function allocationRepairExhausted(
  deficits: Array<{ beatID: string; required: number; actual: number; missing: number }>,
  rounds: ExpansionRoundDiagnostic[] = [],
): boolean {
  return deficits.length > 0 && rounds.some((round) => round.round >= MAX_EXPANSION_ROUNDS);
}

export function assertAllocationCoverage(
  suggestions: Suggestion[],
  allocation: Map<string, Allocation>,
  phase = "outline",
): void {
  const deficits = allocationDeficits(suggestions, allocation);
  if (deficits.length > 0) {
    throw new AllocationCoverageValidationError(
      `${phase}: ${deficits.map((entry) => `beat ${entry.beatID} returned ${entry.actual} section${entry.actual === 1 ? "" : "s"}; minimum is ${entry.required}`).join("; ")}`,
    );
  }
}

const STRUCTURAL_TERMINAL_BEAT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Structural identifiers are not usable closing actions. Keep the outline
 * usable by deriving the field from the already-authoritative Section Contract
 * instead of rejecting or re-calling the provider. */
export function normalizeTerminalBeat(
  suggestion: Partial<Suggestion>,
  beatIds: Set<string>,
): string {
  const terminalBeat = typeof suggestion.terminalBeat === "string" ? suggestion.terminalBeat.trim() : "";
  const isStructural = terminalBeat.length === 0 ||
    terminalBeat.toUpperCase() === "END" ||
    STRUCTURAL_TERMINAL_BEAT_UUID.test(terminalBeat) ||
    beatIds.has(terminalBeat);
  if (!isStructural) return terminalBeat.slice(0, 1000);
  const fallback = [
    suggestion.terminalState,
    suggestion.resultingChange,
    suggestion.dramaticEvent,
    suggestion.summary,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return (fallback ?? terminalBeat).trim().slice(0, 1000);
}

export function validateSuggestions(
  parsed: any,
  beatIds: Set<string>,
  allocation?: Map<string, Allocation>,
  obligations: RecipeObligation[] = [],
  template?: Pick<ArcTemplateBlob, "name" | "beats" | "relationshipFocus" | "intimacyMilestoneRoles">,
): { suggestions: Suggestion[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!parsed || !Array.isArray(parsed.suggestions)) {
    throw new Error("response missing suggestions array");
  }
  const used = new Set<string>();
  const valid: Suggestion[] = [];
  for (const s of parsed.suggestions) {
    if (!s?.title || !s?.summary) {
      warnings.push("dropped suggestion with missing title/summary");
      continue;
    }
    if (!ALLOWED_CONTAINERS.has(s.container)) {
      warnings.push(
        `dropped suggestion with invalid container: ${s.container}`,
      );
      continue;
    }
    if (!ALLOWED_POVS.has(s.pov)) {
      warnings.push(`dropped suggestion with invalid pov: ${s.pov}`);
      continue;
    }
    if (!s.terminalBeat || String(s.terminalBeat).trim() === "") {
      warnings.push("dropped suggestion with empty terminalBeat");
      continue;
    }
    if (!beatIds.has(s.storyArcBeatID)) {
      warnings.push(
        `dropped suggestion with unknown beat id: ${s.storyArcBeatID}`,
      );
      continue;
    }
    if (template) {
      const owned = allocation?.get(s.storyArcBeatID)?.plannedSections?.find((section) =>
        section.sectionID === s.sectionID && section.position === s.position &&
        section.event === s.dramaticEvent && section.resultingChange === s.resultingChange);
      // Only the server's own preserved allocation may leave a label unresolved.
      // Provider-authored suggestions cannot opt out or claim required coverage.
      if (!(owned?.unresolvedDramaticFunction && owned.dramaticFunction === "" && s.dramaticFunction === undefined)) {
        if (typeof s.dramaticFunction !== "string" || !DRAMATIC_FUNCTIONS.includes(s.dramaticFunction)) {
          throw new Error(`section ${String(s.title).slice(0, 120)} is missing or has an invalid dramatic function`);
        }
        if (owned && owned.dramaticFunction !== s.dramaticFunction) {
          throw new Error(`section ${String(s.title).slice(0, 120)} changed its allocation-owned dramatic function`);
        }
        const beat = template.beats.find((candidate) => candidate.id === s.storyArcBeatID);
        const roleContract = beat ? arcRoleContract(beat, template.name) : undefined;
        if (roleContract && !roleContract.allowedFunctions.includes(s.dramaticFunction)) {
          throw new Error(`section ${String(s.title).slice(0, 120)} declares ${s.dramaticFunction}, not allowed in beat ${s.storyArcBeatID}`);
        }
      }
    }
    const requirementIDs = s.recipeRequirementIDs;
    if (obligations.length > 0 && !Array.isArray(requirementIDs)) {
      throw new Error(`section ${String(s.title).slice(0, 120)} is missing recipeRequirementIDs`);
    }
    const validRequirementIDs = Array.isArray(requirementIDs)
      ? requirementIDs.filter((id: unknown): id is string => typeof id === "string" && obligations.some((obligation) => obligation.id === id))
      : [];
    if (obligations.length > 0 && validRequirementIDs.length !== requirementIDs.length) {
      throw new Error(`section ${String(s.title).slice(0, 120)} references an unknown recipe requirement`);
    }
    const beatForEvidence = template?.beats.find((beat) => beat.id === s.storyArcBeatID);
    const semanticObligations = beatForEvidence ? arcRoleContract(beatForEvidence, template?.name).semanticObligations : [];
    const isEligibleWholeArcIntimacyBeat = Boolean(
      beatForEvidence &&
      template?.relationshipFocus === "primary" &&
      Array.isArray(template?.intimacyMilestoneRoles) &&
      template.intimacyMilestoneRoles.includes(beatForEvidence.role),
    );
    const allowedObligationIDs = new Set([
      ...semanticObligations.map((obligation) => obligation.id),
      ...(isEligibleWholeArcIntimacyBeat ? [SELECTED_INTIMACY_LEVEL_OBLIGATION] : []),
    ]);
    const groundedEvidence = validateGroundedArcEvidence(s.arcObligationEvidence, s, allowedObligationIDs);
    if (groundedEvidence.error) throw new Error(`section ${String(s.title).slice(0, 120)} has invalid arcObligationEvidence: ${groundedEvidence.error}`);

    valid.push({
      ...(typeof s.sectionID === "string" ? { sectionID: s.sectionID } : {}),
      ...(Number.isInteger(s.position) ? { position: Number(s.position) } : {}),
      title: String(s.title).slice(0, 200),
      summary: String(s.summary).slice(0, 4000),
      ...(typeof s.coreSummary === "string" ? { coreSummary: s.coreSummary.slice(0, 2000) } : {}),
      ...(typeof s.expandedSummary === "string" ? { expandedSummary: s.expandedSummary.slice(0, 6000) } : {}),
      container: s.container,
      pov: s.pov,
      terminalBeat: normalizeTerminalBeat(s, beatIds),
      // Preserve legacy payload shape when older callers omit the additive
      // contract; new structured responses retain all four explicit fields.
      ...(typeof s.entryState === "string" ? { entryState: s.entryState.slice(0, 1200) } : {}),
      ...(typeof s.dramaticEvent === "string" ? { dramaticEvent: s.dramaticEvent.slice(0, 2000) } : {}),
      ...(typeof s.resultingChange === "string" ? { resultingChange: s.resultingChange.slice(0, 1200) } : {}),
      ...(typeof s.terminalState === "string" ? { terminalState: s.terminalState.slice(0, 1200) } : {}),
      ...(DRAMATIC_FUNCTIONS.includes(s.dramaticFunction) ? { dramaticFunction: s.dramaticFunction as DramaticFunction } : {}),
      ...(groundedEvidence.value ? { arcObligationEvidence: groundedEvidence.value } : {}),
      plannedWordRange: plannedWordRangeForContainer(s.container),
      ...(Number.isInteger(s.allocatedWordBudget) ? { allocatedWordBudget: Number(s.allocatedWordBudget) } : {}),
      storyArcBeatID: s.storyArcBeatID,
      ...(validRequirementIDs.length > 0 ? { recipeRequirementIDs: validRequirementIDs } : {}),
    });
    used.add(s.storyArcBeatID);
  }
  if (allocation) {
    assertAllocationCoverage(valid, allocation, "provider outline");
  } else {
    // Backward-compatible validation for callers that do not have a plan.
    for (const bid of beatIds) {
      if (!used.has(bid)) warnings.push(`no suggestion references beat ${bid}`);
    }
  }
  return { suggestions: valid, warnings };
}


export interface PlannerCharacterIntegration {
  // Advisory evidence only. Name/contract anchoring does not prove agency.
  absent: string[];
  mentionedWithoutCausalAnchor: string[];
  withCausalAnchor: string[];
}

/** Preserve a known quality finding when later packaging stages have no
 * semantic reviewer. A missing obligation is never equivalent to not_run. */
export function finalSemanticAssessment(diagnostics: Record<string, unknown>): "passed" | "quality_pending" | "not_run" {
  if (diagnostics.semanticAssessment === "quality_pending") return "quality_pending";
  const nested = [diagnostics.inventionQuality, (diagnostics.creativeRefinement as Record<string, unknown> | undefined)?.quality];
  if (nested.some((value) => value && typeof value === "object" && (value as Record<string, unknown>).status === "quality_pending")) {
    return "quality_pending";
  }
  return diagnostics.semanticAssessment === "passed" ? "passed" : "not_run";
}

export interface OutlineQualityDiagnostic {
  distinctnessIssues: string[];
  causalScaleIssues: string[];
  semanticArcIssues: string[];
  supportingEntities: string[];
  unusedStoryMaterialItems: number;
  plannerCharacterIntegration: PlannerCharacterIntegration;
  advisoryValidationError?: string;
}

function contractText(suggestion: Suggestion): string {
  return [
    suggestion.entryState ?? suggestion.summary,
    suggestion.dramaticEvent ?? suggestion.summary,
    suggestion.resultingChange ?? suggestion.terminalBeat,
    suggestion.terminalState ?? suggestion.terminalBeat,
  ].join(" ").toLowerCase();
}

// Character integration is an advisory, deliberately conservative name test.
// Unlike unused-material heuristics, it never credits generic label words such
// as "attention" or "security" as evidence that a character was selected.
function characterIsNamed(text: string, label: string): boolean {
  const fullName = label.split(",")[0].trim().replace(/^(?:Dr|Mr|Mrs|Ms)\.?\s+/i, "");
  if (!fullName) return false;
  const escaped = (value: string) => value.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b${escaped(fullName)}\\b`, "i").test(text)) return true;
  const parts = fullName.split(/\s+/);
  // Proper first names or surnames may be used alone in section contracts.
  // Case-sensitive matching avoids counting ordinary lowercase label words
  // such as "being", "attention", or "security" as character references.
  return [parts[0], parts[parts.length - 1]]
    .filter((name) => name.length >= 3 && /^[A-Z]/.test(name))
    .some((name) => new RegExp(`\\b${escaped(name)}\\b`).test(text));
}

export function analyzePlannerCharacterIntegration(
  suggestions: Suggestion[],
  storyMaterial?: StoryMaterialEnrichment,
): PlannerCharacterIntegration {
  const result: PlannerCharacterIntegration = {
    absent: [],
    mentionedWithoutCausalAnchor: [],
    withCausalAnchor: [],
  };
  for (const item of storyMaterial?.characters ?? []) {
    if (item.source !== "planner") continue;
    const mentioned = suggestions.some((section) =>
      characterIsNamed([section.title, section.summary, section.entryState, section.dramaticEvent, section.resultingChange, section.terminalState].join(" "), item.label)
    );
    if (!mentioned) {
      result.absent.push(item.id);
      continue;
    }
    const causal = suggestions.some((section) =>
      characterIsNamed([section.dramaticEvent, section.resultingChange].join(" "), item.label)
    );
    (causal ? result.withCausalAnchor : result.mentionedWithoutCausalAnchor).push(item.id);
  }
  return result;
}

function contentTokens(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((token) => !["that", "with", "from", "into", "this", "then", "they", "their", "will", "must"].includes(token)));
}

function tokenSimilarity(left: string, right: string): number {
  const a = contentTokens(left);
  const b = contentTokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

/** Detects repeated dramatic work without deleting sections. The caller can
 * request a bounded repair; the editor's job is differentiation first. */
export function findDramaticDistinctnessIssues(suggestions: Suggestion[]): string[] {
  const issues: string[] = [];
  for (let index = 0; index < suggestions.length; index++) {
    const current = suggestions[index];
    for (let otherIndex = 0; otherIndex < index; otherIndex++) {
      const other = suggestions[otherIndex];
      const eventSimilarity = tokenSimilarity(
        current.dramaticEvent ?? current.summary,
        other.dramaticEvent ?? other.summary,
      );
      const changeSimilarity = tokenSimilarity(
        current.resultingChange ?? current.terminalBeat,
        other.resultingChange ?? other.terminalBeat,
      );
      if (eventSimilarity >= 0.92 && changeSimilarity >= 0.75) {
        issues.push(`sections "${other.title}" and "${current.title}" perform substantially the same dramatic job; differentiate event, opponent, location, objective, consequence, relationship, or information`);
      }
    }
  }
  return issues;
}

/** General causal-scale gate. It intentionally reports a planning defect rather
 * than enforcing a Brody-specific vocabulary or deleting sections. */
export function findCausalScaleIssues(
  suggestions: Suggestion[],
  storyMaterial?: StoryMaterialEnrichment,
  format: StoryMaterialFormat = "novel",
): string[] {
  if (format !== "novel" || suggestions.length === 0) return [];
  const issues: string[] = [];
  const escalationCount = storyMaterial?.escalationLadder.length ?? 0;
  const eventText = suggestions.map(contractText).join(" ");
  const globalClaim = /\b(world|global|nation|empire|entire|everyone|civilization|planetary|political)\b/i.test(eventText);
  const intermediateSignals = /\b(local|neighborhood|town|city|regional|district|network|institution|alliance|route|supply|countermeasure|aftermath|consequence|reversal|discovery)\b/i.test(eventText);
  if (globalClaim && escalationCount < 3) issues.push("large-scale outcome lacks a three-step enrichment escalation ladder");
  if (globalClaim && !intermediateSignals) issues.push("large-scale outcome lacks concrete intermediate consequences");
  return issues;
}


function semanticText(suggestion: Suggestion): string {
  return [suggestion.title, suggestion.summary, suggestion.dramaticEvent, suggestion.resultingChange, suggestion.terminalState, suggestion.terminalBeat]
    .filter(Boolean).join(" ").toLowerCase();
}

/**
 * Beat roles describe broad structure; semantic obligations describe the
 * concrete dramatic work that makes a role real. Evidence is required from
 * the provider, but the server still checks that the obligated state-change
 * fields are present rather than trusting a role label alone.
 */
export function normalizeEvidenceText(value: string): string {
  let normalized = value.replace(/\s+/g, " ").trim();
  const wrappers: Array<[string, string]> = [["\"", "\""], ["“", "”"], ["'", "'"], ["‘", "’"]];
  for (const [opening, closing] of wrappers) {
    if (normalized.startsWith(opening) && normalized.endsWith(closing) && normalized.length >= opening.length + closing.length) {
      normalized = normalized.slice(opening.length, normalized.length - closing.length).trim();
      break;
    }
  }
  return normalized.replace(/\s+/g, " ").trim();
}

export function findGroundedSemanticField(
  section: Partial<Suggestion> | undefined,
  quote: string,
  allowedFields: ArcSemanticField[],
): ArcSemanticField | undefined {
  const normalizedQuote = normalizeEvidenceText(quote);
  if (!section || !normalizedQuote) return undefined;
  return allowedFields.find((candidate) =>
    normalizeEvidenceText(String((section as any)[candidate] ?? "")).toLocaleLowerCase().includes(normalizedQuote.toLocaleLowerCase())
  );
}

/**
 * Ground an independent verifier's claimed quote against the actual Section
 * Contracts. Correct case and a mistaken section index only when the source
 * text appears in one permitted section. Never search another Story Arc beat
 * for a beat-scoped obligation, and never infer semantic satisfaction.
 */
export function resolveSemanticEvidenceCitation(
  suggestions: Suggestion[],
  claimedIndex: number,
  quote: string,
  allowedFields: ArcSemanticField[],
  permittedIndexes: number[],
): { sectionIndex: number; field: ArcSemanticField; quote: string } | undefined {
  const needle = normalizeEvidenceText(quote);
  if (!needle) return undefined;
  const permitted = new Set(permittedIndexes);
  const locate = (sectionIndex: number) => {
    if (!permitted.has(sectionIndex)) return undefined;
    const section = suggestions[sectionIndex];
    if (!section) return undefined;
    for (const field of allowedFields) {
      const actual = normalizeEvidenceText(String(section[field] ?? ""));
      const offset = actual.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
      if (offset >= 0) {
        return { sectionIndex, field, quote: actual.slice(offset, offset + needle.length) };
      }
    }
    return undefined;
  };
  // The claimed index wins if its quotation is grounded in an allowed field.
  const atClaimed = locate(claimedIndex);
  if (atClaimed) return atClaimed;
  const matches = permittedIndexes.map(locate).filter((hit) => hit !== undefined);
  // Duplicate text across two sections is ambiguous, not permission to guess.
  return matches.length === 1 ? matches[0] : undefined;
}

export function isSemanticEvidenceGroundingFailure(reason: string): boolean {
  return reason.startsWith("provider evidence quote was not grounded") ||
    reason.startsWith("creative-fidelity evidence quote was not grounded");
}

export function validateGroundedArcEvidence(
  raw: unknown,
  section: Partial<Suggestion>,
  allowedObligationIDs: Set<string>,
): { value?: Record<string, Array<{ field: "dramaticEvent" | "resultingChange" | "terminalState"; quote: string }>>; error?: string } {
  if (raw == null) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "evidence must be an object" };
  const out: Record<string, Array<{ field: "dramaticEvent" | "resultingChange" | "terminalState"; quote: string }>> = {};
  for (const [obligationID, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowedObligationIDs.has(obligationID)) return { error: `unknown obligation ${obligationID}` };
    // Evidence is optional. A strict-schema provider may still emit an empty
    // array for an obligation it could not ground; treat that as no evidence
    // and let the independent semantic verifier decide whether repair is
    // needed instead of failing the entire outline structurally.
    if (!Array.isArray(entries)) return { error: `obligation ${obligationID} has malformed evidence` };
    if (entries.length === 0) continue;
    out[obligationID] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") return { error: `obligation ${obligationID} has malformed evidence` };
      const field = (entry as any).field;
      const quote = typeof (entry as any).quote === "string" ? normalizeEvidenceText((entry as any).quote) : "";
      if (!["dramaticEvent", "resultingChange", "terminalState"].includes(field)) return { error: `obligation ${obligationID} references an invalid field` };
      const actual = normalizeEvidenceText(String((section as any)[field] ?? ""));
      // Evidence is a provider-supplied hint, not the semantic gate. A model
      // may paraphrase a field even when the independent verifier can still
      // validate the obligation from the Section Contract fields.
      if (!quote || !actual.includes(quote)) continue;
      out[obligationID].push({ field, quote });
    }
    if (out[obligationID].length === 0) delete out[obligationID];
  }
  return { value: out };
}

/** Authored obligations are beat-level. A single appropriate Section Contract
 * may satisfy the obligation; neighboring plot/aftermath sections need not
 * manufacture evidence. Grounded evidence is only a reference, never proof
 * by itself. The independent verifier below is the semantic hard gate. */
export function validateArcSemanticObligations(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
): string[] {
  const issues: string[] = [];
  for (const beat of template.beats) {
    const obligations = arcRoleContract(beat, template.name).semanticObligations;
    if (obligations.length === 0) continue;
    const sections = suggestions.filter((section) => section.storyArcBeatID === beat.id);
    for (const obligation of obligations) {
      const satisfied = sections.some((candidate) => {
        const refs = candidate.arcObligationEvidence?.[obligation.id] ?? [];
        return refs.length > 0 && obligation.requiredFields.every((field) => typeof candidate[field] === "string" && candidate[field]!.trim().length > 0);
      });
      if (!satisfied) issues.push(`beat ${beat.label} (${beat.id}) is missing semantic obligation ${obligation.id}: ${obligation.instruction}`);
    }
  }
  return issues;
}


export type SemanticVerificationObligation = {
  obligationID: string;
  satisfied: boolean;
  sectionIndex: number;
  field: "dramaticEvent" | "resultingChange" | "terminalState";
  quote: string;
  reason: string;
};

export type SemanticVerificationResult = {
  arcWideObligations: SemanticVerificationObligation[];
  beats: Array<{ beatID: string; obligations: SemanticVerificationObligation[] }>;
  unsatisfied: Array<{ beatID: string; obligationID: string; reason: string }>;
};

/**
 * Prefer an accepted structural draft over a repair that did not objectively
 * improve verification. This is deliberately not a literary score: the only
 * comparison is the verifier's validated unresolved-obligation set.
 */
function semanticFailureIdentity(failure: { beatID: string; obligationID: string }): string {
  const { obligationID } = failure;
  const isStoryWide = obligationID === CREATIVE_FIDELITY_OBLIGATION ||
    obligationID.startsWith("premise_component_") ||
    obligationID === SELECTED_INTIMACY_LEVEL_OBLIGATION ||
    obligationID.startsWith("story_non_negotiable_");
  return isStoryWide ? `story:${obligationID}` : `beat:${failure.beatID}:${obligationID}`;
}

export function chooseBestSemanticOutline(
  original: Suggestion[],
  repaired: Suggestion[],
  originalVerification?: Pick<SemanticVerificationResult, "unsatisfied">,
  repairedVerification?: Pick<SemanticVerificationResult, "unsatisfied">,
): Suggestion[] {
  if (original.length === 0) return repaired;
  if (repaired.length === 0) return original;
  if (!originalVerification || !repairedVerification || !Array.isArray(originalVerification.unsatisfied) || !Array.isArray(repairedVerification.unsatisfied)) return original;
  const originalFailures = new Set(originalVerification.unsatisfied.map(semanticFailureIdentity));
  const repairedFailures = new Set(repairedVerification.unsatisfied.map(semanticFailureIdentity));
  const resolvesExistingFailure = [...originalFailures].some((failure) => !repairedFailures.has(failure));
  const introducesNewFailure = [...repairedFailures].some((failure) => !originalFailures.has(failure));
  return resolvesExistingFailure && !introducesNewFailure ? repaired : original;
}

const SEMANTIC_VERIFICATION_SCHEMA = {
  type: "object",
  properties: {
    arcWideObligations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          obligationID: { type: "string" },
          satisfied: { type: "boolean" },
          sectionIndex: { type: "integer" },
          field: { type: "string", enum: ["dramaticEvent", "resultingChange", "terminalState"] },
          quote: { type: "string", maxLength: 1200 },
          reason: { type: "string", minLength: 1, maxLength: 1200 },
        },
        required: ["obligationID", "satisfied", "sectionIndex", "field", "quote", "reason"],
        additionalProperties: false,
      },
    },
    beats: {
      type: "array",
      items: {
        type: "object",
        properties: {
          beatID: { type: "string" },
          obligations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                obligationID: { type: "string" },
                satisfied: { type: "boolean" },
                sectionIndex: { type: "integer" },
                field: { type: "string", enum: ["dramaticEvent", "resultingChange", "terminalState"] },
                quote: { type: "string", maxLength: 1200 },
                reason: { type: "string", minLength: 1, maxLength: 1200 },
              },
              required: ["obligationID", "satisfied", "sectionIndex", "field", "quote", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["beatID", "obligations"],
        additionalProperties: false,
      },
    },
  },
  required: ["arcWideObligations", "beats"],
  additionalProperties: false,
} as const;

export function semanticVerificationInput(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats" | "relationshipFocus" | "intimacyMilestoneRoles">,
  recipe?: CanonicalRecipeEnvelope,
  premiseComponents: PremiseComponent[] = [],
  storyArchitecture?: StoryArchitecture,
): Record<string, unknown> {
  const requirement = intimacyRequirement({ arcTemplate: template as ArcTemplateBlob, recipe: recipe as CanonicalRecipeEnvelope });
  const eligible = new Set((template.intimacyMilestoneRoles ?? []));
  return {
    recipe: recipe ?? null,
    storyArcName: template.name,
    arcReaderExperienceContract: arcReaderExperienceDirective(template),
    committedArcExperience: storyArchitecture?.arcExperience ?? null,
    committedDecisiveClimax: storyArchitecture?.decisiveClimax ?? null,
    committedEndingConsequence: storyArchitecture?.endingConsequence ?? null,
    relationshipFocus: template.relationshipFocus ?? "none",
    intimacyMilestoneRoles: template.intimacyMilestoneRoles ?? [],
    selectedIntimacyLevel: requirement?.level ?? "unspecified",
    storyNonNegotiables: (Array.isArray(recipe?.storyNonNegotiables) ? recipe.storyNonNegotiables : []).map((item, index) => ({
      obligationID: `story_non_negotiable_${index}`,
      instruction: typeof item === "string" ? item : String((item as Record<string, unknown>)?.requirement ?? item),
      sections: suggestions.map((section, sectionIndex) => ({
        sectionIndex,
        beatID: section.storyArcBeatID,
        dramaticEvent: section.dramaticEvent ?? "",
        resultingChange: section.resultingChange ?? "",
        terminalState: section.terminalState ?? "",
      })),
    })),
    arcWideObligations: [...premiseComponents.map((component, index) => ({
      obligationID: `premise_component_${index}`,
      instruction: `Independently assess the authored promise "${component.sourceQuote}". Required current-book realization: ${component.requirement}. Verify that this distinct premise commitment is established at the AUTHOR'S intended scope: a book-level obligation requires a concrete dramatic realization, while a series-level payoff may be plausibly planted, foreshadowed, complicated or advanced without being resolved in this volume. Do not equate an unrelated local rescue with a world-saving victory, or demand a tactical operation to manufacture one. Ground the assessment in actual Section Contract events and consequences rather than labels. Do not require an unrequested final-series ending.`,
      sections: suggestions.map((section, sectionIndex) => ({
        sectionIndex, beatID: section.storyArcBeatID,
        dramaticEvent: section.dramaticEvent ?? "",
        resultingChange: section.resultingChange ?? "",
        terminalState: section.terminalState ?? "",
      })),
    })), ...((hasCreativeFidelityDirectives(recipe) || hasNamedArcExperiencePromise(template)) ? [{
      obligationID: CREATIVE_FIDELITY_OBLIGATION,
      instruction: "Assess the whole outline's creative fidelity to the canonical recipe AND the selected Story Arc's binding reader experience. Decide whether the sequence of actual dramatic events, escalating beat effects, climax, and final image deliver the required genre-specific experience, as well as the author's premise, character behavior, relationships, tone, intensity, absurdity, world rules, and contradictions. An outline can satisfy every structural beat yet fail this assessment if it tells a different kind of story; do not accept horror labels paired with procedural danger and a mechanical solution as horror. Treat planner-generated enrichment as provisional: reject only when it materially redirects the story into a different narrative experience, and accept unusual, destructive, morally compromised, or mixed-genre events when they remain faithful to the recipe. Also check whether the claimed climax payoff is actually caused by earlier established stakes, decisions, and the climax's specific observable action, rather than asserting that a disaster was averted or an emotional transformation occurred. Distinguish proven book-level effects from deliberately unresolved series implications; do not penalize earned ambiguity, quiet climaxes, or harmless omitted logistics. A materially unsupported decisive payoff is a creative-fidelity concern, not a new rejection criterion or mandatory external victory. If rejecting, identify a concrete section and quote the field that demonstrates the drift.",
      sections: suggestions.map((section, sectionIndex) => ({
        sectionIndex,
        beatID: section.storyArcBeatID,
        title: section.title ?? "",
        dramaticFunction: section.dramaticFunction ?? "",
        dramaticEvent: section.dramaticEvent ?? "",
        resultingChange: section.resultingChange ?? "",
        terminalState: section.terminalState ?? "",
      })),
    }] : []), ...(requirement ? [{
      obligationID: SELECTED_INTIMACY_LEVEL_OBLIGATION,
      instruction: requirement.instruction,
      eligibleMilestoneRoles: requirement.roles,
      sections: suggestions.flatMap((section, sectionIndex) => {
        const beat = template.beats.find((candidate) => candidate.id === section.storyArcBeatID);
        return beat && eligible.has(beat.role) ? [{ sectionIndex, beatID: beat.id, role: beat.role, label: beat.label, dramaticEvent: section.dramaticEvent ?? "", resultingChange: section.resultingChange ?? "", terminalState: section.terminalState ?? "" }] : [];
      }),
    }] : [])],
    beats: template.beats.map((beat) => ({
      beatID: beat.id,
      role: beat.role,
      label: beat.label,
      authoredDescription: beat.description ?? "",
      obligations: verificationObligationsForBeat(beat, template.name).map((obligation) => ({
        obligationID: obligation.id,
        instruction: obligation.instruction,
      })),
      sections: suggestions.flatMap((section, sectionIndex) => section.storyArcBeatID === beat.id
        ? [{ sectionIndex, dramaticEvent: section.dramaticEvent ?? "", resultingChange: section.resultingChange ?? "", terminalState: section.terminalState ?? "" }]
        : []),
    })).filter((beat) => (beat.obligations as unknown[]).length > 0),
  };
}

export async function verifyStoryArcSemantics(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats" | "relationshipFocus" | "intimacyMilestoneRoles">,
  billableCall: SuggestionLLMCall,
  recipe?: CanonicalRecipeEnvelope,
  action = "outline-semantic-verification",
  premiseComponents: PremiseComponent[] = [],
  storyArchitecture?: StoryArchitecture,
): Promise<SemanticVerificationResult> {
  const input = semanticVerificationInput(suggestions, template, recipe, premiseComponents, storyArchitecture);
  const raw = await billableCall(
    "You are an independent semantic verifier. Assess every extracted authored premise component, required recipe obligation, selected character, explicit non-negotiable, authored Story Arc obligation, and committed climax/ending against the actual Section Contract fields. Verify content at its intended scope: a book-level promised event must be concretely dramatized unless the author explicitly made it backstory, aftermath, or later-volume material; a larger series promise may be established or advanced without a forced final payoff. Verify that selected characters are meaningfully represented without requiring equal screen time, and that established facts and continuity are preserved. Evaluate genre, tone, intensity, world rules, and intended reader experience as supplied by the recipe and arc, not against an independent moral, emotional, interpersonal, or ideological ideal. Generic arc functions do not require self-sacrifice, redemption, reconciliation, collective action, technical solutions, or social improvement unless authored. Planner-generated material is provisional. Ground every satisfied claim in an exact quote from dramaticEvent, resultingChange, or terminalState; IDs alone are not evidence. Distinguish missing narrative content from evidence-grounding errors. This remains non-blocking creative diagnostics: do not invent a new failure path, repair loop, or extra call. Return only the required JSON.",
    JSON.stringify(input),
    5000,
    { type: "json_schema", json_schema: { name: "story_arc_semantic_verification", strict: true, schema: SEMANTIC_VERIFICATION_SCHEMA } },
    action,
  );
  const expectedObligationIDs = [
    ...premiseComponents.map((_, i) => `arc-wide:premise_component_${i}`),
    ...((hasCreativeFidelityDirectives(recipe) || hasNamedArcExperiencePromise(template)) ? ["arc-wide:" + CREATIVE_FIDELITY_OBLIGATION] : []),
    ...template.beats.flatMap((beat) =>
    verificationObligationsForBeat(beat, template.name).map((obligation) => `${beat.id}:${obligation.id}`))];
  const recordValidationError = async (error: unknown, extra: Record<string, unknown> = {}) => {
    await raw.recordProviderAttemptMetadata?.({
      semanticVerification: {
        expectedObligationIDs,
        ...extra,
        validationError: {
          name: error instanceof Error ? error.name : "semantic_verification_error",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    });
  };
  let parsed: { beats?: unknown; arcWideObligations?: unknown };
  try {
    parsed = parseOutlineJSON<{ beats?: unknown; arcWideObligations?: unknown }>(raw.content, raw.finishReason);
    if (!parsed || !Array.isArray(parsed.beats)) throw new Error("story_arc_semantic_verification: response missing beats");
  } catch (error) {
    await recordValidationError(error);
    throw error;
  }
  const requirement = intimacyRequirement({ arcTemplate: template as ArcTemplateBlob, recipe: recipe as CanonicalRecipeEnvelope });
  const rawArcWide = Array.isArray(parsed.arcWideObligations) ? parsed.arcWideObligations : [];
  const arcWideObligations: SemanticVerificationObligation[] = [];
  const knownBeats = new Map(template.beats.map((beat) => [beat.id, beat]));
  const knownObligations = new Map(template.beats.flatMap((beat) => verificationObligationsForBeat(beat, template.name).map((obligation) => [`${beat.id}:${obligation.id}`, obligation])));
  const seen = new Set<string>();
  const beats: SemanticVerificationResult["beats"] = [];
  const unsatisfied: SemanticVerificationResult["unsatisfied"] = [];
  const allSectionIndexes = suggestions.map((_, index) => index);
  for (const [index, component] of premiseComponents.entries()) {
    const obligationID = `premise_component_${index}`;
    const candidate = rawArcWide.find((entry: any) => String(entry?.obligationID ?? "") === obligationID);
    const sectionIndex = Number(candidate?.sectionIndex);
    const quote = normalizeEvidenceText(String(candidate?.quote ?? ""));
    const grounding = resolveSemanticEvidenceCitation(
      suggestions, sectionIndex, quote,
      ["dramaticEvent", "resultingChange", "terminalState"], allSectionIndexes,
    );
    const grounded = Boolean(grounding?.field);
    const satisfied = Boolean(candidate?.satisfied) && grounded;
    const reason = candidate?.satisfied && !grounded
      ? "provider premise-component evidence quote was not grounded in a Section Contract field"
      : String(candidate?.reason ?? `premise component was not independently verified: ${component.requirement}`);
    arcWideObligations.push({
      obligationID, satisfied,
      sectionIndex: grounding?.sectionIndex ?? (Number.isInteger(sectionIndex) ? sectionIndex : -1),
      field: grounding?.field ?? "dramaticEvent", quote: grounding?.quote ?? quote, reason,
    });
    if (!satisfied) {
      unsatisfied.push({
        beatID: suggestions[grounding?.sectionIndex ?? sectionIndex]?.storyArcBeatID ?? "__story_arc__",
        obligationID, reason,
      });
    }
  }
  if (hasCreativeFidelityDirectives(recipe) || hasNamedArcExperiencePromise(template)) {
    const creativeRaw = rawArcWide.find((candidate: any) => String(candidate?.obligationID ?? "") === CREATIVE_FIDELITY_OBLIGATION);
    const creativeSectionIndex = Number(creativeRaw?.sectionIndex);
    const creativeSection = suggestions[creativeSectionIndex];
    const creativeQuote = normalizeEvidenceText(String(creativeRaw?.quote ?? ""));
    const creativeGrounding = resolveSemanticEvidenceCitation(
      suggestions, creativeSectionIndex, creativeQuote,
      ["dramaticEvent", "resultingChange", "terminalState"], allSectionIndexes,
    );
    const creativeGroundedField = creativeGrounding?.field;
    const creativeVerified = {
      obligationID: CREATIVE_FIDELITY_OBLIGATION,
      satisfied: Boolean(creativeRaw?.satisfied) && Boolean(creativeGroundedField),
      sectionIndex: creativeGrounding?.sectionIndex ?? (Number.isInteger(creativeSectionIndex) ? creativeSectionIndex : -1),
      field: creativeGroundedField ?? "dramaticEvent",
      quote: creativeGrounding?.quote ?? creativeQuote,
      reason: Boolean(creativeRaw?.satisfied) && !creativeGroundedField
        ? "creative-fidelity evidence quote was not grounded in a Section Contract field; creative-fidelity review required"
        : String(creativeRaw?.reason ?? "missing whole-outline creative-fidelity assessment"),
    } as SemanticVerificationObligation;
    arcWideObligations.push(creativeVerified);
    if (!creativeVerified.satisfied) {
      const repairSection = suggestions[creativeGrounding?.sectionIndex ?? creativeSectionIndex] ?? suggestions[0];
      unsatisfied.push({
        beatID: repairSection?.storyArcBeatID ?? "__story_arc__",
        obligationID: CREATIVE_FIDELITY_OBLIGATION,
        reason: creativeVerified.reason,
      });
    }
  }
  const storyNonNegotiables = (Array.isArray(recipe?.storyNonNegotiables) ? recipe.storyNonNegotiables : [])
    .map((item, index) => ({
      obligationID: `story_non_negotiable_${index}`,
      instruction: typeof item === "string" ? item : String((item as Record<string, unknown>)?.requirement ?? item),
    }));
  for (const required of storyNonNegotiables) {
    const rawObligation = rawArcWide.find((candidate: any) => String(candidate?.obligationID ?? "") === required.obligationID);
    const sectionIndex = Number(rawObligation?.sectionIndex);
    const section = suggestions[sectionIndex];
    const quote = normalizeEvidenceText(String(rawObligation?.quote ?? ""));
    const grounding = resolveSemanticEvidenceCitation(
      suggestions, sectionIndex, quote,
      ["dramaticEvent", "resultingChange", "terminalState"], allSectionIndexes,
    );
    const groundedField = grounding?.field;
    const providerClaimedSatisfied = Boolean(rawObligation?.satisfied);
    const verified = {
      obligationID: required.obligationID,
      satisfied: providerClaimedSatisfied && Boolean(groundedField),
      sectionIndex: grounding?.sectionIndex ?? sectionIndex,
      field: groundedField ?? "dramaticEvent",
      quote: grounding?.quote ?? quote,
      reason: providerClaimedSatisfied && !groundedField
        ? "provider evidence quote was not grounded in a Section Contract field; story non-negotiable review required"
        : String(rawObligation?.reason ?? `section does not unmistakably satisfy: ${required.instruction}`),
    } as SemanticVerificationObligation;
    arcWideObligations.push(verified);
    if (!verified.satisfied) unsatisfied.push({ beatID: suggestions[grounding?.sectionIndex ?? sectionIndex]?.storyArcBeatID ?? "__story_arc__", obligationID: required.obligationID, reason: verified.reason });
  }
  if (requirement) {
    const rawObligation = rawArcWide.find((candidate: any) => String(candidate?.obligationID ?? "") === SELECTED_INTIMACY_LEVEL_OBLIGATION);
    const eligibleSections = suggestions.map((section, sectionIndex) => ({ section, sectionIndex })).filter(({ section }) => {
      const beat = template.beats.find((candidate) => candidate.id === section.storyArcBeatID);
      return beat && requirement.roles.includes(beat.role);
    });
    const sectionIndex = Number(rawObligation?.sectionIndex);
    const field = rawObligation?.field;
    const quote = normalizeEvidenceText(String(rawObligation?.quote ?? ""));
    const section = eligibleSections.find((candidate) => candidate.sectionIndex === sectionIndex)?.section;
    // The model occasionally labels an exact quote with the wrong field. The
    // server still requires an exact quote, but canonicalizes the field to the
    // Section Contract field that actually contains it instead of creating a
    // false semantic failure.
    const grounding = resolveSemanticEvidenceCitation(
      suggestions, sectionIndex, quote,
      ["dramaticEvent", "resultingChange", "terminalState"],
      eligibleSections.map((candidate) => candidate.sectionIndex),
    );
    const groundedField = grounding?.field;
    const quoteGrounded = Boolean(groundedField);
    const providerClaimedSatisfied = Boolean(rawObligation?.satisfied);
    const verified = {
      obligationID: SELECTED_INTIMACY_LEVEL_OBLIGATION,
      satisfied: providerClaimedSatisfied && quoteGrounded,
      sectionIndex: grounding?.sectionIndex ?? (Number.isInteger(sectionIndex) ? sectionIndex : -1),
      field: groundedField ?? ("dramaticEvent" as const),
      quote: grounding?.quote ?? quote,
      reason: providerClaimedSatisfied && !quoteGrounded
        ? "provider evidence quote was not grounded in any Section Contract field; semantic repair required"
        : String(rawObligation?.reason ?? "missing whole-arc intimacy milestone"),
    } as SemanticVerificationObligation;
    arcWideObligations.push(verified);
    if (!verified.satisfied) {
      const repairBeat = eligibleSections[0]?.section.storyArcBeatID ?? "__story_arc__";
      unsatisfied.push({ beatID: repairBeat, obligationID: SELECTED_INTIMACY_LEVEL_OBLIGATION, reason: verified.reason });
    }
  }
  for (const rawBeat of parsed.beats as any[]) {
    const beatID = String(rawBeat?.beatID ?? "");
    if (!knownBeats.has(beatID) || seen.has(beatID)) {
      const error = new Error(`story_arc_semantic_verification: unknown or duplicate beat ${beatID}`);
      await recordValidationError(error, { returnedBeatIDs: (parsed.beats as any[]).map((candidate) => String(candidate?.beatID ?? "")) });
      throw error;
    }
    seen.add(beatID);
    const beat = knownBeats.get(beatID)!;
    const sections = suggestions.map((section, sectionIndex) => ({ section, sectionIndex })).filter(({ section }) => section.storyArcBeatID === beatID);
    const byObligation = new Map(verificationObligationsForBeat(beat, template.name).map((obligation) => [obligation.id, obligation]));
    if (!Array.isArray(rawBeat.obligations)) {
      const error = new Error(`story_arc_semantic_verification: missing obligations for ${beatID}`);
      await recordValidationError(error, {
        returnedBeatIDs: (parsed.beats as any[]).map((candidate) => String(candidate?.beatID ?? "")),
        returnedObligationIDs: (parsed.beats as any[]).flatMap((candidate) => Array.isArray(candidate?.obligations)
          ? candidate.obligations.map((obligation: any) => `${String(candidate?.beatID ?? "")}:${String(obligation?.obligationID ?? "")}`)
          : []),
      });
      throw error;
    }
    const obligations: SemanticVerificationObligation[] = [];
    for (const rawObligation of rawBeat.obligations) {
      const obligationID = String(rawObligation?.obligationID ?? "");
      const obligation = byObligation.get(obligationID);
      if (!obligation || !knownObligations.has(`${beatID}:${obligationID}`)) {
        const error = new Error(`story_arc_semantic_verification: unknown obligation ${obligationID}`);
        await recordValidationError(error, {
          returnedBeatIDs: (parsed.beats as any[]).map((candidate) => String(candidate?.beatID ?? "")),
          returnedObligationIDs: (parsed.beats as any[]).flatMap((candidate) => Array.isArray(candidate?.obligations)
            ? candidate.obligations.map((candidateObligation: any) => `${String(candidate?.beatID ?? "")}:${String(candidateObligation?.obligationID ?? "")}`)
            : []),
        });
        throw error;
      }
      const sectionIndex = Number(rawObligation.sectionIndex);
      const field = rawObligation.field;
      const quote = normalizeEvidenceText(String(rawObligation.quote ?? ""));
      const section = sections.find((candidate) => candidate.sectionIndex === sectionIndex)?.section;
      // Require an exact quote from one of the fields allowed by the
      // obligation. Correct a provider's mislabeled field rather than turning
      // an otherwise grounded obligation into a false terminal failure.
      const grounding = resolveSemanticEvidenceCitation(
        suggestions, sectionIndex, quote,
        obligation.requiredFields,
        sections.map((candidate) => candidate.sectionIndex),
      );
      const groundedField = grounding?.field;
      const quoteGrounded = Boolean(groundedField);
      const providerClaimedSatisfied = Boolean(rawObligation.satisfied);
      const verified = {
        obligationID,
        satisfied: providerClaimedSatisfied && quoteGrounded,
        sectionIndex: grounding?.sectionIndex ?? sectionIndex,
        field: groundedField ?? obligation.requiredFields[0] ?? "dramaticEvent",
        quote: grounding?.quote ?? quote,
        reason: providerClaimedSatisfied && !quoteGrounded
          ? "provider evidence quote was not grounded in any allowed Section Contract field; semantic repair required"
          : String(rawObligation.reason ?? ""),
      };
      obligations.push(verified);
      if (!verified.satisfied) unsatisfied.push({ beatID, obligationID, reason: verified.reason });
    }
    for (const obligation of byObligation.values()) {
      if (!obligations.some((candidate) => candidate.obligationID === obligation.id)) {
        const error = new Error(`story_arc_semantic_verification: missing obligation ${obligation.id}`);
        await recordValidationError(error, {
          returnedBeatIDs: (parsed.beats as any[]).map((candidate) => String(candidate?.beatID ?? "")),
          returnedObligationIDs: (parsed.beats as any[]).flatMap((candidate) => Array.isArray(candidate?.obligations)
            ? candidate.obligations.map((candidateObligation: any) => `${String(candidate?.beatID ?? "")}:${String(candidateObligation?.obligationID ?? "")}`)
            : []),
        });
        throw error;
      }
    }
    beats.push({ beatID, obligations });
  }
  for (const beat of template.beats) if (verificationObligationsForBeat(beat, template.name).length > 0 && !seen.has(beat.id)) {
    const error = new Error(`story_arc_semantic_verification: missing beat ${beat.id}`);
    await recordValidationError(error, {
      returnedBeatIDs: (parsed.beats as any[]).map((candidate) => String(candidate?.beatID ?? "")),
      returnedObligationIDs: (parsed.beats as any[]).flatMap((candidate) => Array.isArray(candidate?.obligations)
        ? candidate.obligations.map((candidateObligation: any) => `${String(candidate?.beatID ?? "")}:${String(candidateObligation?.obligationID ?? "")}`)
        : []),
    });
    throw error;
  }
  await raw.recordProviderAttemptMetadata?.({
    semanticVerification: {
      expectedObligationIDs,
      returnedBeatIDs: beats.map((beat) => beat.beatID),
      returnedObligationIDs: beats.flatMap((beat) => beat.obligations.map((obligation) => `${beat.beatID}:${obligation.obligationID}`)),
      unsatisfiedCount: unsatisfied.length,
      status: "validated",
    },
  });
  return { arcWideObligations, beats, unsatisfied };
}


const SEMANTIC_REPAIR_SCHEMA = {
  type: "object",
  properties: {
    replacements: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: {
        type: "object",
        properties: { sectionIndex: { type: "integer" }, beatID: { type: "string" }, section: SECTION_SCHEMA },
        required: ["sectionIndex", "beatID", "section"],
        additionalProperties: false,
      },
    },
  },
  required: ["replacements"],
  additionalProperties: false,
} as const;

export async function repairStoryArcSemanticObligations(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  failures: Array<{ beatID: string; obligationID: string; reason: string }>,
  billableCall: SuggestionLLMCall,
  recipeObligations: RecipeObligation[] = [],
  recipe?: Partial<CanonicalRecipeEnvelope>,
): Promise<Suggestion[]> {
  const intimacyFailure = failures.some((failure) => failure.obligationID === SELECTED_INTIMACY_LEVEL_OBLIGATION);
  const intimacy = intimacyRequirement({ arcTemplate: template as ArcTemplateBlob, recipe: recipe as CanonicalRecipeEnvelope });
  const intimacyRepairBeat = intimacyFailure && intimacy
    ? template.beats.find((beat) => intimacy.roles.includes(beat.role) && suggestions.some((section) => section.storyArcBeatID === beat.id))?.id
    : undefined;
  const affected = new Set(failures.map((failure) => failure.beatID));
  if (intimacyRepairBeat) {
    affected.delete("__story_arc__");
    affected.add(intimacyRepairBeat);
  }
  const allowedReplacementIndexes = new Set(
    suggestions.flatMap((section, sectionIndex) =>
      affected.has(section.storyArcBeatID) ? [sectionIndex] : []),
  );
  const input = template.beats.filter((beat) => affected.has(beat.id)).map((beat) => ({
    beatID: beat.id,
    role: beat.role,
    label: beat.label,
    description: beat.description ?? "",
    failures: failures.filter((failure) => failure.beatID === beat.id),
    sections: suggestions.flatMap((section, sectionIndex) => section.storyArcBeatID === beat.id ? [{ sectionIndex, section }] : []),
  }));
  const raw = await billableCall(
    `${RECIPE_CREATIVE_AUTHORITY_DIRECTIVE}\n\nRepair only the affected Section Contracts. Preserve beat identity, recipe requirement IDs, established causal state, and the primary conflict. Rewrite the minimum number of sections so their dramaticEvent, resultingChange, and terminalState materially satisfy the failed obligations. ${intimacyFailure && intimacy ? `The whole-arc obligation ${SELECTED_INTIMACY_LEVEL_OBLIGATION} requires this selected ${intimacy.level} milestone to occur in the current eligible section; do not use implication, kissing, rumpled sheets, or a relationship label as a substitute.` : ""} Return only the required JSON.`,
    JSON.stringify({ recipe: recipe ?? null, affectedBeats: input }),
    7000,
    { type: "json_schema", json_schema: { name: "story_arc_semantic_repair", strict: true, schema: SEMANTIC_REPAIR_SCHEMA } },
    "outline-semantic-repair-batch",
  );
  const parsed = parseOutlineJSON<{ replacements?: unknown }>(raw.content, raw.finishReason);
  if (!parsed || !Array.isArray(parsed.replacements)) throw new Error("story_arc_semantic_repair: response missing replacements");
  const result = suggestions.map((section) => ({ ...section }));
  const replaced = new Set<number>();
  for (const operation of parsed.replacements as any[]) {
    const index = Number(operation?.sectionIndex);
    if (!Number.isInteger(index) || index < 0 || index >= result.length || replaced.has(index)) continue;
    // The provider may return a stale/whole-arc beat ID or mislabel the
    // target. The section index is server-owned; if that index is an allowed
    // repair target, canonicalize to the section's actual affected beat.
    if (!allowedReplacementIndexes.has(index)) continue;
    const canonicalBeatID = result[index].storyArcBeatID;
    if (!affected.has(canonicalBeatID)) continue;
    const candidate = { ...operation.section, storyArcBeatID: canonicalBeatID, recipeRequirementIDs: result[index].recipeRequirementIDs ?? [] };
    let validated: Suggestion[];
    try {
      validated = validateSuggestions(
        { suggestions: [candidate] },
        new Set([canonicalBeatID]),
        undefined,
        recipeObligations,
        { ...template, beats: template.beats.filter((beat) => beat.id === canonicalBeatID) },
      ).suggestions;
    } catch {
      // Replacement-local schema/contract failures are treated like any other
      // rejected operation: preserve the checkpoint and let reverification
      // decide whether the unchanged outline remains acceptable. Errors from
      // the surrounding repair lifecycle are intentionally not caught here.
      continue;
    }
    if (validated.length !== 1) continue;
    result[index] = validated[0];
    replaced.add(index);
  }
  // A malformed repair response must never strand a paid run with a generic
  // HTTP 500. Returning the checkpoint unchanged lets reverification produce
  // the typed semantic result and leaves the persisted run recoverable.
  return result;
}

// Ordinary expansion scenes may contain a local attack, seizure, or launch.
// Treat only explicit decisive/large-scale takeover language as evidence that
// an expansion creates a new primary conflict in a beat that forbids one.
const PRIMARY_CONFLICT_SIGNALS = /\b(?:launch(?:es|ed)?\s+(?:a|the|another)\s+(?:larger\s+)?decisive\s+assault|launch(?:es|ed)?\s+(?:a|the|another)\s+(?:citywide\s+)?takeover|mount(?:s|ed)?\s+(?:a|the)\s+decisive\s+assault|wage(?:s|d)?\s+(?:a|the)\s+war|attack(?:s|ed)?\s+(?:the|a)\s+(?:capital|city|kingdom|empire)|assault(?:s|ed)?\s+(?:the|a)\s+(?:capital|city|kingdom|empire)|invade(?:s|d)?\s+(?:the|a)\s+(?:capital|city|kingdom|empire)|conquer(?:s|ed)?\s+(?:the|a)\s+(?:capital|city|kingdom|empire)|take\s+over\s+(?:the|a)\s+(?:government|kingdom|empire)|seize(?:s|d)?\s+(?:the|a)\s+(?:government|throne|kingdom|empire)|overthrow(?:s|n)?\s+(?:the|a)\s+(?:government|regime|kingdom)|citywide\s+takeover)\b/i;
const CLOSURE_SIGNALS = /\b(settle(?:s|d)?|stabiliz(?:e|es|ed)|new normal|aftermath|mourning|rebuild(?:s|ing)?|govern(?:s|ed|ance)|peace|accept(?:s|ed)?|legacy|closing image)\b/;
function inferredFunction(suggestion: Suggestion): DramaticFunction | null {
  const text = semanticText(suggestion);
  if (/\b(resolve|resolution|settle|aftermath|new normal|closing image)\b/.test(text)) return "resolution";
  if (PRIMARY_CONFLICT_SIGNALS.test(text)) return "climax";
  if (/\b(reveal|discovers?|reversal|turns?|changes? the plan)\b/.test(text)) return "reversal";
  if (/\b(crisis|lowest|defeat|dark night|sacrifice)\b/.test(text)) return "crisis";
  if (/\b(consequence|falls apart|collapse|repercussion)\b/.test(text)) return "consequence";
  return null;
}

/** Validate both the declared function and the sequence-level macro-structure.
 * This is deliberately deterministic: UUID/role correctness alone is not
 * sufficient, but Hero's Journey Resurrection remains a legal late climax. */
export function validatePostRepairBeatCoverage(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): string[] {
  const contracts = arcRoleContracts(template);
  const counts = countSuggestionsByBeat(suggestions);
  const issues: string[] = [];
  for (const beat of template.beats) {
    const roleContract = contracts.get(beat.id);
    const minimum = Math.max(
      allocation?.get(beat.id)?.minSections ?? 0,
      roleContract?.requiredFunctions.length || roleContract?.closureExpectation === "strong" ? 1 : 0,
    );
    const actual = counts[beat.id] ?? 0;
    if (actual < minimum) issues.push(`beat ${beat.label} (${beat.id}) has ${actual} section(s); required minimum is ${minimum}`);
  }
  return issues;
}

export function validateRequiredStoryArcFunctions(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
): string[] {
  const contracts = arcRoleContracts(template);
  const issues: string[] = [];
  for (const beat of template.beats) {
    const roleContract = contracts.get(beat.id);
    if (!roleContract || roleContract.requiredFunctions.length === 0) continue;
    const sections = suggestions.filter((section) => section.storyArcBeatID === beat.id);
    const present = sections.map((section) => section.dramaticFunction ?? "(undeclared)").join(", ") || "(none)";
    for (const required of roleContract.requiredFunctions) {
      const requiredSections = sections.filter((section) => section.dramaticFunction === required);
      if (requiredSections.length === 0) {
        issues.push(`beat ${beat.label} (${beat.id}) is missing required dramatic function ${required}; present functions: ${present}`);
      }
    }
  }
  return issues;
}

/** Story Arc function gaps are diagnostic only. A localized model rewrite
 * cannot safely update downstream narrative state and must never be launched
 * as a repair of a paid, coherent first-pass outline. */
export function validateStoryArcSemantics(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): string[] {
  const issues: string[] = [
    ...validatePostRepairBeatCoverage(suggestions, template, allocation),
    ...validateRequiredStoryArcFunctions(suggestions, template),
    ...validateArcSemanticObligations(suggestions, template),
  ];
  const contracts = arcRoleContracts(template);
  const ordered = [...suggestions].sort((a, b) => {
    const ai = template.beats.findIndex((beat) => beat.id === a.storyArcBeatID);
    const bi = template.beats.findIndex((beat) => beat.id === b.storyArcBeatID);
    return ai - bi;
  });
  for (const section of ordered) {
    const roleContract = contracts.get(section.storyArcBeatID);
    if (!roleContract) continue;
    if (section.dramaticFunction && !roleContract.allowedFunctions.includes(section.dramaticFunction)) {
      issues.push(`section "${section.title}" declares ${section.dramaticFunction}, not allowed in its Story Arc role`);
    }
    // Keyword inference is only a safety signal. Only an explicit decisive
    // conflict or explicit closure signal is strong enough to affect repair.
    if (roleContract.forbidsNewPrimaryConflict && PRIMARY_CONFLICT_SIGNALS.test(semanticText(section))) {
      issues.push(`section "${section.title}" introduces a new primary conflict after the decisive phase`);
    }
  }
  const climaxIndex = ordered.reduce((last, section, index) => section.dramaticFunction === "climax" ? index : last, -1);
  if (climaxIndex >= 0) {
    for (let index = climaxIndex + 1; index < ordered.length; index++) {
      const section = ordered[index];
      const roleContract = contracts.get(section.storyArcBeatID);
      if (roleContract?.forbidsNewPrimaryConflict && PRIMARY_CONFLICT_SIGNALS.test(semanticText(section))) {
        issues.push(`primary confrontation occurs after the declared climax in section "${section.title}"`);
      }
    }
  }
  for (const beat of template.beats) {
    const roleContract = contracts.get(beat.id);
    if (roleContract?.closureExpectation !== "strong") continue;
    const sections = ordered.filter((section) => section.storyArcBeatID === beat.id);
    if (sections.length === 0) {
      issues.push(`Story Arc role "${beat.label}" has no sections for its required strong closure`);
    } else if (!sections.some((section) => CLOSURE_SIGNALS.test(semanticText(section)))) {
      issues.push(`Story Arc role "${beat.label}" has no observable closure or settled terminal state`);
    }
  }
  return [...new Set(issues)];
}

const MAX_LOCAL_REPAIR_DISTANCE = 2;

function requiredMinimumForBeat(
  beatID: string,
  contracts: Map<string, ArcRoleContract>,
  allocation?: Map<string, Allocation>,
): number {
  const roleContract = contracts.get(beatID);
  return Math.max(
    allocation?.get(beatID)?.minSections ?? 0,
    roleContract?.requiredFunctions.length || roleContract?.closureExpectation === "strong" ? 1 : 0,
  );
}

function canReassignLocally(
  section: Suggestion,
  sourceID: string,
  targetID: string,
  result: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): { safe: boolean; reason: string } {
  const contracts = arcRoleContracts(template);
  const sourceContract = contracts.get(sourceID);
  const targetContract = contracts.get(targetID);
  if (!sourceContract || !targetContract || !section.dramaticFunction) return { safe: false, reason: "missing source, target, or declared function contract" };
  const replacementFunction = inferredFunction(section) ?? section.dramaticFunction;
  if (!replacementFunction || !targetContract.allowedFunctions.includes(replacementFunction)) return { safe: false, reason: `target does not allow ${replacementFunction ?? "unknown"}` };
  const moved = result.map((candidate) => candidate === section ? { ...candidate, storyArcBeatID: targetID, dramaticFunction: inferredFunction(section) ?? candidate.dramaticFunction } : candidate);
  const sourceCount = moved.filter((candidate) => candidate.storyArcBeatID === sourceID).length;
  if (sourceCount < requiredMinimumForBeat(sourceID, contracts, allocation)) return { safe: false, reason: "source beat minimum coverage would be violated" };
  const coverageIssues = validatePostRepairBeatCoverage(moved, template, allocation);
  if (coverageIssues.some((issue) => issue.includes(`(${targetID})`) || issue.includes(`(${sourceID})`))) return { safe: false, reason: "source or destination beat minimum coverage would be violated" };
  const functionIssues = validateRequiredStoryArcFunctions(moved, template);
  if (functionIssues.some((issue) => issue.includes(`(${targetID})`) || issue.includes(`(${sourceID})`))) return { safe: false, reason: "source or destination required-function invariant would be violated" };
  return { safe: true, reason: `nearest compatible beat at canonical distance ${Math.abs(template.beats.findIndex((beat) => beat.id === sourceID) - template.beats.findIndex((beat) => beat.id === targetID))}` };
}

/** Repair only strong deterministic contradictions, and only within nearby beats. */
export function repairStoryArcMacroStructure(
  suggestions: Suggestion[],
  template: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): { suggestions: Suggestion[]; repaired: string[]; unresolved: string[]; diagnostics: string[] } {
  const contracts = arcRoleContracts(template);
  const repaired: string[] = [];
  const unresolved: string[] = [];
  const diagnostics: string[] = [];
  const result = suggestions.map((section) => ({ ...section }));
  const order = new Map(template.beats.map((beat, index) => [beat.id, index]));
  for (const section of result) {
    const sourceID = section.storyArcBeatID;
    const sourceContract = contracts.get(sourceID);
    const inferred = inferredFunction(section);
    const strongContradiction = Boolean(sourceContract?.forbidsNewPrimaryConflict && inferred === "climax" && PRIMARY_CONFLICT_SIGNALS.test(semanticText(section)));
    if (!sourceContract || !inferred || sourceContract.allowedFunctions.includes(inferred) || !strongContradiction) {
      if (sourceContract && inferred && !sourceContract.allowedFunctions.includes(inferred)) diagnostics.push(`${section.title}: weak or ambiguous semantic hint left unresolved`);
      continue;
    }
    const sourceIndex = order.get(sourceID) ?? -1;
    const candidates = template.beats
      .map((beat, index) => ({ beat, index, distance: Math.abs(index - sourceIndex) }))
      .filter(({ beat, distance }) => beat.id !== sourceID && distance <= MAX_LOCAL_REPAIR_DISTANCE && contracts.get(beat.id)?.allowedFunctions.includes(inferred))
      .sort((left, right) => left.distance - right.distance || left.index - right.index);
    let chosen: { beat: typeof template.beats[number]; reason: string } | undefined;
    const rejected: string[] = [];
    for (const candidate of candidates) {
      const safety = canReassignLocally(section, sourceID, candidate.beat.id, result, template, allocation);
      if (safety.safe) { chosen = { beat: candidate.beat, reason: safety.reason }; break; }
      rejected.push(`${candidate.beat.id}: ${safety.reason}`);
    }
    if (!chosen) {
      const reason = candidates.length === 0 ? "no adjacent or nearest compatible beat within the local repair boundary" : rejected.join("; ");
      unresolved.push(section.title);
      diagnostics.push(`${section.title}: unresolved; ${reason}`);
      continue;
    }
    section.storyArcBeatID = chosen.beat.id;
    section.dramaticFunction = inferred;
    repaired.push(`${section.title}: ${sourceID} → ${chosen.beat.id}`);
    diagnostics.push(`${section.title}: reassigned safely to ${chosen.beat.id}; ${chosen.reason}`);
  }
  result.sort((a, b) => (order.get(a.storyArcBeatID) ?? 999) - (order.get(b.storyArcBeatID) ?? 999));
  const postRepairIssues = validatePostRepairBeatCoverage(result, template, allocation);
  if (postRepairIssues.length > 0) {
    diagnostics.push(...postRepairIssues.map((issue) => `post-repair coverage: ${issue}`));
  }
  return { suggestions: result, repaired, unresolved, diagnostics };
}

export function validateOutlinePlanningQuality(
  suggestions: Suggestion[],
  storyMaterial?: StoryMaterialEnrichment,
  format: StoryMaterialFormat = "novel",
  template?: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): OutlineQualityDiagnostic {
  const distinctnessIssues = findDramaticDistinctnessIssues(suggestions);
  const causalScaleIssues = findCausalScaleIssues(suggestions, storyMaterial, format);
  const semanticArcIssues = template ? validateStoryArcSemantics(suggestions, template, allocation) : [];
  const supportingEntities = storyMaterial
    ? findUnusedStoryMaterial(suggestions, storyMaterial).map((item) => item.id).slice(0, 50)
    : [];
  return {
    distinctnessIssues,
    causalScaleIssues,
    semanticArcIssues,
    supportingEntities,
    unusedStoryMaterialItems: supportingEntities.length,
    plannerCharacterIntegration: analyzePlannerCharacterIntegration(suggestions, storyMaterial),
  };
}

/**
 * Semantic checks are diagnostics only. A provider can produce a perfectly
 * usable outline that disagrees with a heuristic, and a heuristic itself can
 * throw as its rules evolve. Neither case may invalidate the structural
 * response or turn Suggest Sections into a server failure.
 */
export function collectAdvisoryOutlineQuality(
  suggestions: Suggestion[],
  storyMaterial?: StoryMaterialEnrichment,
  format: StoryMaterialFormat = "novel",
  template?: Pick<ArcTemplateBlob, "name" | "beats">,
  allocation?: Map<string, Allocation>,
): OutlineQualityDiagnostic {
  try {
    return validateOutlinePlanningQuality(suggestions, storyMaterial, format, template, allocation);
  } catch (error) {
    return {
      distinctnessIssues: [],
      causalScaleIssues: [],
      semanticArcIssues: [],
      supportingEntities: [],
      unusedStoryMaterialItems: 0,
      plannerCharacterIntegration: { absent: [], mentionedWithoutCausalAnchor: [], withCausalAnchor: [] },
      advisoryValidationError: error instanceof Error ? error.message : String(error),
    };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function logicalSuggestionIdentity(body: OutlineFromRecipeRequest): Promise<{ key: string; fingerprint: string }> {
  // The Story Shape ID enables a readiness check on fresh admission. It
  // doesn't change the story payload or invalidate an older reconnect.
  const { idempotencyKey: _ignored, story_arc_id: _readinessOnly, ...withoutKey } = body;
  const fingerprint = await sha256Hex(stableJson(withoutKey));
  return { key: body.idempotencyKey?.trim() || `legacy:${fingerprint}`, fingerprint };
}

/**
 * Structural story-material failures happen before billing and are safe to
 * retry under the same idempotency identity after the server is repaired.
 * Other failed runs remain terminal so this cannot duplicate paid work.
 */
export function isRetryableStoryMaterialFailure(run: {
  status?: unknown;
  error?: unknown;
  credit_cost_charged?: unknown;
}): boolean {
  return run.status === "failed" &&
    Number(run.credit_cost_charged ?? 0) === 0 &&
    typeof run.error === "string" &&
    (run.error.startsWith("recipe story material item ") ||
      run.error === "story material enrichment contains a duplicate or missing item id");
}

/** Explicit reconnect recovery for a paid planning stage that left a valid
 * earlier checkpoint. This is intentionally narrow: the caller must repeat
 * the original idempotent request; the server never schedules a paid retry
 * from the failure handler itself. */
export function isRetryablePlanningCheckpointFailure(run: {
  status?: unknown;
  error_code?: unknown;
  credit_cost_charged?: unknown;
  planning_state?: any;
  diagnostics?: any;
}): boolean {
  if (run.status !== "failed" || !(Number(run.credit_cost_charged ?? 0) > 0)) return false;
  const state = run.planning_state;
  const recoverableFourStageAllocation = run.error_code === "allocation_budget_constraint" &&
    state?.delegatedContractVersion === FOUR_STAGE_CONTRACT_VERSION &&
    state?.phase === "delegated_allocation" && !!state?.delegatedArtifact_creative &&
    !state?.delegatedArtifact_allocation;
  if (!recoverableFourStageAllocation && ![
    "provider_output_exhausted",
    "provider_timeout",
    "provider_outage",
    "provider_error",
  ].includes(String(run.error_code ?? ""))) return false;
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const phase = String(state.phase ?? "");
  const nextAction = String(state.nextAction ?? "");
  // Earlier V4 releases billed a length-truncated creative response as a
  // validation failure. Reconnect may reuse it after verifying its exact
  // artifact hash, run/owner/action identity and paid settlement in the worker.
  const recoverableCreativeRaw = state.delegatedContractVersion === FOUR_STAGE_CONTRACT_VERSION &&
    phase.startsWith("delegated_creative") &&
    Array.isArray(state.delegatedRawArtifact_creative) &&
    state.delegatedRawArtifact_creative.some((artifact: any) =>
      typeof artifact?.content === "string" && artifact.content.trim() &&
      typeof artifact.hash === "string" && typeof artifact.attemptKey === "string" &&
      isExhaustedDelegatedArtifact(artifact.finishReason));
  const hasSettledPlanningCheckpoint = phase === "causal_architecture_complete" ||
    phase === "allocation_in_progress" ||
    phase === "allocation_response_received" ||
    phase === "allocation_retry_pending" ||
    Boolean(state.causalArchitectureProviderCheckpoint || state.causalArchitecture || state.allocationProviderCheckpoint ||
      (state.generationMode === HOLISTIC_OUTLINE_MODE && state.holisticArtifact) ||
      (state.generationMode === DELEGATED_OUTLINE_MODE && (state.delegatedArtifact_creative || recoverableCreativeRaw)));
  if (!hasSettledPlanningCheckpoint || !["outline-plan", "outline-plan-retry", "outline-suggestions"].includes(nextAction)) return false;
  return Number(run.diagnostics?.planningRecoveryAttempts ?? 0) < 1;
}

export async function isSettledSemanticRepairCheckpoint(
  db: any,
  checkpoint: Record<string, unknown>,
): Promise<boolean> {
  const attemptKey = typeof checkpoint.attemptKey === "string" ? checkpoint.attemptKey : null;
  if (!attemptKey || !db?.from) return false;
  try {
    const result = await db.from("generation_provider_attempts")
      .select("status, usage_event_id, settled_charge_credits")
      .eq("attempt_key", attemptKey)
      .maybeSingle();
    if (result.error || !result.data) return false;
    return result.data.status === "settled" ||
      typeof result.data.usage_event_id === "string" ||
      Number(result.data.settled_charge_credits ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function isSettledProviderAttempt(db: any, attemptKey: string | null | undefined): Promise<boolean> {
  if (!attemptKey || !db?.from) return false;
  try {
    const result = await db.from("generation_provider_attempts")
      .select("status, usage_event_id, settled_charge_credits")
      .eq("attempt_key", attemptKey)
      .maybeSingle();
    if (result.error || !result.data) return false;
    return result.data.status === "settled" || typeof result.data.usage_event_id === "string" || Number(result.data.settled_charge_credits ?? 0) > 0;
  } catch {
    return false;
  }
}

export function isRetryableSemanticVerificationFailure(run: {
  status?: unknown;
  error_code?: unknown;
  planning_state?: any;
  diagnostics?: any;
}): boolean {
  return run.status === "failed" &&
    run.error_code === "story_arc_semantic_unresolved" &&
    run.planning_state?.nextAction === "semantic-reverification" &&
    Number(run.diagnostics?.semanticRetryCount ?? 0) < 1;
}

export function isRetryableSemanticRepairFailure(run: {
  status?: unknown;
  error?: unknown;
  error_code?: unknown;
  credit_cost_charged?: unknown;
  planning_state?: any;
  diagnostics?: any;
}): boolean {
  const recoveryAttempts = Number(run.diagnostics?.semanticRecoveryAttempts ?? 0);
  return run.status === "failed" &&
    run.error_code === "server_error" &&
    typeof run.error === "string" &&
    run.error.startsWith("story_arc_semantic_repair:") &&
    run.planning_state?.nextAction === "semantic-repair" &&
    recoveryAttempts < 1;
}

export function isRetryableIntegratedExtractionFailure(run: {
  id?: unknown;
  status?: unknown;
  error_code?: unknown;
  planning_path?: unknown;
  planning_state?: any;
  story_blueprint_raw_response?: unknown;
  story_blueprint?: unknown;
  credit_cost_charged?: unknown;
  diagnostics?: any;
}): boolean {
  const phase = run.planning_state?.phase;
  const extractionPhase = phase === "extraction_in_progress" ||
    phase === "extraction_global_in_progress" ||
    phase === "extraction_batch_in_progress";
  const providerFailure = run.error_code === "provider_outage" ||
    run.error_code === "provider_output_exhausted";
  const recoveryCount = Number(run.diagnostics?.integratedExtractionRecoveryCount ?? 0);
  const creativeArtifact = run.planning_state?.creativeArtifact;
  return run.status === "failed" &&
    run.planning_path === INTEGRATED_BLUEPRINT_PATH &&
    extractionPhase &&
    providerFailure &&
    typeof run.story_blueprint_raw_response === "string" &&
    run.story_blueprint_raw_response.trim().length > 0 &&
    !run.story_blueprint &&
    creativeArtifact?.state === "complete" &&
    typeof creativeArtifact.artifactHash === "string" &&
    typeof creativeArtifact.providerAttemptKey === "string" &&
    creativeArtifact.providerAttemptKey.trim().length > 0 &&
    recoveryCount < MAX_INTEGRATED_EXTRACTION_RECOVERIES;
}

/** Replay only the old allocation-label failure, for the same settled run.
 * The stored candidate must match every server-owned slot before any label is
 * changed. A short, foreign, altered or still-unsettled artifact is not replay. */
export function replayAllocationLabelCandidate(
  saved: unknown,
  allocation: Map<string, Allocation>,
  template: OutlineFromRecipeRequest["arcTemplate"],
  obligations: RecipeObligation[],
): Suggestion[] | null {
  const canonical = normalizeAllocationSectionIdentity(allocation, template.beats, template.name);
  const slots = [...canonical.values()].flatMap((beat) => beat?.plannedSections ?? []);
  if (!Array.isArray(saved) || !slots.length || slots.length !== saved.length ||
      [...canonical.values()].some((beat) => !beat || (beat.minSections > 0 && !beat.plannedSections)) ||
      !slots.some((slot) => slot.unresolvedDramaticFunction)) return null;
  const byID = new Map(saved.map((section) => [section?.sectionID, section]));
  if (byID.size !== slots.length) return null;
  const replayed = [];
  for (const slot of slots) {
    const section = byID.get(slot.sectionID);
    if (!section || section.position !== slot.position || section.storyArcBeatID !== slot.storyArcBeatID ||
        section.dramaticEvent !== slot.event || section.resultingChange !== slot.resultingChange ||
        section.coreSummary !== slot.coreSummary || section.container !== slot.container ||
        section.allocatedWordBudget !== slot.allocatedWordBudget ||
        typeof section.expandedSummary !== "string" || !section.expandedSummary.trim()) return null;
    const { dramaticFunction: _oldLabel, ...preserved } = section;
    replayed.push({
      ...preserved,
      ...(slot.dramaticFunction ? { dramaticFunction: slot.dramaticFunction } : {}),
    });
  }
  try {
    const { suggestions } = validateSuggestions({ suggestions: replayed }, new Set(template.beats.map((beat) => beat.id)), canonical, obligations, template);
    if (suggestions.length !== slots.length || suggestions.length > MAX_PLANNED_SECTIONS ||
        removeDuplicateOutlineSections(suggestions).removed.length) return null;
    assertDistinctOutlineTitles(suggestions);
    return suggestions;
  } catch {
    return null;
  }
}

async function recoverSettledAllocationLabelFailure(
  db: any,
  userID: string,
  run: any,
): Promise<any | null> {
  if (run.status !== "failed" || run.error_code !== "server_error" ||
      run.planning_path === INTEGRATED_BLUEPRINT_PATH ||
      run.diagnostics?.failureStage !== "outline_validating" ||
      run.diagnostics?.outlineCandidatePersistedBeforeValidation !== true ||
      !String(run.diagnostics?.error ?? "").includes("not allowed in beat") ||
      !Array.isArray(run.planning_state?.allocationEntries)) return null;
  const stored = run.request_json as OutlineFromRecipeRequest | undefined;
  if (!stored?.recipe || !Array.isArray(stored.arcTemplate?.beats)) return null;
  // A paid enrichment/allocation attempt is not proof that expansion settled.
  // Only the one owned, completed expansion can authorize this legacy replay.
  const attempts = await db.from("generation_provider_attempts")
    .select("status, usage_event_id, settled_charge_credits")
    .eq("feature_run_id", run.id).eq("user_id", userID)
    .eq("purpose", "outline-suggestion").eq("action", "outline-suggestions").limit(2);
  if (attempts.error || attempts.data?.length !== 1) return null;
  const attempt = attempts.data[0];
  if (!["settled", "feature_validation_failed"].includes(attempt.status) ||
      !(typeof attempt.usage_event_id === "string" || Number(attempt.settled_charge_credits ?? 0) > 0)) return null;
  const obligations = deriveRecipeObligations(
    stored.recipe as unknown as Record<string, unknown>, run.story_material?.premiseComponents,
  );
  const suggestions = replayAllocationLabelCandidate(
    run.suggestions, new Map(run.planning_state.allocationEntries), stored.arcTemplate, obligations,
  );
  if (!suggestions) return null;
  const scale = evaluateNovelScale(suggestions, stored.existingSections ?? []);
  if (requestedStoryMaterialFormat(stored) === "novel" && scale.exceedsMaximum) return null;
  const { error: _oldError, errorCode: _oldCode, failureStage: _oldStage, ...prior } = run.diagnostics;
  const diagnostics = {
    ...prior,
    stage: "completed",
    recoveryState: "settled_allocation_labels_replayed",
    novelScale: scale,
    finalSectionCounts: countSuggestionsByBeat(suggestions),
    storyArcFunctionIssues: validateRequiredStoryArcFunctions(suggestions, stored.arcTemplate),
  };
  const completed = await db.from("outline_suggestion_runs").update({
    status: "completed", suggestions, diagnostics, error_code: null, error: null,
    completed_at: new Date().toISOString(), lease_owner: null, lease_expires_at: null,
    planning_state: { ...run.planning_state, phase: "completed", nextAction: "completed" },
  }).eq("id", run.id).eq("user_id", userID).eq("status", "failed").eq("updated_at", run.updated_at)
    .select(SUGGESTION_RUN_RECOVERY_COLUMNS).maybeSingle();
  if (completed.error) throw new Error("Could not save recovered outline");
  return completed.data ?? null;
}

export async function isRecoverableIntegratedExtractionRun(
  db: any,
  userID: string,
  run: Parameters<typeof isRetryableIntegratedExtractionFailure>[0] & { id?: unknown },
): Promise<boolean> {
  if (!isRetryableIntegratedExtractionFailure(run)) return false;
  const artifact = run.planning_state?.creativeArtifact;
  if (artifact.artifactHash !== await sha256Hex(String(run.story_blueprint_raw_response))) return false;
  if (!db?.from || typeof run.id !== "string") return false;
  try {
    const result = await db.from("generation_provider_attempts")
      .select("user_id, purpose, action, feature_run_id, status, usage_event_id, settled_charge_credits")
      .eq("attempt_key", artifact.providerAttemptKey)
      .maybeSingle();
    if (result.error || !result.data) return false;
    const attempt = result.data;
    return attempt.user_id === userID &&
      attempt.feature_run_id === run.id &&
      attempt.purpose === "outline-suggestion" &&
      attempt.action === "integrated-blueprint-creative" &&
      (attempt.status === "settled" || typeof attempt.usage_event_id === "string" || Number(attempt.settled_charge_credits ?? 0) > 0);
  } catch {
    return false;
  }
}

// StoryDonkey runs on Supabase's paid Edge Functions tier, whose hosted
// worker wall-clock limit is 400s. Keep margin for billing settlement and the
// durable checkpoint after the provider returns.
export const SUPABASE_PAID_WALL_CLOCK_MS = 400_000;
export const OUTLINE_PROVIDER_TIMEOUT_MS = 300_000;
// The selected GPT-5.4 mini deployment rejects larger structured completion
// budgets. Keep this at the verified 16K provider ceiling; planning scale is
// controlled by the bounded expansion stages rather than an invalid request.
export const OUTLINE_OUTPUT_TOKEN_BUDGET = 16_000;
// xAI's creative outline path has a larger configured response budget. Keep
// this provider-specific so the GPT structured-output ceiling remains intact.
export const GROK_OUTLINE_OUTPUT_TOKEN_BUDGET = 32_000;
export function outlineOutputTokenBudget(model: GenerationModel): number {
  return model.max_output_tokens ?? (model.provider === "xai"
    ? GROK_OUTLINE_OUTPUT_TOKEN_BUDGET
    : OUTLINE_OUTPUT_TOKEN_BUDGET);
}

/**
 * Allocation responses now carry the complete section contract. Size the
 * request from the largest section plan the selected format can require,
 * then clamp to the catalog/provider ceiling. xAI reports reasoning tokens
 * inside its completion usage, so its planning allowance includes a modest
 * reasoning reserve; billing and dispatch receive this same value.
 */
export const ALLOCATION_BASE_OUTPUT_TOKENS = 1_600;
export const ALLOCATION_TOKENS_PER_SECTION = 560;
export function allocationOutputTokenBudget(
  req: OutlineFromRecipeRequest,
  model: GenerationModel,
): number {
  const expectedSections = Math.max(1, maximumBudgetedNewSections(req));
  const reasoningReserve = model.provider === "xai"
    ? (req.reasoningEffort === "high" ? 1.35 : req.reasoningEffort === "medium" ? 1.22 : 1.10)
    : (req.reasoningEffort === "high" ? 1.15 : 1.05);
  const requested = Math.ceil((ALLOCATION_BASE_OUTPUT_TOKENS + expectedSections * ALLOCATION_TOKENS_PER_SECTION) * reasoningReserve);
  return Math.min(outlineOutputTokenBudget(model), Math.max(3_600, requested));
}
/** Technical extraction is centrally selected and independent of the user's creative model. */
export const INTEGRATED_EXTRACTION_PROVIDER_MODEL = "gpt-5.4-mini";
export const INTEGRATED_EXTRACTION_REASONING_EFFORT = undefined;
export const INTEGRATED_SINGLE_PASS_MAX_INPUT_TOKENS = 12_000;
export const INTEGRATED_SINGLE_PASS_MAX_REQUEST_BYTES = 36_000;
export const INTEGRATED_SINGLE_PASS_MAX_SOURCE_SEGMENTS = 1;
export const INTEGRATED_EXTRACTION_OUTPUT_BUDGET = 20_000;
export const MAX_INTEGRATED_CREATIVE_ATTEMPTS = 2;
export const MAX_INTEGRATED_EXTRACTION_ATTEMPTS = 2;
export const MAX_INTEGRATED_EXTRACTION_RECOVERIES = 1;
// A five-minute provider deadline needs a longer lease so the watchdog cannot
// reclaim a live background worker before it can persist its terminal state.
const SUGGESTION_LEASE_MS = 7 * 60 * 1000;
export const MAX_SUGGESTION_ATTEMPTS = 5;
export const MAX_SUGGESTION_NO_PROGRESS_MS = 10 * 60 * 1000;

export interface IntegratedExtractionWorkload {
  estimatedInputTokens: number;
  serializedRequestBytes: number;
  sourceSegmentCount: number;
  schemaBytes: number;
  outputBudget: number;
  bounded: boolean;
  rationale: string[];
}

/**
 * Select extraction strategy from the actual technical request shape, not a
 * raw character threshold. These are conservative engineering guards, not
 * provider measurements; the rationale is persisted with the run.
 */
export function assessIntegratedExtractionWorkload(input: {
  creativeOutline: string;
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
  extractionModel: GenerationModel;
  previousRecovery?: boolean;
}): IntegratedExtractionWorkload {
  const prompt = integratedBlueprintExtractionPrompt({
    creativeOutline: input.creativeOutline,
    recipe: input.recipe,
    arc: input.arc,
    requestedFormat: input.requestedFormat,
    targetWords: input.targetWords,
  });
  const responseFormat = {
    type: "json_schema",
    json_schema: { name: "story_blueprint", strict: true, schema: BLUEPRINT_OUTPUT_CONTRACT },
  };
  const request = {
    model: input.extractionModel.provider_model,
    messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
    response_format: responseFormat,
    max_completion_tokens: INTEGRATED_EXTRACTION_OUTPUT_BUDGET,
  };
  const serializedRequestBytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;
  const estimatedInputTokens = estimateTokensFromMessages([
    { content: prompt.system },
    { content: prompt.user },
  ]);
  const sourceSegmentCount = segmentCreativeOutline(input.creativeOutline, 12_000).length;
  const schemaBytes = new TextEncoder().encode(JSON.stringify(BLUEPRINT_OUTPUT_CONTRACT)).byteLength;
  const rationale: string[] = [];
  if (estimatedInputTokens > INTEGRATED_SINGLE_PASS_MAX_INPUT_TOKENS) rationale.push(`input_tokens>${INTEGRATED_SINGLE_PASS_MAX_INPUT_TOKENS}`);
  if (serializedRequestBytes > INTEGRATED_SINGLE_PASS_MAX_REQUEST_BYTES) rationale.push(`request_bytes>${INTEGRATED_SINGLE_PASS_MAX_REQUEST_BYTES}`);
  if (sourceSegmentCount > INTEGRATED_SINGLE_PASS_MAX_SOURCE_SEGMENTS) rationale.push(`source_segments>${INTEGRATED_SINGLE_PASS_MAX_SOURCE_SEGMENTS}`);
  if (schemaBytes > 8_000) rationale.push("structured_schema_complexity");
  if (input.previousRecovery) rationale.push("previous_extraction_recovery");
  return {
    estimatedInputTokens,
    serializedRequestBytes,
    sourceSegmentCount,
    schemaBytes,
    outputBudget: INTEGRATED_EXTRACTION_OUTPUT_BUDGET,
    bounded: rationale.length > 0,
    rationale,
  };
}

export class SuggestionWorkerYield extends Error {
  constructor() {
    super("outline worker slice complete");
    this.name = "SuggestionWorkerYield";
  }
}

/** Explicit provider output-limit reasons retain their paid artifact for
 * recovery, but cannot advance a delegated structure or review stage. */
export function isExhaustedDelegatedArtifact(finishReason?: string): boolean {
  const normalized = finishReason?.trim().toLowerCase();
  return normalized === "length" || normalized === "max_tokens" ||
    normalized === "token_limit" || normalized === "output_token_limit" ||
    normalized === "max_output_tokens" || normalized === "max_completion_tokens";
}

export function isAdvisoryReviewFailure(error: unknown): boolean {
  if (error instanceof SuggestionWorkerYield) return false;
  if (!(error instanceof ProviderError)) return false;
  return [
    "provider_timeout", "provider_overloaded", "provider_rate_limited",
    "model_unavailable",
  ].includes(error.errorCode);
}

export function assertWorkerSliceCanDispatch(providerDispatchesThisInvocation: number): void {
  if (providerDispatchesThisInvocation >= 1) throw new SuggestionWorkerYield();
}

export class SuggestionWorkerSlice {
  private dispatches = 0;

  get dispatchCount(): number {
    return this.dispatches;
  }

  beginDispatch(): void {
    assertWorkerSliceCanDispatch(this.dispatches);
    this.dispatches += 1;
  }
}

export function assertDurableUpdateSucceeded(
  result: { data?: unknown; error?: { message?: string } | null } | null | undefined,
  context = "durable run checkpoint",
): void {
  if (result?.error) {
    throw new Error(`${context} persistence failed: ${result.error.message ?? String(result.error)}`);
  }
  if (!result?.data) {
    throw new Error(`${context} persistence lost ownership or updated zero rows`);
  }
}

function completedStages(diagnostics: Record<string, unknown>): string[] {
  return Array.isArray(diagnostics.completedStages)
    ? diagnostics.completedStages.filter((value): value is string => typeof value === "string")
    : [];
}

export function markCompletedStage(
  diagnostics: Record<string, unknown>,
  stage: string,
): Record<string, unknown> {
  const stages = completedStages(diagnostics);
  return stages.includes(stage)
    ? diagnostics
    : { ...diagnostics, completedStages: [...stages, stage] };
}

/** Advance the no-progress clock only after a durable planning checkpoint. */
export function markMeaningfulProgress(
  diagnostics: Record<string, unknown>,
  checkpoint: string,
  at = new Date().toISOString(),
): Record<string, unknown> {
  const worker = diagnostics.worker && typeof diagnostics.worker === "object"
    ? diagnostics.worker as Record<string, unknown>
    : {};
  // A worker restart or replay may reach an earlier durable checkpoint after
  // other stages have run. Track the completed identity set, not only the
  // immediately preceding marker, so cross-stage rehydration cannot refresh
  // the no-progress clock. Older rows simply start recording new identities
  // when a genuinely new checkpoint is persisted.
  const completedIdentities = Array.isArray(worker.completedMeaningfulCheckpointIdentities)
    ? worker.completedMeaningfulCheckpointIdentities.filter((value): value is string => typeof value === "string")
    : [];
  if (completedIdentities.includes(checkpoint) || worker.lastMeaningfulProgressCheckpoint === checkpoint) {
    return { ...diagnostics, worker: { ...worker } };
  }
  return {
    ...diagnostics,
    worker: {
      ...worker,
      completedMeaningfulCheckpointIdentities: [...completedIdentities, checkpoint],
      lastMeaningfulProgressAt: at,
      lastMeaningfulProgressCheckpoint: checkpoint,
    },
  };
}

function leaseExpiry(): string {
  return new Date(Date.now() + SUGGESTION_LEASE_MS).toISOString();
}

function makeSupabase(url: string, anonKey: string, authHeader: string) {
  return createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Durable background handler
// ---------------------------------------------------------------------------

const admin = () =>
  createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );

async function reconcileExhaustedSuggestionBilling(
  db: any,
  run: { id: string; credit_cost_charged?: number | null },
): Promise<number | null> {
  // Recompute the durable total from provider-attempt rows before explaining
  // an exhausted run. If reconciliation is unavailable, say so explicitly.
  try {
    if (typeof db.rpc === "function") {
      const { error } = await db.rpc("reconcile_outline_provider_attempts", { p_run_id: run.id });
      if (error) {
        console.error("[outline-from-recipe] exhausted-run billing reconciliation failed", error);
        return null;
      }
      if (typeof db.from === "function") {
        const result = await db.from("outline_suggestion_runs")
          .select("credit_cost_charged")
          .eq("id", run.id)
          .maybeSingle();
        if (!result.error && result.data && typeof result.data.credit_cost_charged === "number") {
          return result.data.credit_cost_charged;
        }
      }
      // The RPC succeeded but the authoritative read did not. Do not fall back
      // to a stale run object and accidentally claim zero customer charge.
      return null;
    }
    return typeof run.credit_cost_charged === "number" ? run.credit_cost_charged : null;
  } catch (error) {
    console.error("[outline-from-recipe] exhausted-run billing reconciliation threw", error);
    return null;
  }
}

function exhaustedSuggestionBillingMessage(settledCredits: number | null): string {
  if (settledCredits === null) return "The outline planner stopped before completion. Billing reconciliation is unresolved; any settled stages were preserved. Review the run before retrying.";
  if (settledCredits > 0) return `The outline planner stopped before completion. ${settledCredits.toFixed(2)} credits were already settled for completed stages; no duplicate charge will be created. Retry after reviewing the run.`;
  return "The outline planner stopped before completion. No settled customer charge is recorded for this run; retry the request.";
}

export const SUGGESTION_RUN_RECOVERY_COLUMNS =
  "id, status, suggestions, warnings, error_code, error, diagnostics, planning_state, story_material, story_blueprint, story_blueprint_raw_response, planning_path, created_at, updated_at, completed_at, credit_cost_charged, remaining_credits, request_json, project_id, idempotency_key, request_fingerprint, attempt_count, lease_expires_at";

/** Read the persisted row after reclaim/reconciliation has completed. */
export async function loadAuthoritativeSuggestionRun(db: any, runID: string): Promise<any | null> {
  try {
    const result = await db.from("outline_suggestion_runs")
      .select(SUGGESTION_RUN_RECOVERY_COLUMNS)
      .eq("id", runID)
      .maybeSingle();
    if (result.error || !result.data) {
      if (result.error) console.error("[outline-from-recipe] authoritative recovery read failed", result.error);
      return null;
    }
    return result.data;
  } catch (error) {
    console.error("[outline-from-recipe] authoritative recovery read threw", error);
    return null;
  }
}

export function suggestionRunResponse(run: any): Record<string, unknown> {
  const billingUnresolved = run.status === "failed" &&
    typeof run.error === "string" &&
    run.error.includes("Billing reconciliation is unresolved");
  return {
    run_id: run.id,
    status: run.status,
    suggestions: run.suggestions,
    warnings: run.warnings,
    errorCode: run.error_code,
    error: run.error,
    diagnostics: run.diagnostics,
    planningState: run.planning_state,
    storyMaterialEnrichment: run.story_material,
    storyBlueprint: run.story_blueprint ?? null,
    planningPath: run.planning_path ?? run.request_json?.planningPath ?? "legacy_v1",
    created_at: run.created_at,
    updated_at: run.updated_at,
    completed_at: run.completed_at,
    // Unresolved reconciliation is never presented as a confirmed amount.
    creditCostCharged: billingUnresolved ? null : run.credit_cost_charged,
    remainingCredits: billingUnresolved ? null : run.remaining_credits,
    sourceRecipe: run.request_json?.recipe ?? null,
    // Recovery clients must resume the server-owned request, not rebuild one
    // from the current picker after a cold relaunch.
    request: run.request_json ?? null,
    idempotencyKey: run.idempotency_key ?? run.request_json?.idempotencyKey ?? null,
    attemptCount: run.attempt_count ?? 0,
    updatedAt: run.updated_at,
    leaseExpiresAt: run.lease_expires_at,
  };
}

export function suggestionLifecycleFailure(_run: {
  created_at?: string | null;
  updated_at?: string | null;
  diagnostics?: Record<string, unknown> | null;
}, _now = Date.now()): null {
  // Recovery delay is not processing time. A scheduler outage, cold-start
  // delay, or long pending queue must never discard a durable checkpoint just
  // because created_at is old. Actual processing is bounded by the provider
  // deadline and lease; failed recovery is bounded by MAX_SUGGESTION_ATTEMPTS.
  return null;
}

async function markInterruptedProviderAttempts(db: any, runId: string, observedLeaseExpiry: string): Promise<void> {
  const { error } = await db.from("generation_provider_attempts").update({
    status: "provider_failed",
    provider_error_code: "worker_interrupted",
    completed_at: new Date().toISOString(),
  })
    .eq("feature_run_id", runId)
    .eq("status", "started")
    .lte("started_at", observedLeaseExpiry);
  if (error) console.error("[outline-from-recipe] orphan provider-attempt cleanup failed", error);
}

export async function reclaimExpiredSuggestionRun(db: any, run: {
  id: string;
  status?: string;
  lease_expires_at?: string | null;
  attempt_count?: number | null;
  error_code?: string | null;
  error?: string | null;
  credit_cost_charged?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
  diagnostics?: Record<string, unknown> | null;
}): Promise<boolean> {
  const observedLeaseExpiry = run.lease_expires_at;
  const now = Date.now();
  const lifecycleFailure = suggestionLifecycleFailure(run, now);
  const leaseExpired = !!observedLeaseExpiry && new Date(observedLeaseExpiry).getTime() < now;

  // A valid running lease is authoritative. Wall-clock/no-progress limits do
  // not revoke it while the worker is still renewing it. Pending runs have no
  // owner, so lifecycle limits apply to them as well as running runs.
  if (run.status !== "running" && run.status !== "pending") return false;
  if (run.status === "running" && !leaseExpired) return false;
  if (!leaseExpired && !lifecycleFailure) return false;

  const nextAttemptCount = (run.attempt_count ?? 0) + 1;
  const exhausted = nextAttemptCount >= MAX_SUGGESTION_ATTEMPTS;
  const terminalCode = lifecycleFailure ?? (exhausted ? "worker_attempts_exhausted" : null);

  if (terminalCode) {
    // Fence the run before reconciling billing. The temporary owner prevents
    // a concurrent GET/POST recovery or the old worker from claiming or
    // persisting output while the authoritative attempt total is resolved.
    const fenceToken = `reclaimer:${crypto.randomUUID()}`;
    let fenceQuery = db.from("outline_suggestion_runs").update({
      status: "running",
      lease_owner: fenceToken,
      lease_expires_at: new Date(now + SUGGESTION_LEASE_MS).toISOString(),
    }).eq("id", run.id).eq("status", run.status);
    if (run.status === "running") {
      fenceQuery = observedLeaseExpiry
        ? fenceQuery.eq("lease_expires_at", observedLeaseExpiry)
        : fenceQuery.is("lease_expires_at", null);
    } else {
      fenceQuery = fenceQuery.is("lease_owner", null);
    }
    const fenced = await fenceQuery.select("id").maybeSingle();
    if (fenced.error || !fenced.data) return false;

    const settledCredits = await reconcileExhaustedSuggestionBilling(db, run);
    const terminalMessage = exhaustedSuggestionBillingMessage(settledCredits);
    const terminalized = await db.from("outline_suggestion_runs").update({
      status: "failed",
      error_code: terminalCode,
      error: terminalMessage,
      completed_at: new Date().toISOString(),
      lease_owner: null,
      lease_expires_at: null,
      attempt_count: nextAttemptCount,
    }).eq("id", run.id).eq("status", "running").eq("lease_owner", fenceToken)
      .select("id").maybeSingle();
    if (terminalized.error || !terminalized.data) return false;
    if (observedLeaseExpiry) await markInterruptedProviderAttempts(db, run.id, observedLeaseExpiry);
    run.status = "failed";
    run.attempt_count = nextAttemptCount;
    run.error_code = terminalCode;
    run.error = terminalMessage;
    return true;
  }

  // Non-terminal reclaim: atomically release only the observed expired lease.
  // A concurrent recovery can win this compare-and-set, but cannot also win
  // the pending claim inside runSuggestionJob.
  const interruptedDiagnostics = {
    ...(run.diagnostics ?? {}),
    stage: "worker_interrupted",
    recoveryState: "waiting_for_recovery",
    recoveryAttemptCount: nextAttemptCount,
    recoveryObservedAt: new Date(now).toISOString(),
  };
  let reclaimQuery = db.from("outline_suggestion_runs").update({
    status: "pending",
    lease_owner: null,
    lease_expires_at: null,
    attempt_count: nextAttemptCount,
    watchdog_failures: 0,
    watchdog_next_attempt_at: new Date().toISOString(),
    diagnostics: interruptedDiagnostics,
  }).eq("id", run.id).eq("status", "running");
  reclaimQuery = observedLeaseExpiry
    ? reclaimQuery.eq("lease_expires_at", observedLeaseExpiry)
    : reclaimQuery.is("lease_expires_at", null);
  const reclaimed = await reclaimQuery.select("id").maybeSingle();
  if (reclaimed.error || !reclaimed.data) return false;
  if (observedLeaseExpiry) await markInterruptedProviderAttempts(db, run.id, observedLeaseExpiry);
  run.status = "pending";
  run.attempt_count = nextAttemptCount;
  run.diagnostics = interruptedDiagnostics;
  return true;
}

export function continuationHeaders(authHeader: string, operatorSecret = ""): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: authHeader,
    "Content-Type": "application/json",
  };
  // Only the watchdog's explicitly supplied operator credential gets an
  // apikey header. A normal user's bearer JWT must never be repurposed as a
  // Supabase project API key.
  if (operatorSecret && authHeader === `Bearer ${operatorSecret}`) {
    headers.apikey = operatorSecret;
  }
  return headers;
}

async function scheduleSuggestionContinuation(body: OutlineFromRecipeRequest, authHeader: string): Promise<void> {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const operatorSecret = readSupabaseSecretKey(Deno.env.get("SUPABASE_SECRET_KEYS")) ||
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const response = await fetch(`${url}/functions/v1/outline-from-recipe`, {
    method: "POST",
    headers: continuationHeaders(authHeader, operatorSecret),
    body: JSON.stringify(body),
  });
  const responseText = await response.text();
  if (!response.ok) throw new Error(`continuation scheduling failed (${response.status}): ${responseText.slice(0, 300)}`);
}

export class StoryMaterialSufficiencyError extends Error {
  constructor(public readonly reasons: string[]) {
    super(`story material enrichment is insufficient: ${reasons.join("; ")}`);
    this.name = "StoryMaterialSufficiencyError";
  }
}

export class StoryMaterialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoryMaterialValidationError";
  }
}

async function persistPlanningProvenance(db: any, body: OutlineFromRecipeRequest, runId: string, material: StoryMaterialEnrichment, provenance: StoryMaterialProvenance): Promise<void> {
  if (!body.outline_id) return;
  const pack = body.recipe.promptPack as Record<string, unknown>;
  const { error } = await db.from("outlines").update({
    // A zero-section drift replan replaces the old frozen contract. Without
    // this write Accept All later compares against the stale recipe hash.
    source_recipe_json: body.recipe,
    source_recipe_hash: provenance.sourceRecipeHash,
    source_recipe_version: body.recipe.version,
    source_prompt_pack_id: String(pack.id ?? ""),
    source_prompt_pack_name: String(pack.name ?? ""),
    enrichment_schema_version: material.version,
    enrichment_source_recipe_hash: provenance.sourceRecipeHash,
    enrichment_run_id: runId,
    enrichment_planner_version: "story-material-v2",
    // Replanning invalidates any prior generation-ready claim until the
    // current canonical sections pass the readiness gate again.
    planning_status: "validating",
  }).eq("id", body.outline_id);
  if (error) throw new Error(`Could not persist outline planning provenance: ${error.message}`);
}

export type SuggestionWorkerStarter = (
  runId: string,
  body: OutlineFromRecipeRequest,
  userId: string,
  generationCredential: string,
  attemptCount: number,
  authHeader: string,
) => Promise<void>;

export async function recoverPendingSuggestionRun(
  run: any,
  userId: string,
  generationCredential: string | undefined,
  authHeader: string,
  startWorker: SuggestionWorkerStarter,
  db?: any,
): Promise<boolean> {
  if (run?.status !== "pending" || !run.request_json || !generationCredential) return false;
  const body = db
    ? await recoverPersistedPlanningBody(db, run)
    : run.request_json as OutlineFromRecipeRequest;
  await startWorker(
    run.id,
    body,
    userId,
    generationCredential,
    run.attempt_count ?? 0,
    authHeader,
  );
  return true;
}

export interface SuggestionWorkerDependencies {
  db?: any;
  model?: any;
  extractionModel?: any;
  delegatedModels?: DelegatedModels;
  provider?: any;
  creditStore?: any;
  billableLLM?: typeof runBillableLLM;
  scheduleContinuation?: (body: OutlineFromRecipeRequest, authHeader: string) => Promise<void>;
  notifyProviderBillingUnavailable?: (
    context: ProviderBillingUnavailableContext,
  ) => Promise<unknown>;
  scheduleAlert?: (promise: Promise<unknown>) => void;
}

export async function returnSuggestionRunToPending(
  updateRun: (patch: Record<string, unknown>) => Promise<unknown>,
  scheduleContinuation: (body: OutlineFromRecipeRequest, authHeader: string) => Promise<void>,
  continuationBody: OutlineFromRecipeRequest,
  authHeader: string,
  diagnostics: Record<string, unknown>,
): Promise<void> {
  await updateRun({
    status: "pending",
    lease_owner: null,
    lease_expires_at: null,
    completed_at: null,
    watchdog_failures: 0,
    watchdog_next_attempt_at: new Date().toISOString(),
    diagnostics,
  });
  try {
    await scheduleContinuation(continuationBody, authHeader);
  } catch (scheduleError) {
    console.error("[outline-from-recipe] continuation scheduling failed; GET recovery remains available", scheduleError);
  }
}

export async function runSuggestionJob(
  runId: string,
  body: OutlineFromRecipeRequest,
  userId: string,
  generationCredential: string,
  priorAttemptCount = 0,
  authHeader = "",
  dependencies: SuggestionWorkerDependencies = {},
): Promise<void> {
  const continuationBody = body;
  const db = dependencies.db ?? admin();
  const scheduleContinuation = dependencies.scheduleContinuation ?? scheduleSuggestionContinuation;
  const workerToken = crypto.randomUUID();
  const claim = await db.from("outline_suggestion_runs").update({
    status: "running",
    lease_owner: workerToken,
    lease_expires_at: leaseExpiry(),
  }).eq("id", runId).eq("status", "pending")
    .select("id, credit_cost_charged, remaining_credits, story_material, story_blueprint, story_blueprint_raw_response, planning_path, suggestions, diagnostics, planning_context, planning_context_hash, planning_context_version, planning_state, planning_state_version")
    .maybeSingle();
  if (claim.error || !claim.data) return;
  const claimedRun: any = claim.data;
  let planningState: Record<string, unknown> = claimedRun.planning_state && typeof claimedRun.planning_state === "object"
    ? claimedRun.planning_state
    : { version: 2, phase: "start" };
  const priorDiagnostics = claimedRun.diagnostics && typeof claimedRun.diagnostics === "object"
    ? claimedRun.diagnostics as Record<string, unknown>
    : {};
  const priorWorker = priorDiagnostics.worker && typeof priorDiagnostics.worker === "object"
    ? priorDiagnostics.worker as Record<string, unknown>
    : {};
  const workerSliceCount = Number(priorWorker.sliceCount ?? 0) + 1;
  const wasRecovered = priorDiagnostics.recoveryState === "waiting_for_recovery" ||
    priorDiagnostics.stage === "worker_interrupted";
  let diagnostics: Record<string, unknown> = {
    ...priorDiagnostics,
    stage: wasRecovered ? "worker_resumed" : "starting",
    recoveryState: wasRecovered ? "worker_resumed" : "not_needed",
    recoveryResumedAt: wasRecovered ? new Date().toISOString() : undefined,
    worker: {
      ...priorWorker,
      sliceCount: workerSliceCount,
      lastSliceStartedAt: new Date().toISOString(),
      // A dispatch/launch is not meaningful progress. Preserve the last
      // durable checkpoint timestamp so repeated pending launches age out.
      lastMeaningfulProgressAt: typeof priorWorker.lastMeaningfulProgressAt === "string"
        ? priorWorker.lastMeaningfulProgressAt
        : (claimedRun.updated_at ?? new Date().toISOString()),
      lastYieldReason: null,
      nextAction: "resume persisted planning checkpoint",
    },
  };
  const touchLease = async () => {
    await db.from("outline_suggestion_runs").update({ lease_expires_at: leaseExpiry() }).eq("id", runId).eq("lease_owner", workerToken);
  };
  const updateRun = async (patch: Record<string, unknown>) => {
    const result = await db.from("outline_suggestion_runs")
      .update(patch)
      .eq("id", runId)
      .eq("lease_owner", workerToken)
      .select("id")
      .maybeSingle();
    assertDurableUpdateSucceeded(result);
    return result;
  };
  // Persist the selected planning path before any provider work so recovery
  // cannot infer integrated versus legacy behavior from later checkpoints.
  await updateRun({ planning_path: body.planningPath ?? "legacy_v1" });
  let plannedMinimumSections: number | null = null;
  let providerModelForAlert: string | null = null;
  let latestValidSuggestions: Suggestion[] = Array.isArray(claimedRun.suggestions)
    ? claimedRun.suggestions as Suggestion[]
    : [];
  // Keep the raw provider candidate durable before structural validation can
  // reject one malformed reference. This preserves the expensive response for
  // diagnostics/recovery without treating it as an accepted outline.
  let latestProviderCandidate: Suggestion[] | null = null;
  let activeBoundedExtraction: { mode: "global" | "sections"; batchID?: string } | null = null;
  const subdivideExtractionBatch = async (batchID: string, reason: string): Promise<boolean> => {
    const bounded = planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined;
    const targetBatch = bounded?.batches.find((batch) => batch.id === batchID);
    if (!bounded || !targetBatch || targetBatch.segmentIDs.length !== 1) return false;
    const target = bounded.segments.find((segment) => segment.id === targetBatch.segmentIDs[0]);
    if (!target || target.endOffset - target.startOffset <= 1_000) return false;
    const subdivisions = subdivideCreativeSourceSegment(target, Math.max(1_000, Math.floor((target.endOffset - target.startOffset) / 2)));
    const allSegments = (await Promise.all(bounded.segments
      .flatMap((segment) => segment.id === target.id ? subdivisions.map((child) => ({ ...child, sourceHash: bounded.sourceHash })) : [segment])
      .map(async (segment) => ({ ...segment, segmentHash: await sha256Hex(segment.text) }))))
      .sort((a, b) => a.startOffset - b.startOffset)
      .map((segment, ordinal) => ({ ...segment, ordinal }));
    const unaffected = bounded.batches.filter((batch) => batch.id !== targetBatch.id);
    const replacement = subdivisions.map((segment) => ({ id: `${bounded.sourceHash}:${segment.id}`, segmentIDs: [segment.id], ordinal: segment.ordinal, status: "pending" as const }));
    planningState = { ...planningState, phase: "extraction_pending", nextAction: "integrated-blueprint-extraction-batch", boundedExtraction: { ...bounded, segments: allSegments, batches: [...unaffected, ...replacement].sort((a, b) => a.ordinal - b.ordinal).map((batch, ordinal) => ({ ...batch, ordinal })) } };
    diagnostics = { ...diagnostics, stage: "integrated_extraction_batch_subdivided", extractionBatchID: batchID, extractionSubdivisionCount: subdivisions.length, subdivisionReason: reason };
    await updateRun({ planning_state: planningState, diagnostics });
    return true;
  };
  const boundedCheckpointFor = async (
    source: string,
    existing?: BoundedExtractionCheckpoint,
  ): Promise<BoundedExtractionCheckpoint> => {
    const sourceHash = await sha256Hex(source);
    const fallbackSegments = await Promise.all(segmentCreativeOutline(source, 12_000).map(async (segment) => ({
      ...segment,
      sourceHash,
      segmentHash: await sha256Hex(segment.text),
    })));
    if (existing && existing.sourceHash === sourceHash && await validateBoundedExtractionCheckpoint(existing, source)) {
      return existing;
    }
    return repairBoundedExtractionCheckpoint(existing, source, sourceHash, fallbackSegments);
  };
  try {
    const modelStore = dependencies.model ? null : new SupabaseGenerationModelStore(db);
    const selectedModelID = recoverablePlanningModelID(body);
    const model = dependencies.model ?? (selectedModelID
      ? await modelStore!.getEnabledModelById(selectedModelID)
      : null);
    if (!model) {
      throw new Error(
        selectedModelID
          ? `Selected outline model is unavailable: ${selectedModelID}`
          : "planning_model_unrecoverable: historical request has no model identity or provider attempt",
      );
    }
    const extractionModel = body.planningPath === INTEGRATED_BLUEPRINT_PATH
      ? dependencies.extractionModel ?? await getEnabledPricedModelByProviderModel(
        db,
        INTEGRATED_EXTRACTION_PROVIDER_MODEL,
        "text_generation",
      )
      : null;
    if (body.planningPath === INTEGRATED_BLUEPRINT_PATH && !extractionModel) {
      throw new Error(`Integrated extraction model is unavailable: ${INTEGRATED_EXTRACTION_PROVIDER_MODEL}`);
    }
    providerModelForAlert = model.provider_model ?? selectedModelID;
    const creditStore = dependencies.creditStore ?? new SupabaseCreditStore(db);
    const providerCache = new Map<string, any>();
    const providerForModel = (stageModel: GenerationModel) => {
      if (dependencies.provider) return dependencies.provider;
      const cacheKey = `${stageModel.provider}:${stageModel.provider_model}`;
      const cached = providerCache.get(cacheKey);
      if (cached) return cached;
      const created = buildProviderForModel(stageModel, { openaiKey: Deno.env.get("OPENAI_API_KEY") ?? undefined, xaiKey: Deno.env.get("XAI_API_KEY") ?? undefined, timeoutMs: planningState.generationMode === DELEGATED_OUTLINE_MODE && stageModel.id === DELEGATED_CREATIVE_MODEL
        ? DELEGATED_CREATIVE_TIMEOUT_MS : OUTLINE_PROVIDER_TIMEOUT_MS });
      providerCache.set(cacheKey, created);
      return created;
    };
    const billableLLM = dependencies.billableLLM ?? runBillableLLM;
    // Reclaimed workers resume from persisted billing/material state. The
    // usage-event idempotency key is the final no-double-charge guard, while
    // reusing persisted enrichment avoids repeating a settled paid stage.
    // Billing totals are database-authoritative. The settlement RPC reconciles
    // the run from provider-attempt rows; this worker only renews its lease.
    const persistBilling = async () => {
      await updateRun({ lease_expires_at: leaseExpiry() });
    };
    const workerSlice = new SuggestionWorkerSlice();
    // Set only while a bounded continuation is appending to a previously
    // checkpointed partial creative artifact. The provider callback below is
    // the durable-before-settlement boundary for both the prefix and suffix.
    let creativeCheckpointPrefix: string | null = null;
    const billableCall: SuggestionLLMCall = async (
      system,
      user,
      maxOutputTokens,
      responseFormat,
      action,
      validateResponse,
      stageModel = model,
      callIdentity = action,
      beforeSettlementCallback,
      beforeValidationCallback,
    ) => {
      workerSlice.beginDispatch();
      const messages: LLMMessage[] = [
        { role: "system", content: system },
        { role: "user", content: user },
      ];
      const stageFamily = action.startsWith("outline-suggestions-delegated-") ? action
        : action.startsWith("outline-expansion-")
        ? "expansion"
        : action.startsWith("story-material-enrichment")
        ? "enrichment"
        : action.startsWith("outline-plan")
        ? "allocation"
        : action.startsWith("outline-suggestions")
        ? "suggestions"
        : action;
      const measuredPrompt = {
        ...promptMetrics(messages, {
          recipeBytes: new TextEncoder().encode(JSON.stringify(body.recipe ?? null)).byteLength,
          enrichmentBytes: new TextEncoder().encode(JSON.stringify(compactMaterial(body.storyMaterialEnrichment))).byteLength,
          existingSectionCount: body.existingSections?.length ?? 0,
        }),
        stageFamily,
        action,
      };
      diagnostics = { ...diagnostics, promptMetrics: { ...(diagnostics.promptMetrics as Record<string, unknown> ?? {}), [action]: measuredPrompt } };
      await updateRun({ diagnostics });
      const stablePrefixHash = await sha256Hex(system);
      const projectIdentity = body.recipe?.project?.id ?? body.outline_id ?? "unknown";
      // OpenAI limits prompt_cache_key to 64 characters. Keep the full
      // semantic identity in telemetry, but send a deterministic digest to
      // the provider so long project/recipe identities cannot turn a valid
      // generation request into a preflight 400.
      const promptCacheIdentity = `cath:outline:${projectIdentity}:${provenance.sourceRecipeHash}:${stageFamily}:pcv2:promptv4`;
      const promptCacheKey = await sha256Hex(promptCacheIdentity);
      const promptCacheKeyHash = promptCacheKey;
      await touchLease();
      const semanticRepairCheckpoint = action === "outline-semantic-repair-batch" &&
        diagnostics.semanticRepairProviderCheckpoint &&
        typeof diagnostics.semanticRepairProviderCheckpoint === "object"
        ? diagnostics.semanticRepairProviderCheckpoint as Record<string, unknown>
        : null;
      if (semanticRepairCheckpoint &&
        typeof semanticRepairCheckpoint.content === "string" &&
        await isSettledSemanticRepairCheckpoint(db, semanticRepairCheckpoint)) {
        diagnostics = { ...diagnostics, stage: "semantic_repair_checkpoint_replay" };
        return {
          content: semanticRepairCheckpoint.content,
          creditCostCharged: 0,
          remainingCredits: Number(semanticRepairCheckpoint.remainingCredits ?? 0),
          finishReason: typeof semanticRepairCheckpoint.finishReason === "string" ? semanticRepairCheckpoint.finishReason : undefined,
        };
      }
      // Provider calls can exceed the three-minute worker lease, especially
      // for worksheet enrichment. Start the heartbeat only for a live provider
      // dispatch; checkpoint replay returns above and needs no heartbeat.
      const leaseHeartbeat = setInterval(() => {
        void touchLease();
      }, 30_000);
      const providerAttemptMetadata = action === "outline-semantic-verification" || action === "outline-semantic-repair-batch"
        ? {
          telemetryVersion: 1,
          request: { messages, maxOutputTokens, responseFormat },
          expectedObligationIDs: action === "outline-semantic-verification"
            ? body.arcTemplate.beats.flatMap((beat) => arcRoleContract(beat, body.arcTemplate.name).semanticObligations.map((obligation) => `${beat.id}:${obligation.id}`))
            : [],
        }
        : undefined;
      let result: any;
      const providerStartedAt = Date.now();
      const stageConfig = integratedStageExecutionConfig(stageModel);
      const isIntegratedExtraction = action.startsWith("integrated-blueprint-extraction");
      const executionMaxOutputTokens = action.startsWith("integrated-blueprint")
        ? stageConfig.outputLimit
        : maxOutputTokens;
      const delegatedV4 = planningState.delegatedContractVersion === FOUR_STAGE_CONTRACT_VERSION;
      const isDelegatedCreativeStage = action === "outline-suggestions-delegated-creative" ||
        (delegatedV4 && (action === "outline-suggestions-delegated-creative_refinement" || action.startsWith("outline-suggestions-delegated-creative_continuation_")));
      const stageReasoning = isDelegatedCreativeStage
        ? (delegatedV4 ? body.reasoningEffort ?? "medium" : stageModel.id === DELEGATED_CREATIVE_MODEL ? "high" : body.reasoningEffort)
        : delegatedV4 && action.startsWith("outline-suggestions-delegated-")
        ? (action === "outline-suggestions-delegated-packaging" ? "low" : "medium")
        : action === "outline-suggestions-delegated-development" ? "medium"
        : action === "outline-suggestions-delegated-metadata" ? "low"
        : isIntegratedExtraction ? INTEGRATED_EXTRACTION_REASONING_EFFORT
        : (stageModel.provider === "xai" ? body.reasoningEffort ?? "low" : body.reasoningEffort);
      try {
        const stageServiceTier = stageConfig.serviceTier;
        const stageBillableModel = stageConfig.billingModel;
        result = await billableLLM({
        userID: userId,
        purpose: "outline-suggestion",
        action,
        model: stageBillableModel,
        messages,
        maxOutputTokens: executionMaxOutputTokens,
        providerOptions: {
          responseFormat,
          ...(supportsCustomTemperature(stageModel) ? { temperature: 0.7 } : {}),
          reasoningEffort: stageReasoning,
          serviceTier: stageServiceTier,
          ...(action.startsWith("outline-suggestions-delegated-") ? { enforceOutputLimit: true } : {}),
          cacheMode: stageModel.cacheMode,
          promptCacheKey: stageModel.cacheMode === "none" ? undefined : promptCacheKey,
        },
        providerAttemptMetadata,
        captureProviderResponse: action === "outline-semantic-verification",
        stablePrefixHash,
        usageContext: {
          generationLengthMode: "outline",
          outputBudget: executionMaxOutputTokens,
          // Continuations and extraction batches are separate logical stages.
          // Their stable identities must survive worker replay without
          // collapsing all retries into the initial creative stage.
          idempotencyKey: `${runId}:${callIdentity}`,
          featureRunID: runId,
          promptBytes: measuredPrompt.promptBytes,
          stablePrefixBytes: new TextEncoder().encode(system).byteLength,
          volatileBytes: new TextEncoder().encode(user).byteLength,
          logicalStageKey: `${runId}:${stageFamily}`,
          promptCacheKeyHash,
          effectiveRequestConfiguration: {
            model: stageModel.provider_model,
            serviceTier: stageServiceTier ?? "default",
            responseFormat: responseFormat ? "structured" : "plain_text",
            sendsCompletionLimit: action.startsWith("outline-suggestions-delegated-") || stageServiceTier !== "fast",
            outputLimit: executionMaxOutputTokens,
            billingOutputBudget: executionMaxOutputTokens,
            ...(action.startsWith("outline-suggestions-delegated-") ? { reasoningEffort: stageReasoning, timeoutMs: action === "outline-suggestions-delegated-creative" && stageModel.id === DELEGATED_CREATIVE_MODEL ? DELEGATED_CREATIVE_TIMEOUT_MS : OUTLINE_PROVIDER_TIMEOUT_MS } : {}),
          },
        },
        onProviderSuccess: async (providerResult) => {
          if (validateResponse) await validateResponse(providerResult.content, providerResult.finishReason);
          return providerResult.content;
        },
        beforeValidation: beforeValidationCallback,
        beforeSettlement: beforeSettlementCallback ?? (action === "outline-semantic-repair-batch" || action === "integrated-blueprint-creative" || action.startsWith("integrated-blueprint-extraction")
          ? async (content, providerResult, context) => {
            if (action === "integrated-blueprint-creative") {
              if (!content.trim()) {
                const invalidDiagnostics = {
                  ...diagnostics,
                  stage: "integrated_creative_response_invalid",
                  integratedCreativeResponse: {
                    state: "provider_response_received_but_unusable",
                    finishReason: providerResult.finishReason ?? null,
                    attemptKey: context.attemptKey,
                    responseBytes: new TextEncoder().encode(content).byteLength,
                    invalidatedAt: new Date().toISOString(),
                  },
                };
                diagnostics = invalidDiagnostics;
                planningState = { ...planningState, phase: "creative_response_invalid", nextAction: "integrated-creative-retry" };
                // Never erase a previously checkpointed artifact because a
                // later provider response was empty or unusable. The failed
                // attempt is represented in planning_state/diagnostics; the
                // last valid artifact remains authoritative.
                await updateRun({ planning_state: planningState, diagnostics: invalidDiagnostics });
                throw new Error("integrated creative outline was empty or whitespace-only");
              }
              const persistedContent = creativeCheckpointPrefix
                ? appendCreativeContinuation(creativeCheckpointPrefix, content)
                : content;
              const complete = isCompleteProviderResponse(providerResult.finishReason);
              const checkpointDiagnostics = {
                ...diagnostics,
                stage: complete ? "integrated_creative_response_received" : "integrated_creative_response_incomplete",
                integratedCreativeProviderCheckpoint: {
                  action,
                  state: complete ? "valid_creative_artifact_checkpointed" : "incomplete_creative_artifact_checkpointed",
                  finishReason: providerResult.finishReason ?? null,
                  attemptKey: context.attemptKey,
                  responseBytes: new TextEncoder().encode(persistedContent).byteLength,
                  checkpointedAt: new Date().toISOString(),
                },
              };
              diagnostics = checkpointDiagnostics;
              planningState = {
                ...planningState,
                phase: complete ? "creative_response_received" : "creative_response_incomplete",
                nextAction: complete ? "integrated-blueprint-extraction" : "integrated-creative-continuation",
                creativeArtifact: {
                  state: complete ? "complete" : "incomplete",
                  artifactHash: await sha256Hex(persistedContent),
                  continuationOrdinal: Number((planningState.creativeArtifact as CreativeArtifactCheckpoint | undefined)?.continuationOrdinal ?? 0),
                  providerAttemptKey: context.attemptKey,
                } satisfies CreativeArtifactCheckpoint,
              };
              await updateRun({ story_blueprint_raw_response: persistedContent, planning_state: planningState, diagnostics: checkpointDiagnostics });
              return;
            }
            if (action.startsWith("integrated-blueprint-extraction") && activeBoundedExtraction) {
              if (!isCompleteProviderResponse(providerResult.finishReason)) {
                throw new OutlineOutputExhaustedError();
              }
              const partial = parseOutlineJSON<Record<string, unknown>>(content, providerResult.finishReason);
              const checkpoint = (planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined);
              if (!checkpoint) throw new Error("bounded extraction checkpoint was not initialized");
              if (activeBoundedExtraction.mode === "global") {
                const outputHash = await hashBoundedExtractionValue(partial);
                planningState = {
                  ...planningState,
                  phase: "extraction_global_checkpointed",
                  nextAction: "integrated-blueprint-extraction-batch",
                  boundedExtraction: { ...checkpoint, global: partial, globalOutputHash: outputHash, globalAttemptKey: context.attemptKey },
                };
              } else {
                const outputHash = await hashBoundedExtractionValue(partial);
                const batches = checkpoint.batches.map((batch) => batch.id === activeBoundedExtraction!.batchID
                  ? { ...batch, status: "completed" as const, output: partial, outputHash, attemptKey: context.attemptKey }
                  : batch);
                planningState = {
                  ...planningState,
                  phase: "extraction_batch_checkpointed",
                  nextAction: batches.some((batch) => batch.status !== "completed")
                    ? "integrated-blueprint-extraction-batch"
                    : "package-blueprint",
                  boundedExtraction: { ...checkpoint, batches },
                };
              }
              const checkpointDiagnostics = {
                ...diagnostics,
                stage: "integrated_extraction_checkpointed",
                integratedExtractionProviderCheckpoint: {
                  action,
                  mode: activeBoundedExtraction.mode,
                  batchID: activeBoundedExtraction.batchID ?? null,
                  finishReason: providerResult.finishReason ?? null,
                  attemptKey: context.attemptKey,
                  checkpointedAt: new Date().toISOString(),
                },
              };
              diagnostics = checkpointDiagnostics;
              await updateRun({ planning_state: planningState, diagnostics: checkpointDiagnostics });
              return;
            }
            if (action === "integrated-blueprint-extraction") {
              const extractedBlueprint = parseStoryBlueprint(parseOutlineJSON(content, providerResult.finishReason));
              const checkpointDiagnostics = {
                ...diagnostics,
                stage: "integrated_extraction_checkpointed",
                integratedExtractionProviderCheckpoint: {
                  action,
                  finishReason: providerResult.finishReason ?? null,
                  attemptKey: context.attemptKey,
                  checkpointedAt: new Date().toISOString(),
                },
              };
              diagnostics = checkpointDiagnostics;
              planningState = { ...planningState, phase: "extraction_completed", nextAction: "package-blueprint" };
              await updateRun({ story_blueprint: extractedBlueprint, planning_state: planningState, diagnostics: checkpointDiagnostics });
              return;
            }
            // The checkpoint must be parseable before settlement. Replacement
            // quality is intentionally validated after replay; malformed JSON
            // is not a usable paid checkpoint and therefore must not settle.
            const parsed = parseOutlineJSON<{ replacements?: unknown }>(content, providerResult.finishReason);
            if (!parsed || !Array.isArray(parsed.replacements)) {
              throw new Error("story_arc_semantic_repair: response missing replacements");
            }
            const checkpointDiagnostics = {
              ...diagnostics,
              stage: "semantic_repair_checkpointed",
              semanticRepairProviderCheckpoint: {
                action,
                content,
                finishReason: providerResult.finishReason ?? null,
                remainingCredits: null,
                attemptKey: context.attemptKey,
                checkpointedAt: new Date().toISOString(),
              },
            };
            // Keep the in-memory failure snapshot in lockstep with the
            // durable checkpoint. A later failure must not overwrite a
            // successfully settled repair with stale diagnostics.
            diagnostics = checkpointDiagnostics;
            await updateRun({ diagnostics: checkpointDiagnostics });
          }
          : undefined),
        }, { adminClient: db, provider: providerForModel(stageModel), creditStore });
      } finally {
        clearInterval(leaseHeartbeat);
      }
      await persistBilling();
      const providerResult = result.providerResult ?? {};
      diagnostics = {
        ...diagnostics,
        providerStageMetrics: [
          ...((diagnostics.providerStageMetrics as unknown[] | undefined) ?? []),
          {
            action,
            model: stageModel.provider_model,
            inputTokens: providerResult.inputTokens ?? null,
            outputTokens: providerResult.outputTokens ?? null,
            cachedInputTokens: providerResult.cachedInputTokens ?? null,
            providerCogsCents: result.providerCogsCents ?? null,
            customerChargeCredits: result.actualCharge ?? 0,
            elapsedMs: Date.now() - providerStartedAt,
          },
        ],
      };
      await updateRun({ diagnostics });
      return {
        content: result.featureResult,
        creditCostCharged: result.charged ? result.actualCharge : 0,
        remainingCredits: result.remainingCredits,
        finishReason: result.providerResult?.finishReason,
        attemptKey: result.attemptKey,
        recordProviderAttemptMetadata: result.recordProviderAttemptMetadata,
      };
    };

    let allocation: Map<string, Allocation> | undefined;
    // Stored alongside the existing allocationEntries for durable worker
    // resume; an older checkpoint can still complete without a blueprint.
    let storyArchitecture = planningState.storyArchitecture as StoryArchitecture | undefined;
    let causalContract = planningState.causalArchitecture as CausalArchitectureContract | undefined;
    const sectionAllocationDeficits = (suggestions: Suggestion[]) => {
      const effectiveAllocation = allocation ?? new Map<string, Allocation>(
        Array.isArray(planningState.allocationEntries) ? planningState.allocationEntries as Array<[string, Allocation]> : [],
      );
      return allocationDeficits(suggestions, effectiveAllocation).map((entry) => ({
        ...entry,
        label: body.arcTemplate.beats.find((beat) => beat.id === entry.beatID)?.label ?? entry.beatID,
      }));
    };

    // Automatic expansion is retired: deterministic deduplication produces
    // the final first-pass narrative, not a request for replacement chapters.

    const provenance = await recipeProvenance(body.recipe);
    let recipeObligations = deriveRecipeObligations(body.recipe as unknown as Record<string, unknown>);

    const completeValidatedOutline = async (
      completedSuggestions: Suggestion[],
      completionWarnings: string[],
    ) => {
      // Required recipe IDs are an acceptance obligation, not advisory metadata.
      // Reconcile once from the already-paid outline pipeline; if that bounded
      // repair cannot be validated, retain the best valid outline and expose the
      // unresolved state instead of turning it into a user-facing failure.
      let finalSuggestions = completedSuggestions;
      let missingRecipeObligations = obligationCoverage(
        [...(body.existingSections ?? []), ...finalSuggestions],
        recipeObligations,
      ).missingRequired;
      let recipeObligationRepair: Record<string, unknown> | undefined;
      if (missingRecipeObligations.length > 0 && !(planningState.delegatedContractVersion === FOUR_STAGE_CONTRACT_VERSION && planningState.flexibleCreativeLedger === true)) {
        const stored = diagnostics.recipeObligationRepairArtifact;
        const storedArtifact = stored && typeof stored === "object" ? stored as Record<string, unknown> : undefined;
        const hasSettledArtifact = storedArtifact && typeof storedArtifact.content === "string" &&
          typeof storedArtifact.hash === "string" && typeof storedArtifact.attemptKey === "string" &&
          await holisticCheckpointSettled(db, userId, runId, storedArtifact.attemptKey, "outline-obligation-repair");
        const checkpoint: ObligationRepairCheckpoint | undefined = hasSettledArtifact
          ? { artifact: storedArtifact as ObligationRepairCheckpoint["artifact"], persist: async (artifact) => {
              diagnostics = { ...diagnostics, recipeObligationRepairArtifact: artifact };
              await updateRun({ diagnostics });
            } }
          : storedArtifact ? undefined : { persist: async (artifact) => {
              diagnostics = { ...diagnostics, recipeObligationRepairArtifact: artifact };
              await updateRun({ diagnostics });
            } };
        try {
          if (storedArtifact && !hasSettledArtifact) throw new Error("repair artifact settlement is not yet verifiable");
          const repaired = await repairRequiredRecipeObligations(finalSuggestions, body, recipeObligations, billableCall, allocation, checkpoint);
          finalSuggestions = repaired.suggestions;
          missingRecipeObligations = repaired.missing;
          recipeObligationRepair = {
            status: missingRecipeObligations.length === 0 ? "repaired" : "quality_pending",
            missingRequired: missingRecipeObligations.map((obligation) => obligation.id),
          };
        } catch (error) {
          recipeObligationRepair = {
            status: "quality_pending",
            action: "preserved_best_valid_outline",
            missingRequired: missingRecipeObligations.map((obligation) => obligation.id),
            error: error instanceof Error ? error.message.slice(0, 500) : "repair unavailable",
          };
        }
        diagnostics = {
          ...diagnostics,
          recipeObligationRepair,
          semanticAssessment: "quality_pending",
        };
        await updateRun({ suggestions: finalSuggestions, diagnostics });
      }
      const finalScale = evaluateNovelScale(finalSuggestions, body.existingSections ?? []);
      const belowLengthTolerance = needsNovelExpansion(finalSuggestions, body.existingSections ?? []);
      // A projected-length shortfall is internal QA, not a reason to rewrite
      // the narrative or show a warning to the user after deduplication.
      if (requestedStoryMaterialFormat(body) === "novel" && finalScale.exceedsMaximum) {
        throw new NovelScalePlanningError(
          "failed_over_target",
          `Novel outline exceeds the ${NOVEL_ACCEPTED_MAX_WORDS.toLocaleString()}-word accepted ceiling`,
        );
      }
      const remainingAllocationDeficits = sectionAllocationDeficits(finalSuggestions);
      const effectiveAllocation = allocation ?? new Map<string, Allocation>(
        Array.isArray(planningState.allocationEntries)
          ? planningState.allocationEntries as Array<[string, Allocation]>
          : [],
      );
      const allocationShortfallReport = allocationShortfalls(finalSuggestions, effectiveAllocation);
      diagnostics = { ...diagnostics, allocationShortfalls: allocationShortfallReport };
      if (remainingAllocationDeficits.length > 0) {
        diagnostics = {
          ...diagnostics,
          allocationDeficits: remainingAllocationDeficits,
          allocationReconciliation: "accepted_clean_first_pass",
        };
      }
      const finalWarnings = completionWarnings;
      await updateRun({
        status: "completed",
        suggestions: finalSuggestions,
        warnings: finalWarnings,
        completed_at: new Date().toISOString(),
        planning_state: { ...planningState, phase: "completed", nextAction: "completed" },
        diagnostics: {
          ...diagnostics,
          stage: "completed",
          ...(missingRecipeObligations.length > 0 || diagnostics.semanticAssessment !== undefined
            ? { semanticAssessment: missingRecipeObligations.length > 0 ? "quality_pending" : finalSemanticAssessment(diagnostics) }
            : {}),
          ...(recipeObligationRepair ? { recipeObligationRepair } : {}),
          finalSectionCounts: countSuggestionsByBeat(finalSuggestions),
          allocationDeficits: remainingAllocationDeficits,
          novelScale: finalScale,
          ...(requestedStoryMaterialFormat(body) === "novel" && belowLengthTolerance
            ? { preferredScaleWarning: `Novel plan is below the preferred ${NOVEL_PREFERRED_MIN_WORDS.toLocaleString()}-word development target.` }
            : {}),
        },
        lease_owner: null,
        lease_expires_at: null,
      });
    };

    // New normal app requests use a single creative artifact. The marker is
    // written at admission, not inferred on resume, so old paid runs retain
    // their original execution contract and the app retains its existing wire path.
    if (planningState.generationMode === DELEGATED_OUTLINE_MODE) {
      const expected = planningState.stageModels as Record<string, string> | undefined;
      const fourStage = planningState.delegatedContractVersion === FOUR_STAGE_CONTRACT_VERSION;
      const flexible = fourStage && planningState.flexibleCreativeLedger === true;
      const coreOnly = fourStage && planningState.sectionExpansion === false;
      const modernDelegatedContract = planningState.delegatedContractVersion === 3;
      const technicalModelID = fourStage ? FOUR_STAGE_PACKAGING_MODEL : modernDelegatedContract ? DELEGATED_METADATA_MODEL : (expected?.metadata ?? DELEGATED_METADATA_MODEL);
      const models = dependencies.delegatedModels ?? await resolveDelegatedModels(db, selectedModelID!, technicalModelID);
      if (!expected || expected.creative !== models.creative.id ||
        (fourStage ? expected.allocation !== models.development.id || expected.packaging !== models.metadata.id ||
          (!coreOnly && expected.expansion !== models.development.id) || (expected.refinement !== undefined && expected.refinement !== models.creative.id) || models.development.id !== FOUR_STAGE_ALLOCATION_MODEL ||
          models.metadata.id !== FOUR_STAGE_PACKAGING_MODEL : expected.development !== models.development.id ||
          expected.metadata !== models.metadata.id)) throw new Error("Persisted delegated model identity mismatch");
      type Artifact = { content: string; hash: string; attemptKey: string; finishReason?: string; modelID: string };
      const material = repairStoryMaterialFromRecipe(body.recipe, provenance, requestedStoryMaterialFormat(body));
      diagnostics = { ...diagnostics, generationMode: DELEGATED_OUTLINE_MODE, sourceRecipeHash: provenance.sourceRecipeHash,
        sourceRecipeVersion: provenance.sourceRecipeVersion, recipeObligations, automaticExpansion: "disabled",
        delegatedModels: expected };
      await updateRun({ story_material: material, diagnostics });
      await persistPlanningProvenance(db, body, runId, material, provenance);
      const getStage = async (stage: string, stageModel: GenerationModel, prompt: { system: string; user: string }, output: number,
        validate?: (content: string, finishReason?: string) => unknown): Promise<Artifact> => {
        const action = "outline-suggestions-delegated-" + stage;
        const field = "delegatedArtifact_" + stage;
        const stored = planningState[field] as Artifact | undefined;
        if (stored) {
          if (stored.modelID !== stageModel.id || typeof stored.content !== "string" ||
              stored.hash !== await sha256Hex(stored.content) ||
              !await holisticCheckpointSettled(db, userId, runId, stored.attemptKey, action)) {
            throw Object.assign(new Error("Delegated stage checkpoint settlement or identity unresolved; no duplicate dispatch."), { code: "provider_error" });
          }
          validate?.(stored.content, stored.finishReason);
          return stored;
        }
        // An absent artifact with an already-settled stage is not permission
        // to buy the same stage again. The worker lease serializes admission.
        const prior = await db.from("generation_provider_attempts").select("status,usage_event_id,settled_charge_credits")
          .eq("feature_run_id", runId).eq("user_id", userId).eq("purpose", "outline-suggestion")
          .eq("action", action).eq("status", "settled").limit(1).maybeSingle();
        if (prior.error || prior.data) throw Object.assign(new Error("Delegated stage billing exists or could not be verified; missing artifact, no duplicate dispatch."), { code: "provider_error" });
        planningState = { ...planningState, phase: "delegated_" + stage, nextAction: "outline-suggestions" };
        diagnostics = { ...diagnostics, stage: "delegated_" + stage };
        await updateRun({ planning_state: planningState, diagnostics });
        await billableCall(prompt.system, prompt.user, output, undefined, action, validate, stageModel, action,
          async (content, providerResult, context) => {
            const artifact: Artifact = { content, hash: await sha256Hex(content), attemptKey: context.attemptKey,
              finishReason: providerResult.finishReason, modelID: stageModel.id };
            planningState = { ...planningState, [field]: artifact, phase: "delegated_" + stage + "_received" };
            await updateRun({ planning_state: planningState, diagnostics });
          }, fourStage ? async (providerResult, context) => {
            // Capture the actual response even if the feature validator later
            // rejects it. Keep it distinct from the validated paid artifact.
            const raw: Artifact = { content: providerResult.content, hash: await sha256Hex(providerResult.content),
              attemptKey: context.attemptKey, finishReason: providerResult.finishReason, modelID: stageModel.id };
            const rawField = "delegatedRawArtifact_" + stage;
            const priorRaw = planningState[rawField] as Artifact[] | undefined;
            planningState = { ...planningState, [rawField]: [...(priorRaw ?? []).filter((item) => item.attemptKey !== raw.attemptKey), raw] };
            if (stage === "creative" || stage.startsWith("creative_continuation_")) {
              const { diagnostic } = splitFourStageCreativeResponse(raw.content, raw.finishReason);
              planningState = { ...planningState, creativeDecisionSummary: {
                version: 1, sourceStage: stage, modelID: raw.modelID, attemptKey: raw.attemptKey,
                artifactHash: raw.hash, finishReason: raw.finishReason, ...diagnostic,
              } };
            }
            await updateRun({ planning_state: planningState, diagnostics });
          } : undefined);
        const received = planningState[field] as Artifact | undefined;
        if (!received) throw new Error("Delegated response was not checkpointed");
        const partialCreative = fourStage && (stage === "creative" || stage.startsWith("creative_continuation_")) &&
          isExhaustedDelegatedArtifact(received.finishReason) && !splitFourStageCreativeResponse(received.content, received.finishReason).footerStarted;
        diagnostics = markMeaningfulProgress(partialCreative ? diagnostics : markCompletedStage(diagnostics, stage), "delegated:" + stage + ":" + received.hash);
        await updateRun({ diagnostics });
        return received;
      };
      if (fourStage) {
        const creativeOutput = fourStageCreativeBudget(models.creative);
        const checkComplete = (finishReason?: string) => {
          if (isExhaustedDelegatedArtifact(finishReason)) throw new OutlineOutputExhaustedError();
        };
        // Read the old, paid raw artifact before considering a new initial
        // dispatch. Never purchase the already-paid opening a second time.
        const rawCreative = planningState.delegatedRawArtifact_creative as Artifact[] | undefined;
        const legacyPartial = !planningState.delegatedArtifact_creative && Array.isArray(rawCreative)
          ? rawCreative.slice().reverse().find((item) => isExhaustedDelegatedArtifact(item.finishReason))
          : undefined;
        if (legacyPartial && (legacyPartial.modelID !== models.creative.id ||
            typeof legacyPartial.content !== "string" || legacyPartial.hash !== await sha256Hex(legacyPartial.content) ||
            !await holisticCheckpointSettled(db, userId, runId, legacyPartial.attemptKey, "outline-suggestions-delegated-creative", true))) {
          throw Object.assign(new Error("Creative partial checkpoint settlement or identity unresolved; no duplicate dispatch."), { code: "provider_error" });
        }
        const creative = legacyPartial ?? await getStage("creative", models.creative, buildFourStageCreativePrompt(body, creativeOutput), creativeOutput,
          (content, finish) => {
            const response = splitFourStageCreativeResponse(content, finish);
            if (isExhaustedDelegatedArtifact(finish) && !response.footerStarted) { fourStageCreativePrefix(response.ledger); return; }
            if (flexible) normalizeFourStageCreative(response.ledger);
            else assertFourStageCreativeCapacity(body, parseFourStageCreative(response.ledger));
          });
        const creativeResponse = splitFourStageCreativeResponse(creative.content, creative.finishReason);
        let creativeContent = creativeResponse.ledger;
        if (isExhaustedDelegatedArtifact(creative.finishReason) && !creativeResponse.footerStarted) {
          const prefix = fourStageCreativePrefix(creativeContent);
          const continuation = await getStage("creative_continuation_001", models.creative,
            buildFourStageCreativeContinuationPrompt(body, creativeOutput, prefix), creativeOutput,
            (content, finish) => {
              const response = splitFourStageCreativeResponse(content, finish);
              const joined = joinFourStageCreativeContinuation(prefix, response.ledger);
              if (isExhaustedDelegatedArtifact(finish) && !response.footerStarted) { fourStageCreativePrefix(joined); return; }
              if (flexible) normalizeFourStageCreative(joined);
              else assertFourStageCreativeCapacity(body, parseFourStageCreative(joined));
            });
          const continuedResponse = splitFourStageCreativeResponse(continuation.content, continuation.finishReason);
          if (!continuedResponse.footerStarted) checkComplete(continuation.finishReason);
          creativeContent = joinFourStageCreativeContinuation(prefix, continuedResponse.ledger);
          diagnostics = markCompletedStage({ ...diagnostics, fourStageCreativeContinuation: true }, "creative");
          await updateRun({ diagnostics });
        }
        // Fresh runs pin refinement in stageModels. Historical runs never insert
        // a new paid stage or replace an already-allocated ledger.
        const originalEvents = flexible ? normalizeFourStageCreative(creativeContent) : parseFourStageCreative(creativeContent);
        const inventionQuality = assessFourStageCreativeQuality(body, originalEvents, originalEvents);
        let events = originalEvents;
        if (expected.refinement) {
          const refined = await getStage("creative_refinement", models.creative,
            buildFourStageCreativeRefinementPrompt(body, flexible ? originalEvents.map((event) => `${event.id} | ${event.event} | ${event.change.replace(/\r?\n/g, " ")}`).join("\n") : creativeContent, !coreOnly), creativeOutput);
          const selection = selectFourStageRefinedLedger(body, originalEvents, refined.content, refined.finishReason, !flexible);
          events = selection.events;
          const quality = assessFourStageCreativeQuality(body, flexible ? events : originalEvents, events);
          diagnostics = { ...diagnostics, creativeRefinement: {
            status: selection.status, originalEventCount: originalEvents.length, selectedEventCount: events.length,
            originalHash: await sha256Hex(creativeContent), refinementHash: refined.hash,
            selectedSource: selection.status === "applied" ? "refinement" : "invention",
            quality,
          }, inventionQuality,
            semanticAssessment: quality.status === "ready" ? (flexible ? "not_run" : "passed") : "quality_pending",
          };
          await updateRun({ diagnostics });
        }
        const allocated = await getStage("allocation", models.development, buildFourStageAllocationPrompt(body, events, coreOnly), cappedDelegatedBudget(models.development, 12_000),
          flexible ? undefined : (content, finish) => { checkComplete(finish); parseFourStageAllocation(body, events, content); });
        const metadataDiagnostics: FourStageMetadataDiagnostics & { normalizationReason?: string } = { normalizedRows: [], unmappedRequirementIDs: [] };
        const slots = flexible ? resolveFourStageAllocation(body, events, allocated.content, metadataDiagnostics, allocated.finishReason)
          : parseFourStageAllocation(body, events, allocated.content, metadataDiagnostics);
        diagnostics = { ...diagnostics, fourStageAllocationMetadata: metadataDiagnostics,
          fourStageCreativeEvents: events.length, fourStageLockedSections: slots.length,
          fourStageLockedWords: projectedExpectedWords(body.existingSections ?? []) + slots.reduce((n, slot) => n + NOVEL_CONTAINER_WORD_TARGETS[slot.container], 0) };
        await updateRun({ diagnostics });
        // The allocation is the authority. Save a usable draft before the
        // downstream transport and development calls; never let an optional
        // serializer destroy a valid, paid narrative inventory.
        let expanded = packageFourStageAllocation(body, events, slots, JSON.stringify(slots));
        latestProviderCandidate = latestValidSuggestions = expanded;
        await updateRun({ suggestions: expanded, diagnostics });
        const packaged = await getStage("packaging", models.metadata, buildFourStagePackagingPrompt(slots), cappedDelegatedBudget(models.metadata, 16_000));
        try {
          checkComplete(packaged.finishReason);
          expanded = packageFourStageAllocation(body, events, slots, packaged.content);
        } catch (error) {
          // No additional model call or structural change: the exact locked
          // allocation can always be serialized locally. Record the failed
          // transport comparison internally instead of failing the story.
          diagnostics = { ...diagnostics, fourStagePackagingNormalization: {
            reason: error instanceof Error ? error.message.slice(0, 500) : "invalid transport",
            source: "locked_allocation", preservedSectionCount: slots.length,
          } };
        }
        latestProviderCandidate = latestValidSuggestions = expanded;
        await updateRun({ suggestions: expanded, diagnostics });
        if (coreOnly) {
          // Packaging already materializes every locked event in coreSummary,
          // summary and expandedSummary. Keep the existing wire contract; no
          // expansion action, checkpoint or charge is manufactured.
          diagnostics = { ...diagnostics, stage: "delegated_packaged", sectionContractValidated: true,
            automaticExpansion: "disabled", sectionDevelopment: "core_only",
            fourStageExpandedSections: 0, fourStageExpansionBatches: 0, fourStageSupportingMovements: 0 };
          await updateRun({ suggestions: expanded, diagnostics, planning_state: planningState });
          await completeValidatedOutline(expanded, []);
          return;
        }
        const usedSupportingEvents = new Set<string>();
        const developmentIssues: string[] = [];
        for (let offset = 0; offset < slots.length; offset += FOUR_STAGE_EXPANSION_BATCH_SIZE) {
          const batch = "expansion_" + String(Math.floor(offset / FOUR_STAGE_EXPANSION_BATCH_SIZE) + 1).padStart(3, "0");
          const artifact = await getStage(batch, models.development,
            buildFourStageExpansionPrompt(body, events, slots, expanded, offset), cappedDelegatedBudget(models.development, 8_000),
            flexible ? undefined : (content, finish) => { checkComplete(finish); applyFourStageExpansion(events, slots, expanded, offset, content, new Set(usedSupportingEvents)); });
          if (flexible) {
            const result = applyFlexibleFourStageExpansion(events, slots, expanded, offset, artifact.content, usedSupportingEvents);
            expanded = result.sections;
            developmentIssues.push(...result.issues);
            if (isExhaustedDelegatedArtifact(artifact.finishReason)) developmentIssues.push("truncated:" + batch);
          } else expanded = applyFourStageExpansion(events, slots, expanded, offset, artifact.content, usedSupportingEvents);
          latestProviderCandidate = latestValidSuggestions = expanded;
          diagnostics = { ...diagnostics, fourStageExpandedSections: Math.min(offset + FOUR_STAGE_EXPANSION_BATCH_SIZE, slots.length),
            fourStageExpansionBatches: Math.ceil(slots.length / FOUR_STAGE_EXPANSION_BATCH_SIZE) };
          await updateRun({ suggestions: expanded, diagnostics });
        }
        diagnostics = markCompletedStage({ ...diagnostics, stage: "delegated_packaged", sectionContractValidated: true,
          automaticExpansion: "four_stage_section_development", fourStageSupportingMovements: usedSupportingEvents.size,
          semanticAssessment: flexible ? (developmentIssues.length ? "quality_pending" : finalSemanticAssessment(diagnostics)) : "not_run",
          ...(flexible ? { developmentIssues } : {}) }, "expansion");
        await updateRun({ suggestions: expanded, diagnostics, planning_state: planningState });
        await completeValidatedOutline(expanded, []);
        return;
      }
      if (!modernDelegatedContract) {
        // Historical delegated_v1 runs used Luna for JSON conversion and the
        // mini model for advisory review. Keep those paid artifacts resumable
        // without reinterpreting them under the new narrative contract.
        const creativeOutput = delegatedCreativeOutputBudget(models.creative);
        const developmentOutput = delegatedDevelopmentOutputBudget(models.development);
        const metadataOutput = delegatedLegacyMetadataOutputBudget(models.metadata);
        const creative = await getStage("creative", models.creative, buildHolisticOutlinePrompt(body, models.creative, creativeOutput), creativeOutput);
        const structure = await getStage("development", models.development, buildOutlineStructurePrompt(body, creative.content, developmentOutput), developmentOutput);
        if (isExhaustedDelegatedArtifact(structure.finishReason)) throw new OutlineOutputExhaustedError();
        const packaged = packageHolisticOutline(structure.content, body, structure.finishReason);
        const review = await getStage("metadata", models.metadata, buildOutlineReviewPrompt(body, packaged.suggestions, creative.content), metadataOutput);
        if (isExhaustedDelegatedArtifact(review.finishReason)) throw new OutlineOutputExhaustedError();
        const recovered = recoverDelegatedDevelopmentSections(body, packaged.suggestions, review.content, packaged.diagnostics.missingBeatIndexes);
        const coverage = new Set([...recovered, ...(body.existingSections ?? [])].map((section) => section.storyArcBeatID));
        const missing = body.arcTemplate.beats.flatMap((beat, index) => coverage.has(beat.id) ? [] : [index]);
        if (missing.length > 0) throw Object.assign(new Error("Historical delegated outline remains incomplete after review."), { code: "allocation_budget_constraint" });
        diagnostics = { ...diagnostics, stage: "delegated_packaged", holisticPackaging: packaged.diagnostics,
          delegatedReviewApplied: true, delegatedLegacyContract: true, delegatedFinalCoverage: { missingBeatIndexes: missing, projectedWords: projectedExpectedWords(recovered) } };
        await updateRun({ suggestions: recovered, diagnostics, planning_state: planningState });
        await completeValidatedOutline(recovered, []);
        return;
      }
      const creativeOutput = delegatedCreativeOutputBudget(models.creative);
      const developmentOutput = delegatedDevelopmentOutputBudget(models.development);
      const technicalOutput = delegatedMetadataOutputBudget(models.metadata);
      const creative = await getStage("creative", models.creative, buildHolisticOutlinePrompt(body, models.creative, creativeOutput), creativeOutput);
      const beforeDevelopmentWords = projectedExpectedWords(body.existingSections ?? []);
      const development = await getStage("development", models.development, buildDelegatedDevelopmentPrompt(
        body, creative.content, beforeDevelopmentWords
      ), developmentOutput);
      if (isExhaustedDelegatedArtifact(development.finishReason)) throw new OutlineOutputExhaustedError();
      const technical = await getStage("metadata", models.metadata, buildOutlineStructurePrompt(
        body, creative.content, development.content, technicalOutput
      ), technicalOutput);
      if (isExhaustedDelegatedArtifact(technical.finishReason)) throw new OutlineOutputExhaustedError();
      let packaged = packageHolisticOutline(technical.content, body, technical.finishReason);
      const initialPackaged = packaged;
      latestProviderCandidate = latestValidSuggestions = packaged.suggestions;
      await updateRun({ suggestions: packaged.suggestions, diagnostics: { ...diagnostics, holisticPackaging: packaged.diagnostics } });

      // A short or incomplete technical package is recoverable. Ask Luna only
      // for the exact deficit, then run the already-designated technical model
      // again to package the additive development. Do not buy this path when
      // the first package already satisfies the format.
      const initialWords = packaged.diagnostics.projectedWords;
      const novel = requestedStoryMaterialFormat(body) === "novel";
      const needsTargetedDevelopment = delegatedNeedsTargetedDevelopment(
        body, initialWords, packaged.diagnostics.missingBeatIndexes
      );
      let recovery: Artifact | undefined;
      if (needsTargetedDevelopment) {
        const deficit = novel ? Math.max(0, NOVEL_PREFERRED_MIN_WORDS - initialWords) : 0;
        recovery = await getStage("development_recovery", models.development, buildDelegatedDevelopmentPrompt(
          body, creative.content + "\n\nDEVELOPED TREATMENT:\n" + development.content, initialWords, deficit, packaged.diagnostics.missingBeatIndexes
        ), developmentOutput);
        if (isExhaustedDelegatedArtifact(recovery.finishReason)) throw new OutlineOutputExhaustedError();
        const repackaged = await getStage("technical_recovery", models.metadata, buildOutlineStructurePrompt(
          body, creative.content, development.content + "\n\nTARGETED DEVELOPMENT:\n" + recovery.content, technicalOutput
        ), technicalOutput);
        if (isExhaustedDelegatedArtifact(repackaged.finishReason)) throw new OutlineOutputExhaustedError();
        const repackagedResult = packageHolisticOutline(repackaged.content, body, repackaged.finishReason);
        const reconciled = mergeDelegatedRecoveryPackage(initialPackaged.suggestions, repackagedResult.suggestions);
        if (reconciled.missingInitialSectionIDs.length > 0) {
          throw Object.assign(new Error("Targeted technical packaging omitted paid creative sections; retained checkpoint requires recovery."), { code: "allocation_budget_constraint" });
        }
        packaged = { ...repackagedResult, suggestions: reconciled.suggestions, diagnostics: {
          ...repackagedResult.diagnostics, projectedWords: projectedExpectedWords(reconciled.suggestions) + projectedExpectedWords(body.existingSections ?? []),
        } };
        latestProviderCandidate = latestValidSuggestions = packaged.suggestions;
      }
      const developed = packaged.suggestions;
      latestProviderCandidate = latestValidSuggestions = developed;
      const finalCoverage = new Set([...developed, ...(body.existingSections ?? [])].map((section) => section.storyArcBeatID));
      const finalMissingBeatIndexes = body.arcTemplate.beats.flatMap((beat, index) => finalCoverage.has(beat.id) ? [] : [index]);
      const finalWords = projectedExpectedWords(developed) + projectedExpectedWords(body.existingSections ?? []);
      diagnostics = { ...diagnostics, delegatedDevelopmentCount: recovery ? 1 : 0,
        delegatedDevelopmentFinishReason: development.finishReason ?? null,
        delegatedTechnicalFinishReason: technical.finishReason ?? null,
        delegatedRecoveredBeatCount: Math.max(0, developed.length - initialPackaged.suggestions.length),
        delegatedTargetedDevelopment: needsTargetedDevelopment,
        delegatedProjectedWords: { beforeDevelopment: beforeDevelopmentWords, afterDevelopment: initialWords, final: finalWords },
        delegatedSectionsAdded: Math.max(0, developed.length - initialPackaged.suggestions.length),
        delegatedRequirementCorrections: packaged.suggestions.reduce((n, section) => n + (section.recipeRequirementIDs?.length ?? 0), 0),
        delegatedFinalCoverage: { missingBeatIndexes: finalMissingBeatIndexes, projectedWords: finalWords,
          novelDeficitWords: novel ? Math.max(0, NOVEL_PREFERRED_MIN_WORDS - finalWords) : 0 },
        holisticPackaging: packaged.diagnostics };
      await updateRun({ suggestions: developed, diagnostics });
      if (finalMissingBeatIndexes.length > 0 || (novel && finalWords < NOVEL_PREFERRED_MIN_WORDS)) {
        throw Object.assign(new Error("Structured outline remains incomplete after targeted development; paid artifacts were retained for recovery."), { code: "allocation_budget_constraint" });
      }
      if (!developed.length && !(body.existingSections ?? []).length) throw new Error("No complete outline sections could be recovered from the paid artifacts.");
      const suggestions = developed;
      latestProviderCandidate = latestValidSuggestions = suggestions;
      diagnostics = { ...diagnostics, stage: "delegated_packaged", sectionContractValidated: true,
        dramaticDistinctnessIssues: findDramaticDistinctnessIssues(suggestions),
        storyArcFunctionIssues: validateRequiredStoryArcFunctions(suggestions, body.arcTemplate),
        semanticAssessment: "not_run", delegatedTechnicalApplied: true, delegatedTargetedDevelopmentApplied: !!recovery };
      await updateRun({ suggestions, diagnostics, planning_state: planningState });
      await completeValidatedOutline(suggestions, []);
      return;
    }
    if (planningState.generationMode === HOLISTIC_OUTLINE_MODE) {
      const material = repairStoryMaterialFromRecipe(body.recipe, provenance, requestedStoryMaterialFormat(body));
      diagnostics = { ...diagnostics, generationMode: HOLISTIC_OUTLINE_MODE, sourceRecipeHash: provenance.sourceRecipeHash,
        sourceRecipeVersion: provenance.sourceRecipeVersion, recipeObligations, automaticExpansion: "disabled" };
      await updateRun({ story_material: material, diagnostics });
      await persistPlanningProvenance(db, body, runId, material, provenance);
      const prompt = buildHolisticOutlinePrompt(body, model);
      type HolisticArtifact = { content: string; finishReason?: string; attemptKey: string; hash: string };
      let artifact = planningState.holisticArtifact as HolisticArtifact | undefined;
      if (artifact) {
        if (typeof artifact.content !== "string" || typeof artifact.attemptKey !== "string" ||
          artifact.hash !== await sha256Hex(artifact.content) ||
          !await holisticCheckpointSettled(db, userId, runId, artifact.attemptKey)) {
          throw Object.assign(new Error("Saved holistic outline billing or artifact verification is unresolved; no new generation was dispatched."), { code: "provider_error" });
        }
        diagnostics = { ...diagnostics, holisticArtifactReused: true };
      } else {
        // A settled charge without its corresponding artifact is not permission
        // to purchase another outline. The existing billing idempotency key
        // also fences an interrupted in-flight provider dispatch.
        if (Number(claimedRun.credit_cost_charged ?? 0) > 0) {
          throw Object.assign(new Error("Paid holistic outline artifact is unavailable; no duplicate generation was dispatched."), { code: "provider_error" });
        }
        planningState = { ...planningState, phase: "holistic_generation", nextAction: "outline-suggestions" };
        await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, stage: "holistic_generation" } });
        const result = await billableCall(prompt.system, prompt.user, outlineOutputTokenBudget(model),
          undefined, "outline-suggestions-holistic", undefined, model, "outline-suggestions-holistic",
          async (content, providerResult, context) => {
            artifact = { content, finishReason: providerResult.finishReason, attemptKey: context.attemptKey,
              hash: await sha256Hex(content) };
            planningState = { ...planningState, phase: "holistic_response_received", nextAction: "outline-suggestions", holisticArtifact: artifact };
            diagnostics = { ...diagnostics, stage: "holistic_response_received" };
            await updateRun({ planning_state: planningState, diagnostics });
          });
        if (!result.content?.trim()) throw new Error("Holistic outline returned no durable narrative artifact.");
        // Read the durable checkpoint, not a transformed or uncheckpointed
        // response returned by a provider adapter or billing replay.
        artifact = planningState.holisticArtifact as HolisticArtifact | undefined;
      }
      if (!artifact) throw new Error("Holistic outline response was not checkpointed.");
      const packaged = packageHolisticOutline(artifact.content, body, artifact.finishReason);
      latestProviderCandidate = packaged.suggestions;
      latestValidSuggestions = packaged.suggestions;
      diagnostics = markCompletedStage({ ...diagnostics, stage: "holistic_packaged",
        holisticPackaging: packaged.diagnostics, sectionContractValidated: packaged.suggestions.length > 0,
        dramaticDistinctnessIssues: findDramaticDistinctnessIssues(packaged.suggestions),
        storyArcFunctionIssues: validateRequiredStoryArcFunctions(packaged.suggestions, body.arcTemplate),
        semanticAssessment: "not_run", automaticExpansion: "disabled" }, "outline");
      planningState = { ...planningState, phase: "holistic_packaged", nextAction: "outline-suggestions" };
      await updateRun({ suggestions: packaged.suggestions, planning_state: planningState, diagnostics });
      if (!packaged.suggestions.length && !(body.existingSections ?? []).length) {
        if (packaged.diagnostics.outputExhausted) throw new OutlineOutputExhaustedError();
        throw new Error("Holistic outline contained no complete section records; raw artifact retained.");
      }
      // Never present an unfinished provider response as a finished book.
      // Existing paid-draft review keeps every valid section available without
      // an automatic second purchase. Literary/length shortfalls retain the
      // existing internal-QA policy and never trigger padding or repair.
      if (packaged.diagnostics.outputExhausted && packaged.diagnostics.missingBeatIndexes.length > 0) {
        throw new OutlineOutputExhaustedError();
      }
      await completeValidatedOutline(packaged.suggestions, []);
      return;
    }

    // Integrated path: first persist one paid human-readable creative response
    // as the authoritative narrative artifact, then extract it into the
    // technical blueprint and deterministically package that result. No
    // legacy enrichment, causal-architecture, allocation, repair, or
    // expansion call is allowed.
    if (body.planningPath === INTEGRATED_BLUEPRINT_PATH) {
      const integratedTarget = requestedStoryMaterialFormat(body) === "novel"
        ? NOVEL_PREFERRED_MIN_WORDS
        : integratedTargetWords(requestedStoryMaterialFormat(body));
      const integrated = integratedBlueprintPrompt({
        recipe: body.recipe,
        arc: body.arcTemplate,
        requestedFormat: requestedStoryMaterialFormat(body),
        targetWords: integratedTarget,
        existingSections: body.existingSections ?? [],
        authorInstructions: body.hint,
        permittedRecipeRequirementIDs: deriveRecipeObligations(body.recipe as any).map((obligation) => obligation.id),
      });
      const persistedIntegratedState = planningState.path === INTEGRATED_BLUEPRINT_PATH &&
        typeof planningState.phase === "string" &&
        planningState.phase !== "start";
      // Recovery owns the next action. Only a brand-new integrated run gets
      // the initial creative state; a worker must never reset an incomplete,
      // checkpointed, or extraction state back to creative_pending.
      planningState = persistedIntegratedState
        ? { ...planningState, path: INTEGRATED_BLUEPRINT_PATH }
        : { ...planningState, path: INTEGRATED_BLUEPRINT_PATH, phase: "creative_pending", nextAction: "integrated-creative" };
      diagnostics = {
        ...diagnostics,
        stage: persistedIntegratedState ? String(planningState.phase) : "integrated_creative_pending",
        planningPath: INTEGRATED_BLUEPRINT_PATH,
        integratedStageModels: {
          creative: model.provider_model,
          extraction: extractionModel!.provider_model,
        },
      };
      const checkpointedBlueprint = claimedRun.story_blueprint
        ? parseStoryBlueprint(claimedRun.story_blueprint)
        : null;
      let resolvedBlueprint: StoryBlueprint;
      if (checkpointedBlueprint) {
        resolvedBlueprint = checkpointedBlueprint;
      } else {
        const rawContent = typeof claimedRun.story_blueprint_raw_response === "string"
          ? claimedRun.story_blueprint_raw_response
          : null;
        let creativeContent = rawContent;
        const creativeAttemptCount = Number(planningState.creativeAttemptCount ?? 0);
        const persistedArtifact = planningState.creativeArtifact as CreativeArtifactCheckpoint | undefined;
        // The artifact checkpoint, not text presence or the transient worker
        // phase, is authoritative. Older rows with only raw text are treated
        // as unfinished and must pass through continuation recovery before
        // technical extraction.
        const artifactState: CreativeArtifactCheckpoint = persistedArtifact ?? {
          state: creativeContent?.trim() ? "incomplete" : "none",
          artifactHash: null,
          continuationOrdinal: 0,
          providerAttemptKey: null,
        };
        if (artifactState.state === "complete") {
          const hashMatches = Boolean(creativeContent?.trim()) &&
            Boolean(artifactState.artifactHash) &&
            await sha256Hex(creativeContent!) === artifactState.artifactHash;
          if (!hashMatches) {
            throw new Error("creative artifact completion checkpoint is invalid; refusing technical extraction");
          }
        }
        const creativeNeedsContinuation = artifactState.state === "incomplete" &&
          Boolean(creativeContent?.trim());
        if (creativeNeedsContinuation) {
          if (creativeAttemptCount >= MAX_INTEGRATED_CREATIVE_ATTEMPTS) {
            throw new Error("integrated creative outline remained incomplete after bounded continuation");
          }
          const continuation = integratedBlueprintContinuationPrompt({
            creativeOutline: creativeContent!,
            recipe: body.recipe,
            arc: body.arcTemplate,
            requestedFormat: requestedStoryMaterialFormat(body),
            targetWords: integratedTarget,
          });
          planningState = {
            ...planningState,
            phase: "creative_in_progress",
            nextAction: "integrated-creative-continuation",
            creativeAttemptCount: creativeAttemptCount + 1,
            creativeArtifact: { ...artifactState, state: "incomplete", continuationOrdinal: artifactState.continuationOrdinal + 1 },
          };
          diagnostics = {
            ...diagnostics,
            stage: "integrated_creative_continuation_in_progress",
            integratedCreativeResponse: {
              state: "creative_continuation_dispatched",
              attempt: creativeAttemptCount + 1,
              maxAttempts: MAX_INTEGRATED_CREATIVE_ATTEMPTS,
            },
          };
          await updateRun({ planning_state: planningState, diagnostics });
          creativeCheckpointPrefix = creativeContent!;
          const continuationResult = await billableCall(
            continuation.system,
            continuation.user,
            OUTLINE_OUTPUT_TOKEN_BUDGET,
            undefined,
            "integrated-blueprint-creative",
            undefined,
            model,
            `integrated-blueprint-creative-continuation-${creativeAttemptCount + 1}`,
          );
          creativeCheckpointPrefix = null;
          creativeContent = appendCreativeContinuation(creativeContent, continuationResult.content);
          if (!isCompleteProviderResponse(continuationResult.finishReason)) {
            planningState = {
              ...planningState,
              phase: "creative_response_incomplete",
              nextAction: "integrated-creative-continuation",
              creativeArtifact: {
                ...artifactState,
                state: "incomplete",
                artifactHash: await sha256Hex(creativeContent),
                providerAttemptKey: continuationResult.attemptKey ?? null,
              },
            };
            await updateRun({ planning_state: planningState });
            throw new SuggestionWorkerYield();
          }
          planningState = {
            ...planningState,
            phase: "creative_response_received",
            nextAction: "integrated-blueprint-extraction",
            creativeArtifact: {
              ...artifactState,
              state: "complete",
              artifactHash: await sha256Hex(creativeContent),
              providerAttemptKey: continuationResult.attemptKey ?? null,
            },
          };
          diagnostics = { ...diagnostics, stage: "integrated_creative_response_received" };
          await updateRun({ story_blueprint_raw_response: creativeContent, planning_state: planningState, diagnostics });
          throw new SuggestionWorkerYield();
        }
        if (creativeContent === null || !creativeContent.trim()) {
          if (creativeAttemptCount >= MAX_INTEGRATED_CREATIVE_ATTEMPTS) {
            throw new Error("integrated creative outline remained unusable after bounded retries");
          }
          planningState = {
            ...planningState,
            phase: "creative_in_progress",
            nextAction: "integrated-creative",
            creativeAttemptCount: creativeAttemptCount + 1,
          };
          diagnostics = {
            ...diagnostics,
            stage: "integrated_creative_in_progress",
            integratedCreativeResponse: {
              state: "creative_generation_dispatched",
              attempt: creativeAttemptCount + 1,
              maxAttempts: MAX_INTEGRATED_CREATIVE_ATTEMPTS,
            },
          };
          await updateRun({ planning_state: planningState, diagnostics });
          const raw = await billableCall(
            integrated.system,
            integrated.user,
            OUTLINE_OUTPUT_TOKEN_BUDGET,
            undefined,
            "integrated-blueprint-creative",
            undefined,
            model,
            "integrated-blueprint-creative-initial",
          );
          creativeContent = raw.content;
          // Keep the one-provider-dispatch-per-worker-slice invariant. The
          // raw creative artifact is already durable from beforeSettlement;
          // extraction resumes from that checkpoint without another creative
          // call.
          if (isCompleteProviderResponse(raw.finishReason)) {
            planningState = { ...planningState, phase: "creative_response_received", nextAction: "integrated-blueprint-extraction" };
            diagnostics = { ...diagnostics, stage: "integrated_creative_response_received" };
            await updateRun({ planning_state: planningState, diagnostics });
          }
          throw new SuggestionWorkerYield();
        }
        if (!creativeContent.trim()) throw new Error("integrated creative outline was empty");
        // Technical routing is based on the serialized request shape and
        // source coverage. Each worker slice performs at most one extraction
        // dispatch; bounded work checkpoints independently so a failed batch
        // never regenerates the creative artifact.
        const forceBoundedExtraction = planningState.extractionRecoveryStrategy === "bounded_source_batches";
        const workload = assessIntegratedExtractionWorkload({
          creativeOutline: creativeContent,
          recipe: body.recipe,
          arc: body.arcTemplate,
          requestedFormat: requestedStoryMaterialFormat(body),
          targetWords: integratedTarget,
          extractionModel: extractionModel!,
          previousRecovery: forceBoundedExtraction,
        });
        const useBoundedExtraction = forceBoundedExtraction || workload.bounded;
        diagnostics = {
          ...diagnostics,
          extractionRouting: {
            strategy: useBoundedExtraction ? "bounded_source_batches" : "single_pass",
            ...workload,
          },
        };
        await updateRun({ diagnostics });
        if (useBoundedExtraction) {
          const sourceHash = await sha256Hex(creativeContent);
          let bounded = planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined;
          if (bounded && !(await validateBoundedExtractionCheckpoint(bounded, creativeContent))) {
            // Repair only invalid technical units. The authoritative
            // creative artifact, valid batches, and their provider attempt
            // identities remain durable across the upgrade/recovery.
            const repairedSegments = await Promise.all(segmentCreativeOutline(creativeContent, 12_000).map(async (segment) => ({
              ...segment,
              sourceHash,
              segmentHash: await sha256Hex(segment.text),
            })));
            bounded = await repairBoundedExtractionCheckpoint(bounded, creativeContent, sourceHash, repairedSegments);
            planningState = { ...planningState, boundedExtraction: bounded, phase: "extraction_pending", nextAction: "integrated-blueprint-extraction-global" };
            await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, stage: "integrated_extraction_checkpoint_invalid_rebuilt" } });
          }
          if (!bounded || bounded.sourceHash !== sourceHash) {
            const sourceSegments = await Promise.all(segmentCreativeOutline(creativeContent, 12_000).map(async (segment) => ({
              ...segment,
              sourceHash,
              segmentHash: await sha256Hex(segment.text),
            })));
            bounded = {
              sourceHash,
              schemaVersion: "integrated-bounded-extraction-v2",
              hashVersion: "canonical-json-v1",
              segments: sourceSegments,
              batches: sourceSegments.map((segment) => ({
                id: `${sourceHash}:${segment.id}`,
                segmentIDs: [segment.id],
                ordinal: segment.ordinal,
                status: "pending" as const,
              })),
            };
            planningState = { ...planningState, phase: "extraction_pending", nextAction: "integrated-blueprint-extraction-global", boundedExtraction: bounded };
            diagnostics = {
              ...diagnostics,
              stage: "integrated_extraction_pending",
              extractionStrategy: "bounded_source_batches",
              extractionSourceHash: sourceHash,
              extractionSourceSegmentCount: sourceSegments.length,
              extractionBatchCount: bounded.batches.length,
            };
            await updateRun({ planning_state: planningState, diagnostics });
          }
          const segmentByID = new Map(bounded.segments.map((segment) => [segment.id, segment]));
          if (!bounded.global && !bounded.globalSkipped) {
            if (bounded.globalAttemptKey && await isSettledProviderAttempt(db, bounded.globalAttemptKey)) {
              diagnostics = { ...diagnostics, stage: "integrated_extraction_global_attempt_reconciled_before_redispatch", reconciledAttemptKey: bounded.globalAttemptKey };
              await updateRun({ diagnostics });
            }
            // Global extraction receives deterministic excerpts as a
            // supplemental reconciliation pass. It is never authoritative
            // for source-local facts: every section batch receives its full
            // source text and can return all narrative information categories.
            const globalText = bounded.segments.map((segment) => {
              const excerptLimit = 2_000;
              const excerpt = segment.text.length <= excerptLimit
                ? segment.text
                : `${segment.text.slice(0, excerptLimit / 2)}\n[…source range excerpt…]\n${segment.text.slice(-excerptLimit / 2)}`;
              return `[${segment.id}]\n${excerpt}`;
            }).join("\n\n");
            const globalPrompt = integratedBlueprintBoundedExtractionPrompt({
              mode: "global",
              sourceText: globalText,
              sourceSegments: bounded.segments.map(({ id, ordinal, startOffset, endOffset }) => ({ id, ordinal, startOffset, endOffset })),
              recipe: body.recipe,
              arc: body.arcTemplate,
              requestedFormat: requestedStoryMaterialFormat(body),
              targetWords: integratedTarget,
            });
            activeBoundedExtraction = { mode: "global" };
            planningState = {
              ...planningState,
              phase: "extraction_global_in_progress",
              nextAction: "integrated-blueprint-extraction-global",
              boundedExtraction: { ...bounded, globalAttemptCount: Number(bounded.globalAttemptCount ?? 0) + 1 },
            };
            bounded = planningState.boundedExtraction as BoundedExtractionCheckpoint;
            await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, stage: "integrated_extraction_global_in_progress" } });
            await billableCall(
              globalPrompt.system,
              globalPrompt.user,
              OUTLINE_OUTPUT_TOKEN_BUDGET,
              { type: "json_schema", json_schema: { name: "story_blueprint_global", strict: true, schema: BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT } },
              "integrated-blueprint-extraction-global",
              (content, finishReason) => { parseOutlineJSON(content, finishReason); },
              extractionModel!,
              "integrated-blueprint-extraction-global",
            );
            activeBoundedExtraction = null;
            throw new SuggestionWorkerYield();
          }
          const pendingBatch = bounded.batches.find((batch) => batch.status !== "completed");
          if (pendingBatch) {
            if (pendingBatch.attemptKey && await isSettledProviderAttempt(db, pendingBatch.attemptKey)) {
              diagnostics = { ...diagnostics, stage: "integrated_extraction_attempt_reconciled_before_redispatch", extractionBatchID: pendingBatch.id, reconciledAttemptKey: pendingBatch.attemptKey };
              await updateRun({ diagnostics });
            }
            const batchSegments = pendingBatch.segmentIDs.map((id) => segmentByID.get(id)).filter(Boolean) as BoundedExtractionCheckpoint["segments"];
            const batchPrompt = integratedBlueprintBoundedExtractionPrompt({
              mode: "sections",
              sourceText: batchSegments.map((segment) => `[${segment.id}]\n${segment.text}`).join("\n\n"),
              sourceSegments: batchSegments.map(({ id, ordinal, startOffset, endOffset }) => ({ id, ordinal, startOffset, endOffset })),
              recipe: body.recipe,
              arc: body.arcTemplate,
              requestedFormat: requestedStoryMaterialFormat(body),
              targetWords: integratedTarget,
              globalContext: bounded.global,
            });
            const estimatedBatchTokens = estimateTokensFromMessages([
              { content: batchPrompt.system },
              { content: batchPrompt.user },
            ]);
            if (inputTokenLimitDetails(estimatedBatchTokens)) {
              if (batchSegments.length !== 1 || batchSegments[0].endOffset - batchSegments[0].startOffset <= 1_000 || !await subdivideExtractionBatch(pendingBatch.id, `input_token_limit:${estimatedBatchTokens}`)) {
                throw new Error("integrated extraction request exceeds the provider context budget at the minimum technical subdivision");
              }
              throw new SuggestionWorkerYield();
            }
            activeBoundedExtraction = { mode: "sections", batchID: pendingBatch.id };
            planningState = {
              ...planningState,
              phase: "extraction_batch_in_progress",
              nextAction: "integrated-blueprint-extraction-batch",
              boundedExtraction: {
                ...bounded,
                batches: bounded.batches.map((batch) => batch.id === pendingBatch.id
                  ? { ...batch, attemptCount: Number(batch.attemptCount ?? 0) + 1 }
                  : batch),
              },
            };
            bounded = planningState.boundedExtraction as BoundedExtractionCheckpoint;
            await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, stage: "integrated_extraction_batch_in_progress", extractionBatchID: pendingBatch.id, extractionBatchOrdinal: pendingBatch.ordinal } });
            await billableCall(
              batchPrompt.system,
              batchPrompt.user,
              OUTLINE_OUTPUT_TOKEN_BUDGET,
              { type: "json_schema", json_schema: { name: "story_blueprint_sections", strict: true, schema: BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT } },
              `integrated-blueprint-extraction-batch-${pendingBatch.ordinal}`,
              (content, finishReason) => { parseOutlineJSON(content, finishReason); },
              extractionModel!,
              pendingBatch.id,
            );
            activeBoundedExtraction = null;
            throw new SuggestionWorkerYield();
          }
          const merged = mergeBoundedExtractionParts(
            bounded.global,
            bounded.batches.map((batch) => ({
              segment: segmentByID.get(batch.segmentIDs[0])!,
              value: batch.output!,
            })),
          );
          resolvedBlueprint = parseStoryBlueprint(merged);
          planningState = { ...planningState, phase: "extraction_completed", nextAction: "package-blueprint" };
          await updateRun({ story_blueprint: resolvedBlueprint, planning_state: planningState, diagnostics: { ...diagnostics, stage: "integrated_extraction_merged", extractionBatchCount: bounded.batches.length } });
        } else {
        const extraction = integratedBlueprintExtractionPrompt({
          creativeOutline: creativeContent,
          recipe: body.recipe,
          arc: body.arcTemplate,
          requestedFormat: requestedStoryMaterialFormat(body),
          targetWords: integratedTarget,
        });
        const extractionAttemptCount = Number(planningState.extractionAttemptCount ?? 0);
        planningState = {
          ...planningState,
          phase: "extraction_in_progress",
          nextAction: "integrated-blueprint-extraction",
          extractionAttemptCount: extractionAttemptCount + 1,
        };
        diagnostics = {
          ...diagnostics,
          stage: "integrated_extraction_in_progress",
          extractionModel: extractionModel!.provider_model,
        };
        await updateRun({ planning_state: planningState, diagnostics });
        const extracted = await billableCall(
          extraction.system,
          extraction.user,
          OUTLINE_OUTPUT_TOKEN_BUDGET,
          { type: "json_schema", json_schema: { name: "story_blueprint", strict: true, schema: BLUEPRINT_OUTPUT_CONTRACT } },
          "integrated-blueprint-extraction",
          (content, finishReason) => parseStoryBlueprint(parseOutlineJSON(content, finishReason)),
          extractionModel!,
          "integrated-blueprint-extraction-single",
        );
        resolvedBlueprint = parseStoryBlueprint(parseOutlineJSON(extracted.content, extracted.finishReason));
        }
      }
      // This is the paid-stage checkpoint. If packaging or completion fails,
      // recovery can reuse this exact blueprint without another provider call.
      planningState = { ...planningState, phase: "creative_checkpointed", nextAction: "package-blueprint" };
      const authoredCharacterCoverage = assessAuthoredCharacterCoverage(body.recipe, resolvedBlueprint);
      const duplicateNarrativeSignals = assertDistinctBlueprintNarrative(resolvedBlueprint.sections);
      diagnostics = { ...diagnostics, stage: "integrated_creative_checkpointed", blueprintSectionCount: resolvedBlueprint.sections.length, blueprintCharacterCount: resolvedBlueprint.characters.length, authoredCharacterCoverage, duplicateNarrativeSignals, normalizationDiagnostics: resolvedBlueprint.normalizationDiagnostics ?? [], creativeCallReused: checkpointedBlueprint !== null, providerCallCount: workerSlice.dispatchCount };
      if (authoredCharacterCoverage.missing.length > 0) {
        diagnostics = {
          ...diagnostics,
          authoredCharacterCoverageAssessment: "needs_review",
          authoredCharacterCoverageMissing: authoredCharacterCoverage.missing,
        };
      }
      if (!checkpointedBlueprint) await updateRun({ story_blueprint: resolvedBlueprint, planning_state: planningState, diagnostics });
      const validRecipeRequirementIDs = new Set(deriveRecipeObligations(body.recipe as any).map((obligation) => obligation.id));
      const packagingBlueprint: StoryBlueprint = {
        ...resolvedBlueprint,
        sections: resolvedBlueprint.sections.map((section) => {
          const retained = section.recipeRequirementIDs.filter((requirementID) => validRecipeRequirementIDs.has(requirementID));
          const dropped = section.recipeRequirementIDs.filter((requirementID) => !validRecipeRequirementIDs.has(requirementID));
          if (dropped.length > 0) {
            diagnostics = {
              ...diagnostics,
              metadataNormalization: [
                ...((diagnostics.metadataNormalization as string[] | undefined) ?? []),
                `dropped unknown recipe requirement IDs from ${section.id}: ${dropped.join(", ")}`,
              ],
            };
          }
          return { ...section, recipeRequirementIDs: retained };
        }),
      };
      const packagingDiagnostics: BlueprintPackagingDiagnostics = {};
      const packaged = packageBlueprint(packagingBlueprint, body.arcTemplate.beats, integratedTarget, body.existingSections ?? [], packagingDiagnostics);
      diagnostics = { ...diagnostics, packagingDiagnostics };
      if ((packagingDiagnostics.unresolvedArcBeatIDs?.length ?? 0) > 0) {
        throw new Error(`integrated blueprint contains unresolved Story Arc beat IDs: ${packagingDiagnostics.unresolvedArcBeatIDs!.map((item) => `${item.sectionID}:${item.arcBeatID}`).join(", ")}`);
      }
      const suggestions: Suggestion[] = packaged.map((section) => ({
        ...section,
        storyArcBeatID: section.storyArcBeatID as string,
        blueprintSectionID: section.blueprintSectionID,
        dramaticFunction: section.dramaticFunction as DramaticFunction,
        plannedWordRange: section.plannedWordRange,
      }));
      if (requestedStoryMaterialFormat(body) === "novel") {
        const scale = evaluateNovelScale(suggestions, body.existingSections ?? []);
        if (!scale.meetsMinimum) {
          diagnostics = {
            ...diagnostics,
            novelScaleAssessment: "preferred_target_shortfall",
            novelScaleShortfallWords: Math.max(0, NOVEL_PREFERRED_MIN_WORDS - scale.projectedWords),
          };
        }
      }
      planningState = { ...planningState, phase: "packaged", nextAction: "complete" };
      await updateRun({ suggestions, planning_state: planningState, diagnostics: { ...diagnostics, stage: "integrated_packaged", packagedSectionCount: suggestions.length, projectedWords: packaged.reduce((total, section) => total + section.plannedWordRange.targetWords, 0), targetWords: integratedTarget } });
      await completeValidatedOutline(suggestions, []);
      return;
    }

    const postValidatedOutline = async (
      initialSuggestions: Suggestion[],
      initialWarnings: string[],
    ) => {
      assertDistinctOutlineTitles(initialSuggestions);
      latestValidSuggestions = initialSuggestions;
      const scale = evaluateNovelScale(initialSuggestions, body.existingSections ?? []);
      if (requestedStoryMaterialFormat(body) === "novel" && scale.exceedsMaximum) {
        throw new NovelScalePlanningError(
          "failed_over_target",
          `Novel outline exceeds the ${NOVEL_ACCEPTED_MAX_WORDS.toLocaleString()}-word accepted ceiling.`,
        );
      }
      planningState = { ...planningState, phase: "outline_complete", nextAction: "completed" };
      diagnostics = markCompletedStage({
        ...diagnostics,
        stage: "outline_complete",
        automaticExpansion: "disabled",
      }, "outline");
      diagnostics = markMeaningfulProgress(
        diagnostics,
        `validated_suggestions_persisted:${stableJSONStringify(initialSuggestions)}`,
      );
      await updateRun({ suggestions: initialSuggestions, planning_state: planningState, diagnostics });
      await completeValidatedOutline(initialSuggestions, initialWarnings);
    };

    if (!body.storyMaterialEnrichment && claimedRun.story_material) {
      body = {
        ...body,
        storyMaterialEnrichment: normalizeProviderStoryMaterialItemIDs(
          downgradeUnverifiedProviderRecipeReferences(claimedRun.story_material, body.recipe),
        ) as StoryMaterialEnrichment,
      };
    }
    // Resume from this run's persisted authored premise decomposition.
    if (body.storyMaterialEnrichment?.premiseComponents) {
      recipeObligations = deriveRecipeObligations(body.recipe as unknown as Record<string, unknown>, body.storyMaterialEnrichment.premiseComponents);
    }
    const persistedSemanticSuggestions = Array.isArray(claimedRun.suggestions)
      ? claimedRun.suggestions as Suggestion[]
      : [];
    const recordSemanticWarning = (message: string) => {
      const previous = Array.isArray(diagnostics.semanticWarnings) ? diagnostics.semanticWarnings as string[] : [];
      diagnostics = { ...diagnostics, semanticWarnings: [...previous, message] };
    };
    const continueAfterSemanticVerification = async (suggestions: Suggestion[], completionWarnings: string[] = []) => {
      const requiredStoryArcIssues = validateRequiredStoryArcFunctions(suggestions, body.arcTemplate);
      // Report missing declared dramatic functions internally, but never
      // rewrite one section in isolation: that can retroactively resolve a
      // conflict that later paid sections still need to finish.
      if (requiredStoryArcIssues.length > 0) {
        diagnostics = {
          ...diagnostics,
          storyArcFunctionIssues: requiredStoryArcIssues,
          storyArcRewriteSkipped: true,
        };
      }
      await postValidatedOutline(suggestions, completionWarnings);
    };
    // Semantic verification is intentionally no longer a provider stage in the
    // outline flow. Structural validation and deterministic completion checks
    // remain enforced below; older checkpoints resume without another call.
    if (planningState.nextAction === "semantic-verification") {
      planningState = { ...planningState, phase: "semantic_completion", nextAction: "semantic-completion" };
      diagnostics = { ...diagnostics, stage: "semantic_verification_skipped" };
      await updateRun({ suggestions: persistedSemanticSuggestions, planning_state: planningState, diagnostics });
      await continueAfterSemanticVerification(persistedSemanticSuggestions);
      return;
    }
    // Compatibility only: an old paid run may already be checkpointed in
    // semantic-repair or semantic-reverification. Retire both dispatches:
    // restore its saved original narrative and its original verification,
    // rather than calling another model to rewrite or rejudge the story.
    if (planningState.nextAction === "semantic-repair" ||
        planningState.nextAction === "semantic-reverification") {
      const original = Array.isArray(planningState.semanticRepairOriginalSuggestions)
        ? planningState.semanticRepairOriginalSuggestions as Suggestion[]
        : persistedSemanticSuggestions;
      const previousVerification = diagnostics.semanticRepairOriginalVerification ??
        diagnostics.semanticVerification;
      const unsatisfied = previousVerification &&
        typeof previousVerification === "object" &&
        Array.isArray((previousVerification as SemanticVerificationResult).unsatisfied)
        ? (previousVerification as SemanticVerificationResult).unsatisfied.length
        : null;
      const notice = unsatisfied === null
        ? "Retired semantic-repair checkpoint resumed with the original paid outline; existing verification was unavailable."
        : `Retired semantic-repair checkpoint resumed with the original paid outline (${unsatisfied} semantic finding(s)); no further narrative rewrite.`;
      planningState = { ...planningState, phase: "semantic_completion", nextAction: "semantic-completion" };
      diagnostics = {
        ...diagnostics,
        ...(previousVerification ? { semanticVerification: previousVerification } : {}),
        automaticNarrativeRepair: "disabled",
        semanticAssessment: unsatisfied === null ? "unavailable" : unsatisfied > 0 ? "needs_review" : "passed",
        semanticUnresolvedCount: unsatisfied,
        legacySemanticRepairCheckpointRecovered: true,
      };
      recordSemanticWarning(notice);
      await updateRun({ suggestions: original, planning_state: planningState, diagnostics });
      await continueAfterSemanticVerification(original);
      return;
    }
    // Runs checkpointed by the old worker must remain recoverable without
    // a new provider call, including if the prior worker already saved a
    // paid narrative. Complete from exactly that saved section sequence.
    if (planningState.nextAction === "story-arc-repair" ||
        planningState.nextAction === "story-arc-repair-completion" ||
        planningState.nextAction === "semantic-completion") {
      await continueAfterSemanticVerification(persistedSemanticSuggestions);
      return;
    }
    if (planningState.nextAction === "obligation-repair") {
      // Old checkpoints still resume their already-paid first-pass outline,
      // but no longer trigger an additional creative rewrite. The existing
      // preserve the already-paid outline without dispatching another call.
      diagnostics = {
        ...diagnostics,
        automaticNarrativeRepair: "disabled",
        legacyObligationRepairCheckpointRecovered: true,
      };
      await updateRun({ suggestions: persistedSemanticSuggestions, diagnostics });
      await continueAfterSemanticVerification(persistedSemanticSuggestions);
      return;
    }
    const resume = expansionResumeState(claimedRun);
    if (requestedStoryMaterialFormat(body) === "novel" && resume) {
      // Retire old expansion checkpoints without a further paid creative call;
      // retain the already validated saved outline and its billing history.
      diagnostics = markCompletedStage({
        ...diagnostics,
        stage: "legacy_expansion_retired",
        automaticExpansion: "disabled",
        legacyExpansionCheckpointRetired: true,
      }, "outline");
      await updateRun({ suggestions: resume.suggestions, diagnostics });
      await continueAfterSemanticVerification(resume.suggestions);
      return;
    }
    let storyMaterial: StoryMaterialEnrichment | null = null;
    let enrichmentDiagnostics: Record<string, unknown> = { enrichmentModel: model.id, sourceRecipeHash: provenance.sourceRecipeHash, sourceRecipeVersion: provenance.sourceRecipeVersion, sourcePromptPackID: provenance.sourcePromptPackID };
    if (body.storyMaterialEnrichment) {
      try {
        // A saved paid package should not be discarded for stale premise
        // quote bookkeeping; make that repair deterministically on recovery.
        const saved = {
          ...body.storyMaterialEnrichment,
          premiseComponents: preserveAuthoredPremiseComponents(
            body.storyMaterialEnrichment.premiseComponents,
            String(body.recipe.project?.summary ?? ""),
          ),
        };
        const candidate = validateStoryMaterialEnrichment(saved, { recipe: body.recipe });
        const compatible = isCompatibleStoryMaterialEnrichment(candidate, provenance, requestedStoryMaterialFormat(body));
        const sufficiency = storyMaterialSufficiency(candidate, body.recipe, requestedStoryMaterialFormat(body));
        if (compatible) {
          storyMaterial = candidate;
          enrichmentDiagnostics = {
            ...enrichmentDiagnostics,
            generatedOrReused: priorDiagnostics.generatedOrReused === "generated" ? "generated" : "reused",
            enrichmentLoadedFromCheckpoint: true,
            enrichmentCreditCostCharged: priorDiagnostics.generatedOrReused === "generated"
              ? Number(priorDiagnostics.enrichmentCreditCostCharged ?? 0)
              : 0,
            sufficiency: sufficiency.sufficient ? "sufficient" : "insufficient", sufficiencyReasons: sufficiency.reasons, itemCountsByCategory: sufficiency.counts, recipeDerivedItemCount: sufficiency.recipeDerivedItemCount, plannerInventedItemCount: sufficiency.plannerInventedItemCount };
        } else {
          enrichmentDiagnostics = { ...enrichmentDiagnostics, reuseRejected: compatible ? "insufficient" : "recipe_provenance_mismatch", priorSourceRecipeHash: candidate.sourceRecipeHash, priorSourceRecipeVersion: candidate.sourceRecipeVersion };
        }
      } catch (error) {
        enrichmentDiagnostics = { ...enrichmentDiagnostics, reuseRejected: error instanceof Error ? error.message : "incompatible_enrichment" };
      }
    }
    if (!storyMaterial) {
      const generateEnrichment = async (action: string, prior?: StoryMaterialEnrichment, repairReason?: string) => {
        diagnostics = {
          ...diagnostics,
          stage: action === "story-material-enrichment-repair"
            ? "enrichment_repair_generation"
            : "enrichment_generation",
        };
        const enrichmentPrompt = buildEnrichmentPrompt(body, prior, repairReason);
        let parsedMaterial: StoryMaterialEnrichment | null = null;
        const enrichmentResult = await billableCall(
          enrichmentPrompt.system,
          enrichmentPrompt.user,
          12000,
          { type: "json_schema", json_schema: { name: "story_material_enrichment", strict: true, schema: STORY_MATERIAL_ENRICHMENT_SCHEMA } },
          action,
          (content, finishReason) => {
            try {
              const normalizedProviderMaterial = normalizeProviderStoryMaterialItemIDs(
                downgradeUnverifiedProviderRecipeReferences(parseOutlineJSON(content, finishReason), body.recipe),
              ) as StoryMaterialEnrichment;
              // Do not pay for a second LLM call merely to fix incomplete
              // premise quote bookkeeping; preserve exact authored text.
              normalizedProviderMaterial.premiseComponents = preserveAuthoredPremiseComponents(
                normalizedProviderMaterial.premiseComponents,
                String(body.recipe.project?.summary ?? ""),
              );
              parsedMaterial = validateStoryMaterialEnrichment(normalizedProviderMaterial, { allowMissingProvenance: true, recipe: body.recipe });
              // Preserve canonical authored material even when the provider
              // returns a schema-valid package with zero source=recipe items.
              parsedMaterial = mergeCanonicalRecipeMaterial(
                parsedMaterial,
                body.recipe,
                provenance,
                requestedStoryMaterialFormat(body),
              );
            } catch (error) {
              // Once a provider call has been billed, malformed enrichment
              // bookkeeping is not a reason to discard the run and buy another
              // enrichment response. Preserve the canonical recipe as a safe
              // development input and let story architecture invent the plot.
              enrichmentDiagnostics = {
                ...enrichmentDiagnostics,
                providerMaterialFallback: "canonical_recipe",
                providerMaterialFallbackReason: error instanceof Error ? error.message.slice(0, 300) : "invalid_enrichment",
              };
              parsedMaterial = repairStoryMaterialFromRecipe(body.recipe, provenance, requestedStoryMaterialFormat(body));
              parsedMaterial.premiseComponents = preserveAuthoredPremiseComponents(
                undefined,
                String(body.recipe.project?.summary ?? ""),
              );
            }
            const sufficiency = storyMaterialSufficiency(parsedMaterial, body.recipe, requestedStoryMaterialFormat(body));
            // Item-count sufficiency is advisory. A structurally valid package
            // may be sparse when the author intentionally leaves plot open;
            // downstream architecture is responsible for inventing the story.
            return parsedMaterial;
          },
        );
        const material = parsedMaterial ?? validateStoryMaterialEnrichment(
          parseOutlineJSON(enrichmentResult.content, enrichmentResult.finishReason),
          { allowMissingProvenance: true, recipe: body.recipe },
        );
        return { material: attachRecipeProvenance(material, provenance), result: enrichmentResult };
      };
      let generated: { material: StoryMaterialEnrichment; result: SuggestionLLMResult };
      const repairPending = planningState.nextAction === "story-material-enrichment-repair";
      if (repairPending) {
        generated = await generateEnrichment(
          "story-material-enrichment-repair",
          undefined,
          String(planningState.enrichmentRepairReason ?? "The first enrichment package failed semantic validation."),
        );
      } else {
        try {
          generated = await generateEnrichment("story-material-enrichment");
        } catch (error) {
          if (error instanceof StoryMaterialSufficiencyError || error instanceof StoryMaterialValidationError) {
            const repairReason = error instanceof StoryMaterialSufficiencyError
              ? error.reasons.join("; ")
              : error.message;
            enrichmentDiagnostics = {
              ...enrichmentDiagnostics,
              repairPending: true,
              firstPassRepairReason: repairReason,
            };
            planningState = {
              ...planningState,
              phase: "enrichment_repair_pending",
              nextAction: "story-material-enrichment-repair",
              enrichmentRepairReason: repairReason,
            };
            await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, ...enrichmentDiagnostics, stage: "enrichment_repair_pending" } });
            throw new SuggestionWorkerYield();
          }
          throw error;
        }
      }
      storyMaterial = generated.material;
      const sufficiency = storyMaterialSufficiency(storyMaterial, body.recipe, requestedStoryMaterialFormat(body));
      enrichmentDiagnostics = { ...enrichmentDiagnostics, generatedOrReused: "generated", enrichmentCreditCostCharged: generated.result.creditCostCharged, schemaVersion: storyMaterial.version, sufficiency: sufficiency.sufficient ? "sufficient" : "insufficient", sufficiencyReasons: sufficiency.reasons, itemCountsByCategory: sufficiency.counts, recipeDerivedItemCount: sufficiency.recipeDerivedItemCount, plannerInventedItemCount: sufficiency.plannerInventedItemCount };
      planningState = {
        ...planningState,
        phase: "enrichment_complete",
        nextAction: "outline-plan",
        enrichmentRepairReason: undefined,
      };
      diagnostics = markCompletedStage(
        markMeaningfulProgress(
          { ...diagnostics, ...enrichmentDiagnostics, stage: "story_material_complete" },
          `story_material_complete:${stableJSONStringify(storyMaterial)}`,
        ),
        "enrichment",
      );
      await updateRun({ story_material: storyMaterial, planning_state: planningState, diagnostics });
    }
    if (!storyMaterial) throw new Error("story material enrichment was not produced");
    recipeObligations = deriveRecipeObligations(body.recipe as unknown as Record<string, unknown>, storyMaterial.premiseComponents ?? []);
    diagnostics = { ...diagnostics, premiseComponents: storyMaterial.premiseComponents ?? [], premiseComponentCount: storyMaterial.premiseComponents?.length ?? 0 };
    // Loading already persisted enrichment is rehydration, not progress.
    diagnostics = { ...diagnostics, ...enrichmentDiagnostics, stage: "story_material_ready" };
    await updateRun({
      story_material: storyMaterial,
      diagnostics,
    });
    await persistPlanningProvenance(db, body, runId, storyMaterial, provenance);
    body = { ...body, storyMaterialEnrichment: storyMaterial };
    const beatIds = new Set(body.arcTemplate.beats.map((b) => b.id));
    // Freeze the deterministic compact view on the durable run so a reclaimed
    // worker cannot silently prompt against a materially different payload.
    const computedPlanningContext = {
      ...buildCompactPlanningView(body, recipeObligations, storyMaterial),
      provenance: {
        sourceRecipeHash: provenance.sourceRecipeHash,
        sourceRecipeVersion: provenance.sourceRecipeVersion,
        sourcePromptPackID: provenance.sourcePromptPackID,
        projectID: body.recipe?.project?.id ?? null,
        projectLineageID: body.project_lineage_id ?? null,
      },
    };
    // A reclaimed worker receives the original request JSON but reconstructs
    // story material from the persisted JSON column. That round trip can
    // normalize harmless representation details even when the request is the
    // same logical/idempotent request. The frozen checkpoint is authoritative;
    // verify its own hash, then reuse it instead of comparing two
    // representation-sensitive reconstructions and falsely failing before the
    // next paid stage. New runs still compute and persist the checkpoint here.
    let planningContext: Record<string, unknown> = computedPlanningContext;
    let planningContextHash = await sha256Hex(stableJSONStringify(computedPlanningContext));
    const persistedPlanningContext = claimedRun.planning_context && typeof claimedRun.planning_context === "object"
      ? claimedRun.planning_context as Record<string, unknown>
      : null;
    if (persistedPlanningContext && claimedRun.planning_context_version === 1 && claimedRun.planning_context_hash) {
      const persistedHash = await sha256Hex(stableJSONStringify(persistedPlanningContext));
      if (persistedHash !== claimedRun.planning_context_hash) {
        throw new Error("persisted planning context checkpoint is corrupted; refusing to resume the paid outline stage");
      }
      planningContext = persistedPlanningContext;
      planningContextHash = claimedRun.planning_context_hash;
    }
    if (!persistedPlanningContext) {
      diagnostics = markMeaningfulProgress(
        diagnostics,
        `planning_context_persisted:${planningContextHash}`,
      );
    }
    await updateRun({ planning_context: planningContext, planning_context_hash: planningContextHash, planning_context_version: claimedRun.planning_context_version ?? 1, diagnostics });
    const persistedAllocation = Array.isArray(planningState.allocationEntries)
      ? planningState.allocationEntries as Array<[string, Allocation]>
      : null;
    const persistedCausalResponse = planningState.causalArchitectureProviderCheckpoint as { content?: unknown; attemptKey?: unknown } | undefined;
    if (!causalContract && !persistedAllocation && persistedCausalResponse && typeof persistedCausalResponse.content === "string") {
      const checkpointSettled = await isSettledProviderAttempt(db, typeof persistedCausalResponse.attemptKey === "string" ? persistedCausalResponse.attemptKey : null);
      if (!checkpointSettled) {
        throw new Error("causal architecture provider checkpoint is not settled; refusing to replay or skip a paid provider stage");
      }
      causalContract = parseAndValidateCausalArchitecture(persistedCausalResponse.content, body.arcTemplate.beats, recipeObligations);
      storyArchitecture = causalContract.architecture;
      diagnostics = { ...diagnostics, stage: "causal_architecture_checkpoint_reused", causalArchitectureRecovery: "reused_provider_response" };
    }
    // Establish and durably checkpoint the causal spine before deterministic
    // allocation. Legacy settled allocation checkpoints remain resumable.
    if (!causalContract && !persistedAllocation) {
      causalContract = await planCausalArchitecture(
        body,
        generationCredential,
        billableCall,
        recipeObligations,
        async (checkpoint) => {
          planningState = {
            ...planningState,
            phase: "causal_architecture_response_received",
            nextAction: "outline-plan",
            causalArchitectureProviderCheckpoint: {
              state: "provider_response_received",
              content: checkpoint.content,
              finishReason: checkpoint.finishReason ?? null,
              attemptKey: checkpoint.attemptKey ?? null,
              checkpointedAt: new Date().toISOString(),
            },
          };
          diagnostics = {
            ...diagnostics,
            stage: "causal_architecture_response_received",
            causalArchitectureProviderResponse: {
              state: "provider_response_received",
              finishReason: checkpoint.finishReason ?? null,
              attemptKey: checkpoint.attemptKey ?? null,
              responseBytes: new TextEncoder().encode(checkpoint.content).byteLength,
            },
          };
          await updateRun({ planning_state: planningState, diagnostics });
        },
      );
      storyArchitecture = causalContract!.architecture;
      planningState = { ...planningState, phase: "causal_architecture_complete", nextAction: "outline-plan", causalArchitecture: causalContract, storyArchitecture };
      diagnostics = markMeaningfulProgress({ ...diagnostics, stage: "causal_architecture_complete", storyArchitecture }, `causal_architecture_validated:${stableJSONStringify(causalContract)}`);
      await updateRun({ planning_state: planningState, diagnostics });
    } else {
      storyArchitecture = causalContract?.architecture;
    }
    // PR 5: allocation counts are residual NEW sections. Persist the validated
    // plan before the next provider boundary so continuation does not rerun a
    // settled allocation call or double-subtract existing coverage.
    if (persistedAllocation) {
      allocation = normalizeAllocationSectionIdentity(
        new Map<string, Allocation>(persistedAllocation),
        body.arcTemplate.beats,
        body.arcTemplate.name,
      );
    } else {
      const retryOnly = planningState.nextAction === "outline-plan-retry";
      const allocationRetryAttempts = Number(planningState.allocationRetryAttempts ?? 0);
      if (retryOnly && allocationRetryAttempts >= 1) {
        throw new Error(
          "allocation planner exhausted its single bounded correction retry; refusing to bill another allocation attempt",
        );
      }
      if (retryOnly) {
        planningState = { ...planningState, allocationRetryAttempts: allocationRetryAttempts + 1 };
        await updateRun({ planning_state: planningState });
      }
      diagnostics = { ...diagnostics, stage: "allocation_generation" };
      let allocationCheckpointAttemptKey: string | null = null;
      planningState = {
        ...planningState,
        phase: "allocation_in_progress",
        nextAction: "outline-plan",
      };
      await updateRun({ planning_state: planningState, diagnostics });
      try {
        allocation = await planSectionAllocation(
          body,
          generationCredential,
          billableCall,
          recipeObligations,
          {
            retryOnly,
            deferRetry: !retryOnly,
            causalContract,
            stageModel: model,
            onProviderResponse: async (checkpoint) => {
              const content = checkpoint.content;
              const finishReason = checkpoint.finishReason ?? null;
              allocationCheckpointAttemptKey = checkpoint.attemptKey ?? null;
              const partialEntries = recoverableAllocationEntries(content, body.arcTemplate.beats);
              const partialEntryCount = recoverableAllocationEntryCount(content, body.arcTemplate.beats);
              planningState = {
                ...planningState,
                phase: "allocation_response_received",
                nextAction: "outline-plan",
                allocationProviderCheckpoint: {
                  state: "provider_response_received",
                  content,
                  finishReason,
                  attemptKey: checkpoint.attemptKey ?? null,
                  attemptID: checkpoint.attemptID ?? null,
                  partialEntryCount,
                  partialEntries,
                  checkpointedAt: new Date().toISOString(),
                },
              };
              diagnostics = {
                ...diagnostics,
                stage: "allocation_response_received",
                allocationProviderResponse: {
                  state: "provider_response_received",
                  finishReason,
                  attemptKey: checkpoint.attemptKey ?? null,
                  responseBytes: new TextEncoder().encode(content).byteLength,
                  partialEntryCount,
                },
              };
              await updateRun({ planning_state: planningState, diagnostics });
            },
          },
        );
        allocation = normalizeAllocationSectionIdentity(allocation, body.arcTemplate.beats, body.arcTemplate.name);
        if (allocationCheckpointAttemptKey) {
          const checkpoint = planningState.allocationProviderCheckpoint as Record<string, unknown> | undefined;
          planningState = {
            ...planningState,
            allocationProviderCheckpoint: checkpoint
              ? { ...checkpoint, settlementStatus: "settled", settledAt: new Date().toISOString() }
              : undefined,
          };
          await updateRun({ planning_state: planningState });
        }
      } catch (error) {
        if (error instanceof AllocationRetryRequired) {
          planningState = {
            ...planningState,
            phase: "allocation_retry_pending",
            nextAction: "outline-plan-retry",
            allocationRetryReason: error.reason,
          };
          await updateRun({ planning_state: planningState, diagnostics: { ...diagnostics, stage: "allocation_retry_pending", allocationRetryReason: error.reason } });
          throw new SuggestionWorkerYield();
        }
        throw error;
      }
      if (causalContract) {
        causalContract = completeCausalArchitectureFromAllocation(causalContract, body.arcTemplate.beats, allocation);
        storyArchitecture = causalContract.architecture;
      }
      planningState = {
        ...planningState,
        phase: "allocation_complete",
        nextAction: "outline-suggestions",
        allocationEntries: Array.from(allocation.entries()),
        causalArchitecture: causalContract,
        storyArchitecture,
        allocationRetryReason: undefined,
      };
      diagnostics = markCompletedStage(
        markMeaningfulProgress(
          { ...diagnostics, stage: "allocation_complete", plannerAllocationValidatedCountsByBeat: Object.fromEntries(Array.from(allocation.entries()).map(([beatID, plan]) => [beatID, plan.minSections])) },
          `allocation_validated:${stableJSONStringify(Array.from(allocation.entries()))}`,
        ),
        "allocation",
      );
      await updateRun({ planning_state: planningState, diagnostics });
    }
    if (causalContract && persistedAllocation) {
      causalContract = completeCausalArchitectureFromAllocation(causalContract, body.arcTemplate.beats, allocation);
      storyArchitecture = causalContract.architecture;
      planningState = { ...planningState, causalArchitecture: causalContract, storyArchitecture };
      await updateRun({ planning_state: planningState });
    }
    const allocationCountsByBeat = Object.fromEntries(
      Array.from(allocation.entries()).map(([beatID, plan]) => [beatID, plan.minSections]),
    );
    diagnostics = {
      ...diagnostics,
      ...enrichmentDiagnostics,
      stage: "planner_complete",
      plannerAllocationFirstPassCountsByBeat: allocationCountsByBeat,
      plannerAllocationValidatedCountsByBeat: allocationCountsByBeat,
      plannerContainerCountsByBeat: Object.fromEntries(Array.from(allocation.entries())
        .map(([beatID, plan]) => [beatID, plan.containerCounts ?? null])),
      unresolvedAllocationLabels: Array.from(allocation.values()).flatMap((plan) =>
        (plan.plannedSections ?? []).filter((section) => section.unresolvedDramaticFunction).map((section) => ({
          sectionID: section.sectionID,
          beatID: section.storyArcBeatID,
          label: section.unresolvedDramaticFunction,
        }))),
      recipeObligations,
      ...(storyArchitecture ? { storyArchitecture } : {}),
    };
    const { system, user: userPrompt } = buildPrompt(body, allocation, recipeObligations, storyMaterial, storyArchitecture, causalContract);
    const responseSchema = buildSuggestionResponseSchema(body.arcTemplate.beats, allocation, recipeObligations, body.arcTemplate.name, requestedStoryMaterialFormat(body), body.existingSections ?? []);
    const requiredFunctionOrderByBeat = outstandingRequiredFunctionsByBeat(
      body.arcTemplate.beats, body.arcTemplate.name, body.existingSections ?? [],
    );
    const responseFormat = {
      type: "json_schema",
      json_schema: { name: "outline_suggestions_by_beat", strict: true, schema: responseSchema },
    };
    let result: { suggestions: Suggestion[]; warnings: string[] } = { suggestions: [], warnings: [] };
    plannedMinimumSections = Array.from(allocation.values())
      .reduce((sum, plan) => sum + plan.minSections, 0);
    diagnostics = { ...diagnostics, stage: "outline_generation", plannedMinimumSections };
    if (plannedMinimumSections > 0) {
      const rawResponse = await billableCall(
        system,
        userPrompt,
        outlineOutputTokenBudget(model),
        responseFormat,
        "outline-suggestions",
        async (content, finishReason) => {
          const flattened = flattenSuggestionResponse(
            parseOutlineJSON(content, finishReason), body.arcTemplate.beats, allocation, requiredFunctionOrderByBeat,
          );
          latestProviderCandidate = flattened.suggestions as Suggestion[];
          // Persist before validation: a recoverable structural defect must
          // not discard a paid provider response or force completed stages to
          // run again on the next recovery attempt.
          diagnostics = {
            ...diagnostics,
            stage: "outline_candidate_persisted",
            outlineCandidatePersistedBeforeValidation: true,
            firstPassParsedCounts: countSuggestionsByBeat(flattened.suggestions),
          };
          await updateRun({ suggestions: latestProviderCandidate, diagnostics });
          diagnostics = { ...diagnostics, stage: "outline_validating" };
          const validated = validateSuggestions(flattened, beatIds, allocation, recipeObligations, body.arcTemplate);
          const deduped = removeDuplicateOutlineSections(validated.suggestions, requiredFunctionOrderByBeat);
          const merged = mergeSuggestionsByBeatOrder(body.arcTemplate.beats.map((beat) => beat.id), deduped.suggestions, [], true);
          if (merged.length > MAX_PLANNED_SECTIONS) {
            throw new Error(`outline exceeded global ${MAX_PLANNED_SECTIONS}-section safety cap`);
          }
          return { ...validated, suggestions: merged };
        },
      );
      const flattened = flattenSuggestionResponse(
        parseOutlineJSON(rawResponse.content, rawResponse.finishReason),
        body.arcTemplate.beats,
        allocation,
        requiredFunctionOrderByBeat,
      );
      const validated = validateSuggestions(flattened, beatIds, allocation, recipeObligations, body.arcTemplate);
      const deduped = removeDuplicateOutlineSections(validated.suggestions, requiredFunctionOrderByBeat);
      result = { suggestions: mergeSuggestionsByBeatOrder(body.arcTemplate.beats.map((beat) => beat.id), deduped.suggestions, [], true), warnings: validated.warnings };
      // Structural replay is removed before any durable checkpoint or semantic
      // provider stage. Never surface duplicate first-pass sections.
      const firstPassActualContainerCountsByBeat = Object.fromEntries(body.arcTemplate.beats.map((beat) => [
        beat.id,
        Object.fromEntries(NOVEL_LEAF_CONTAINERS.map((container) => [
          container, result.suggestions.filter((section) =>
            section.storyArcBeatID === beat.id && section.container === container).length,
        ])),
      ]));
      diagnostics = { ...diagnostics, stage: "outline_validated", firstPassParsedCounts: countSuggestionsByBeat(result.suggestions), firstPassValidatedCounts: countSuggestionsByBeat(result.suggestions), firstPassActualContainerCountsByBeat, structuralDedupedSections: deduped.removed };
      if (result.suggestions.length > MAX_PLANNED_SECTIONS) {
        throw new Error(`outline exceeded global ${MAX_PLANNED_SECTIONS}-section safety cap`);
      }
    }

    // Structural validation is a completion invariant; literary heuristics remain advisory.
    latestValidSuggestions = result.suggestions;
    const initialQuality = collectAdvisoryOutlineQuality(
      result.suggestions,
      storyMaterial,
      requestedStoryMaterialFormat(body),
      body.arcTemplate,
      allocation,
    );
    diagnostics = {
      ...diagnostics,
      sectionContractValidated: true,
      semanticArcRepairedSections: [],
      semanticArcUnresolvedSections: [],
      dramaticDistinctnessIssues: initialQuality.distinctnessIssues,
      semanticArcIssues: initialQuality.semanticArcIssues,
      causalScaleIssues: initialQuality.causalScaleIssues,
      unusedStoryMaterialItems: initialQuality.unusedStoryMaterialItems,
      plannerCharacterIntegration: initialQuality.plannerCharacterIntegration,
      ...(initialQuality.advisoryValidationError
        ? { advisoryValidationError: initialQuality.advisoryValidationError }
        : {}),
    };

    // Structural validation and deterministic completion checks complete the
    // outline flow. Semantic review remains available as a standalone helper
    // for diagnostics, but is not dispatched as a paid pipeline stage.
    await continueAfterSemanticVerification(result.suggestions, result.warnings);
  } catch (err) {
    if (err instanceof SuggestionWorkerYield) {
      const yieldedAt = new Date().toISOString();
      diagnostics = {
        ...diagnostics,
        worker: {
          ...(diagnostics.worker as Record<string, unknown>),
          lastSliceCompletedAt: yieldedAt,
          lastYieldReason: "provider_dispatch_boundary",
          lastCompletedAction: "checkpoint persisted before next provider call",
          nextAction: "resume persisted planning checkpoint",
        },
      };
      await returnSuggestionRunToPending(
        updateRun,
        scheduleContinuation,
        continuationBody,
        authHeader,
        diagnostics,
      );
      return;
    }
    const integratedTechnicalRecoveryError = err instanceof OutlineOutputExhaustedError ||
      (err instanceof ProviderError && (err.errorCode === "provider_timeout" || err.errorCode === "provider_overloaded"));
    if (integratedTechnicalRecoveryError && activeBoundedExtraction?.mode === "sections" && activeBoundedExtraction.batchID && await subdivideExtractionBatch(
      activeBoundedExtraction.batchID,
      err instanceof OutlineOutputExhaustedError ? "provider_output_exhausted" : "provider_timeout",
    )) {
      await returnSuggestionRunToPending(updateRun, scheduleContinuation, continuationBody, authHeader, diagnostics);
      return;
    }
    if (integratedTechnicalRecoveryError && activeBoundedExtraction?.mode === "global") {
      const bounded = planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined;
      if (bounded) {
        planningState = {
          ...planningState,
          phase: "extraction_pending",
          nextAction: "integrated-blueprint-extraction-batch",
          boundedExtraction: {
            ...bounded,
            globalSkipped: true,
            globalAttemptCount: Number(bounded.globalAttemptCount ?? 0) + 1,
          },
        };
        diagnostics = {
          ...diagnostics,
          stage: "integrated_extraction_global_recovered_to_source_local",
          globalRecovery: "source_local_batches",
          globalRecoveryReason: err instanceof OutlineOutputExhaustedError ? "provider_output_exhausted" : (err as ProviderError).errorCode,
        };
        await updateRun({ planning_state: planningState, diagnostics, error_code: null, error: null, completed_at: null });
        await returnSuggestionRunToPending(updateRun, scheduleContinuation, continuationBody, authHeader, diagnostics);
        return;
      }
    }
    const integratedExtractionTimedOut = body.planningPath === INTEGRATED_BLUEPRINT_PATH &&
      planningState.phase === "extraction_in_progress" &&
      ((err instanceof ProviderError && (err.errorCode === "provider_timeout" || err.errorCode === "provider_overloaded")) ||
        err instanceof OutlineOutputExhaustedError);
    if (integratedExtractionTimedOut) {
      const creativeContent = typeof claimedRun.story_blueprint_raw_response === "string"
        ? claimedRun.story_blueprint_raw_response
        : "";
      const artifact = planningState.creativeArtifact as CreativeArtifactCheckpoint | undefined;
      const artifactValid = Boolean(creativeContent.trim()) &&
        artifact?.state === "complete" &&
        artifact.artifactHash === await sha256Hex(creativeContent);
      if (artifactValid) {
        const bounded = await boundedCheckpointFor(creativeContent, planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined);
        planningState = {
          ...planningState,
          phase: "extraction_pending",
          nextAction: "integrated-blueprint-extraction-global",
          extractionRecoveryStrategy: "bounded_source_batches",
          boundedExtraction: bounded,
        };
        diagnostics = {
          ...diagnostics,
          stage: "integrated_extraction_timeout_to_bounded_recovery",
          extractionRecovery: "single_pass_to_bounded",
          extractionRecoveryReason: err instanceof ProviderError ? err.errorCode : "provider_output_exhausted",
          extractionSourceHash: bounded.sourceHash,
          extractionSourceSegmentCount: bounded.segments.length,
          extractionBatchCount: bounded.batches.length,
        };
        await updateRun({ planning_state: planningState, diagnostics, error_code: null, error: null, completed_at: null });
        await returnSuggestionRunToPending(updateRun, scheduleContinuation, continuationBody, authHeader, diagnostics);
        return;
      }
    }
    const integratedRetryStage = body.planningPath === INTEGRATED_BLUEPRINT_PATH &&
      (planningState.phase === "creative_response_invalid" ||
        planningState.phase === "extraction_in_progress" ||
        planningState.phase === "extraction_global_in_progress" ||
        planningState.phase === "extraction_batch_in_progress");
    const retryCount = planningState.phase === "creative_response_invalid"
      ? Number(planningState.creativeAttemptCount ?? 0)
      : planningState.phase === "extraction_global_in_progress"
        ? Number((planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined)?.globalAttemptCount ?? 0)
        : planningState.phase === "extraction_batch_in_progress"
          ? Number((planningState.boundedExtraction as BoundedExtractionCheckpoint | undefined)?.batches.find((batch) => batch.status !== "completed")?.attemptCount ?? 0)
          : Number(planningState.extractionAttemptCount ?? 0);
    const retryLimit = planningState.phase === "creative_response_invalid"
      ? MAX_INTEGRATED_CREATIVE_ATTEMPTS
      : MAX_INTEGRATED_EXTRACTION_ATTEMPTS;
    // Classify provider failures before scheduling another worker. Permanent
    // request/model/auth/billing failures must never enter the recovery queue.
    const retryProviderErrorCode = err && typeof err === "object" && "errorCode" in err
      ? String((err as { errorCode?: unknown }).errorCode)
      : null;
    const retryUpstream = err instanceof ProviderError ? err.upstream : undefined;
    const retryUpstreamCode = retryUpstream?.code?.toLowerCase();
    const retryPermanentProviderFailure = isProviderBillingUnavailable(err) ||
      ["invalid_request", "provider_request_invalid", "provider_authentication_failed", "provider_insufficient_quota", "model_unavailable"].includes(retryProviderErrorCode ?? "") ||
      ["unsupported_parameter", "unsupported_value", "model_not_found", "model_not_found_error"].includes(retryUpstreamCode ?? "") ||
      (err instanceof ProviderError && !err.retryable);
    if (integratedRetryStage && retryCount < retryLimit && !retryPermanentProviderFailure) {
      diagnostics = {
        ...diagnostics,
        stage: planningState.phase === "creative_response_invalid"
          ? "integrated_creative_retry_pending"
          : "integrated_extraction_retry_pending",
        retryAttempt: retryCount + 1,
        retryLimit,
      };
      await returnSuggestionRunToPending(updateRun, scheduleContinuation, continuationBody, authHeader, diagnostics);
      return;
    }
    const providerBillingUnavailable = isProviderBillingUnavailable(err);
    const providerErrorCode = err && typeof err === "object" && "errorCode" in err
      ? String((err as { errorCode?: unknown }).errorCode)
      : null;
    const upstream = err instanceof ProviderError ? err.upstream : undefined;
    const upstreamCode = upstream?.code?.toLowerCase();
    const upstreamParam = upstream?.param?.toLowerCase();
    const requestParameterFailure = providerErrorCode === "invalid_request" &&
      Boolean(upstreamParam || upstreamCode);
    const authenticationFailure = providerErrorCode === "provider_rejected" &&
      (upstream?.status === 401 || upstream?.status === 403);
    const modelUnavailable = upstreamCode === "model_not_found" ||
      upstreamCode === "model_not_found_error";
    const explicitUnsupportedCapability = upstreamCode === "unsupported_parameter" ||
      upstreamCode === "unsupported_value";
    const outputExhausted = err instanceof OutlineOutputExhaustedError ||
      providerErrorCode === "provider_output_exhausted";
    const providerRateLimited = providerErrorCode === "provider_rate_limited";
    const providerOutage = providerErrorCode === "provider_overloaded" ||
      providerErrorCode === "provider_timeout";
    const errorCode = providerBillingUnavailable
      ? "provider_billing_unavailable"
      : outputExhausted
      ? "provider_output_exhausted"
      : requestParameterFailure
      ? "provider_request_invalid"
      : authenticationFailure
      ? "provider_authentication_failed"
      : modelUnavailable
      ? "model_unavailable"
      : explicitUnsupportedCapability
      ? "unsupported_model_configuration"
      : providerRateLimited
      ? "provider_rate_limited"
      : providerOutage
      ? "provider_outage"
      : providerErrorCode === "story_arc_semantic_unresolved"
      ? "story_arc_semantic_unresolved"
      : providerErrorCode
      ? "provider_error"
      : err instanceof RecipeObligationValidationError
      ? err.code
      : err instanceof StoryMaterialSufficiencyError
      ? "insufficient_story_material"
      : err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code)
      : (err instanceof Error &&
          /insufficient credits|requires ~|you have/i.test(err.message)
        ? "insufficient_credits"
        : (err instanceof Error && /openai|provider/i.test(err.message)
          ? "provider_error"
          : "server_error"));
    const message = err instanceof Error ? err.message : String(err);
    const publicErrorBase = providerBillingUnavailable
      ? "Temporarily unavailable — try again later."
      : outputExhausted
      ? "The outline provider exhausted its completion limit before returning a complete response; paid response checkpoints, where available, are retained."
      : requestParameterFailure
      ? "StoryDonkey encountered an internal generation request error."
      : authenticationFailure
      ? "The AI provider rejected the generation request authentication."
      : modelUnavailable
      ? "The selected AI model is currently unavailable."
      : explicitUnsupportedCapability
      ? "This selected model does not support the requested outline configuration."
      : providerRateLimited
      ? "The AI provider is rate-limiting outline planning. Wait a moment before trying again."
      : providerOutage
      ? "The AI provider is temporarily unavailable; try again later."
      : providerErrorCode === "story_arc_semantic_unresolved"
      ? "The outline could not satisfy an authored Story Arc semantic obligation after one bounded repair and re-verification."
      : providerErrorCode
      ? "The AI outline planner could not complete this request; review the run status before retrying."
      : message.slice(0, 2000);
    const settledCredits = await reconcileExhaustedSuggestionBilling(db, {
      id: runId,
      credit_cost_charged: claimedRun.credit_cost_charged,
    });
    const billingStatus = settledCredits === null
      ? "Billing reconciliation is unresolved; any settled stages were preserved."
      : settledCredits > 0
      ? `${settledCredits.toFixed(2)} credits were already settled for completed stages; no duplicate charge will be created.`
      : "No settled customer charge is recorded for this run.";
    const publicError = `${publicErrorBase} ${billingStatus}`;
    if (outputExhausted && planningState.allocationProviderCheckpoint && typeof planningState.allocationProviderCheckpoint === "object") {
      planningState = {
        ...planningState,
        allocationProviderCheckpoint: {
          ...(planningState.allocationProviderCheckpoint as Record<string, unknown>),
          settlementStatus: settledCredits !== null ? "settled" : "unresolved",
          settledAt: new Date().toISOString(),
        },
      };
    }
    const failedDiagnostics = {
      ...diagnostics,
      billingReconciliation: settledCredits === null ? "unresolved" : settledCredits > 0 ? "settled" : "no_settled_charge",
      settledCredits,
      stage: "failed",
      failureStage: diagnostics.stage,
      runID: runId,
      selectedModel: providerModelForAlert,
      errorCode,
      ...(providerErrorCode ? { providerErrorCode } : {}),
      plannedMinimumSections,
      ...(providerBillingUnavailable ? {} : { error: message.slice(0, 500) }),
      ...(upstream && !providerBillingUnavailable ? {
        upstream: {
          status: upstream.status,
          code: upstream.code,
          param: upstream.param,
          requestID: upstream.requestID,
          endpoint: upstream.endpoint,
          message: upstream.message?.slice(0, 500),
        },
      } : {}),
      ...(requestedStoryMaterialFormat(body) === "novel"
        ? { novelScale: evaluateNovelScale(latestValidSuggestions, body.existingSections ?? []) }
        : {}),
    };
    await updateRun({
      status: "failed",
      suggestions: latestProviderCandidate ?? latestValidSuggestions,
      planning_state: planningState,
      error_code: errorCode,
      error: publicError,
      diagnostics: failedDiagnostics,
      completed_at: new Date().toISOString(),
      lease_owner: null,
      lease_expires_at: null,
    });
    if (providerBillingUnavailable) {
      const upstream = getProviderBillingUnavailableUpstream(err) ?? {};
      const context: ProviderBillingUnavailableContext = {
        stableCode: "provider_billing_unavailable",
        upstreamProviderCode: upstream.code ?? null,
        upstreamMessage: upstream.message ?? null,
        upstreamStatus: upstream.status ?? null,
        providerModel: providerModelForAlert,
        chapterRunID: runId,
        projectID: body.recipe?.project?.id ?? null,
        environment: "production",
      };
      const notify = dependencies.notifyProviderBillingUnavailable ??
        ((alertContext: ProviderBillingUnavailableContext) =>
          notifyProviderBillingUnavailable(alertContext, { rpcClient: db }));
      const alertPromise = Promise.resolve().then(() => notify(context)).catch((alertError) => {
        console.error(
          `[outline-from-recipe] operator alert failed for ${runId}: ${
            alertError instanceof Error ? alertError.message : String(alertError)
          }`,
        );
      });
      const scheduleAlert = dependencies.scheduleAlert ?? ((promise: Promise<unknown>) => {
        const runtime = (globalThis as typeof globalThis & {
          EdgeRuntime?: { waitUntil?: (task: Promise<unknown>) => void };
        }).EdgeRuntime;
        if (typeof runtime?.waitUntil === "function") runtime.waitUntil(promise);
        else void promise;
      });
      try {
        scheduleAlert(alertPromise);
      } catch (scheduleError) {
        console.error(
          `[outline-from-recipe] operator alert scheduling failed for ${runId}: ${
            scheduleError instanceof Error ? scheduleError.message : String(scheduleError)
          }`,
        );
      }
    }
  }
}

function readSupabaseSecretKey(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const value = (JSON.parse(raw) as Record<string, unknown>).default;
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

function isWatchdogRequest(req: Request): boolean {
  const configured = readSupabaseSecretKey(Deno.env.get("SUPABASE_SECRET_KEYS")) ||
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  return Boolean(configured && req.headers.get("apikey") === configured);
}

export interface WatchdogRecoveryDependencies {
  db?: any;
  openaiKey?: string;
  authHeader?: string;
  startWorker?: SuggestionWorkerStarter;
}

export async function recoverWatchdogRun(
  req: Request,
  dependencies: WatchdogRecoveryDependencies = {},
): Promise<Response> {
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return errorResponse("invalid_request", "Body must be JSON", 400); }
  const db = dependencies.db ?? admin();
  const runID = typeof body.watchdog_run_id === "string" ? body.watchdog_run_id : null;
  let run: any = null;
  if (runID) {
    const result = await db.from("outline_suggestion_runs")
      .select("id, user_id, status, request_json, attempt_count, lease_expires_at, credit_cost_charged, created_at, updated_at, diagnostics")
      .eq("id", runID).maybeSingle();
    if (result.error) return errorResponse("db_error", "Could not read watchdog run", 500);
    run = result.data;
  } else if (typeof body.idempotencyKey === "string") {
    const result = await db.from("outline_suggestion_runs")
      .select("id, user_id, status, request_json, attempt_count, lease_expires_at, credit_cost_charged, created_at, updated_at, diagnostics")
      .eq("idempotency_key", body.idempotencyKey).maybeSingle();
    if (result.error) return errorResponse("db_error", "Could not read continuation run", 500);
    run = result.data;
  } else {
    return errorResponse("invalid_request", "watchdog_run_id or idempotencyKey required", 400);
  }
  if (!run) return errorResponse("not_found", "suggestion run not found", 404);
  if (run.status === "running") {
    const expired = run.lease_expires_at && new Date(run.lease_expires_at).getTime() < Date.now();
    if (!expired) return corsResponse(JSON.stringify({ run_id: run.id, status: run.status }), { status: 200 });
    if (!await reclaimExpiredSuggestionRun(db, run)) {
      return corsResponse(JSON.stringify({ run_id: run.id, status: run.status }), { status: 200 });
    }
  }
  if (run.status !== "pending") return corsResponse(JSON.stringify(suggestionRunResponse(run)), { status: 200 });
  const generationCredential = dependencies.openaiKey ?? Deno.env.get("OPENAI_API_KEY") ?? Deno.env.get("XAI_API_KEY") ?? "";
  if (!generationCredential) return errorResponse("not_configured", "No generation provider is configured", 500);
  const recoveredBody = await recoverPersistedPlanningBody(db, run);
  const secret = readSupabaseSecretKey(Deno.env.get("SUPABASE_SECRET_KEYS")) || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const authHeader = dependencies.authHeader ?? `Bearer ${secret}`;
  const startWorker = dependencies.startWorker ?? (async (runID, workerBody, userID, key, attemptCount, workerAuthHeader) => {
    // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
    EdgeRuntime.waitUntil(runSuggestionJob(runID, workerBody, userID, key, attemptCount, workerAuthHeader));
  });
  await startWorker(run.id, recoveredBody, run.user_id, generationCredential, run.attempt_count ?? 0, authHeader);
  return corsResponse(JSON.stringify({ run_id: run.id, status: "pending", watchdog: true }), { status: 202 });
}

const STORY_SHAPE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storyShapeUUID(value: unknown): string | null {
  return typeof value === "string" && STORY_SHAPE_UUID.test(value) ? value.toLowerCase() : null;
}

/**
 * Read one owned, synchronized shape with its beats as a single DB result.
 * An existing outline link is authoritative. A missing link is not a license
 * to write: acceptance can hydrate it once it owns the saved artifact.
 */
export async function freshStoryShapePreflight(
  db: ReturnType<typeof admin>,
  body: OutlineFromRecipeRequest,
  userID: string,
  outline: { story_arc_id?: string | null },
): Promise<Response | null> {
  // Existing app versions omit the field. Estimates and already saved runs
  // never reach this helper, even if their wire body contains the new field.
  if (body.story_arc_id == null) return null;
  const notSynced = () => errorResponse(
    "story_shape_not_synced",
    "Save and sync Story Shape, then try Make the outline again. No outline run started and no credits were charged.",
    409,
  );
  const requestedArc = storyShapeUUID(body.story_arc_id);
  const requestedBeatIDs = body.arcTemplate.beats.map(({ id }) => storyShapeUUID(id));
  if (!requestedArc || (outline.story_arc_id != null && storyShapeUUID(outline.story_arc_id) !== requestedArc) ||
      requestedBeatIDs.some((id) => id === null) || new Set(requestedBeatIDs).size !== requestedBeatIDs.length) {
    return notSynced();
  }

  // Scoped to the authenticated owner and validated outline lineage prior to
  // exposing any row. Project text is compared case-insensitively afterwards
  // to handle UUID casing differences between old and current clients.
  const { data: arc, error } = await db.from("story_arcs")
    .select("id,user_id,local_project_id,lineage_id,template_id,story_arc_beats(id,position)")
    .eq("id", requestedArc)
    .eq("user_id", userID)
    .eq("lineage_id", body.project_lineage_id!)
    .maybeSingle();
  if (error) {
    console.error("[outline-from-recipe] Story Shape preflight lookup failed", error.code);
    return errorResponse(
      "story_shape_lookup_unavailable",
      "Could not verify Story Shape right now. Try again. No outline run started and no credits were charged.",
      503,
    );
  }
  if (storyShapeUUID(arc?.id) !== requestedArc || arc?.user_id !== userID ||
      String(arc.local_project_id).toLowerCase() !== body.recipe.project.id.toLowerCase() ||
      storyShapeUUID(arc.lineage_id) !== storyShapeUUID(body.project_lineage_id) ||
      (arc.template_id != null && storyShapeUUID(arc.template_id) !== storyShapeUUID(body.arcTemplate.id))) {
    return notSynced();
  }
  const beats = arc.story_arc_beats;
  if (!Array.isArray(beats) || beats.length !== requestedBeatIDs.length ||
      beats.some(({ position }) => !Number.isInteger(position) || position < 0) ||
      new Set(beats.map(({ position }) => position)).size !== beats.length) {
    return notSynced();
  }
  const ordered = [...beats].sort((a, b) => a.position - b.position);
  return ordered.every(({ id }, index) => storyShapeUUID(id) === requestedBeatIDs[index]) ? null : notSynced();
}

interface OutlineSuggestionHttpDependencies {
  createUserClient?: (authHeader: string) => ReturnType<typeof createClient>;
  createAdminClient?: typeof admin;
  generationCredential?: string;
}

export async function handleOutlineSuggestionRequest(
  req: Request,
  dependencies: OutlineSuggestionHttpDependencies = {},
): Promise<Response> {
  if (req.method === "OPTIONS") return corsResponse("", { status: 204 });
  if (req.method !== "GET" && req.method !== "POST") {
    return errorResponse("method_not_allowed", "GET or POST required", 405);
  }
  const authHeader = req.headers.get("Authorization");
  if (req.method === "POST" && isWatchdogRequest(req)) {
    return await recoverWatchdogRun(req);
  }
  if (!authHeader) {
    return errorResponse(
      "not_authenticated",
      "Missing Authorization header",
      401,
    );
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const userClient = dependencies.createUserClient?.(authHeader) ??
    createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    });
  const { data: { user }, error: authErr } = await userClient.auth.getUser();
  if (authErr || !user) {
    return errorResponse("not_authenticated", "Invalid token", 401);
  }

  if (req.method === "GET") {
    const searchParams = new URL(req.url).searchParams;
    const runId = searchParams.get("run_id");
    const projectId = searchParams.get("project_id");
    const runColumns =
      "id, status, suggestions, warnings, error_code, error, diagnostics, planning_state, story_material, story_blueprint, planning_path, created_at, updated_at, completed_at, credit_cost_charged, remaining_credits, request_json, project_id, idempotency_key, request_fingerprint, attempt_count, lease_expires_at";

    let run: any = null;
    let error: any = null;
    if (runId) {
      ({ data: run, error } = await userClient.from(
        "outline_suggestion_runs",
      ).select(runColumns).eq("id", runId).single());
    } else if (projectId) {
      const idempotencyKey = searchParams.get("idempotency_key");
      const recoverableCheckpoint = searchParams.get("recoverable_checkpoint") === "true";
      const projectLineageID = searchParams.get("project_lineage_id")?.toLowerCase() ?? null;
      let query = userClient.from("outline_suggestion_runs")
        .select(runColumns)
        .eq("project_id", projectId)
        .order("created_at", { ascending: false })
        .limit(recoverableCheckpoint ? 50 : 1);
      if (searchParams.get("completed_only") === "true") query = query.eq("status", "completed");
      if (idempotencyKey) query = query.eq("idempotency_key", idempotencyKey);
      if (recoverableCheckpoint) query = query.eq("status", "failed");
      const result = await query;
      error = result.error;
      if (recoverableCheckpoint) {
        const recoverableCodes = new Set([
          "insufficient_credits", "provider_output_exhausted", "provider_timeout",
          "provider_outage", "provider_error", "failed_expansion",
        ]);
        const recoverableActions = (state: any) => {
          const action = typeof state?.nextAction === "string" ? state.nextAction : "";
          return ["outline-plan", "outline-plan-retry", "outline-suggestions"].includes(action) ||
            action.startsWith("outline-expansion");
        };
        run = (result.data ?? []).find((candidate: any) => {
          const candidateLineage = String(candidate.request_json?.project_lineage_id ?? "").toLowerCase();
          return Number(candidate.credit_cost_charged ?? 0) > 0 &&
            (recoverableCodes.has(candidate.error_code) || isRetryablePlanningCheckpointFailure(candidate)) &&
            recoverableActions(candidate.planning_state) &&
            (!projectLineageID || candidateLineage === projectLineageID);
        }) ?? null;
      } else {
        run = result.data?.[0] ?? null;
      }
    } else {
      return errorResponse(
        "missing_param",
        "run_id or project_id query param required",
        400,
      );
    }
    if (error) {
      console.error("[outline-from-recipe] suggestion run query failed", error);
      return errorResponse("db_error", "Could not read suggestion run", 500);
    }
    if (!run) return errorResponse("not_found", "run not found", 404);

    // GET polling is a recovery backstop for suspended workers. The durable
    // pending claim inside runSuggestionJob is the final race guard.
    let recoveredRun = run;
    if (run.status === "running" || run.status === "pending") {
      const reclaimed = await reclaimExpiredSuggestionRun(admin(), run);
      if (reclaimed) {
        const authoritative = await loadAuthoritativeSuggestionRun(admin(), run.id);
        if (!authoritative) {
          return errorResponse(
            "recovery_state_unavailable",
            "Could not read the authoritative recovered suggestion state; retry polling.",
            503,
          );
        }
        recoveredRun = authoritative;
      }
    }
    if (recoveredRun.status === "pending") {
      const recoveryKey = Deno.env.get("OPENAI_API_KEY") ?? Deno.env.get("XAI_API_KEY");
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(recoverPendingSuggestionRun(
        recoveredRun,
        user.id,
        recoveryKey,
        authHeader,
        (recoveryRunID, recoveryBody, recoveryUserID, recoveryKeyValue, recoveryAttemptCount, recoveryAuthHeader) =>
          runSuggestionJob(recoveryRunID, recoveryBody, recoveryUserID, recoveryKeyValue, recoveryAttemptCount, recoveryAuthHeader),
        admin(),
      ));
      run = recoveredRun;
    }
    return corsResponse(
      JSON.stringify(suggestionRunResponse(recoveredRun)),
      { status: 200 },
    );
  }

  let body: OutlineFromRecipeRequest;
  try {
    body = await req.json();
  } catch {
    return errorResponse("invalid_request", "Body must be JSON", 400);
  }
  // Resolve existing idempotent runs before applying the fixed default so
  // recovery preserves the model identity recorded on that run.
  if (body.storyMaterialEnrichment) {
    body = {
      ...body,
      storyMaterialEnrichment: normalizeProviderStoryMaterialItemIDs(
        downgradeUnverifiedProviderRecipeReferences(body.storyMaterialEnrichment, body.recipe),
      ) as StoryMaterialEnrichment,
    };
  }
  const validationError = validateRequest(body);
  if (validationError) {
    return errorResponse("invalid_request", validationError, 400);
  }
  const intimacyCompatibilityError = validateAudienceCompatibility(body.recipe?.project?.contentRating, normalizeIntimacyRating(body.recipe?.project?.intimacyRating));
  if (intimacyCompatibilityError) {
    return errorResponse("invalid_audience_compatibility", intimacyCompatibilityError, 422);
  }
  body = { ...body, recipe: { ...body.recipe, project: { ...body.recipe.project, intimacyRating: normalizeIntimacyRating(body.recipe.project.intimacyRating) } } };
  const db = dependencies.createAdminClient?.() ?? admin();
  // Current clients must identify the concrete Outline and canonical project
  // lineage. Validate against the real schema (local_project_id + lineage_id)
  // before rate limiting, run creation, or any billable work.
  if (!body.outline_id || !body.project_lineage_id) {
    return errorResponse("planning_identity_required", "outline_id and project_lineage_id are required", 400);
  }
  const { data: outlineRow, error: outlineError } = await db
    .from("outlines")
    .select("id, user_id, local_project_id, lineage_id, source_recipe_hash, story_arc_id")
    .eq("id", body.outline_id)
    .maybeSingle();
  if (outlineError) return errorResponse("db_error", "Could not verify outline ownership", 500);
  if (!outlineRow) return errorResponse("outline_not_found", "outline_id does not reference an existing outline", 400);
  if (outlineRow.user_id !== user.id) return errorResponse("outline_not_owned", "outline_id does not belong to the authenticated user", 403);
  if (String(outlineRow.local_project_id).toLowerCase() !== String(body.recipe.project.id).toLowerCase()) {
    return errorResponse("outline_wrong_project", "outline_id does not belong to the supplied project identity", 400);
  }
  if (!outlineRow.lineage_id || String(outlineRow.lineage_id).toLowerCase() !== String(body.project_lineage_id).toLowerCase()) {
    return errorResponse("outline_lineage_mismatch", "outline_id lineage does not match the supplied project_lineage_id", 400);
  }
  const provenance = await recipeProvenance(body.recipe);
  if (outlineRow.source_recipe_hash && outlineRow.source_recipe_hash !== provenance.sourceRecipeHash) {
    const { count } = await db.from("outline_sections").select("id", { count: "exact", head: true })
      .eq("outline_id", body.outline_id).neq("status", "deleted");
    if ((count ?? 0) > 0) return errorResponse("recipe_provenance_conflict", "Recipe changed after sections were planned; start a fresh outline or edit the existing recipe.", 409);
  }
  // Estimates are read-only: they use the authenticated entitlement and
  // canonical model pricing, but never create a run, provider attempt, usage
  // event, ledger entry, or rate-limit log.
  if (body.estimate_only === true) {
    // Estimates must use the same production route as execution. Persisted
    // runs are handled below before routing so recovery keeps their identity.
    body = applyProductionPlanningPath(body);
    const selectedModel = await new SupabaseGenerationModelStore(db).getEnabledModelById(
      body.modelID?.trim() || LEGACY_PLANNING_MODEL_ID,
    );
    if (!selectedModel) {
      return errorResponse("model_unavailable", `Selected outline model is unavailable: ${body.modelID ?? LEGACY_PLANNING_MODEL_ID}`, 422);
    }
    try {
      const entitlement = await new SupabaseCreditStore(db).loadOrDefault(user.id);
      const extractionModel = body.planningPath === INTEGRATED_BLUEPRINT_PATH
        ? await getEnabledPricedModelByProviderModel(db, INTEGRATED_EXTRACTION_PROVIDER_MODEL, "text_generation")
        : undefined;
      if (body.planningPath === INTEGRATED_BLUEPRINT_PATH && !extractionModel) {
        return errorResponse("model_unavailable", `Integrated extraction model is unavailable: ${INTEGRATED_EXTRACTION_PROVIDER_MODEL}`, 422);
      }
      if (body.planningPath !== INTEGRATED_BLUEPRINT_PATH && selectedModel.id.startsWith("gpt-5.4")) {
        return errorResponse("model_unavailable", "GPT-5.4 is not part of the new outline pipeline; select another creative model.", 422);
      }
      const delegated = body.planningPath !== INTEGRATED_BLUEPRINT_PATH ? await resolveDelegatedModels(db, selectedModel.id) : undefined;
      const estimate = estimateOutlinePlanningCost(body, selectedModel, entitlement, extractionModel ?? undefined, true, delegated);
      return corsResponse(JSON.stringify({
        estimated_credits: estimate.estimatedCredits,
        lower_bound_credits: estimate.lowerBoundCredits,
        upper_bound_credits: estimate.upperBoundCredits,
        available_credits: estimate.availableCredits,
        projected_balance: estimate.projectedBalance,
        allowed: estimate.allowed,
        model: estimate.model,
        expected_stages: estimate.expectedStages,
      }), { status: 200 });
    } catch (error) {
      console.error("[outline-from-recipe] estimate failed", error);
      return errorResponse("estimate_unavailable", "Outline pricing could not be estimated", 503);
    }
  }

  const generationCredential = dependencies.generationCredential ??
    Deno.env.get("OPENAI_API_KEY") ?? Deno.env.get("XAI_API_KEY") ?? "";
  if (!generationCredential) return errorResponse("not_configured", "No generation provider is configured", 500);
  // PR 7: calculate both identities BEFORE checkRateLimit so reconnects
  // can short-circuit without consuming a rate-limit slot or logging.
  // Existing historical rows may use the pre-model fingerprint; new rows
  // persist the canonical body with an explicit model.
  const incomingBody = body;
  let identityResolution = await resolvePlanningRequestIdentity(incomingBody);
  let { canonicalBody, identity, lookupKeys } = identityResolution;
  // PR 7: resolve an existing matching idempotent run first. If the
  // current request's idempotency key is already bound to a run with the
  // same fingerprint, reconnect to it (no rate limit, no log entry). If
  // the fingerprint differs, reject as 409 idempotency_conflict. This is
  // the idempotency-safe path for app reconnects / worker retries /
  // iOS suggestion-status polling that re-submits the same request after
  // a transient network failure.
  const existingResult = await db
    .from("outline_suggestion_runs")
    .select("id, status, request_fingerprint, lease_expires_at, error_code, suggestions, warnings, error, diagnostics, planning_state, story_material, story_blueprint, story_blueprint_raw_response, planning_path, credit_cost_charged, remaining_credits, request_json, created_at, updated_at, completed_at, attempt_count")
    .eq("user_id", user.id)
    .in("idempotency_key", lookupKeys)
    .maybeSingle();
  let existing = existingResult.data;
  const existingError = existingResult.error;
  if (existingError) {
    console.error("[outline-from-recipe] existing-run resolve failed", existingError);
    return errorResponse("db_error", existingError.message ?? "Could not resolve existing run", 500);
  }
  if (existing) {
    identityResolution = await resolvePlanningRequestIdentity(incomingBody, existing);
    ({ canonicalBody, identity, lookupKeys } = identityResolution);
    if (existing.request_fingerprint && !identityResolution.acceptedFingerprints.has(existing.request_fingerprint)) {
      return errorResponse(
        "idempotency_conflict",
        "The idempotency key is already bound to a different suggestion request",
        409,
      );
    }
    try {
      const labelReplay = await recoverSettledAllocationLabelFailure(db, user.id, existing);
      if (labelReplay) return corsResponse(JSON.stringify(suggestionRunResponse(labelReplay)), { status: 200 });
    } catch (error) {
      console.error("[outline-from-recipe] saved allocation replay failed", error);
      return errorResponse("recovery_state_unavailable", "Could not restore the saved outline; retry sync", 503);
    }
    if (await isRecoverableIntegratedExtractionRun(db, user.id, existing)) {
      const priorState = existing.planning_state ?? {};
      const recoveredState = priorState.phase === "extraction_in_progress"
        ? {
          ...priorState,
          phase: "extraction_pending",
          nextAction: "integrated-blueprint-extraction-global",
          extractionRecoveryStrategy: "bounded_source_batches",
        }
        : priorState;
      const recoveredDiagnostics = {
        ...(existing.diagnostics ?? {}),
        integratedExtractionRecoveryCount: Number(existing.diagnostics?.integratedExtractionRecoveryCount ?? 0) + 1,
        stage: "integrated_extraction_terminal_recovery_pending",
        recoveryState: "terminal_recovery_pending",
      };
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        planning_state: recoveredState,
        diagnostics: recoveredDiagnostics,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not recover integrated extraction", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({
        ...suggestionRunResponse(existing),
        status: "pending",
        errorCode: null,
        error: null,
        diagnostics: recoveredDiagnostics,
        planningState: recoveredState,
      }), { status: 200 });
    }
    if (isRetryableSemanticVerificationFailure(existing)) {
      const recoveredDiagnostics = {
        ...(existing.diagnostics ?? {}),
        semanticRetryCount: Number(existing.diagnostics?.semanticRetryCount ?? 0) + 1,
        stage: "semantic_reverification_retry_pending",
      };
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending", error_code: null, error: null, completed_at: null,
        lease_owner: null, lease_expires_at: null, diagnostics: recoveredDiagnostics,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not retry semantic verification", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({ ...suggestionRunResponse(existing), status: "pending", errorCode: null, error: null, diagnostics: recoveredDiagnostics }), { status: 200 });
    }
    if (isRetryableSemanticRepairFailure(existing)) {
      const recoveredDiagnostics = {
        ...(existing.diagnostics ?? {}),
        semanticRecoveryAttempts: Number(existing.diagnostics?.semanticRecoveryAttempts ?? 0) + 1,
        stage: "semantic_repair_recovery_pending",
      };
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        diagnostics: recoveredDiagnostics,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not recover failed semantic repair", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({ ...suggestionRunResponse(existing), status: "pending", errorCode: null, error: null, diagnostics: recoveredDiagnostics }), { status: 200 });
    }
    if (isRetryableStoryMaterialFailure(existing)) {
      // This exact request failed before billing. Requeue the same run under
      // the same idempotency identity so the repaired server can retry it
      // without creating a duplicate run or charging twice.
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed").eq("credit_cost_charged", 0);
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not retry failed suggestion run", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(
        JSON.stringify({
          run_id: existing.id,
          status: "pending",
          suggestions: existing.suggestions,
          warnings: existing.warnings,
          errorCode: null,
          error: null,
          diagnostics: existing.diagnostics,
          storyMaterialEnrichment: existing.story_material,
          created_at: existing.created_at,
          updated_at: new Date().toISOString(),
          completed_at: null,
          creditCostCharged: existing.credit_cost_charged,
          remainingCredits: existing.remaining_credits,
          sourceRecipe: existing.request_json?.recipe ?? null,
        }),
        { status: 200 },
      );
    }
    if (isRetryablePlanningCheckpointFailure(existing)) {
      const recoveredDiagnostics = {
        ...(existing.diagnostics ?? {}),
        planningRecoveryAttempts: Number(existing.diagnostics?.planningRecoveryAttempts ?? 0) + 1,
        stage: "planning_checkpoint_recovery_pending",
        recoveryState: "planning_checkpoint_recovery_pending",
      };
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        diagnostics: recoveredDiagnostics,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not recover planning checkpoint", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // Explicit reconnect only: no automatic paid retry is scheduled by the
      // failure handler, and the pending claim remains race-safe.
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({ ...suggestionRunResponse(existing), status: "pending", errorCode: null, error: null, diagnostics: recoveredDiagnostics }), { status: 200 });
    }
    if (isRetryableInsufficientCreditFailure(existing)) {
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not resume after adding credits", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({ ...suggestionRunResponse(existing), status: "pending", errorCode: null, error: null }), { status: 200 });
    }
    if (isRetryableExpansionFailure(existing)) {
      const { error: retryError } = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        attempt_count: (existing.attempt_count ?? 0) + 1,
      }).eq("id", existing.id).eq("status", "failed");
      if (retryError) return errorResponse("db_error", retryError.message ?? "Could not resume expansion", 500);
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
      return corsResponse(JSON.stringify({ ...suggestionRunResponse(existing), status: "pending", errorCode: null, error: null }), { status: 200 });
    }
    if (!existing) {
      return errorResponse("db_error", "Could not resolve existing suggestion run", 500);
    }
    if (existing.status === "running" || existing.status === "pending") {
      const reclaimed = await reclaimExpiredSuggestionRun(db, existing);
      if (reclaimed) {
        const authoritative = await loadAuthoritativeSuggestionRun(db, existing.id);
        if (!authoritative) {
          return errorResponse(
            "recovery_state_unavailable",
            "Could not read the authoritative recovered suggestion state; retry the request.",
            503,
          );
        }
        existing = authoritative;
      }
    }
    if (!existing) {
      return errorResponse("recovery_state_unavailable", "Could not read the authoritative recovered suggestion state; retry the request.", 503);
    }
    if (existing.status === "pending") {
      // Reconnects and continuation POSTs do not consume another rate-limit
      // slot or request-log entry. The pending claim makes this race-safe.
      const recoveredBody = await recoverPersistedPlanningBody(db, existing);
      // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
      EdgeRuntime.waitUntil(runSuggestionJob(existing.id, recoveredBody, user.id, generationCredential, existing.attempt_count ?? 0, authHeader));
    }
    // Reconnect: return existing run status. Skip checkRateLimit + logRequest
    // so a stray reconnect does NOT consume a rate-limit slot or produce
    // a duplicate request-log entry.
    return corsResponse(
      JSON.stringify(suggestionRunResponse(existing)),
      { status: 200 },
    );
  }
  // PR 7: only NEW logical requests reach checkRateLimit. Reconnects were
  // handled by the resolve-existing path above; this is a fresh
  // outline-from-recipe request with a brand-new idempotency key.
  const storyShapeError = await freshStoryShapePreflight(db, canonicalBody, user.id, outlineRow);
  if (storyShapeError) return storyShapeError;
  // Apply the production route only after the existing-run lookup. This
  // preserves the identity and planning path of an older TestFlight run while
  // ensuring every new request fingerprints and persists the effective path.
  identityResolution = await resolvePlanningRequestIdentity(applyProductionPlanningPath(canonicalBody));
  ({ canonicalBody, identity, lookupKeys } = identityResolution);
  body = canonicalBody;
  // Rebase exact, unchanged default text from older iOS builds for NEW
  // runs only, before billing. Preserve project edits, deleted beats, and
  // original idempotency identity for matching reconnects to earlier runs.
  if (/^a0000001-0000-0000-0000-0000000000[0-9]{2}$/i.test(body.arcTemplate.id)) {
    const { data: catalogTemplate, error: catalogError } = await db
      .from("story_arc_templates")
      .select("name, description, beats")
      .eq("id", body.arcTemplate.id)
      .maybeSingle();
    if (catalogError) {
      console.error("[outline-from-recipe] catalog lookup failed", catalogError.message);
    } else if (catalogTemplate && Array.isArray(catalogTemplate.beats)) {
      body = { ...body, arcTemplate: canonicalizeLegacyArcTemplate(
        body.arcTemplate,
        { ...catalogTemplate, beats: catalogTemplate.beats as TemplateBeatDefault[] },
      ) };
    }
  }
  const selectedModel = await new SupabaseGenerationModelStore(db).getEnabledModelById(body.modelID!);
  if (!selectedModel) {
    return errorResponse("model_unavailable", `Selected outline model is unavailable: ${body.modelID}`, 422);
  }
  if (body.planningPath !== INTEGRATED_BLUEPRINT_PATH) {
    if (selectedModel.id.startsWith("gpt-5.4")) {
      return errorResponse("model_unavailable", "GPT-5.4 is not part of the new outline pipeline; select another creative model.", 422);
    }
    try { await resolveDelegatedModels(db, selectedModel.id); }
    catch { return errorResponse("model_unavailable", "Required delegated outline model is unavailable", 422); }
  }
  const rateResult = await checkRateLimit(userClient, user.id);
  if (!rateResult.allowed) {
    return corsResponse(
      JSON.stringify({
        errorCode: "rate_limited",
        retryAfterSeconds: rateResult.retryAfterSeconds,
      }),
      {
        status: 429,
        headers: { "Retry-After": String(rateResult.retryAfterSeconds ?? 60) },
      },
    );
  }
  const insert = await db.from("outline_suggestion_runs").insert({
    user_id: user.id,
    project_id: body.recipe.project.id,
    // PR 4: persist canonical lineage on the run so future resume / repair /
    // ownership queries can reconcile local project UUID drift against the
    // canonical lineage. Legacy callers may send undefined; the column
    // allows null and the server-side ownership check has already passed
    // (or was skipped because outline_id was also absent).
    project_lineage_id: body.project_lineage_id ?? null,
    idempotency_key: identity.key,
    request_fingerprint: identity.fingerprint,
    request_json: body,
    planning_path: body.planningPath ?? "legacy_v1",
    planning_state: freshOutlinePlanningState(body),
    status: "pending",
  }).select("id, status, created_at, updated_at, suggestions, warnings, error_code, error, credit_cost_charged, remaining_credits, request_json").maybeSingle();

  // PR 7: track whether this is a fresh insert (eligible for logRequest)
  // or a 23505 race-fallback (reconnect, NOT eligible). Upfront resolve
  // already short-circuited reconnects; 23505 here means two clients raced
  // past the upfront check at the same microsecond.
  const isFreshInsert = !insert.error && !!insert.data;
  let run: any = insert.data;
  if (insert.error) {
    if (insert.error.code !== "23505") {
      return errorResponse("db_error", insert.error.message ?? "Could not create suggestion run", 500);
    }
    const existing = await db.from("outline_suggestion_runs")
      .select("id, status, created_at, updated_at, suggestions, warnings, error_code, error, diagnostics, planning_state, story_material, story_blueprint, planning_path, credit_cost_charged, remaining_credits, request_json, lease_expires_at, attempt_count, request_fingerprint")
      .eq("user_id", user.id).eq("idempotency_key", identity.key).single();
    if (existing.error || !existing.data) return errorResponse("db_error", existing.error?.message ?? "Could not resolve suggestion run", 500);
    run = existing.data;
    const raceIdentity = await resolvePlanningRequestIdentity(incomingBody, run);
    if (run.request_fingerprint && !raceIdentity.acceptedFingerprints.has(run.request_fingerprint)) {
      return errorResponse("idempotency_conflict", "The idempotency key is already bound to a different suggestion request", 409);
    }
    const stale = run.status === "running" && run.lease_expires_at && new Date(run.lease_expires_at).getTime() < Date.now();
    const resumableExpansionFailure = isRetryableExpansionFailure(run);
    const resumableSemanticRepairFailure = isRetryableSemanticRepairFailure(run);
    const resumableSemanticVerificationFailure = isRetryableSemanticVerificationFailure(run);
    if (stale) {
      if (await reclaimExpiredSuggestionRun(db, run)) {
        const authoritative = await loadAuthoritativeSuggestionRun(db, run.id);
        if (!authoritative) {
          return errorResponse(
            "recovery_state_unavailable",
            "Could not read the authoritative recovered suggestion state; retry the request.",
            503,
          );
        }
        run = authoritative;
      }
    } else if (resumableExpansionFailure || resumableSemanticRepairFailure || resumableSemanticVerificationFailure) {
      const recoveredDiagnostics = resumableSemanticRepairFailure || resumableSemanticVerificationFailure
        ? { ...(run.diagnostics ?? {}), semanticRecoveryAttempts: Number(run.diagnostics?.semanticRecoveryAttempts ?? 0) + 1, stage: "semantic_repair_recovery_pending" }
        : run.diagnostics;
      const reclaimed = await db.from("outline_suggestion_runs").update({
        status: "pending",
        error_code: null,
        error: null,
        completed_at: null,
        lease_owner: null,
        lease_expires_at: null,
        ...(recoveredDiagnostics ? { diagnostics: recoveredDiagnostics } : {}),
        attempt_count: (run.attempt_count ?? 0) + 1,
      }).eq("id", run.id).eq("status", "failed");
      if (!reclaimed.error) run.status = "pending";
    }
  }
  if (!run) {
    return errorResponse("db_error", "Could not create or resolve suggestion run", 500);
  }
  // PR 7: log the request exactly once per NEW logical suggestion request.
  // Fresh inserts (the first POST with a given idempotency_key) get one
  // "queued" entry; reconnects (upfront resolve hit) and 23505
  // race-fallbacks do NOT log so the rate-limit counter does not double
  // count duplicates. logRequest failure is non-fatal — the worker still
  // runs the job; checkRateLimit counts entries so a transient log
  // failure could allow one extra request through the limit window.
  if (isFreshInsert) {
    try {
      await logRequest(db, user.id, "queued", undefined, selectedModel);
    } catch (logError) {
      console.error("[outline-from-recipe] logRequest failed", logError);
    }
  }
  // A pending duplicate may be the only way to restart a worker lost during
  // suspension. The pending claim inside runSuggestionJob makes this race-safe.
  if (run.status === "pending") {
    // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
    const recoveredBody = await recoverPersistedPlanningBody(db, run);
    // @ts-ignore - EdgeRuntime is globally available in Supabase Edge Runtime
    EdgeRuntime.waitUntil(runSuggestionJob(run.id, recoveredBody, user.id, generationCredential, run.attempt_count ?? 0, authHeader));
  }
  return corsResponse(
    JSON.stringify({
      run_id: run.id,
      status: run.status,
      suggestions: run.suggestions,
      warnings: run.warnings,
      errorCode: run.error_code,
      error: run.error,
      creditCostCharged: run.credit_cost_charged,
      remainingCredits: run.remaining_credits,
      created_at: run.created_at,
      updated_at: run.updated_at,
    }),
    { status: 202 },
  );
}

Deno.serve((req) => handleOutlineSuggestionRequest(req));
