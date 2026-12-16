// =============================================================================
// _cover_image.ts — Cover image acquisition (user upload OR OpenAI image-gen)
//
// Returns Uint8Array of JPEG/PNG bytes if a cover is available, or null if
// no cover (Kindle shows blank cover; book still valid EPUB per spec).
//
// Aspect ratio recommended: 1600x2560 (Kindle-friendly 2:3.2).
// =============================================================================

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import type { ExportRequest } from "./_metadata.ts";
import type { ProjectOutline } from "./_section_walker.ts";
import {
  actualAiCoverBilling,
  AI_COVER_MODEL,
  AI_COVER_QUALITY,
  AI_COVER_SIZE,
  type AiCoverBilling,
} from "./_cover_billing.ts";

export interface CoverResult {
  bytes: Uint8Array;
  billing?: AiCoverBilling;
}

export class AiCoverGenerationError extends Error {
  constructor(cause: unknown) {
    super("AI cover generation failed", { cause });
    this.name = "AiCoverGenerationError";
  }
}

// Keep the legacy terminal job status understood by installed iOS builds,
// but identify cover failures separately from actual EPUBCheck diagnostics.
export function coverFailureDiagnostics(error: unknown) {
  return error instanceof AiCoverGenerationError
    ? [{
      severity: "error",
      code: "AI_COVER_GENERATION_FAILED",
      message: publicExportFailureMessage(error),
    }]
    : undefined;
}

export function publicExportFailureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const normalized = raw.toLowerCase();
  if (
    error instanceof AiCoverGenerationError ||
    normalized.includes("image generation") ||
    normalized.includes("gpt-image") ||
    normalized.includes("image_generation_user_error") ||
    normalized.includes("invalid_value")
  ) {
    return "AI cover generation is temporarily unavailable. Try again later or choose an uploaded cover.";
  }
  return "Export failed. Please try again.";
}

export async function generateOrFetchCover(
  client: SupabaseClient,
  req: ExportRequest,
  outline: ProjectOutline,
): Promise<CoverResult | null> {
  // Path A: user upload
  if (req.cover_image_url) {
    try {
      const { data, error } = await client.storage
        .from("covers")
        .download(req.cover_image_url);
      if (error) throw error;
      if (!data) throw new Error("empty download");
      const bytes = new Uint8Array(await data.arrayBuffer());
      if (bytes.byteLength > 5 * 1024 * 1024) {
        console.warn("cover exceeds 5MB; using anyway");
      }
      return { bytes };
    } catch (err) {
      console.warn(
        `cover download failed (${req.cover_image_url}): ${
          (err as Error).message
        }; falling through`,
      );
    }
  }

  // Path B: OpenAI image generation
  if (req.cover_image_ai_generate) {
    try {
      return await generateCoverWithOpenAI(outline, req.book_title);
    } catch (error) {
      throw new AiCoverGenerationError(error);
    }
  }

  // Path C: no cover
  return null;
}

async function generateCoverWithOpenAI(
  outline: ProjectOutline,
  bookTitle: string,
): Promise<CoverResult> {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY not set");

  const prompt = buildCoverPrompt(outline, bookTitle);

  const model = AI_COVER_MODEL;

  const response = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      prompt,
      n: 1,
      size: AI_COVER_SIZE,
      quality: AI_COVER_QUALITY,
      background: "opaque",
      output_format: "jpeg",
    }),
  });

  if (!response.ok) {
    throw new Error(
      `OpenAI image generation failed (${model}): ${response.status} ${await response
        .text()}`,
    );
  }

  const result = await response.json() as {
    data?: Array<{ url?: string; b64_json?: string }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { text_tokens?: number };
      output_tokens_details?: { image_tokens?: number };
    };
  };
  const image = result.data?.[0];
  if (!image) {
    throw new Error(`OpenAI image generation returned no image (${model})`);
  }

  // GPT Image models return base64 by default; retain URL support for
  // compatible image providers/configurations.
  if (image.b64_json) {
    const binary = atob(image.b64_json);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return {
      bytes,
      billing: actualAiCoverBilling(
        result.usage?.input_tokens_details?.text_tokens ??
          result.usage?.input_tokens,
        result.usage?.output_tokens_details?.image_tokens ??
          result.usage?.output_tokens,
        prompt,
      ),
    };
  }

  if (!image.url) {
    throw new Error(
      `OpenAI image generation returned no image data (${model})`,
    );
  }
  const imageResponse = await fetch(image.url);
  if (!imageResponse.ok) {
    throw new Error(`OpenAI image download failed: ${imageResponse.status}`);
  }
  const bytes = new Uint8Array(await imageResponse.arrayBuffer());
  return {
    bytes,
    billing: actualAiCoverBilling(
      result.usage?.input_tokens_details?.text_tokens ??
        result.usage?.input_tokens,
      result.usage?.output_tokens_details?.image_tokens ??
        result.usage?.output_tokens,
      prompt,
    ),
  };
}

export function buildCoverPrompt(
  outline: ProjectOutline,
  bookTitle: string,
): string {
  const brief = outline.storyBrief ?? {};
  return [
    `Create a striking, original, publication-ready book cover image for "${bookTitle}", representing the whole story rather than one isolated scene. First distill the story into one unforgettable visual metaphor and make that metaphor the unmistakable focal point. The image should feel like a confident art director created a distinctive commercial cover, not like an illustration of a paragraph. The title is context only; do not render readable text, letters, logos, or words.`,
    brief.projectSummary ? `Premise: ${brief.projectSummary}` : "",
    brief.recipe ? `Recipe and story arc: ${brief.recipe}` : "",
    brief.setting ? `Setting and atmosphere: ${brief.setting}` : "",
    brief.characters ? `Key characters: ${brief.characters}` : "",
    brief.conflict ? `Central conflict and stakes: ${brief.conflict}` : "",
    brief.themes ? `Themes and motifs: ${brief.themes}` : "",
    brief.endingTexture ? `Emotional aftertaste: ${brief.endingTexture}` : "",
    "Favor original symbolic artwork that captures the story’s themes and atmosphere without depicting recognizable public figures.",
    "Use a bold composition, strong silhouette, clear visual hierarchy, deliberate color palette, high contrast, and genre-appropriate texture and lighting. Favor a memorable image that suggests the story instead of depicting a literal scene; use one central visual hook and no spoilers.",
    "Avoid watercolor, pastel wash, soft storybook illustration, generic fantasy art, stock imagery, literal scene depiction, visual clutter, collages, and forgettable decorative backgrounds.",
  ].filter(Boolean).join(" ");
}
