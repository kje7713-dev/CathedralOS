// =============================================================================
// generate-story/_provider_test.ts
//
// Tests for the OpenAIProvider dual-mode routing. Per PR #407 Blocker 2:
//   - responseFormat present  -> chat/completions + Structured Outputs
//   - responseFormat absent   -> Responses API
//
// No real OpenAI requests — fetch is mocked via a global stub.
// =============================================================================

import {
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  OpenAIProvider,
  XAIProvider,
  PROVIDER_TIMEOUT_MS,
  isCompleteProviderResponse,
  extractResponsesFinishReason,
  reasoningEffortForModel,
  supportsCustomTemperature,
} from "./_provider.ts";

Deno.test("xAI cost ticks normalize documented nano-dollar units without conflation", () => {
  assertEquals(XAIProvider.normalizeCostInUsdTicks(100_000_000).usd, 0.01);
  assertEquals(XAIProvider.normalizeCostInUsdTicks(1_000_000_000).usd, 0.1);
  assertEquals(XAIProvider.normalizeCostInUsdTicks(10_000_000_000).usd, 1);
  assertEquals(XAIProvider.normalizeCostInUsdTicks(0), { usd: 0, ticks: 0 });
  assertEquals(XAIProvider.normalizeCostInUsdTicks(undefined), {});
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    let failed = false;
    try { XAIProvider.normalizeCostInUsdTicks(value); } catch { failed = true; }
    assertEquals(failed, true);
  }
});

Deno.test("XAIProvider serializes Responses requests without deprecated search controls", async () => {
  let request: Request | undefined;
  const provider = new XAIProvider("xai-test-key", "grok-4.3", 1000, async (input, init) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      status: "completed", model: "grok-4.3", output_text: "{\"ok\":true}",
      usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const result = await provider.complete(
    [{ role: "system", content: "system" }, { role: "user", content: "user" }],
    800,
    "grok-4.3",
    { reasoningEffort: "low", responseFormat: { type: "json_schema", json_schema: { name: "result", strict: true, schema: { type: "object" } } }, serviceTier: "fast", cacheMode: "explicit", temperature: 0.7 },
  );
  const body = JSON.parse(await request!.text());
  assertEquals(request!.url, "https://api.x.ai/v1/responses");
  assertEquals(request!.headers.get("authorization"), "Bearer xai-test-key");
  assertEquals(body.store, false);
  assertEquals("search_parameters" in body, false);
  assertEquals(body.max_output_tokens, 800);
  assertEquals(body.reasoning, { effort: "low" });
  assertEquals(body.text.format.type, "json_schema");
  assertEquals(body.service_tier, "priority");
  assertEquals(body.prompt_cache_options, undefined);
  assertEquals(result.reasoningTokens, 3);
  assertEquals(result.cachedInputTokens, 2);
});

Deno.test("XAIProvider preserves Grok 4.7 provider identity in request and response accounting", async () => {
  let request: Request | undefined;
  const provider = new XAIProvider("xai-test-key", "grok-4.7", 1000, async (input, init) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({
      status: "completed",
      model: "grok-4.7",
      output_text: "{}",
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    }), { status: 200 });
  });
  await provider.complete([{ role: "user", content: "identity" }], 64, "grok-4.7", { reasoningEffort: "high" });
  const body = JSON.parse(await request!.text());
  assertEquals(request!.url, "https://api.x.ai/v1/responses");
  assertEquals(body.model, "grok-4.7");
  assertEquals(body.reasoning, { effort: "high" });
});

Deno.test("XAIProvider deadline covers response-body consumption", async () => {
  const provider = new XAIProvider("key", "grok-4.3", 10, async (_input, init) => {
    const signal = init?.signal as AbortSignal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const onAbort = () => controller.error(new DOMException("deadline", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        const delayedChunk = setTimeout(() => controller.enqueue(new TextEncoder().encode("{}")), 100);
        signal.addEventListener("abort", () => clearTimeout(delayedChunk), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  let error: unknown;
  try { await provider.complete([{ role: "user", content: "slow body" }], 10); } catch (caught) { error = caught; }
  assertEquals((error as { errorCode?: string })?.errorCode, "provider_timeout");
});

Deno.test("XAIProvider deadline covers error-body consumption", async () => {
  const provider = new XAIProvider("key", "grok-4.3", 10, async (_input, init) => {
    const signal = init?.signal as AbortSignal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(new DOMException("deadline", "AbortError")), { once: true });
        const delayedChunk = setTimeout(() => controller.enqueue(new TextEncoder().encode("{\"error\":{\"message\":\"late\"}}")), 100);
        signal.addEventListener("abort", () => clearTimeout(delayedChunk), { once: true });
      },
    });
    return new Response(body, { status: 500, headers: { "content-type": "application/json" } });
  });
  let error: unknown;
  try { await provider.complete([{ role: "user", content: "slow error" }], 10); } catch (caught) { error = caught; }
  assertEquals((error as { errorCode?: string })?.errorCode, "provider_timeout");
});

Deno.test("isCompleteProviderResponse: token-limited and interrupted responses are not complete artifacts", () => {
  assertEquals(isCompleteProviderResponse(undefined), false);
  assertEquals(isCompleteProviderResponse("stop"), true);
  assertEquals(isCompleteProviderResponse("completed"), true);
  for (const status of ["failed", "queued", "in_progress", "cancelled", "canceled", "content_filter", "unknown_status"]) {
    assertEquals(isCompleteProviderResponse(status), false, status);
  }
  assertEquals(isCompleteProviderResponse("length"), false);
  assertEquals(isCompleteProviderResponse("max_output_tokens"), false);
  assertEquals(isCompleteProviderResponse("incomplete"), false);
});

Deno.test("Responses completion classification is explicit and fails closed", () => {
  assertEquals(extractResponsesFinishReason({ status: "completed" }), "completed");
  assertEquals(extractResponsesFinishReason({ status: "queued" }), "queued");
  assertEquals(extractResponsesFinishReason({ status: "in_progress" }), "in_progress");
  assertEquals(extractResponsesFinishReason({ status: "cancelled" }), "cancelled");
  assertEquals(extractResponsesFinishReason({ status: "failed" }), "failed");
  assertEquals(extractResponsesFinishReason({}), undefined);
  assertEquals(isCompleteProviderResponse("queued"), false);
  assertEquals(isCompleteProviderResponse("content_filter"), false);
});

// ---------------------------------------------------------------------------
// fetch stub — captures the outgoing request so we can assert URL + body shape.
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

let lastRequest: CapturedRequest | null = null;
const originalFetch = globalThis.fetch;

function installFetchStub(responseJson: Record<string, unknown>): void {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const bodyText = init?.body ? String(init.body) : "{}";
    lastRequest = {
      url,
      init: init ?? {},
      body: JSON.parse(bodyText) as Record<string, unknown>,
    };
    return Promise.resolve(
      new Response(JSON.stringify(responseJson), { status: 200 }),
    );
  }) as typeof fetch;
}

function uninstallFetchStub(): void {
  globalThis.fetch = originalFetch as typeof fetch;
}

function chatCompletionsResponse(content: string): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 0 },
    },
  };
}

function responsesApiResponse(content: string): Record<string, unknown> {
  return {
    id: "resp_test",
    object: "response",
    created: 0,
    model: "gpt-4o-mini",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: content }],
      },
    ],
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 50,
      total_tokens: 150,
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test("OpenAIProvider: responseFormat present routes to chat/completions + Structured Outputs", async () => {
  installFetchStub(chatCompletionsResponse("ok"));
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-4o-mini",
      PROVIDER_TIMEOUT_MS,
    );
    const response = await provider.complete(
      [
        {
          role: "system",
          content: [{ type: "input_text", text: "system prompt" }],
        },
        {
          role: "user",
          content: [{ type: "input_text", text: "user prompt" }],
        },
      ],
      1500,
      "gpt-4o-mini",
      {
        responseFormat: {
          type: "json_schema",
          json_schema: { name: "warnings" },
        },
        temperature: 0.2,
      },
    );
    assertExists(lastRequest);
    assertStringIncludes(lastRequest.url, "/v1/chat/completions");
    assertEquals(lastRequest.body.model, "gpt-4o-mini");
    // The Structured Outputs schema MUST be forwarded.
    assertExists((lastRequest.body as Record<string, unknown>).response_format);
    // Temperature MUST be forwarded.
    assertEquals(lastRequest.body.temperature, 0.2);
    // Unconfigured models must not receive a reasoning-effort field.
    assertEquals(lastRequest.body.reasoning_effort, undefined);
    assertEquals(lastRequest.body.max_completion_tokens, 1500);
    // Messages MUST be in the chat/completions array shape.
    const messages = (lastRequest.body as Record<string, unknown>)
      .messages as Array<Record<string, unknown>>;
    assertEquals(Array.isArray(messages), true);
    assertEquals(messages[0].content, [{
      type: "text",
      text: "system prompt",
    }]);
    assertEquals(messages[1].content, [{ type: "text", text: "user prompt" }]);
    assertEquals(response.content, "ok");
    assertEquals(response.modelName, "gpt-4o-mini");
    assertEquals(response.inputTokens, 100);
    assertEquals(response.outputTokens, 50);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("supportsCustomTemperature: GPT-5.4 mini keeps verified historical temperature", () => {
  assertEquals(supportsCustomTemperature("gpt-5.4-mini"), true);
  assertEquals(supportsCustomTemperature("gpt-5.4-mini-2026-03-17"), true);
  assertEquals(supportsCustomTemperature("gpt-6.1-sol"), false);
  assertEquals(supportsCustomTemperature("gpt-6-luna"), false);
  assertEquals(supportsCustomTemperature("gpt-6-astra"), false);
  assertEquals(supportsCustomTemperature("gpt-5.6-luna"), false);
  assertEquals(supportsCustomTemperature("gpt-4o-mini"), true);
});

Deno.test("OpenAIProvider: GPT-5.4 mini receives temperature 0.7", async () => {
  installFetchStub({
    id: "chatcmpl-mini",
    model: "gpt-5.4-mini-2026-03-17",
    choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  });
  const provider = new OpenAIProvider("test-key", "gpt-5.4-mini-2026-03-17", 1_000);
  await provider.complete(
    [{ role: "user", content: "test" }],
    16_000,
    "gpt-5.4-mini-2026-03-17",
    { responseFormat: { type: "json_object" }, temperature: 0.7 },
  );
  assertEquals(lastRequest?.body.temperature, 0.7);
  assertEquals(lastRequest?.body.reasoning_effort, undefined);
});

Deno.test("OpenAIProvider: GPT-5.4 mini technical extraction sends the explicit completion budget", async () => {
  installFetchStub(chatCompletionsResponse('{"sections":[]}'));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-5.4-mini", 1_000);
    await provider.complete(
      [{ role: "user", content: "extract" }],
      20_000,
      "gpt-5.4-mini",
      { responseFormat: { type: "json_object" } },
    );
    assertEquals(lastRequest?.body.model, "gpt-5.4-mini");
    assertEquals(lastRequest?.body.max_completion_tokens, 20_000);
    assertEquals(lastRequest?.body.reasoning_effort, undefined);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: GPT-6.1 Sol receives low reasoning effort without temperature", async () => {
  installFetchStub(chatCompletionsResponse('{"sections":[]}'));
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-6.1-sol",
      PROVIDER_TIMEOUT_MS,
    );
    const schema = {
      type: "json_schema",
      json_schema: {
        name: "outline_suggestions",
        strict: true,
        schema: { type: "object", properties: { sections: { type: "array" } } },
      },
    };
    await provider.complete(
      [
        { role: "system", content: "system prompt" },
        { role: "user", content: "user prompt" },
      ],
      12000,
      "gpt-6.1-sol",
      { responseFormat: schema, temperature: 0.7 },
    );
    assertExists(lastRequest);
    assertEquals(lastRequest.body.model, "gpt-6.1-sol");
    assertEquals(lastRequest.body.reasoning_effort, "low");
    assertEquals(lastRequest.body.temperature, undefined);
    assertEquals(lastRequest.body.max_completion_tokens, 12000);
    assertEquals(lastRequest.body.response_format, schema);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: extraction can omit the provider output ceiling", async () => {
  const requests: Array<{ body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    requests.push({ body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6.1-sol", 1_000);
    await provider.complete(
      [{ role: "user", content: "extract" }],
      16_000,
      undefined,
      { responseFormat: { type: "json_object" }, omitOutputLimit: true },
    );
    assertEquals(requests[0].body.max_completion_tokens, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("OpenAIProvider: selected Sol reasoning effort passes through", async () => {
  installFetchStub(chatCompletionsResponse('{"sections":[]}'));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6.1-sol", PROVIDER_TIMEOUT_MS);
    await provider.complete(
      [{ role: "user", content: "user prompt" }],
      12000,
      "gpt-6.1-sol",
      {
        responseFormat: { type: "json_schema", json_schema: { name: "outline" } },
        reasoningEffort: "high",
      },
    );
    assertExists(lastRequest);
    assertEquals(lastRequest.body.reasoning_effort, "high");
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: GPT-6 Luna and Astra receive reasoning effort", async () => {
  for (const model of ["gpt-6-luna", "gpt-6-astra"]) {
    installFetchStub(chatCompletionsResponse('{"sections":[]}'));
    try {
      const provider = new OpenAIProvider("test-key", model, PROVIDER_TIMEOUT_MS);
      await provider.complete(
        [{ role: "user", content: "user prompt" }],
        12000,
        model,
        {
          responseFormat: { type: "json_schema", json_schema: { name: "outline" } },
          reasoningEffort: "medium",
        },
      );
      assertExists(lastRequest);
      assertEquals(lastRequest.body.model, model);
      assertEquals(lastRequest.body.reasoning_effort, "medium");
    } finally {
      uninstallFetchStub();
    }
  }
});

Deno.test("OpenAIProvider: unsupported reasoning values are never configured", () => {
  assertEquals(reasoningEffortForModel("gpt-6-luna"), "low");
  assertEquals(reasoningEffortForModel("gpt-6-luna", "medium"), "medium");
  assertEquals(reasoningEffortForModel("gpt-6.1-sol", "high"), "high");
  assertEquals(reasoningEffortForModel("gpt-6-astra", "medium"), "medium");
  assertEquals(reasoningEffortForModel("gpt-5.6-luna", "high"), undefined);
  assertEquals(reasoningEffortForModel("gpt-4o-mini"), undefined);
});

Deno.test("OpenAIProvider: Responses structured output preserves cache boundary", async () => {
  installFetchStub(responsesApiResponse('{"scene":"ok"}'));
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-5.6-luna",
      PROVIDER_TIMEOUT_MS,
    );
    await provider.complete(
      [
        {
          role: "developer",
          content: [{
            type: "input_text",
            text: "stable prompt",
            prompt_cache_breakpoint: { mode: "explicit" },
          }],
        },
        { role: "user", content: [{ type: "input_text", text: "task" }] },
      ],
      4500,
      "gpt-5.6-luna",
      {
        responseFormatTarget: "responses",
        responseFormat: {
          type: "json_schema",
          json_schema: {
            name: "scene",
            strict: true,
            schema: { type: "object" },
          },
        },
        cacheMode: "explicit",
        promptCacheKey: "cath:test:v1",
      },
    );
    assertExists(lastRequest);
    assertStringIncludes(lastRequest.url, "/v1/responses");
    assertEquals(lastRequest.body.text, {
      format: {
        type: "json_schema",
        name: "scene",
        strict: true,
        schema: { type: "object" },
      },
    });
    assertEquals(lastRequest.body.prompt_cache_options, { mode: "explicit" });
    assertEquals(lastRequest.body.prompt_cache_key, "cath:test:v1");
    assertEquals(
      (lastRequest.body.input as Array<Record<string, unknown>>)[0].content,
      [{
        type: "input_text",
        text: "stable prompt",
        prompt_cache_breakpoint: { mode: "explicit" },
      }],
    );
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: forwards Fast service tier", async () => {
  installFetchStub(chatCompletionsResponse("ok"));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
    await provider.complete([], 16000, "gpt-6-luna", {
      responseFormat: { type: "json_schema", json_schema: { name: "outline", strict: true, schema: { type: "object" } } },
      serviceTier: "fast",
    });
    assertEquals(lastRequest?.body.service_tier, "fast");
    assertEquals(lastRequest?.body.max_completion_tokens, undefined);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: explicit delegated Fast-tier budget is transmitted", async () => {
  installFetchStub(responsesApiResponse("ok"));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
    await provider.complete([{ role: "user", content: "outline" }], 48000, "gpt-6-luna", {
      serviceTier: "fast", enforceOutputLimit: true,
    });
    assertEquals(lastRequest?.body.service_tier, "fast");
    assertEquals(lastRequest?.body.max_output_tokens, 48000);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: responseFormat absent preserves Responses API path", async () => {
  installFetchStub(responsesApiResponse("ok"));
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-4o-mini",
      PROVIDER_TIMEOUT_MS,
    );
    const response = await provider.complete(
      [
        { role: "system", content: "system prompt" },
        { role: "user", content: "user prompt" },
      ],
      2300,
      "gpt-4o-mini",
    );
    assertExists(lastRequest);
    // No options -> Responses API (the old /v1/responses endpoint).
    assertStringIncludes(lastRequest.url, "/v1/responses");
    assertEquals(lastRequest.body.model, "gpt-4o-mini");
    assertEquals(lastRequest.body.max_output_tokens, 2300);
    // Responses API uses `input` (messages array), NOT `messages`.
    assertExists(
      Array.isArray((lastRequest.body as Record<string, unknown>).input),
    );
    assertEquals(
      (lastRequest.body as Record<string, unknown>).response_format,
      undefined,
      "response_format MUST NOT be set on Responses API requests",
    );
    assertEquals(response.content, "ok");
    assertEquals(response.inputTokens, 100);
    assertEquals(response.outputTokens, 50);
  } finally {
    uninstallFetchStub();
  }
});

// =============================================================================
// Provider error classification — spec-required cases
//
// Kevin 2026-09-21:
//   - 429 + credit_balance_exhausted → provider_billing_unavailable
//     (NON-RETRYABLE; treated as its own stable internal condition;
//      must NOT be classified as provider_rate_limited)
//   - 429 + insufficient_quota → existing insufficient-quota behavior
//   - ordinary 429 (no upstream code) → provider_rate_limited
// =============================================================================

import {
  classifyOpenAIStatus,
  extractOpenAIErrorDetails,
  formatOpenAIError,
  getProviderBillingUnavailableUpstream,
  isProviderBillingUnavailable,
  normalizePromptCacheKey,
  resolveProviderRequestCapabilities,
  ProviderBillingUnavailableError,
  ProviderError,
} from "./_provider.ts";

Deno.test("classifyOpenAIStatus: 429 + credit_balance_exhausted → provider_billing_unavailable", () => {
  assertEquals(
    classifyOpenAIStatus(429, "credit_balance_exhausted"),
    "provider_billing_unavailable",
  );
});

Deno.test("classifyOpenAIStatus: 429 + organization_spend_limit_exceeded → provider_billing_unavailable", () => {
  assertEquals(
    classifyOpenAIStatus(429, "organization_spend_limit_exceeded"),
    "provider_billing_unavailable",
  );
});

Deno.test("classifyOpenAIStatus: 429 + insufficient_quota → provider_insufficient_quota", () => {
  assertEquals(
    classifyOpenAIStatus(429, "insufficient_quota"),
    "provider_insufficient_quota",
  );
});

Deno.test("classifyOpenAIStatus: ordinary 429 without upstream code → provider_rate_limited", () => {
  assertEquals(classifyOpenAIStatus(429), "provider_rate_limited");
  assertEquals(classifyOpenAIStatus(429, undefined), "provider_rate_limited");
  assertEquals(
    classifyOpenAIStatus(429, "some_other_code"),
    "provider_rate_limited",
  );
});

Deno.test("classifyOpenAIStatus: 401/403 → provider_rejected (preserved)", () => {
  assertEquals(classifyOpenAIStatus(401), "provider_rejected");
  assertEquals(classifyOpenAIStatus(403), "provider_rejected");
});

Deno.test("classifyOpenAIStatus: 5xx → provider_overloaded (preserved)", () => {
  assertEquals(classifyOpenAIStatus(500), "provider_overloaded");
  assertEquals(classifyOpenAIStatus(503), "provider_overloaded");
});

Deno.test("resolveProviderRequestCapabilities: integrated creative and extraction routes are explicit", () => {
  const creative = resolveProviderRequestCapabilities("gpt-6-luna", 16000, {
    serviceTier: "fast",
    cacheMode: "implicit",
  });
  assertEquals(creative.endpoint, "responses");
  assertEquals(creative.structuredOutput, false);
  assertEquals(creative.sendsCompletionLimit, false);

  const extraction = resolveProviderRequestCapabilities("gpt-6.1-sol", 16000, {
    responseFormat: { type: "json_schema" },
  });
  assertEquals(extraction.endpoint, "chat_completions");
  assertEquals(extraction.structuredOutput, true);
  assertEquals(extraction.sendsCompletionLimit, true);
});

Deno.test("extractOpenAIErrorDetails: parses credit_balance_exhausted from real OpenAI payload", () => {
  const raw = JSON.stringify({
    error: {
      message: "You have no credits remaining...",
      type: "insufficient_quota",
      param: null,
      code: "credit_balance_exhausted",
    },
  });
  const details = extractOpenAIErrorDetails(429, raw);
  assertEquals(details.status, 429);
  assertEquals(details.code, "credit_balance_exhausted");
  assertStringIncludes(details.message, "credits remaining");
});

Deno.test("formatOpenAIError: includes status, upstream code, and message", () => {
  const raw = JSON.stringify({
    error: {
      message: "no credits",
      code: "credit_balance_exhausted",
    },
  });
  const formatted = formatOpenAIError(extractOpenAIErrorDetails(429, raw));
  assertStringIncludes(formatted, "status=429");
  assertStringIncludes(formatted, "code=credit_balance_exhausted");
  assertStringIncludes(formatted, "no credits");
});

Deno.test("normalizePromptCacheKey: preserves valid keys and hashes long keys", async () => {
  assertEquals(await normalizePromptCacheKey(undefined), undefined);
  assertEquals(await normalizePromptCacheKey("   "), undefined);
  assertEquals(await normalizePromptCacheKey("a".repeat(64)), "a".repeat(64));
  const longKey = "a".repeat(65);
  const normalized = await normalizePromptCacheKey(longKey);
  assertExists(normalized);
  assertEquals(normalized.length, 64);
  assertEquals(normalized, await normalizePromptCacheKey(longKey));
  assertEquals(normalized, /^[0-9a-f]{64}$/.test(normalized) ? normalized : "");
});

Deno.test("normalizePromptCacheKey: cache-disabled callers omit supplied keys", async () => {
  const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
  installFetchStub(responsesApiResponse("ok"));
  try {
    await provider.complete([{ role: "user", content: "outline" }], 100, "gpt-6-luna", {
      cacheMode: "none",
      promptCacheKey: "should-not-be-sent",
    });
    assertExists(lastRequest);
    assertEquals(lastRequest.body.prompt_cache_key, undefined);
    assertEquals(lastRequest.body.prompt_cache_options, undefined);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: serialized Responses request never sends a cache key over 64 characters", async () => {
  installFetchStub(responsesApiResponse("ok"));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
    await provider.complete(
      [{ role: "user", content: "outline" }],
      100,
      "gpt-6-luna",
      { cacheMode: "implicit", promptCacheKey: `project:${"x".repeat(200)}` },
    );
    assertExists(lastRequest);
    assertEquals((lastRequest.body.prompt_cache_key as string).length, 64);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("OpenAIProvider: serialized cache-key boundary is enforced for both supported endpoints", async () => {
  for (const responseFormat of [undefined, { type: "json_schema", json_schema: { name: "fixture", strict: true, schema: { type: "object", additionalProperties: false, required: [], properties: {} } } }]) {
    for (const key of ["x".repeat(63), "x".repeat(64), "x".repeat(65), "x".repeat(158), "κ".repeat(80)]) {
      installFetchStub(responsesApiResponse("ok"));
      try {
        const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
        await provider.complete([{ role: "user", content: "outline" }], 100, "gpt-6-luna", {
          cacheMode: "implicit", promptCacheKey: key, responseFormat,
        });
        assertExists(lastRequest);
        const transmitted = lastRequest.body.prompt_cache_key as string;
        assertEquals(transmitted.length <= 64, true);
        if (key.length <= 64) assertEquals(transmitted, key);
        else assertEquals(/^[0-9a-f]{64}$/.test(transmitted), true);
      } finally {
        uninstallFetchStub();
      }
    }
  }
});

Deno.test("extractOpenAIErrorDetails: preserves parameter, request ID and endpoint", () => {
  const details = extractOpenAIErrorDetails(
    400,
    JSON.stringify({ error: { code: "string_above_max_length", message: "too long", param: "prompt_cache_key" } }),
    new Headers({ "x-request-id": "req_test_123" }),
    "responses",
  );
  assertEquals(details.param, "prompt_cache_key");
  assertEquals(details.requestID, "req_test_123");
  assertEquals(details.endpoint, "responses");
});

// =============================================================================
// ProviderError / ProviderBillingUnavailableError contract
// =============================================================================

Deno.test("ProviderError: carries stable errorCode + upstream + retryable flag", () => {
  const err = new ProviderError(
    "OpenAI error (status=429, code=credit_balance_exhausted, message=...)",
    "provider_billing_unavailable",
    false,
    { code: "credit_balance_exhausted", message: "no credits", status: 429 },
  );
  assertEquals(err.errorCode, "provider_billing_unavailable");
  assertEquals(err.retryable, false);
  assertEquals(err.upstream?.code, "credit_balance_exhausted");
  assertEquals(err.upstream?.status, 429);
  assertEquals(err.name, "ProviderError");
});

Deno.test("ProviderBillingUnavailableError: is a ProviderError with stable code + upstream", () => {
  const err = new ProviderBillingUnavailableError({
    code: "credit_balance_exhausted",
    message: "no credits remaining",
    status: 429,
  });
  assertEquals(err instanceof ProviderError, true);
  assertEquals(err instanceof ProviderBillingUnavailableError, true);
  assertEquals(err.errorCode, "provider_billing_unavailable");
  assertEquals(err.retryable, false);
  assertEquals(err.upstream?.code, "credit_balance_exhausted");
  assertEquals(err.upstream?.status, 429);
  assertEquals(err.name, "ProviderBillingUnavailableError");
  assertStringIncludes(err.message, "billing unavailable");
});

Deno.test("ProviderBillingUnavailableError: default upstream.code propagates into message", () => {
  const err = new ProviderBillingUnavailableError({
    code: "credit_balance_exhausted",
  });
  assertStringIncludes(err.message, "credit_balance_exhausted");
});

// =============================================================================
// Provider-level mocked-fetch tests (Kevin 2026-09-21 #3):
//   Mocked OpenAI 429 credit_balance_exhausted response MUST surface as
//   ProviderBillingUnavailableError with retryable=false and upstream.code
//   populated from the OpenAI error.code field.
// =============================================================================

Deno.test("OpenAIProvider: Responses API 429 credit_balance_exhausted → ProviderBillingUnavailableError(retryable=false, upstream.code=credit_balance_exhausted)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(
        JSON.stringify({
          error: {
            code: "credit_balance_exhausted",
            message: "You have no credits remaining on this account.",
            type: "insufficient_quota",
            param: null,
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-5.6-luna",
      PROVIDER_TIMEOUT_MS,
    );
    let caught: unknown;
    try {
      await provider.complete(
        [{ role: "user", content: "hi" }],
        100,
        "gpt-5.6-luna",
      );
    } catch (e) {
      caught = e;
    }
    assertExists(caught);
    assertEquals(caught instanceof ProviderBillingUnavailableError, true);
    assertEquals(
      (caught as ProviderBillingUnavailableError).errorCode,
      "provider_billing_unavailable",
    );
    assertEquals((caught as ProviderBillingUnavailableError).retryable, false);
    assertEquals(
      (caught as ProviderBillingUnavailableError).upstream?.code,
      "credit_balance_exhausted",
    );
    assertEquals(
      (caught as ProviderBillingUnavailableError).upstream?.status,
      429,
    );
    assertStringIncludes(
      (caught as ProviderBillingUnavailableError).message,
      "credit_balance_exhausted",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("OpenAIProvider: chat/completions 429 credit_balance_exhausted → ProviderBillingUnavailableError(retryable=false)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(
        JSON.stringify({
          error: {
            code: "credit_balance_exhausted",
            message: "no credits",
            type: "insufficient_quota",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-4o-mini",
      PROVIDER_TIMEOUT_MS,
    );
    let caught: unknown;
    try {
      await provider.complete(
        [{ role: "user", content: "hi" }],
        100,
        "gpt-4o-mini",
        {
          responseFormat: { type: "json_schema" },
          responseFormatTarget: "chat",
        },
      );
    } catch (e) {
      caught = e;
    }
    assertExists(caught);
    assertEquals(caught instanceof ProviderBillingUnavailableError, true);
    assertEquals(
      (caught as ProviderBillingUnavailableError).errorCode,
      "provider_billing_unavailable",
    );
    assertEquals((caught as ProviderBillingUnavailableError).retryable, false);
    assertEquals(
      (caught as ProviderBillingUnavailableError).upstream?.code,
      "credit_balance_exhausted",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("OpenAIProvider: 429 without upstream code still produces ProviderError (NOT provider_billing_unavailable)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response("rate limited", { status: 429 }),
    );
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider(
      "test-key",
      "gpt-4o-mini",
      PROVIDER_TIMEOUT_MS,
    );
    let caught: unknown;
    try {
      await provider.complete(
        [{ role: "user", content: "hi" }],
        100,
        "gpt-4o-mini",
      );
    } catch (e) {
      caught = e;
    }
    assertExists(caught);
    // Must NOT be ProviderBillingUnavailableError (no upstream code).
    assertEquals(caught instanceof ProviderBillingUnavailableError, false);
    assertEquals(caught instanceof ProviderError, true);
    assertEquals((caught as ProviderError).errorCode, "provider_rate_limited");
    // Retry is NOT the provider's job — the upstream catch chain
    // (run-outline RetryableGenerationError) handles the delayed retry.
    // The provider just throws; retryable=false is the correct contract.
    assertEquals((caught as ProviderError).retryable, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =============================================================================
// Canonical predicates (isProviderBillingUnavailable / getProviderBillingUnavailableUpstream)
// must NOT classify by parsing messages — only stable-code surfaces.
// =============================================================================

Deno.test("isProviderBillingUnavailable: detects ProviderBillingUnavailableError instance", () => {
  assertEquals(
    isProviderBillingUnavailable(
      new ProviderBillingUnavailableError({
        code: "credit_balance_exhausted",
        status: 429,
      }),
    ),
    true,
  );
});

Deno.test("isProviderBillingUnavailable: detects ProviderError with errorCode", () => {
  assertEquals(
    isProviderBillingUnavailable(
      new ProviderError("...", "provider_billing_unavailable", false),
    ),
    true,
  );
});

Deno.test("isProviderBillingUnavailable: detects SectionEmbeddingError-shaped object", () => {
  assertEquals(
    isProviderBillingUnavailable({ code: "provider_billing_unavailable" }),
    true,
  );
});

Deno.test("isProviderBillingUnavailable: does NOT match plain string containing 'billing'", () => {
  // MUST NOT classify by parsing human-readable messages.
  assertEquals(
    isProviderBillingUnavailable("provider billing unavailable error"),
    false,
  );
  assertEquals(
    isProviderBillingUnavailable({ message: "credit_balance_exhausted" }),
    false,
  );
});

Deno.test("isProviderBillingUnavailable: returns false for other ProviderError codes", () => {
  assertEquals(
    isProviderBillingUnavailable(
      new ProviderError("...", "provider_rate_limited", true),
    ),
    false,
  );
  assertEquals(
    isProviderBillingUnavailable(
      new ProviderError("...", "provider_overloaded", true),
    ),
    false,
  );
});

Deno.test("isProviderBillingUnavailable: returns false for null/undefined", () => {
  assertEquals(isProviderBillingUnavailable(null), false);
  assertEquals(isProviderBillingUnavailable(undefined), false);
});

Deno.test("getProviderBillingUnavailableUpstream: returns upstream from dedicated subclass", () => {
  const upstream = {
    code: "credit_balance_exhausted",
    message: "no credits",
    status: 429,
  };
  assertEquals(
    getProviderBillingUnavailableUpstream(
      new ProviderBillingUnavailableError(upstream),
    ),
    upstream,
  );
});

Deno.test("getProviderBillingUnavailableUpstream: preserves SectionEmbeddingError upstream metadata", () => {
  const upstream = getProviderBillingUnavailableUpstream({
    code: "provider_billing_unavailable",
    upstream: {
      code: "credit_balance_exhausted",
      message: "trusted upstream message",
      status: 429,
    },
  });
  assertEquals(upstream, {
    code: "credit_balance_exhausted",
    message: "trusted upstream message",
    status: 429,
  });
});

Deno.test("getProviderBillingUnavailableUpstream: returns undefined for unrelated errors", () => {
  assertEquals(
    getProviderBillingUnavailableUpstream(
      new ProviderError("...", "provider_rate_limited", true),
    ),
    undefined,
  );
  assertEquals(getProviderBillingUnavailableUpstream(null), undefined);
});

Deno.test("OpenAIProvider: Responses body stall stays under the deadline and becomes provider_timeout", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("deadline", "AbortError"));
        }, { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider("test-key", "gpt-5.6-luna", 10);
    let caught: unknown;
    try {
      await provider.complete([{ role: "user", content: "stall" }], 100, "gpt-5.6-luna");
    } catch (error) {
      caught = error;
    }
    assertExists(caught);
    assertEquals((caught as { errorCode?: string }).errorCode, "provider_timeout");
  } finally {
    globalThis.fetch = originalFetch as typeof fetch;
  }
});

Deno.test("OpenAIProvider: chat/completions body stall stays under the deadline and becomes provider_timeout", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("deadline", "AbortError"));
        }, { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider("test-key", "gpt-4o-mini", 10);
    let caught: unknown;
    try {
      await provider.complete(
        [{ role: "user", content: "stall" }],
        100,
        "gpt-4o-mini",
        { responseFormat: { type: "json_schema" }, responseFormatTarget: "chat" },
      );
    } catch (error) {
      caught = error;
    }
    assertExists(caught);
    assertEquals((caught as { errorCode?: string }).errorCode, "provider_timeout");
  } finally {
    globalThis.fetch = originalFetch as typeof fetch;
  }
});

Deno.test("OpenAIProvider: no response before deadline becomes provider_timeout", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined;
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        reject(new DOMException("deadline", "AbortError"));
      }, { once: true });
    });
  }) as typeof fetch;
  try {
    const provider = new OpenAIProvider("test-key", "gpt-5.6-luna", 10);
    let caught: unknown;
    try {
      await provider.complete([{ role: "user", content: "no response" }], 100, "gpt-5.6-luna");
    } catch (error) {
      caught = error;
    }
    assertExists(caught);
    assertEquals((caught as { errorCode?: string }).errorCode, "provider_timeout");
  } finally {
    globalThis.fetch = originalFetch as typeof fetch;
  }
});

Deno.test("OpenAIProvider: selected Luna reasoning effort reaches plain-text Responses request", async () => {
  installFetchStub(responsesApiResponse("ok"));
  try {
    const provider = new OpenAIProvider("test-key", "gpt-6-luna", PROVIDER_TIMEOUT_MS);
    for (const effort of ["low", "medium", "high"] as const) {
      await provider.complete([{ role: "user", content: "outline" }], 16000, "gpt-6-luna", {
        serviceTier: "fast", enforceOutputLimit: true, reasoningEffort: effort,
      });
      assertExists(lastRequest);
      assertStringIncludes(lastRequest.url, "/v1/responses");
      assertEquals(lastRequest.body.reasoning, { effort });
      assertEquals(lastRequest.body.reasoning_effort, undefined);
      assertEquals(lastRequest.body.max_output_tokens, 16000);
      assertEquals(lastRequest.body.service_tier, "fast");
    }
    await provider.complete([{ role: "user", content: "outline" }], 16000, "gpt-6-luna");
    assertEquals(lastRequest?.body.reasoning, undefined);
    await provider.complete([{ role: "user", content: "outline" }], 16000, "gpt-4o-mini", { reasoningEffort: "high" });
    assertEquals(lastRequest?.body.reasoning, undefined);
  } finally {
    uninstallFetchStub();
  }
});

Deno.test("GPT-6.2 Sol and Astra send exact model identity and selected reasoning in plain-text Responses", async () => {
  installFetchStub(responsesApiResponse("ok"));
  try {
    for (const model of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
      const provider = new OpenAIProvider("test-key", model, PROVIDER_TIMEOUT_MS);
      for (const effort of ["low", "medium", "high"] as const) {
        await provider.complete([{ role: "user", content: "outline" }], 32000, model, {
          enforceOutputLimit: true, reasoningEffort: effort,
        });
        assertExists(lastRequest);
        assertStringIncludes(lastRequest.url, "/v1/responses");
        assertEquals(lastRequest.body.model, model);
        assertEquals(lastRequest.body.reasoning, { effort });
        assertEquals(lastRequest.body.reasoning_effort, undefined);
        assertEquals(lastRequest.body.max_output_tokens, 32000);
      }
    }
  } finally { uninstallFetchStub(); }
});
