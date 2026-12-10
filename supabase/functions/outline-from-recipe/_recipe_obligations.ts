export type RecipeObligationClass =
  | "hard_premise"
  | "major_plot"
  | "character_arc"
  | "relationship"
  | "world_constraint"
  | "supporting_theme"
  | "supporting_motif"
  | "ending_intent"
  | "story_non_negotiable";

/** An authored premise clause extracted by the existing enrichment call. */
export interface PremiseComponent {
  sourceQuote: string;
  requirement: string;
}

export interface RecipeObligation {
  id: string;
  classification: RecipeObligationClass;
  statement: string;
  source: string;
  required: boolean;
}

function compact(value: unknown, maxLength = 900): string {
  if (typeof value === "string") return value.trim().slice(0, maxLength);
  if (value == null) return "";
  try {
    return JSON.stringify(value).slice(0, maxLength);
  } catch {
    return String(value).slice(0, maxLength);
  }
}

function meaningful(value: unknown): boolean {
  return compact(value).trim().length > 0 && compact(value).trim() !== "[]" && compact(value).trim() !== "{}";
}

export function deriveRecipeObligations(recipe: Record<string, unknown>, premiseComponents: PremiseComponent[] = []): RecipeObligation[] {
  const obligations: RecipeObligation[] = [];
  const deferredSelectedCharacterInclusions: Array<{ name: string; source: string }> = [];
  const add = (
    classification: RecipeObligationClass,
    statement: string,
    source: string,
    required: boolean,
  ) => {
    if (!statement.trim()) return;
    obligations.push({ id: `R${obligations.length + 1}`, classification, statement: statement.trim().slice(0, 1200), source, required });
  };

  const project = (recipe.project ?? {}) as Record<string, unknown>;
  if (meaningful(project.summary)) add("hard_premise", `Preserve and materially realize the project premise: ${compact(project.summary)}`, "project.summary", true);

  if (meaningful(recipe.selectedStorySpark)) add("major_plot", `Materially develop the selected story spark: ${compact(recipe.selectedStorySpark)}`, "selectedStorySpark", true);

  const characters = Array.isArray(recipe.selectedCharacters) ? recipe.selectedCharacters : [];
  for (const character of characters) {
    if (!character || typeof character !== "object") continue;
    const c = character as Record<string, unknown>;
    const name = compact(c.name, 160) || compact(c.id, 160) || "selected character";
    // Keep one coherent obligation per selected character, but include the
    // populated canonical arc vocabulary rather than only the first few fields.
    // Cosmetic/context fields (preferences, resources, speech style, notes,
    // instructions) remain prompt context without becoming hard obligations.
    const characterArcKeys = [
      "description", "backstory", "goals", "fears", "needs", "roles",
      "wounds", "secrets", "contradictions", "selfDeceptions",
      "identityConflicts", "moralLines", "breakingPoints", "arcStart",
      "arcEnd", "coreLie", "coreTruth", "wants", "traits", "flaws",
      "obsessions", "attachments", "virtues", "publicMask", "privateLogic",
      "reputation", "status",
    ];
    const signals = characterArcKeys
      .map((key) => meaningful(c[key]) ? `${key}: ${compact(c[key], 500)}` : "")
      .filter(Boolean).join("; ");
    if (signals) {
      add("character_arc", `Include and materially use selected character ${name}, preserving the canonical identity and grounding the character's development in the supplied facts (${signals}). Unspecified traits may be developed as appropriate; do not replace this authored character with an invented equivalent.`, `selectedCharacters.${name}`, true);
    } else {
      // Append these new obligations after the legacy set below. That keeps
      // persisted R1..Rn IDs stable for paid checkpoints and accepted outlines.
      deferredSelectedCharacterInclusions.push({ name, source: `selectedCharacters.${name}` });
    }
  }

  const relationships = Array.isArray(recipe.selectedRelationships) ? recipe.selectedRelationships : [];
  for (const relationship of relationships) {
    if (!meaningful(relationship)) continue;
    add("relationship", `Make this selected relationship materially affect the plot: ${compact(relationship)}`, "selectedRelationships", true);
  }

  if (recipe.setting && typeof recipe.setting === "object") {
    const setting = recipe.setting as Record<string, unknown>;
    const settingDetails = Object.entries(setting).filter(([key, value]) => key !== "included" && meaningful(value));
    if (setting.included === true && settingDetails.length > 0) {
      add("world_constraint", `Honor the included setting details as story constraints: ${compact(Object.fromEntries(settingDetails))}`, "setting", true);
    }
  }

  if (meaningful(recipe.selectedAftertaste)) add("ending_intent", `Resolve toward the selected aftertaste or ending residue: ${compact(recipe.selectedAftertaste)}`, "selectedAftertaste", true);

  const nonNegotiables = Array.isArray(recipe.storyNonNegotiables) ? recipe.storyNonNegotiables : [];
  nonNegotiables.forEach((item, index) => {
    const statement = typeof item === "string" ? item : compact((item as Record<string, unknown>)?.requirement ?? item, 1200);
    if (statement.trim()) add("story_non_negotiable", `Satisfy this user-authored story non-negotiable as an unmistakable event or outcome: ${statement}`, `storyNonNegotiables.${index}`, true);
  });

  const themes = Array.isArray(recipe.selectedThemeQuestions) ? recipe.selectedThemeQuestions : [];
  for (const theme of themes) if (meaningful(theme)) add("supporting_theme", `Keep this theme question alive as supporting guidance, without turning it into a mandatory event: ${compact(theme)}`, "selectedThemeQuestions", false);

  const motifs = Array.isArray(recipe.selectedMotifs) ? recipe.selectedMotifs : [];
  for (const motif of motifs) if (meaningful(motif)) add("supporting_motif", `Use this motif as supporting texture where natural, not as a substitute for plot: ${compact(motif)}`, "selectedMotifs", false);

  // Append instead of renumbering existing R1..Rn. Paid legacy outlines and
  // their durable checkpoints retain their original recipe requirement IDs.
  premiseComponents.forEach((component, index) => {
    if (!component?.sourceQuote?.trim() || !component?.requirement?.trim()) return;
    add("hard_premise",
      `Preserve this distinct AUTHOR-AUTHORED premise commitment at its proper scope: ${component.requirement.trim()} [source: "${component.sourceQuote.trim()}"]. For a book-level obligation, dramatize the promised event. For a larger multi-book promise, establish, foreshadow or meaningfully develop the thread without pretending an unrelated local success is the final payoff. Do not impose a premature procedural showdown solely to discharge an eventual series outcome.`,
      `project.summary.component.${index + 1}`, true);
  });

  // Name-only selections were previously omitted. Append their new inclusion
  // obligations after all legacy and extracted premise obligations so adding
  // this coverage cannot renumber any persisted requirement IDs.
  deferredSelectedCharacterInclusions.forEach(({ name, source }) => {
    add("character_arc", `Include and materially use selected character ${name}, preserving the canonical name and identity. Give the character a meaningful narrative function appropriate to its intended prominence; unspecified traits, motivations, and behavior may be developed without requiring equal screen time or an identical arc. Do not replace this authored character with an invented functional equivalent.`, source, true);
  });

  return obligations;
}

export function obligationCoverage(
  suggestions: Array<{ recipeRequirementIDs?: string[] }>,
  obligations: RecipeObligation[],
): { covered: Record<string, number>; missingRequired: RecipeObligation[] } {
  const covered: Record<string, number> = {};
  for (const suggestion of suggestions) {
    for (const id of suggestion.recipeRequirementIDs ?? []) covered[id] = (covered[id] ?? 0) + 1;
  }
  return { covered, missingRequired: obligations.filter((obligation) => obligation.required && !covered[obligation.id]) };
}

export function renderRequiredRecipeCoverage(obligations: RecipeObligation[]): string {
  const required = obligations.filter((obligation) => obligation.required);
  if (required.length === 0) return "No required recipe coverage items were supplied.";
  return required.map((obligation) => `- ${obligation.id} REQUIRED: ${obligation.statement}`).join("\n");
}

export function renderRecipeObligations(obligations: RecipeObligation[]): string {
  if (obligations.length === 0) return "No explicit recipe obligations were derived; preserve the supplied premise and use judgment without inventing mandatory requirements.";
  return obligations.map((obligation) => `- ${obligation.id} [${obligation.classification}]${obligation.required ? " REQUIRED" : " supporting"}: ${obligation.statement}`).join("\n");
}

/**
 * Story Non-Negotiables are acceptance criteria, not metadata labels. Keep
 * them in a separate prompt block so the provider sees them as explicit
 * must-dos even when the recipe contains many other obligations.
 */
export function renderStoryNonNegotiableMustDos(obligations: RecipeObligation[]): string {
  const mustDos = obligations.filter((obligation) => obligation.classification === "story_non_negotiable");
  if (mustDos.length === 0) return "No Story Non-Negotiable must-dos were supplied.";
  return mustDos.map((obligation) =>
    `- ${obligation.id} MUST DO: ${obligation.statement.replace(/^Satisfy this user-authored story non-negotiable as an unmistakable event or outcome:\s*/i, "")}`,
  ).join("\n");
}
