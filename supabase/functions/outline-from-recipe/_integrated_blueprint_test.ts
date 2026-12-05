import { assert, assertEquals, assertStringIncludes, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { blueprintContextForSection, integratedBlueprintPrompt, packageBlueprint, parseStoryBlueprint, projectedBlueprintWords } from "./_integrated_blueprint.ts";

function fixture() {
  return {
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "A cartographer changes the city by drawing it", genre: "speculative", tone: "strange", narrativeApproach: "close", intendedExperience: "wonder", endingDirection: "irreversible transformation" },
    characters: [
      { id: "mapmaker", name: "Mara", role: "principal", personality: "precise", motivations: "to be remembered", contradictions: "fears discovery", relationships: [], trajectory: "accepts responsibility", provenance: "authored" },
      { id: "witness", name: "Ivo", role: "supporting", personality: "curious", motivations: "to understand", contradictions: "lies to himself", relationships: [], trajectory: "becomes an agent", provenance: "generated" },
    ],
    relationships: [], world: { locations: ["the flooded archive"], institutions: [], rules: ["drawn streets become real"], importantObjects: ["the red pencil"], constraints: ["the map must be witnessed"] },
    sections: [
      { id: "s1", title: "The First Line", summary: "Mara tests the rule", participatingCharacterIDs: ["mapmaker", "witness"], entryCircumstances: "The archive is closed", dramaticEvent: "Mara draws a street", resultingChange: "A door appears", closingCircumstances: "Ivo crosses it", narrativeScale: "developedScene", pov: "thirdPersonLimited", dramaticFunction: "setup", recipeRequirementIDs: [], arcBeatID: "setup" },
      { id: "s2", title: "The City Answers", summary: "The city moves", participatingCharacterIDs: ["mapmaker"], entryCircumstances: "The door is open", dramaticEvent: "The city redraws Mara", resultingChange: "Her identity becomes public", closingCircumstances: "She burns the map", narrativeScale: "setPiece", pov: "firstPerson", dramaticFunction: "climax", recipeRequirementIDs: [], arcBeatID: "climax" },
    ],
    knowledge: { characterKnowledge: [{ characterID: "mapmaker", knownFacts: ["the map changes the city"], withheldFacts: [] }, { characterID: "witness", knownFacts: [], withheldFacts: ["the city is observing"] }], relationshipDevelopments: [], revelationTiming: [{ revelation: "the city is observing", sectionID: "s2" }] },
    outcomes: { transformations: ["Mara accepts responsibility"], revelations: ["the city is observing"], climax: "Mara burns the map", irreversibleConsequences: ["the old city is gone"], finalStates: ["a witnessed new city"], unresolvedThreads: [] },
  };
}

Deno.test("integrated prompt carries canonical recipe and arc in one creative call", () => {
  const prompt = integratedBlueprintPrompt({ recipe: { selectedCharacters: ["Mara"] }, arc: { name: "Three Turns", beats: [{ id: "setup" }] }, requestedFormat: "novel", targetWords: 120000, existingSections: [] });
  assertStringIncludes(prompt.system, "only creative planning call");
  assertStringIncludes(prompt.user, "selectedCharacters");
  assertStringIncludes(prompt.user, "targetFinishedProseWords");
  assertStringIncludes(prompt.user, "cathedralos.story_blueprint");
});

Deno.test("packaging preserves event identity and order without creative repair", () => {
  const blueprint = parseStoryBlueprint(fixture());
  const packaged = packageBlueprint(blueprint, [{ id: "setup" }, { id: "climax" }]);
  assertEquals(packaged.map((s) => s.title), ["The First Line", "The City Answers"]);
  assertEquals(packaged.map((s) => s.dramaticEvent), ["Mara draws a street", "The city redraws Mara"]);
  assertEquals(packaged.map((s) => s.storyArcBeatID), ["setup", "climax"]);
  assertEquals(packaged[0].container, "developedScene");
  assertEquals(packaged.map((s) => s.blueprintSectionID), ["s1", "s2"]);
});

Deno.test("section context preserves generated character and world facts while fencing future events", () => {
  const context = blueprintContextForSection(parseStoryBlueprint(fixture()), "s1");
  assertStringIncludes(context, "drawn streets become real");
  assertStringIncludes(context, "Ivo");
  assertStringIncludes(context, "Future planned developments (not yet realized; do not disclose early;");
  assertStringIncludes(context, "The city redraws Mara");
});

Deno.test("blueprint parser rejects malformed or empty creative output", () => {
  assertThrows(() => parseStoryBlueprint({ schema: "cathedralos.story_blueprint", version: 1 }), Error);
  const empty = fixture();
  empty.sections = [];
  assertThrows(() => parseStoryBlueprint(empty), Error);
  assert(parseStoryBlueprint(fixture()).characters.length === 2);
});

Deno.test("novel packaging deterministically reconciles heterogeneous sections toward the target", () => {
  const raw = fixture();
  raw.sections = Array.from({ length: 40 }, (_, index) => ({
    ...raw.sections[index % 2],
    id: `section_${index + 1}`,
    title: `Section ${index + 1}`,
    dramaticEvent: `Distinct event ${index + 1}`,
    resultingChange: `Distinct consequence ${index + 1}`,
    closingCircumstances: `Closing state ${index + 1}`,
    arcBeatID: index % 2 === 0 ? "setup" : "climax",
  }));
  raw.knowledge.revelationTiming = [{ revelation: "the city is observing", sectionID: "section_2" }];
  const blueprint = parseStoryBlueprint(raw);
  const packaged = packageBlueprint(blueprint, [{ id: "setup" }, { id: "climax" }], 115000);
  assertEquals(packaged.map((section) => section.blueprintSectionID), raw.sections.map((section) => section.id));
  assert(projectedBlueprintWords(packaged) >= 115000);
  assert(packaged.some((section) => section.container !== "scene"));
  const residual = packageBlueprint(parseStoryBlueprint(fixture()), [{ id: "setup" }, { id: "climax" }], 115000, [{ container: "chapter", targetWords: 114000 }]);
  assert(projectedBlueprintWords(residual) <= 115000 - 114000 + 4200);
});
