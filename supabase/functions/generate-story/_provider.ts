// =============================================================================
// _provider.ts — Mockable OpenAI provider wrapper for generate-story
//
// Isolates all OpenAI API calls behind a single interface so tests can
// inject a mock without hitting the live API.
//
// Error contract:
//   Provider failures throw `ProviderError` with a stable `errorCode` field.
//   The handler maps these codes to app-facing error codes in the response.
//
// Timeout:
//   OpenAIProvider enforces PROVIDER_TIMEOUT_MS via AbortController.
//   If the provider does not respond in time, ProviderError("provider_timeout")
//   is thrown and credits are NOT charged.
// =============================================================================

/** Milliseconds before an OpenAI request is aborted with provider_timeout. */
export const PROVIDER_TIMEOUT_MS = 150_000;

// ---------------------------------------------------------------------------
// Stable provider error codes
// ---------------------------------------------------------------------------

export type ProviderErrorCode =
  | "provider_timeout"
  | "provider_insufficient_quota"
  | "provider_rate_limited"
  | "provider_overloaded"
  | "provider_rejected"
  | "invalid_request"
  | "provider_request_invalid"
  | "provider_authentication_failed"
  | "model_unavailable"
  | "provider_billing_unavailable"
  | "unknown";

/**
 * Thrown by LLMProvider implementations when the upstream call fails.
 * Always carries a stable `errorCode` for consistent app-facing responses.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly errorCode: ProviderErrorCode,
    /** Whether a single retry is safe for this error type. */
    public readonly retryable: boolean = false,
    /**
     * Optional upstream OpenAI error details. Used by alert tooling to
     * surface the upstream code + sanitized message in operator emails
     * without re-parsing the formatted error message. Not exposed to
     * end users — kept on the trusted-server side only.
     */
    public readonly upstream?: {
      code?: string;
      message?: string;
      status?: number;
      param?: string;
      requestID?: string;
      endpoint?: string;
    },
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Non-retryable provider billing failure. Subclass of ProviderError so the
 * existing catch chain that switches on err.errorCode keeps working; the
 * concrete subclass exists so call sites that need to take a terminal
 * action (stop the chapter run, refund credits, fire an operator alert)
 * can pattern-match by `instanceof ProviderBillingUnavailableError`.
 *
 * The upstream `{ code, message, status }` is preserved on the parent
 * ProviderError.upstream field; alert tooling reads it from there.
 */
export class ProviderBillingUnavailableError extends ProviderError {
  constructor(
    upstream: { code?: string; message?: string; status?: number; param?: string; requestID?: string; endpoint?: string },
    message?: string,
  ) {
    const upstreamCode = upstream?.code ? String(upstream.code) : undefined;
    const summary = message ??
      `OpenAI reports upstream billing unavailable${
        upstreamCode ? ` (upstream=${upstreamCode})` : ""
      }`;
    super(
      summary,
      "provider_billing_unavailable",
      false,
      upstream,
    );
    this.name = "ProviderBillingUnavailableError";
  }
}

/**
 * Canonical predicate: does this error represent a provider_billing_unavailable
 * condition? Recognizes the dedicated subclass, the stable `errorCode` on any
 * ProviderError, and other internal surfaces that carry a `code` field
 * (e.g. SectionEmbeddingError from the embed-section / memory path).
 *
 * MUST NOT classify by parsing arbitrary human-readable messages. The
 * upstream code (e.g. `credit_balance_exhausted`) may change wording across
 * OpenAI releases; the internal stable code `provider_billing_unavailable`
 * is the only contract that catches every variant.
 */
export function isProviderBillingUnavailable(error: unknown): boolean {
  if (error instanceof ProviderBillingUnavailableError) return true;
  if (error instanceof ProviderError) {
    return error.errorCode === "provider_billing_unavailable";
  }
  if (typeof error === "object" && error !== null) {
    const obj = error as { errorCode?: unknown; code?: unknown };
    if (obj.errorCode === "provider_billing_unavailable") return true;
    if (obj.code === "provider_billing_unavailable") return true;
  }
  return false;
}

/**
 * Extract the upstream OpenAI error details from a provider_billing_unavailable
 * signal, if the error carries them. Returns undefined for other errors or
 * for normalized SectionEmbeddingError surfaces that don't preserve the
 * upstream payload.
 */
export function getProviderBillingUnavailableUpstream(
  error: unknown,
): { code?: string; message?: string; status?: number; param?: string; requestID?: string; endpoint?: string } | undefined {
  const clean = (upstream: ProviderError["upstream"] | undefined) => {
    if (!upstream) return undefined;
    return Object.fromEntries(
      Object.entries(upstream).filter(([, value]) => value !== undefined),
    ) as NonNullable<ProviderError["upstream"]>;
  };
  if (error instanceof ProviderBillingUnavailableError) return clean(error.upstream);
  if (
    error instanceof ProviderError &&
    error.errorCode === "provider_billing_unavailable"
  ) return clean(error.upstream);
  if (typeof error === "object" && error !== null) {
    const value = error as {
      code?: unknown;
      errorCode?: unknown;
      upstream?: unknown;
    };
    if (
      value.code !== "provider_billing_unavailable" &&
      value.errorCode !== "provider_billing_unavailable"
    ) return undefined;
    if (typeof value.upstream !== "object" || value.upstream === null) {
      return undefined;
    }
    const upstream = value.upstream as Record<string, unknown>;
    return clean({
      code: typeof upstream.code === "string" ? upstream.code : undefined,
      message: typeof upstream.message === "string"
        ? upstream.message
        : undefined,
      status: typeof upstream.status === "number" ? upstream.status : undefined,
      param: typeof upstream.param === "string" ? upstream.param : undefined,
      requestID: typeof upstream.requestID === "string" ? upstream.requestID : undefined,
      endpoint: typeof upstream.endpoint === "string" ? upstream.endpoint : undefined,
    });
  }
  return undefined;
}

/**
 * Maps an OpenAI HTTP status code to a stable ProviderErrorCode.
 * Exported for unit testing.
 */
export function classifyOpenAIStatus(
  status: number,
  openAIErrorCode?: string,
): ProviderErrorCode {
  if (status === 429) {
    // OpenAI emits distinct stable codes inside the same HTTP 429 envelope.
    // Each maps to its own internal classification so the catch chain can
    // make independent retry / alerting decisions. credit_balance_exhausted
    // is non-retryable: the operator account must top up before any future
    // generation can succeed. insufficient_quota is its sibling (also
    // non-retryable, but historically surfaced as a distinct customer-visible
    // message). Anything else on 429 is a transient rate limit and stays
    // retryable.
    if (openAIErrorCode === "credit_balance_exhausted" ||
      openAIErrorCode === "organization_spend_limit_exceeded") {
      return "provider_billing_unavailable";
    }
    if (openAIErrorCode === "insufficient_quota") {
      return "provider_insufficient_quota";
    }
    return "provider_rate_limited";
  }
  if (status === 401 || status === 403) return "provider_rejected";
  if (status === 400 || status === 422) return "invalid_request";
  if (status >= 500) return "provider_overloaded";
  return "unknown";
}

interface OpenAIErrorDetails {
  status: number;
  code?: string;
  message: string;
  param?: string;
  requestID?: string;
  endpoint?: string;
}

export function extractOpenAIErrorDetails(
  status: number,
  responseText: string,
  headers?: Headers,
  endpoint?: string,
): OpenAIErrorDetails {
  let code: string | undefined;
  let message = responseText.trim() || "Unknown OpenAI error";
  let param: string | undefined;

  try {
    const parsed = JSON.parse(responseText) as {
      error?: {
        code?: unknown;
        message?: unknown;
        param?: unknown;
        type?: unknown;
      };
    };
    const error = parsed?.error;
    if (error) {
      if (typeof error.code === "string" && error.code.length > 0) {
        code = error.code;
      } else if (typeof error.type === "string" && error.type.length > 0) {
        code = error.type;
      }

      if (typeof error.message === "string" && error.message.length > 0) {
        message = error.message;
      }

      if (typeof error.param === "string" && error.param.length > 0) {
        param = error.param;
      }
    }
  } catch {
    // Non-JSON responses keep the raw text fallback.
  }

  return {
    status,
    code,
    message,
    param,
    requestID: headers?.get("x-request-id") ?? undefined,
    endpoint,
  };
}

export function formatOpenAIError(details: OpenAIErrorDetails): string {
  const parts = [
    `status=${details.status}`,
    `code=${details.code ?? "unknown"}`,
    `message=${details.message}`,
  ];
  if (details.param) {
    parts.push(`param=${details.param}`);
  }
  return `OpenAI error (${parts.join(", ")})`;
}

/** OpenAI accepts at most 64 characters for prompt_cache_key. Normalize at
 * the provider boundary so every caller, including older features, sends a
 * valid deterministic key. */
export async function normalizePromptCacheKey(
  key: string | undefined,
): Promise<string | undefined> {
  const trimmed = key?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 64) return trimmed;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(trimmed),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function normalizeProviderOptions(
  options?: LLMProviderOptions,
): Promise<LLMProviderOptions | undefined> {
  if (!options) return undefined;
  if (options.cacheMode !== "none" && !options.promptCacheKey) return options;
  const cacheDisabled = options.cacheMode === "none";
  const normalized: LLMProviderOptions = {
    ...options,
    ...(cacheDisabled ? { cacheMode: "none" as const } : {}),
  };
  const promptCacheKey = cacheDisabled
    ? undefined
    : await normalizePromptCacheKey(options.promptCacheKey);
  if (promptCacheKey) normalized.promptCacheKey = promptCacheKey;
  else delete normalized.promptCacheKey;
  return normalized;
}

export function extractResponseText(json: Record<string, unknown>): string {
  if (typeof json?.output_text === "string") return json.output_text;

  const parts: string[] = [];
  const output = json.output as Array<Record<string, unknown>> | undefined;
  for (const item of output ?? []) {
    const contents = item.content as Array<Record<string, unknown>> | undefined;
    for (const content of contents ?? []) {
      if (
        content?.type === "output_text" &&
        typeof content?.text === "string"
      ) {
        parts.push(content.text);
      }
    }
  }
  return parts.join("");
}

function isTokenLimitIncompleteReason(reason: string): boolean {
  const normalized = reason.toLowerCase();
  return normalized === "max_output_tokens" ||
    normalized === "max_completion_tokens" ||
    normalized === "output_token_limit" ||
    normalized === "token_limit" ||
    (normalized.includes("token") &&
      (normalized.includes("max") || normalized.includes("limit")));
}

/** Normalize only authoritative successful provider completion states.
 * Missing completion metadata is malformed/ambiguous and fails closed. The
 * Responses parser converts its documented `status: completed` shape to the
 * explicit `completed` marker before this predicate is called. */
export function isCompleteProviderResponse(finishReason?: string): boolean {
  if (!finishReason) return false;
  const normalized = finishReason.trim().toLowerCase();
  if (["completed", "complete", "stop"].includes(normalized)) return true;
  if (isTokenLimitIncompleteReason(normalized)) return false;
  return false;
}

export function extractResponsesFinishReason(
  json: Record<string, unknown>,
): string | undefined {
  const status = typeof json?.status === "string"
    ? json.status.trim().toLowerCase()
    : undefined;
  if (status === "completed") return "completed";
  if (json?.status === "incomplete") {
    const incomplete = json.incomplete_details as
      | Record<string, unknown>
      | undefined;
    const reason = incomplete?.reason;
    if (
      typeof reason === "string" &&
      isTokenLimitIncompleteReason(reason)
    ) {
      return "length";
    }
  }

  return status && status.length > 0
    ? status
    : undefined;
}

// ---------------------------------------------------------------------------
// LLM interface types
// ---------------------------------------------------------------------------

/**
 * PR-372: a single content block inside an LLMMessage — used for OpenAI
 * explicit cache breakpoint markers (GPT-5.6+ Responses API only). Adding
 * `prompt_cache_breakpoint: { mode: "explicit" }` to a block marks the END
 * of a stable prefix that OpenAI should cache. Content after the last
 * selected breakpoint is processed at uncached rates without a cache-write
 * charge.
 *
 * Do NOT add Anthropic-style `cache_control: { type: "ephemeral" }`
 * markers — OpenAI uses different field names. See PR-372 plan doc.
 */
export interface LLMContentBlock {
  /** OpenAI content block type. "input_text" for Responses API,
   *  "text" for Chat Completions API. The Responses API rejects "text"
   *  and the Chat Completions API rejects "input_text". */
  type: "input_text" | "text";
  text: string;
  /** PR-372: explicit cache breakpoint marker. Only valid in
   *  `options.cacheMode === "explicit"`. */
  prompt_cache_breakpoint?: { mode: "explicit" };
}

/** String for legacy callers; array of content blocks for explicit cache
 *  breakpoint support. */
export type LLMContent = string | LLMContentBlock[];

export interface LLMMessage {
  /** PR-372: added "developer" role (OpenAI Responses API stable content
   *  per the GPT-5.6+ prompt caching docs). */
  role: "system" | "developer" | "user" | "assistant";
  /** String for legacy callers; array of content blocks for explicit
   *  cache breakpoint support. */
  content: LLMContent;
}

export interface LLMResponse {
  content: string;
  modelName: string;
  finishReason?: string;
  inputTokens?: number;
  /** Cached input tokens (from OpenAI response.usage.prompt_tokens_details.cached_tokens). */
  cachedInputTokens?: number;
  /** PR-372: cache-write input tokens (from
   *  OpenAI response.usage.input_tokens_details.cache_write_tokens).
   *  Some providers / older model versions don't report this; undefined
   *  when absent. Used by the corrected provider COGS formula:
   *  `ordinaryUncached = max(0, totalInput - cached - cacheWrite)`. */
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** The actual processing tier returned by the provider. */
  serviceTier?: string;
  /** Additional tool / function-call cost in USD. 0 for most chat models. */
  toolCostUsd?: number;
  /** Provider-reported reasoning tokens, when separately exposed. */
  reasoningTokens?: number;
  /** Provider-reported cost, when available for reconciliation. */
  providerCostUsd?: number;
  /** Original provider cost unit, retained for internal reconciliation. */
  providerCostTicks?: number;
}

/**
 * Provider-specific knobs. Coherence-check sets `responseFormat` to enable
 * Structured Outputs via the chat/completions endpoint. Generate-story leaves
 * it unset and uses the Responses API path. `temperature` is forwarded to
 * chat/completions when set; ignored by the Responses API (it controls its
 * own sampling).
 *
 * PR-372 additions: `cacheMode` + `promptCacheKey` enable OpenAI prompt
 * caching per the GPT-5.6+ cache boundary spec.
 *  - `cacheMode === "none"`     → no cache fields sent
 *  - `cacheMode === "implicit"` → sends `prompt_cache_key` only (automatic
 *                                 prefix matching). Default for most OpenAI
 *                                 models; safe fallback when the model
 *                                 doesn't support explicit mode.
 *  - `cacheMode === "explicit"` → adds top-level
 *                                 `prompt_cache_options: { mode: "explicit" }`
 *                                 plus `prompt_cache_breakpoint: { mode: "explicit" }`
 *                                 on the last stable content block.
 *                                 Responses API only; chat/completions
 *                                 downgrades to implicit (prompt_cache_key).
 *                                 Do NOT enable on models that don't
 *                                 support it (per PR-372 Kevin correction #2).
 */
export interface LLMProviderOptions {
  /** OpenAI Structured Outputs schema in Chat/Responses-compatible shape. */
  responseFormat?: unknown;
  /** Which OpenAI API should receive responseFormat. Defaults to chat. */
  responseFormatTarget?: "chat" | "responses";
  /** Sampling temperature (0-2). Only forwarded by the chat/completions path. */
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  /** Provider service tier requested for this call. */
  serviceTier?: "default" | "fast";
  /** PR-372: cache capability for this request. */
  cacheMode?: "none" | "implicit" | "explicit";
  /** PR-372: stable cache key for grouping related requests. Generate-story
   *  sets this to `cath:proj:${projectId}:v1` so cache entries are reachable
   *  across Nth-of-project generations within the cache TTL window. */
  promptCacheKey?: string;
  /** Omit the provider output ceiling for stages that require unbounded JSON. */
  omitOutputLimit?: boolean;
  /** Opt-in explicit output budget even for Fast service tier. */
  enforceOutputLimit?: boolean;
}

/**
 * Return whether the OpenAI Chat Completions request may carry temperature.
 *
 * GPT-5.4 mini is the verified GPT-5 exception: both its catalog ID and the
 * dated provider model used in production accept the historical 0.7 setting.
 * GPT-5/6 reasoning models keep their API default, while older non-reasoning
 * models retain the existing temperature behavior.
 */
export function supportsCustomTemperature(model: {
  provider?: string;
  provider_model?: string;
} | string): boolean {
  const provider = typeof model === "string" ? "openai" : model.provider;
  const providerModel = (typeof model === "string" ? model : (model.provider_model ?? ""))
    .trim()
    .toLowerCase();
  if (provider !== "openai") return false;
  if (/^gpt-5\.4-mini(?:-|$)/.test(providerModel)) return true;
  return !/^gpt-(?:5|6)(?:[.-]|$)/.test(providerModel);
}

/**
 * Resolve the model-specific reasoning override for the GPT-6 family.
 * GPT-6 Luna, GPT-6.1 Sol, and GPT-6 Astra support Chat Completions
 * `reasoning_effort` values low, medium, and high; other models receive no
 * reasoning_effort field at all.
 */
export type ReasoningEffort = "low" | "medium" | "high";

export function reasoningEffortForModel(
  model: string,
  requested?: ReasoningEffort,
): ReasoningEffort | undefined {
  const normalizedModel = model.trim().toLowerCase();
  if (!new Set(["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra"]).has(normalizedModel)) return undefined;
  return requested ?? "low";
}

export interface ProviderRequestCapabilities {
  endpoint: "responses" | "chat_completions";
  structuredOutput: boolean;
  serviceTier?: "default" | "fast";
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  sendsCompletionLimit: boolean;
}

/** One authoritative, inspectable description of the outbound request shape. */
export function resolveProviderRequestCapabilities(
  model: string,
  maxTokens: number,
  options?: LLMProviderOptions,
): ProviderRequestCapabilities {
  const endpoint = options?.responseFormat && options.responseFormatTarget !== "responses"
    ? "chat_completions"
    : "responses";
  return {
    endpoint,
    structuredOutput: Boolean(options?.responseFormat),
    serviceTier: options?.serviceTier,
    reasoningEffort: reasoningEffortForModel(model, options?.reasoningEffort),
    temperature: endpoint === "chat_completions" &&
        typeof options?.temperature === "number" &&
        supportsCustomTemperature(model)
      ? options.temperature
      : undefined,
    sendsCompletionLimit: !options?.omitOutputLimit && (options?.serviceTier !== "fast" || options?.enforceOutputLimit === true) && maxTokens > 0,
  };
}

export interface LLMProvider {
  complete(
    messages: LLMMessage[],
    maxTokens: number,
    providerModel?: string,
    options?: LLMProviderOptions,
  ): Promise<LLMResponse>;
}

export interface ProviderFactoryOptions {
  openaiKey?: string;
  xaiKey?: string;
  timeoutMs?: number;
}

/** Resolve a provider from the authoritative server catalog provider field. */
export function buildProviderForModel(
  model: { provider: string; provider_model: string },
  options: ProviderFactoryOptions = {},
): LLMProvider {
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  if (model.provider === "openai") {
    const key = options.openaiKey ?? Deno.env.get("OPENAI_API_KEY");
    if (!key) throw new ProviderError("OPENAI_API_KEY is not set", "provider_authentication_failed");
    return new OpenAIProvider(key, model.provider_model, timeoutMs);
  }
  if (model.provider === "xai") {
    const key = options.xaiKey ?? Deno.env.get("XAI_API_KEY");
    if (!key) throw new ProviderError("XAI_API_KEY is not set", "provider_authentication_failed");
    return new XAIProvider(key, model.provider_model, timeoutMs);
  }
  throw new ProviderError(`Unsupported provider: ${model.provider}`, "invalid_request");
}

// ---------------------------------------------------------------------------
// OpenAI implementation
// ---------------------------------------------------------------------------

export class OpenAIProvider implements LLMProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(
    apiKey: string,
    model: string,
    timeoutMs: number = PROVIDER_TIMEOUT_MS,
  ) {
    this.apiKey = apiKey;
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  async complete(
    messages: LLMMessage[],
    maxTokens: number,
    providerModel?: string,
    options?: LLMProviderOptions,
  ): Promise<LLMResponse> {
    const resolvedModel = providerModel ?? this.model;
    const effectiveOptions = await normalizeProviderOptions(options);
    // Coherence-check retains its Chat Completions contract. Generate-story
    // explicitly targets Responses so structured output does not disable the
    // stable/volatile prompt cache boundary.
    const capabilities = resolveProviderRequestCapabilities(resolvedModel, maxTokens, effectiveOptions);
    if (capabilities.endpoint === "chat_completions") {
      return await this.callChatCompletions(
        messages,
        maxTokens,
        resolvedModel,
        effectiveOptions!,
      );
    }
    return await this.callResponses(
      messages,
      maxTokens,
      resolvedModel,
      effectiveOptions,
    );
  }

  /**
   * PR-372: build the Responses API request body. Adds `prompt_cache_key`
   * and (in explicit mode) `prompt_cache_options: { mode: "explicit" }`
   * per the OpenAI GPT-5.6+ cache boundary spec. Content-block-level
   * `prompt_cache_breakpoint: { mode: "explicit" }` markers are added by
   * the caller (buildPrompt / index.ts) on the LAST stable content block
   * and pass through unchanged.
   */
  private buildResponsesBody(
    resolvedModel: string,
    messages: LLMMessage[],
    maxTokens: number,
    options?: LLMProviderOptions,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: resolvedModel,
      input: messages,
      store: false,
    };
    // GPT-6 Luna Fast has no application-imposed completion cap. Other
    // callers retain their explicit budget for billing and safety.
    if ((options?.serviceTier !== "fast" || options?.enforceOutputLimit) && !options?.omitOutputLimit) {
      body.max_output_tokens = maxTokens;
    }
    if (options?.responseFormat) {
      const format = options.responseFormat as {
        type?: string;
        json_schema?: {
          name?: string;
          strict?: boolean;
          schema?: unknown;
        };
      };
      const jsonSchema = format.json_schema;
      body.text = {
        format: jsonSchema
          ? {
            type: "json_schema",
            name: jsonSchema.name,
            strict: jsonSchema.strict,
            schema: jsonSchema.schema,
          }
          : options.responseFormat,
      };
    }
    // Responses uses the nested reasoning object, not Chat Completions'
    // reasoning_effort field. Preserve default behavior for callers that
    // did not explicitly select an effort or whose model is unsupported.
    if (options?.reasoningEffort) {
      const effort = reasoningEffortForModel(resolvedModel, options.reasoningEffort);
      if (effort) body.reasoning = { effort };
    }
    body.service_tier = options?.serviceTier ?? "default";
    if (options?.promptCacheKey) {
      body.prompt_cache_key = options.promptCacheKey;
    }
    if (options?.cacheMode === "explicit") {
      // Top-level explicit-mode flag (OpenAI GPT-5.6+ Responses API).
      body.prompt_cache_options = { mode: "explicit" };
    }
    // "implicit" cacheMode sends prompt_cache_key only (no top-level
    // prompt_cache_options), which is OpenAI's automatic prefix matching
    // behavior. We deliberately do NOT send any cache field when
    // cacheMode === "none".
    return body;
  }

  private async callResponses(
    messages: LLMMessage[],
    maxTokens: number,
    resolvedModel: string,
    options?: LLMProviderOptions,
  ): Promise<LLMResponse> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.timeoutMs,
    );

    let resp: Response;
    try {
      resp = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        // PR-372: cache fields are additive — when the caller does NOT
        // provide cacheMode / promptCacheKey, the request shape is
        // byte-identical to the pre-PR-372 generate-story path (no cache
        // fields sent). Preserves "no generation semantic changes" when
        // callers don't opt in.
        body: JSON.stringify(this.buildResponsesBody(
          resolvedModel,
          messages,
          maxTokens,
          options,
        )),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      // AbortError → timeout; everything else is a network-level failure.
      if (err instanceof Error && err.name === "AbortError") {
        throw new ProviderError(
          `OpenAI request timed out after ${this.timeoutMs}ms (model=${resolvedModel})`,
          "provider_timeout",
          false,
        );
      }
      throw new ProviderError(
        `OpenAI network error: ${
          err instanceof Error ? err.message : String(err)
        }`,
        "unknown",
        true,
      );
    }

    try {
      if (!resp.ok) {
        const text = await resp.text();
        const details = extractOpenAIErrorDetails(resp.status, text, resp.headers, "responses");
        const code = classifyOpenAIStatus(resp.status, details.code);
      const upstream = {
        code: details.code,
        message: details.message,
        status: resp.status,
        param: details.param,
        requestID: details.requestID,
        endpoint: details.endpoint,
      };
      // provider_billing_unavailable is NON-RETRYABLE. Construct the
      // dedicated subclass directly so the upstream catch chain can
      // pattern-match on instanceof AND so retryable=false is guaranteed
      // without relying on the prior (incorrect) `code === "provider_overloaded"
      // || code === "provider_billing_unavailable"` flag computation.
        if (code === "provider_billing_unavailable") {
          throw new ProviderBillingUnavailableError(upstream);
        }
        console.error("[generate-story] OpenAI request failed", details);
        throw new ProviderError(
          formatOpenAIError(details),
          code,
          // Only provider_overloaded is retryable. provider_billing_unavailable
          // is routed to the dedicated subclass above with retryable=false.
          code === "provider_overloaded",
          upstream,
        );
      }

      const json: Record<string, unknown> = await resp.json();
    const usage = json.usage as Record<string, unknown> | undefined;
    const inputTokenDetails = usage?.input_tokens_details as
      | Record<string, unknown>
      | undefined;
    return {
      content: extractResponseText(json),
      serviceTier: typeof json.service_tier === "string" ? json.service_tier : undefined,
      modelName: typeof json.model === "string" ? json.model : resolvedModel,
      finishReason: extractResponsesFinishReason(json),
      inputTokens: usage?.input_tokens as number | undefined,
      cachedInputTokens: inputTokenDetails?.cached_tokens as number | undefined,
      // PR-372: extract cache_write_tokens. Some providers / older model
      // versions don't report this; treat undefined as 0 in the runner via
      // Math.max(0, ...) when reading.
      cacheWriteInputTokens: inputTokenDetails?.cache_write_tokens as
        | number
        | undefined,
      outputTokens: usage?.output_tokens as number | undefined,
      totalTokens: usage?.total_tokens as number | undefined,
      toolCostUsd: 0,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new ProviderError(
          `OpenAI response timed out after ${this.timeoutMs}ms (model=${resolvedModel})`,
          "provider_timeout",
          false,
        );
      }
      throw new ProviderError(
        `OpenAI response error: ${err instanceof Error ? err.message : String(err)}`,
        "unknown",
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * chat/completions path used by coherence-check. Returns content from
   * `choices[0].message.content` and token counts from `usage`. Supports
   * Structured Outputs via `response_format` when supplied.
   */
  private async callChatCompletions(
    messages: LLMMessage[],
    maxTokens: number,
    resolvedModel: string,
    options: LLMProviderOptions,
  ): Promise<LLMResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // Generate-story normally uses the Responses API content-block shape
    // (`input_text`). Structured Outputs use chat/completions, whose content
    // blocks must be `text`. Normalize here so section generation can request
    // prose + scene memory without sending an invalid mixed API payload.
    const chatMessages = messages.map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? message.content.map((block) => ({ type: "text", text: block.text }))
        : message.content,
    }));
    const body: Record<string, unknown> = {
      model: resolvedModel,
      messages: chatMessages,
    };
    // GPT-6 Luna Fast owns its provider-side output ceiling. Do not send the
    // legacy GPT-5.4 application cap for that tier.
    if ((options.serviceTier !== "fast" || options.enforceOutputLimit) && !options.omitOutputLimit) {
      body.max_completion_tokens = maxTokens;
    }
    if (options.responseFormat) {
      body.response_format = options.responseFormat;
    }
    if (typeof options.temperature === "number" && supportsCustomTemperature(resolvedModel)) {
      body.temperature = options.temperature;
    }
    const reasoningEffort = reasoningEffortForModel(resolvedModel, options.reasoningEffort);
    if (reasoningEffort) {
      body.reasoning_effort = reasoningEffort;
    }
    body.service_tier = options.serviceTier ?? "default";
    // PR-372: chat/completions supports prompt_cache_key but NOT
    // prompt_cache_options / prompt_cache_breakpoint (those are Responses
    // API only). When the caller passes cacheMode === "explicit" through
    // chat/completions, we downgrade to implicit by sending prompt_cache_key
    // only. chat/completions callers should use cacheMode "implicit" or
    // "none" to match their actual capability.
    if (options.promptCacheKey) {
      body.prompt_cache_key = options.promptCacheKey;
    }

    let resp: Response;
    try {
      resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new ProviderError(
          `OpenAI chat/completions timed out after ${this.timeoutMs}ms (model=${resolvedModel})`,
          "provider_timeout",
          false,
        );
      }
      throw new ProviderError(
        `OpenAI chat/completions network error: ${
          err instanceof Error ? err.message : String(err)
        }`,
        "unknown",
        true,
      );
    }

    try {
      if (!resp.ok) {
        const text = await resp.text();
        const details = extractOpenAIErrorDetails(resp.status, text, resp.headers, "chat_completions");
        const code = classifyOpenAIStatus(resp.status, details.code);
      const upstream = {
        code: details.code,
        message: details.message,
        status: resp.status,
        param: details.param,
        requestID: details.requestID,
        endpoint: details.endpoint,
      };
      // provider_billing_unavailable is NON-RETRYABLE. Dedicated subclass
      // above; generic ProviderError only carries retryable=true for
      // provider_overloaded.
        if (code === "provider_billing_unavailable") {
          throw new ProviderBillingUnavailableError(upstream);
        }
        throw new ProviderError(
          formatOpenAIError(details),
          code,
          code === "provider_overloaded",
          upstream,
        );
      }

      const json: Record<string, unknown> = await resp.json();
    const choices = json.choices;
    const choice = Array.isArray(choices)
      ? choices[0] as Record<string, unknown> | undefined
      : undefined;
    const message = choice?.message as Record<string, unknown> | undefined;
    const rawContent = message?.content;
    const content = typeof rawContent === "string" ? rawContent : "";
    return {
      content,
      serviceTier: typeof json.service_tier === "string" ? json.service_tier : undefined,
      modelName: typeof json.model === "string" ? json.model : resolvedModel,
      finishReason: typeof choice?.finish_reason === "string"
        ? choice.finish_reason
        : undefined,
      inputTokens: (json.usage as Record<string, unknown> | undefined)
        ?.prompt_tokens as number | undefined,
      cachedInputTokens: ((json.usage as Record<string, unknown> | undefined)
        ?.prompt_tokens_details as Record<string, unknown> | undefined)
        ?.cached_tokens as number | undefined,
      // PR-372: cache_write_tokens from chat/completions usage.
      cacheWriteInputTokens:
        ((json.usage as Record<string, unknown> | undefined)
          ?.prompt_tokens_details as Record<string, unknown> | undefined)
          ?.cache_write_tokens as number | undefined,
      outputTokens: (json.usage as Record<string, unknown> | undefined)
        ?.completion_tokens as number | undefined,
      totalTokens: (json.usage as Record<string, unknown> | undefined)
        ?.total_tokens as number | undefined,
      toolCostUsd: 0,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new ProviderError(
          `OpenAI chat/completions response timed out after ${this.timeoutMs}ms (model=${resolvedModel})`,
          "provider_timeout",
          false,
        );
      }
      throw new ProviderError(
        `OpenAI chat/completions response error: ${err instanceof Error ? err.message : String(err)}`,
        "unknown",
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

// xAI Responses API adapter. This deliberately does not reuse OpenAI request
// serialization: xAI has different cache/service-tier/tool semantics.
export class XAIProvider implements LLMProvider {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs: number = PROVIDER_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** xAI documents cost_in_usd_ticks as 10,000,000,000 ticks per USD. */
  static readonly COST_TICKS_PER_USD = 10_000_000_000;

  static normalizeCostInUsdTicks(value: unknown): { usd?: number; ticks?: number } {
    if (value === undefined || value === null) return {};
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new ProviderError("xAI returned an invalid cost_in_usd_ticks value", "unknown");
    }
    return { usd: value / XAIProvider.COST_TICKS_PER_USD, ticks: value };
  }

  static buildRequestBody(
    messages: LLMMessage[],
    maxTokens: number,
    model: string,
    options?: LLMProviderOptions,
  ): Record<string, unknown> {
    const input = messages.map((message) => ({
      role: message.role,
      content: Array.isArray(message.content)
        ? message.content.map((block) => ({ type: "input_text", text: block.text }))
        : message.content,
    }));
    const body: Record<string, unknown> = {
      model,
      input,
      store: false,
    };
    body.service_tier = options?.serviceTier === "fast" ? "priority" : "default";
    if (!options?.omitOutputLimit && maxTokens > 0) body.max_output_tokens = maxTokens;
    if (options?.reasoningEffort) body.reasoning = { effort: options.reasoningEffort };
    if (options?.responseFormat) {
      const format = options.responseFormat as Record<string, unknown>;
      const schema = format.json_schema as Record<string, unknown> | undefined;
      body.text = {
        format: schema
          ? { type: "json_schema", name: schema.name, schema: schema.schema, strict: schema.strict }
          : format,
      };
    }
    return body;
  }

  async complete(messages: LLMMessage[], maxTokens: number, providerModel?: string, options?: LLMProviderOptions): Promise<LLMResponse> {
    const model = providerModel ?? this.model;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl("https://api.x.ai/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(XAIProvider.buildRequestBody(messages, maxTokens, model, options)),
        signal: controller.signal,
      });
      if (!response.ok) {
        const raw = await response.text();
        let code: string | undefined;
        let message = raw || "Unknown xAI error";
        try {
          const parsed = JSON.parse(raw) as { error?: { code?: string; type?: string; message?: string } };
          code = parsed.error?.code ?? parsed.error?.type;
          message = parsed.error?.message ?? message;
        } catch { /* retain text */ }
        const upstream = { code, message, status: response.status, requestID: response.headers.get("x-request-id") ?? undefined, endpoint: "responses" };
        const errorCode: ProviderErrorCode = response.status === 401 || response.status === 403
          ? "provider_authentication_failed"
          : response.status === 402 ? "provider_billing_unavailable"
          : response.status === 404 ? "model_unavailable"
          : response.status === 408 || response.status === 429 ? "provider_rate_limited"
          : response.status >= 500 ? "provider_overloaded" : "invalid_request";
        if (errorCode === "provider_billing_unavailable") throw new ProviderBillingUnavailableError(upstream, `xAI error: ${message}`);
        throw new ProviderError(`xAI error (status=${response.status}, code=${code ?? "unknown"}, message=${message})`, errorCode, errorCode === "provider_overloaded" || errorCode === "provider_rate_limited", upstream);
      }
      const json = await response.json() as Record<string, unknown>;
      const usage = json.usage as Record<string, unknown> | undefined;
      const outputDetails = usage?.output_tokens_details as Record<string, unknown> | undefined;
      const inputDetails = usage?.input_tokens_details as Record<string, unknown> | undefined;
      const cost = XAIProvider.normalizeCostInUsdTicks(usage?.cost_in_usd_ticks);
      return {
        content: extractResponseText(json),
        serviceTier: typeof json.service_tier === "string" ? json.service_tier : undefined,
        modelName: typeof json.model === "string" ? json.model : model,
        finishReason: extractResponsesFinishReason(json),
        inputTokens: typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined,
        cachedInputTokens: typeof inputDetails?.cached_tokens === "number" ? inputDetails.cached_tokens : undefined,
        outputTokens: typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined,
        reasoningTokens: typeof outputDetails?.reasoning_tokens === "number" ? outputDetails.reasoning_tokens : undefined,
        totalTokens: typeof usage?.total_tokens === "number" ? usage.total_tokens : undefined,
        providerCostUsd: cost.usd,
        providerCostTicks: cost.ticks,
        toolCostUsd: 0,
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new ProviderError(`xAI request timed out after ${this.timeoutMs}ms`, "provider_timeout");
      }
      throw new ProviderError(`xAI response error: ${error instanceof Error ? error.message : String(error)}`, "unknown", true);
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Factory — resolves provider from environment secrets
// ---------------------------------------------------------------------------

export function buildProviderFromEnv(): OpenAIProvider {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set");
  }
  const model = Deno.env.get("OPENAI_MODEL_DEFAULT") ?? "gpt-4o-mini";
  return new OpenAIProvider(apiKey, model);
}
