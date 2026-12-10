// Deterministic, bounded prompt context helpers for outline generation.
export function compactText(value: unknown, max = 500): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// Story Arc beat descriptions are authored narrative contracts, not expendable
// prompt decoration. Preserve the complete text when carrying them between
// the request, planning view, and provider prompts; truncating these strings
// turns a specific beat requirement back into a generic structural role.
export function compactArcNarrativeText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export const RECIPE_CREATIVE_AUTHORITY_DIRECTIVE = `## Creative authority hierarchy
Resolve conflicts in this order:
1. Explicit author instructions, canonical recipe facts, required events, non-negotiables, authored characters, relationships, and world constraints.
2. Previously accepted story events and established continuity.
3. The recipe's genre, tone, intensity, themes, and intended reader experience.
4. Author-customized Story Arc requirements.
5. Generic Story Arc structural guidance.
6. Planner-generated material and inferred possibilities.
7. General storytelling conventions.

Higher-authority material wins. Preserve authored identity and accepted continuity; do not silently rewrite either. Treat planner-generated material as provisional: use, adapt, combine, or discard it, and never let it displace an authored character or requirement. Generic arc guidance supplies structure and progression, not a required plot mechanism, ideology, moral outcome, relationship outcome, or character transformation. Preserve technical output contracts, applicable content constraints, and continuity.`;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]));
}

export function stableJSONStringify(value: unknown): string {
  return JSON.stringify(sorted(value));
}

export function compactMaterial(material: any): unknown[] {
  if (!material || typeof material !== "object") return [];
  return Object.entries(material).flatMap(([category, values]) => category !== "premiseComponents" && Array.isArray(values)
    ? values.map((item: any) => ({ id: item?.id ?? null, category, label: compactText(item?.label ?? item?.name, 180), description: compactText(item?.description ?? item?.summary, 650), source: item?.source === "recipe" ? "recipe" : "planner", sourceReference: item?.sourceReference ?? null, sourceRefs: Array.isArray(item?.sourceRefs) ? item.sourceRefs.slice(0, 12) : Array.isArray(item?.sourceReferenceIDs) ? item.sourceReferenceIDs.slice(0, 12) : [], priority: item?.priority ?? null }))
    : []);
}

/**
 * The final outline prompt already carries authored recipe prose in
 * `planningContext.recipe`. Keep the material index for provenance and
 * planner-created candidates, but do not repeat label/description for
 * canonical recipe entries.
 */
export function compactMaterialForOutline(material: any): unknown[] {
  return compactMaterial(material).map((item) => {
    const entry = item as Record<string, unknown>;
    if (entry.source !== "recipe") return entry;
    const { label: _label, description: _description, ...provenance } = entry;
    return provenance;
  });
}

export function compactObligations(obligations: any[]): unknown[] {
  return (obligations ?? []).map((o) => ({ id: o.id, source: compactText(o.source, 180), classification: compactText(o.classification, 100), required: Boolean(o.required), label: compactText(o.label, 180), directive: compactText(o.directive ?? o.statement, 500), sourceRefIDs: o.sourceRefIDs ?? o.sourceReferenceIDs ?? [] }));
}

export function compactExistingSections(sections: any[]): unknown[] {
  return (sections ?? []).map((s) => ({
    id: s.id ?? null,
    title: compactText(s.title, 200),
    summary: compactText(s.summary, 2000),
    storyArcBeatID: s.storyArcBeatID ?? null,
    container: s.container ?? null,
    terminalBeat: compactText(s.terminalBeat, 500),
    dramaticFunction: s.dramaticFunction ?? null,
    entryState: compactText(s.entryState, 1200),
    dramaticEvent: compactText(s.dramaticEvent, 2000),
    resultingChange: compactText(s.resultingChange, 1200),
    terminalState: compactText(s.terminalState, 1200),
    recipeRequirementIDs: s.recipeRequirementIDs ?? [],
  }));
}

export function buildCompactPlanningView(req: any, obligations: any[] = [], material = req?.storyMaterialEnrichment): Record<string, unknown> {
  return {
    schema: "cathedralos.outline_planning_context",
    version: 1,
    project: req?.recipe?.project ? {
      id: req.recipe.project.id ?? null,
      name: compactText(req.recipe.project.name, 200),
      summary: compactText(req.recipe.project.summary, 1200),
      readingLevel: compactText(req.recipe.project.readingLevel, 80),
      contentRating: compactText(req.recipe.project.contentRating, 40),
      intimacyRating: compactText(req.recipe.project.intimacyRating || "unspecified", 40),
      audienceNotes: compactText(req.recipe.project.audienceNotes, 1200),
    } : null,
    recipe: req?.recipe ?? null,
    obligations: compactObligations(obligations),
    // Author-grounded, atomic premise commitments are a separate input, never
    // optional planner material. Preserve the source quote and current meaning.
    premiseComponents: (material?.premiseComponents ?? []).map((component: any, index: number) => ({
      id: `premise_component_${index}`,
      sourceQuote: compactText(component.sourceQuote, 600),
      requirement: compactText(component.requirement, 750),
    })),
    mustDos: compactObligations(obligations.filter((o: any) => o.classification === "story_non_negotiable")),
    materialIndex: compactMaterial(material),
    arc: {
      id: req?.arcTemplate?.id,
      name: req?.arcTemplate?.name,
      description: compactArcNarrativeText(req?.arcTemplate?.description),
      beats: (req?.arcTemplate?.beats ?? []).map((b: any, beatIndex: number) => ({
        beatIndex,
        id: b.id,
        role: b.role,
        label: compactText(b.label, 180),
        description: compactArcNarrativeText(b.description),
      })),
    },
    existingOutline: compactExistingSections(req?.existingSections ?? []),
  };
}

/**
 * Canonical author facts are always available through planningContext.recipe.
 * Enrichment is a provisional development pool, not canon. The planner may
 * select, combine, transform, or discard any source=planner item, but it must
 * receive the complete pool before designing the causal story. Provenance stays
 * attached so later prompts can distinguish authored commitments from optional
 * inventions.
 */
export function authorFirstMaterialIndex(material: any): Array<Record<string, unknown>> {
  // Planning receives the complete development pool. Planner material remains
  // explicitly provisional through its source/category metadata; filtering it
  // here starved architecture of locations, reversals, discoveries, and
  // escalation material before the causal story was designed.
  return compactMaterial(material) as Array<Record<string, unknown>>;
}

export function buildArchitecturePlanningView(
  req: any,
  obligations: any[] = [],
  material = req?.storyMaterialEnrichment,
): Record<string, unknown> {
  const context = buildCompactPlanningView(req, obligations, material);
  return { ...context, materialIndex: authorFirstMaterialIndex(material) };
}

export function promptMetrics(messages: Array<{ role: string; content: unknown }>, extra: Record<string, unknown> = {}) {
  const serialized = messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`).join("\n");
  return { promptBytes: new TextEncoder().encode(serialized).byteLength, promptChars: serialized.length, estimatedInputTokens: Math.ceil(serialized.length / 4), ...extra };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
