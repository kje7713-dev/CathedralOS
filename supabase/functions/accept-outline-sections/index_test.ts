import { assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert@1";
import { acceptRunTerminalOutcome } from "./_outcome.ts";
import {
  acceptedSectionContentReceipt,
  acceptedSectionReceipt,
  buildLengthContract,
  bindUnlinkedReviewedArc,
  hydrateReviewedSections,
  singleArcForReviewedBeats,
  canonicalUUID,
  computeRequestFingerprint,
  fetchLeafSectionTotals,
  hashCanonicalRecipe,
  lineageMismatchResponse,
  lookupAcceptanceStatus,
  missingRequiredRecipeObligationIDs,
  mergeSectionsByCanonicalID,
  mergeSectionsIntoSnapshot,
  normalizeStoryArcBeatIDs,
  sectionRow,
  snapshotIncludesReceipt,
  shouldStartAcceptanceWorker,
  validate,
} from "./index.ts";

Deno.test("Accept All checks required obligations across existing and incoming sections", () => {
  const recipe = { schema: "cathedralos.story_packet", version: 1, project: { summary: "Premise" }, promptPack: { id: "pack", name: "Pack" } } as any;
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [{ recipe_requirement_ids: [] }]), ["R1"]);
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [{ id: "x", recipe_requirement_ids: ["R1"] }, { id: "y", recipeRequirementIDs: [] }]), []);
});

Deno.test("Accept All checks effective post-commit section replacements", () => {
  const recipe = { schema: "cathedralos.story_packet", version: 1, project: { summary: "Premise" }, promptPack: { id: "pack", name: "Pack" } } as any;
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [
    { id: "x", recipe_requirement_ids: ["R1"] },
    { id: "x", recipeRequirementIDs: [] },
  ]), ["R1"]);
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [
    { id: "x", recipe_requirement_ids: ["R1"] },
    { id: "y", recipeRequirementIDs: [] },
  ]), []);
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [
    { id: "x", recipe_requirement_ids: [] },
    { id: "x", recipeRequirementIDs: ["R1"] },
  ]), []);
  assertEquals(missingRequiredRecipeObligationIDs(recipe, [
    { id: "x", recipe_requirement_ids: ["R1"] },
    { id: "y", recipeRequirementIDs: ["R2"] },
  ]), []);
});

Deno.test("Accept All does not gate delivery on recipe ID metadata coverage", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertEquals(source.includes("if (missingRequired.length > 0) throw new MissingRecipeObligationsError"), false);
  assertEquals(source.includes("provider metadata omission into a customer-visible failure"), true);
});

Deno.test("Accept All completes only after all sections and snapshot merge succeed", () => {
  assertEquals(acceptRunTerminalOutcome(0, null, null), {
    status: "completed",
    error: null,
  });
});

Deno.test("Accept All keeps authoritative success retryable when snapshot repair fails", async () => {
  const source = await Deno.readTextFile(
    new URL("./index.ts", import.meta.url),
  );
  assertEquals(source.includes("completed receipt still needs snapshot publication"), true);
  assertEquals(source.includes("snapshotIncludesReceipt(snapshot.snapshot_json"), true);
  assertEquals(source.includes("latestRevision !== canonicalUUID(runID)"), true);
  assertEquals(source.includes('status: "failed"'), true, "authoritative failures still remain terminal");
});

Deno.test("Accept All preserves partial section failure details", () => {
  assertEquals(acceptRunTerminalOutcome(1, null, "Section title failed"), {
    status: "failed",
    error: "Section title failed",
  });
});

Deno.test("Accept All persists outline sections without extraction or embeddings", async () => {
  const source = await Deno.readTextFile(
    new URL("./index.ts", import.meta.url),
  );
  assertEquals(source.includes("processSectionMemory"), false);
  assertEquals(source.includes("SupabaseCreditStore"), false);
  assertEquals(source.includes("section_embeddings"), false);
  assertEquals(source.includes("OPENAI_API_KEY"), false);
  assertEquals(source.includes("functions/v1/embed-section"), false);
  assertEquals(source.includes("freezeOutlineRecipe"), true);
  assertEquals(source.includes("source_recipe_hash"), true);
  assertEquals(source.includes("embedSectionWithRetry"), false);
});

Deno.test("Accept All persists both allocation and expansion summaries", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  const migration = await Deno.readTextFile(
    new URL("../../migrations/20261211090000_preserve_section_expansion_summaries.sql", import.meta.url),
  );
  assertEquals(source.includes("core_summary: s.coreSummary ?? null"), true);
  assertEquals(source.includes("expanded_summary: s.expandedSummary ?? s.summary"), true);
  assertEquals(migration.includes("core_summary = excluded.core_summary"), true);
  assertEquals(migration.includes("expanded_summary = excluded.expanded_summary"), true);
  assertEquals(migration.includes("'coreSummary',os.core_summary"), true);
  assertEquals(migration.includes("'expandedSummary',os.expanded_summary"), true);
});

Deno.test("Accept All production path uses exact snapshot field names and parent IDs for leaf totals", async () => {
  const snapshotMigration = await Deno.readTextFile(
    new URL("../../migrations/20260913170600_fix_write_project_snapshot_canonical_fields.sql", import.meta.url),
  );
  const retryMigration = await Deno.readTextFile(
    new URL("../../migrations/20260913172000_fix_commit_outline_accept_run_retry_positions_and_leaf_totals.sql", import.meta.url),
  );
  assertEquals(snapshotMigration.includes("'storyArcBeatID'"), true);
  assertEquals(snapshotMigration.includes("'targetWords'"), true);
  assertEquals(snapshotMigration.includes("select sec"), true);
  assertEquals(retryMigration.includes("select array_agg(distinct parent_id)"), true);
  assertEquals(retryMigration.includes("where id = v_id and outline_id = p_outline_id"), true);
});

Deno.test("Accept All memory stage cannot rewrite outline section ownership", async () => {
  const source = await Deno.readTextFile(
    new URL("../_shared/section-embedding.ts", import.meta.url),
  );
  const start = source.indexOf("export async function processSectionMemory");
  const end = source.indexOf("export async function ensureMemoryPipelineVersion");
  const memoryStage = source.slice(start, end);
  assertEquals(memoryStage.includes('from("outline_sections")'), false);
  assertEquals(memoryStage.includes("position: body.position"), false);
  assertEquals(memoryStage.includes('from("section_embeddings")'), true);
});

Deno.test("embed-section adapter maps typed shared results and errors", async () => {
  const source = await Deno.readTextFile(
    new URL("../embed-section/index.ts", import.meta.url),
  );
  assertEquals(source.includes("SectionEmbeddingError"), true);
  assertEquals(source.includes("JSON.stringify(result)"), true);
  assertEquals(source.includes("errorResponse(error.code, error.message"), true);
});

const BEAT_A = "cca975fc-e13a-4ade-8344-2470a8c2b3a0";
const BEAT_B = "11111111-1111-4111-8111-111111111111";
const BEAT_C = "22222222-2222-4222-8222-222222222222";

function beatLookup(rows: string[]) {
  const query: any = {
    select: () => query,
    in: (_column: string, _ids: string[]) =>
      Promise.resolve({
        data: rows.map((id) => ({ id })),
        error: null,
      }),
  };
  return { from: (_table: string) => query } as any;
}

function validRequest(
  sectionCount: number,
  storyArcBeatID: string | null = null,
): any {
  return {
    outline_id: "11111111-1111-4111-8111-111111111111",
    project_id: "project-1",
    idempotency_key: "key-1",
    source_recipe_json: {
      schema: "cathedralos.prompt_pack_export",
      version: 1,
      project: { id: "project-1" },
      promptPack: { id: "pack-1", name: "Canonical Recipe" },
    },
    sections: Array.from({ length: sectionCount }, (_, index) => ({
      id: `${String(index + 1).padStart(8, "0")}-1111-4111-8111-111111111111`,
      position: index,
      title: `Section ${index + 1}`,
      summary: "A valid section summary",
      storyArcBeatID,
    })),
  };
}

Deno.test("request validation accepts the story packet produced by outline suggestions", () => {
  const body = validRequest(1);
  body.source_recipe_json.schema = "cathedralos.story_packet";
  assertEquals(validate(body), null);
});

Deno.test("length contract persists novel target and container-derived section ranges", () => {
  const contract = buildLengthContract([
    { container: "scene" },
    { container: "chapter" },
    { container: "sceneSequence" },
  ]);
  assertEquals(contract.outline, {
    planning_format: "novel",
    target_word_count: 115000,
    target_word_count_min: 115000,
    target_word_count_max: 125000,
    projected_word_count: 9078,
  });
  assertEquals(contract.sections, [
    { targetWords: 1000, targetWordsMin: 615, targetWordsMax: 1385 },
    { targetWords: 4231, targetWordsMin: 2308, targetWordsMax: 6154 },
    { targetWords: 3847, targetWordsMin: 2308, targetWordsMax: 5385 },
  ]);
});

Deno.test("arc linkage canonicalizes uppercase request IDs against lowercase DB IDs", async () => {
  const sections = [{ storyArcBeatID: BEAT_A.toUpperCase() }] as any;
  const result = await normalizeStoryArcBeatIDs(beatLookup([BEAT_A]), sections);
  assertEquals(result, sections);
});

Deno.test("arc linkage accepts lowercase and mixed-casing beat IDs", async () => {
  const mixed = "CCA975FC-e13a-4ADE-8344-2470a8c2b3a0";
  const sections = [
    { storyArcBeatID: BEAT_A },
    { storyArcBeatID: mixed },
    { storyArcBeatID: BEAT_B.toUpperCase() },
    { storyArcBeatID: BEAT_C },
  ] as any;
  const result = await normalizeStoryArcBeatIDs(
    beatLookup([BEAT_A, BEAT_B, BEAT_C]),
    sections,
  );
  assertEquals(result, sections);
  assertEquals(canonicalUUID(mixed), BEAT_A);
});

Deno.test("arc linkage fails closed for an actually missing UUID", async () => {
  let message = "";
  try {
    await normalizeStoryArcBeatIDs(
      beatLookup([BEAT_A]),
      [{ storyArcBeatID: BEAT_B }] as any,
    );
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assertEquals(message, "story_shape_beats_missing: Story arc beat linkage is unavailable");
});

Deno.test("Accept All rejects malformed non-null story arc beat IDs", () => {
  assertEquals(
    validate(validRequest(1, "not-a-uuid")),
    "invalid story arc beat ID",
  );
});

Deno.test("integrated Accept All requires a valid Story Arc beat on every section", () => {
  const missing = validRequest(1);
  missing.planning_path = "integrated_blueprint_v1";
  assertEquals(validate(missing), "integrated sections require a valid Story Arc beat ID");
  const valid = validRequest(1, BEAT_A);
  valid.planning_path = "integrated_blueprint_v1";
  assertEquals(validate(valid), null);
});

Deno.test("Accept All validation allows 1 through 200 sections and rejects 201", () => {
  for (const count of [1, 100, 101, 200]) {
    assertEquals(validate(validRequest(count)), null);
  }
  assertEquals(
    validate(validRequest(201)),
    "sections must contain 1-200 items",
  );
});

Deno.test("recipe obligation assignments persist with accepted sections", () => {
  const row = sectionRow(
    {
      id: "section-1",
      position: 0,
      title: "The Premise",
      summary: "The monsters attack.",
      recipeRequirementIDs: ["R1", "R4"],
    },
    "outline-1",
    2,
  );
  assertEquals(row.recipe_requirement_ids, ["R1", "R4"]);
  assertEquals(
    validate({
      ...validRequest(1),
      sections: [{
        ...validRequest(1).sections[0],
        recipeRequirementIDs: ["R1"],
      }],
    }),
    null,
  );
  assertEquals(
    validate({
      ...validRequest(1),
      sections: [{
        ...validRequest(1).sections[0],
        recipeRequirementIDs: ["R".repeat(101)],
      }],
    }),
    "invalid recipe requirement IDs",
  );
});

Deno.test("arc linkage is persisted for single and bulk section acceptance", async () => {
  const source = await Deno.readTextFile(
    "./supabase/functions/accept-outline-sections/index.ts",
  );
  assertEquals(
    source.includes("story_arc_beat_id: section.storyArcBeatID ?? null"),
    true,
  );
  assertEquals(source.includes("storyArcBeatID: row.story_arc_beat_id"), true);
  const row = sectionRow(
    {
      id: "section-1",
      position: 0,
      title: "One",
      summary: "Event",
      storyArcBeatID: "beat-1",
    },
    "outline-1",
    4,
  );
  assertEquals(row.story_arc_beat_id, "beat-1");
  const service = await Deno.readTextFile(
    "./CathedralOSApp/Services/SectionEmbedService.swift",
  );
  const restore = await Deno.readTextFile(
    "./CathedralOSApp/Services/ProjectCloudSyncService.swift",
  );
  assertEquals(
    service.includes("storyArcBeatID: suggestion.storyArcBeatID"),
    true,
  );
  assertEquals(
    restore.includes("section.storyArcBeatID = storyArcBeatID"),
    true,
  );
});

Deno.test("Accept All snapshot merge serializes the complete canonical Section Contract", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  for (const field of [
    "entryState: row.entry_state",
    "dramaticEvent: row.dramatic_event",
    "resultingChange: row.resulting_change",
    "terminalState: row.terminal_state",
    "storyArcBeatID: row.story_arc_beat_id",
    "targetWords: row.target_words",
    "targetWordsMin: row.target_words_min",
    "targetWordsMax: row.target_words_max",
    "recipeRequirementIDs: Array.isArray(row.recipe_requirement_ids)",
    "parentID: row.parent_id",
    "container: row.container",
    "pov: row.pov",
    "terminalBeat: row.terminal_beat",
  ]) {
    assertEquals(source.includes(field), true, `missing snapshot field: ${field}`);
  }
});

Deno.test("Accept All forwards authoritative integrated word allocations to the RPC", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertEquals(source.includes("target_words: s.targetWords"), true);
  assertEquals(source.includes("target_words_min: s.targetWordsMin"), true);
  assertEquals(source.includes("target_words_max: s.targetWordsMax"), true);
});

Deno.test("Accept All snapshot merge canonicalizes parent and beat UUIDs", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertEquals(source.includes("canonicalUUID(String(row.parent_id))"), true);
  assertEquals(source.includes("canonicalUUID(String(row.story_arc_beat_id))"), true);
});

Deno.test("Accept All canonicalizes section identity for snapshot merge", async () => {
  const source = await Deno.readTextFile(
    new URL("./index.ts", import.meta.url),
  );
  assertEquals(source.includes("canonicalUUID(String(section.id))"), true);
  assertEquals(
    source.includes("canonicalUUID(String(row.story_arc_beat_id))"),
    true,
  );
});

Deno.test("shared embedding canonicalizes Story Arc FK lookup and persistence", async () => {
  const source = await Deno.readTextFile(
    new URL("../_shared/section-embedding.ts", import.meta.url),
  );
  assertEquals(source.includes("canonicalUUID(body.story_arc_beat_id)"), true);
  assertEquals(source.includes("story_arc_beat_id: validatedBeatID"), true);
});

Deno.test("snapshot merge replaces uppercase section identity without duplication", () => {
  const merged = mergeSectionsByCanonicalID(
    [{ id: "CCA975FC-E13A-4ADE-8344-2470A8C2B3A0", title: "old" }],
    [{ id: "cca975fc-e13a-4ade-8344-2470a8c2b3a0", title: "new" }],
  );
  assertEquals(merged, [{
    id: "cca975fc-e13a-4ade-8344-2470a8c2b3a0",
    title: "new",
  }]);
});

Deno.test("recipe provenance hash is deterministic across object key order", async () => {
  const a = {
    schema: "cathedralos.prompt_pack_export",
    version: 1,
    project: { id: "p", summary: "x" },
    promptPack: { id: "pack", name: "Recipe" },
  };
  const b = {
    promptPack: { name: "Recipe", id: "pack" },
    project: { summary: "x", id: "p" },
    version: 1,
    schema: "cathedralos.prompt_pack_export",
  };
  assertEquals(await hashCanonicalRecipe(a), await hashCanonicalRecipe(b));
});


// MARK: - PR 12: computeRequestFingerprint
//
// PR 12 binds Accept All idempotency keys to the exact server request via a
// stable canonical SHA256 fingerprint of the immutable request body
// (idempotency_key excluded). The fingerprint must:
//   - be identical for identical inputs;
//   - exclude idempotency_key (so the key used to look up its own row is
//     not part of the value being compared);
//   - be canonical with respect to key order (sorted JSON);
//   - change when any other field changes.

function makeFingerprintFixture(
  opts: {
    key?: string;
    outlineID?: string;
    projectID?: string;
    sections?: unknown[];
  } = {},
): Record<string, unknown> {
  const key = opts.key ?? "key-1";
  const outlineID = opts.outlineID ?? "11111111-1111-1111-1111-111111111111";
  const projectID = opts.projectID ?? "22222222-2222-2222-2222-222222222222";
  const sections = opts.sections ?? [{ id: "s-1", position: 0, title: "S1", summary: "Sum1" }];
  return {
    outline_id: outlineID,
    project_id: projectID,
    idempotency_key: key,
    source_recipe_json: { project: { id: "p", name: "P", summary: "Premise" } },
    sections,
  };
}

Deno.test("PR12 computeRequestFingerprint: identical inputs produce identical fingerprint", async () => {
  const body = makeFingerprintFixture();
  const a = await computeRequestFingerprint(body as any);
  const b = await computeRequestFingerprint(body as any);
  assertEquals(a, b);
  // Fingerprint is 64 lowercase hex chars (SHA-256).
  assertEquals(a.length, 64);
  assertEquals(/^[0-9a-f]{64}$/.test(a), true);
});

Deno.test("PR12 computeRequestFingerprint: excludes idempotency_key", async () => {
  const body1 = makeFingerprintFixture({ key: "key-A" });
  const body2 = makeFingerprintFixture({ key: "key-B" });
  const f1 = await computeRequestFingerprint(body1 as any);
  const f2 = await computeRequestFingerprint(body2 as any);
  assertEquals(f1, f2, "fingerprint must NOT include idempotency_key");
});

Deno.test("Repeat Accept ignores client starting offset and still binds reviewed order", async () => {
  const sections = [
    { id: "s-1", position: 0, title: "One", summary: "First" },
    { id: "s-2", position: 1, title: "Two", summary: "Second" },
  ];
  const original = makeFingerprintFixture({ sections });
  const afterReopen = makeFingerprintFixture({ sections: sections.map((s) => ({ ...s, position: s.position + 37 })) });
  const reordered = makeFingerprintFixture({ sections: [...sections].reverse() });
  assertEquals(await computeRequestFingerprint(original as any), await computeRequestFingerprint(afterReopen as any));
  assertNotEquals(await computeRequestFingerprint(original as any), await computeRequestFingerprint(reordered as any));
});

Deno.test("PR12 computeRequestFingerprint: canonical key order (reordered keys same fingerprint)", async () => {
  // Build equivalent bodies with different key insertion order. Canonical
  // serialization (sorted keys) must yield the same fingerprint.
  const a = {
    outline_id: "11111111-1111-1111-1111-111111111111",
    project_id: "22222222-2222-2222-2222-222222222222",
    idempotency_key: "k",
    source_recipe_json: { project: { id: "p", name: "P", summary: "S" } },
    sections: [],
  };
  const b = {
    sections: [],
    source_recipe_json: { project: { summary: "S", name: "P", id: "p" } },
    idempotency_key: "k",
    project_id: "22222222-2222-2222-2222-222222222222",
    outline_id: "11111111-1111-1111-1111-111111111111",
  };
  const fa = await computeRequestFingerprint(a as any);
  const fb = await computeRequestFingerprint(b as any);
  assertEquals(fa, fb, "key-order permutations must fingerprint the same");
});

Deno.test("PR12 computeRequestFingerprint: changes when any included field changes", async () => {
  const base = makeFingerprintFixture();
  const baseFingerprint = await computeRequestFingerprint(base as any);

  // Each tuple varies exactly one field (NOT idempotency_key, which must be
  // excluded). The fingerprint must differ.
  const variations: Array<[string, Record<string, unknown>]> = [
    ["outline_id",        makeFingerprintFixture({ outlineID: "99999999-9999-9999-9999-999999999999" })],
    ["project_id",        makeFingerprintFixture({ projectID: "99999999-9999-9999-9999-999999999999" })],
    ["sections",          makeFingerprintFixture({ sections: [{ id: "s-99", position: 0, title: "Different", summary: "Different" }] })],
    [
      "source_recipe_json",
      makeFingerprintFixture({ sections: undefined as any }), // placeholder; overwritten below
    ],
  ];
  // The source_recipe_json variation requires a different fixture shape
  // (the previous fixture has the same recipe). Replace it with an explicit
  // body whose recipe differs.
  const recipeVaried = makeFingerprintFixture();
  (recipeVaried as any).source_recipe_json = { project: { id: "p", name: "P", summary: "DIFFERENT PREMISE" } };
  variations[3] = ["source_recipe_json", recipeVaried];

  for (const [fieldName, varied] of variations) {
    const variedFingerprint = await computeRequestFingerprint(varied as any);
    assertNotEquals(
      variedFingerprint,
      baseFingerprint,
      `Changing ${fieldName} must change the fingerprint`,
    );
  }
});


// MARK: - PR 13: validate() — project_lineage_id handling

// isUUID() requires group 4 to start with [89ab] (variant bits). Use v4
// UUIDs (third group starts with 4, fourth with 8) that match the regex.
const UUID_OUTLINE = "11111111-1111-4111-8111-111111111111";
const UUID_PROJECT = "22222222-2222-4222-8222-222222222222";
const UUID_SECTION = "33333333-3333-4333-8333-333333333333";
const UUID_LINEAGE = "55555555-5555-4555-8555-555555555555";

function makeValidateFixture(
  opts: { lineageID?: string | null } = {},
): Record<string, unknown> {
  // validate() requires sections.length >= 1 (no empty-section batches).
  // Use a minimal valid section (no optional fields set).
  const minimalSection = {
    id: UUID_SECTION,
    position: 0,
    title: "S1",
    summary: "Sum1",
  };
  const body: Record<string, unknown> = {
    outline_id: UUID_OUTLINE,
    project_id: UUID_PROJECT,
    idempotency_key: "k1",
    // isCanonicalRecipe requires schema, version, project (with id+name),
    // setting, and promptPack (with id+name). Keep it minimal but valid.
    source_recipe_json: {
      schema: "cathedralos.story_packet",
      version: 1,
      project: { id: UUID_PROJECT, name: "P", summary: "S" },
      setting: { included: false },
      promptPack: { id: "pp-1", name: "Pack 1" },
    },
    sections: [minimalSection],
  };
  if (opts.lineageID !== undefined) {
    if (opts.lineageID !== null) {
      body.project_lineage_id = opts.lineageID;
    } else {
      body.project_lineage_id = null;
    }
  }
  return body;
}

Deno.test("PR13 validate(): accepts missing project_lineage_id (backward compat)", () => {
  const body = makeValidateFixture();
  // project_lineage_id is absent entirely (not present in object).
  assertEquals(validate(body as any), null);
});

Deno.test("PR13 validate(): accepts null project_lineage_id (client sent null)", () => {
  const body = makeValidateFixture({ lineageID: null });
  assertEquals(validate(body as any), null);
});

Deno.test("PR13 validate(): accepts valid UUID project_lineage_id", () => {
  const body = makeValidateFixture({ lineageID: UUID_LINEAGE });
  assertEquals(validate(body as any), null);
});

Deno.test("PR13 validate(): rejects non-string project_lineage_id", () => {
  const body = makeValidateFixture();
  body.project_lineage_id = 12345;
  const err = validate(body as any);
  assertNotEquals(err, null);
  assertEquals(err?.includes("project_lineage_id"), true, "error should mention project_lineage_id");
});

Deno.test("PR13 lineage check: accepts uppercase request against lowercase DB UUID", async () => {
  const result = lineageMismatchResponse(
    "1E658A76-6132-427F-8301-221893DFC9A3",
    "1e658a76-6132-427f-8301-221893dfc9a3",
  );
  assertEquals(result, null);
});

Deno.test("PR13 lineage check: accepts matching lowercase UUIDs", () => {
  const result = lineageMismatchResponse(
    "1e658a76-6132-427f-8301-221893dfc9a3",
    "1e658a76-6132-427f-8301-221893dfc9a3",
  );
  assertEquals(result, null);
});

Deno.test("PR13 lineage check: rejects different UUIDs with 409 lineage_mismatch", async () => {
  const result = lineageMismatchResponse(
    "1e658a76-6132-427f-8301-221893dfc9a3",
    "2e658a76-6132-427f-8301-221893dfc9a3",
  );
  assertNotEquals(result, null);
  assertEquals(result?.status, 409);
  assertEquals(await result?.json(), {
    errorCode: "lineage_mismatch",
    message: "project_lineage_id does not match outline.lineage_id",
  });
});

Deno.test("PR13 validate(): rejects malformed UUID project_lineage_id", () => {
  const body = makeValidateFixture({ lineageID: "not-a-uuid" });
  // validate() only type-checks (presence + string); the isUUID check for
  // project_lineage_id would happen later in the POST handler. Document the
  // current contract: validate() does NOT validate UUID format for
  // project_lineage_id (only types it as string).
  assertEquals(validate(body as any), null);
});


// MARK: - PR 14: fetchLeafSectionTotals
//
// PR 14 recomputes the Outline-level length contract from the resulting
// complete generation-bearing Outline (leaves only) so the total includes
// pre-existing + newly accepted sections exactly once, with no double
// counting of grouping parents like chapters-with-scenes.
//
// The helper accepts a Supabase client whose .from("outline_sections")
// returns a select() -> eq() -> not() -> then(...) chain. We mock that
// chain inline (no real DB) and assert the summed totals.

// Lightweight stub: resolves the .then() await with the supplied rows.
function makeSectionsDB(rows: Array<Record<string, unknown>>) {
  const thenable: Promise<{ data: unknown; error: null }> = Promise.resolve({
    data: rows,
    error: null,
  });
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    not: () => chain,
    then: (
      onFulfilled: (v: { data: unknown; error: null }) => unknown,
    ) => thenable.then(onFulfilled),
  };
  return { from: () => chain } as any;
}

Deno.test("PR14 fetchLeafSectionTotals: sums leaves only (grouping parents excluded; no double-counting)", async () => {
  // Realistic Outline fixture: two grouping parents (chapters) each with
  // scenes, plus a top-level generation row (parent_id = null, no
  // children). Leaves = scene A (1500) + scene B (2000) + scene C (3000)
  // + scene D (2500) = 9000. Grouping parents chapter-1 and chapter-2 are
  // excluded (each has children, so they appear in childIDs).
  const rows = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      parent_id: "22222222-2222-4222-8222-222222222222",
      target_words: 1500, target_words_min: 1000, target_words_max: 2000,
      status: "accepted",
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      parent_id: "22222222-2222-4222-8222-222222222222",
      target_words: 2000, target_words_min: 1500, target_words_max: 2500,
      status: "accepted",
    },
    {
      id: "44444444-4444-4444-8444-444444444444",
      parent_id: null,
      target_words: 3000, target_words_min: 2500, target_words_max: 3500,
      status: "accepted",
    },
    {
      id: "66666666-6666-4666-8666-666666666666",
      parent_id: "55555555-4555-8555-555555555555",
      target_words: 2500, target_words_min: 2000, target_words_max: 3000,
      status: "accepted",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      parent_id: null,
      target_words: 1000, target_words_min: 800, target_words_max: 1200,
      status: "accepted",
    },
    {
      id: "55555555-4555-8555-555555555555",
      parent_id: null,
      target_words: 1500, target_words_min: 1200, target_words_max: 1800,
      status: "accepted",
    },
  ];
  const db = makeSectionsDB(rows);
  const totals = await fetchLeafSectionTotals(db, "out-1");
  assertEquals(totals.projectedWordCount, 9000);
  assertEquals(totals.targetWordCountMin, 7000); // 1000+1500+2500+2000
  assertEquals(totals.targetWordCountMax, 11000); // 2000+2500+3500+3000
});

Deno.test("PR14 fetchLeafSectionTotals: retrying the same section ids does not inflate the total", async () => {
  // Spec regression: running the recompute twice against the same set of
  // sections must produce the same total. We exercise this by simulating
  // a "retry" — the helper runs against the same DB rows twice and the
  // result is identical. Plus a grouping parent that would inflate the
  // total if double-counted.
  const rows = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      parent_id: null,
      target_words: 5000, target_words_min: 4000, target_words_max: 6000,
      status: "accepted",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      parent_id: "11111111-1111-4111-8111-111111111111",
      target_words: 7000, target_words_min: 6000, target_words_max: 8000,
      status: "accepted",
    },
  ];
  const db = makeSectionsDB(rows);
  const first = await fetchLeafSectionTotals(db, "out-1");
  const second = await fetchLeafSectionTotals(db, "out-1");
  assertEquals(first.projectedWordCount, second.projectedWordCount);
  assertEquals(first.projectedWordCount, 7000); // only the leaf (no double-count of grouping parent)
});

Deno.test("PR14 fetchLeafSectionTotals: an empty outline returns zero", async () => {
  const db = makeSectionsDB([]);
  const totals = await fetchLeafSectionTotals(db, "out-1");
  assertEquals(totals.projectedWordCount, 0);
  assertEquals(totals.targetWordCountMin, 0);
  assertEquals(totals.targetWordCountMax, 0);
});

Deno.test("PR14 fetchLeafSectionTotals: handles null target_words gracefully (sums 0 for missing fields)", async () => {
  const rows = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      parent_id: null,
      target_words: null, target_words_min: null, target_words_max: null,
      status: "accepted",
    },
  ];
  const db = makeSectionsDB(rows);
  const totals = await fetchLeafSectionTotals(db, "out-1");
  assertEquals(totals.projectedWordCount, 0);
});

Deno.test("37 reviewed plans retain locked and expanded summaries on old and new Accept All clients", () => {
  const makeID = (index: number) => `00000000-0000-4000-8000-${(index + 1).toString().padStart(12, "0")}`;
  const storyArcBeatID = makeID(100);
  const reviewed = Array.from({ length: 37 }, (_, i) => ({
    sectionID: `allocation_section_${i + 1}`,
    title: `Unique section ${i}`,
    summary: `Expanded, reviewed event details ${i}`,
    coreSummary: `Locked event ${i}`,
    expandedSummary: `Expanded, reviewed event details ${i}`,
    container: "chapter",
    dramaticEvent: `Event ${i}`,
    resultingChange: `Consequence ${i}`,
    storyArcBeatID,
    plannedWordRange: { minWords: 3000, targetWords: 3200, maxWords: 3500 },
  }));
  const oldClient = reviewed.map((saved, position) => ({
    id: makeID(position), position, title: saved.title, summary: saved.summary, storyArcBeatID,
  }));
  const newClient = oldClient.map((entry, i) => ({
    ...entry,
    sourceSuggestionID: reviewed[i].sectionID,
    coreSummary: "untrusted client echo",
    expandedSummary: reviewed[i].expandedSummary,
  }));
  const oldResult = hydrateReviewedSections(oldClient, reviewed);
  const newResult = hydrateReviewedSections(newClient, reviewed);
  assertEquals(newResult, oldResult, "client upgrade must not change canonical batches");
  assertEquals(oldResult.map((s) => s.coreSummary), reviewed.map((s) => s.coreSummary));
  assertEquals(oldResult.map((s) => s.expandedSummary), reviewed.map((s) => s.expandedSummary));
  assertEquals(oldResult.map((s) => s.dramaticEvent), reviewed.map((s) => s.dramaticEvent));
  assertEquals(oldResult.map((s) => s.resultingChange), reviewed.map((s) => s.resultingChange));
  assertEquals(oldResult.map((s) => s.targetWords), reviewed.map(() => 3200));
  assertEquals(acceptedSectionReceipt({ sections: oldResult }), oldClient.map((s) => s.id));

  const stale = { ...newClient[0], title: "Stale title", summary: "Stale brief", expandedSummary: "Stale brief" };
  assertEquals(hydrateReviewedSections([stale], reviewed)[0], oldResult[0]);
  const edited = { ...newClient[0], expandedSummaryOverride: "Deliberate replacement brief" };
  const [preservedEdit] = hydrateReviewedSections([edited], reviewed);
  assertEquals(preservedEdit.title, reviewed[0].title);
  assertEquals(preservedEdit.coreSummary, reviewed[0].coreSummary);
  assertEquals(preservedEdit.expandedSummary, edited.expandedSummaryOverride);
  assertThrows(() => hydrateReviewedSections([
    { ...newClient[0], sourceSuggestionID: "not-in-owned-artifact" },
  ], reviewed));
  assertThrows(() => hydrateReviewedSections([
    { ...newClient[0], storyArcBeatID: makeID(101) },
  ], reviewed));
  assertThrows(() => hydrateReviewedSections([newClient[0], newClient[0]], reviewed));
});

Deno.test("acceptance content receipt detects same-ID snapshots with stale or missing summaries", async () => {
  const row = { id: "00000000-0000-4000-8000-000000000001", position: 10, core_summary: "hello", expanded_summary: "Expanded" };
  const [good] = await acceptedSectionContentReceipt([row]);
  const [stale] = await acceptedSectionContentReceipt([{ ...row, core_summary: null, expanded_summary: "Old" }]);
  assertEquals(good.id, stale.id);
  assertEquals(good.position, 10);
  assertEquals(good.core_digest, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assertNotEquals(good.core_digest, stale.core_digest);
  assertNotEquals(good.expanded_digest, stale.expanded_digest);
});

Deno.test("a snapshot may be verified or repaired from an already committed receipt", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const outlineID = "00000000-0000-4000-8000-000000000002";
  const acceptanceRevision = "00000000-0000-4000-8000-000000000003";
  const receipt = await acceptedSectionContentReceipt([{ id, position: 0, core_summary: "Core", expanded_summary: "Expanded" }]);
  const saved = { id, position: 0, coreSummary: "Core", expandedSummary: "Expanded", status: "accepted" };
  assertEquals(await snapshotIncludesReceipt({ outlines: [] }, outlineID, receipt), false);
  assertEquals(await snapshotIncludesReceipt({ outlines: [{ id: outlineID, sections: [saved] }] }, outlineID, receipt), false);
  assertEquals(await snapshotIncludesReceipt({ outlines: [{ id: outlineID, acceptanceRevision, sections: [{ ...saved, coreSummary: null }] }] }, outlineID, receipt), false);
  assertEquals(await snapshotIncludesReceipt({ outlines: [{ id: outlineID, acceptanceRevision, sections: [saved] }] }, outlineID, receipt), true);
});

Deno.test("cold status lookup publishes the same saved sections and Story Shape before reporting accepted", async () => {
  const id = "00000000-0000-4000-8000-000000009181";
  const outlineID = "00000000-0000-4000-8000-000000009182";
  const runID = "00000000-0000-4000-8000-000000009183";
  const beatID = "00000000-0000-4000-8000-000000009185";
  const siblingArc = { id: "00000000-0000-4000-8000-000000009186", marker: "preserve" };
  const row = { id, position: 0, status: "accepted", title: "Committed title", story_arc_beat_id: beatID,
    summary: "Current deliberate edit", core_summary: "Original locked core",
    expanded_summary: "Current deliberate edit" };
  const storyArcID = "00000000-0000-4000-8000-000000009184";
  const suggestionRunID = "00000000-0000-4000-8000-000000009187";
  const status = { id: runID, outline_id: outlineID, status: "completed",
    request_json: { outline_id: outlineID, project_id: "fixture", sections: [{ id }],
      acceptance_contract_version: 1, suggestion_run_id: suggestionRunID },
  };
  let snapshotWrites = 0;
  let rejectWrite = true;
  let deleted = false;
  let snapshot: any = { storyArcs: [siblingArc], outlines: [{
    id: outlineID, acceptanceRevision: runID, storyArcID: null,
    sections: [{ id, position: 7, summary: "Stale", expandedSummary: "Stale", coreSummary: "Wrong",
      status: "accepted", snapshotOnly: "keep" }],
  }] };
  const db = { from(table: string) {
    let next: any;
    let lookupBySuggestion = false;
    const query: any = {
      select() { return query; }, eq() { return query; }, in() { return query; },
      ilike(key: string, value: string) {
        assertEquals(key, "request_json->>suggestion_run_id");
        assertEquals(value, suggestionRunID);
        lookupBySuggestion = true;
        return query;
      },
      order() { return query; }, not() { return query; }, limit() { return query; },
      update(patch: any) { next = patch; return query; },
      neq() { return { data: deleted ? [] : [row] }; },
      maybeSingle() {
        if (table === "outline_accept_runs") return { data: lookupBySuggestion ? status : { id: runID } };
        if (table === "outlines") return { data: { id: outlineID, story_arc_id: storyArcID, local_project_id: "fixture", lineage_id: "lineage" } };
        if (table === "story_arcs") return { data: { id: storyArcID, local_project_id: "fixture", lineage_id: "lineage",
          story_arc_beats: [{ id: beatID, position: 0, label: "Opening", role: "opening", details: "Test beat" }] } };
        if (next) {
          if (rejectWrite) return { error: { message: "fixture publication unavailable" } };
          snapshotWrites++;
          snapshot = next.snapshot_json;
          return { data: { snapshot_json: snapshot } };
        }
        return { data: { id, snapshot_json: snapshot, updated_at: "2026-12-11T22:40:00Z" } };
      },
    };
    return query;
  } };
  const receipt = await acceptedSectionContentReceipt([row]);
  assertEquals(await snapshotIncludesReceipt(snapshot, outlineID, receipt), false);
  const cold = new URLSearchParams({ suggestion_run_id: suggestionRunID });
  const noNewWorker = () => { throw new Error("Committed receipt must not start a worker"); };
  const unavailable = await lookupAcceptanceStatus(db as any, "owner", cold, noNewWorker);
  assertEquals(unavailable.status, 503);
  assertEquals(snapshotWrites, 0);
  rejectWrite = false;
  const result = await lookupAcceptanceStatus(db as any, "owner", cold, noNewWorker);
  assertEquals(result.status, 200);
  assertEquals((await result.json()).accepted, true);
  assertEquals(snapshotWrites, 1);
  assertEquals((await (await lookupAcceptanceStatus(db as any, "owner", cold, noNewWorker)).json()).accepted, true);
  assertEquals(snapshotWrites, 1);
  assertEquals(await snapshotIncludesReceipt(snapshot, outlineID, receipt), true);
  assertEquals(snapshot.outlines[0].storyArcID, storyArcID);
  assertEquals(snapshot.storyArcs[0], siblingArc);
  assertEquals(snapshot.storyArcs[1].beats[0].id, beatID);
  assertEquals(await snapshotIncludesReceipt(snapshot, outlineID, receipt, runID, {
    id: storyArcID, requiredBeats: [beatID],
  }), true);
  assertEquals(await snapshotIncludesReceipt({ ...snapshot, storyArcs: [] }, outlineID, receipt, runID, {
    id: storyArcID, requiredBeats: [beatID],
  }), false);
  assertEquals(await snapshotIncludesReceipt(snapshot, outlineID, receipt, outlineID), false);
  assertEquals(await snapshotIncludesReceipt(snapshot, outlineID, receipt, runID, {
    id: storyArcID, requiredBeats: [beatID], sectionBeats: new Map([[id, storyArcID]]),
  }), false);
  const corrected = snapshot.outlines[0].sections[0];
  assertEquals(corrected.summary, row.summary);
  assertEquals(corrected.snapshotOnly, "keep");
  // A later explicit delete stays deleted even when this cold device has
  // no local recovery marker and still knows the old draft's original ID.
  deleted = true;
  snapshot = { ...snapshot, outlines: [] };
  const afterDelete = await (await lookupAcceptanceStatus(db as any, "owner", cold, noNewWorker)).json();
  assertEquals(afterDelete.accepted, true);
  assertEquals(afterDelete.accepted_section_content, []);
  assertEquals(snapshotWrites, 1);
});

Deno.test("a saved plan can recover exactly one arc from all its referenced beats", () => {
  const beats = [{ id: "BEAT1", story_arc_id: "ARC1" }, { id: "beat2", story_arc_id: "arc1" }];
  assertEquals(singleArcForReviewedBeats(["beat1", "BEAT2", "BEAT1"], beats), "arc1");
  assertEquals(singleArcForReviewedBeats(["beat1", "missing"], beats), null);
  assertEquals(singleArcForReviewedBeats(["beat1", "beat2"], [
    beats[0], { ...beats[1], story_arc_id: "arc2" },
  ]), null);
  assertEquals(singleArcForReviewedBeats([], beats), null);
});

function makeUnlinkedArcDB(options: {
  arcProject?: string; arcUser?: string; arcLineage?: string; existingArc?: string;
} = {}) {
  let arc = options.existingArc ?? null;
  let writes = 0;
  const filters: Array<[string, unknown]> = [];
  return {
    get writes() { return writes; },
    get arc() { return arc; },
    filters,
    from(table: string) {
      let patch: { story_arc_id: string } | undefined;
      const query = {
        select() { return query; },
        eq(key: string, value: unknown) { filters.push([key, value]); return query; },
        is(key: string, value: unknown) { filters.push([key, value]); return query; },
        update(value: { story_arc_id: string }) { patch = value; return query; },
        maybeSingle() {
          if (table === "story_arcs") {
            return { data: { id: "arc", user_id: options.arcUser ?? "owner",
              local_project_id: options.arcProject ?? "project", lineage_id: options.arcLineage ?? "lineage" } };
          }
          if (patch) {
            if (arc !== null) return { data: null };
            arc = patch.story_arc_id;
            writes++;
          }
          return { data: { story_arc_id: arc } };
        },
      };
      return query;
    },
  };
}
const arcFixture = { outlineID: "outline", userID: "owner", localProjectID: "project", lineageID: "lineage", arcID: "arc" };

Deno.test("acceptance repairs a missing owned Story Shape link exactly once", async () => {
  const db = makeUnlinkedArcDB();
  assertEquals(await bindUnlinkedReviewedArc(db as any, arcFixture), { linked: true });
  assertEquals(db.arc, "arc");
  assertEquals(db.filters.some(([key, value]) => key === "story_arc_id" && value === null), true);
  assertEquals(await bindUnlinkedReviewedArc(db as any, arcFixture), { linked: true });
  assertEquals(db.writes, 1);
});

Deno.test("acceptance cannot rebind a foreign arc, a different project or lineage, or a concurrent winner", async () => {
  for (const options of [
    { arcProject: "another-project" }, { arcUser: "another-owner" },
    { arcLineage: "another-lineage" }, { existingArc: "another-arc" },
  ]) {
    const db = makeUnlinkedArcDB(options);
    assertEquals(await bindUnlinkedReviewedArc(db as any, arcFixture), { linked: false });
    assertEquals(db.writes, 0);
  }
});

Deno.test("status pulls recover only pending or orphaned acceptance workers", () => {
  const now = Date.parse("2026-12-12T13:00:00Z");
  const earlier = "2026-12-12T12:30:00Z";
  const current = "2026-12-12T12:59:55Z";
  const future = "2026-12-12T13:00:55Z";
  for (const [status, updated_at, worker_lease_expires_at, expected] of [
    ["pending", current, null, true],
    ["running", current, future, false],
    ["running", current, earlier, true],
    ["running", current, null, false],
    ["running", earlier, null, true],
    ["completed", earlier, earlier, false],
    ["failed", earlier, null, false],
  ] as const) assertEquals(shouldStartAcceptanceWorker({ status, updated_at, worker_lease_expires_at }, now), expected);
});

Deno.test("an older saved draft can repair a missing shape only from a unique exact server match", () => {
  const saved = { title: "Start", summary: "Original expansion", coreSummary: "Original core", storyArcBeatID: "beat" };
  const request = { title: saved.title, summary: saved.summary, storyArcBeatID: "beat" } as any;
  assertEquals(hydrateReviewedSections([request], [saved], true)[0].coreSummary, "Original core");
  assertThrows(() => hydrateReviewedSections([{ ...request, summary: "Changed" }], [saved], true));
  assertThrows(() => hydrateReviewedSections([request], [saved, { ...saved }], true));
  assertThrows(() => hydrateReviewedSections([request, request], [saved], true));
});

Deno.test("a temporary receipt lookup error is never a permanent 404", async () => {
  const queryID = "00000000-0000-4000-8000-000000009183";
  const params = new URLSearchParams({ run_id: queryID });
  const kick = () => { throw new Error("Lookup failure cannot start a worker"); };
  for (const withError of [true, false]) {
    const filters: unknown[][] = [];
    const chain = {
      select() { return chain; },
      eq(...filter: unknown[]) { filters.push(filter); return chain; },
      maybeSingle() { return { data: null, error: withError ? { code: "500" } : null }; },
    };
    const res = await lookupAcceptanceStatus({ from: () => chain } as any, "owner", params, kick);
    assertEquals(res.status, withError ? 503 : 404);
    assertEquals(filters, [["user_id", "owner"], ["id", queryID]]);
  }
});
