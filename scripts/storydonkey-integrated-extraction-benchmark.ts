/**
 * Isolated integrated-extraction benchmark.
 *
 * This script intentionally has no Supabase client and no billing/settlement
 * path. It accepts a local creative artifact and request fixture, and reads
 * OPENAI_API_KEY only from the process environment. The key is never printed
 * or written. Use --config mini-single, mini-bounded, sol-baseline,
 * sol-minimal, or sol-bounded.
 */
import {
  OpenAIProvider,
  type LLMMessage,
} from "../supabase/functions/generate-story/_provider.ts";
import {
  BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT,
  BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT,
  BLUEPRINT_OUTPUT_CONTRACT,
  integratedBlueprintBoundedExtractionPrompt,
  integratedBlueprintExtractionPrompt,
  mergeBoundedExtractionParts,
  parseStoryBlueprint,
  segmentCreativeOutline,
  type CreativeSourceSegment,
} from "../supabase/functions/outline-from-recipe/_integrated_blueprint.ts";

type ConfigName = "mini-single" | "mini-bounded" | "sol-baseline" | "sol-minimal" | "sol-bounded";
type Fixture = {
  recipe: unknown;
  arcTemplate: { name: string; description?: string; beats: unknown[] };
  requestedFormat?: string;
  targetWords?: number;
};

const MODEL_BY_CONFIG: Record<ConfigName, { model: string; reasoningEffort?: "low" }> = {
  "mini-single": { model: "gpt-5.4-mini" },
  "mini-bounded": { model: "gpt-5.4-mini" },
  "sol-baseline": { model: "gpt-6.1-sol" },
  "sol-minimal": { model: "gpt-6.1-sol", reasoningEffort: "low" },
  "sol-bounded": { model: "gpt-6.1-sol", reasoningEffort: "low" },
};
const PRICES_USD_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "gpt-6.1-sol": { input: 2, output: 10 },
};
const OUTPUT_BUDGET = 12_000;

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(name);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

function usage(): never {
  console.error("Usage: deno run --allow-env --allow-net --allow-read scripts/storydonkey-integrated-extraction-benchmark.ts --artifact FILE --request FILE --config mini-single");
  Deno.exit(2);
}

function messages(system: string, user: string): LLMMessage[] {
  return [{ role: "system", content: system }, { role: "user", content: user }];
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function outputSummary(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return { json: false };
  const record = value as Record<string, unknown>;
  return {
    json: true,
    characters: Array.isArray(record.characters) ? record.characters.length : 0,
    relationships: Array.isArray(record.relationships) ? record.relationships.length : 0,
    sections: Array.isArray(record.sections) ? record.sections.length : 0,
    knowledge: record.knowledge && typeof record.knowledge === "object"
      ? Object.values(record.knowledge as Record<string, unknown>).reduce<number>((sum, item) => sum + (Array.isArray(item) ? item.length : 0), 0)
      : 0,
  };
}

async function main() {
  const key = Deno.env.get("OPENAI_API_KEY");
  const artifactPath = arg("--artifact");
  const requestPath = arg("--request");
  const config = (arg("--config") ?? "mini-single") as ConfigName;
  if (!key || !artifactPath || !requestPath || !(config in MODEL_BY_CONFIG)) usage();
  const artifact = await Deno.readTextFile(artifactPath);
  const fixture = JSON.parse(await Deno.readTextFile(requestPath)) as Fixture;
  const selected = MODEL_BY_CONFIG[config];
  const provider = new OpenAIProvider(key, selected.model, 130_000);
  const started = performance.now();
  const segments = segmentCreativeOutline(artifact, 12_000);
  const records: Array<{ segment: CreativeSourceSegment; value: Record<string, unknown> }> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let providerCalls = 0;
  let lastFinishReason: string | undefined;

  const call = async (prompt: { system: string; user: string }, schema: unknown, name: string) => {
    const requestStarted = performance.now();
    const response = await provider.complete(
      messages(prompt.system, prompt.user),
      OUTPUT_BUDGET,
      selected.model,
      {
        responseFormat: { type: "json_schema", responseFormatTarget: "chat_completions", json_schema: { name, strict: true, schema } },
        reasoningEffort: selected.reasoningEffort,
      },
    );
    providerCalls += 1;
    inputTokens += response.inputTokens ?? 0;
    outputTokens += response.outputTokens ?? 0;
    lastFinishReason = response.finishReason;
    return { response, elapsedMs: Math.round(performance.now() - requestStarted) };
  };

  if (config.endsWith("bounded")) {
    const globalPrompt = integratedBlueprintBoundedExtractionPrompt({
      mode: "global",
      sourceText: segments.map((segment) => `[${segment.id}]\n${segment.text}`).join("\n\n"),
      sourceSegments: segments.map(({ id, ordinal, startOffset, endOffset }) => ({ id, ordinal, startOffset, endOffset })),
      recipe: fixture.recipe,
      arc: fixture.arcTemplate,
      requestedFormat: fixture.requestedFormat ?? "novel",
      targetWords: fixture.targetWords ?? 115_000,
    });
    const global = await call(globalPrompt, BOUNDED_GLOBAL_EXTRACTION_OUTPUT_CONTRACT, "benchmark_global");
    const globalValue = JSON.parse(global.response.content) as Record<string, unknown>;
    for (const segment of segments) {
      const localPrompt = integratedBlueprintBoundedExtractionPrompt({
        mode: "sections",
        sourceText: segment.text,
        sourceSegments: [{ id: segment.id, ordinal: segment.ordinal, startOffset: segment.startOffset, endOffset: segment.endOffset }],
        recipe: fixture.recipe,
        arc: fixture.arcTemplate,
        requestedFormat: fixture.requestedFormat ?? "novel",
        targetWords: fixture.targetWords ?? 115_000,
        globalContext: globalValue,
      });
      const local = await call(localPrompt, BOUNDED_SECTION_EXTRACTION_OUTPUT_CONTRACT, `benchmark_segment_${segment.ordinal}`);
      records.push({ segment, value: JSON.parse(local.response.content) as Record<string, unknown> });
    }
    const merged = mergeBoundedExtractionParts(globalValue, records);
    const parsed = parseStoryBlueprint(merged);
    const elapsedMs = Math.round(performance.now() - started);
    const prices = PRICES_USD_PER_MILLION[selected.model];
    console.log(JSON.stringify({
      config, model: selected.model, reasoningEffort: selected.reasoningEffort ?? null,
      calls: providerCalls, sourceBytes: bytes(artifact), sourceSegments: segments.length,
      inputTokens, outputTokens, elapsedMs, lastFinishReason,
      estimatedProviderCostUsd: prices ? (inputTokens * prices.input + outputTokens * prices.output) / 1_000_000 : null,
      schemaValid: true, output: outputSummary(parsed), narrativeFidelity: "manual_review_required",
      acceptanceAndProseHandoff: "run_application_fixture_after_benchmark",
    }, null, 2));
    return;
  }

  const prompt = integratedBlueprintExtractionPrompt({
    creativeOutline: artifact,
    recipe: fixture.recipe,
    arc: fixture.arcTemplate,
    requestedFormat: fixture.requestedFormat ?? "novel",
    targetWords: fixture.targetWords ?? 115_000,
  });
  const result = await call(prompt, BLUEPRINT_OUTPUT_CONTRACT, "benchmark_single_pass");
  const parsed = parseStoryBlueprint(JSON.parse(result.response.content));
  const prices = PRICES_USD_PER_MILLION[selected.model];
  console.log(JSON.stringify({
    config, model: selected.model, reasoningEffort: selected.reasoningEffort ?? null,
    calls: providerCalls, sourceBytes: bytes(artifact), sourceSegments: segments.length,
    inputTokens, outputTokens, elapsedMs: Math.round(performance.now() - started), lastFinishReason,
    estimatedProviderCostUsd: prices ? (inputTokens * prices.input + outputTokens * prices.output) / 1_000_000 : null,
    schemaValid: true, output: outputSummary(parsed), narrativeFidelity: "manual_review_required",
    acceptanceAndProseHandoff: "run_application_fixture_after_benchmark",
  }, null, 2));
}

await main();
