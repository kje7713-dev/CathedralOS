import type { PlannedContinuity } from "../_shared/planned-continuity.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { canonicalUUID } from "../_shared/uuid.ts";
import { deriveRecipeObligations, obligationCoverage } from "../outline-from-recipe/_recipe_obligations.ts";
export { canonicalUUID };

// Durable Accept All worker. The iOS client submits the complete suggestion
// batch once, then polls this job. Embedding remains the canonical pipeline,
// but the loop now runs on the server rather than inside a view Task.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
};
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
const MAX_ACCEPTED_SECTIONS = 200;
const NOVEL_LENGTH_CONTRACT = {
  planning_format: "novel",
  target_word_count: 115000,
  target_word_count_min: 115000,
  target_word_count_max: 125000,
} as const;
const CONTAINER_WORD_RANGES: Record<string, [number, number]> = {
  beat: [58, 192],
  moment: [154, 385],
  vignette: [231, 692],
  microScene: [308, 692],
  scene: [615, 1385],
  developedScene: [1154, 2308],
  setPiece: [1538, 3846],
  sceneSequence: [2308, 5385],
  shortStory: [1923, 6154],
  chapter: [2308, 6154],
  episode: [3846, 11538],
};

const ALLOWED_POVS = new Set([
  "firstPerson",
  "secondPerson",
  "thirdPersonLimited",
  "thirdPersonOmniscient",
]);

type Section = {
  id: string;
  position: number;
  title: string;
  summary: string;
  sourceSuggestionID?: string | null;
  expandedSummaryOverride?: string | null;
  coreSummary?: string | null;
  expandedSummary?: string | null;
  plannedContinuity?: PlannedContinuity;
  container?: string | null;
  pov?: string | null;
  terminalBeat?: string | null;
  entryState?: string | null;
  dramaticEvent?: string | null;
  resultingChange?: string | null;
  terminalState?: string | null;
  storyArcBeatID?: string | null;
  targetWords?: number | null;
  targetWordsMin?: number | null;
  targetWordsMax?: number | null;
  recipeRequirementIDs?: string[] | null;
  blueprintSectionID?: string | null;
};
type CanonicalRecipe = Record<string, unknown>;
export function missingRequiredRecipeObligationIDs(recipe: CanonicalRecipe, sections: Array<{ id?: unknown; recipe_requirement_ids?: unknown; recipeRequirementIDs?: unknown }>): string[] {
  const obligations = deriveRecipeObligations(recipe);
  const effectiveByID = new Map<string, { recipeRequirementIDs: string[] }>();
  for (const section of sections) {
    const id = section.id == null ? crypto.randomUUID() : canonicalUUID(String(section.id));
    effectiveByID.set(id, {
      recipeRequirementIDs: Array.isArray(section.recipe_requirement_ids)
        ? section.recipe_requirement_ids as string[]
        : Array.isArray(section.recipeRequirementIDs)
        ? section.recipeRequirementIDs as string[]
        : [],
    });
  }
  return obligationCoverage(Array.from(effectiveByID.values()), obligations).missingRequired.map((obligation) => obligation.id);
}
class MissingRecipeObligationsError extends Error { readonly code = "missing_recipe_obligations"; }
type RequestBody = {
  outline_id: string;
  project_id: string;
  // PR 13 (recipe-to-acceptance recovery arc): canonical stableLineageID
  // of the project owning this outline. Optional for backward compat with
  // clients that have not yet migrated; when present, the server validates
  // that it matches the Outline's persisted lineage. When absent, the
  // server logs the gap and skips the lineage-match check.
  project_lineage_id?: string | null;
  idempotency_key: string;
  source_recipe_json: CanonicalRecipe;
  /** Optional authoritative blueprint from the isolated integrated planner. */
  story_blueprint?: Record<string, unknown> | null;
  planning_path?: string | null;
  suggestion_run_id?: string | null;
  /** Set by the server when this accept job writes a snapshot revision. */
  acceptance_contract_version?: 1;
  sections: Section[];
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
}
function errorResponse(code: string, message: string, status: number) {
  return response({ errorCode: code, message }, status);
}

export function lineageMismatchResponse(
  projectLineageID: string | null | undefined,
  outlineLineageID: string | null | undefined,
): Response | null {
  if (
    projectLineageID != null &&
    outlineLineageID != null &&
    canonicalUUID(projectLineageID) !== canonicalUUID(String(outlineLineageID))
  ) {
    return errorResponse(
      "lineage_mismatch",
      "project_lineage_id does not match outline.lineage_id",
      409,
    );
  }
  return null;
}
export function isUUID(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}
function admin() {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );
}

function isCanonicalRecipe(value: unknown): value is CanonicalRecipe {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const recipe = value as CanonicalRecipe;
  const pack = recipe.promptPack;
  return (recipe.schema === "cathedralos.prompt_pack_export" ||
    recipe.schema === "cathedralos.story_packet") &&
    typeof recipe.version === "number" &&
    !!recipe.project && typeof recipe.project === "object" &&
    !!pack && typeof pack === "object" &&
    typeof (pack as Record<string, unknown>).id === "string" &&
    typeof (pack as Record<string, unknown>).name === "string";
}

function canonicalizeJSON(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJSON);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, canonicalizeJSON(child)]),
    );
  }
  return value;
}

export async function hashCanonicalRecipe(
  recipe: CanonicalRecipe,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify(canonicalizeJSON(recipe)),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * PR 12 (recipe-to-acceptance recovery arc): canonical server-side request
 * fingerprint for Accept All idempotency. Stable canonical JSON serialization
 * of the immutable review, excluding the lookup key and advisory positions.
 * The accepted array order is authoritative. A repeat tap after a refresh
 * can see a different starting offset; the persisted IDs keep their prior
 * order, while rearranging the actual request array remains a conflict.
 */
export async function computeRequestFingerprint(body: RequestBody): Promise<string> {
  const { idempotency_key: _ignored, sections, ...rest } = body;
  const orderedSections = sections.map(({ position: _advisoryPosition, ...section }) => section);
  const bytes = new TextEncoder().encode(
    JSON.stringify(canonicalizeJSON({ ...rest, sections: orderedSections })),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

type SavedSuggestion = Partial<Section> & {
  sectionID?: string;
  plannedWordRange?: { minWords: number; maxWords: number; targetWords?: number | null };
};

/** Preserve the locked core from the reviewed artifact. Older clients did not
 * send a planner section key or either summary; an exact, unique match is safe
 * to hydrate for them, while modern clients select using the stable source key. */
export function hydrateReviewedSections(
  sections: Section[], source: SavedSuggestion[], requireExact = false,
): Section[] {
  const seen = new Set<SavedSuggestion>();
  return sections.map(({ plannedContinuity: _untrustedPlan, ...submitted }) => {
    const sameBeat = (saved: SavedSuggestion) =>
      String(saved.storyArcBeatID ?? "").toLowerCase() === String(submitted.storyArcBeatID ?? "").toLowerCase();
    const exactMatches = source.filter((saved) => submitted.sourceSuggestionID
      ? (saved.sectionID ?? saved.blueprintSectionID) === submitted.sourceSuggestionID
      : sameBeat(saved) && saved.title === submitted.title &&
        (saved.summary === submitted.summary || saved.expandedSummary === submitted.summary));
    if (exactMatches.length !== 1) {
      if (requireExact || submitted.sourceSuggestionID) throw new Error("Selection is not a unique section in the saved suggestion run");
      return submitted;
    }
    const saved = exactMatches[0];
    if (!sameBeat(saved) || seen.has(saved)) throw new Error("Selection changes its reviewed beat or repeats a saved section");
    seen.add(saved);
    // Current review UI has no edit affordance. Only an explicit override
    // on a verified selection is an edit; a stale echo must not change prose.
    const expanded = submitted.expandedSummaryOverride ?? saved.expandedSummary ?? saved.summary ?? submitted.summary;
    const range = saved.plannedWordRange;
    const { sourceSuggestionID: _selectedID, expandedSummaryOverride: _edit, ...reviewed } = submitted;
    return {
      ...reviewed,
      title: saved.title ?? reviewed.title,
      summary: expanded,
      coreSummary: saved.coreSummary ?? null,
      expandedSummary: expanded,
      // Only the reviewed server-owned artifact may attach planned state.
      // An explicit edit invalidates the extracted plan for that section.
      ...(!submitted.expandedSummaryOverride && saved.plannedContinuity ? { plannedContinuity: saved.plannedContinuity } : {}),
      container: saved.container ?? reviewed.container,
      dramaticEvent: saved.dramaticEvent ?? reviewed.dramaticEvent,
      resultingChange: saved.resultingChange ?? reviewed.resultingChange,
      targetWords: range ? (range.targetWords ?? Math.trunc((range.minWords + range.maxWords) / 2)) : reviewed.targetWords,
      targetWordsMin: range?.minWords ?? reviewed.targetWordsMin,
      targetWordsMax: range?.maxWords ?? reviewed.targetWordsMax,
    };
  });
}

async function hydrateFromOwnedSuggestionRun(
  db: ReturnType<typeof admin>, body: RequestBody, userID: string,
  outlineLineage: string | null, requireExact = false,
): Promise<RequestBody | Response> {
  if (!body.suggestion_run_id) {
    return body.sections.some((s) => s.sourceSuggestionID)
      ? errorResponse("missing_suggestion_run", "A saved suggestion run is required for selected sections", 400)
      : { ...body, sections: body.sections.map(({ plannedContinuity: _untrustedPlan, ...section }) => section) };
  }
  const { data: saved, error } = await db.from("outline_suggestion_runs")
    .select("id,project_id,request_json,status,suggestions")
    .eq("id", body.suggestion_run_id).eq("user_id", userID).maybeSingle();
  if (error) return errorResponse("db_error", "Could not read the saved suggestion run", 500);
  if (!saved ||
      String(saved.project_id).toLowerCase() !== body.project_id.toLowerCase() ||
      String(saved.request_json?.outline_id ?? "").toLowerCase() !== body.outline_id.toLowerCase() ||
      (outlineLineage != null && String(saved.request_json?.project_lineage_id ?? "").toLowerCase() !== outlineLineage.toLowerCase()) ||
      (saved.status !== "completed" && saved.status !== "failed") ||
      !Array.isArray(saved.suggestions)) {
    return errorResponse("suggestion_run_mismatch", "Saved suggestion run does not belong to this outline or is not reviewable", 409);
  }
  try {
    if (!isCanonicalRecipe(saved.request_json?.recipe) ||
        await hashCanonicalRecipe(saved.request_json.recipe) !== await hashCanonicalRecipe(body.source_recipe_json)) {
      return errorResponse("suggestion_recipe_mismatch", "Saved suggestion run used a different recipe", 409);
    }
    return { ...body, sections: hydrateReviewedSections(body.sections, saved.suggestions, requireExact) };
  } catch (_) {
    return errorResponse("suggestion_selection_mismatch", "Selection does not match the saved suggestion run", 409);
  }
}

type AcceptanceArcBeat = { id: string; story_arc_id: string };
type AcceptanceArcOwner = {
  id: string;
  user_id: string;
  local_project_id: string;
  lineage_id: string | null;
};

export function singleArcForReviewedBeats(
  requestedIDs: readonly string[], beats: readonly AcceptanceArcBeat[],
): string | null {
  const requested = new Set(requestedIDs.map(canonicalUUID));
  if (requested.size === 0) return null;
  const beatMap = new Map(beats.map((beat) => [canonicalUUID(beat.id), canonicalUUID(beat.story_arc_id)]));
  const first = beatMap.get(requested.values().next().value ?? "");
  if (!first || [...requested].some((id) => beatMap.get(id) !== first)) return null;
  return first;
}

export function matchesReviewedArcOwner(
  arc: AcceptanceArcOwner | null,
  arcID: string,
  userID: string,
  projectID: string,
  lineageID: string | null,
): boolean {
  return arc != null && lineageID != null && arc.lineage_id != null &&
    canonicalUUID(arc.id) === canonicalUUID(arcID) &&
    canonicalUUID(arc.user_id) === canonicalUUID(userID) &&
    canonicalUUID(arc.local_project_id) === canonicalUUID(projectID) &&
    canonicalUUID(arc.lineage_id) === canonicalUUID(lineageID);
}

/** Called only after selecting and hydrating an exact owned saved plan. */
export async function bindUnlinkedReviewedArc(
  db: ReturnType<typeof admin>,
  target: { outlineID: string; userID: string; localProjectID: string; lineageID: string | null; arcID: string },
): Promise<{ linked: boolean; error?: string }> {
  const { outlineID, userID, localProjectID, lineageID, arcID } = target;
  if (lineageID == null) return { linked: false };
  const { data: arc, error: arcError } = await db.from("story_arcs")
    .select("id,user_id,local_project_id,lineage_id")
    .eq("id", arcID).eq("user_id", userID).maybeSingle();
  if (arcError) return { linked: false, error: arcError.message };
  if (!matchesReviewedArcOwner(arc, arcID, userID, localProjectID, lineageID)) {
    return { linked: false };
  }
  const { data: linked, error: linkError } = await db.from("outlines")
    .update({ story_arc_id: arcID })
    .eq("id", outlineID).eq("user_id", userID)
    .eq("local_project_id", localProjectID).eq("lineage_id", lineageID)
    .is("story_arc_id", null).select("story_arc_id").maybeSingle();
  if (linkError) return { linked: false, error: linkError.message };
  if (linked?.story_arc_id === arcID) return { linked: true };
  // Never overwrite a concurrent writer. Proceed only if it attached this
  // exact same owned arc to this exact outline.
  const { data: current, error: currentError } = await db.from("outlines")
    .select("story_arc_id").eq("id", outlineID).eq("user_id", userID)
    .eq("local_project_id", localProjectID).eq("lineage_id", lineageID).maybeSingle();
  if (currentError) return { linked: false, error: currentError.message };
  return { linked: current?.story_arc_id === arcID };
}

export function acceptedSectionReceipt(request: unknown): string[] | null {
  const sections = (request as Partial<RequestBody> | null)?.sections;
  if (!Array.isArray(sections) || sections.length === 0 || sections.some((s) => !isUUID(s?.id))) return null;
  return [...new Set(sections.map((s) => canonicalUUID(s.id)))];
}

export async function acceptedSectionContentReceipt(rows: Array<{
  id: string;
  position: number;
  core_summary: string | null;
  expanded_summary: string | null;
}>) {
  async function digest(text: string | null): Promise<string | null> {
    if (text == null) return null;
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Promise.all(rows.map(async (row) => ({
    id: canonicalUUID(row.id),
    position: row.position,
    core_digest: await digest(row.core_summary),
    expanded_digest: await digest(row.expanded_summary),
  })));
}

async function freezeOutlineRecipe(
  db: ReturnType<typeof admin>,
  outlineID: string,
  recipe: CanonicalRecipe,
): Promise<void> {
  const hash = await hashCanonicalRecipe(recipe);
  const { data: outline, error: readError } = await db.from("outlines")
    .select("source_recipe_hash").eq("id", outlineID).single();
  if (readError || !outline) {
    throw new Error(
      `Could not read outline provenance: ${
        readError?.message ?? "outline not found"
      }`,
    );
  }
  if (outline.source_recipe_hash && outline.source_recipe_hash !== hash) {
    throw new Error(
      "outline already has immutable recipe provenance with a different hash",
    );
  }
  if (outline.source_recipe_hash) return;
  const pack = recipe.promptPack as Record<string, unknown>;
  const { error } = await db.from("outlines").update({
    source_recipe_json: recipe,
    source_recipe_hash: hash,
    source_recipe_version: recipe.version,
    source_prompt_pack_id: pack.id,
    source_prompt_pack_name: pack.name,
  }).eq("id", outlineID).is("source_recipe_hash", null);
  if (error) {
    throw new Error(
      `Could not freeze outline recipe provenance: ${error.message}`,
    );
  }
}
async function authenticate(req: Request) {
  const auth = req.headers.get("Authorization");
  if (!auth) return null;
  const client = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    {
      global: { headers: { Authorization: auth } },
      auth: { persistSession: false },
    },
  );
  const { data: { user } } = await client.auth.getUser();
  return user ? { auth, user } : null;
}
export function validate(body: RequestBody): string | null {
  if (
    !body || !isUUID(body.outline_id) || typeof body.project_id !== "string" ||
    body.project_id.length === 0
  ) return "outline_id and project_id are required";
  if (
    body.project_lineage_id != null &&
    typeof body.project_lineage_id !== "string"
  ) return "project_lineage_id must be a string when present";
  if (
    typeof body.idempotency_key !== "string" ||
    body.idempotency_key.length < 1 || body.idempotency_key.length > 1000
  ) return "idempotency_key is required";
  if (body.suggestion_run_id != null && !isUUID(body.suggestion_run_id)) {
    return "suggestion_run_id must be a UUID when present";
  }
  if (!isCanonicalRecipe(body.source_recipe_json)) {
    return "source_recipe_json must be a canonical recipe payload";
  }
  if (
    !Array.isArray(body.sections) || body.sections.length < 1 ||
    body.sections.length > MAX_ACCEPTED_SECTIONS
  ) return `sections must contain 1-${MAX_ACCEPTED_SECTIONS} items`;
  const usedIDs = new Set<string>();
  for (const section of body.sections) {
    if (
      !isUUID(section.id) || !Number.isInteger(section.position) ||
      typeof section.title !== "string" || !section.title ||
      typeof section.summary !== "string" || !section.summary
    ) return "invalid section payload";
    const canonicalID = canonicalUUID(section.id);
    if (usedIDs.has(canonicalID)) return "duplicate section ID";
    usedIDs.add(canonicalID);
    if (section.expandedSummaryOverride != null &&
        (!section.sourceSuggestionID || typeof section.expandedSummaryOverride !== "string" ||
         !section.expandedSummaryOverride.trim() || section.expandedSummaryOverride.length > 6000)) {
      return "expandedSummaryOverride requires an owned section selection and nonempty text";
    }
    if (
      section.container != null && !ALLOWED_CONTAINERS.has(section.container)
    ) return "invalid section container";
    if (section.pov != null && !ALLOWED_POVS.has(section.pov)) {
      return "invalid section pov";
    }
    if (section.storyArcBeatID != null && !isUUID(section.storyArcBeatID)) {
      return "invalid story arc beat ID";
    }
    if (body.planning_path === "integrated_blueprint_v1" &&
      (section.storyArcBeatID == null || !isUUID(section.storyArcBeatID))) {
      return "integrated sections require a valid Story Arc beat ID";
    }
    if (
      section.recipeRequirementIDs != null && (
        !Array.isArray(section.recipeRequirementIDs) ||
        section.recipeRequirementIDs.length > 50 ||
        section.recipeRequirementIDs.some((id) =>
          typeof id !== "string" || id.length < 1 || id.length > 100
        )
      )
    ) return "invalid recipe requirement IDs";
  }
  return null;
}
export function sectionRow(
  section: Section,
  outlineID: string,
  position: number,
) {
  return {
    id: section.id,
    outline_id: outlineID,
    parent_id: null,
    position,
    title: section.title,
    summary: section.summary,
    container: section.container ?? null,
    pov: section.pov ?? null,
    terminal_beat: section.terminalBeat ?? null,
    entry_state: section.entryState ?? null,
    dramatic_event: section.dramaticEvent ?? null,
    resulting_change: section.resultingChange ?? null,
    terminal_state: section.terminalState ?? null,
    story_arc_beat_id: section.storyArcBeatID ?? null,
    target_words: section.targetWords ?? Math.round(((CONTAINER_WORD_RANGES[section.container ?? ""] ?? [615, 1385])[0] + (CONTAINER_WORD_RANGES[section.container ?? ""] ?? [615, 1385])[1]) / 2),
    target_words_min: section.targetWordsMin ?? (CONTAINER_WORD_RANGES[section.container ?? ""] ?? [615, 1385])[0],
    target_words_max: section.targetWordsMax ?? (CONTAINER_WORD_RANGES[section.container ?? ""] ?? [615, 1385])[1],
    recipe_requirement_ids: section.recipeRequirementIDs ?? [],
    status: "draft",
  };
}

export interface LengthContract {
  planning_format: string;
  target_word_count: number;
  target_word_count_min: number;
  target_word_count_max: number;
  projected_word_count: number;
}

/**
 * PR 14 (recipe-to-acceptance recovery arc): recompute the Outline-level
 * projected_word_count from the resulting complete generation-bearing
 * Outline. Counts leaves only (sections that have no children) so grouping
 * parents like chapters are not double-counted against their scenes.
 *
 * Retry safety: re-running this against the same set of section ids does
 * not inflate the total (the leaves are a property of the stored rows,
 * not of the in-flight batch).
 */
export async function fetchLeafSectionTotals(
  db: ReturnType<typeof admin>,
  outlineID: string,
): Promise<{
  projectedWordCount: number;
  targetWordCountMin: number;
  targetWordCountMax: number;
}> {
  // Leaves = sections with no children referencing them as parent_id.
  // We project target_words / target_words_min / target_words_max so the
  // per-leaf container-derived numbers sum into the Outline-level totals.
  const { data, error } = await db.from("outline_sections")
    .select("id,parent_id,target_words,target_words_min,target_words_max,status")
    .eq("outline_id", outlineID)
    .not("status", "eq", "deleted");
  if (error) {
    throw new Error(`Could not read outline sections for length recompute: ${error.message}`);
  }
  const rows = data ?? [];
  const childIDs = new Set<string>();
  for (const row of rows) {
    if (row.parent_id) childIDs.add(row.parent_id);
  }
  let projected = 0;
  let min = 0;
  let max = 0;
  for (const row of rows) {
    if (childIDs.has(row.id)) continue; // skip grouping parents
    projected += Number(row.target_words ?? 0);
    min += Number(row.target_words_min ?? 0);
    max += Number(row.target_words_max ?? 0);
  }
  return { projectedWordCount: projected, targetWordCountMin: min, targetWordCountMax: max };
}

export function buildLengthContract(
  sections: Array<{ container?: string | null }>,
): {
  outline: LengthContract;
  sections: Array<
    { targetWords: number; targetWordsMin: number; targetWordsMax: number }
  >;
} {
  const targets = sections.map((section) => {
    const [min, max] = CONTAINER_WORD_RANGES[section.container ?? ""] ??
      [615, 1385];
    return { min, max, target: (min + max) / 2 };
  });
  const projected = Math.round(
    targets.reduce((sum, value) => sum + value.target, 0),
  );
  return {
    outline: { ...NOVEL_LENGTH_CONTRACT, projected_word_count: projected },
    sections: targets.map(({ min, max, target }) => ({
      targetWords: Math.round(target),
      targetWordsMin: min,
      targetWordsMax: max,
    })),
  };
}

class SavedAcceptanceNeedsStoryShape extends Error {}

export async function normalizeStoryArcBeatIDs(
  db: ReturnType<typeof admin>,
  sections: Section[],
) {
  const requestedIDs = [
    ...new Set(
      sections
        .map((section) => section.storyArcBeatID)
        .filter((id): id is string => Boolean(id))
        .map(canonicalUUID),
    ),
  ];
  if (!requestedIDs.length) return sections;

  const { data, error } = await db.from("story_arc_beats").select("id").in(
    "id",
    requestedIDs,
  );
  if (error) {
    throw new Error(`Could not validate story arc beats: ${error.message}`);
  }
  const validIDs = new Set(
    (data ?? []).map((row) => canonicalUUID(String(row.id))),
  );
  const missing = requestedIDs.filter((id) => !validIDs.has(id));
  if (missing.length > 0) {
    // Never silently erase the macro-to-section contract. The caller must
    // sync the owning arc first; accepting with NULL would make generation
    // lose Story Arc Context while reporting a successful outline.
    throw new SavedAcceptanceNeedsStoryShape(
      "story_shape_beats_missing: Story arc beat linkage is unavailable",
    );
  }
  return sections;
}

export function mergeSectionsByCanonicalID(
  existing: Record<string, unknown>[],
  replacements: Record<string, unknown>[],
): Record<string, unknown>[] {
  const byID = new Map(
    existing.map((section) => [canonicalUUID(String(section.id)), section]),
  );
  for (const replacement of replacements) {
    byID.set(canonicalUUID(String(replacement.id)), replacement);
  }
  return Array.from(byID.values());
}

async function latestCommittedAcceptanceID(db: ReturnType<typeof admin>, outlineID: string, userID: string): Promise<string | null> {
  const { data: latest, error } = await db.from("outline_accept_runs").select("id")
    .eq("outline_id", outlineID).eq("user_id", userID).eq("status", "completed")
    .not("completed_at", "is", null)
    .order("completed_at", { ascending: false })
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error("Could not determine the latest acceptance revision");
  return latest?.id == null ? null : canonicalUUID(String(latest.id));
}

export async function mergeSectionsIntoSnapshot(
  db: ReturnType<typeof admin>,
  request: RequestBody,
  userID: string,
  runID: string,
) {
  // Read/merge/write with an optimistic revision check: another device's
  // completed snapshot write must not be overwritten by an older copy.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: snapshot, error: snapshotError } = await db.from(
      "project_snapshots",
    )
      .select("id,snapshot_json,updated_at")
      .eq("user_id", userID)
      .eq("local_project_id", request.project_id)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (snapshotError) {
      throw new Error(
        `Could not read project snapshot: ${snapshotError.message}`,
      );
    }
    if (!snapshot) {
      throw new Error(
        `Could not update project snapshot: no snapshot found for project ${request.project_id}`,
      );
    }
    const latestRevision = await latestCommittedAcceptanceID(db, request.outline_id, userID);
    if (latestRevision !== canonicalUUID(runID)) return null; // A newer worker owns publication.
    const { data: rows, error: rowsError } = await db.from("outline_sections")
      .select(
        "id,position,title,summary,core_summary,expanded_summary,container,pov,terminal_beat,entry_state,dramatic_event,resulting_change,terminal_state,status,parent_id,story_arc_beat_id,target_words,target_words_min,target_words_max,recipe_requirement_ids",
      )
      .eq("outline_id", request.outline_id)
      .neq("status", "deleted");
    const incomingIDs = new Set(request.sections.map((section) => canonicalUUID(section.id)));
    if (rowsError || rows?.filter((row) => incomingIDs.has(canonicalUUID(String(row.id)))).length !== incomingIDs.size) {
      throw new Error(`Could not read all accepted sections: ${rowsError?.message ?? "section count mismatch"}`);
    }
    const payload = structuredClone(snapshot.snapshot_json) as Record<
      string,
      unknown
    >;
    const outlines = Array.isArray(payload.outlines)
      ? payload.outlines as Record<string, unknown>[]
      : [];
    let outline = outlines.find((candidate) =>
      canonicalUUID(String(candidate.id)) === canonicalUUID(request.outline_id)
    );
    // The canonical link may have been repaired before accepting even when
    // the snapshot already had an outline shell. Never republish a null/stale
    // link from that shell over the authoritative relational outline.
    const { data: committedOutline, error: outlineError } = await db.from("outlines")
      .select("id,name,local_project_id,lineage_id,story_arc_id")
      .eq("id", request.outline_id).eq("user_id", userID).maybeSingle();
    if (outlineError || !committedOutline) throw new Error("Could not read the accepted outline");
    if (!outline) {
      outline = {
        id: committedOutline.id,
        name: committedOutline.name,
        localProjectID: committedOutline.local_project_id,
        lineageID: committedOutline.lineage_id,
        storyArcID: committedOutline.story_arc_id,
        sections: [],
      };
      outlines.push(outline);
      payload.outlines = outlines;
    }
    outline.storyArcID = committedOutline.story_arc_id;
    const requiredBeats = (rows ?? []).filter((row) => incomingIDs.has(canonicalUUID(String(row.id))))
      .flatMap((row) => row.story_arc_beat_id ? [String(row.story_arc_beat_id)] : []);
    if (committedOutline.story_arc_id && !snapshotIncludesShape(payload, committedOutline.story_arc_id, requiredBeats)) {
      // A fresh device restores only the snapshot, not standalone arc/beat rows.
      const { data: shape, error: shapeError } = await db.from("story_arcs")
        .select("id,local_project_id,lineage_id,template_id,customizations,story_arc_beats(id,position,role,label,details)")
        .eq("id", committedOutline.story_arc_id).eq("user_id", userID)
        .eq("local_project_id", committedOutline.local_project_id).maybeSingle();
      if (shapeError || !shape || canonicalUUID(String(shape.lineage_id ?? "")) !==
          canonicalUUID(String(committedOutline.lineage_id ?? ""))) {
        throw new Error("Could not read the confirmed Story Shape");
      }
      const beats = (shape.story_arc_beats ?? []).sort((a, b) => a.position - b.position);
      const arc = {
        id: shape.id, localProjectID: shape.local_project_id, lineageID: shape.lineage_id,
        templateID: shape.template_id, customizationsData: JSON.stringify(shape.customizations ?? {}), beats,
      };
      const arcs = Array.isArray(payload.storyArcs) ? payload.storyArcs as Record<string, unknown>[] : [];
      payload.storyArcs = [...arcs.filter((item) => canonicalUUID(String(item?.id)) !== canonicalUUID(String(arc.id))), arc];
      if (!snapshotIncludesShape(payload, shape.id, requiredBeats)) throw new Error("Confirmed Story Shape is missing accepted beats");
    }
    const existing = Array.isArray(outline.sections)
      ? outline.sections as Record<string, unknown>[]
      : [];
    const alreadyPublished = canonicalUUID(String(outline.acceptanceRevision ?? "")) === latestRevision;
    const existingByID = new Map(existing.map((section) => [canonicalUUID(String(section.id)), section]));
    const replacements = (rows ?? []).filter((row) =>
      incomingIDs.has(canonicalUUID(String(row.id))) ||
      (row.status === "accepted" && !existingByID.has(canonicalUUID(String(row.id))))
    ).map((row) => ({
      id: canonicalUUID(String(row.id)),
      position: row.position,
      title: row.title,
      summary: row.summary,
      coreSummary: row.core_summary,
      expandedSummary: row.expanded_summary,
      container: row.container,
      pov: row.pov,
      terminalBeat: row.terminal_beat,
      entryState: row.entry_state,
      dramaticEvent: row.dramatic_event,
      resultingChange: row.resulting_change,
      terminalState: row.terminal_state,
      status: row.status,
      parentID: row.parent_id == null ? null : canonicalUUID(String(row.parent_id)),
      storyArcBeatID: row.story_arc_beat_id == null
        ? null
        : canonicalUUID(String(row.story_arc_beat_id)),
      targetWords: row.target_words,
      targetWordsMin: row.target_words_min,
      targetWordsMax: row.target_words_max,
      recipeRequirementIDs: Array.isArray(row.recipe_requirement_ids)
        ? row.recipe_requirement_ids
        : [],
    }));
    outline.acceptanceRevision = latestRevision;
    // Current relational rows include deliberate edits from the matching
    // revision. Keep snapshot-only fields, never stale receipt fields.
    const repair = replacements.map((saved) => {
      const shown = existingByID.get(saved.id);
      return alreadyPublished && shown ? { ...shown, ...saved } : saved;
    });
    outline.sections = mergeSectionsByCanonicalID(existing, repair).sort((
      a,
      b,
    ) => Number(a.position ?? 0) - Number(b.position ?? 0));
    const { data: updated, error: updateError } = await db.from("project_snapshots").update({
      snapshot_json: payload,
    }).eq("id", snapshot.id).eq("user_id", userID)
      .eq("updated_at", snapshot.updated_at).select("snapshot_json").maybeSingle();
    if (updateError) {
      throw new Error(
        `Could not update project snapshot: ${updateError.message}`,
      );
    }
    if (updated) return updated.snapshot_json;
  }
  throw new Error("Project snapshot revision changed during acceptance; retry with the latest snapshot");
}

function snapshotIncludesShape(snapshot: unknown, arcID: string, requiredBeats: string[]): boolean {
  const arcs = (snapshot as { storyArcs?: unknown } | null)?.storyArcs;
  if (!Array.isArray(arcs)) return false;
  const arc = arcs.find((candidate) => canonicalUUID(String(candidate?.id)) === canonicalUUID(arcID));
  if (!Array.isArray(arc?.beats)) return false;
  const available = new Set(arc.beats.map((beat: { id?: string }) => canonicalUUID(String(beat?.id))));
  return requiredBeats.every((beat) => available.has(canonicalUUID(beat)));
}

export async function snapshotIncludesReceipt(
  snapshot: unknown, outlineID: string, receipt: Awaited<ReturnType<typeof acceptedSectionContentReceipt>>,
  revision?: string, shape?: { id: string | null; requiredBeats: string[]; sectionBeats?: Map<string, string> },
): Promise<boolean> {
  const outlines = (snapshot as { outlines?: unknown } | null)?.outlines;
  if (!Array.isArray(outlines) || receipt.length === 0) return false;
  const outline = outlines.find((candidate) => canonicalUUID(String(candidate?.id)) === canonicalUUID(outlineID));
  if (!isUUID(outline?.acceptanceRevision) || !Array.isArray(outline.sections)) return false;
  if (revision && canonicalUUID(outline.acceptanceRevision) !== canonicalUUID(revision)) return false;
  if (shape && canonicalUUID(String(outline.storyArcID ?? "")) !== canonicalUUID(shape.id ?? "")) return false;
  if (shape?.id && !snapshotIncludesShape(snapshot, shape.id, shape.requiredBeats)) return false;
  const byID = new Map(outline.sections.map((section: any) => [canonicalUUID(String(section?.id)), section]));
  const matches = [];
  for (const expected of receipt) {
    const section: any = byID.get(expected.id);
    if (!section || section.position !== expected.position || section.status === "deleted") return false;
    if (shape?.sectionBeats &&
        canonicalUUID(String(section.storyArcBeatID ?? "")) !== (shape.sectionBeats.get(expected.id) ?? "")) return false;
    matches.push({
      id: expected.id, position: expected.position,
      core_summary: typeof section.coreSummary === "string" ? section.coreSummary : null,
      expanded_summary: typeof section.expandedSummary === "string" ? section.expandedSummary : null,
    });
  }
  const observed = await acceptedSectionContentReceipt(matches);
  return observed.every((section, index) =>
    section.core_digest === receipt[index].core_digest && section.expanded_digest === receipt[index].expanded_digest
  );
}

export function shouldStartAcceptanceWorker(run: {
  status: string; worker_lease_expires_at?: string | null; updated_at: string;
}, now = Date.now()): boolean {
  return run.status === "pending" || (run.status === "running" &&
    (run.worker_lease_expires_at != null
      ? Date.parse(run.worker_lease_expires_at) <= now
      : Date.parse(run.updated_at) <= now - 15 * 60 * 1000));
}

function startAcceptanceWorker(runID: string, userID: string) {
  // @ts-ignore EdgeRuntime is globally available in Supabase Edge Runtime.
  EdgeRuntime.waitUntil(runJob(runID, userID));
}

async function markWorkerNeedsRetry(
  db: ReturnType<typeof admin>, runID: string, userID: string, workerToken: string, detail: string,
) {
  const { error } = await db.from("outline_accept_runs").update({
    status: "failed",
    error: detail.slice(0, 2000),
    completed_at: new Date().toISOString(),
    worker_token: null,
    worker_lease_expires_at: null,
  }).eq("id", runID).eq("user_id", userID).eq("status", "running").eq("worker_token", workerToken);
  if (error) throw new Error(`Could not publish acceptance result: ${error.code}`);
}

async function runJob(runID: string, userID: string) {
  const db = admin();
  const workerToken = crypto.randomUUID();
  const { data: claimed, error: claimError } = await db.rpc(
    "claim_outline_accept_run_leased",
    { p_run_id: runID, p_user_id: userID, p_worker_token: workerToken },
  );
  if (claimError) console.error("[accept-outline-sections] could not claim acceptance", claimError.code);
  if (claimError || !claimed?.[0]) return;
  const request = claimed[0].request_json as RequestBody;
  try {
    if (!request || validate(request)) {
      await markWorkerNeedsRetry(db, runID, userID, workerToken,
        "saved_accept_request_invalid: The saved draft needs to be reopened before retrying.");
      return;
    }
    // Recipe requirement IDs are an internal audit index, not permission to
    // withhold the user's generated outline. Persist the authored sections and
    // retain any coverage gap for diagnostics; Accept All must not turn a
    // provider metadata omission into a customer-visible failure.
    const normalizedSections = (await normalizeStoryArcBeatIDs(
      db,
      request.sections,
    )).map((section) => ({
      ...section,
      id: canonicalUUID(section.id),
    }));
    const normalizedRequest = { ...request, sections: normalizedSections };

    // PR 15 (recipe-to-acceptance recovery arc): delegate the
    // authoritative writes (recipe provenance freeze + section upsert +
    // outline length recompute + run-completion mark) to one
    // PostgreSQL transaction via commit_outline_accept_run(...). If any
    // step raises inside the RPC, the transaction rolls back and the
    // function returns status="failed". Retries of the same run/request
    // are idempotent because position assignment reads max(existing)+1
    // and the section upsert is ON CONFLICT DO UPDATE.
    // PR 15: compute recipe hash + extract provenance fields inline
    // (this file has hashCanonicalRecipe but no recipeProvenance helper).
    const recipeObj = normalizedRequest.source_recipe_json as unknown as {
      version?: number;
      promptPack?: { id?: string; name?: string };
    };
    const recipeHash = await hashCanonicalRecipe(
      normalizedRequest.source_recipe_json as CanonicalRecipe,
    );
    const sectionsPayload = normalizedSections.map((s) => ({
      id: s.id,
      position: s.position,
      title: s.title,
      summary: s.summary,
      core_summary: s.coreSummary ?? null,
      expanded_summary: s.expandedSummary ?? s.summary,
      container: s.container,
      pov: s.pov,
      terminal_beat: s.terminalBeat,
      entry_state: s.entryState,
      dramatic_event: s.dramaticEvent,
      resulting_change: s.resultingChange,
      terminal_state: s.terminalState,
      story_arc_beat_id: s.storyArcBeatID,
      target_words: s.targetWords,
      target_words_min: s.targetWordsMin,
      target_words_max: s.targetWordsMax,
      recipe_requirement_ids: s.recipeRequirementIDs ?? [],
      blueprint_section_id: s.blueprintSectionID ?? null,
    }));
    const commitArgs = {
        p_run_id: runID,
        p_user_id: userID,
        p_worker_token: workerToken,
        p_outline_id: normalizedRequest.outline_id,
        p_recipe_hash: recipeHash,
        p_recipe_version: Number(recipeObj.version ?? 0),
        p_recipe_prompt_pack_id: String(recipeObj.promptPack?.id ?? ""),
        p_recipe_prompt_pack_name: String(recipeObj.promptPack?.name ?? ""),
        p_source_recipe_json: normalizedRequest.source_recipe_json,
        p_sections: sectionsPayload,
        ...(normalizedRequest.planning_path === "integrated_blueprint_v1"
          ? {
            p_suggestion_run_id: normalizedRequest.suggestion_run_id,
            p_planning_path: normalizedRequest.planning_path,
            p_story_blueprint: normalizedRequest.story_blueprint,
          }
          : {}),
      };
    const { data: commitResult, error: commitError } = await db.rpc("commit_outline_accept_run_leased", commitArgs);
    // A failed transport may hide a committed transaction. Preserve the row
    // as-is; the next owned receipt pull gets the truth or reclaims the lease.
    if (commitError) throw new Error(`Acceptance confirmation unavailable: ${commitError.code}`);
    const commit = (Array.isArray(commitResult) ? commitResult[0] : commitResult) ?? {};
    if (commit.status === "superseded") return;
    if (commit.status === "failed") {
      const code = String(commit.sqlstate ?? "");
      if (!code || /^(08|40|53|55|57|58)/.test(code)) {
        throw new Error(`Transient acceptance transaction error: ${code}`);
      }
      await markWorkerNeedsRetry(db, runID, userID, workerToken,
        `Atomic Accept All commit failed: ${commit.error ?? "unknown"}`);
      return;
    }
    if (commit.status !== "completed") throw new Error("Acceptance receipt missing");
    // The relational commit already marked the run completed transactionally.
    // Do not reverse it or move completed_at if the derivative write fails;
    // a later owned status pull can publish the accepted rows without replay.
    try {
      await mergeSectionsIntoSnapshot(db, normalizedRequest, userID, runID);
    } catch (err) {
      console.error("[accept-outline-sections] completed receipt still needs snapshot publication", err);
    }
  } catch (err) {
    if (err instanceof SavedAcceptanceNeedsStoryShape) {
      try {
        await markWorkerNeedsRetry(db, runID, userID, workerToken, err.message);
        return;
      } catch (_) {
        // The same owned status pull can retry discovery on a transient DB error.
      }
    }
    console.error("[accept-outline-sections] acceptance worker interrupted", err);
  }
}

export async function lookupAcceptanceStatus(
  db: ReturnType<typeof admin>, userID: string, params: URLSearchParams,
  kick = startAcceptanceWorker,
): Promise<Response> {
  const suggestionRunID = params.get("suggestion_run_id");
  const runID = params.get("run_id");
  if (suggestionRunID !== null ? !isUUID(suggestionRunID) : !isUUID(runID)) {
    return errorResponse("invalid_request", "A valid run_id or suggestion_run_id is required", 400);
  }
  const owned = () => db.from("outline_accept_runs").select(
    "id,outline_id,status,sections_total,sections_done,sections_failed,error,created_at,updated_at,completed_at,request_json,worker_lease_expires_at",
  ).eq("user_id", userID);
  // A cold device knows only the saved suggestion, not its acceptance job ID.
  // Prefer a committed receipt over a later, unsuccessful duplicate request.
  const bySuggestion = () => owned().ilike("request_json->>suggestion_run_id", suggestionRunID!)
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1);
  let result = suggestionRunID
    ? await bySuggestion().eq("status", "completed").maybeSingle()
    : await owned().eq("id", runID!).maybeSingle();
  if (suggestionRunID && !result.error && !result.data) {
    result = await bySuggestion().in("status", ["pending", "running"]).maybeSingle();
  }
  const { data: run, error } = result;
  if (error) return errorResponse("accept_status_unavailable", "Could not read acceptance state", 503);
  if (!run) return suggestionRunID
    ? response({ accepted: false })
    : errorResponse("not_found", "accept run not found", 404);
  if (shouldStartAcceptanceWorker(run)) kick(run.id, userID);
  const receiptIDs = run.status === "completed" ? acceptedSectionReceipt(run.request_json) : null;
  let receiptContent = null;
  if (receiptIDs) {
    const { data: rows, error: receiptError } = await db.from("outline_sections")
      .select("id,position,core_summary,expanded_summary,story_arc_beat_id")
      .eq("outline_id", run.outline_id).in("id", receiptIDs).neq("status", "deleted");
    if (receiptError) return errorResponse("db_error", "Could not verify saved section content", 500);
    // A later explicit delete may remove a completed run's sections. Keep
    // the original ID receipt so the device cannot mistake that for a restore.
    receiptContent = await acceptedSectionContentReceipt(rows ?? []);
    // The relational RPC can complete just before the worker is killed.
    // Repair a missing derivative on a later authenticated receipt pull,
    // using only already accepted DB rows; no planning job is started.
    if (receiptContent.length === receiptIDs.length && run.request_json?.acceptance_contract_version === 1) {
      const request = run.request_json as RequestBody;
      try {
        const latest = await latestCommittedAcceptanceID(db, request.outline_id, userID);
        if (latest === canonicalUUID(run.id)) {
          const [{ data: snapshot, error: readSnapshotError }, { data: outline, error: readOutlineError }] =
            await Promise.all([
              db.from("project_snapshots").select("snapshot_json").eq("user_id", userID)
                .eq("local_project_id", request.project_id).order("updated_at", { ascending: false })
                .limit(1).maybeSingle(),
              db.from("outlines").select("story_arc_id")
                .eq("id", request.outline_id).eq("user_id", userID).maybeSingle(),
            ]);
          if (readSnapshotError || readOutlineError || !snapshot || !outline) throw new Error("Snapshot receipt source unavailable");
          const sectionBeats = new Map<string, string>((rows ?? []).map((row) => [
            canonicalUUID(String(row.id)), canonicalUUID(String(row.story_arc_beat_id ?? "")),
          ]));
          const requiredBeats = [...new Set(sectionBeats.values())].filter(Boolean);
          const shape = { id: outline.story_arc_id, requiredBeats, sectionBeats };
          if (!await snapshotIncludesReceipt(snapshot.snapshot_json, request.outline_id, receiptContent, run.id, shape)) {
            const published = await mergeSectionsIntoSnapshot(db, request, userID, run.id);
            if (!await snapshotIncludesReceipt(published, request.outline_id, receiptContent, run.id, shape)) {
              throw new Error("Saved acceptance changed during snapshot publication");
            }
          }
        }
      } catch (err) {
        console.error("[accept-outline-sections] committed snapshot pull repair failed", err);
        // On a cold device, keep the review visible until its publication is
        // retrievable. A known run still reports its committed receipt.
        if (suggestionRunID) return errorResponse("accept_sync_pending", "Outline saved; sync not ready yet", 503);
      }
    }
  }
  return response({
    ...(suggestionRunID ? { accepted: run.status === "completed" } : {}),
    outline_id: run.outline_id,
    run_id: run.id,
    status: run.status,
    sections_total: run.sections_total,
    sections_done: run.sections_done,
    sections_failed: run.sections_failed,
    error: run.error,
    created_at: run.created_at,
    updated_at: run.updated_at,
    completed_at: run.completed_at,
    accepted_section_ids: receiptIDs,
    accepted_section_content: receiptContent,
    acceptance_revision: run.status === "completed" && run.request_json?.acceptance_contract_version === 1 ? run.id : null,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return response({}, 204);
  if (req.method !== "GET" && req.method !== "POST") {
    return errorResponse("method_not_allowed", "GET or POST required", 405);
  }
  const identity = await authenticate(req);
  if (!identity) {
    return errorResponse("not_authenticated", "Invalid token", 401);
  }
  const db = admin();
  if (req.method === "GET") {
    return await lookupAcceptanceStatus(db, identity.user.id, new URL(req.url).searchParams);
  }
  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return errorResponse("invalid_request", "Body must be JSON", 400);
  }
  const validationError = validate(body);
  if (validationError) {
    return errorResponse("invalid_request", validationError, 400);
  }
  // PR 13: complete ownership-graph validation in a single pass.
  //   - outline.user_id == auth.uid()
  //   - outline exists
  //   - outline.lineage_id (when set) == body.project_lineage_id (when set)
  //   - outline.story_arc_id (when set) owns every non-null section.storyArcBeatID
  //   - source_recipe_json.project.id == body.project_id
  // The pre-existing section UUID collision check (every submitted id may
  // only already belong to THIS same Outline/user) is performed inside
  // runJob() against the live outline_sections table because the user's
  // request body is JSON-only and we cannot trust a pre-checked client.
  const { data: ownedOutline, error: ownedError } = await db.from("outlines")
    .select("id,user_id,local_project_id,lineage_id,story_arc_id")
    .eq("id", body.outline_id)
    .eq("user_id", identity.user.id)
    .maybeSingle();
  if (ownedError) {
    return errorResponse("db_error", ownedError.message, 500);
  }
  if (!ownedOutline) {
    return errorResponse("not_found", "outline not found", 404);
  }
  // PR 13: lineage match (when both sides are present).
  const lineageMismatch = lineageMismatchResponse(
    body.project_lineage_id,
    ownedOutline.lineage_id,
  );
  if (lineageMismatch) return lineageMismatch;
  // PR 13: source_recipe_json.project.id must equal body.project_id.
  // CanonicalRecipe is a JSON object typed loosely; treat absent/invalid
  // project.id as a malformed request.
  const recipeProjectId = (body.source_recipe_json as { project?: { id?: unknown } })
    ?.project?.id;
  if (typeof recipeProjectId !== "string" || recipeProjectId.length === 0) {
    return errorResponse(
      "invalid_request",
      "source_recipe_json.project.id is required",
      400,
    );
  }
  if (recipeProjectId !== body.project_id) {
    return errorResponse(
      "recipe_project_mismatch",
      "source_recipe_json.project.id does not match body.project_id",
      409,
    );
  }
  const mayRepairArc = !!body.suggestion_run_id && ownedOutline.story_arc_id == null &&
    body.sections.some((section) => !!section.storyArcBeatID);
  const hydrated = await hydrateFromOwnedSuggestionRun(
    db, body, identity.user.id, ownedOutline.lineage_id, mayRepairArc,
  );
  if (hydrated instanceof Response) return hydrated;
  body = { ...hydrated, acceptance_contract_version: 1 };
  // PR 13: every non-null submitted beat must belong to the outline's
  // linked StoryArc. Only a verified saved selection can fill a missing
  // link. Existing links must never be changed by an acceptance request.
  const submittedBeatIDs = Array.from(new Set(
    body.sections
      .map((s) => s.storyArcBeatID)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .map(canonicalUUID),
  ));
  if (submittedBeatIDs.length > 0) {
    let outlineStoryArcID = ownedOutline.story_arc_id == null
      ? null : canonicalUUID(String(ownedOutline.story_arc_id));
    const noLinkedArc = () => errorResponse(
      "beat_without_arc",
      "Could not verify the Story Shape for this saved plan. The draft is still saved.",
      409,
    );
    if (!outlineStoryArcID && (!mayRepairArc ||
        canonicalUUID(String(ownedOutline.local_project_id)) !== canonicalUUID(body.project_id))) {
      return noLinkedArc();
    }
    const { data: arcBeats, error: arcBeatsError } = await db.from("story_arc_beats")
      .select("id,story_arc_id")
      .in("id", submittedBeatIDs);
    if (arcBeatsError) {
      return errorResponse("db_error", arcBeatsError.message, 500);
    }
    const arcBeatSet = new Set((arcBeats ?? []).map((b) => canonicalUUID(String(b.id))));
    // Missing beats (already validated upstream as malformed UUIDs by
    // validate()).
    for (const id of submittedBeatIDs) {
      if (!arcBeatSet.has(id)) {
        return errorResponse(
          "story_shape_beats_missing",
          "A beat from this saved draft is missing from the synced Story Shape. The draft is still saved.",
          409,
        );
      }
    }
    if (!outlineStoryArcID) {
      // The SwiftData snapshot may omit its link even though the device
      // successfully synced every beat in the paid plan.
      const candidate = singleArcForReviewedBeats(submittedBeatIDs, arcBeats ?? []);
      if (!candidate) return noLinkedArc();
      const repaired = await bindUnlinkedReviewedArc(db, {
        outlineID: body.outline_id,
        userID: identity.user.id,
        localProjectID: ownedOutline.local_project_id,
        lineageID: ownedOutline.lineage_id,
        arcID: candidate,
      });
      if (repaired.error) return errorResponse("db_error", repaired.error, 500);
      if (!repaired.linked) return noLinkedArc();
      outlineStoryArcID = candidate;
    }
    // Foreign-project beat guard: even if the beat UUID is well-formed and
    // exists in the global story_arc_beats table, it must belong to the
    // outline's story_arc_id. Reject any beat whose story_arc_id differs.
    const arcBeatMap = new Map((arcBeats ?? []).map((b) => [
      canonicalUUID(String(b.id)),
      canonicalUUID(String(b.story_arc_id)),
    ]));
    for (const id of submittedBeatIDs) {
      const beatArcID = arcBeatMap.get(id);
      if (beatArcID && beatArcID !== outlineStoryArcID) {
        return errorResponse(
          "beat_foreign_arc",
          `submitted beat ${id} belongs to a different StoryArc`,
          409,
        );
      }
    }
  }
  // PR 12: compute the canonical server-side request fingerprint BEFORE
  // insert. Used to detect idempotency-key reuse with a different request
  // body (HTTP 409 idempotency_conflict) and to bind legacy rows on first
  // matching POST after the migration.
  const fingerprint = await computeRequestFingerprint(body);

  let { data: run, error } = await db.from("outline_accept_runs").insert({
    user_id: identity.user.id,
    outline_id: body.outline_id,
    project_id: body.project_id,
    idempotency_key: body.idempotency_key,
    request_fingerprint: fingerprint,
    request_json: body,
    sections_total: body.sections.length,
  }).select(
    "id,status,created_at,updated_at,request_fingerprint,request_json",
  ).single();
  if (error) {
    // Duplicate (user_id, idempotency_key). Fetch the existing row's
    // fingerprint + stored body to compare against the new request.
    const existing = await db.from("outline_accept_runs").select(
      "id,status,created_at,updated_at,request_fingerprint,request_json",
    ).eq("user_id", identity.user.id).eq(
      "idempotency_key",
      body.idempotency_key,
    ).single();
    if (!existing.data) return errorResponse("db_error", error.message, 500);
    const existingRow = existing.data;

    if (existingRow.request_fingerprint === fingerprint) {
      run = existingRow;
    } else {
      // Some historical rows were written before server hydration, and some
      // predate the request fingerprint entirely. Compare their canonical
      // bodies; do not rebind a mismatching request or switch source artifacts.
      const old = existingRow.request_json as RequestBody;
      let matching = false;
      if (old && Array.isArray(old.sections)) {
        const withRevision = { ...old, acceptance_contract_version: 1 as const };
        matching = await computeRequestFingerprint(withRevision) === fingerprint;
        if (!matching && old.suggestion_run_id && old.suggestion_run_id === body.suggestion_run_id) {
          const upgraded = await hydrateFromOwnedSuggestionRun(db, old, identity.user.id, ownedOutline.lineage_id);
          matching = !(upgraded instanceof Response) &&
            await computeRequestFingerprint({ ...upgraded, acceptance_contract_version: 1 }) === fingerprint;
        }
      }
      if (!matching) return errorResponse(
        "idempotency_conflict",
        "Idempotency key already used with a different request body",
        409,
      );
      if (existingRow.request_fingerprint === null) {
        await db.from("outline_accept_runs").update({ request_fingerprint: fingerprint })
          .eq("id", existingRow.id).eq("user_id", identity.user.id).is("request_fingerprint", null);
      }
      run = existingRow;
    }
  }
  let resolvedRun = run;
  if (!resolvedRun) {
    return errorResponse("db_error", "Could not resolve accept run", 500);
  }
  if (resolvedRun.status === "failed") {
    const { data: retry, error: retryError } = await db.from("outline_accept_runs").update({
      status: "pending",
      sections_done: 0,
      sections_failed: 0,
      error: null,
      completed_at: null,
      worker_token: null,
      worker_lease_expires_at: null,
      worker_attempts: 0,
    }).eq("id", resolvedRun.id).eq("user_id", identity.user.id).eq("status", "failed")
      .select("id,status,created_at,updated_at").maybeSingle();
    if (retryError) return errorResponse("accept_status_unavailable", "Could not retry this acceptance", 503);
    if (retry) resolvedRun = retry;
    else {
      const { data: current, error } = await db.from("outline_accept_runs")
        .select("id,status,created_at,updated_at").eq("id", resolvedRun.id)
        .eq("user_id", identity.user.id).maybeSingle();
      if (error || !current) return errorResponse("accept_status_unavailable", "Could not read acceptance state", 503);
      resolvedRun = current;
    }
  }
  if (resolvedRun.status === "pending") startAcceptanceWorker(resolvedRun.id, identity.user.id);
  return response({
    run_id: resolvedRun.id,
    status: resolvedRun.status,
    created_at: resolvedRun.created_at,
    updated_at: resolvedRun.updated_at,
  }, 202);
});
