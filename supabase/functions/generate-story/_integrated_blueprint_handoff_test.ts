import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { blueprintContextForSection, parseStoryBlueprint } from "../outline-from-recipe/_integrated_blueprint.ts";
import { buildPrompt } from "./index.ts";

Deno.test("prose prompt consumes accepted integrated blueprint context", () => {
  const blueprint = parseStoryBlueprint({
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "A map changes a city", genre: "speculative", tone: "strange", narrativeApproach: "close", intendedExperience: "wonder", endingDirection: "irreversible" },
    characters: [{ id: "mara", name: "Mara", role: "principal", personality: "precise", motivations: "truth", contradictions: "fear", relationships: [], trajectory: "responsibility", provenance: "authored" }],
    relationships: [], world: { locations: ["archive"], institutions: [], rules: ["drawn streets become real"], importantObjects: [], constraints: [] },
    sections: [{ id: "s1", title: "Line", summary: "test", participatingCharacterIDs: ["mara"], entryCircumstances: "closed", dramaticEvent: "draws", resultingChange: "door", closingCircumstances: "crosses", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "incitement", recipeRequirementIDs: [] }],
    outcomes: { transformations: [], revelations: [], climax: "Mara redraws the city", irreversibleConsequences: [], finalStates: [], unresolvedThreads: [] },
  });
  const context = blueprintContextForSection(blueprint, "s1");
  const prompt = buildPrompt({
    sourcePayloadJSON: { project: {}, promptPack: {} }, generationAction: "generate", generationLengthMode: "long", container: "scene", pov: "thirdPersonLimited", outputBudget: 1000, projectName: "", promptPackName: "", generatedStoryKnowledgeContext: context,
  });
  assertStringIncludes(prompt.volatileBlocks.join("\n"), "drawn streets become real");
  assertStringIncludes(prompt.volatileBlocks.join("\n"), "Current authoritative development: draws");
});
