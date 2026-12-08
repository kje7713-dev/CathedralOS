import { assert, assertEquals, assertStringIncludes, assertThrows } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { appendCreativeContinuation, assertDistinctBlueprintNarrative, assessAuthoredCharacterCoverage, blueprintContextForSection, canonicalExtractionJSON, hashBoundedExtractionValue, integratedBlueprintBoundedExtractionPrompt, integratedBlueprintContinuationPrompt, integratedBlueprintExtractionPrompt, integratedBlueprintPrompt, mergeBoundedExtractionParts, packageBlueprint, parseStoryBlueprint, projectedBlueprintWords, repairBoundedExtractionCheckpoint, segmentCreativeOutline, validateBoundedExtractionCheckpoint, BOUNDED_EXTRACTION_HASH_VERSION, BLUEPRINT_OUTPUT_CONTRACT, type StoryBlueprintSection } from "./_integrated_blueprint.ts";

function fixture(): any {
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
  assertStringIncludes(prompt.system, "human-readable story outline");
  assertStringIncludes(prompt.system, "one creative pass");
  assertStringIncludes(prompt.system, "creative risks");
  assertStringIncludes(prompt.system, "120,000");
  assertStringIncludes(prompt.user, "selectedCharacters");
  assertStringIncludes(prompt.user, "targetFinishedProseWords");
  assertEquals(prompt.user.includes("outputContract"), false);
  assertEquals(prompt.system.includes("JSON Schema"), false);
});

Deno.test("technical extraction carries the narrative artifact into the corrected strict schema", () => {
  const prompt = integratedBlueprintExtractionPrompt({
    creativeOutline: "Mara breaks the seal, betrays Ivo, and burns the city map.",
    recipe: { selectedCharacters: ["Mara", "Ivo"] },
    arc: { name: "Three Turns", beats: [{ id: "setup" }] },
    requestedFormat: "novel",
    targetWords: 120000,
  });
  assertStringIncludes(prompt.system, "without changing the story");
  assertStringIncludes(prompt.user, "sourceCreativeOutline");
  const relationshipSchema = (BLUEPRINT_OUTPUT_CONTRACT.properties.knowledge.properties.relationshipDevelopments as any).items;
  assert(relationshipSchema.required.includes("sectionID"));
  assertEquals(prompt.system.includes("creative pass"), false);
});

Deno.test("creative continuation carries the saved artifact and forbids rewriting it", () => {
  const prompt = integratedBlueprintContinuationPrompt({
    creativeOutline: "Mara opens the archive and chooses Ivo's side.",
    recipe: { selectedCharacters: ["Mara", "Ivo"] },
    arc: { name: "Three Turns", beats: [{ id: "setup" }] },
    requestedFormat: "novel",
    targetWords: 120000,
  });
  assertStringIncludes(prompt.system, "Append only the missing continuation");
  assertStringIncludes(prompt.system, "do not repeat, rewrite");
  assertStringIncludes(prompt.user, "existingCreativeOutline");
  assertStringIncludes(prompt.user, "Mara opens the archive");
});

Deno.test("creative continuation preserves interrupted sentences and removes only exact replay overlap", () => {
  assertEquals(
    appendCreativeContinuation("The gate collapses mid-sentence", "and the route closes."),
    "The gate collapses mid-sentence and the route closes.",
  );
  assertEquals(
    appendCreativeContinuation("The route closes.\n\n", "The route closes.\n\nMara chooses the cost."),
    "The route closes.\n\nMara chooses the cost.",
  );
});

Deno.test("creative source segmentation preserves every byte, order, and stable span identity", () => {
  const source = Array.from({ length: 500 }, (_, index) => `Heading ${index}\nA development with consequence ${index}.\n\n`).join("");
  const segments = segmentCreativeOutline(source, 1_000);
  assertEquals(segments.map((segment) => segment.text).join(""), source);
  assertEquals(segments.map((segment) => segment.ordinal), segments.map((_, index) => index));
  assertEquals(segments[0].startOffset, 0);
  assertEquals(segments.at(-1)!.endOffset, source.length);
  assertEquals(segmentCreativeOutline(source, 1_000).map((segment) => segment.id), segments.map((segment) => segment.id));
});

Deno.test("bounded extraction hash is stable across formatting and JSON property order", async () => {
  const first = { b: [{ z: 2, a: "x" }], a: 1 };
  const reordered = { a: 1, b: [{ a: "x", z: 2 }] };
  assertEquals(canonicalExtractionJSON(first), canonicalExtractionJSON(reordered));
  assertEquals(await hashBoundedExtractionValue(first), await hashBoundedExtractionValue(reordered));
  const source = "Mara draws the line.";
  const sourceDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  const sourceHash = Array.from(new Uint8Array(sourceDigest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const segments = segmentCreativeOutline(source, 1_000).map((segment) => ({ ...segment, sourceHash, segmentHash: sourceHash }));
  const output = { characters: [], sections: [], knowledge: {} };
  const outputHash = await hashBoundedExtractionValue(output);
  const checkpoint: any = { schemaVersion: "integrated-bounded-extraction-v2", hashVersion: "canonical-json-v1", sourceHash, segments, global: output, globalOutputHash: outputHash, globalAttemptKey: "attempt-1", batches: [] };
  assertEquals(await validateBoundedExtractionCheckpoint(JSON.parse(JSON.stringify(checkpoint)), source), false, "coverage is required even when the JSONB round trip preserves the hash");
});

Deno.test("bounded extraction validation rejects gaps, overlaps, duplicate IDs, and incomplete coverage", async () => {
  const rawHash = async (value: string) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  const source = "x".repeat(2_400);
  const sourceHash = await rawHash(source);
  const segments = await Promise.all(segmentCreativeOutline(source, 1_000).map(async (segment) => ({ ...segment, sourceHash, segmentHash: await rawHash(segment.text) })));
  const checkpoint: any = { schemaVersion: "integrated-bounded-extraction-v2", hashVersion: "canonical-json-v1", sourceHash, segments, batches: segments.map((segment) => ({ id: segment.id, segmentIDs: [segment.id], ordinal: segment.ordinal, status: "pending" })) };
  assertEquals(await validateBoundedExtractionCheckpoint(checkpoint, source), true);
  const cases = [
    () => ({ ...checkpoint, segments: [{ ...segments[0], endOffset: segments[0].endOffset - 1 }, ...segments.slice(1)] }),
    () => ({ ...checkpoint, segments: [{ ...segments[0], id: segments[1].id }, ...segments.slice(1)] }),
    () => ({ ...checkpoint, batches: checkpoint.batches.slice(0, -1) }),
    () => ({ ...checkpoint, batches: [{ ...checkpoint.batches[0], segmentIDs: [segments[0].id, segments[1].id] }, ...checkpoint.batches.slice(1)] }),
  ];
  for (const makeCase of cases) assertEquals(await validateBoundedExtractionCheckpoint(makeCase(), source), false);
});

Deno.test("bounded extraction prompt separates global facts from ordered source batches", () => {
  const prompt = integratedBlueprintBoundedExtractionPrompt({
    mode: "sections",
    sourceText: "Part one: Mara opens the archive.",
    sourceSegments: [{ id: "creative-source-1-0-34", ordinal: 0, startOffset: 0, endOffset: 34 }],
    recipe: { title: "New Street Boys" },
    arc: { name: "Three Turns", beats: [{ id: "setup" }] },
    requestedFormat: "novel",
    targetWords: 120000,
    globalContext: { characters: [{ id: "mara", name: "Mara" }] },
  });
  assertStringIncludes(prompt.system, "every relevant record present in the supplied source range");
  assertStringIncludes(prompt.user, "extractionMode");
  assertStringIncludes(prompt.user, "creative-source-1-0-34");
  assertStringIncludes(prompt.user, "outputContract");
});

Deno.test("bounded extraction merge is deterministic, ordered, and does not call a creative model", () => {
  const result = mergeBoundedExtractionParts(
    {
      schema: "cathedralos.story_blueprint", version: 1,
      identity: { premise: "A map changes a city", genre: "speculative", tone: "strange", narrativeApproach: "close", intendedExperience: "wonder", endingDirection: "change" },
      characters: [{ id: "mara", name: "Mara" }], relationships: [],
      world: { locations: [], institutions: [], rules: ["maps alter streets"], importantObjects: [], constraints: [] },
      knowledge: { characterKnowledge: [], relationshipDevelopments: [], revelationTiming: [] }, sections: [],
      outcomes: { transformations: [], revelations: [], climax: "The city changes", irreversibleConsequences: [], finalStates: [], unresolvedThreads: [] },
    },
    [
      { segment: { id: "creative-source-2-10-20", ordinal: 1, startOffset: 10, endOffset: 20, text: "second" }, value: { sections: [{ id: "s2", title: "Second", summary: "Second", participatingCharacterIDs: ["mara"], entryCircumstances: "one", dramaticEvent: "second event", resultingChange: "second change", closingCircumstances: "two", narrativeScale: "chapter", pov: "thirdPersonLimited", dramaticFunction: "escalation", arcBeatID: "setup", recipeRequirementIDs: [], futureKnowledge: null }] } },
      { segment: { id: "creative-source-1-0-10", ordinal: 0, startOffset: 0, endOffset: 10, text: "first" }, value: { sections: [{ id: "s1", title: "First", summary: "First", participatingCharacterIDs: ["mara"], entryCircumstances: "zero", dramaticEvent: "first event", resultingChange: "first change", closingCircumstances: "one", narrativeScale: "chapter", pov: "thirdPersonLimited", dramaticFunction: "setup", arcBeatID: "setup", recipeRequirementIDs: [], futureKnowledge: null }] } },
    ],
  );
  const parsed = parseStoryBlueprint(result);
  assertEquals(parsed.sections.map((section) => section.title), ["First", "Second"]);
  assertEquals(parsed.sections.map((section) => section.dramaticEvent), ["first event", "second event"]);
  assertEquals(parsed.characters.map((character) => character.id), ["mara"]);
});

Deno.test("bounded extraction merge remaps cross-batch character and section references", () => {
  const result = mergeBoundedExtractionParts(undefined, [
    {
      segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "first" },
      value: {
        characters: [{ id: "mara-a", name: "Mara" }],
        sections: [{ id: "s1", title: "First", participatingCharacterIDs: ["mara-a"] }],
        knowledge: { characterKnowledge: [{ characterID: "mara-a", knownFacts: ["the rule"], withheldFacts: [] }], relationshipDevelopments: [], revelationTiming: [] },
      },
    },
    {
      segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "second" },
      value: {
        characters: [{ id: "mara-b", name: "Mara" }, { id: "ivo-b", name: "Ivo" }],
        relationships: [{ fromCharacterID: "mara-b", toCharacterID: "ivo-b", nature: "trust" }],
        sections: [{ id: "s1", title: "Second", participatingCharacterIDs: ["mara-b", "ivo-b"] }],
        knowledge: {
          characterKnowledge: [{ characterID: "mara-b", knownFacts: ["the cost"], withheldFacts: [] }],
          relationshipDevelopments: [{ fromCharacterID: "mara-b", toCharacterID: "ivo-b", development: "trust breaks", sectionID: "s1" }],
          revelationTiming: [{ revelation: "the cost", sectionID: "s1" }],
        },
      },
    },
  ]);
  assertEquals((result.characters as any[]).map((character) => character.id), ["mara-a", "ivo-b"]);
  assertEquals((result.sections as any[]).map((section) => section.id), ["s1", "narrative-2"]);
  assertEquals((result.sections as any[])[1].participatingCharacterIDs, ["mara-a", "ivo-b"]);
  assertEquals((result.relationships as any[])[0].fromCharacterID, "mara-a");
  assertEquals((result.knowledge as any).relationshipDevelopments[0].sectionID, "narrative-2");
  assertEquals((result.knowledge as any).revelationTiming[0].sectionID, "narrative-2");
});

Deno.test("bounded extraction merge preserves batch-local identity and aggregates knowledge", () => {
  const result = mergeBoundedExtractionParts(undefined, [
    {
      segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "first" },
      value: {
        characters: [{ id: "shared", name: "Mara" }],
        relationships: [{ fromCharacterID: "shared", toCharacterID: "ivo-a", nature: "trust", trajectory: "forms" }],
        knowledge: { characterKnowledge: [{ characterID: "shared", knownFacts: ["the map moves"], withheldFacts: ["the cost"] }], relationshipDevelopments: [], revelationTiming: [] },
      },
    },
    {
      segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "second" },
      value: {
        characters: [{ id: "shared", name: "Ivo" }],
        relationships: [
          { fromCharacterID: "shared", toCharacterID: "mara-a", nature: "trust", trajectory: "breaks" },
          { fromCharacterID: "shared", toCharacterID: "mara-a", nature: "trust", trajectory: "returns" },
        ],
        knowledge: { characterKnowledge: [{ characterID: "shared", knownFacts: ["the cost"], withheldFacts: ["the origin"] }], relationshipDevelopments: [], revelationTiming: [] },
      },
    },
    {
      segment: { id: "source-c", ordinal: 2, startOffset: 20, endOffset: 30, text: "third" },
      value: {
        characters: [{ id: "other", name: "Mara" }],
        knowledge: { characterKnowledge: [{ characterID: "other", knownFacts: ["the cost"], withheldFacts: ["the origin"] }], relationshipDevelopments: [], revelationTiming: [] },
      },
    },
  ]);
  assertEquals((result.characters as any[]).map((character) => character.id), ["shared", "source-b-shared"]);
  const knowledge = (result.knowledge as any).characterKnowledge;
  assertEquals(knowledge[0].knownFacts, ["the map moves", "the cost"]);
  assertEquals(knowledge[0].withheldFacts, ["the cost", "the origin"]);
  assertEquals((result.relationships as any[]).map((relationship) => relationship.trajectory), ["forms", "breaks", "returns"]);
});

Deno.test("bounded extraction uses two-pass source-qualified character resolution without mutating inputs", () => {
  const batchA = {
    characters: [{ id: "c1", name: "Mara" }],
    relationships: [{ fromCharacterID: "c1", toCharacterID: "witness", nature: "trust", trajectory: "forms" }],
    sections: [{ id: "s1", title: "Mara's choice" }],
  };
  const batchB = {
    characters: [{ id: "c1", name: "Ivo" }],
    relationships: [{ fromCharacterID: "c1", toCharacterID: "witness", nature: "trust", trajectory: "breaks" }],
    sections: [{ id: "s1", title: "Ivo's choice" }],
  };
  const beforeA = JSON.stringify(batchA);
  const beforeB = JSON.stringify(batchB);
  const result = mergeBoundedExtractionParts(undefined, [
    { segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "first" }, value: batchA },
    { segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "second" }, value: batchB },
  ]);
  assertEquals(JSON.stringify(batchA), beforeA);
  assertEquals(JSON.stringify(batchB), beforeB);
  assertEquals((result.characters as any[]).map((character) => character.name), ["Mara", "Ivo"]);
  assertEquals((result.relationships as any[]).map((relationship) => relationship.fromCharacterID), ["c1", "source-b-c1"]);
});

Deno.test("bounded extraction character relationships are canonicalized once without mutating source records", () => {
  const batchA = { characters: [{ id: "c1", name: "Mara", relationships: [{ characterID: "c1", nature: "trust", trajectory: "forms" }] }] };
  const batchB = { characters: [{ id: "c1", name: "Ivo", relationships: [{ characterID: "c1", nature: "trust", trajectory: "breaks" }] }] };
  const beforeA = structuredClone(batchA);
  const beforeB = structuredClone(batchB);
  const result = mergeBoundedExtractionParts(undefined, [
    { segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "first" }, value: batchA },
    { segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "second" }, value: batchB },
  ]);
  assertEquals(batchA, beforeA);
  assertEquals(batchB, beforeB);
  assertEquals((result.characters as any[]).map((character) => ({ id: character.id, relationships: character.relationships })), [
    { id: "c1", relationships: [{ characterID: "c1", nature: "trust", trajectory: "forms" }] },
    { id: "source-b-c1", relationships: [{ characterID: "source-b-c1", nature: "trust", trajectory: "breaks" }] },
  ]);
});

Deno.test("bounded extraction merge never fabricates an outcome", () => {
  const result = mergeBoundedExtractionParts(undefined, [{
    segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "source" },
    value: { outcomes: { transformations: [], revelations: [], irreversibleConsequences: [], finalStates: [], unresolvedThreads: [] } },
  }]);
  assertEquals((result.outcomes as any).climax, "");
  assertEquals(JSON.stringify(result).includes("Extracted climax"), false);
});

Deno.test("bounded extraction remaps global section references through canonical order", () => {
  const result = mergeBoundedExtractionParts({
    knowledge: {
      characterKnowledge: [],
      relationshipDevelopments: [],
      revelationTiming: [{ revelation: "the gate opens", sectionID: "local-1" }],
    },
  }, [{
    segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "source" },
    value: { sections: [{ id: "local-1", title: "First" }] },
  }]);
  assertEquals((result.knowledge as any).revelationTiming[0].sectionID, "local-1");
});

Deno.test("bounded extraction resolves an ambiguous global section only with source-qualified identity", () => {
  const result = mergeBoundedExtractionParts({
    knowledge: { characterKnowledge: [], relationshipDevelopments: [], revelationTiming: [{ revelation: "the third gate opens", sectionID: "source-c::s1" }] },
  }, [
    { segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "a" }, value: { sections: [{ id: "s1", title: "First" }] } },
    { segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "b" }, value: { sections: [{ id: "s1", title: "Second" }] } },
    { segment: { id: "source-c", ordinal: 2, startOffset: 20, endOffset: 30, text: "c" }, value: { sections: [{ id: "s1", title: "Third" }] } },
  ]);
  assertEquals((result.knowledge as any).revelationTiming[0].sectionID, "narrative-3");
});

Deno.test("duplicate local section IDs use source-independent canonical IDs", () => {
  const result = mergeBoundedExtractionParts(undefined, [
    { segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "a" }, value: { sections: [{ id: "shared", title: "First" }] } },
    { segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "b" }, value: { sections: [{ id: "shared", title: "Second" }] } },
  ]);
  assertEquals((result.sections as any).map((section: Record<string, unknown>) => section.id), ["shared", "narrative-2"]);
  assertEquals(JSON.stringify(result.sections).includes("source-b"), false);
});

// Regression distilled from persisted production run 2f654d7b-d58c-4213-ad1f-42577f506d42 (outline-from-recipe v228):
// the saved global/batch outputs used a source-range ID for both a placeholder
// and the real narrative section.
Deno.test("production-shaped extraction drops source-range placeholders and resolves the real cross-range revelation", () => {
  const sourceRangeID = "creative-source-2-11995-16686";
  const result = mergeBoundedExtractionParts({
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "A hidden truth changes a story", genre: "speculative", tone: "tense", narrativeApproach: "close", intendedExperience: "discovery", endingDirection: "consequence" },
    characters: [], relationships: [], world: { locations: [], institutions: [], rules: [], importantObjects: [], constraints: [] },
    knowledge: { characterKnowledge: [], relationshipDevelopments: [], revelationTiming: [{ revelation: "the hidden blueprint truth", sectionID: sourceRangeID }] },
    outcomes: { transformations: [], revelations: ["the hidden blueprint truth"], irreversibleConsequences: [], finalStates: [], unresolvedThreads: [], climax: "The truth changes the course." },
  }, [
    {
      segment: { id: "creative-source-1-0-11995", ordinal: 0, startOffset: 0, endOffset: 11995, text: "first range" },
      value: { sections: [{ id: sourceRangeID, title: "Not present in supplied source range.", summary: "Not present in supplied source range.", participatingCharacterIDs: [], entryCircumstances: "Not present in supplied source range.", dramaticEvent: "Not present in supplied source range.", resultingChange: "Not present in supplied source range.", closingCircumstances: "Not present in supplied source range.", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "escalation", arcBeatID: "", recipeRequirementIDs: [], futureKnowledge: null }] },
    },
    {
      segment: { id: sourceRangeID, ordinal: 1, startOffset: 11995, endOffset: 16686, text: "second range" },
      value: { sections: [{ id: sourceRangeID, title: "The Actual Revelation", summary: "The hidden truth becomes actionable.", participatingCharacterIDs: [], entryCircumstances: "The characters have reached the threshold.", dramaticEvent: "The hidden truth is revealed.", resultingChange: "Their available choices narrow.", closingCircumstances: "They act with the new knowledge.", narrativeScale: "chapter", pov: "thirdPersonLimited", dramaticFunction: "reversal", arcBeatID: "", recipeRequirementIDs: [], futureKnowledge: null }] },
    },
  ]);
  const parsed = parseStoryBlueprint(result);
  assertEquals(parsed.sections.map((section) => section.title), ["The Actual Revelation"]);
  assertEquals(parsed.sections[0].id, "narrative-2-1");
  assertEquals(parsed.knowledge.revelationTiming, [{ revelation: "the hidden blueprint truth", sectionID: "narrative-2-1" }]);
  assertEquals(parsed.knowledge.writerOnlyKnowledge ?? [], []);
});

Deno.test("unresolved bounded revelation remains writer-only instead of failing packaging", () => {
  const result = mergeBoundedExtractionParts({
    schema: "cathedralos.story_blueprint", version: 1,
    identity: { premise: "An unresolved truth", genre: "speculative", tone: "tense", narrativeApproach: "close", intendedExperience: "uncertainty", endingDirection: "open" },
    characters: [], relationships: [], world: { locations: [], institutions: [], rules: [], importantObjects: [], constraints: [] },
    knowledge: { characterKnowledge: [], relationshipDevelopments: [], revelationTiming: [{ revelation: "an unresolved future truth", sectionID: "shared" }] },
    outcomes: { transformations: [], revelations: [], irreversibleConsequences: [], finalStates: [], unresolvedThreads: [], climax: "The truth remains unresolved." },
  }, [
    { segment: { id: "source-a", ordinal: 0, startOffset: 0, endOffset: 10, text: "a" }, value: { sections: [{ id: "shared", title: "First", summary: "First", entryCircumstances: "one", dramaticEvent: "one event", resultingChange: "one change", closingCircumstances: "one end", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "setup", arcBeatID: "", recipeRequirementIDs: [], participatingCharacterIDs: [] }] } },
    { segment: { id: "source-b", ordinal: 1, startOffset: 10, endOffset: 20, text: "b" }, value: { sections: [{ id: "shared", title: "Second", summary: "Second", entryCircumstances: "two", dramaticEvent: "two event", resultingChange: "two change", closingCircumstances: "two end", narrativeScale: "scene", pov: "thirdPersonLimited", dramaticFunction: "escalation", arcBeatID: "", recipeRequirementIDs: [], participatingCharacterIDs: [] }] } },
  ]);
  const parsed = parseStoryBlueprint(result);
  assertEquals(parsed.knowledge.revelationTiming, []);
  assertEquals(parsed.knowledge.writerOnlyKnowledge, [{ kind: "revelationTiming", revelation: "an unresolved future truth", sourceReference: null, reason: "narrative section timing was unresolved; do not disclose early" }]);
  const context = blueprintContextForSection(parsed, "shared");
  assertEquals(context.includes("an unresolved future truth"), false);
  assertStringIncludes(context, "Writer-only unresolved knowledge: 1 item(s) withheld");
});

Deno.test("integrated extraction schema uses only the provider strict subset", () => {
  const unsupported = new Set(["minLength", "maxLength", "pattern", "minimum", "maximum", "minItems", "maxItems", "uniqueItems", "format"]);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      assertEquals(unsupported.has(key), false, `unsupported strict-schema keyword: ${key}`);
      visit(child);
    }
  };
  visit(BLUEPRINT_OUTPUT_CONTRACT);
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

Deno.test("packaging resolves missing, malformed, and unknown arc references deterministically", () => {
  const raw = fixture();
  raw.sections[0].arcBeatID = "   ";
  raw.sections[1].arcBeatID = "not-a-real-beat";
  const diagnostics: Record<string, unknown> = {};
  const packaged = packageBlueprint(parseStoryBlueprint(raw), [
    { id: "setup", role: "opening" },
    { id: "climax", role: "ending" },
  ], undefined, [], diagnostics as any);
  assertEquals(packaged.map((section) => section.storyArcBeatID), ["setup", null]);
  assertEquals((diagnostics.resolvedArcBeatIDs as unknown[]).length, 1);
  assertEquals(diagnostics.unresolvedArcBeatIDs, [{ sectionID: "s2", arcBeatID: "not-a-real-beat" }]);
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

Deno.test("blueprint parser preserves duplicate material as an internal QA signal without rejecting the story", () => {
  const duplicate = fixture();
  duplicate.sections = [
    { ...duplicate.sections[0], id: "duplicate-a" },
    { ...duplicate.sections[0], id: "duplicate-b", title: "A different label" },
  ];
  duplicate.knowledge.revelationTiming = [{ revelation: "the city is observing", sectionID: "duplicate-b" }];
  const parsedDuplicate = parseStoryBlueprint(duplicate);
  assertEquals(parsedDuplicate.sections.length, 2);
  assertEquals(assertDistinctBlueprintNarrative(parsedDuplicate.sections), [
    "duplicate dramatic event: Mara draws a street",
    "duplicate narrative development: A different label",
  ]);

  const callback = fixture();
  callback.sections = [
    { ...callback.sections[0], id: "callback-a", title: "The First Line", dramaticEvent: "Mara draws a street", resultingChange: "A door appears" },
    { ...callback.sections[0], id: "callback-b", title: "The Second Line", dramaticEvent: "Mara draws a second street", resultingChange: "A bridge appears", arcBeatID: "climax", dramaticFunction: "climax" },
  ];
  callback.knowledge.revelationTiming = [{ revelation: "the city is observing", sectionID: "callback-b" }];
  assertEquals(parseStoryBlueprint(callback).sections.length, 2);
});

Deno.test("unresolved character and knowledge references are dropped from effective FKs and retained in diagnostics", () => {
  const raw = fixture();
  raw.sections[0].participatingCharacterIDs = ["mapmaker", "missing-character"];
  raw.relationships = [{ fromCharacterID: "mapmaker", toCharacterID: "missing-character", nature: "unknown", trajectory: "unknown" }];
  raw.knowledge.characterKnowledge.push({ characterID: "missing-character", knownFacts: ["noise"], withheldFacts: [] });
  raw.knowledge.relationshipDevelopments = [{ fromCharacterID: "mapmaker", toCharacterID: "missing-character", development: "noise" }];
  raw.knowledge.revelationTiming = [{ revelation: "noise", sectionID: "missing-section" }];
  const parsed = parseStoryBlueprint(raw);
  assertEquals(parsed.sections[0].participatingCharacterIDs, ["mapmaker"]);
  assertEquals(parsed.relationships, []);
  assertEquals(parsed.knowledge.characterKnowledge.length, 2);
  assertEquals(parsed.knowledge.characterKnowledge.some((item) => item.characterID === "missing-character"), false);
  assertEquals(parsed.knowledge.relationshipDevelopments, []);
  assertEquals(parsed.knowledge.revelationTiming, []);
  assert(parsed.normalizationDiagnostics!.some((entry) => entry.includes("missing-character")));
});

Deno.test("missing generated identifiers are normalized without discarding narrative material", () => {
  const raw = fixture();
  delete (raw.characters[0] as { id?: string }).id;
  delete (raw.sections[0] as { id?: string }).id;
  raw.sections[0].arcBeatID = "";
  const parsed = parseStoryBlueprint(raw);
  assertEquals(parsed.characters[0].id, "character-1");
  assertEquals(parsed.sections[0].id, "section-1");
  assertEquals(parsed.sections.length, 2);
});

Deno.test("recoverable technical classifications normalize without changing narrative fields", () => {
  const raw = fixture();
  (raw.characters[0] as { role: string }).role = "lead character";
  (raw.sections[0] as { narrativeScale: string; pov: string; dramaticFunction: string }).narrativeScale = "developed-scene";
  (raw.sections[0] as { narrativeScale: string; pov: string; dramaticFunction: string }).pov = "third person limited";
  (raw.sections[0] as { narrativeScale: string; pov: string; dramaticFunction: string }).dramaticFunction = "turning point";
  const parsed = parseStoryBlueprint(raw);
  assertEquals(parsed.characters[0].role, "supporting");
  assertEquals(parsed.sections[0].narrativeScale, "developedScene");
  assertEquals(parsed.sections[0].pov, "thirdPersonLimited");
  assertEquals(parsed.sections[0].dramaticFunction, "escalation");
  assertEquals(parsed.sections[0].dramaticEvent, "Mara draws a street");
  assert(parsed.normalizationDiagnostics!.length >= 2);
});

Deno.test("exact duplicate packaging consolidates only redundant material and records the mapping", () => {
  const raw = fixture();
  raw.sections = [
    { ...raw.sections[0], id: "same-a", recipeRequirementIDs: ["known"] },
    { ...raw.sections[0], id: "same-b", recipeRequirementIDs: ["other"] },
    { ...raw.sections[1], id: "different", dramaticEvent: "A different event", resultingChange: "A different consequence" },
  ];
  raw.knowledge.revelationTiming = [{ revelation: "the city is observing", sectionID: "different" }];
  const blueprint = parseStoryBlueprint(raw);
  const diagnostics: { consolidatedSections?: Array<{ duplicateSectionID: string; retainedSectionID: string }> } = {};
  const packaged = packageBlueprint(blueprint, [{ id: "setup" }, { id: "climax" }], undefined, [], diagnostics);
  assertEquals(packaged.map((section) => section.blueprintSectionID), ["same-a", "different"]);
  assertEquals(packaged[0].sourceBlueprintSectionIDs, ["same-a", "same-b"]);
  assertEquals(packaged[0].recipeRequirementIDs, ["known", "other"]);
  assertEquals(diagnostics.consolidatedSections, [{ duplicateSectionID: "same-b", retainedSectionID: "same-a" }]);
});

Deno.test("section context follows the effective packaged sequence after consolidation", () => {
  const raw = fixture();
  raw.sections = [
    { ...raw.sections[0], id: "same-a" },
    { ...raw.sections[0], id: "same-b" },
    { ...raw.sections[1], id: "late" },
  ];
  raw.knowledge.revelationTiming = [{ revelation: "the city is observing", sectionID: "late" }];
  const blueprint = parseStoryBlueprint(raw);
  const context = blueprintContextForSection(blueprint, "same-a", undefined, [
    { packagedSectionID: "same-a", sourceSectionIDs: ["same-a", "same-b"] },
    { packagedSectionID: "late", sourceSectionIDs: ["late"] },
  ]);
  assertEquals((context.match(/Mara draws a street/g) ?? []).length, 1);
  assertStringIncludes(context, '"id":"late"');
});

Deno.test("section context fences character knowledge until its acquisition section", () => {
  const blueprint = parseStoryBlueprint({
    ...fixture(),
    knowledge: {
      ...fixture().knowledge,
      characterKnowledge: [{ characterID: "mapmaker", knownFacts: ["the city watches"], withheldFacts: [], sourceSectionID: "s2", acquisitionSectionID: "s2" }],
    },
  });
  const before = blueprintContextForSection(blueprint, "s1");
  const after = blueprintContextForSection(blueprint, "s2");
  assertEquals(before.includes("the city watches"), false);
  assertEquals(after.includes("the city watches"), true);
});

Deno.test("section context keeps unresolved knowledge writer-only and allows only explicit initial knowledge", () => {
  const raw = fixture();
  raw.knowledge.characterKnowledge = [
    { characterID: "mapmaker", knownFacts: ["initial fact"], withheldFacts: [], sourceSectionID: null, acquisitionSectionID: null },
    { characterID: "mapmaker", knownFacts: ["ambiguous fact"], withheldFacts: [], sourceSectionID: "s1::missing", acquisitionSectionID: "s1::missing" },
    { characterID: "mapmaker", knownFacts: ["missing fact"], withheldFacts: [], sourceSectionID: "does-not-exist", acquisitionSectionID: "does-not-exist" },
  ];
  const context = blueprintContextForSection(parseStoryBlueprint(raw), "s1");
  assertStringIncludes(context, "initial fact");
  const establishedLine = context.split("\n").find((line) => line.startsWith("Character knowledge boundaries:")) ?? "";
  assertEquals(establishedLine.includes("ambiguous fact"), false);
  assertEquals(establishedLine.includes("missing fact"), false);
  assertStringIncludes(context, "Unresolved character knowledge (writer-only planning");
  assertStringIncludes(context, "ambiguous fact");
  assertStringIncludes(context, "missing fact");
});

Deno.test("checkpoint repair never reuses valid hashes from incompatible source or schema contracts", async () => {
  const rawHash = async (value: string) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  const source = "Mara draws the line.";
  const sourceHash = await rawHash(source);
  const segment = { ...segmentCreativeOutline(source, 1_000)[0], sourceHash, segmentHash: await rawHash(source) };
  const output = { schema: "cathedralos.story_blueprint", version: 1, sections: [{ id: "s1" }] };
  const outputHash = await hashBoundedExtractionValue(output);
  const base: any = {
    sourceHash,
    schemaVersion: "integrated-bounded-extraction-v2",
    hashVersion: BOUNDED_EXTRACTION_HASH_VERSION,
    segments: [segment],
    global: output,
    globalOutputHash: outputHash,
    globalAttemptKey: "global-attempt",
    batches: [{ id: "batch-1", segmentIDs: [segment.id], ordinal: 0, status: "completed", output, outputHash, attemptKey: "batch-attempt" }],
  };
  const incompatibleSchema = await repairBoundedExtractionCheckpoint({ ...base, schemaVersion: "old-schema" }, source, sourceHash, [segment]);
  assertEquals(incompatibleSchema.global, undefined);
  assertEquals(incompatibleSchema.batches[0].status, "pending");
  const differentSource = "Ivo redraws the line.";
  const differentSourceHash = await rawHash(differentSource);
  const differentSegments = await Promise.all(segmentCreativeOutline(differentSource, 1_000).map(async (item) => ({ ...item, sourceHash: differentSourceHash, segmentHash: await rawHash(item.text) })));
  const repairedDifferentSource = await repairBoundedExtractionCheckpoint(base, differentSource, differentSourceHash, differentSegments);
  assertEquals(repairedDifferentSource.global, undefined);
  assertEquals(repairedDifferentSource.batches[0].status, "pending");
});

Deno.test("temporal character knowledge keeps facts eligible at their own acquisition sections", () => {
  const sourceSection = (id: string, ordinal: number) => ({ id, title: `Section ${id}`, summary: "A section", participatingCharacterIDs: ["mapmaker"], entryCircumstances: "The prior state holds.", dramaticEvent: `Mara acts in ${id}.`, resultingChange: `The story changes in ${id}.`, closingCircumstances: "The next section follows.", narrativeScale: "chapter", pov: "thirdPersonLimited", dramaticFunction: ordinal === 7 ? "resolution" : "escalation", arcBeatID: "setup", recipeRequirementIDs: [], futureKnowledge: null });
  const global = fixture();
  global.sections = [];
  global.knowledge = { characterKnowledge: [], relationshipDevelopments: [], revelationTiming: [] };
  const result = mergeBoundedExtractionParts(global, [
    { segment: { id: "source-1", ordinal: 0, startOffset: 0, endOffset: 10, text: "one" }, value: { sections: [sourceSection("s1", 1)], knowledge: { characterKnowledge: [{ characterID: "mapmaker", knownFacts: ["fact one"], withheldFacts: [], sourceSectionID: "s1", acquisitionSectionID: "s1" }] } } },
    { segment: { id: "source-4", ordinal: 1, startOffset: 10, endOffset: 20, text: "four" }, value: { sections: [sourceSection("s4", 4)], knowledge: { characterKnowledge: [{ characterID: "mapmaker", knownFacts: ["fact four"], withheldFacts: [], sourceSectionID: "s4", acquisitionSectionID: "s4" }] } } },
    { segment: { id: "source-7", ordinal: 2, startOffset: 20, endOffset: 30, text: "seven" }, value: { sections: [sourceSection("s7", 7)], knowledge: { characterKnowledge: [{ characterID: "mapmaker", knownFacts: ["fact seven"], withheldFacts: [], sourceSectionID: "s7", acquisitionSectionID: "s7" }] } } },
  ]);
  const blueprint = parseStoryBlueprint(result);
  const beforeFour = blueprintContextForSection(blueprint, "s1");
  const beforeSeven = blueprintContextForSection(blueprint, "s4");
  const atSeven = blueprintContextForSection(blueprint, "s7");
  assertEquals(beforeFour.includes("fact one"), true);
  assertEquals(beforeFour.includes("fact four"), false);
  assertEquals(beforeSeven.includes("fact one"), true);
  assertEquals(beforeSeven.includes("fact four"), true);
  assertEquals(beforeSeven.includes("fact seven"), false);
  assertEquals(atSeven.includes("fact seven"), true);
});

Deno.test("authored character coverage requires stable IDs and rejects ambiguous names", () => {
  const blueprint = parseStoryBlueprint(fixture());
  const recipe = {
    selectedCharacters: [
      { id: "mapmaker", name: "Mara" },
      { id: "missing", name: "Ivo" },
      { name: "Mara" },
    ],
  };
  const coverage = assessAuthoredCharacterCoverage(recipe, blueprint);
  assertEquals(coverage.represented, ["mapmaker", "Mara"]);
  assertEquals(coverage.missing, ["missing"]);

  const duplicateNameBlueprint = parseStoryBlueprint({
    ...fixture(),
    characters: [
      ...fixture().characters,
      { ...fixture().characters[0], id: "other-mapmaker", name: "Mara" },
    ],
  });
  const duplicateCoverage = assessAuthoredCharacterCoverage({ selectedCharacters: [{ name: "Mara" }] }, duplicateNameBlueprint);
  assertEquals(duplicateCoverage.represented, []);
  assertEquals(duplicateCoverage.missing, ["Mara"]);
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
  assertEquals(packaged.map((section) => section.blueprintSectionID), raw.sections.map((section: any) => section.id));
  assert(projectedBlueprintWords(packaged) >= 115000);
  assert(packaged.some((section) => section.container !== "scene"));
  const residual = packageBlueprint(parseStoryBlueprint(fixture()), [{ id: "setup" }, { id: "climax" }], 115000, [{ container: "chapter", targetWords: 114000 }]);
  assert(projectedBlueprintWords(residual) <= 115000 - 114000 + 4200);
});

Deno.test("integrated packaging covers the requested allocation matrix without inventing sections", () => {
  const arc = [{ id: "setup" }, { id: "climax" }];
  const makeBlueprint = (count: number, scale: StoryBlueprintSection["narrativeScale"] = "scene") =>
    parseStoryBlueprint({
      ...fixture(),
      knowledge: { ...fixture().knowledge, revelationTiming: count > 1 ? [{ revelation: "the city is observing", sectionID: "matrix-2" }] : [] },
      sections: Array.from({ length: count }, (_, index) => ({
        ...fixture().sections[index % 2],
        id: `matrix-${index + 1}`,
        title: `Matrix section ${index + 1}`,
        summary: `Distinct development ${index + 1}`,
        dramaticEvent: `Distinct event ${index + 1}`,
        resultingChange: `Distinct consequence ${index + 1}`,
        closingCircumstances: `Distinct closing state ${index + 1}`,
        narrativeScale: scale,
        arcBeatID: index % 2 === 0 ? "setup" : "climax",
      })),
    });

  const cases = [
    { name: "40-section novel", count: 40, target: 115000, minimum: 115000 },
    { name: "45-section novel", count: 45, target: 115000, minimum: 115000 },
    { name: "impossible single-section target", count: 1, target: 115000, minimum: 0, scale: "chapter" as const },
    { name: "short-story target", count: 2, target: 5250, minimum: 5250 },
  ];

  for (const testCase of cases) {
    const packaged = packageBlueprint(
      makeBlueprint(testCase.count, testCase.scale),
      arc,
      testCase.target,
    );
    assertEquals(packaged.length, testCase.count, `${testCase.name}: packaging must not invent sections`);
    assertEquals(new Set(packaged.map((section) => section.blueprintSectionID)).size, testCase.count, `${testCase.name}: stable section IDs`);
    assertEquals(packaged.every((section) => section.plannedWordRange.minWords <= section.plannedWordRange.targetWords && section.plannedWordRange.targetWords <= section.plannedWordRange.maxWords), true, `${testCase.name}: legal word ranges`);
    if (testCase.minimum > 0) assert(projectedBlueprintWords(packaged) >= testCase.minimum, `${testCase.name}: target is reached deterministically`);
    else assert(projectedBlueprintWords(packaged) < testCase.target, `${testCase.name}: impossible target remains bounded`);
  }

  const partiallyCompleted = packageBlueprint(makeBlueprint(2), arc, 15000, [{ container: "chapter", targetWords: 10000 }]);
  assert(partiallyCompleted.every((section) => section.plannedWordRange.minWords <= section.plannedWordRange.targetWords && section.plannedWordRange.targetWords <= section.plannedWordRange.maxWords));
  assert(projectedBlueprintWords(partiallyCompleted) <= 15000, "new allocation never exceeds the total target");

  const existingWithoutExplicitTarget = packageBlueprint(makeBlueprint(4), arc, 115000, [{ container: "chapter" }]);
  assert(existingWithoutExplicitTarget.every((section) => section.plannedWordRange.minWords <= section.plannedWordRange.targetWords && section.plannedWordRange.targetWords <= section.plannedWordRange.maxWords));
});
