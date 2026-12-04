/**
 * Isolated StoryDonkey planning path.  This module deliberately owns no
 * creative repair or expansion: the provider invents one complete blueprint,
 * then this code only validates, preserves, and packages it.
 */

export const INTEGRATED_BLUEPRINT_PATH = "integrated_blueprint_v1";
export const INTEGRATED_BLUEPRINT_SCHEMA = "cathedralos.story_blueprint";

export interface StoryBlueprintCharacter {
  id: string;
  name: string;
  role: "principal" | "supporting" | "minor" | "cameo";
  personality: string;
  motivations: string;
  contradictions: string;
  relationships: Array<{ characterID: string; nature: string; trajectory: string }>;
  trajectory: string;
  provenance: "authored" | "generated";
}

export interface StoryBlueprintSection {
  id: string;
  title: string;
  summary: string;
  participatingCharacterIDs: string[];
  entryCircumstances: string;
  dramaticEvent: string;
  resultingChange: string;
  closingCircumstances: string;
  narrativeScale: "scene" | "developedScene" | "setPiece" | "sceneSequence" | "chapter";
  arcBeatID?: string;
  futureKnowledge?: string;
}

export interface StoryBlueprint {
  schema: typeof INTEGRATED_BLUEPRINT_SCHEMA;
  version: 1;
  identity: {
    premise: string;
    genre: string;
    tone: string;
    narrativeApproach: string;
    intendedExperience: string;
    endingDirection: string;
  };
  characters: StoryBlueprintCharacter[];
  relationships: Array<{ fromCharacterID: string; toCharacterID: string; nature: string; trajectory: string }>;
  world: {
    locations: string[];
    institutions: string[];
    rules: string[];
    importantObjects: string[];
    constraints: string[];
  };
  sections: StoryBlueprintSection[];
  outcomes: {
    transformations: string[];
    revelations: string[];
    climax: string;
    irreversibleConsequences: string[];
    finalStates: string[];
    unresolvedThreads: string[];
  };
}

export interface BlueprintSectionContract {
  title: string;
  summary: string;
  container: string;
  pov: string;
  terminalBeat: string;
  entryState: string;
  dramaticEvent: string;
  resultingChange: string;
  terminalState: string;
  storyArcBeatID: string;
  recipeRequirementIDs: string[];
}

export function integratedBlueprintPrompt(input: {
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
  existingSections: unknown[];
  authorInstructions?: string;
}): { system: string; user: string } {
  return {
    system: `You are the creative author for StoryDonkey. Invent the complete story holistically before it is packaged for an application. Preserve the author's premise, selected characters, relationships, world, tone, motifs, themes, non-negotiables, arc experience, format, and intended length. Develop personalities, ambitions, contradictions, causal events, locations, rules, escalation, reversals, revelations, climax, ending, and consequences as one connected story. Every selected character must be meaningfully represented at an appropriate scale; sparse characters are an invitation to invent, not permission to discard them. The Story Arc guides dramatic progression but does not dictate an antagonist, moral direction, conflict type, or resolution method. Do not force interpersonal conflict, equal beat allocation, fixed section quotas, or a conventional ending. Return only a complete JSON Story Blueprint matching the supplied schema. This is the only creative planning call; do not return a plan for another model.`,
    user: JSON.stringify({
      schema: INTEGRATED_BLUEPRINT_SCHEMA,
      requiredShape: "identity, characters, relationships, world, ordered sections, outcomes",
      format: input.requestedFormat,
      targetFinishedProseWords: input.targetWords,
      authorInstructions: input.authorInstructions ?? null,
      canonicalRecipe: input.recipe,
      selectedArc: input.arc,
      existingAcceptedSections: input.existingSections,
    }, null, 2),
  };
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function assertArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`story blueprint ${label} must be an array`);
  return value;
}

export function parseStoryBlueprint(value: unknown): StoryBlueprint {
  if (!value || typeof value !== "object") throw new Error("story blueprint must be an object");
  const candidate = value as Record<string, unknown>;
  if (candidate.schema !== INTEGRATED_BLUEPRINT_SCHEMA || candidate.version !== 1) {
    throw new Error("unsupported story blueprint schema");
  }
  const identity = candidate.identity as Record<string, unknown>;
  const world = candidate.world as Record<string, unknown>;
  const outcomes = candidate.outcomes as Record<string, unknown>;
  if (!identity || !world || !outcomes) throw new Error("story blueprint missing identity, world, or outcomes");
  const characters = assertArray(candidate.characters, "characters").map((raw, index) => {
    const c = raw as Record<string, unknown>;
    const role = c.role;
    if (!["principal", "supporting", "minor", "cameo"].includes(String(role))) throw new Error(`invalid character role at ${index}`);
    return {
      id: text(c.id, `character_${index + 1}`), name: text(c.name, `Character ${index + 1}`), role: role as StoryBlueprintCharacter["role"],
      personality: text(c.personality), motivations: text(c.motivations), contradictions: text(c.contradictions),
      relationships: assertArray(c.relationships ?? [], `character ${index} relationships`).map((r) => {
        const relation = r as Record<string, unknown>;
        return { characterID: text(relation.characterID), nature: text(relation.nature), trajectory: text(relation.trajectory) };
      }), trajectory: text(c.trajectory), provenance: (c.provenance === "authored" ? "authored" : "generated") as "authored" | "generated",
    };
  });
  const sections = assertArray(candidate.sections, "sections").map((raw, index) => {
    const s = raw as Record<string, unknown>;
    const scale = text(s.narrativeScale, "scene");
    if (!["scene", "developedScene", "setPiece", "sceneSequence", "chapter"].includes(scale)) throw new Error(`invalid narrative scale at ${index}`);
    return {
      id: text(s.id, `section_${String(index + 1).padStart(3, "0")}`), title: text(s.title, `Section ${index + 1}`), summary: text(s.summary),
      participatingCharacterIDs: assertArray(s.participatingCharacterIDs ?? [], `section ${index} characters`).map(String),
      entryCircumstances: text(s.entryCircumstances), dramaticEvent: text(s.dramaticEvent), resultingChange: text(s.resultingChange),
      closingCircumstances: text(s.closingCircumstances), narrativeScale: scale as StoryBlueprintSection["narrativeScale"],
      arcBeatID: typeof s.arcBeatID === "string" ? s.arcBeatID : undefined, futureKnowledge: typeof s.futureKnowledge === "string" ? s.futureKnowledge : undefined,
    };
  });
  if (sections.length === 0) throw new Error("story blueprint must contain ordered sections");
  return {
    schema: INTEGRATED_BLUEPRINT_SCHEMA, version: 1,
    identity: { premise: text(identity.premise), genre: text(identity.genre), tone: text(identity.tone), narrativeApproach: text(identity.narrativeApproach), intendedExperience: text(identity.intendedExperience), endingDirection: text(identity.endingDirection) },
    characters,
    relationships: assertArray(candidate.relationships ?? [], "relationships").map((raw) => { const r = raw as Record<string, unknown>; return { fromCharacterID: text(r.fromCharacterID), toCharacterID: text(r.toCharacterID), nature: text(r.nature), trajectory: text(r.trajectory) }; }),
    world: { locations: assertArray(world.locations ?? [], "locations").map(String), institutions: assertArray(world.institutions ?? [], "institutions").map(String), rules: assertArray(world.rules ?? [], "rules").map(String), importantObjects: assertArray(world.importantObjects ?? [], "importantObjects").map(String), constraints: assertArray(world.constraints ?? [], "constraints").map(String) },
    sections,
    outcomes: { transformations: assertArray(outcomes.transformations ?? [], "transformations").map(String), revelations: assertArray(outcomes.revelations ?? [], "revelations").map(String), climax: text(outcomes.climax), irreversibleConsequences: assertArray(outcomes.irreversibleConsequences ?? [], "irreversibleConsequences").map(String), finalStates: assertArray(outcomes.finalStates ?? [], "finalStates").map(String), unresolvedThreads: assertArray(outcomes.unresolvedThreads ?? [], "unresolvedThreads").map(String) },
  };
}

function containerFor(scale: StoryBlueprintSection["narrativeScale"]): string {
  return scale;
}

/** Package only: no new events, reordered sections, or creative substitutions. */
export function packageBlueprint(
  blueprint: StoryBlueprint,
  arcBeats: Array<{ id: string; label?: string; role?: string }>,
): BlueprintSectionContract[] {
  const beatIDs = new Set(arcBeats.map((beat) => beat.id));
  return blueprint.sections.map((section, index) => {
    const beatID = section.arcBeatID && beatIDs.has(section.arcBeatID)
      ? section.arcBeatID
      : arcBeats[Math.min(arcBeats.length - 1, Math.floor(index * arcBeats.length / blueprint.sections.length))]?.id;
    if (!beatID) throw new Error("cannot package blueprint without Story Arc beats");
    return {
      title: section.title,
      summary: section.summary,
      container: containerFor(section.narrativeScale),
      pov: "thirdPersonLimited",
      terminalBeat: section.closingCircumstances || section.resultingChange,
      entryState: section.entryCircumstances,
      dramaticEvent: section.dramaticEvent,
      resultingChange: section.resultingChange,
      terminalState: section.closingCircumstances,
      storyArcBeatID: beatID,
      recipeRequirementIDs: [],
    };
  });
}

export function blueprintContextForSection(blueprint: StoryBlueprint, sectionID: string): string {
  const index = blueprint.sections.findIndex((section) => section.id === sectionID);
  if (index < 0) return "";
  const section = blueprint.sections[index];
  const characterIDs = new Set(section.participatingCharacterIDs);
  const characters = blueprint.characters.filter((character) => characterIDs.has(character.id));
  const prior = blueprint.sections.slice(Math.max(0, index - 3), index).map((item) => ({ id: item.id, title: item.title, result: item.resultingChange }));
  const future = blueprint.sections.slice(index + 1, index + 4).map((item) => ({ id: item.id, title: item.title, development: item.dramaticEvent }));
  return [
    "## Authoritative Generated Story Knowledge",
    `Story premise: ${blueprint.identity.premise}`,
    `Ending direction: ${blueprint.identity.endingDirection}`,
    `World rules: ${blueprint.world.rules.join("; ") || "none recorded"}`,
    `Locations: ${blueprint.world.locations.join("; ") || "none recorded"}`,
    `Characters in this section: ${characters.map((c) => `${c.name}: ${c.personality}; motivations=${c.motivations}; trajectory=${c.trajectory}`).join(" | ") || "none recorded"}`,
    `Prior planned developments (not necessarily realized prose): ${JSON.stringify(prior)}`,
    `Future planned developments (not yet realized; do not disclose early): ${JSON.stringify(future)}`,
    `Current authoritative development: ${section.dramaticEvent}`,
  ].join("\n");
}
