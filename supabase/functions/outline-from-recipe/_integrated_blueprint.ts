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
  pov: "firstPerson" | "secondPerson" | "thirdPersonLimited" | "thirdPersonOmniscient";
  dramaticFunction: "setup" | "incitement" | "commitment" | "escalation" | "reversal" | "crisis" | "climax" | "consequence" | "resolution" | "aftermath" | "transformation";
  arcBeatID: string;
  recipeRequirementIDs: string[];
  futureKnowledge?: string;
}

export interface StoryBlueprintKnowledge {
  characterKnowledge: Array<{ characterID: string; knownFacts: string[]; withheldFacts: string[]; sourceSectionID: string | null; acquisitionSectionID: string | null }>;
  relationshipDevelopments: Array<{ fromCharacterID: string; toCharacterID: string; development: string; sectionID: string | null }>;
  revelationTiming: Array<{ revelation: string; sectionID: string }>;
  /** Facts whose narrative timing could not be resolved without guessing. */
  writerOnlyKnowledge?: Array<Record<string, unknown>>;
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
  knowledge: StoryBlueprintKnowledge;
  sections: StoryBlueprintSection[];
  outcomes: {
    transformations: string[];
    revelations: string[];
    climax: string;
    irreversibleConsequences: string[];
    finalStates: string[];
    unresolvedThreads: string[];
  };
  normalizationDiagnostics?: string[];
}

export interface CreativeSourceSegment {
  id: string;
  ordinal: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface CreativeArtifactCheckpoint {
  state: "none" | "incomplete" | "complete";
  artifactHash: string | null;
  continuationOrdinal: number;
  providerAttemptKey: string | null;
}

/** Deterministically segment a saved creative artifact without dropping or
 * reordering source text. This is the source accounting primitive used by
 * bounded technical extraction; it never changes the authoritative artifact. */
export function segmentCreativeOutline(
  source: string,
  maxCharacters = 24_000,
): CreativeSourceSegment[] {
  if (!source) return [];
  if (!Number.isFinite(maxCharacters) || maxCharacters < 1_000) {
    throw new Error("creative outline segment size must be at least 1,000 characters");
  }
  const segments: CreativeSourceSegment[] = [];
  let startOffset = 0;
  while (startOffset < source.length) {
    let endOffset = Math.min(source.length, startOffset + Math.floor(maxCharacters));
    if (endOffset < source.length) {
      const boundaryCandidates = [
        source.lastIndexOf("\n\n", endOffset),
        source.lastIndexOf(". ", endOffset),
        source.lastIndexOf(" ", endOffset),
      ].filter((candidate) => candidate > startOffset + Math.floor(maxCharacters * 0.5));
      const boundary = Math.max(...boundaryCandidates, startOffset);
      if (boundary > startOffset) {
        endOffset = source[boundary] === " " ? boundary + 1 : boundary + 2;
        endOffset = Math.min(source.length, endOffset);
      }
    }
    const text = source.slice(startOffset, endOffset);
    if (!text) throw new Error("creative outline segmentation made no progress");
    const ordinal = segments.length;
    segments.push({
      id: `creative-source-${ordinal + 1}-${startOffset}-${endOffset}`,
      ordinal,
      startOffset,
      endOffset,
      text,
    });
    startOffset = endOffset;
  }
  return segments;
}

/** Split one persisted source range for technical request-size reasons only.
 * The returned ranges remain byte-exact and preserve source order; this never
 * changes or regenerates the creative artifact. */
export function subdivideCreativeSourceSegment(segment: CreativeSourceSegment, maxCharacters: number): CreativeSourceSegment[] {
  return segmentCreativeOutline(segment.text, maxCharacters).map((child, index) => ({
    ...child,
    id: `${segment.id}-sub-${index + 1}`,
    ordinal: segment.ordinal + index,
    startOffset: segment.startOffset + child.startOffset,
    endOffset: segment.startOffset + child.endOffset,
  }));
}

export interface BoundedExtractionSegmentInput extends CreativeSourceSegment {
  sourceHash: string;
  segmentHash?: string;
}

export interface BoundedExtractionCheckpoint {
  sourceHash: string;
  schemaVersion: string;
  hashVersion?: string;
  segments: BoundedExtractionSegmentInput[];
  global?: Record<string, unknown>;
  globalOutputHash?: string;
  globalAttemptKey?: string;
  globalAttemptCount?: number;
  globalSkipped?: boolean;
  batches: Array<{
    id: string;
    segmentIDs: string[];
    ordinal: number;
    status: "pending" | "completed";
    output?: Record<string, unknown>;
    outputHash?: string;
    attemptKey?: string;
    attemptCount?: number;
  }>;
}

/** Versioned canonical representation used for persisted extraction hashes.
 * JSONB does not preserve object property order, and provider formatting is
 * not part of the extracted meaning. Arrays remain ordered because their
 * order is narrative data. */
export const BOUNDED_EXTRACTION_HASH_VERSION = "canonical-json-v1";

export function canonicalExtractionJSON(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalExtractionJSON).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalExtractionJSON((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export async function hashBoundedExtractionValue(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalExtractionJSON(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function extractionHash(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Validate technical checkpoints against the immutable creative artifact. A
 * completed flag is insufficient: damaged technical work is rebuilt while
 * the creative artifact remains untouched. */
export async function validateBoundedExtractionCheckpoint(
  checkpoint: BoundedExtractionCheckpoint,
  source: string,
): Promise<boolean> {
  if (checkpoint.schemaVersion !== "integrated-bounded-extraction-v2" || checkpoint.hashVersion !== BOUNDED_EXTRACTION_HASH_VERSION ||
    !checkpoint.sourceHash || await extractionHash(source) !== checkpoint.sourceHash) return false;
  const segments = [...checkpoint.segments].sort((a, b) => a.ordinal - b.ordinal);
  if (!segments.length || segments[0].startOffset !== 0 || segments.at(-1)?.endOffset !== source.length) return false;
  const segmentIDs = new Set<string>();
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segmentIDs.has(segment.id) || segment.ordinal !== index || !Number.isInteger(segment.startOffset) || !Number.isInteger(segment.endOffset) ||
      segment.startOffset < 0 || segment.endOffset > source.length || segment.endOffset <= segment.startOffset ||
      (index > 0 && segment.startOffset !== segments[index - 1].endOffset) ||
      segment.text !== source.slice(segment.startOffset, segment.endOffset) ||
      segment.sourceHash !== checkpoint.sourceHash) return false;
    segmentIDs.add(segment.id);
    if (segment.segmentHash && await extractionHash(segment.text) !== segment.segmentHash) return false;
  }
  const batchIDs = new Set<string>();
  const coveredSegments = new Set<string>();
  const batches = [...checkpoint.batches].sort((a, b) => a.ordinal - b.ordinal);
  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index];
    if (batchIDs.has(batch.id) || !batch.segmentIDs.length || batch.segmentIDs.some((id) => !segments.some((segment) => segment.id === id))) return false;
    if (batch.ordinal !== index || batch.segmentIDs.some((id) => coveredSegments.has(id))) return false;
    batchIDs.add(batch.id);
    batch.segmentIDs.forEach((id) => coveredSegments.add(id));
    if (batch.status === "completed" && (!batch.output || !batch.outputHash || !batch.attemptKey || await hashBoundedExtractionValue(batch.output) !== batch.outputHash)) return false;
  }
  if (coveredSegments.size !== segments.length) return false;
  if (checkpoint.global && (!checkpoint.globalOutputHash || !checkpoint.globalAttemptKey || await hashBoundedExtractionValue(checkpoint.global) !== checkpoint.globalOutputHash)) return false;
  return !checkpoint.global || Boolean(checkpoint.globalAttemptKey);
}

/** Upgrade/recover technical state without touching the authoritative
 * creative artifact. Valid outputs stay completed; only outputs whose own
 * hash/identity is invalid become pending. Attempt keys remain attached so
 * the billing layer can reconcile a previously settled provider attempt
 * before any redispatch. */
export async function repairBoundedExtractionCheckpoint(
  checkpoint: BoundedExtractionCheckpoint | undefined,
  source: string,
  sourceHash: string,
  fallbackSegments: BoundedExtractionSegmentInput[],
): Promise<BoundedExtractionCheckpoint> {
  const usableSegments = async (candidate: BoundedExtractionSegmentInput[]): Promise<boolean> => {
    const ordered = [...candidate].sort((a, b) => a.ordinal - b.ordinal);
    if (!ordered.length || ordered[0].startOffset !== 0 || ordered.at(-1)?.endOffset !== source.length) return false;
    for (let index = 0; index < ordered.length; index++) {
      const segment = ordered[index];
      if (segment.sourceHash !== sourceHash || segment.ordinal !== index || segment.text !== source.slice(segment.startOffset, segment.endOffset) ||
        (index > 0 && segment.startOffset !== ordered[index - 1].endOffset) ||
        (segment.segmentHash && await extractionHash(segment.text) !== segment.segmentHash)) return false;
    }
    return true;
  };
  // Keep the persisted subdivision plan when it still identifies exact source
  // ranges. A damaged output hash must not collapse valid subdivisions back to
  // the original 12K plan.
  const segments = checkpoint?.segments && await usableSegments(checkpoint.segments) ? checkpoint.segments : fallbackSegments;
  const segmentByID = new Map(segments.map((segment) => [segment.id, segment]));
  const compatibleContract = checkpoint?.sourceHash === sourceHash &&
    checkpoint.schemaVersion === "integrated-bounded-extraction-v2" &&
    checkpoint.hashVersion === BOUNDED_EXTRACTION_HASH_VERSION;
  const priorBatches = checkpoint?.batches ?? [];
  const repairedBatches: BoundedExtractionCheckpoint["batches"] = [];
  for (let ordinal = 0; ordinal < segments.length; ordinal++) {
    const segment = segments[ordinal];
    const prior = priorBatches.find((candidate) => candidate.segmentIDs.length === 1 && candidate.segmentIDs[0] === segment.id);
    const priorSegmentsMatch = Boolean(prior && prior.segmentIDs.length > 0 && prior.segmentIDs.every((id) => segmentByID.has(id)));
    const valid = Boolean(compatibleContract && priorSegmentsMatch && prior?.status === "completed" && prior.output && prior.outputHash && prior.attemptKey &&
      await hashBoundedExtractionValue(prior.output) === prior.outputHash);
    repairedBatches.push({
      id: priorSegmentsMatch && prior ? prior.id : `${sourceHash}:${segment.id}`,
      segmentIDs: [segment.id],
      ordinal,
      status: valid ? "completed" : "pending",
      ...(valid ? { output: prior!.output, outputHash: prior!.outputHash } : {}),
      ...(priorSegmentsMatch && prior?.attemptKey ? { attemptKey: prior.attemptKey } : {}),
      ...(priorSegmentsMatch && prior?.attemptCount ? { attemptCount: prior.attemptCount } : {}),
    });
  }
  const globalValid = Boolean(compatibleContract && checkpoint?.global && checkpoint.globalOutputHash && checkpoint.globalAttemptKey &&
    await hashBoundedExtractionValue(checkpoint.global) === checkpoint.globalOutputHash);
  return {
    sourceHash,
    schemaVersion: "integrated-bounded-extraction-v2",
    hashVersion: BOUNDED_EXTRACTION_HASH_VERSION,
    segments,
    ...(globalValid ? {
      global: checkpoint!.global,
      globalOutputHash: checkpoint!.globalOutputHash,
      globalAttemptKey: checkpoint!.globalAttemptKey,
      globalAttemptCount: checkpoint!.globalAttemptCount,
    } : {
      ...(checkpoint?.globalAttemptKey ? { globalAttemptKey: checkpoint.globalAttemptKey } : {}),
      ...(checkpoint?.globalAttemptCount ? { globalAttemptCount: checkpoint.globalAttemptCount } : {}),
      ...(checkpoint?.globalSkipped ? { globalSkipped: true } : {}),
    }),
    batches: repairedBatches,
  };
}

/** Append a continuation at a natural boundary without imposing a new
 * paragraph on a sentence interrupted mid-stream. A small exact-overlap
 * check removes only provider replay, never merely similar narrative. */
export function appendCreativeContinuation(previous: string, continuation: string): string {
  const left = previous.trimEnd();
  let right = continuation.trimStart();
  const maxOverlap = Math.min(200, left.length, right.length);
  for (let overlap = maxOverlap; overlap >= 8; overlap--) {
    if (left.slice(-overlap) === right.slice(0, overlap)) {
      right = right.slice(overlap).trimStart();
      break;
    }
  }
  if (!right) return left;
  if (!left) return right;
  const headingOrParagraph = /^#{1,6}\s/.test(right);
  const punctuation = /^[,.;:!?)]/.test(right);
  const separator = punctuation
    ? ""
    : headingOrParagraph || /[.!?]$/.test(left)
    ? "\n\n"
    : " ";
  return `${left}${separator}${right}`;
}

export interface AuthoredCharacterCoverage {
  selected: string[];
  represented: string[];
  missing: string[];
}

function narrativeKey(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function classificationKey(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Record deterministic duplicate signals without making creative quality a
 * persistence gate. The original blueprint remains authoritative: a signal
 * is internal QA data, not permission to discard or rewrite story material.
 */
export function assertDistinctBlueprintNarrative(sections: StoryBlueprintSection[]): string[] {
  const diagnostics: string[] = [];
  const titles = new Set<string>();
  const events = new Set<string>();
  const eventChanges = new Set<string>();
  const climaxEvents = new Set<string>();
  for (const section of sections) {
    const title = narrativeKey(section.title);
    const event = narrativeKey(section.dramaticEvent);
    const change = narrativeKey(section.resultingChange);
    const terminal = narrativeKey(section.closingCircumstances);
    const eventChange = `${event}|${change}`;
    const terminalDevelopment = `${change}|${terminal}`;
    if (titles.has(title)) diagnostics.push(`duplicate narrative title: ${section.title}`);
    if (events.has(event)) diagnostics.push(`duplicate dramatic event: ${section.dramaticEvent}`);
    if (eventChanges.has(eventChange) || eventChanges.has(terminalDevelopment)) {
      diagnostics.push(`duplicate narrative development: ${section.title}`);
    }
    if (section.dramaticFunction === "climax" && climaxEvents.has(event)) {
      diagnostics.push(`repeated climactic event: ${section.dramaticEvent}`);
    }
    titles.add(title);
    events.add(event);
    eventChanges.add(eventChange);
    eventChanges.add(terminalDevelopment);
    if (section.dramaticFunction === "climax") climaxEvents.add(event);
  }
  return diagnostics;
}

export function assessAuthoredCharacterCoverage(recipe: unknown, blueprint: StoryBlueprint): AuthoredCharacterCoverage {
  const selected = Array.isArray((recipe as Record<string, unknown> | null)?.selectedCharacters)
    ? (recipe as Record<string, unknown>).selectedCharacters as unknown[]
    : [];
  const selectedRefs = selected.map((item, index) => {
    if (typeof item === "string") return { ref: item.trim(), stableID: null };
    const record = item as Record<string, unknown>;
    const stableID = typeof record?.id === "string" && record.id.trim() ? record.id.trim() : null;
    return { ref: text(record?.name ?? stableID, `selected_character_${index + 1}`), stableID };
  }).filter((item) => Boolean(item.ref));
  const byID = new Set(blueprint.characters.map((character) => character.id.toLowerCase()));
  const participating = new Set(blueprint.sections.flatMap((section) => section.participatingCharacterIDs));
  const byIDCharacter = new Map(blueprint.characters.map((character) => [character.id.toLowerCase(), character]));
  const byName = new Map<string, string[]>();
  for (const character of blueprint.characters) {
    const key = character.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), character.id]);
  }
  const resolves = ({ ref, stableID }: { ref: string; stableID: string | null }) => {
    const id = stableID
      ? (byID.has(stableID.toLowerCase()) ? stableID : null)
      : (byName.get(ref.toLowerCase())?.length === 1 ? byName.get(ref.toLowerCase())![0] : null);
    const character = id ? byIDCharacter.get(id.toLowerCase()) : undefined;
    return id && character?.provenance === "authored" && participating.has(id) ? id : null;
  };
  const represented: string[] = [];
  const missing: string[] = [];
  for (const item of selectedRefs) {
    if (resolves(item)) represented.push(item.stableID ?? item.ref);
    else missing.push(item.stableID ?? item.ref);
  }
  return { selected: selectedRefs.map(({ ref, stableID }) => stableID ?? ref), represented, missing };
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
  blueprintSectionID: string;
  plannedWordRange: { minWords: number; maxWords: number; targetWords: number };
  dramaticFunction: StoryBlueprintSection["dramaticFunction"];
  recipeRequirementIDs: string[];
  storyArcBeatID: string | null;
  sourceBlueprintSectionIDs: string[];
}

export interface BlueprintPackagingDiagnostics {
  droppedRecipeRequirementIDs?: Array<{ sectionID: string; requirementIDs: string[] }>;
  unresolvedArcBeatIDs?: Array<{ sectionID: string; arcBeatID: string }>;
  resolvedArcBeatIDs?: Array<{ sectionID: string; requestedArcBeatID: string; resolvedArcBeatID: string; reason: string }>;
  consolidatedSections?: Array<{ duplicateSectionID: string; retainedSectionID: string }>;
}

export const BLUEPRINT_OUTPUT_CONTRACT = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "version", "identity", "characters", "relationships", "world", "knowledge", "sections", "outcomes"],
  properties: {
    schema: { type: "string", enum: [INTEGRATED_BLUEPRINT_SCHEMA] },
    version: { type: "integer", enum: [1] },
    identity: { type: "object", additionalProperties: false, required: ["premise", "genre", "tone", "narrativeApproach", "intendedExperience", "endingDirection"], properties: Object.fromEntries(["premise", "genre", "tone", "narrativeApproach", "intendedExperience", "endingDirection"].map((key) => [key, { type: "string" }])) },
    characters: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "name", "role", "personality", "motivations", "contradictions", "relationships", "trajectory", "provenance"], properties: { id: { type: "string" }, name: { type: "string" }, role: { type: "string", enum: ["principal", "supporting", "minor", "cameo"] }, personality: { type: "string" }, motivations: { type: "string" }, contradictions: { type: "string" }, relationships: { type: "array", items: { type: "object", additionalProperties: false, required: ["characterID", "nature", "trajectory"], properties: { characterID: { type: "string" }, nature: { type: "string" }, trajectory: { type: "string" } } } }, trajectory: { type: "string" }, provenance: { type: "string", enum: ["authored", "generated"] } } } },
    relationships: { type: "array", items: { type: "object", additionalProperties: false, required: ["fromCharacterID", "toCharacterID", "nature", "trajectory"], properties: { fromCharacterID: { type: "string" }, toCharacterID: { type: "string" }, nature: { type: "string" }, trajectory: { type: "string" } } } },
    world: { type: "object", additionalProperties: false, required: ["locations", "institutions", "rules", "importantObjects", "constraints"], properties: Object.fromEntries(["locations", "institutions", "rules", "importantObjects", "constraints"].map((key) => [key, { type: "array", items: { type: "string" } }])) },
    knowledge: { type: "object", additionalProperties: false, required: ["characterKnowledge", "relationshipDevelopments", "revelationTiming"], properties: {
      characterKnowledge: { type: "array", items: { type: "object", additionalProperties: false, required: ["characterID", "knownFacts", "withheldFacts", "sourceSectionID", "acquisitionSectionID"], properties: { characterID: { type: "string" }, knownFacts: { type: "array", items: { type: "string" } }, withheldFacts: { type: "array", items: { type: "string" } }, sourceSectionID: { type: ["string", "null"] }, acquisitionSectionID: { type: ["string", "null"] } } } },
      relationshipDevelopments: { type: "array", items: { type: "object", additionalProperties: false, required: ["fromCharacterID", "toCharacterID", "development", "sectionID"], properties: { fromCharacterID: { type: "string" }, toCharacterID: { type: "string" }, development: { type: "string" }, sectionID: { type: ["string", "null"] } } } },
      revelationTiming: { type: "array", items: { type: "object", additionalProperties: false, required: ["revelation", "sectionID"], properties: { revelation: { type: "string" }, sectionID: { type: "string" } } } },
    } },
    sections: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "title", "summary", "participatingCharacterIDs", "entryCircumstances", "dramaticEvent", "resultingChange", "closingCircumstances", "narrativeScale", "pov", "dramaticFunction", "arcBeatID", "recipeRequirementIDs", "futureKnowledge"], properties: { id: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, participatingCharacterIDs: { type: "array", items: { type: "string" } }, entryCircumstances: { type: "string" }, dramaticEvent: { type: "string" }, resultingChange: { type: "string" }, closingCircumstances: { type: "string" }, narrativeScale: { type: "string", enum: ["scene", "developedScene", "setPiece", "sceneSequence", "chapter"] }, pov: { type: "string", enum: ["firstPerson", "secondPerson", "thirdPersonLimited", "thirdPersonOmniscient"] }, dramaticFunction: { type: "string", enum: ["setup", "incitement", "commitment", "escalation", "reversal", "crisis", "climax", "consequence", "resolution", "aftermath", "transformation"] }, arcBeatID: { type: "string" }, recipeRequirementIDs: { type: "array", items: { type: "string" } }, futureKnowledge: { type: ["string", "null"] } } } },
    outcomes: { type: "object", additionalProperties: false, required: ["transformations", "revelations", "climax", "irreversibleConsequences", "finalStates", "unresolvedThreads"], properties: { transformations: { type: "array", items: { type: "string" } }, revelations: { type: "array", items: { type: "string" } }, climax: { type: "string" }, irreversibleConsequences: { type: "array", items: { type: "string" } }, finalStates: { type: "array", items: { type: "string" } }, unresolvedThreads: { type: "array", items: { type: "string" } } } },
  },
} as const;

/**
 * Bounded extraction uses responsibility-specific strict contracts. The
 * global call owns cross-section facts; section calls own only their source
 * range. The deterministic merger expands these partial documents into the
 * full blueprint contract before parsing and packaging.
 */
const blueprintProperties = BLUEPRINT_OUTPUT_CONTRACT.properties;
export const BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "version", "identity", "characters", "relationships", "world", "knowledge", "outcomes"],
  properties: {
    schema: blueprintProperties.schema,
    version: blueprintProperties.version,
    identity: blueprintProperties.identity,
    characters: blueprintProperties.characters,
    relationships: blueprintProperties.relationships,
    world: blueprintProperties.world,
    knowledge: blueprintProperties.knowledge,
    outcomes: blueprintProperties.outcomes,
  },
} as const;

export const BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "version", "identity", "characters", "relationships", "world", "knowledge", "sections", "outcomes"],
  properties: {
    schema: blueprintProperties.schema,
    version: blueprintProperties.version,
    identity: blueprintProperties.identity,
    // These are source-local records, not global summaries. Every source
    // range must be able to return information introduced in its middle.
    characters: blueprintProperties.characters,
    relationships: blueprintProperties.relationships,
    world: blueprintProperties.world,
    knowledge: blueprintProperties.knowledge,
    sections: blueprintProperties.sections,
    outcomes: blueprintProperties.outcomes,
  },
} as const;

/** Backward-compatible name for callers that only need to identify bounded extraction. */
export const BOUNDED_EXTRACTION_OUTPUT_CONTRACT = BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT;

export function integratedBlueprintPrompt(input: {
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
  existingSections: unknown[];
  authorInstructions?: string;
  permittedRecipeRequirementIDs?: string[];
}): { system: string; user: string } {
  return {
    system: `You are the creative author for StoryDonkey. Write one exceptional, complete, human-readable story outline as if you were responding to the author in an ordinary ChatGPT conversation. Develop the entire narrative in this one creative pass before any technical extraction. Treat the author's complete recipe, selected characters, relationships, world, tone, motifs, themes, non-negotiables, selected arc, format, existing narrative context, and intended finished length as the creative foundation. Take meaningful creative risks: develop distinctive personalities, ambitions, contradictions, causal events, supporting characters, unexpected connections, escalation, reversals, revelations, irreversible consequences, a memorable climax, and an ending proportionate to the intended experience. A novel target of approximately ${input.targetWords.toLocaleString()} finished words requires sufficient narrative breadth, developed relationships, consequential progression, and a substantial climax and aftermath; do not pad it with bureaucracy or repeated developments. Preserve authored facts and relationships while creatively developing sparse material where appropriate. The selected arc guides dramatic experience but does not dictate an antagonist, moral direction, conflict type, equal beat allocation, fixed section quotas, or conventional resolution. Avoid generic procedural storytelling, artificial interpersonal conflict, forced moral rehabilitation, and unrequested therapeutic trajectories. Do not emit JSON, identifiers, database fields, application metadata, technical enumerations, word-allocation arithmetic, or a technical blueprint. Return the complete narrative outline in readable prose with an ordered sequence of developments, preserving the story's events, relationships, revelations, consequences, and ending.`,
    user: JSON.stringify({
      format: input.requestedFormat,
      targetFinishedProseWords: input.targetWords,
      authorInstructions: input.authorInstructions ?? null,
      canonicalRecipe: input.recipe,
      selectedArc: input.arc,
      existingNarrativeContext: input.existingSections,
    }, null, 2),
  };
}

export function integratedBlueprintExtractionPrompt(input: {
  creativeOutline: string;
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
}): { system: string; user: string } {
  return {
    system: `You are a technical extraction service. Convert the already-created human-readable story outline into the supplied Story Blueprint structure without changing the story. Do not invent, rewrite, expand, sanitize, summarize away, or reinterpret narrative content. Preserve the original ordered developments, dramatic events, characters, relationships, revelations, irreversible consequences, and ending. Use null or empty arrays only when the source genuinely provides no value. Stable identifiers, container assignments, word allocation, and persistence are handled by the application after extraction. Return only JSON matching the supplied schema.`,
    user: JSON.stringify({
      sourceCreativeOutline: input.creativeOutline,
      canonicalRecipe: input.recipe,
      selectedArc: input.arc,
      format: input.requestedFormat,
      targetFinishedProseWords: input.targetWords,
      outputContract: BLUEPRINT_OUTPUT_CONTRACT,
    }, null, 2),
  };
}

export function integratedBlueprintBoundedExtractionPrompt(input: {
  mode: "global" | "sections";
  sourceText: string;
  sourceSegments: Array<{ id: string; ordinal: number; startOffset: number; endOffset: number }>;
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
  globalContext?: unknown;
}): { system: string; user: string } {
  const global = input.mode === "global";
  return {
    system: global
      ? "You are a lossless technical extraction service. Extract global story facts from the supplied authoritative human-readable outline. Do not write or improve the story. Preserve characters, relationships, world rules, revelations, consequences, the climax, ending, and source order. When a global revelation or relationship references a section whose local ID could occur in more than one source range, qualify sectionID as sourceSegmentID::localSectionID using the supplied source segment identity; never guess or use the first match. Return a partial Story Blueprint JSON document with empty sections when the source does not provide section records in this call. Every property required by the supplied schema must be present."
      : "You are a lossless technical extraction service. Extract every relevant record present in the supplied source range: source-local identity context, ordered narrative sections, characters introduced or developed here, relationships and relationship changes, world rules/locations/objects, acquired knowledge and revelation timing, dependencies, consequences, and outcomes. Do not invent, rewrite, expand, summarize away, or reorder events. Use the global context only to resolve references; the source range is authoritative for records it contains. Return source-local records with empty arrays only when this range genuinely contains none. Every property required by the supplied schema must be present.",
    user: JSON.stringify({
      extractionMode: input.mode,
      sourceText: input.sourceText,
      sourceSegments: input.sourceSegments,
      canonicalRecipe: input.recipe,
      selectedArc: input.arc,
      format: input.requestedFormat,
      targetFinishedProseWords: input.targetWords,
      globalContext: input.globalContext ?? null,
      outputContract: global
        ? BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT
        : BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT,
    }, null, 2),
  };
}

export function integratedBlueprintContinuationPrompt(input: {
  creativeOutline: string;
  recipe: unknown;
  arc: { name: string; description?: string; beats: unknown[] };
  requestedFormat: string;
  targetWords: number;
}): { system: string; user: string } {
  return {
    system: `Continue the already-started human-readable story outline. Append only the missing continuation; do not repeat, rewrite, summarize, sanitize, or contradict any completed material. Preserve the existing narrative order, character relationships, revelations, consequences, climax, ending direction, and author instructions. Finish the remaining outline in ordinary readable prose. Do not emit JSON, identifiers, database fields, application metadata, technical enumerations, or a Story Blueprint. If the supplied outline already contains an ending, return only a concise completion marker rather than inventing another ending.`,
    user: JSON.stringify({
      existingCreativeOutline: input.creativeOutline,
      canonicalRecipe: input.recipe,
      selectedArc: input.arc,
      format: input.requestedFormat,
      targetFinishedProseWords: input.targetWords,
    }, null, 2),
  };
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function requiredText(value: unknown, label: string): string {
  const result = text(value);
  if (!result) throw new Error(`story blueprint ${label} must be a non-empty string`);
  return result;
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
  const knowledge = candidate.knowledge as Record<string, unknown>;
  const outcomes = candidate.outcomes as Record<string, unknown>;
  const normalizationDiagnostics: string[] = [];
  if (!identity || !world || !knowledge || !outcomes) throw new Error("story blueprint missing identity, world, knowledge, or outcomes");
  const usedCharacterIDs = new Set<string>();
  const stableID = (raw: unknown, prefix: string, index: number, used: Set<string>): string => {
    const base = text(raw, `${prefix}-${index + 1}`);
    let id = base;
    let suffix = 2;
    while (used.has(id)) id = `${base}-${suffix++}`;
    used.add(id);
    return id;
  };
  const characters = assertArray(candidate.characters, "characters").map((raw, index) => {
    const c = raw as Record<string, unknown>;
    const rawRole = classificationKey(text(c.role));
    const role = (["principal", "supporting", "minor", "cameo"] as const).find((candidate) => classificationKey(candidate) === rawRole) ?? "supporting";
    if (rawRole !== classificationKey(role)) normalizationDiagnostics.push(`character ${index + 1} role normalized to ${role}`);
    return {
      id: stableID(c.id, "character", index, usedCharacterIDs), name: requiredText(c.name, `character ${index} name`), role: role as StoryBlueprintCharacter["role"],
      personality: text(c.personality), motivations: text(c.motivations), contradictions: text(c.contradictions),
      relationships: assertArray(c.relationships ?? [], `character ${index} relationships`).map((r) => {
        const relation = r as Record<string, unknown>;
        return { characterID: text(relation.characterID), nature: text(relation.nature), trajectory: text(relation.trajectory) };
      }), trajectory: text(c.trajectory), provenance: (c.provenance === "authored" ? "authored" : "generated") as "authored" | "generated",
    };
  });
  const characterIDs = new Set(characters.map((character) => character.id));
  const usedSectionIDs = new Set<string>();
  const sections = assertArray(candidate.sections, "sections").map((raw, index) => {
    const s = raw as Record<string, unknown>;
    const rawScale = classificationKey(text(s.narrativeScale));
    const scale = (["scene", "developedScene", "setPiece", "sceneSequence", "chapter"] as const).find((candidate) => classificationKey(candidate) === rawScale) ?? "scene";
    const rawPov = classificationKey(text(s.pov));
    const pov = (["firstPerson", "secondPerson", "thirdPersonLimited", "thirdPersonOmniscient"] as const).find((candidate) => classificationKey(candidate) === rawPov) ?? "thirdPersonLimited";
    const rawFunction = classificationKey(text(s.dramaticFunction));
    const dramaticFunction = (["setup", "incitement", "commitment", "escalation", "reversal", "crisis", "climax", "consequence", "resolution", "aftermath", "transformation"] as const).find((candidate) => classificationKey(candidate) === rawFunction) ?? "escalation";
    if (rawScale !== classificationKey(scale)) normalizationDiagnostics.push(`section ${index + 1} narrative scale normalized to ${scale}`);
    if (rawPov !== classificationKey(pov)) normalizationDiagnostics.push(`section ${index + 1} POV normalized to ${pov}`);
    if (rawFunction !== classificationKey(dramaticFunction)) normalizationDiagnostics.push(`section ${index + 1} dramatic function normalized to ${dramaticFunction}`);
    return {
      id: stableID(s.id, "section", index, usedSectionIDs), title: requiredText(s.title, `section ${index} title`), summary: requiredText(s.summary, `section ${index} summary`),
      participatingCharacterIDs: assertArray(s.participatingCharacterIDs ?? [], `section ${index} characters`).map(String),
      entryCircumstances: requiredText(s.entryCircumstances, `section ${index} entry circumstances`), dramaticEvent: requiredText(s.dramaticEvent, `section ${index} dramatic event`), resultingChange: requiredText(s.resultingChange, `section ${index} resulting change`),
      closingCircumstances: requiredText(s.closingCircumstances, `section ${index} closing circumstances`), narrativeScale: scale as StoryBlueprintSection["narrativeScale"],
      pov: pov as StoryBlueprintSection["pov"],
      dramaticFunction: dramaticFunction as StoryBlueprintSection["dramaticFunction"],
      arcBeatID: text(s.arcBeatID),
      recipeRequirementIDs: assertArray(s.recipeRequirementIDs ?? [], `section ${index} recipe requirements`).map(String),
      futureKnowledge: typeof s.futureKnowledge === "string" ? s.futureKnowledge : undefined,
    };
  });
  if (sections.length === 0) throw new Error("story blueprint must contain ordered sections");
  if (new Set(sections.map((section) => section.id)).size !== sections.length) throw new Error("story blueprint contains duplicate section identifiers");
  assertDistinctBlueprintNarrative(sections);
  for (const section of sections) {
    const unresolvedCharacters = section.participatingCharacterIDs.filter((characterID) => !characterIDs.has(characterID));
    if (unresolvedCharacters.length > 0) {
      normalizationDiagnostics.push(`section ${section.id} unresolved participating character IDs: ${unresolvedCharacters.join(", ")}`);
    }
    section.participatingCharacterIDs = section.participatingCharacterIDs.filter((characterID) => characterIDs.has(characterID));
    if (!section.dramaticEvent || !section.resultingChange || !section.closingCircumstances) throw new Error(`section ${section.id} is missing a concrete dramatic contract`);
  }
  const relationships = assertArray(candidate.relationships ?? [], "relationships").flatMap((relationship) => {
    const relation = relationship as Record<string, unknown>;
    const from = requiredText(relation.fromCharacterID, "relationship source");
    const to = requiredText(relation.toCharacterID, "relationship target");
    if (!characterIDs.has(from) || !characterIDs.has(to)) {
      normalizationDiagnostics.push(`unresolved relationship reference preserved in diagnostics: ${JSON.stringify(relation)}`);
      return [];
    }
    return [{ fromCharacterID: from, toCharacterID: to, nature: text(relation.nature), trajectory: text(relation.trajectory) }];
  });
  const sectionIDs = new Set(sections.map((section) => section.id));
  const knowledgeCharacterIDs = new Set<string>();
  const characterKnowledge = assertArray(knowledge.characterKnowledge, "knowledge.characterKnowledge").flatMap((raw, index) => {
    const item = raw as Record<string, unknown>;
    const characterID = requiredText(item.characterID, `knowledge character ${index}`);
    if (!characterIDs.has(characterID)) {
      normalizationDiagnostics.push(`unresolved character knowledge reference preserved in diagnostics: ${JSON.stringify(item)}`);
      return [];
    }
    const timingKey = `${characterID}|${typeof item.acquisitionSectionID === "string" ? item.acquisitionSectionID : typeof item.sourceSectionID === "string" ? item.sourceSectionID : "untimed"}`;
    if (knowledgeCharacterIDs.has(timingKey)) {
      normalizationDiagnostics.push(`duplicate character knowledge reference consolidated: ${characterID}`);
      return [];
    }
    knowledgeCharacterIDs.add(timingKey);
    const sourceSectionID = typeof item.sourceSectionID === "string" && item.sourceSectionID.trim() ? item.sourceSectionID.trim() : null;
    const acquisitionSectionID = typeof item.acquisitionSectionID === "string" && item.acquisitionSectionID.trim() ? item.acquisitionSectionID.trim() : sourceSectionID;
    if ((sourceSectionID && !sectionIDs.has(sourceSectionID)) || (acquisitionSectionID && !sectionIDs.has(acquisitionSectionID))) {
      normalizationDiagnostics.push(`unresolved character knowledge timing preserved in diagnostics: ${JSON.stringify(item)}`);
    }
    return [{ characterID, knownFacts: assertArray(item.knownFacts, `knowledge character ${index} knownFacts`).map(String), withheldFacts: assertArray(item.withheldFacts, `knowledge character ${index} withheldFacts`).map(String), sourceSectionID, acquisitionSectionID }];
  });
  const relationshipDevelopments = assertArray(knowledge.relationshipDevelopments, "knowledge.relationshipDevelopments").flatMap((raw, index) => {
    const item = raw as Record<string, unknown>;
    const fromCharacterID = requiredText(item.fromCharacterID, `relationship development ${index} source`);
    const toCharacterID = requiredText(item.toCharacterID, `relationship development ${index} target`);
    const sectionID = typeof item.sectionID === "string" && item.sectionID.trim() ? item.sectionID.trim() : null;
    if (!characterIDs.has(fromCharacterID) || !characterIDs.has(toCharacterID) || (sectionID !== null && !sectionIDs.has(sectionID))) {
      normalizationDiagnostics.push(`unresolved relationship development preserved in diagnostics: ${JSON.stringify(item)}`);
      return [];
    }
    return [{ fromCharacterID, toCharacterID, development: requiredText(item.development, `relationship development ${index}`), sectionID }];
  });
  const writerOnlyKnowledge: Array<Record<string, unknown>> = Array.isArray((knowledge as Record<string, unknown>).writerOnlyKnowledge)
    ? (knowledge.writerOnlyKnowledge as Array<Record<string, unknown>>).map((item) => ({ ...item }))
    : [];
  const revelationTiming = assertArray(knowledge.revelationTiming, "knowledge.revelationTiming").flatMap((raw, index) => {
    const item = raw as Record<string, unknown>;
    const revelation = text(item.revelation);
    const sectionID = text(item.sectionID);
    if (!revelation) {
      normalizationDiagnostics.push(`unresolved revelation without content preserved in diagnostics: ${JSON.stringify(item)}`);
      return [];
    }
    if (!sectionID || !sectionIDs.has(sectionID)) {
      normalizationDiagnostics.push(`unresolved revelation timing preserved in diagnostics: ${JSON.stringify(item)}`);
      writerOnlyKnowledge.push({ kind: "revelationTiming", revelation, sourceReference: sectionID || null, reason: "narrative section timing was unresolved; do not disclose early" });
      return [];
    }
    return [{ revelation, sectionID }];
  });
  for (const key of ["premise", "genre", "tone", "narrativeApproach", "intendedExperience", "endingDirection"]) {
    requiredText(identity[key], `identity.${key}`);
  }
  requiredText(outcomes.climax, "outcomes.climax");
  return {
    schema: INTEGRATED_BLUEPRINT_SCHEMA, version: 1,
    identity: { premise: text(identity.premise), genre: text(identity.genre), tone: text(identity.tone), narrativeApproach: text(identity.narrativeApproach), intendedExperience: text(identity.intendedExperience), endingDirection: text(identity.endingDirection) },
    characters,
    relationships,
    world: { locations: assertArray(world.locations ?? [], "locations").map(String), institutions: assertArray(world.institutions ?? [], "institutions").map(String), rules: assertArray(world.rules ?? [], "rules").map(String), importantObjects: assertArray(world.importantObjects ?? [], "importantObjects").map(String), constraints: assertArray(world.constraints ?? [], "constraints").map(String) },
    knowledge: { characterKnowledge, relationshipDevelopments, revelationTiming, ...(writerOnlyKnowledge.length > 0 ? { writerOnlyKnowledge } : {}) },
    sections,
    outcomes: { transformations: assertArray(outcomes.transformations ?? [], "transformations").map(String), revelations: assertArray(outcomes.revelations ?? [], "revelations").map(String), climax: text(outcomes.climax), irreversibleConsequences: assertArray(outcomes.irreversibleConsequences ?? [], "irreversibleConsequences").map(String), finalStates: assertArray(outcomes.finalStates ?? [], "finalStates").map(String), unresolvedThreads: assertArray(outcomes.unresolvedThreads ?? [], "unresolvedThreads").map(String) },
    normalizationDiagnostics,
  };
}

function mergeUniqueRecords<T extends Record<string, unknown>>(records: T[], key: (record: T) => string): T[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    const value = key(record);
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

/** Merge bounded technical responses in source order without another model
 * call. The raw creative artifact remains the authority; this function only
 * combines extracted records and assigns stable local identifiers where a
 * provider returned a missing one. */
export function mergeBoundedExtractionParts(
  globalPart: Record<string, unknown> | undefined,
  sectionParts: Array<{ segment: CreativeSourceSegment; value: Record<string, unknown> }>,
): Record<string, unknown> {
  const first = globalPart ?? {};
  let identity = (first.identity && typeof first.identity === "object") ? first.identity as Record<string, unknown> : {};
  const copyCharacterWithoutRelationships = (character: Record<string, unknown>, id: string): Record<string, unknown> => ({
    ...character,
    id,
    relationships: [],
  });
  const characters = Array.isArray(first.characters)
    ? (first.characters as Record<string, unknown>[]).map((character) => copyCharacterWithoutRelationships(character, String(character.id ?? "")))
    : [];
  const relationships = Array.isArray(first.relationships) ? [...first.relationships] as Record<string, unknown>[] : [];
  const world = (first.world && typeof first.world === "object") ? first.world as Record<string, unknown> : {};
  const knowledge = (first.knowledge && typeof first.knowledge === "object") ? first.knowledge as Record<string, unknown> : {};
  const outcomes = (first.outcomes && typeof first.outcomes === "object") ? first.outcomes as Record<string, unknown> : {};
  const orderedParts = [...sectionParts].sort((a, b) => a.segment.ordinal - b.segment.ordinal);
  // A global pass is an optimization, never the authority for source-local
  // facts. If it timed out, source-local contracts still carry identity and
  // outcomes so assembly remains complete without redispatching global work.
  if (Object.keys(identity).length === 0) {
    const localIdentity = orderedParts.find((part) => part.value.identity && typeof part.value.identity === "object")?.value.identity;
    if (localIdentity && typeof localIdentity === "object") identity = localIdentity as Record<string, unknown>;
  }
  const sections: Record<string, unknown>[] = [];
  const sectionIDs = new Set<string>();
  const sectionIDCandidates = new Map<string, string[]>();
  const characterNames = new Map<string, string>();
  const usedCharacterIDs = new Set<string>(characters.flatMap((character) => typeof character.id === "string" ? [character.id] : []));
  for (const character of characters) {
    if (typeof character.name === "string" && typeof character.id === "string") characterNames.set(narrativeKey(character.name), character.id);
  }
  const partMaps = new Map<string, { character: Map<string, string>; section: Map<string, string> }>();
  const isPlaceholderSection = (section: Record<string, unknown>): boolean => {
    const marker = [section.title, section.summary, section.entryCircumstances, section.dramaticEvent, section.resultingChange, section.closingCircumstances]
      .filter((value): value is string => typeof value === "string")
      .join(" ")
      .toLowerCase();
    return marker.includes("not present in supplied source range") || marker.includes("not present in the supplied source range");
  };
  const canonicalSectionID = (segment: CreativeSourceSegment, index: number, requestedID: string): string => {
    // A provider sometimes reuses the transport segment ID as a narrative ID.
    // Keep authored/local IDs stable, but never let a source-range identity
    // become a persisted narrative section identity.
    if (requestedID === segment.id || requestedID.startsWith(`${segment.id}-`)) {
      return `narrative-${segment.ordinal + 1}-${index + 1}`;
    }
    return requestedID;
  };

  // Pass one: establish every source-qualified identity before resolving any
  // relationship/knowledge record. This prevents a later local `c1` from
  // rewriting an earlier source's `c1` in place.
  for (const part of orderedParts) {
    const value = part.value;
    const characterIDMap = new Map<string, string>();
    const partCharacters = Array.isArray(value.characters) ? value.characters as Record<string, unknown>[] : [];
    for (const character of partCharacters) {
      const nameKey = narrativeKey(String(character.name ?? ""));
      const existingID = nameKey ? characterNames.get(nameKey) : undefined;
      const sourceID = typeof character.id === "string" ? character.id.trim() : "";
      const requestedID = sourceID || `${part.segment.id}-character-${characters.length + 1}`;
      const id = existingID ?? (!usedCharacterIDs.has(requestedID) ? requestedID : `${part.segment.id}-${requestedID}`);
      if (sourceID) characterIDMap.set(sourceID, id);
      if (!existingID) {
        characters.push(copyCharacterWithoutRelationships(character, id));
        usedCharacterIDs.add(id);
        if (nameKey) characterNames.set(nameKey, id);
      }
    }
    const sectionIDMap = new Map<string, string>();
    const partSections = Array.isArray(value.sections) ? value.sections as Record<string, unknown>[] : [];
    for (let index = 0; index < partSections.length; index++) {
      const section = partSections[index];
      if (isPlaceholderSection(section)) continue;
      const requestedID = typeof section.id === "string" && section.id.trim() ? section.id.trim() : "section";
      let id = canonicalSectionID(part.segment, index, requestedID);
      if (sectionIDs.has(id)) {
        // Duplicate local IDs are disambiguated by canonical narrative order,
        // never by the transport/source-range identity.
        id = `narrative-${sections.length + 1}`;
      }
      while (sectionIDs.has(id)) id = `${id}-next`;
      sectionIDs.add(id);
      sectionIDMap.set(requestedID, id);
      sectionIDCandidates.set(requestedID, [...(sectionIDCandidates.get(requestedID) ?? []), id]);
      sections.push({
        ...section,
        id,
        ...(Array.isArray(section.participatingCharacterIDs)
          ? { participatingCharacterIDs: (section.participatingCharacterIDs as unknown[]).map((characterID) => characterIDMap.get(String(characterID)) ?? characterID) }
          : {}),
      });
    }
    partMaps.set(part.segment.id, { character: characterIDMap, section: sectionIDMap });
  }

  // Pass two: resolve records using only the map belonging to their source.
  const remapPartRecord = (part: typeof orderedParts[number], record: Record<string, unknown>): Record<string, unknown> => {
    const maps = partMaps.get(part.segment.id)!;
    return {
      ...record,
      characterID: typeof record.characterID === "string" ? (maps.character.get(record.characterID) ?? record.characterID) : record.characterID,
      fromCharacterID: typeof record.fromCharacterID === "string" ? (maps.character.get(record.fromCharacterID) ?? record.fromCharacterID) : record.fromCharacterID,
      toCharacterID: typeof record.toCharacterID === "string" ? (maps.character.get(record.toCharacterID) ?? record.toCharacterID) : record.toCharacterID,
      sectionID: typeof record.sectionID === "string" ? (maps.section.get(record.sectionID) ?? record.sectionID) : record.sectionID,
      sourceSectionID: typeof record.sourceSectionID === "string" ? (maps.section.get(record.sourceSectionID) ?? record.sourceSectionID) : record.sourceSectionID ?? null,
      acquisitionSectionID: typeof record.acquisitionSectionID === "string" ? (maps.section.get(record.acquisitionSectionID) ?? record.acquisitionSectionID) : record.acquisitionSectionID ?? null,
    };
  };
  const appendCharacterRelationship = (target: Record<string, unknown>, record: Record<string, unknown>) => {
    const existing = Array.isArray(target.relationships) ? target.relationships as Record<string, unknown>[] : [];
    const signature = (value: Record<string, unknown>) => `${value.characterID ?? ""}|${value.nature ?? ""}|${value.trajectory ?? ""}`;
    if (!existing.some((candidate) => signature(candidate) === signature(record))) {
      target.relationships = [...existing, record];
    }
  };
  const appendCharacterRelationshipsFromSource = (character: Record<string, unknown>, maps: { character: Map<string, string> }) => {
    const canonicalID = typeof character.id === "string" ? maps.character.get(character.id) ?? character.id : null;
    const target = characters.find((candidate) => candidate.id === canonicalID);
    if (!target || !Array.isArray(character.relationships)) return;
    for (const record of character.relationships as Record<string, unknown>[]) {
      appendCharacterRelationship(target, {
        ...record,
        characterID: maps.character.get(String(record.characterID ?? "")) ?? record.characterID,
      });
    }
  };
  const globalCharacterMap = new Map<string, string>(characters.map((character) => [String(character.id), String(character.id)]));
  for (const character of Array.isArray(first.characters) ? first.characters as Record<string, unknown>[] : []) {
    appendCharacterRelationshipsFromSource(character, { character: globalCharacterMap });
  }
  for (const part of orderedParts) {
    const value = part.value;
    const maps = partMaps.get(part.segment.id)!;
    if (Array.isArray(value.relationships)) relationships.push(...(value.relationships as Record<string, unknown>[]).map((record) => remapPartRecord(part, record)));
    for (const character of Array.isArray(value.characters) ? value.characters as Record<string, unknown>[] : []) {
      const canonicalID = typeof character.id === "string" ? maps.character.get(character.id) : undefined;
      const target = characters.find((candidate) => candidate.id === canonicalID);
      appendCharacterRelationshipsFromSource(character, maps);
    }
  }
  const arrayFrom = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value as Record<string, unknown>[] : [];
  const remapCanonicalSectionID = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const qualified = value.split("::");
    if (qualified.length === 2) {
      const sourceMatch = orderedParts.find((part) => part.segment.id === qualified[0]);
      if (sourceMatch) return partMaps.get(sourceMatch.segment.id)!.section.get(qualified[1]) ?? null;
    }
    const candidates = sectionIDCandidates.get(value);
    return candidates?.length === 1 ? candidates[0] : null;
  };
  const remapGlobalKnowledge = (value: unknown, key: string): unknown => {
    if (!Array.isArray(value)) return value;
    return (value as Record<string, unknown>[]).map((record) => ({
      ...record,
      ...(key !== "characterKnowledge" ? { sectionID: remapCanonicalSectionID(record.sectionID) } : {}),
      sourceSectionID: typeof record.sourceSectionID === "string" ? remapCanonicalSectionID(record.sourceSectionID) : record.sourceSectionID ?? null,
      acquisitionSectionID: typeof record.acquisitionSectionID === "string" ? remapCanonicalSectionID(record.acquisitionSectionID) : record.acquisitionSectionID ?? null,
    }));
  };
  const globalKnowledge: Record<string, unknown> = {
    characterKnowledge: remapGlobalKnowledge(knowledge.characterKnowledge, "characterKnowledge"),
    relationshipDevelopments: remapGlobalKnowledge(knowledge.relationshipDevelopments, "relationshipDevelopments"),
    revelationTiming: remapGlobalKnowledge(knowledge.revelationTiming, "revelationTiming"),
    writerOnlyKnowledge: Array.isArray(knowledge.writerOnlyKnowledge) ? knowledge.writerOnlyKnowledge : [],
  };
  const partKnowledge: Record<string, unknown>[] = orderedParts.map((part): Record<string, unknown> | null => {
    const source = part.value.knowledge;
    if (!source || typeof source !== "object") return null;
    const value = source as Record<string, unknown>;
    return Object.fromEntries(["characterKnowledge", "relationshipDevelopments", "revelationTiming", "writerOnlyKnowledge"].map((key) => [
      key,
      Array.isArray(value[key]) ? (value[key] as Record<string, unknown>[]).map((record) => remapPartRecord(part, record)) : [],
    ]));
  }).filter((value): value is Record<string, unknown> => value !== null);
  const knowledgeArrays = (key: string): unknown[] => [globalKnowledge[key], ...partKnowledge.map((item) => item[key])].flatMap((value) => Array.isArray(value) ? value : []);
  const worldArrays = (key: string): string[] => [world[key], ...orderedParts.map((part) => (part.value.world as Record<string, unknown> | undefined)?.[key])].flatMap((value) => Array.isArray(value) ? value.map(String) : []);
  const outcomeArrays = (key: string): string[] => [outcomes[key], ...orderedParts.map((part) => (part.value.outcomes as Record<string, unknown> | undefined)?.[key])].flatMap((value) => Array.isArray(value) ? value.map(String) : []);
  return {
    schema: INTEGRATED_BLUEPRINT_SCHEMA,
    version: 1,
    identity,
    characters: mergeUniqueRecords(characters, (record) => String(record.id ?? record.name ?? "")),
    relationships: mergeUniqueRecords(relationships, (record) => `${record.fromCharacterID ?? ""}|${record.toCharacterID ?? ""}|${record.nature ?? ""}|${record.trajectory ?? ""}`),
    world: {
      locations: [...new Set(worldArrays("locations"))], institutions: [...new Set(worldArrays("institutions"))],
      rules: [...new Set(worldArrays("rules"))], importantObjects: [...new Set(worldArrays("importantObjects"))], constraints: [...new Set(worldArrays("constraints"))],
    },
    knowledge: {
      characterKnowledge: (() => {
        const aggregated = new Map<string, Record<string, unknown>>();
        const addFact = (record: Record<string, unknown>, fact: string, kind: "knownFacts" | "withheldFacts") => {
          const characterID = String(record.characterID ?? "");
          const sourceSectionID = typeof record.sourceSectionID === "string" ? record.sourceSectionID : null;
          const acquisitionSectionID = typeof record.acquisitionSectionID === "string" ? record.acquisitionSectionID : sourceSectionID;
          const timingKey = acquisitionSectionID ?? "untimed";
          const key = `${characterID}|${timingKey}`;
          const prior = aggregated.get(key) ?? { characterID, knownFacts: [], withheldFacts: [], sourceSectionID, acquisitionSectionID };
          const facts = prior[kind] as string[];
          if (!facts.includes(fact)) facts.push(fact);
          aggregated.set(key, prior);
        };
        for (const record of knowledgeArrays("characterKnowledge") as Record<string, unknown>[]) {
          for (const fact of Array.isArray(record.knownFacts) ? record.knownFacts.map(String) : []) addFact(record, fact, "knownFacts");
          for (const fact of Array.isArray(record.withheldFacts) ? record.withheldFacts.map(String) : []) addFact(record, fact, "withheldFacts");
        }
        return [...aggregated.values()].filter((record) => (record.knownFacts as string[]).length > 0 || (record.withheldFacts as string[]).length > 0);
      })(),
      relationshipDevelopments: mergeUniqueRecords(knowledgeArrays("relationshipDevelopments") as Record<string, unknown>[], (record) => `${record.fromCharacterID ?? ""}|${record.toCharacterID ?? ""}|${record.sectionID ?? ""}|${record.development ?? ""}`),
      revelationTiming: mergeUniqueRecords(knowledgeArrays("revelationTiming") as Record<string, unknown>[], (record) => `${record.sectionID ?? ""}|${record.revelation ?? ""}`),
      ...(knowledgeArrays("writerOnlyKnowledge").length > 0 ? { writerOnlyKnowledge: knowledgeArrays("writerOnlyKnowledge") as Record<string, unknown>[] } : {}),
    },
    sections,
    outcomes: {
      transformations: [...new Set(outcomeArrays("transformations"))], revelations: [...new Set(outcomeArrays("revelations"))],
      // Missing narrative outcomes stay missing. A generic placeholder would
      // become indistinguishable from authored creative material downstream.
      climax: String(outcomes.climax ?? orderedParts.map((part) => (part.value.outcomes as Record<string, unknown> | undefined)?.climax).find(Boolean) ?? ""),
      irreversibleConsequences: [...new Set(outcomeArrays("irreversibleConsequences"))], finalStates: [...new Set(outcomeArrays("finalStates"))], unresolvedThreads: [...new Set(outcomeArrays("unresolvedThreads"))],
    },
  };
}

function containerFor(scale: StoryBlueprintSection["narrativeScale"]): string {
  return scale;
}

const SCALE_RANGES: Record<StoryBlueprintSection["narrativeScale"], [number, number]> = {
  scene: [615, 1385],
  developedScene: [1154, 2308],
  setPiece: [1538, 3846],
  sceneSequence: [2308, 5385],
  chapter: [2308, 6154],
};

export const INTEGRATED_CONTAINER_WORD_TARGETS: Record<StoryBlueprintSection["narrativeScale"], number> = {
  scene: 1000,
  developedScene: 1750,
  setPiece: 2700,
  sceneSequence: 3850,
  chapter: 4200,
};

export function authoritativePlannedWords(section: {
  container?: string | null;
  targetWords?: number | null;
  plannedWordRange?: { targetWords?: number | null } | null;
}): number {
  const explicit = section.targetWords ?? section.plannedWordRange?.targetWords;
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
  const fallback = section.container && Object.hasOwn(INTEGRATED_CONTAINER_WORD_TARGETS, section.container)
    ? INTEGRATED_CONTAINER_WORD_TARGETS[section.container as StoryBlueprintSection["narrativeScale"]]
    : 1300;
  return fallback;
}

const SCALE_UPGRADE: Record<StoryBlueprintSection["narrativeScale"], StoryBlueprintSection["narrativeScale"] | null> = {
  scene: "developedScene",
  developedScene: "setPiece",
  setPiece: "sceneSequence",
  sceneSequence: "chapter",
  chapter: null,
};

function sectionComplexity(section: StoryBlueprintSection): number {
  const functionWeight = ["climax", "crisis", "reversal", "transformation"].includes(section.dramaticFunction) ? 3 : 1;
  return section.summary.length + section.dramaticEvent.length + section.resultingChange.length + section.participatingCharacterIDs.length * 40 + functionWeight * 100;
}

export function projectedBlueprintWords(sections: BlueprintSectionContract[]): number {
  return sections.reduce((total, section) => total + section.plannedWordRange.targetWords, 0);
}

/** Package only: no new events, reordered sections, or creative substitutions. */
export function packageBlueprint(
  blueprint: StoryBlueprint,
  arcBeats: Array<{ id: string; label?: string; role?: string }>,
  targetWords?: number,
  existingSections: Array<{ container?: string | null; targetWords?: number | null }> = [],
  diagnostics: BlueprintPackagingDiagnostics = {},
): BlueprintSectionContract[] {
  if (arcBeats.length === 0) throw new Error("integrated blueprint requires at least one selected Story Arc beat");
  const beatIDs = new Set(arcBeats.map((beat) => beat.id));
  const normalized = (value: string) => narrativeKey(value);
  const resolveBeatID = (section: StoryBlueprintSection, sectionIndex: number, sectionCount: number): string | null => {
    if (section.arcBeatID && beatIDs.has(section.arcBeatID)) return section.arcBeatID;
    const requested = normalized(section.arcBeatID);
    const matches = arcBeats.filter((beat) =>
      normalized(beat.id) === requested || normalized(beat.label ?? "") === requested || normalized(beat.role ?? "") === requested
    );
    if (matches.length === 1) {
      if (matches[0].id !== section.arcBeatID) {
        (diagnostics.resolvedArcBeatIDs ??= []).push({ sectionID: section.id, requestedArcBeatID: section.arcBeatID, resolvedArcBeatID: matches[0].id, reason: "normalized_id_label_or_role" });
      }
      return matches[0].id;
    }
    const functionMatches = arcBeats.filter((beat) => normalized(beat.role ?? "") === normalized(section.dramaticFunction));
    if (functionMatches.length === 1) {
      (diagnostics.resolvedArcBeatIDs ??= []).push({ sectionID: section.id, requestedArcBeatID: section.arcBeatID, resolvedArcBeatID: functionMatches[0].id, reason: "dramatic_function" });
      return functionMatches[0].id;
    }
    if (!section.arcBeatID.trim()) {
      const progressionIndex = Math.min(arcBeats.length - 1, Math.floor((sectionIndex * arcBeats.length) / Math.max(1, sectionCount)));
      const resolved = arcBeats[progressionIndex].id;
      (diagnostics.resolvedArcBeatIDs ??= []).push({ sectionID: section.id, requestedArcBeatID: section.arcBeatID, resolvedArcBeatID: resolved, reason: "narrative_progression" });
      return resolved;
    }
    (diagnostics.unresolvedArcBeatIDs ??= []).push({ sectionID: section.id, arcBeatID: section.arcBeatID });
    return null;
  };
  const exactSignatures = new Map<string, string>();
  const sourceSections: StoryBlueprintSection[] = [];
  const sourceIDsByRetainedID = new Map<string, string[]>();
  const knowledgeSignature = (sectionID: string): string => JSON.stringify({
    revelations: blueprint.knowledge.revelationTiming.filter((item) => item.sectionID === sectionID),
    relationshipDevelopments: blueprint.knowledge.relationshipDevelopments.filter((item) => item.sectionID === sectionID),
  });
  for (const section of blueprint.sections) {
    const signature = [section.title, section.summary, section.entryCircumstances, section.dramaticEvent, section.resultingChange, section.closingCircumstances, section.narrativeScale, section.pov, section.dramaticFunction, section.arcBeatID, section.participatingCharacterIDs.join(","), section.futureKnowledge ?? "", knowledgeSignature(section.id)].map(normalized).join("|");
    const retainedID = exactSignatures.get(signature);
    if (retainedID) {
      const retained = sourceSections.find((candidate) => candidate.id === retainedID)!;
      retained.recipeRequirementIDs = [...new Set([...retained.recipeRequirementIDs, ...section.recipeRequirementIDs])];
      sourceIDsByRetainedID.get(retainedID)!.push(section.id);
      (diagnostics.consolidatedSections ??= []).push({ duplicateSectionID: section.id, retainedSectionID: retainedID });
    } else {
      exactSignatures.set(signature, section.id);
      sourceSections.push({ ...section, recipeRequirementIDs: [...section.recipeRequirementIDs] });
      sourceIDsByRetainedID.set(section.id, [section.id]);
    }
  }
  const packaged = sourceSections.map((section, sectionIndex) => {
    const beatID = resolveBeatID(section, sectionIndex, sourceSections.length);
    const range = SCALE_RANGES[section.narrativeScale];
    return {
      title: section.title,
      summary: section.summary,
      container: containerFor(section.narrativeScale),
      pov: section.pov,
      terminalBeat: section.closingCircumstances || section.resultingChange,
      entryState: section.entryCircumstances,
      dramaticEvent: section.dramaticEvent,
      resultingChange: section.resultingChange,
      terminalState: section.closingCircumstances,
      blueprintSectionID: section.id,
      plannedWordRange: { minWords: range[0], maxWords: range[1], targetWords: INTEGRATED_CONTAINER_WORD_TARGETS[section.narrativeScale] },
      dramaticFunction: section.dramaticFunction,
      storyArcBeatID: beatID,
      sourceBlueprintSectionIDs: sourceIDsByRetainedID.get(section.id) ?? [section.id],
      recipeRequirementIDs: section.recipeRequirementIDs,
    };
  });
  if (targetWords == null || packaged.length === 0) return packaged;
  const sourceByID = new Map(blueprint.sections.map((section) => [section.id, section]));
  const currentScales = new Map(blueprint.sections.map((section) => [section.id, section.narrativeScale]));
  const existingWords = existingSections.reduce((total, existing) => {
    return total + authoritativePlannedWords(existing);
  }, 0);
  const remainingTargetWords = Math.max(0, targetWords - existingWords);
  const projected = () => projectedBlueprintWords(packaged);
  while (projected() < remainingTargetWords) {
    const candidate = packaged
      .map((section, index) => ({ section, index, source: sourceByID.get(section.blueprintSectionID)!, scale: currentScales.get(section.blueprintSectionID)! }))
      .filter(({ scale }) => SCALE_UPGRADE[scale] !== null)
      .sort((a, b) => sectionComplexity(b.source) - sectionComplexity(a.source) || a.index - b.index)[0];
    if (!candidate) break;
    const nextScale = SCALE_UPGRADE[candidate.scale]!;
    const range = SCALE_RANGES[nextScale];
    currentScales.set(candidate.section.blueprintSectionID, nextScale);
    candidate.section.container = containerFor(nextScale);
    candidate.section.plannedWordRange = { minWords: range[0], maxWords: range[1], targetWords: INTEGRATED_CONTAINER_WORD_TARGETS[nextScale] };
  }
  // Use remaining legal headroom without flattening all sections to one size.
  const ranked = packaged.map((section, index) => ({ section, index, source: sourceByID.get(section.blueprintSectionID)! }))
    .sort((a, b) => sectionComplexity(b.source) - sectionComplexity(a.source) || a.index - b.index);
  for (const item of ranked) {
    if (projected() >= remainingTargetWords) break;
    const range = item.section.plannedWordRange;
    const additional = Math.max(0, Math.min(range.maxWords - range.targetWords, remainingTargetWords - projected()));
    item.section.plannedWordRange = { ...range, targetWords: range.targetWords + additional };
  }
  return packaged;
}

export interface BlueprintPackageMapping {
  packagedSectionID: string;
  sourceSectionIDs: string[];
}

export function blueprintContextForSection(blueprint: StoryBlueprint, sectionID: string, authoredRecipe?: unknown, packageMappings: BlueprintPackageMapping[] = []): string {
  const mappingIndex = packageMappings.findIndex((mapping) => mapping.packagedSectionID === sectionID || mapping.sourceSectionIDs.includes(sectionID));
  const effectiveIDs = packageMappings.length > 0
    ? packageMappings.map((mapping) => mapping.sourceSectionIDs[0] ?? mapping.packagedSectionID)
    : blueprint.sections.map((section) => section.id);
  const index = mappingIndex >= 0 ? mappingIndex : effectiveIDs.findIndex((id) => id === sectionID);
  const sourceID = index >= 0 ? effectiveIDs[index] : sectionID;
  const section = blueprint.sections.find((candidate) => candidate.id === sourceID);
  if (index < 0 || !section) return "";
  const characterIDs = new Set(section.participatingCharacterIDs);
  for (const relationship of blueprint.relationships) {
    if (characterIDs.has(relationship.fromCharacterID)) characterIDs.add(relationship.toCharacterID);
    if (characterIDs.has(relationship.toCharacterID)) characterIDs.add(relationship.fromCharacterID);
  }
  const characters = blueprint.characters.filter((character) => characterIDs.has(character.id));
  const effectiveSections = effectiveIDs.map((id, effectiveIndex) => {
    const item = blueprint.sections.find((candidate) => candidate.id === id)!;
    return { ...item, id: packageMappings[effectiveIndex]?.packagedSectionID ?? item.id };
  });
  const prior = effectiveSections.slice(0, index).map((item) => ({ id: item.id, title: item.title, development: item.dramaticEvent, result: item.resultingChange }));
  const futureCandidates = effectiveSections.slice(index + 1).map((item) => ({ id: item.id, title: item.title, development: item.dramaticEvent, intendedChange: item.resultingChange, futureKnowledge: item.futureKnowledge ?? null, participatingCharacterIDs: item.participatingCharacterIDs }));
  const sourceToEffectiveID = new Map<string, string>();
  for (let i = 0; i < effectiveSections.length; i++) {
    const mapping = packageMappings[i];
    for (const sourceSectionID of mapping?.sourceSectionIDs ?? [effectiveSections[i].id]) sourceToEffectiveID.set(sourceSectionID, effectiveSections[i].id);
  }
  const dependencyIDs = new Set<string>([
    ...blueprint.knowledge.revelationTiming.map((item) => sourceToEffectiveID.get(item.sectionID) ?? item.sectionID),
    ...blueprint.knowledge.relationshipDevelopments.flatMap((item) => item.sectionID ? [sourceToEffectiveID.get(item.sectionID) ?? item.sectionID] : []),
  ]);
  const future = futureCandidates.filter((item) => dependencyIDs.has(item.id) || item.futureKnowledge || item.participatingCharacterIDs.some((id) => characterIDs.has(id)));
  // Keep all explicitly anchored dependencies, plus the nearest continuity window.
  // Distant objects/rules remain in the top-level knowledge above, so selecting
  // future sections here cannot erase a critical world fact.
  for (const item of futureCandidates.slice(0, 3)) {
    if (!future.some((candidate) => candidate.id === item.id)) future.push(item);
  }
  const resolveKnowledgeTiming = (item: StoryBlueprintKnowledge["characterKnowledge"][number]) => {
    const raw = item.acquisitionSectionID ?? item.sourceSectionID;
    if (raw == null) return { kind: "initial" as const, index: 0 };
    const effective = sourceToEffectiveID.get(raw);
    if (!effective) return { kind: "unresolved" as const, index: -1 };
    const resolvedIndex = effectiveSections.findIndex((candidate) => candidate.id === effective);
    return resolvedIndex < 0 ? { kind: "unresolved" as const, index: -1 } : { kind: "known" as const, index: resolvedIndex };
  };
  const characterKnowledge = blueprint.knowledge.characterKnowledge
    .filter((item) => characterIDs.has(item.characterID))
    .filter((item) => {
      const timing = resolveKnowledgeTiming(item);
      return timing.kind === "initial" || (timing.kind === "known" && timing.index <= index);
    })
    .map((item) => ({ ...item, status: "character-specific knowledge boundary; available only after acquisition" }));
  const unresolvedCharacterKnowledge = blueprint.knowledge.characterKnowledge
    .filter((item) => characterIDs.has(item.characterID))
    .filter((item) => resolveKnowledgeTiming(item).kind === "unresolved")
    .map((item) => ({ ...item, status: "writer-only planning fact; acquisition timing unresolved; do not disclose" }));
  const timedRevelations = blueprint.knowledge.revelationTiming.map((item) => ({ ...item, sectionID: sourceToEffectiveID.get(item.sectionID) ?? item.sectionID, status: (sourceToEffectiveID.get(item.sectionID) ?? item.sectionID) === (packageMappings[index]?.packagedSectionID ?? sectionID) || (sourceToEffectiveID.get(item.sectionID) ? effectiveIDs.indexOf(item.sectionID) : blueprint.sections.findIndex((candidate) => candidate.id === item.sectionID)) <= index ? "eligible/established by timing" : "planned future; do not disclose early" }));
  return [
    "## Authoritative Generated Story Knowledge",
    `Authored source material (independent authority; do not replace with a summary): ${authoredRecipe == null ? "not available" : JSON.stringify(authoredRecipe)}`,
    `Story premise: ${blueprint.identity.premise}`,
    `Genre and tone: ${blueprint.identity.genre}; ${blueprint.identity.tone}`,
    `Narrative approach: ${blueprint.identity.narrativeApproach}`,
    `Intended reader experience: ${blueprint.identity.intendedExperience}`,
    `Ending direction: ${blueprint.identity.endingDirection}`,
    `World rules: ${blueprint.world.rules.join("; ") || "none recorded"}`,
    `World constraints: ${blueprint.world.constraints.join("; ") || "none recorded"}`,
    `Institutions: ${blueprint.world.institutions.join("; ") || "none recorded"}`,
    `Important objects: ${blueprint.world.importantObjects.join("; ") || "none recorded"}`,
    `Locations: ${blueprint.world.locations.join("; ") || "none recorded"}`,
    `Relevant characters: ${characters.map((c) => `${c.id} ${c.name}: personality=${c.personality}; motivations=${c.motivations}; contradictions=${c.contradictions}; trajectory=${c.trajectory}; relationships=${JSON.stringify(c.relationships)}`).join(" | ") || "none recorded"}`,
    `Relationship network: ${JSON.stringify(blueprint.relationships)}`,
    `Relationship developments: ${JSON.stringify(blueprint.knowledge.relationshipDevelopments)}`,
    `Character knowledge boundaries: ${JSON.stringify(characterKnowledge)}`,
    `Writer-only unresolved knowledge: ${(blueprint.knowledge.writerOnlyKnowledge ?? []).length} item(s) withheld from section-generation context until narrative timing is resolved.`,
    `Unresolved character knowledge (writer-only planning; do not establish or disclose): ${JSON.stringify(unresolvedCharacterKnowledge)}`,
    `Story-wide transformations: ${blueprint.outcomes.transformations.join("; ") || "none recorded"}`,
    `Planned revelations and timing: ${JSON.stringify(timedRevelations)}`,
    `Irreversible consequences: ${blueprint.outcomes.irreversibleConsequences.join("; ") || "none recorded"}`,
    `Climax: ${blueprint.outcomes.climax}`,
    `Final states: ${blueprint.outcomes.finalStates.join("; ") || "none recorded"}`,
    `Unresolved threads: ${blueprint.outcomes.unresolvedThreads.join("; ") || "none recorded"}`,
    `Section-scoped future knowledge (writer-only continuity; not current character knowledge): ${section.futureKnowledge ?? "none recorded"}`,
    `Prior planned developments (not necessarily realized prose; realized memory must remain authoritative): ${JSON.stringify(prior)}`,
    `Future planned developments (not yet realized; do not disclose early; selected by stable narrative dependencies): ${JSON.stringify(future)}`,
    "Knowledge timing: authored facts and realized preceding prose are established; planned developments are not realized unless the current or preceding prose confirms them. Do not reveal character-withheld facts or future revelations prematurely.",
    `Current authoritative development: ${section.dramaticEvent}`,
  ].join("\n");
}
