import {
  assertAlmostEquals,
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { handler } from "./index.ts";
import {
  type GenerationModelStore,
  SupabaseGenerationModelStore,
} from "../generate-story/_generation_models.ts";

const mockModelStore: GenerationModelStore = {
  getEnabledModelById() {
    return Promise.resolve(null);
  },
  listEnabledModels() {
    return Promise.resolve([
      {
        id: "gpt-4o-mini",
        display_name: "GPT-4o mini",
        description: "Fast",
        input_credit_rate: 1,
        output_credit_rate: 1,
        minimum_charge_credits: 1,
        max_output_tokens: null,
        sort_order: 10,
      },
    ]);
  },
};

Deno.test("generation-models: returns only enabled model list payload", async () => {
  Deno.env.set("SUPABASE_URL", "https://fake.supabase.co");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "fake-service-role-key");

  const req = new Request("https://test.example.com/generation-models", {
    method: "GET",
  });
  const res = await handler(req, {
    modelStore: mockModelStore,
    authenticatedUserId: "00000000-0000-0000-0000-000000000001",
  });
  const body = await res.json();

  assertEquals(res.status, 200);
  assertEquals(body.status, "complete");
  assertEquals(body.models.length, 1);
  assertEquals(body.models[0].id, "gpt-4o-mini");
});

Deno.test("generation-models: reports partial xAI discovery without hiding OpenAI", async () => {
  const store: GenerationModelStore = {
    ...mockModelStore,
    getDiagnostics() {
      return {
        databaseStatus: "ok",
        xai: {
          status: "authentication_failed",
          modelIDs: [],
          checkedAt: "2026-12-10T00:00:00.000Z",
          correlationID: "corr-test",
          httpStatus: 401,
          failureCategory: "authentication_failed",
          durationMs: 42,
          cacheHit: false,
          attempts: 1,
        },
      };
    },
  };
  const res = await handler(
    new Request("https://test.example.com/generation-models"),
    {
      modelStore: store,
      authenticatedUserId: "00000000-0000-0000-0000-000000000001",
    },
  );
  const body = await res.json();
  assertEquals(body.status, "partial");
  assertEquals(body.models[0].id, "gpt-4o-mini");
  assertEquals(body.providerAvailability.xai.correlationID, "corr-test");
  assertEquals(body.providerAvailability.xai.failureCategory, "authentication_failed");
  assertEquals(body.providerAvailability.xai.httpStatus, 401);
});

Deno.test("generation-models: diagnostics expose sanitized eligibility and deployment metadata", async () => {
  Deno.env.set("DENO_DEPLOYMENT_ID", "deployment-test");
  const store: GenerationModelStore = {
    ...mockModelStore,
    listEnabledModels() {
      return Promise.resolve([
        {
          id: "gpt-4o-mini",
          display_name: "GPT-4o mini",
          description: "Fast",
          input_credit_rate: 1,
          output_credit_rate: 1,
          minimum_charge_credits: 1,
          max_output_tokens: null,
          sort_order: 10,
        },
        {
          id: "grok-4.3",
          provider: "xai",
          provider_model: "grok-4.3",
          display_name: "Grok 4.3",
          description: null,
          input_credit_rate: 1,
          output_credit_rate: 1,
          minimum_charge_credits: 1,
          max_output_tokens: null,
          sort_order: 20,
        },
      ]);
    },
    getDiagnostics() {
      return {
        databaseStatus: "ok",
        xai: {
          status: "success",
          modelIDs: ["grok-4.3"],
          checkedAt: "2026-12-10T00:00:00.000Z",
          correlationID: "corr-success",
          httpStatus: 200,
          failureCategory: null,
          durationMs: 12,
          cacheHit: false,
          attempts: 1,
        },
      };
    },
  };
  const body = await (await handler(
    new Request("https://test.example.com/generation-models"),
    { modelStore: store, authenticatedUserId: "user" },
  )).json();
  assertEquals(body.providerAvailability.xai.eligibleModelIDs, ["grok-4.3"]);
  assertEquals(
    body.providerAvailability.xai.functionVersion,
    "deployment-test",
  );
  Deno.env.delete("DENO_DEPLOYMENT_ID");
});

function rawModel(
  providerModel: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: providerModel,
    provider: "openai",
    provider_model: providerModel,
    display_name: providerModel,
    description: null,
    input_credit_rate: 1,
    output_credit_rate: 2,
    minimum_charge_credits: 0.25,
    max_output_tokens: 4096,
    sort_order: 1,
    enabled: true,
    provider_available: true,
    model_kind: "text_generation",
    pricing_state: "verified",
    pricing_verified_at: "2026-09-17T00:00:00Z",
    cache_write_pricing_required: false,
    billing_multiplier: 2,
    provider_input_usd_per_1m: 0.15,
    provider_cached_input_usd_per_1m: 0.075,
    provider_cache_write_usd_per_1m: 0.1875,
    provider_output_usd_per_1m: 0.6,
    pricing_effective_at: "2026-09-17T23:00:00Z",
    cache_mode: "implicit",
    ...overrides,
  };
}

Deno.test("generation-models: real store filters mixed invalid rows before picker payload", async () => {
  const rows = [
    rawModel("gpt-4o-mini"),
    rawModel("unpriced-model", {
      pricing_state: "unverified",
      provider_input_usd_per_1m: null,
    }),
    rawModel("disabled-model", { enabled: false }),
    rawModel("embedding-model", { model_kind: "embedding" }),
  ];
  const db = {
    from() {
      return {
        select() {
          return {
            eq(_column: string, _value: unknown) {
              return this;
            },
            order(_column: string, _options: unknown) {
              return this;
            },
            then(resolve: (value: unknown) => unknown) {
              return Promise.resolve(resolve({ data: rows, error: null }));
            },
          };
        },
      };
    },
  };
  const store = new SupabaseGenerationModelStore(db);
  const models = await store.listEnabledModels();
  assertEquals(models.map((model) => model.id), ["gpt-4o-mini"]);
});

Deno.test("generation-models: database failure is not reported as an empty successful catalog", async () => {
  const db = {
    from() {
      return {
        select() {
          return {
            eq() {
              return this;
            },
            order() {
              return this;
            },
            then(resolve: (value: unknown) => unknown) {
              return Promise.resolve(
                resolve({
                  data: null,
                  error: { message: "database unavailable" },
                }),
              );
            },
          };
        },
      };
    },
  };
  const store = new SupabaseGenerationModelStore(db, async () => {
    throw new Error("xAI should not be queried when catalog DB fails");
  }, "db-failure-test-key");
  assertEquals(await store.listEnabledModels(), []);
  assertEquals(store.getDiagnostics()?.databaseStatus, "failed");
  assertEquals(store.getDiagnostics()?.databaseFailureCategory, "query_failed");
});

Deno.test("generation-models: public rates come from canonical pricing, not legacy columns", async () => {
  const rows = [{
    id: "gpt-5.6-luna",
    provider: "openai",
    provider_model: "gpt-5.6-luna",
    display_name: "GPT-5.6 Luna",
    description: null,
    // Deliberately stale legacy values.
    input_credit_rate: 3,
    output_credit_rate: 3,
    minimum_charge_credits: 0.25,
    max_output_tokens: 4096,
    sort_order: 1,
    enabled: true,
    provider_available: true,
    model_kind: "text_generation",
    pricing_state: "verified",
    pricing_verified_at: "2026-09-18T00:00:00Z",
    cache_write_pricing_required: false,
    billing_multiplier: 4,
    provider_input_usd_per_1m: 0.2,
    provider_cached_input_usd_per_1m: 0.02,
    provider_cache_write_usd_per_1m: null,
    provider_output_usd_per_1m: 1.2,
    pricing_effective_at: "2026-09-18T00:00:00Z",
    cache_mode: "implicit",
  }];
  const db = {
    from() {
      return {
        select() {
          return {
            eq(_column: string, _value: unknown) {
              return this;
            },
            order(_column: string, _options: unknown) {
              return this;
            },
            then(resolve: (value: unknown) => unknown) {
              return Promise.resolve(resolve({ data: rows, error: null }));
            },
          };
        },
      };
    },
  };

  const models = await new SupabaseGenerationModelStore(db).listEnabledModels();
  assertAlmostEquals(models[0].input_credit_rate, 0.016);
  assertAlmostEquals(models[0].output_credit_rate, 0.096);
  assertEquals(models[0].minimum_charge_credits, 0.25);
});
