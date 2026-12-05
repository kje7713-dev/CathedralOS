import { assertRejects, assertStringIncludes, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { blueprintContextForSection, parseStoryBlueprint } from "../outline-from-recipe/_integrated_blueprint.ts";
import { buildPrompt, fetchGeneratedStoryKnowledgeContext } from "./index.ts";

Deno.test("prose prompt consumes accepted integrated blueprint context", () => {
  const blueprint = parseStoryBlueprint({
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "A map changes a city", genre: "speculative", tone: "strange", narrativeApproach: "close", intendedExperience: "wonder", endingDirection: "irreversible" },
    characters: [{ id: "mara", name: "Mara", role: "principal", personality: "precise", motivations: "truth", contradictions: "fear", relationships: [], trajectory: "responsibility", provenance: "authored" }],
    relationships: [], world: { locations: ["archive"], institutions: [], rules: ["drawn streets become real"], importantObjects: [], constraints: [] },
    knowledge: { characterKnowledge: [{ characterID: "mara", knownFacts: ["the archive is closed"], withheldFacts: [] }], relationshipDevelopments: [], revelationTiming: [] },
    sections: [{ id: "s1", title: "Line", summary: "test", participatingCharacterIDs: ["mara"], entryCircumstances: "closed", dramaticEvent: "draws", resultingChange: "door", closingCircumstances: "crosses", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "incitement", arcBeatID: "setup", recipeRequirementIDs: [], futureKnowledge: null }],
    outcomes: { transformations: [], revelations: [], climax: "Mara redraws the city", irreversibleConsequences: [], finalStates: [], unresolvedThreads: [] },
  });
  const context = blueprintContextForSection(blueprint, "s1");
  const prompt = buildPrompt({
    sourcePayloadJSON: { project: {}, promptPack: {} }, generationAction: "generate", generationLengthMode: "long", container: "scene", pov: "thirdPersonLimited", outputBudget: 1000, projectName: "", promptPackName: "", generatedStoryKnowledgeContext: context,
  });
  assertStringIncludes(prompt.volatileBlocks.join("\n"), "drawn streets become real");
  assertStringIncludes(prompt.volatileBlocks.join("\n"), "Current authoritative development: draws");
});

Deno.test("production context resolver follows the persisted section-to-blueprint mapping", async () => {
  const blueprint = parseStoryBlueprint({
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "A map changes a city", genre: "speculative", tone: "strange", narrativeApproach: "close", intendedExperience: "wonder", endingDirection: "irreversible" },
    characters: [{ id: "mara", name: "Mara", role: "principal", personality: "precise", motivations: "truth", contradictions: "fear", relationships: [], trajectory: "responsibility", provenance: "authored" }],
    relationships: [], world: { locations: ["archive"], institutions: [], rules: ["drawn streets become real"], importantObjects: ["red pencil"], constraints: [] },
    knowledge: { characterKnowledge: [{ characterID: "mara", knownFacts: ["the archive is closed"], withheldFacts: [] }], relationshipDevelopments: [], revelationTiming: [] },
    sections: [{ id: "s35", title: "The final line", summary: "Mara redraws the city", participatingCharacterIDs: ["mara"], entryCircumstances: "the city waits", dramaticEvent: "Mara draws the final line", resultingChange: "the city becomes legible", closingCircumstances: "the map is witnessed", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "climax", arcBeatID: "climax", recipeRequirementIDs: [], futureKnowledge: null }],
    outcomes: { transformations: [], revelations: [], climax: "Mara redraws the city", irreversibleConsequences: [], finalStates: [], unresolvedThreads: [] },
  });
  const adminClient = {
    from(table: string) {
      assertStringIncludes(table, "outlines");
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { planning_path: "integrated_blueprint_v1", story_blueprint: blueprint, source_recipe_json: { project: { summary: "authored premise" } } }, error: null }),
          }),
        }),
      };
    },
  };
  const context = await fetchGeneratedStoryKnowledgeContext(adminClient, { section: { id: "persisted-section-uuid", outline_id: "outline-uuid", blueprint_section_id: "s35" } });
  assertStringIncludes(context, "authored premise");
  assertStringIncludes(context, "drawn streets become real");
  assertStringIncludes(context, "Current authoritative development: Mara draws the final line");
});

Deno.test("production resolver fails closed on lookup errors and missing integrated mappings", async () => {
  const section = { id: "persisted-section-uuid", outline_id: "outline-uuid", blueprint_section_id: "s35" };
  const lookupErrorClient = {
    from() {
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "temporary database failure" } }) }) }) };
    },
  };
  await assertRejects(
    () => fetchGeneratedStoryKnowledgeContext(lookupErrorClient, { section }, section.id),
    Error,
    "temporary database failure",
  );

  const missingOutlineClient = {
    from() {
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
    },
  };
  await assertRejects(
    () => fetchGeneratedStoryKnowledgeContext(missingOutlineClient, { section }, section.id),
    Error,
    "outline record could not be resolved",
  );

  const legacyClient = {
    from() {
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { planning_path: "legacy_v1" }, error: null }) }) }) };
    },
  };
  assertEquals(await fetchGeneratedStoryKnowledgeContext(legacyClient, { section }, section.id), "");
});
