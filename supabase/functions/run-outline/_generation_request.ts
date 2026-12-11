import type { LengthMode } from "../generate-story/_credits.ts";

// PR-360-Z: OUTPUT_BUDGETS removed. The container (section.container) now
// owns the output limit — see generate-story's CONTAINER_HARD_CAPS lookup
// and the new max_tokens formula
//   min(containerHardCap, modelMaxOutputTokens ?? containerHardCap ?? 4096).
// The length-mode budget was a legacy signal that pre-dated the container
// taxonomy. OutputBudget is no longer in buildGenerateStoryRequest's
// returned payload.

type JSONObject = Record<string, unknown>;

export type FutureOutlineSection = {
  id?: string;
  position?: number;
  title?: string | null;
  dramatic_event?: string | null;
  resulting_change?: string | null;
  terminal_state?: string | null;
};

/** Build the bounded, trajectory-only context for sections after the current one. */
export function buildFutureOutlineContext(
  current: FutureOutlineSection,
  orderedSections: FutureOutlineSection[],
  maxSections = 8,
): string {
  const currentPosition = Number(current.position ?? 0);
  const future = orderedSections
    .filter((section) => Number(section.position ?? 0) > currentPosition)
    .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
    .slice(0, Math.max(0, Math.min(8, maxSections)));
  if (future.length === 0) return "";

  const lines = [
    "## Future Outline Obligations",
    "",
    "These are future planned outcomes, not current-scene instructions.",
    "Do not dramatize them early or force awkward foreshadowing.",
    "Do not override established canon.",
    "Use them only to avoid discretionary choices that would make an already-planned future outcome impossible or implausible.",
    "If a future obligation requires a later character state or event, preserve a plausible causal path toward it; do not pretend that future state is already true.",
    "The current Section Contract controls what must happen in this scene, subject to established scene-entry canon.",
    "",
  ];
  for (const section of future) {
    lines.push(
      `- ${String(section.title ?? "Untitled section")}`,
      `  Dramatic event: ${String(section.dramatic_event ?? "(none)")}`,
      `  Resulting change: ${String(section.resulting_change ?? "(none)")}`,
      `  Terminal state: ${String(section.terminal_state ?? "(none)")}`,
    );
  }
  return lines.join("\n");
}

/** Match both local and canonical identities for restored/imported projects. */
export function projectSnapshotLookupFilter(
  projectId: string,
  lineageId: unknown,
): string {
  const lineage = String(lineageId ?? "").trim();
  return lineage
    ? `local_project_id.eq.${projectId},lineage_id.eq.${lineage}`
    : `local_project_id.eq.${projectId}`;
}

function objects(value: unknown): JSONObject[] {
  return Array.isArray(value)
    ? value.filter((item): item is JSONObject =>
      !!item && typeof item === "object"
    )
    : [];
}

function selectedByIds(items: unknown, ids: unknown): JSONObject[] {
  const wanted = new Set(Array.isArray(ids) ? ids.map(String) : []);
  return objects(items).filter((item) => wanted.has(String(item.id ?? "")));
}

/** Convert the synced ProjectImportExportPayload into the canonical prompt-pack payload. */
export function buildSourcePayloadJSON(
  snapshot: JSONObject,
): JSONObject {
  const packs = objects(snapshot.promptPacks);
  if (packs.length === 0) {
    throw new Error("project snapshot has no prompt pack");
  }
  const pack = packs[0];
  const setting = snapshot.setting && typeof snapshot.setting === "object"
    ? snapshot.setting as JSONObject
    : {};
  // PR-360-Z: sectionInstruction (the "Outline section: ...\n... " smuggling
  // into promptPack.notes) is GONE. Section context now travels as explicit
  // top-level `sectionTitle` + `sectionSummary` fields on the generate-story
  // request payload (see buildGenerateStoryRequest below). Prompt assembly
  // reads sectionTitle + sectionSummary directly from the body — never from
  // promptPack.notes. This also stops the editor-side annotations
  // (copy / test / draft) from leaking into the LLM prompt via notes.
  const packNotes = String(pack.notes ?? "").trim();

  return {
    schema: "cathedralos.prompt_pack_export",
    version: 1,
    project: snapshot.project,
    setting: { ...setting, included: pack.includeProjectSetting === true },
    selectedCharacters: selectedByIds(
      snapshot.characters,
      pack.selectedCharacterIDs,
    ),
    selectedStorySpark:
      selectedByIds(snapshot.storySparks, [pack.selectedStorySparkID])[0] ??
        null,
    selectedAftertaste:
      selectedByIds(snapshot.aftertastes, [pack.selectedAftertasteID])[0] ??
        null,
    selectedRelationships: selectedByIds(
      snapshot.relationships,
      pack.selectedRelationshipIDs,
    ),
    selectedThemeQuestions: selectedByIds(
      snapshot.themeQuestions,
      pack.selectedThemeQuestionIDs,
    ),
    selectedMotifs: selectedByIds(snapshot.motifs, pack.selectedMotifIDs),
    promptPack: {
      id: pack.id,
      name: pack.name,
      includeProjectSetting: pack.includeProjectSetting === true,
      notes: packNotes,
      instructionBias: pack.instructionBias ?? "",
    },
  };
}

export function buildGenerateStoryRequest(args: {
  snapshot: JSONObject;
  /** Immutable recipe captured when the outline was planned. */
  frozenRecipe?: JSONObject;
  frozenRecipeHash?: string | null;
  recipeObligations?: unknown;
  assignedRecipeRequirementIDs?: unknown;
  futureOutlineContext?: string;
  // `id` is the outline_sections.id (mirrors the chapter_run.start_parent_section_id
  // the run loop passes in). Added in the PR-#327 backend fix-forward so generate-story
  // can persist `outline_section_id` on the generation_outputs row it inserts, which is
  // what the iOS-side `GenerationOutput.outlineSectionID` field expects on sync.
  section: {
    id: string;
    title: string;
    summary: string;
    core_summary?: string | null;
    expanded_summary?: string | null;
    container: string | null;
    pov: string | null;
    terminal_beat: string | null;
    entry_state?: string | null;
    dramatic_event?: string | null;
    resulting_change?: string | null;
    terminal_state?: string | null;
    target_words?: number | null;
    target_words_min?: number | null;
    target_words_max?: number | null;
  };
  projectId: string;
  /** Canonical StoryProject lineage, separate from local_project_id. */
  projectLineageID?: string;
  runId?: string;
  selectedModelId?: string;
  lengthMode: LengthMode;
  // PR-360-Z cleanup pass (Kevin 2026-08-21 17:47 EDT): the 5 Story Arc
  // Context fields were REMOVED from buildGenerateStoryRequest. generate-story
  // now resolves story arc context server-side from body.outline_section_id
  // via fetchOutlineSectionContext. run-outline no longer needs to fetch
  // the arc context separately — single source of truth (server-side).
  // The section type also no longer carries story_arc_beat_id (backend
  // fetches it from outline_sections).
}): JSONObject {
  const payload = args.frozenRecipe ?? buildSourcePayloadJSON(args.snapshot);
  const project = payload.project as JSONObject | undefined;
  const promptPack = payload.promptPack as JSONObject;
  return {
    generationAction: "generate",
    generationLengthMode: args.lengthMode,
    sourcePayloadJSON: payload,
    // These top-level fields are consumed by generate-story. They are derived
    // only from the immutable recipe captured for this outline, never from
    // mutable current project state.
    readingLevel: String(project?.readingLevel ?? ""),
    contentRating: String(project?.contentRating ?? ""),
    intimacyRating: String(project?.intimacyRating ?? "unspecified"),
    audienceNotes: String(project?.audienceNotes ?? ""),
    // Frozen provenance makes every Run All request auditable and prevents
    // later project edits from changing canon for an active outline.
    frozenRecipeHash: args.frozenRecipeHash ?? undefined,
    recipeObligations: args.recipeObligations,
    assignedRecipeRequirementIDs: args.assignedRecipeRequirementIDs,
    futureOutlineContext: args.futureOutlineContext || undefined,
    // PR-360-Z: outputBudget removed. The container (section.container) now
    // owns the output cap via CONTAINER_HARD_CAPS in generate-story. The
    // length-mode budget is no longer sent.
    selectedModelId: args.selectedModelId,
    container: args.section.container ?? "scene",
    pov: args.section.pov ?? "thirdPersonLimited",
    terminalBeat: args.section.terminal_beat ?? undefined,
    sectionEntryState: args.section.entry_state ?? undefined,
    sectionDramaticEvent: args.section.dramatic_event ?? undefined,
    sectionResultingChange: args.section.resulting_change ?? undefined,
    sectionTerminalState: args.section.terminal_state ?? undefined,
    projectID: args.projectId,
    projectLineageID: args.projectLineageID,
    // PR-360-Z Bug A: send BOTH `projectID` (camelCase, what iOS reads)
    // AND `project_id` (snake_case, what run-outline used to send and what
    // generate-story reads via the normalized projectID variable in Commit 1).
    // The backend accepts either; this is belt-and-suspenders while iOS
    // direct generation migrates to canonical sectionTitle + sectionSummary.
    project_id: args.projectId,
    projectName: project?.name ?? "",
    promptPackID: promptPack.id ?? "",
    promptPackName: promptPack.name ?? "",
    outline_section_id: args.section.id,
    // Durable Run All identity. generate-story validates ownership and section
    // membership before applying the durable-job rate-limit class.
    run_id: args.runId,
    // PR-360-Z: canonical explicit section context fields. Replaces the
    // "smuggle section into promptPack.notes" pattern. The prompt assembly
    // reads from these fields directly (with sanitizeTitleForLLM applied
    // to sectionTitle). Both iOS direct generation AND run-outline
    // generation must populate the same canonical fields — iOS is wired
    // up in Commit 4.
    sectionTitle: args.section.title,
    sectionSummary: args.section.summary,
    sectionCoreSummary: args.section.core_summary ?? undefined,
    sectionExpandedSummary: args.section.expanded_summary ?? args.section.summary,
    // Planning intent only. generate-story continues to enforce the
    // container-owned provider hard cap; these fields support planned-vs-
    // actual length telemetry without asking the model to pad prose.
    plannedTargetWords: args.section.target_words ?? undefined,
    plannedTargetWordsMin: args.section.target_words_min ?? undefined,
    plannedTargetWordsMax: args.section.target_words_max ?? undefined,
    // PR-360-Z cleanup pass (Kevin 2026-08-21 17:47 EDT): the 5 Story Arc
    // Context fields were REMOVED from the payload. generate-story resolves
    // them server-side from outline_section_id. The buildSourcePayloadJSON
    // source-payload snapshot is unchanged (still includes the project's
    // prompt pack data — Characters, Themes, etc.).
  };
}

export function generationOutputId(response: unknown): string {
  if (!response || typeof response !== "object") return "";
  return String((response as JSONObject).cloudGenerationOutputID ?? "");
}

/** generate-story owns the debit; the orchestrator only reports its charges. */
export function shouldChargeAtRunCompletion(): boolean {
  return false;
}
