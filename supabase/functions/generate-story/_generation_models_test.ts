import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { SupabaseGenerationModelStore } from "./_generation_models.ts";

const grokRow = {
  id: "grok-4.3",
  provider: "xai",
  provider_model: "grok-4.3",
  display_name: "Grok 4.3",
  description: null,
  input_credit_rate: 1,
  output_credit_rate: 1,
  minimum_charge_credits: 0.25,
  max_output_tokens: null,
  enabled: true,
  sort_order: 65,
  provider_available: false,
  model_kind: "text_generation",
  pricing_state: "verified",
  pricing_verified_at: "2026-12-08T00:00:00Z",
  billing_multiplier: 4,
  provider_input_usd_per_1m: 1.25,
  provider_cached_input_usd_per_1m: 0.2,
  provider_output_usd_per_1m: 2.5,
  pricing_effective_at: "2026-12-08T00:00:00Z",
  cache_mode: "none",
  cache_write_pricing_required: false,
};

function dbFor(row: Record<string, unknown>) {
  const query: any = {
    select: () => query,
    eq: () => query,
    order: () => query,
    maybeSingle: async () => ({ data: row, error: null }),
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [row], error: null }).then(resolve),
  };
  return { from: () => query };
}

Deno.test("xAI catalog eligibility is key and Models-API driven", async () => {
  let seen: Request | undefined;
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seen = new Request(input, init);
    return new Response(JSON.stringify({ data: [{ id: "grok-4.3" }] }), {
      status: 200,
    });
  };
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    fetchImpl,
    "test-key",
  );
  assertEquals((await store.getEnabledModelById("grok-4.3"))?.id, "grok-4.3");
  assertEquals(seen?.url, "https://api.x.ai/v1/models");
  assertEquals(seen?.headers.get("authorization"), "Bearer test-key");
});

Deno.test("xAI catalog remains unavailable without a key", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ data: [{ id: "grok-4.3" }] }), {
      status: 200,
    });
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    fetchImpl,
    undefined,
  );
  assertEquals(await store.getEnabledModelById("grok-4.3"), null);
});

Deno.test("xAI discovery is shared, bounded by cache, and recovers after malformed data", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({ nope: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [{ id: "grok-4.3" }] }), {
      status: 200,
    });
  };
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    fetchImpl,
    "test-key",
  );
  assertEquals(await store.getEnabledModelById("grok-4.3"), null);
  assertEquals((await store.getEnabledModelById("grok-4.3"))?.id, "grok-4.3");
  assertEquals(calls, 2);
});

Deno.test("xAI discovery does not issue a request for a missing key", async () => {
  let calls = 0;
  const store = new SupabaseGenerationModelStore(dbFor(grokRow), async () => {
    calls++;
    return new Response(JSON.stringify({ data: [{ id: "grok-4.3" }] }), {
      status: 200,
    });
  }, undefined);
  await store.listEnabledModels();
  assertEquals(calls, 0);
});

Deno.test("xAI discovery distinguishes authentication failure from an empty catalog", async () => {
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    `auth-failure-${crypto.randomUUID()}`,
  );
  assertEquals(await store.getEnabledModelById("grok-4.3"), null);
  assertEquals(store.getDiagnostics()?.xai?.status, "authentication_failed");
  assertEquals(store.getDiagnostics()?.xai?.httpStatus, 401);
});

Deno.test("xAI transient failure is retried once and successful discovery exposes both exact IDs", async () => {
  let calls = 0;
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    async () => {
      calls++;
      if (calls === 1) return new Response("upstream", { status: 503 });
      return new Response(
        JSON.stringify({ data: [{ id: "grok-4.3" }, { id: "grok-4.7" }] }),
        { status: 200 },
      );
    },
    `retry-${crypto.randomUUID()}`,
  );
  assertEquals(
    (await store.getEnabledModelById("grok-4.3"))?.provider_model,
    "grok-4.3",
  );
  assertEquals(calls, 2);
  assertEquals(store.getDiagnostics()?.xai?.status, "success");
  assertEquals(store.getDiagnostics()?.xai?.modelIDs, ["grok-4.3", "grok-4.7"]);
});
