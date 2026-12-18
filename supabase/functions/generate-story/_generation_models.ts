import { getCreditCost, type LengthMode } from "./_credits.ts";

export const DEFAULT_GENERATION_MODEL_ID = "gpt-4o-mini";
/** Provider-economics ceiling: Cathedral stays below OpenAI's long-context tier. */
export const MAX_BILLABLE_INPUT_TOKENS = 270_000;
export const XAI_API_BASE_URL = "https://api.x.ai/v1";
/** Conservative guard until tiered xAI pricing is modeled end-to-end. */
export const XAI_MAX_BILLABLE_INPUT_TOKENS = 190_000;
// Keep discovery below the iOS model-list request budget while allowing a
// normal xAI control-plane response a little more room than the old 5s limit.
export const XAI_DISCOVERY_TIMEOUT_MS = 5_000;
export const XAI_DISCOVERY_MAX_ATTEMPTS = 2;
/** Absolute budget for one catalog evaluation, including body reads and backoff. */
export const XAI_DISCOVERY_DEADLINE_MS = 9_500;
export const XAI_DISCOVERY_CACHE_TTL_MS = 60_000;
const XAI_DISCOVERY_CACHE_MAX_ENTRIES = 8;

export type XAIAvailabilityStatus =
  | "success"
  | "missing_credential"
  | "authentication_failed"
  | "permission_denied"
  | "rate_limited"
  | "provider_failure"
  | "network_failure"
  | "timeout"
  | "deadline_exceeded"
  | "permanent_request_failure"
  | "endpoint_not_found"
  | "malformed_response"
  | "incompatible_response";

export interface XAIAvailability {
  status: XAIAvailabilityStatus;
  modelIDs: string[];
  checkedAt: string;
  correlationID: string;
  httpStatus: number | null;
  failureCategory: XAIAvailabilityStatus | null;
  durationMs: number;
  cacheHit: boolean;
  attempts: number;
}

export interface GenerationModelCatalogDiagnostics {
  databaseStatus: "ok" | "failed";
  databaseFailureCategory?: "query_failed";
  xai?: XAIAvailability;
}

type XAIAvailabilityCacheEntry = { expiresAt: number; value: XAIAvailability };
const xaiAvailabilityCache = new WeakMap<
  object,
  Map<string, XAIAvailabilityCacheEntry>
>();
const xaiDiscoveryInFlight = new WeakMap<
  object,
  Map<string, Promise<XAIAvailability>>
>();

export interface GenerationModel {
  id: string;
  provider: string;
  provider_model: string;
  display_name: string;
  description: string | null;
  input_credit_rate: number;
  output_credit_rate: number;
  minimum_charge_credits: number;
  max_output_tokens: number | null;
  enabled: boolean;
  sort_order: number;
  // Phase 3 pricing fields (raw provider USD rates + catalog multiplier).
  // Read by snapshotPricing() to derive the per-1K credit rate snapshot.
  // Supabase JS returns NUMERIC as a string; mapModelRow parses explicitly.
  billing_multiplier: number;
  provider_available?: boolean;
  model_kind?: string;
  pricing_state?: string;
  pricing_verified_at?: string | null;
  cache_write_pricing_required?: boolean;
  provider_input_usd_per_1m: number | null;
  provider_cached_input_usd_per_1m: number | null;
  /**
   * Provider's USD rate per 1M cache-write input tokens, when independently
   * verified and required by the model's cache contract.
   */
  provider_cache_write_usd_per_1m: number | null;
  provider_output_usd_per_1m: number | null;
  pricing_effective_at: string;
  /**
   * PR-372: cache capability enum. Replaces the planned `cache_supported`
   * boolean with the actual OpenAI API terminology.
   *   "none"     — model/provider does not support prompt caching
   *   "implicit" — automatic prefix matching (prompt_cache_key only,
   *                no explicit breakpoints). Default for most OpenAI models.
   *   "explicit" — explicit cache boundary via prompt_cache_options +
   *                prompt_cache_breakpoint (GPT-5.6+ only).
   */
  cacheMode: "none" | "implicit" | "explicit";
  context_window_tokens?: number | null;
  long_context_threshold_tokens?: number | null;
}

export type PublicGenerationModel =
  & Pick<
    GenerationModel,
    | "id"
    | "display_name"
    | "description"
    | "input_credit_rate"
    | "output_credit_rate"
    | "minimum_charge_credits"
    | "max_output_tokens"
    | "sort_order"
  >
  & {
    provider?: string;
    provider_model?: string;
    reasoning_efforts?: string[];
    default_reasoning_effort?: string;
    supports_outline?: boolean;
    supports_prose?: boolean;
    context_window_tokens?: number | null;
    long_context_threshold_tokens?: number | null;
  };

export interface GenerationModelStore {
  getEnabledModelById(modelId: string): Promise<GenerationModel | null>;
  listEnabledModels(): Promise<PublicGenerationModel[]>;
  getDiagnostics?(): GenerationModelCatalogDiagnostics;
}

function round6(value: number): number {
  // 6-decimal half-up round. Matches computeActualChargeCredits precision
  // so the DB-row -> GenerationModel mapping never under-prices fractional
  // credits. PR4 (Fix the Shit cycle 4) replaced the legacy
  // Math.max(1, Math.round(...)) clamp with this helper.
  return Math.round(value * 1_000_000) / 1_000_000;
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function hasUsablePricing(model: GenerationModel): boolean {
  const rates = [
    model.provider_input_usd_per_1m,
    model.provider_cached_input_usd_per_1m,
    model.provider_output_usd_per_1m,
  ];
  return Number.isFinite(model.billing_multiplier) &&
    model.billing_multiplier > 0 &&
    model.provider_model.trim().length > 0 &&
    model.pricing_state === "verified" &&
    model.pricing_verified_at != null &&
    rates.every((rate) => rate != null && Number.isFinite(rate) && rate >= 0) &&
    (!model.cache_write_pricing_required ||
      (model.provider_cache_write_usd_per_1m != null &&
        Number.isFinite(model.provider_cache_write_usd_per_1m) &&
        model.provider_cache_write_usd_per_1m >= 0));
}

function isEligibleCatalogModel(
  model: GenerationModel,
  modelKind: string,
): boolean {
  return model.enabled === true &&
    model.provider_available === true &&
    model.model_kind === modelKind &&
    hasUsablePricing(model) &&
    (modelKind !== "text_generation" ||
      (model.provider_input_usd_per_1m! > 0 &&
        model.provider_output_usd_per_1m! > 0));
}

export function isBillableGenerationModel(model: GenerationModel): boolean {
  return isEligibleCatalogModel(model, "text_generation");
}

export function isPricedModel(model: GenerationModel): boolean {
  return model.enabled === true &&
    model.provider_available === true &&
    hasUsablePricing(model);
}

export function mapModelRow(row: Record<string, unknown>): GenerationModel {
  // Missing catalog pricing remains unusable. NaN is an internal sentinel
  // that cannot pass the billable-model or snapshot validation predicates.
  const providerInput = toNullableNumber(row.provider_input_usd_per_1m);
  const providerCached = toNullableNumber(row.provider_cached_input_usd_per_1m);
  const providerOutput = toNullableNumber(row.provider_output_usd_per_1m);
  const multiplier = toNumber(row.billing_multiplier, Number.NaN);
  // Cache-write pricing is nullable by design. It is populated only when
  // independently verified for a model that reports billable cache writes.
  const providerCacheWrite = toNullableNumber(
    row.provider_cache_write_usd_per_1m,
  );
  // PR-372 cache mode: default "implicit" (automatic prefix matching with
  // prompt_cache_key). Models that don't support caching at all will still
  // work — the provider skips the cache fields. Set cache_mode explicitly
  // per model row when adding support for "explicit" or "none".
  const rawCacheMode = String(row.cache_mode ?? "implicit");
  const cacheMode: "none" | "implicit" | "explicit" =
    rawCacheMode === "none" || rawCacheMode === "explicit"
      ? rawCacheMode
      : "implicit";
  return {
    id: String(row.id ?? ""),
    provider: String(row.provider ?? "openai"),
    provider_model: String(row.provider_model ?? ""),
    display_name: String(row.display_name ?? ""),
    description: row.description == null ? null : String(row.description),
    // These legacy customer-rate fields are retained for compatibility, but
    // missing values must not invent billable pricing.
    input_credit_rate: toNumber(row.input_credit_rate, Number.NaN),
    output_credit_rate: toNumber(row.output_credit_rate, Number.NaN),
    // Phase 3 fractional floor: preserve whatever fractional value the DB
    // stores (NUMERIC(18,6) per migration 20260912100000). The legacy
    // `Math.max(1, Math.round(...))` clamp forced integer 1 and overrode the
    // canonical 0.25 product floor. Round to 6 decimals so the snapshot
    // path matches computeActualChargeCredits precision.
    minimum_charge_credits: round6(
      toNumber(
        row.minimum_charge_credits,
        DEFAULT_PRICING.minimumChargeCredits,
      ),
    ),
    max_output_tokens: row.max_output_tokens == null
      ? null
      : Math.max(1, Math.round(toNumber(row.max_output_tokens, 1))),
    enabled: Boolean(row.enabled),
    provider_available: row.provider_available == null
      ? undefined
      : Boolean(row.provider_available),
    model_kind: row.model_kind == null ? undefined : String(row.model_kind),
    pricing_state: row.pricing_state == null
      ? undefined
      : String(row.pricing_state),
    pricing_verified_at: row.pricing_verified_at == null
      ? null
      : String(row.pricing_verified_at),
    cache_write_pricing_required: row.cache_write_pricing_required == null
      ? undefined
      : Boolean(row.cache_write_pricing_required),
    sort_order: Math.round(toNumber(row.sort_order, 0)),
    // Phase 3 pricing fields — populated by migration 20260803194600.
    billing_multiplier: multiplier,
    provider_input_usd_per_1m: providerInput,
    provider_cached_input_usd_per_1m: providerCached,
    provider_cache_write_usd_per_1m: providerCacheWrite,
    provider_output_usd_per_1m: providerOutput,
    pricing_effective_at: row.pricing_effective_at == null
      ? new Date(0).toISOString()
      : String(row.pricing_effective_at),
    cacheMode,
    context_window_tokens: row.context_window_tokens == null
      ? null
      : Math.max(1, Math.round(toNumber(row.context_window_tokens, 1))),
    long_context_threshold_tokens: row.long_context_threshold_tokens == null
      ? null
      : Math.max(1, Math.round(toNumber(row.long_context_threshold_tokens, 1))),
  };
}

async function queryEnabledPricedModelByProviderModel(
  db: any,
  providerModel: string,
  modelKind?: string,
): Promise<GenerationModel | null> {
  const { data, error } = await db.from("generation_models").select("*")
    .eq("provider_model", providerModel)
    .eq("enabled", true)
    .maybeSingle();
  if (error || !data) return null;
  const model = mapModelRow(data as Record<string, unknown>);
  if (modelKind) return isEligibleCatalogModel(model, modelKind) ? model : null;
  return isPricedModel(model) ? model : null;
}

export async function getEnabledModelByProviderModel(
  db: any,
  providerModel: string,
): Promise<GenerationModel | null> {
  const model = await getEnabledPricedModelByProviderModel(
    db,
    providerModel,
    "text_generation",
  );
  return model && isBillableGenerationModel(model) ? model : null;
}

export async function getEnabledPricedModelByProviderModel(
  db: any,
  providerModel: string,
  modelKind: string,
): Promise<GenerationModel | null> {
  return queryEnabledPricedModelByProviderModel(db, providerModel, modelKind);
}

export class SupabaseGenerationModelStore implements GenerationModelStore {
  private lastDiagnostics: GenerationModelCatalogDiagnostics = {
    databaseStatus: "ok",
  };
  constructor(
    private readonly db: any,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly xaiApiKey: string | undefined =
      Deno.env.get("XAI_API_KEY") ?? undefined,
  ) {}

  private async availableXAIModels(
    deadlineAt?: number,
  ): Promise<XAIAvailability> {
    if (!this.xaiApiKey) {
      const result: XAIAvailability = {
        status: "missing_credential",
        modelIDs: [],
        checkedAt: new Date().toISOString(),
        correlationID: crypto.randomUUID(),
        httpStatus: null,
        failureCategory: "missing_credential",
        durationMs: 0,
        cacheHit: false,
        attempts: 0,
      };
      this.lastDiagnostics = { ...this.lastDiagnostics, xai: result };
      return result;
    }
    const cacheKey = await credentialCacheKey(this.xaiApiKey);
    const cache = xaiAvailabilityCache.get(this.fetchImpl) ?? new Map();
    xaiAvailabilityCache.set(this.fetchImpl, cache);
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= Date.now()) cache.delete(key);
    }
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      const result = { ...cached.value, cacheHit: true };
      this.lastDiagnostics = { ...this.lastDiagnostics, xai: result };
      return result;
    }
    const inflight = xaiDiscoveryInFlight.get(this.fetchImpl) ?? new Map();
    xaiDiscoveryInFlight.set(this.fetchImpl, inflight);
    let discovery = inflight.get(cacheKey);
    if (!discovery) {
      discovery = discoverXAIModels(this.fetchImpl, this.xaiApiKey, deadlineAt);
      inflight.set(cacheKey, discovery);
    }
    const result = await discovery;
    // Only positive discovery is cached. A failed probe must be retried on a
    // later catalog evaluation so transient outages and credential rotation
    // cannot be mistaken for a durable empty model list.
    if (result.status === "success") {
      cache.set(cacheKey, {
        value: result,
        expiresAt: Date.now() + XAI_DISCOVERY_CACHE_TTL_MS,
      });
      while (cache.size > XAI_DISCOVERY_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (typeof oldest === "string") cache.delete(oldest);
        else break;
      }
    } else {
      cache.delete(cacheKey);
    }
    inflight.delete(cacheKey);
    this.lastDiagnostics = { ...this.lastDiagnostics, xai: result };
    return result;
  }

  getDiagnostics(): GenerationModelCatalogDiagnostics {
    return this.lastDiagnostics;
  }

  private async isRuntimeEligible(model: GenerationModel): Promise<boolean> {
    return this.isRuntimeEligibleWithDiscovery(model);
  }

  private async isRuntimeEligibleWithDiscovery(
    model: GenerationModel,
    discovery?: XAIAvailability,
  ): Promise<boolean> {
    if (model.provider !== "xai") return model.provider_available === true;
    const result = discovery ?? await this.availableXAIModels();
    return result.status === "success" &&
      result.modelIDs.includes(model.provider_model);
  }

  private static structurallyBillable(model: GenerationModel): boolean {
    // xAI rows are intentionally seeded provider_available=false so direct
    // table reads remain fail-closed; the runtime Models API is the authority
    // once XAI_API_KEY is present.
    return isBillableGenerationModel(
      model.provider === "xai" ? { ...model, provider_available: true } : model,
    );
  }

  async getEnabledModelById(modelId: string): Promise<GenerationModel | null> {
    const { data, error } = await this.db.from("generation_models").select("*")
      .eq("id", modelId)
      .eq("enabled", true)
      .maybeSingle();
    if (error || !data) {
      if (error) {
        this.lastDiagnostics = {
          databaseStatus: "failed",
          databaseFailureCategory: "query_failed",
        };
      }
      return null;
    }
    const model = mapModelRow(data as Record<string, unknown>);
    return SupabaseGenerationModelStore.structurallyBillable(model) &&
        await this.isRuntimeEligible(model)
      ? model
      : null;
  }

  async listEnabledModels(): Promise<PublicGenerationModel[]> {
    // The catalog request has one absolute budget. Start it before the
    // database read so a slow query cannot consume the entire iOS request
    // budget and then start a fresh discovery deadline afterward.
    const catalogDeadlineAt = performance.now() + XAI_DISCOVERY_DEADLINE_MS;
    let data: unknown;
    let error: unknown;
    try {
      ({ data, error } = await withDiscoveryDeadline<{
        data: unknown;
        error: unknown;
      }>(
        this.db.from("generation_models").select("*")
          .eq("enabled", true)
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true }),
        new AbortController().signal,
        catalogDeadlineAt,
      ));
    } catch {
      data = null;
      error = new Error("catalog deadline exceeded");
    }
    if (error || !data) {
      this.lastDiagnostics = {
        databaseStatus: "failed",
        databaseFailureCategory: "query_failed",
      };
      return [];
    }
    this.lastDiagnostics = { databaseStatus: "ok" };
    const eligible: GenerationModel[] = [];
    const structurallyEligible = (data as Record<string, unknown>[])
      .map((row) => mapModelRow(row))
      .filter((model) => SupabaseGenerationModelStore.structurallyBillable(model));
    const requiresXAI = structurallyEligible.some((model) => model.provider === "xai");
    // Resolve discovery once for this catalog evaluation and share the immutable
    // result across every xAI row. Calling availableXAIModels per row can start
    // a second request after the first promise is removed from the in-flight map.
    const discovery = requiresXAI
      ? await this.availableXAIModels(catalogDeadlineAt)
      : undefined;
    for (const model of structurallyEligible) {
      if (
        await this.isRuntimeEligibleWithDiscovery(model, discovery)
      ) eligible.push(model);
    }
    return eligible.map((model) => {
      // The model picker is also consumed by Generate's budget labels.
      // Publish rates from the same canonical snapshot used by preflight
      // and settlement; never expose the legacy catalog rate columns as
      // customer-facing pricing.
      const pricing = snapshotPricing(model);
      return {
        id: model.id,
        display_name: model.display_name,
        description: model.description,
        input_credit_rate: pricing.inputCreditRatePer1k,
        output_credit_rate: pricing.outputCreditRatePer1k,
        minimum_charge_credits: pricing.minimumChargeCredits,
        max_output_tokens: model.max_output_tokens,
        sort_order: model.sort_order,
        provider: model.provider,
        provider_model: model.provider_model,
        reasoning_efforts: model.provider === "xai" ||
            (model.provider === "openai" && ["gpt-6.2-sol", "gpt-6.2-astra"].includes(model.provider_model))
          ? ["low", "medium", "high"]
          : undefined,
        default_reasoning_effort: model.provider === "xai" ||
            (model.provider === "openai" && ["gpt-6.2-sol", "gpt-6.2-astra"].includes(model.provider_model))
          ? "low" : undefined,
        supports_outline: model.model_kind === "text_generation",
        supports_prose: model.model_kind === "text_generation",
        context_window_tokens: model.context_window_tokens,
        long_context_threshold_tokens: model.long_context_threshold_tokens,
      };
    });
  }
}

async function credentialCacheKey(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(apiKey),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function classifyXAIStatus(status: number): XAIAvailabilityStatus {
  if (status === 401) return "authentication_failed";
  if (status === 403) return "permission_denied";
  if (status === 429) return "rate_limited";
  if (status === 404) return "endpoint_not_found";
  if (status === 408) return "timeout";
  if (status >= 400 && status < 500) return "permanent_request_failure";
  if (status >= 500) return "provider_failure";
  return "network_failure";
}

function retryableXAIStatus(status: XAIAvailabilityStatus): boolean {
  return status === "rate_limited" || status === "provider_failure" ||
    status === "network_failure" || status === "timeout";
}

async function withDiscoveryDeadline<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<T> {
  const remainingMs = Math.max(0, deadlineAt - performance.now());
  if (remainingMs <= 0) throw new DOMException("deadline", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException("aborted", "AbortError"));
    if (signal.aborted) onAbort!();
    else signal.addEventListener("abort", onAbort!, { once: true });
    timer = setTimeout(() => reject(new DOMException("deadline", "AbortError")), remainingMs);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function retryAfterMs(response: Response): number {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function discoverXAIModels(
  fetchImpl: typeof fetch,
  apiKey: string,
  absoluteDeadlineAt?: number,
): Promise<XAIAvailability> {
  const startedAt = performance.now();
  const deadlineAt = absoluteDeadlineAt ??
    startedAt + XAI_DISCOVERY_DEADLINE_MS;
  const correlationID = crypto.randomUUID();
  let attempts = 0;
  let lastFailure: XAIAvailability | null = null;
  for (let attempt = 1; attempt <= XAI_DISCOVERY_MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    const remainingMs = Math.max(0, deadlineAt - performance.now());
    if (remainingMs <= 0) break;
    const controller = new AbortController();
    const attemptTimeoutMs = Math.min(XAI_DISCOVERY_TIMEOUT_MS, remainingMs);
    const timeout = setTimeout(
      () => controller.abort(),
      attemptTimeoutMs,
    );
    let retryDelayMs = 0;
    try {
      const response = await withDiscoveryDeadline(
        fetchImpl(`${XAI_API_BASE_URL}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        }),
        controller.signal,
        deadlineAt,
      );
      if (!response.ok) {
        const status = classifyXAIStatus(response.status);
        retryDelayMs = retryAfterMs(response);
        lastFailure = {
          status,
          modelIDs: [],
          checkedAt: new Date().toISOString(),
          correlationID,
          httpStatus: response.status,
          failureCategory: status,
          durationMs: Math.round(performance.now() - startedAt),
          cacheHit: false,
          attempts,
        };
        if (!retryableXAIStatus(status)) return lastFailure;
      } else {
        let json: unknown;
        try {
          json = await withDiscoveryDeadline(
            response.json(),
            controller.signal,
            deadlineAt,
          );
        } catch (error) {
          const timeoutStatus: XAIAvailabilityStatus = performance.now() >= deadlineAt
            ? "deadline_exceeded"
            : error instanceof DOMException && error.name === "AbortError"
            ? "timeout"
            : "malformed_response";
          const failure = {
            status: timeoutStatus,
            modelIDs: [],
            checkedAt: new Date().toISOString(),
            correlationID,
            httpStatus: response.status,
            failureCategory: timeoutStatus,
            durationMs: Math.round(performance.now() - startedAt),
            cacheHit: false,
            attempts,
          };
          if (retryableXAIStatus(timeoutStatus)) {
            lastFailure = failure;
            continue;
          }
          return failure;
        }
        const data = (json as { data?: unknown })?.data;
        if (
          !Array.isArray(data) ||
          data.some((row) =>
            !row || typeof row !== "object" ||
            typeof (row as { id?: unknown }).id !== "string"
          ) ||
          data.some((row) => (row as { id: string }).id.trim().length === 0)
        ) {
          return {
            status: "incompatible_response",
            modelIDs: [],
            checkedAt: new Date().toISOString(),
            correlationID,
            httpStatus: response.status,
            failureCategory: "incompatible_response",
            durationMs: Math.round(performance.now() - startedAt),
            cacheHit: false,
            attempts,
          };
        }
        const modelIDs = data.map((row) => (row as { id: string }).id);
        return {
          status: "success",
          // Preserve provider spelling and case. Eligibility is exact-ID
          // based; aliases are never inferred locally.
          modelIDs,
          checkedAt: new Date().toISOString(),
          correlationID,
          httpStatus: response.status,
          failureCategory: null,
          durationMs: Math.round(performance.now() - startedAt),
          cacheHit: false,
          attempts,
        };
      }
    } catch (error) {
      const status: XAIAvailabilityStatus = performance.now() >= deadlineAt
        ? "deadline_exceeded"
        : error instanceof DOMException && error.name === "AbortError"
        ? "timeout"
        : "network_failure";
      lastFailure = {
        status,
        modelIDs: [],
        checkedAt: new Date().toISOString(),
        correlationID,
        httpStatus: null,
        failureCategory: status,
        durationMs: Math.round(performance.now() - startedAt),
        cacheHit: false,
        attempts,
      };
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < XAI_DISCOVERY_MAX_ATTEMPTS) {
      const delayMs = Math.min(
        Math.max(100, retryDelayMs),
        Math.max(0, deadlineAt - performance.now()),
      );
      if (delayMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (performance.now() >= deadlineAt) {
    return lastFailure && lastFailure.status === "deadline_exceeded"
      ? lastFailure
      : {
        status: "deadline_exceeded",
        modelIDs: [],
        checkedAt: new Date().toISOString(),
        correlationID,
        httpStatus: lastFailure?.httpStatus ?? null,
        failureCategory: "deadline_exceeded",
        durationMs: Math.round(performance.now() - startedAt),
        cacheHit: false,
        attempts,
      };
  }
  return lastFailure ?? {
    status: "network_failure",
    modelIDs: [],
    checkedAt: new Date().toISOString(),
    correlationID,
    httpStatus: null,
    failureCategory: "network_failure",
    durationMs: Math.round(performance.now() - startedAt),
    cacheHit: false,
    attempts,
  };
}

export function normalizedModelId(selectedModelId: unknown): string {
  if (
    typeof selectedModelId === "string" && selectedModelId.trim().length > 0
  ) {
    return selectedModelId.trim();
  }
  return DEFAULT_GENERATION_MODEL_ID;
}

export function estimateTokensFromText(text: string): number {
  if (!text.trim()) return 0;
  // Conservative heuristic to avoid under-estimating preflight charge.
  // Uses ~3 chars/token plus 25% safety headroom.
  // This is intentionally dependency-free for Edge runtime portability; switch
  // to a provider-specific tokenizer if exact preflight estimates are required.
  const baseEstimate = Math.ceil(text.length / 3);
  return Math.max(1, Math.ceil(baseEstimate * 1.25));
}

function textFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (typeof block === "string") return block;
    if (!block || typeof block !== "object") return "";
    const record = block as Record<string, unknown>;
    return typeof record.text === "string" ? record.text : "";
  }).join("\n");
}

export function estimateTokensFromMessages(
  messages: readonly { content: unknown }[],
): number {
  return messages.reduce(
    (total, message) =>
      total + estimateTokensFromText(
        textFromMessageContent(message.content),
      ),
    0,
  );
}

export function inputTokenLimitDetails(estimatedInputTokens: number): {
  estimatedInputTokens: number;
  limit: number;
} | null {
  const estimated = Math.max(0, Math.ceil(estimatedInputTokens));
  return estimated > MAX_BILLABLE_INPUT_TOKENS
    ? { estimatedInputTokens: estimated, limit: MAX_BILLABLE_INPUT_TOKENS }
    : null;
}

export function computeGenerationCreditCharge(
  lengthMode: LengthMode,
  model: GenerationModel,
): number {
  // Phase 1 (legacy): fixed charge per length mode × model rate, with a
  // per-model minimum floor. Kept for backwards compat; new code should use
  // computeActualChargeCredits (post-flight) and computeMaxChargeCredits
  // (pre-flight) instead.
  const baseLengthCost = getCreditCost(lengthMode);
  const modelMultiplier = model.output_credit_rate;
  const raw = baseLengthCost * modelMultiplier;
  return Math.max(model.minimum_charge_credits, Math.ceil(raw));
}

// =============================================================================
// Phase 3 pricing: catalog-configured markup on provider cost, fractional credits, snapshot
// pricing at request start. See supabase/migrations/20260803194600_*.sql.
// =============================================================================

export interface PricingSnapshot {
  // -----------------------------------------------------------------------
  // Customer-facing rates (credits per 1K tokens, with markup and the canonical
  // credit denomination already applied)
  // -----------------------------------------------------------------------

  /** Credits per 1K input tokens charged to the customer. PR-372: ALL input
   *  tokens (uncached + cached + cacheWrite) are charged at this normal
   *  rate. The customer is NEVER discounted on cache hits — cache savings
   *  are Cathedral's margin, not a customer-side concession. */
  inputCreditRatePer1k: number;
  /** Credits per 1K output tokens charged to the customer. */
  outputCreditRatePer1k: number;
  /** Catalog-configured billing multiplier applied to provider cost. */
  billingMultiplier: number;
  /** Product floor (NOT the OpenAI minimum). 0.25 credits by default. */
  minimumChargeCredits: number;
  /** Provider processing tier used by admission and settlement. */
  serviceTier?: PricingServiceTier;
  longContext?: boolean;
  /** USD value of one credit in Cathedral accounting. */
  creditValueUsd: number;
  /** ISO timestamp of when this pricing snapshot became effective. */
  effectiveAt: string;

  // -----------------------------------------------------------------------
  // PR-372 provider-facing rates (USD per 1M tokens) — used for provider
  // COGS calculation. These are the rates OpenAI actually bills Cathedral,
  // NOT the customer-facing rates.
  // -----------------------------------------------------------------------

  /** Provider's USD per 1M uncached input tokens. */
  providerInputUsdPer1m: number;
  /** Provider's USD per 1M cache-read input tokens (0.1× on GPT-5.6+). */
  providerCachedInputUsdPer1m: number;
  /** Provider's USD per 1M cache-write input tokens, when applicable. */
  providerCacheWriteUsdPer1m: number | null;
  /** Provider's USD per 1M output tokens. */
  providerOutputUsdPer1m: number;
}

export interface GenerationUsage {
  /** Uncached input tokens (ordinary, non-cached, non-cache-write).
   *  Counted into customer total input AND billed at provider normal rate
   *  on the COGS side. */
  uncachedInputTokens: number;
  /** Cached input tokens (cache-read). Counted into customer total input at
   *  the NORMAL rate (no customer discount — Kevin correction #1). Billed at
   *  the provider cached-input rate on the COGS side. */
  cachedInputTokens: number;
  /** PR-372: cache-write input tokens. Counted into customer total input at
   *  the NORMAL rate. Billed at the provider cache-write rate on the COGS
   *  side (separately priced on GPT-5.6+ — 1.25× standard input rate). */
  cacheWriteInputTokens: number;
  /** Output tokens (charged at the output rate). */
  outputTokens: number;
  /** Tool / function-call / web-search / image-gen cost in USD. */
  toolCostUsd: number;
}

export interface PricingDefaults {
  /** Product floor (NOT the OpenAI minimum). */
  minimumChargeCredits: number;
  /** USD value of one credit. */
  creditValueUsd: number;
}

/**
 * Provider processing tiers, not reasoning effort. Only default and Fast are
 * dispatched by the current interactive pipeline; the other verified rates
 * are modelled for pricing/auditing without enabling new execution paths.
 */
export type PricingServiceTier =
  | "default" | "fast" | "ultrafast" | "batch" | "flex"
  | "background_2h" | "background_8h";

export interface PricingSelection {
  serviceTier?: PricingServiceTier;
  inputTokens?: number;
  at?: Date;
  cacheWriteRetention?: "30m" | "12h";
}

/** Verified public-provider global prices, relative to the live standard rate
 * columns maintained by catalog sync. No speculative Fast price for a model
 * not listed by the provider. Dated aliases resolve through the catalog ID.
 * Sources (2026-12-17): https://developers.openai.com/api/docs/pricing
 * https://developers.openai.com/api/docs/guides/fast-mode
 * https://developers.openai.com/api/docs/guides/ultrafast-mode
 * https://developers.openai.com/api/docs/guides/flex-processing
 * https://docs.grok.com/developers/pricing
 */
const OPENAI_FAST_MULTIPLIERS: Readonly<Record<string, number>> = {
  "gpt-6.3-astra": 2, "gpt-6.2-astra": 2, "gpt-6.2-sol": 2,
  "gpt-6.1-terra": 2, "gpt-6.1-sol": 2, "gpt-6-astra": 2,
  "gpt-6-sol": 2, "gpt-6-luna": 2,
  "gpt-5.6-sol": 2, "gpt-5.6-terra": 2, "gpt-5.6-luna": 2,
  "gpt-5.5": 2.5, "gpt-5.4": 2, "gpt-5.4-mini": 2,
  "gpt-4.1": 1.75, "gpt-4.1-mini": 1.75, "gpt-4o-mini": 5 / 3,
};
const OPENAI_LONG_CONTEXT_MODELS = new Set([
  "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra",
  "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna",
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4",
]);
const OPENAI_BATCH_MODELS = new Set([
  ...OPENAI_LONG_CONTEXT_MODELS, "gpt-5.4-mini", "gpt-5.4-nano",
  "gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini", "text-embedding-3-small",
]);
const OPENAI_FLEX_MODELS = new Set([
  ...[...OPENAI_LONG_CONTEXT_MODELS].filter((id) =>
    !["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"].includes(id)),
  "gpt-5.4-mini", "gpt-5.4-nano",
]);
const OPENAI_ULTRAFAST_MODELS = new Set([
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol",
]);
const OPENAI_BACKGROUND_MODELS = new Set([
  "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
]);
const GROK_CONTEXT_MODELS = new Set(["grok-4.3", "grok-4.7"]);

/** The provider's reported tier can differ from requested (e.g. Fast ramp
 * rate downgrade). Older OpenAI responses report priority instead of fast.
 * An absent field falls back to the explicitly requested tier. Unknown
 * provider values are logged rather than discarding a completed artifact. */
export function resolvePricingServiceTier(
  reported: string | null | undefined,
  requested: PricingServiceTier = "default",
): PricingServiceTier {
  const normalized = reported?.toLowerCase();
  switch (normalized) {
    case "default": case "standard": return "default";
    case "fast": case "fast-tier": case "priority": return "fast";
    case "ultrafast": case "batch": case "flex":
    case "background_2h": case "background_8h":
      return normalized as PricingServiceTier;
    case undefined: case "": case "auto": return requested;
    default:
      console.warn("[pricing] Unrecognized reported service tier; using explicit request tier", reported);
      return requested;
  }
}

function catalogPricingModelID(model: GenerationModel): string {
  // The base model IDs in the catalog are stable; provider snapshots can
  // carry a dated suffix, e.g. gpt-5.4-mini-2026-03-17.
  return (model.provider_model ?? model.id ?? "").toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-latest$/, "");
}

function providerTierMultipliers(model: GenerationModel, selection: PricingSelection) {
  const id = catalogPricingModelID(model);
  const tier = selection.serviceTier ?? "default";
  const at = selection.at ?? new Date();
  const totalInput = Math.max(0, selection.inputTokens ?? 0);
  let tierMultiplier = 1;
  let inputContextMultiplier = 1;
  let outputContextMultiplier = 1;
  let discountedLegacyBatch = false;
  if (model.provider === "xai" || id.startsWith("grok-")) {
    // Public Grok Priority is 2x (distinct from the Grok Build-only Fast variant).
    if (tier === "fast") tierMultiplier = 2;
    else if (tier === "batch" && GROK_CONTEXT_MODELS.has(id)) tierMultiplier = 0.8;
    else if (tier !== "default") throw new Error("Unsupported xAI processing tier: " + tier);
    if (GROK_CONTEXT_MODELS.has(id) && totalInput >= 200_000) {
      inputContextMultiplier = outputContextMultiplier = 2;
    }
  } else {
    if (tier === "fast") {
      const fast = OPENAI_FAST_MULTIPLIERS[id];
      if (fast == null) throw new Error("Unverified Fast pricing for " + id);
      tierMultiplier = fast;
    } else if (tier === "ultrafast") {
      if (!OPENAI_ULTRAFAST_MODELS.has(id)) throw new Error("Unsupported Ultrafast pricing for " + id);
      // The promotional GPT-6.2 price expires at midnight March 1 Pacific
      // (08:00 UTC). Existing GPT-6 Astra and 6.1 Sol are always 6x.
      tierMultiplier = id.startsWith("gpt-6.2-") &&
          at.getTime() < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
    } else if (tier === "batch" || tier === "flex") {
      const supported = tier === "batch" ? OPENAI_BATCH_MODELS : OPENAI_FLEX_MODELS;
      if (!supported.has(id)) throw new Error("Unsupported " + tier + " pricing for " + id);
      tierMultiplier = 0.5;
      discountedLegacyBatch = tier === "batch" &&
        ["gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini"].includes(id);
    } else if (tier === "background_2h" || tier === "background_8h") {
      if (!OPENAI_BACKGROUND_MODELS.has(id)) throw new Error("Unsupported background pricing for " + id);
      tierMultiplier = tier === "background_2h" ? 0.7 : 0.6;
    }
    if (OPENAI_LONG_CONTEXT_MODELS.has(id) && totalInput > 272_000) {
      inputContextMultiplier = 2;
      outputContextMultiplier = 1.5;
    }
  }
  return {
    input: tierMultiplier * inputContextMultiplier,
    output: tierMultiplier * outputContextMultiplier,
    write: tierMultiplier * inputContextMultiplier *
      (selection.cacheWriteRetention === "12h" ? 2 : 1),
    discountedLegacyBatch,
    serviceTier: tier,
    longContext: inputContextMultiplier !== 1,
  };
}

export const CANONICAL_CREDIT_VALUE_USD = 0.05;

export const DEFAULT_PRICING: PricingDefaults = {
  minimumChargeCredits: 0.25,
  creditValueUsd: CANONICAL_CREDIT_VALUE_USD,
};

/**
 * Capture the pricing snapshot from a GenerationModel at the moment of the
 * request. Used to freeze the rate so admin updates don't change charges for
 * in-flight or completed requests.
 */
export function snapshotPricing(
  model: GenerationModel,
  defaults: PricingDefaults = DEFAULT_PRICING,
  selection: PricingSelection = {},
): PricingSnapshot {
  const multiplier = model.billing_multiplier;
  if (
    !Number.isFinite(multiplier) || multiplier <= 0 ||
    model.provider_input_usd_per_1m == null ||
    !Number.isFinite(model.provider_input_usd_per_1m) ||
    model.provider_input_usd_per_1m < 0 ||
    model.provider_cached_input_usd_per_1m == null ||
    !Number.isFinite(model.provider_cached_input_usd_per_1m) ||
    model.provider_cached_input_usd_per_1m < 0 ||
    model.provider_output_usd_per_1m == null ||
    !Number.isFinite(model.provider_output_usd_per_1m) ||
    model.provider_output_usd_per_1m < 0 ||
    (model.cache_write_pricing_required &&
      (model.provider_cache_write_usd_per_1m == null ||
        !Number.isFinite(model.provider_cache_write_usd_per_1m) ||
        model.provider_cache_write_usd_per_1m < 0))
  ) {
    throw new Error("model pricing is incomplete or unusable");
  }
  const tier = providerTierMultipliers(model, selection);
  const inputRate = model.provider_input_usd_per_1m * tier.input;
  const outputRate = model.provider_output_usd_per_1m * tier.output;
  const cachedRate = tier.discountedLegacyBatch
    ? inputRate
    : model.provider_cached_input_usd_per_1m * tier.input;
  const cacheWriteRate = model.provider_cache_write_usd_per_1m == null
    ? null
    : model.provider_cache_write_usd_per_1m * tier.write;
  return {
    // The 4x markup stays invariant; tier changes actual provider rates on
    // BOTH sides of the ledger, not the underlying product markup.
    inputCreditRatePer1k: (inputRate / 1000) *
      multiplier / defaults.creditValueUsd,
    outputCreditRatePer1k: (outputRate / 1000) *
      multiplier / defaults.creditValueUsd,
    serviceTier: tier.serviceTier,
    longContext: tier.longContext,
    billingMultiplier: multiplier,
    minimumChargeCredits: Number.isFinite(model.minimum_charge_credits) &&
        model.minimum_charge_credits >= 0
      ? model.minimum_charge_credits
      : defaults.minimumChargeCredits,
    creditValueUsd: defaults.creditValueUsd,
    effectiveAt: model.pricing_effective_at,
    // PR-372 provider-facing rates for COGS math
    providerInputUsdPer1m: inputRate,
    providerCachedInputUsdPer1m: cachedRate,
    providerCacheWriteUsdPer1m: cacheWriteRate,
    providerOutputUsdPer1m: outputRate,
  };
}

/**
 * Compute the customer charge in credits, given actual token usage and the
 * pricing snapshot.
 *
 * PR-372 corrected rule (Kevin correction #1): the customer is NEVER
 * discounted on cache hits. ALL input tokens — uncached, cached, and
 * cache-write — are charged at the same normal rate (inputCreditRatePer1k).
 * Cache savings are Cathedral's margin, not a customer-side concession.
 *
 *   inputCredits  = (uncached + cached + cacheWrite) × inputCreditRatePer1k / 1000
 *   outputCredits = output × outputCreditRatePer1k / 1000
 *   toolCredits   = toolCostUsd / creditValueUsd
 *   charge        = max(minimumChargeCredits, inputCredits + outputCredits + toolCredits)
 *
 * 6-decimal precision. Does NOT ceil per-component — fractional credits are
 * preserved so cheap models and short requests aren't materially overcharged.
 */
export function computeRawChargeCredits(
  usage: GenerationUsage,
  pricing: PricingSnapshot,
): number {
  const totalInputTokens = Math.max(
    0,
    usage.uncachedInputTokens +
      usage.cachedInputTokens +
      usage.cacheWriteInputTokens,
  );
  const inputCredits = (totalInputTokens * pricing.inputCreditRatePer1k) / 1000;
  const outputCredits = (usage.outputTokens * pricing.outputCreditRatePer1k) /
    1000;
  const toolCredits = usage.toolCostUsd > 0
    ? usage.toolCostUsd / pricing.creditValueUsd
    : 0;
  const providerCostCredits = inputCredits + outputCredits + toolCredits;
  // Round to 6 decimal places for storage. Do NOT ceil.
  return Math.round(providerCostCredits * 1_000_000) / 1_000_000;
}

export function computeActualChargeCredits(
  usage: GenerationUsage,
  pricing: PricingSnapshot,
): number {
  return Math.max(
    pricing.minimumChargeCredits,
    computeRawChargeCredits(usage, pricing),
  );
}

/**
 * Pre-flight: compute the maximum possible charge for the upcoming generation.
 * Uses the estimated input token count and the container's output hard cap.
 * Used as the affordability check before invoking the LLM.
 */
export function computeMaxChargeCredits(
  estimatedUsage: GenerationUsage,
  pricing: PricingSnapshot,
): number {
  return computeActualChargeCredits(estimatedUsage, pricing);
}

// =============================================================================
// PR-372: provider COGS + margin math (separate from customer charge)
//
// Customer charge and provider COGS are computed independently:
//   Customer charge (credits) — ALL input tokens at normal rate (no cache
//     discount); invariant on cache outcome. See computeActualChargeCredits.
//   Provider COGS (cents)     — uses the corrected uncached / cached /
//     cacheWrite split (see computeProviderCogsCents below).
//   Margin (cents)            — customerRevenueCents − providerCogsCents.
//
// This separation is load-bearing: Cathedral's cache savings are margin,
// not a discount to the customer.
// =============================================================================

/** Breakdown of the provider COGS computation. Diagnostic-only fields. */
export interface ProviderCogsBreakdown {
  /** Ordinary (non-cached, non-cache-write) input tokens. */
  ordinaryUncachedInputTokens: number;
  /** Cache-read input tokens (from `usage.input_tokens_details.cached_tokens`). */
  cachedInputTokens: number;
  /** Cache-write input tokens (from `usage.input_tokens_details.cache_write_tokens`). */
  cacheWriteInputTokens: number;
  /** Output tokens (sanitized). */
  outputTokens: number;
  /** Tool cost in USD (sanitized). */
  toolCostUsd: number;
  /** Provider cost in cents (USD). 6-decimal precision. */
  providerCogsCents: number;
  /** True iff the provider returned inconsistent usage
   *  (`cached + cacheWrite > totalInput`). Clamped to `ordinaryUncached = 0`
   *  in that case; the anomaly is surfaced for diagnostics only —
   *  customer billing is driven by totalInput at normal rate, which is
   *  unaffected by this clamp. */
  anomaly: boolean;
}

/**
 * Compute the provider's cost-of-goods in cents for a single generation.
 * Uses the corrected split formula (OpenAI GPT-5.6+ pattern):
 *
 *   ordinaryUncached = max(0, totalInput − cached − cacheWrite)
 *
 *   providerCogsCents =
 *       ordinaryUncached     × providerInputUsdPer1m      / 1_000_000 × 100
 *     + cachedInputTokens    × providerCachedInputUsdPer1m / 1_000_000 × 100
 *     + cacheWriteInputTokens × providerCacheWriteUsdPer1m / 1_000_000 × 100
 *     + outputTokens          × providerOutputUsdPer1m      / 1_000_000 × 100
 *     + toolCostUsd           × 100
 *
 * Defensive: if `cached + cacheWrite > totalInput`, clamp
 * `ordinaryUncached = 0` (no negative token counts ever reported), log an
 * anomaly for diagnostics, but DO NOT change customer billing. The customer
 * is still charged at the normal rate on `totalInput`, which the anomaly
 * does not affect.
 */
export function computeProviderCogsCents(
  usage: GenerationUsage,
  pricing: PricingSnapshot,
): ProviderCogsBreakdown {
  // Detect anomaly on RAW values before sanitization — otherwise
  // Math.max(0, uncached) makes the inequality unsatisfiable and the
  // anomaly branch never fires.
  const rawUncached = usage.uncachedInputTokens;
  const rawCached = usage.cachedInputTokens;
  const rawCacheWrite = usage.cacheWriteInputTokens;
  const rawTotalInput = rawUncached + rawCached + rawCacheWrite;
  const anomaly = (rawCached + rawCacheWrite) > rawTotalInput;
  const uncached = Math.max(0, rawUncached);
  const cached = Math.max(0, rawCached);
  const cacheWrite = Math.max(0, rawCacheWrite);
  const totalInput = uncached + cached + cacheWrite;
  const output = Math.max(0, usage.outputTokens);
  const tool = Math.max(0, usage.toolCostUsd);
  const ordinaryUncached = anomaly ? 0 : totalInput - cached - cacheWrite;
  if (cacheWrite > 0 && pricing.providerCacheWriteUsdPer1m == null) {
    throw new Error("cache-write pricing is unavailable for reported usage");
  }
  // USD per 1M tokens × tokens / 1_000_000 = USD. × 100 = cents.
  const ordinaryUncachedCents =
    (ordinaryUncached * pricing.providerInputUsdPer1m) / 1_000_000 * 100;
  const cachedCents = (cached * pricing.providerCachedInputUsdPer1m) /
    1_000_000 * 100;
  const cacheWriteCents =
    (cacheWrite * (pricing.providerCacheWriteUsdPer1m ?? 0)) /
    1_000_000 * 100;
  const outputCents = (output * pricing.providerOutputUsdPer1m) / 1_000_000 *
    100;
  const toolCents = tool * 100;
  const cogsCents = ordinaryUncachedCents + cachedCents + cacheWriteCents +
    outputCents + toolCents;
  if (anomaly) {
    console.error(
      `[compute-provider-cogs] anomaly: cached+cacheWrite ` +
        `(${cached + cacheWrite}) > totalInput (${totalInput}); ` +
        `clamped ordinaryUncached to 0; customer billing unchanged.`,
    );
  }
  return {
    ordinaryUncachedInputTokens: ordinaryUncached,
    cachedInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
    toolCostUsd: tool,
    providerCogsCents: Math.round(cogsCents * 1_000_000) / 1_000_000,
    anomaly,
  };
}

/**
 * Compute customer revenue in cents and the resulting margin in cents given
 * the actual customer charge (credits) and the provider COGS (cents).
 *
 *   customerRevenueCents = actualChargeCredits × creditValueUsd × 100
 *   marginCents          = customerRevenueCents − providerCogsCents
 *
 * Margin is positive on cache hits (revenue unchanged, COGS drops); may be
 * smaller or temporarily negative on cache writes (1.25× cost on GPT-5.6+
 * if no reuse on this call). Customer billing is never reduced on cache
 * hits — see computeActualChargeCredits.
 */
export function computeMarginCents(
  actualChargeCredits: number,
  pricing: PricingSnapshot,
  providerCogsCents: number,
): { customerRevenueCents: number; marginCents: number } {
  const customerRevenueCents = Math.round(
    actualChargeCredits * pricing.creditValueUsd * 100 * 1_000_000,
  ) / 1_000_000;
  const marginCents = Math.round(
    (customerRevenueCents - providerCogsCents) * 1_000_000,
  ) / 1_000_000;
  return { customerRevenueCents, marginCents };
}

/**
 * Phase 2: max possible credit charge for a generation.
 * Used by the pre-flight check to verify the user has enough credits before
 * invoking the LLM. No minimum floor — OpenAI has no minimum per request,
 * so we don't either (per policy).
 *
 * @param estimatedInputTokens - estimated input tokens (recipe + system msg)
 * @param containerHardCap - the output hard cap for the chosen container
 * @param model - the selected generation model
 */
export function computeMaxCreditCharge(
  estimatedInputTokens: number,
  containerHardCap: number,
  model: GenerationModel,
): number {
  const inputCost = (estimatedInputTokens * model.input_credit_rate) / 1000;
  const outputCost = (containerHardCap * model.output_credit_rate) / 1000;
  return Math.ceil(inputCost + outputCost);
}

/**
 * Phase 2: actual credit charge for a completed generation.
 * Uses real input + output tokens from the LLM response. No minimum floor.
 *
 * @param inputTokens - actual input tokens used (from LLM response)
 * @param outputTokens - actual output tokens produced (from LLM response)
 * @param model - the selected generation model
 */
export function computeActualCreditCharge(
  inputTokens: number,
  outputTokens: number,
  model: GenerationModel,
): number {
  const inputCost = (inputTokens * model.input_credit_rate) / 1000;
  const outputCost = (outputTokens * model.output_credit_rate) / 1000;
  return Math.ceil(inputCost + outputCost);
}
