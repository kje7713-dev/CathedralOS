import {
  assertEquals,
  assertExists,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { stub } from "https://deno.land/std@0.224.0/testing/mock.ts";
import {
  AiCoverGenerationError,
  coverFailureDiagnostics,
  generateOrFetchCover,
  publicExportFailureMessage,
} from "./_cover_image.ts";
import type { ExportRequest } from "./_metadata.ts";
import type { ProjectOutline } from "./_section_walker.ts";

const request: ExportRequest = {
  project_id: "project",
  book_title: "Test book",
  author_name: "Author",
  cover_image_ai_generate: true,
};
const outline: ProjectOutline = {
  id: "project",
  title: "Test book",
  chapters: [],
  parts: [],
};
const client = {} as Parameters<typeof generateOrFetchCover>[0];

// Only a mock key is visible to the request. Neither test makes a live call.
function mockEnvironment() {
  const previous = Deno.env.get("OPENAI_API_KEY");
  const previousModel = Deno.env.get("OPENAI_IMAGE_MODEL");
  Deno.env.set("OPENAI_API_KEY", "mock-key");
  Deno.env.set("OPENAI_IMAGE_MODEL", "gpt-image-1.5");
  return () => {
    if (previous === undefined) Deno.env.delete("OPENAI_API_KEY");
    else Deno.env.set("OPENAI_API_KEY", previous);
    if (previousModel === undefined) Deno.env.delete("OPENAI_IMAGE_MODEL");
    else Deno.env.set("OPENAI_IMAGE_MODEL", previousModel);
  };
}

Deno.test("AI cover dispatches Sunburst despite obsolete override and bills reported image tokens", async () => {
  const restoreEnv = mockEnvironment();
  const fetchStub = stub(globalThis, "fetch", async (input, init) => {
    assertEquals(String(input), "https://api.openai.com/v1/images/generations");
    assertEquals(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assertEquals(body.model, "gpt-image-2.6-sunburst");
    assertEquals(body.n, 1);
    assertEquals(body.size, "1024x1536");
    assertEquals(body.quality, "high");
    assertEquals(body.background, "opaque");
    assertEquals(body.output_format, "jpeg");
    return Response.json({
      data: [{ b64_json: btoa("cover") }],
      usage: {
        input_tokens: 1000,
        output_tokens: 2000,
        input_tokens_details: { text_tokens: 1000 },
        output_tokens_details: { image_tokens: 2000 },
      },
    });
  });
  try {
    const result = await generateOrFetchCover(client, request, outline);
    assertExists(result?.billing);
    assertEquals(new TextDecoder().decode(result?.bytes), "cover");
    assertEquals(result.billing.actualCharge, 20);
    assertEquals(result.billing.usage.outputTokens, 2000);
    assertEquals(result.billing.providerCogsCents, 6.5);
    assertEquals(fetchStub.calls.length, 1);
  } finally {
    fetchStub.restore();
    restoreEnv();
  }
});

Deno.test("AI cover provider rejection is classified without exposing provider details", async () => {
  const restoreEnv = mockEnvironment();
  const fetchStub = stub(
    globalThis,
    "fetch",
    async () =>
      Response.json({
        error: { code: "invalid_value", message: "private provider detail" },
      }, { status: 400 }),
  );
  try {
    const error = await assertRejects(
      () => generateOrFetchCover(client, request, outline),
      AiCoverGenerationError,
    );
    const message = publicExportFailureMessage(error);
    assertEquals(
      message,
      "AI cover generation is temporarily unavailable. Try again later or choose an uploaded cover.",
    );
    assertEquals(coverFailureDiagnostics(error), [{
      severity: "error",
      code: "AI_COVER_GENERATION_FAILED",
      message,
    }]);
    assertEquals(
      coverFailureDiagnostics(new Error("EPUB writer failed")),
      undefined,
    );
    assertEquals(fetchStub.calls.length, 1);
  } finally {
    fetchStub.restore();
    restoreEnv();
  }
});

Deno.test("No-cover exports do not invoke an image provider", async () => {
  const fetchStub = stub(globalThis, "fetch", () => {
    throw new Error("Unexpected provider request");
  });
  try {
    assertEquals(
      await generateOrFetchCover(client, {
        ...request,
        cover_image_ai_generate: false,
      }, outline),
      null,
    );
    assertEquals(fetchStub.calls.length, 0);
  } finally {
    fetchStub.restore();
  }
});
