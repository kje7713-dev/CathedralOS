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
  return dbForRows([row]);
}

function dbForRows(rows: Record<string, unknown>[]) {
  const query: any = {
    select: () => query,
    eq: () => query,
    order: () => query,
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: rows, error: null }).then(resolve),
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

Deno.test("catalog evaluation performs one discovery operation for all xAI rows", async () => {
  let calls = 0;
  const rows = [
    grokRow,
    { ...grokRow, id: "grok-4.7", provider_model: "grok-4.7", sort_order: 66 },
  ];
  const store = new SupabaseGenerationModelStore(
    dbForRows(rows),
    async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ id: "grok-4.3" }, { id: "grok-4.7" }] }), { status: 200 });
    },
    `catalog-one-operation-${crypto.randomUUID()}`,
  );
  assertEquals((await store.listEnabledModels()).map((model) => model.id), ["grok-4.3", "grok-4.7"]);
  assertEquals(calls, 1);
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

Deno.test("xAI discovery distinguishes a successful empty catalog from a failed request", async () => {
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    `empty-${crypto.randomUUID()}`,
  );
  assertEquals(await store.getEnabledModelById("grok-4.3"), null);
  assertEquals(store.getDiagnostics()?.xai?.status, "success");
  assertEquals(store.getDiagnostics()?.xai?.modelIDs, []);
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

Deno.test("xAI discovery classifies HTTP, transport, timeout, and schema failures without leaking bodies", async () => {
  const cases: Array<
    {
      name: string;
      response?: Response;
      error?: Error;
      expected: string;
      calls: number;
    }
  > = [
    {
      name: "400",
      response: new Response("bad request", { status: 400 }),
      expected: "permanent_request_failure",
      calls: 1,
    },
    {
      name: "408",
      response: new Response("request timeout", { status: 408 }),
      expected: "timeout",
      calls: 2,
    },
    {
      name: "404",
      response: new Response("missing endpoint", { status: 404 }),
      expected: "endpoint_not_found",
      calls: 1,
    },
    {
      name: "403",
      response: new Response("secret upstream body", { status: 403 }),
      expected: "permission_denied",
      calls: 1,
    },
    {
      name: "429",
      response: new Response("rate limited", { status: 429 }),
      expected: "rate_limited",
      calls: 2,
    },
    {
      name: "500",
      response: new Response("provider failure", { status: 500 }),
      expected: "provider_failure",
      calls: 2,
    },
    {
      name: "network",
      error: new Error("socket failed"),
      expected: "network_failure",
      calls: 2,
    },
    {
      name: "timeout",
      error: new DOMException("aborted", "AbortError"),
      expected: "timeout",
      calls: 2,
    },
    {
      name: "json",
      response: new Response("not json", { status: 200 }),
      expected: "malformed_response",
      calls: 1,
    },
    {
      name: "schema",
      response: new Response(JSON.stringify({ data: [{ id: 7 }] }), {
        status: 200,
      }),
      expected: "incompatible_response",
      calls: 1,
    },
    {
      name: "empty-model-id",
      response: new Response(JSON.stringify({ data: [{ id: "  " }] }), {
        status: 200,
      }),
      expected: "incompatible_response",
      calls: 1,
    },
  ];
  for (const testCase of cases) {
    let calls = 0;
    const store = new SupabaseGenerationModelStore(
      dbFor(grokRow),
      async () => {
        calls++;
        if (testCase.error) throw testCase.error;
        return testCase.response!;
      },
      `classification-${testCase.name}-${crypto.randomUUID()}`,
    );
    assertEquals(await store.getEnabledModelById("grok-4.3"), null);
    assertEquals(store.getDiagnostics()?.xai?.status, testCase.expected);
    assertEquals(calls, testCase.calls);
  }
});

Deno.test("xAI discovery deduplicates concurrent rows and invalidates positive cache on credential rotation", async () => {
  let calls = 0;
  let activeKey = "first-key";
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls++;
    const authorization = new Request(input, init).headers.get("authorization");
    return new Response(
      JSON.stringify({
        data: [{
          id: authorization === "Bearer first-key" ? "grok-4.3" : "grok-4.7",
        }],
      }),
      { status: 200 },
    );
  };
  const first = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    fetchImpl,
    activeKey,
  );
  const second = new SupabaseGenerationModelStore(
    dbFor({ ...grokRow, id: "grok-4.7", provider_model: "grok-4.7" }),
    fetchImpl,
    activeKey,
  );
  await Promise.all([
    first.getEnabledModelById("grok-4.3"),
    second.getEnabledModelById("grok-4.7"),
  ]);
  assertEquals(calls, 1);
  activeKey = "rotated-key";
  const rotated = new SupabaseGenerationModelStore(
    dbFor({ ...grokRow, id: "grok-4.7", provider_model: "grok-4.7" }),
    fetchImpl,
    activeKey,
  );
  assertEquals(
    (await rotated.getEnabledModelById("grok-4.7"))?.provider_model,
    "grok-4.7",
  );
  assertEquals(calls, 2);
});

Deno.test("live-discovered Grok resolution preserves provider identity and verified pricing", async () => {
  const store = new SupabaseGenerationModelStore(
    dbFor(grokRow),
    async () =>
      new Response(JSON.stringify({ data: [{ id: "grok-4.3" }] }), {
        status: 200,
      }),
    `identity-${crypto.randomUUID()}`,
  );
  const model = await store.getEnabledModelById("grok-4.3");
  assertEquals(model?.id, "grok-4.3");
  assertEquals(model?.provider, "xai");
  assertEquals(model?.provider_model, "grok-4.3");
  assertEquals(model?.provider_available, false);
  assertEquals(model?.pricing_state, "verified");
});
