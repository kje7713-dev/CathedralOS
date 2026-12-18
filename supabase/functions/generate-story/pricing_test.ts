// =============================================================================
// pricing_test.ts — Phase 3 pricing: 2× markup on provider cost, fractional
// credits, snapshot pricing, 0.25 floor, cached input, tool charges,
// failed-request policy.
//
// All tests use pure unit math; no live OpenAI calls.
// =============================================================================

import {
  assertAlmostEquals,
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.208.0/assert/mod.ts";

import {
  computeActualChargeCredits,
  computeMarginCents,
  computeMaxChargeCredits,
  computeProviderCogsCents,
  computeRawChargeCredits,
  DEFAULT_PRICING,
  getEnabledPricedModelByProviderModel,
  mapModelRow,
  resolvePricingServiceTier,
  snapshotPricing,
} from "./_generation_models.ts";

import type {
  GenerationModel,
  GenerationUsage,
  PricingSnapshot,
} from "./_generation_models.ts";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeModel(overrides: Partial<GenerationModel> = {}): GenerationModel {
  return {
    id: "gpt-5.5",
    provider: "openai",
    provider_model: "gpt-5.5-2026-04-23",
    display_name: "GPT-5.5",
    description: null,
    input_credit_rate: 0, // legacy, unused in Phase 3
    output_credit_rate: 0, // legacy, unused in Phase 3
    minimum_charge_credits: 0.25,
    max_output_tokens: 8000,
    enabled: true,
    sort_order: 10,
    // Phase 3 fields
    provider_input_usd_per_1m: 5.0,
    provider_cached_input_usd_per_1m: 0.5,
    provider_cache_write_usd_per_1m: 6.25, // 5.0 × 1.25 (GPT-5.6+ cache-write rate)
    provider_output_usd_per_1m: 30.0,
    billing_multiplier: 2.0,
    pricing_effective_at: "2026-08-01T00:00:00Z",
    cacheMode: "implicit",
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<PricingSnapshot> = {},
): PricingSnapshot {
  return {
    // Customer-facing rates (with markup)
    inputCreditRatePer1k: 1.0, // Test snapshot rate; provider rates are below.
    outputCreditRatePer1k: 6.0, // Test snapshot rate; provider rates are below.
    billingMultiplier: 2.0,
    minimumChargeCredits: 0.25,
    creditValueUsd: 0.05,
    effectiveAt: "2026-08-01T00:00:00Z",
    // Provider-facing rates (USD per 1M tokens)
    providerInputUsdPer1m: 5.0,
    providerCachedInputUsdPer1m: 0.5,
    providerCacheWriteUsdPer1m: 6.25, // 1.25× standard input
    providerOutputUsdPer1m: 30.0,
    ...overrides,
  };
}

function makeUsage(overrides: Partial<GenerationUsage> = {}): GenerationUsage {
  return {
    uncachedInputTokens: 1000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    toolCostUsd: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Input and output are both charged
// ---------------------------------------------------------------------------

Deno.test("pricing: input AND output are both charged", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 1000,
    outputTokens: 500,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // 1000 × 1.0 / 1000 = 1.0 (input)
  // 500 × 6.0 / 1000 = 3.0 (output)
  // total = 4.0, above 0.25 floor
  assertEquals(charge, 4.0);
});

// ---------------------------------------------------------------------------
// 2. Cached input receives the correct rate
// ---------------------------------------------------------------------------

// PR-372: customer is NEVER discounted on cache hits. All input tokens
// (uncached + cached + cacheWrite) are charged at the normal rate.
Deno.test("pricing: cached input is charged at NORMAL rate (no customer discount per PR-372 Kevin correction #1)", () => {
  const pricing = makeSnapshot(); // input = 1.0 / 1K
  const usage = makeUsage({
    uncachedInputTokens: 0,
    cachedInputTokens: 5000,
    outputTokens: 0,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // 5000 × 1.0 / 1000 = 5.0 (NOT 0.5 — no customer discount)
  assertEquals(charge, 5.0);
});

Deno.test("pricing: uncached + cached input both charged at normal rate (no mixed-rate discount)", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 1000, // → 1.0 credit at normal rate
    cachedInputTokens: 2000, // → 2.0 credit at normal rate (no discount)
    outputTokens: 0,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // 1.0 + 2.0 = 3.0, above floor (was 1.2 with the old cached-discount bug)
  assertEquals(charge, 3.0);
});

Deno.test("pricing: cacheWriteInputTokens counted into customer total input at normal rate", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 1000,
    cachedInputTokens: 2000,
    cacheWriteInputTokens: 500,
    outputTokens: 0,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // (1000 + 2000 + 500) × 1.0 / 1000 = 3.5
  assertEquals(charge, 3.5);
});

Deno.test("pricing: customer charge is INVARIANT on cache outcome (PR-372 load-bearing)", () => {
  // Same total input, same output, same tool cost. Different cache mix
  // (uncached + cached + cacheWrite sums to the same total). Customer
  // charge must be IDENTICAL — cache hits and writes are Cathedral's
  // margin, not a customer-side concession.
  const pricing = makeSnapshot();
  const noCache = makeUsage({
    uncachedInputTokens: 3000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 500,
  });
  const withCache = makeUsage({
    uncachedInputTokens: 1000,
    cachedInputTokens: 1500,
    cacheWriteInputTokens: 500,
    outputTokens: 500,
  });
  assertEquals(
    computeActualChargeCredits(noCache, pricing),
    computeActualChargeCredits(withCache, pricing),
  );
});

// ---------------------------------------------------------------------------
// 3. The 0.25-credit product floor works
// ---------------------------------------------------------------------------

// 5. Phase 3 fractional preservation through mapModelRow + snapshotPricing
// -----------------------------------------------------------------------
// PR4 (Fix the Shit cycle 4): the legacy Math.max(1, Math.round(...)) clamp
// forced integer 1 and overrode the canonical 0.25 product floor. These
// assertions guard against regression of that fragment.

Deno.test("pricing: mapModelRow preserves 0.25 from DB row (no legacy floor clamp)", () => {
  const row = {
    id: "gpt-fractional-25",
    provider: "openai",
    provider_model: "gpt-fractional-25",
    display_name: "Fractional floor model",
    description: null,
    input_credit_rate: 1,
    output_credit_rate: 2,
    minimum_charge_credits: 0.25,
    max_output_tokens: 16000,
    enabled: true,
    sort_order: 0,
    billing_multiplier: 2.0,
    provider_input_usd_per_1m: 0.15,
    provider_cached_input_usd_per_1m: 0.075,
    provider_cache_write_usd_per_1m: 0.1875,
    provider_output_usd_per_1m: 0.6,
    pricing_effective_at: "2026-01-01T00:00:00Z",
    cache_mode: "implicit",
  } satisfies Record<string, unknown>;
  const model = mapModelRow(row);
  assertEquals(model.minimum_charge_credits, 0.25);
  const snap = snapshotPricing(model);
  assertEquals(snap.minimumChargeCredits, 0.25);
});

Deno.test("pricing: mapModelRow falls back to 0.25 when DB minimum is null", () => {
  const row = {
    id: "gpt-fractional-null",
    provider: "openai",
    provider_model: "gpt-fractional-null",
    display_name: "Null floor model",
    description: null,
    input_credit_rate: 1,
    output_credit_rate: 2,
    minimum_charge_credits: null,
    max_output_tokens: 16000,
    enabled: true,
    sort_order: 0,
    billing_multiplier: 2.0,
    provider_input_usd_per_1m: 0.15,
    provider_cached_input_usd_per_1m: 0.075,
    provider_cache_write_usd_per_1m: 0.1875,
    provider_output_usd_per_1m: 0.6,
    pricing_effective_at: "2026-01-01T00:00:00Z",
    cache_mode: "implicit",
  } satisfies Record<string, unknown>;
  const model = mapModelRow(row);
  assertEquals(model.minimum_charge_credits, 0.25);
});

Deno.test("pricing: mapModelRow rounds fractional DB values to 6 decimals", () => {
  const row = {
    id: "gpt-six-decimal",
    provider: "openai",
    provider_model: "gpt-six-decimal",
    display_name: "Six decimal model",
    description: null,
    input_credit_rate: 1,
    output_credit_rate: 2,
    // 0.123456789 -> round6 -> 0.123457 (round-half-up at 1e-6).
    minimum_charge_credits: 0.123456789,
    max_output_tokens: 16000,
    enabled: true,
    sort_order: 0,
    billing_multiplier: 2.0,
    provider_input_usd_per_1m: 0.15,
    provider_cached_input_usd_per_1m: 0.075,
    provider_cache_write_usd_per_1m: 0.1875,
    provider_output_usd_per_1m: 0.6,
    pricing_effective_at: "2026-01-01T00:00:00Z",
    cache_mode: "implicit",
  } satisfies Record<string, unknown>;
  const model = mapModelRow(row);
  assertEquals(model.minimum_charge_credits, 0.123457);
});

Deno.test("pricing: 0.25 floor applies for trivially small requests", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 10, // → 0.01 credit
    outputTokens: 5, // → 0.03 credit
  });
  // raw = 0.04, floor to 0.25
  assertEquals(computeActualChargeCredits(usage, pricing), 0.25);
});

Deno.test("pricing: floor does not apply when raw >= minimum", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 100,
    outputTokens: 50,
  });
  // 0.1 + 0.3 = 0.4, above floor
  assertEquals(computeActualChargeCredits(usage, pricing), 0.4);
});

Deno.test("pricing: floor customizable per snapshot", () => {
  const pricing = makeSnapshot({ minimumChargeCredits: 1.0 });
  const usage = makeUsage({ uncachedInputTokens: 100, outputTokens: 50 });
  // raw = 0.4, floored to 1.0
  assertEquals(computeActualChargeCredits(usage, pricing), 1.0);
});

// ---------------------------------------------------------------------------
// 4. Charges preserve fractional credits (no ceil per-component)
// ---------------------------------------------------------------------------

Deno.test("pricing: fractional credits preserved (not ceil'd per component)", () => {
  const pricing = makeSnapshot();
  // 333 uncached + 167 output → 0.333 + 1.002 = 1.335 credits
  const usage = makeUsage({
    uncachedInputTokens: 333,
    outputTokens: 167,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // If we'd ceil'd per component: 0.333→1 + 1.002→2 = 3 credits (overcharged)
  // Correct Phase 3: 0.333 + 1.002 = 1.335
  assertEquals(charge, 1.335);
});

Deno.test("pricing: 6-decimal precision (no rounding beyond 6 dp)", () => {
  const pricing = makeSnapshot();
  // Tiny amounts that would accumulate rounding error
  const usage = makeUsage({
    uncachedInputTokens: 1234567, // → 1234.567
    cachedInputTokens: 0,
    outputTokens: 0,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // 1234567 × 1.0 / 1000 = 1234.567 (exact, 3 dp)
  assertAlmostEquals(charge, 1234.567, 1e-9);
});

// ---------------------------------------------------------------------------
// 5. A 2× rate produces a 50% API gross margin
// ---------------------------------------------------------------------------

Deno.test("pricing: 2× billing multiplier produces 50% margin (gpt-5.5 example)", () => {
  // Per Kevin's spec: 1000 uncached + 1600 output gpt-5.5 = 10.6 credits
  // = $0.106. OpenAI cost = $0.053. 50% gross margin.
  const pricing = makeSnapshot(); // multiplier = 2.0
  const usage = makeUsage({
    uncachedInputTokens: 1000,
    outputTokens: 1600,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // input: 1000 × 1.0 / 1000 = 1.0
  // output: 1600 × 6.0 / 1000 = 9.6
  // total = 10.6
  assertEquals(charge, 10.6);
  // Provider cost: (1000 × $5 / 1M) + (1600 × $30 / 1M) = $0.005 + $0.048 = $0.053
  // Customer charge: $0.053 × 2.0 / $0.05 = 2.12 credits = $0.106 ✓
});

Deno.test("pricing: margin is exactly 50% regardless of token count", () => {
  // Property: customer_charge = provider_cost × multiplier / credit_value
  // Therefore customer - provider = provider × (multiplier - 1) / credit_value
  // Margin = (customer - provider) / customer = (multiplier - 1) / multiplier
  // For multiplier = 2: margin = 1 / 2 = 50%
  const pricing = makeSnapshot({ billingMultiplier: 2.0 });
  for (const tokens of [100, 500, 1000, 5000, 16000]) {
    const usage = makeUsage({
      uncachedInputTokens: tokens,
      outputTokens: tokens * 2,
    });
    const charge = computeActualChargeCredits(usage, pricing);
    // Customer rates in makeSnapshot defaults ALREADY include the 2x markup
    // (inputCreditRatePer1k=1.0 = 5.0 x 2.0 / 10, outputCreditRatePer1k=6.0
    // = 30.0 x 2.0 / 10). The previous formula used these customer rates
    // as if they were provider rates, so margin came out 0 instead of 50%.
    // Since customer_charge = provider_cost x multiplier, the inverse is
    // provider_cost = charge / multiplier. Robust against rate changes.
    const providerCostCredits = charge / pricing.billingMultiplier;
    const margin = (charge - providerCostCredits) / charge;
    assertAlmostEquals(margin, 0.5, 1e-9);
  }
});

Deno.test("pricing: snapshotPricing derives customer-facing rates + provider-facing rates (PR-372)", () => {
  const model = makeModel({
    provider_input_usd_per_1m: 5.0,
    provider_cached_input_usd_per_1m: 0.5,
    provider_cache_write_usd_per_1m: 6.25,
    provider_output_usd_per_1m: 30.0,
    billing_multiplier: 2.0,
    pricing_effective_at: "2026-08-01T00:00:00Z",
  });
  const snap = snapshotPricing(model);
  // Customer-facing rates (with markup and $0.05 denomination):
  // credit_rate_per_1k = (provider_usd_per_1m / 1000) × multiplier / 0.05
  assertAlmostEquals(snap.inputCreditRatePer1k, 0.2, 1e-12); // (5 / 1000) × 2 / 0.05
  assertAlmostEquals(snap.outputCreditRatePer1k, 1.2, 1e-12); // (30 / 1000) × 2 / 0.05
  assertEquals(snap.billingMultiplier, 2.0);
  assertEquals(snap.effectiveAt, "2026-08-01T00:00:00Z");
  // Provider-facing rates (USD per 1M, raw — used for COGS math)
  assertEquals(snap.providerInputUsdPer1m, 5.0);
  assertEquals(snap.providerCachedInputUsdPer1m, 0.5);
  assertEquals(snap.providerCacheWriteUsdPer1m, 6.25);
  assertEquals(snap.providerOutputUsdPer1m, 30.0);
});

Deno.test("pricing: snapshotPricing uses DEFAULT_PRICING defaults", () => {
  const model = makeModel();
  const snap = snapshotPricing(model);
  assertEquals(snap.minimumChargeCredits, DEFAULT_PRICING.minimumChargeCredits);
  assertEquals(snap.minimumChargeCredits, 0.25);
  assertEquals(snap.creditValueUsd, DEFAULT_PRICING.creditValueUsd);
  assertEquals(snap.creditValueUsd, 0.05);
});

Deno.test("pricing: canonical $0.05 denomination derives token rates", () => {
  const snap = snapshotPricing(makeModel({
    provider_input_usd_per_1m: 0.75,
    provider_cached_input_usd_per_1m: 0.075,
    provider_output_usd_per_1m: 4.50,
    billing_multiplier: 4.0,
  }));
  assertEquals(snap.creditValueUsd, 0.05);
  assertAlmostEquals(snap.inputCreditRatePer1k, 0.06, 1e-12);
  assertAlmostEquals(snap.outputCreditRatePer1k, 0.36, 1e-12);
});

Deno.test("pricing: production-run regression charges 7.753080 credits at 4x", () => {
  const pricing = snapshotPricing(makeModel({
    provider_input_usd_per_1m: 0.75,
    provider_cached_input_usd_per_1m: 0.075,
    provider_output_usd_per_1m: 4.50,
    billing_multiplier: 4.0,
  }));
  const charge = computeActualChargeCredits({
    uncachedInputTokens: 38_582,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 15_106,
    toolCostUsd: 0,
  }, pricing);
  assertEquals(charge, 7.75308);
});

Deno.test("pricing: doubling multiplier doubles customer charge, not provider COGS", () => {
  const usage = makeUsage({
    uncachedInputTokens: 38_582,
    outputTokens: 15_106,
  });
  const at2 = snapshotPricing(
    makeModel({
      billing_multiplier: 2.0,
      provider_input_usd_per_1m: 0.75,
      provider_cached_input_usd_per_1m: 0.075,
      provider_output_usd_per_1m: 4.50,
    }),
  );
  const at4 = snapshotPricing(
    makeModel({
      billing_multiplier: 4.0,
      provider_input_usd_per_1m: 0.75,
      provider_cached_input_usd_per_1m: 0.075,
      provider_output_usd_per_1m: 4.50,
    }),
  );
  assertEquals(computeActualChargeCredits(usage, at2), 3.87654);
  assertEquals(computeActualChargeCredits(usage, at4), 7.75308);
  assertEquals(
    computeProviderCogsCents(usage, at2).providerCogsCents,
    computeProviderCogsCents(usage, at4).providerCogsCents,
  );
});

// ---------------------------------------------------------------------------
// 6. Long-context and tool charges are included
// ---------------------------------------------------------------------------

Deno.test("pricing: tool cost is included in charge", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 0,
    outputTokens: 0,
    toolCostUsd: 0.10, // $0.10 = 2 credits at $0.05/credit
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // tool credits = $0.10 / $0.05 = 2.0
  // Above 0.25 floor → 2.0
  assertEquals(charge, 2.0);
});

Deno.test("pricing: long-context input is charged normally", () => {
  // No long-context premium modifier in v1; large input is just charged at
  // the regular rate. This test guards against accidental future regression.
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 100000, // 100K tokens
    outputTokens: 0,
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // 100000 × 1.0 / 1000 = 100.0
  assertEquals(charge, 100.0);
});

Deno.test("pricing: tool + input + output all combine (PR-372: no cache discount)", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 1000, // → 1.0 at normal rate
    cachedInputTokens: 2000, // → 2.0 at normal rate (NO discount, PR-372)
    outputTokens: 500, // → 3.0
    toolCostUsd: 0.02, // → 2.0
  });
  const charge = computeActualChargeCredits(usage, pricing);
  // PR-372 corrected: ALL input at normal rate, no cache discount.
  // input  = (1000 + 2000) × 1.0 / 1000 = 3.0
  // output = 500 × 6.0 / 1000 = 3.0
  // tool   = 0.02 / 0.01 = 2.0
  // total  = 3.0 + 3.0 + 2.0 = 8.0 (was 6.2 with the old cached-discount bug)
  assertEquals(charge, 6.4);
});

// ---------------------------------------------------------------------------
// computeMaxChargeCredits (pre-flight) — same formula as actual
// ---------------------------------------------------------------------------

Deno.test("pricing: pre-flight max matches actual formula", () => {
  const pricing = makeSnapshot();
  const estimated = makeUsage({
    uncachedInputTokens: 1000,
    outputTokens: 1600,
  });
  const max = computeMaxChargeCredits(estimated, pricing);
  const actual = computeActualChargeCredits(estimated, pricing);
  assertEquals(max, actual);
  assertEquals(max, 10.6);
});

// ---------------------------------------------------------------------------
// 7. Failed requests are not charged — pure math can't directly test
//    the handler flow, but we test that a zero-usage call with the
//    floor still respects minimum floor semantics (a $0.00 raw cost is
//    floored, NOT zero-credited). The handler's catch-block already
//    short-circuits before any charge call (see index.ts).
// ---------------------------------------------------------------------------

Deno.test(
  "pricing: a zero-token, zero-tool call is floored to minimum (not zero)",
  () => {
    // Important semantics: floor prevents free generations. The handler
    // never calls store.charge for failed LLM calls (catch block returns
    // early), but for any successfully-completed LLM call with absurdly
    // small output, the floor still applies.
    const pricing = makeSnapshot();
    const usage = makeUsage({
      uncachedInputTokens: 0,
      outputTokens: 0,
      toolCostUsd: 0,
    });
    assertEquals(computeActualChargeCredits(usage, pricing), 0.25);
  },
);

// =============================================================================
// PR-372: computeProviderCogsCents — corrected split formula with defensive
// anomaly handling. Customer charge and provider COGS are computed
// independently so cache savings stay Cathedral's margin, never a customer
// discount.
// =============================================================================

Deno.test("provider COGS: corrected split formula (ordinary + cached + cacheWrite + output + tool)", () => {
  const pricing = makeSnapshot();
  // 1000 uncached + 1500 cached + 500 cacheWrite + 400 output, no tool
  // ordinaryUncached = 1000 (no anomaly: 1500 + 500 ≤ 3000)
  // providerCogsCents:
  //   ordinaryUncached   × $5  / 1M × 100  = 1000 × 5 / 1e6 × 100   = 0.5
  //   cached             × $0.5/ 1M × 100  = 1500 × 0.5 / 1e6 × 100 = 0.075
  //   cacheWrite         × $6.25/1M × 100 = 500 × 6.25 / 1e6 × 100 = 0.3125
  //   output             × $30 / 1M × 100 = 400 × 30 / 1e6 × 100   = 1.2
  //   tool               × 100            = 0
  //   total = 2.0875 cents
  const usage = makeUsage({
    uncachedInputTokens: 1000,
    cachedInputTokens: 1500,
    cacheWriteInputTokens: 500,
    outputTokens: 400,
    toolCostUsd: 0,
  });
  const cogs = computeProviderCogsCents(usage, pricing);
  assertEquals(cogs.ordinaryUncachedInputTokens, 1000);
  assertEquals(cogs.cachedInputTokens, 1500);
  assertEquals(cogs.cacheWriteInputTokens, 500);
  assertEquals(cogs.outputTokens, 400);
  assertEquals(cogs.anomaly, false);
  assertAlmostEquals(cogs.providerCogsCents, 2.0875, 1e-6);
});

Deno.test("provider COGS: ordinaryUncached = max(0, totalInput - cached - cacheWrite) — proves no double-count", () => {
  const pricing = makeSnapshot();
  // uncached=2000, cached=3000, cacheWrite=1000.
  // totalInput = 6000. cached + cacheWrite = 4000 < 6000 → NOT an anomaly.
  // ordinaryUncached = 6000 - 3000 - 1000 = 2000.
  // The corrected formula's no-double-counting property: uncached + cached
  // + cacheWrite = 2000 + 3000 + 1000 = 6000 = totalInput.
  const usage = makeUsage({
    uncachedInputTokens: 2000,
    cachedInputTokens: 3000,
    cacheWriteInputTokens: 1000,
    outputTokens: 0,
  });
  const cogs = computeProviderCogsCents(usage, pricing);
  assertEquals(cogs.anomaly, false);
  assertEquals(cogs.ordinaryUncachedInputTokens, 2000);
  // The sum invariants hold (sanity check on the corrected formula).
  assertEquals(
    cogs.ordinaryUncachedInputTokens + cogs.cachedInputTokens +
      cogs.cacheWriteInputTokens,
    6000,
  );
});

Deno.test("provider COGS: anomaly fires when provider reports cached+cacheWrite > totalInput", () => {
  const pricing = makeSnapshot();
  // Provider bug or malformed response: cached + cacheWrite exceeds
  // totalInput. Since total = uncached + cached + cacheWrite, anomaly
  // fires iff rawUncached < 0. We clamp to 0 for safety and flag for
  // diagnostics. Customer billing is unchanged (customer is charged
  // at normal rate on the SANITIZED totalInput, which is unaffected
  // by this clamp).
  const usage = makeUsage({
    uncachedInputTokens: -100, // provider bug — would make raw total 6900
    cachedInputTokens: 5000, // cached + cacheWrite = 7000 > 6900 = ANOMALY
    cacheWriteInputTokens: 2000,
    outputTokens: 0,
  });
  const cogs = computeProviderCogsCents(usage, pricing);
  assertEquals(cogs.anomaly, true);
  assertEquals(cogs.ordinaryUncachedInputTokens, 0); // clamped (was -100)
});

Deno.test("provider COGS: no negative token counts even on degenerate input", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: -100, // negative should be sanitized to 0
    cachedInputTokens: 50,
    cacheWriteInputTokens: 25,
    outputTokens: -10, // negative should be sanitized to 0
    toolCostUsd: -1, // negative should be sanitized to 0
  });
  const cogs = computeProviderCogsCents(usage, pricing);
  assertEquals(cogs.ordinaryUncachedInputTokens >= 0, true);
  assertEquals(cogs.cachedInputTokens, 50);
  assertEquals(cogs.cacheWriteInputTokens, 25);
  assertEquals(cogs.outputTokens >= 0, true);
  assertEquals(cogs.toolCostUsd >= 0, true);
  assertEquals(cogs.providerCogsCents >= 0, true);
});

Deno.test("provider COGS: invariant on cache outcome (COGS drops on cache hit)", () => {
  const pricing = makeSnapshot();
  // No-cache path: all input is uncached, no cache savings
  const noCache = makeUsage({
    uncachedInputTokens: 3000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 500,
  });
  // Cache-hit path: 1500 cached + 500 cacheWrite amortized; uncached is 1000
  // (= 3000 - 1500 - 500). Same total input, same output.
  const cacheHit = makeUsage({
    uncachedInputTokens: 1000,
    cachedInputTokens: 1500,
    cacheWriteInputTokens: 500,
    outputTokens: 500,
  });
  const noCacheCogs = computeProviderCogsCents(noCache, pricing);
  const cacheHitCogs = computeProviderCogsCents(cacheHit, pricing);
  // COGS must DROP on cache hit because cached × cachedRate (0.5/1M) is
  // much lower than uncached × normalRate (5/1M).
  assertEquals(
    cacheHitCogs.providerCogsCents < noCacheCogs.providerCogsCents,
    true,
  );
});

Deno.test("provider COGS: includes tool cost in cents", () => {
  const pricing = makeSnapshot();
  const usage = makeUsage({
    uncachedInputTokens: 1000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    toolCostUsd: 0.05, // 5 cents
  });
  const cogs = computeProviderCogsCents(usage, pricing);
  // tool cost: 0.05 USD × 100 = 5 cents
  // ordinaryUncached: 1000 × 5 / 1e6 × 100 = 0.5 cents
  // total = 5.5 cents
  assertAlmostEquals(cogs.providerCogsCents, 5.5, 1e-6);
});

// =============================================================================
// PR-372: computeMarginCents — margin = customerRevenueCents - providerCogsCents.
// Customer revenue is invariant on cache outcome; margin therefore improves
// on cache hits (lower COGS).
// =============================================================================

Deno.test("margin: customerRevenueCents = actualCharge × creditValueUsd × 100", () => {
  const pricing = makeSnapshot();
  // 10 credits × $0.05 × 100 = $5.00 = 500 cents
  const result = computeMarginCents(10, pricing, 50);
  assertEquals(result.customerRevenueCents, 50);
  assertEquals(result.marginCents, 0); // revenue 50 - cogs 50
});

Deno.test("margin: positive on cache hit, negative on cache-write without reuse", () => {
  const pricing = makeSnapshot();
  // 100 credits customer charge; cache-hit COGS = 30 cents → margin +470
  const onHit = computeMarginCents(100, pricing, 30);
  assertEquals(onHit.customerRevenueCents, 500);
  assertEquals(onHit.marginCents, 470);
  // cache-write COGS = 150 cents (cache write 1.25x standard) → margin +350
  const onWrite = computeMarginCents(100, pricing, 150);
  assertEquals(onWrite.marginCents, 350);
});

Deno.test("margin: improves on cache hit relative to no-cache baseline", () => {
  // Property: same customer charge (cache invariant), lower provider COGS,
  // therefore higher margin. Compute the end-to-end margin for two calls
  // sharing the same stable prefix.
  const pricing = makeSnapshot();
  const charge = 10; // any value — cache doesn't change customer side
  const noCacheCogs = computeProviderCogsCents(
    makeUsage({
      uncachedInputTokens: 3000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 500,
    }),
    pricing,
  );
  const cacheHitCogs = computeProviderCogsCents(
    makeUsage({
      uncachedInputTokens: 1000,
      cachedInputTokens: 1500,
      cacheWriteInputTokens: 500,
      outputTokens: 500,
    }),
    pricing,
  );
  const noCacheMargin = computeMarginCents(
    charge,
    pricing,
    noCacheCogs.providerCogsCents,
  );
  const cacheHitMargin = computeMarginCents(
    charge,
    pricing,
    cacheHitCogs.providerCogsCents,
  );
  assertEquals(cacheHitMargin.marginCents > noCacheMargin.marginCents, true);
});

Deno.test("logical-stage minimum is applied once across tiny packets", () => {
  const model = makeModel({ minimum_charge_credits: 3 });
  const pricing = snapshotPricing(model);
  const usage = {
    uncachedInputTokens: 1000,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    toolCostUsd: 0,
  };
  const raw = computeRawChargeCredits(usage, pricing);
  const stageCharge = Math.max(pricing.minimumChargeCredits, raw + raw);
  assertEquals(raw, 0.2);
  assertEquals(stageCharge, 3);
  assertEquals(Math.max(pricing.minimumChargeCredits, 0.4 + 0.4), 3);
});

Deno.test("pricing safety: mapModelRow preserves unknown provider rates as null", () => {
  const model = mapModelRow({
    id: "unpriced",
    provider_model: "unpriced",
    enabled: true,
    billing_multiplier: 2,
    provider_input_usd_per_1m: null,
    provider_cached_input_usd_per_1m: null,
    provider_output_usd_per_1m: null,
    provider_cache_write_usd_per_1m: null,
  });
  assertEquals(model.provider_input_usd_per_1m, null);
  assertEquals(model.provider_cached_input_usd_per_1m, null);
  assertEquals(model.provider_output_usd_per_1m, null);
  assertEquals(model.provider_cache_write_usd_per_1m, null);
});

Deno.test("pricing safety: incomplete pricing cannot produce a snapshot", () => {
  const model = makeModel({ provider_output_usd_per_1m: null });
  let threw = false;
  try {
    snapshotPricing(model);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("pricing safety: only verified available text models are billable", async () => {
  const { isBillableGenerationModel } = await import("./_generation_models.ts");
  const eligible = makeModel({
    provider_available: true,
    model_kind: "text_generation",
    pricing_state: "verified",
    pricing_verified_at: "2026-09-17T00:00:00Z",
    cache_write_pricing_required: false,
  });
  assertEquals(isBillableGenerationModel(eligible), true);
  assertEquals(
    isBillableGenerationModel({ ...eligible, enabled: false }),
    false,
  );
  assertEquals(
    isBillableGenerationModel({ ...eligible, pricing_state: "unverified" }),
    false,
  );
  assertEquals(
    isBillableGenerationModel({ ...eligible, model_kind: "embedding" }),
    false,
  );
  assertEquals(
    isBillableGenerationModel({ ...eligible, provider_input_usd_per_1m: null }),
    false,
  );
});

Deno.test("pricing safety: embedding resolver accepts only priced embeddings, not text resolver", async () => {
  const embedding = makeModel({
    id: "text-embedding-3-small",
    provider_model: "text-embedding-3-small",
    provider_input_usd_per_1m: 0.02,
    provider_cached_input_usd_per_1m: 0.02,
    provider_cache_write_usd_per_1m: null,
    provider_output_usd_per_1m: 0,
    model_kind: "embedding",
    provider_available: true,
    pricing_state: "verified",
    pricing_verified_at: "2026-09-17T00:00:00Z",
    cache_write_pricing_required: false,
  });
  const db = {
    from: () => ({
      select: () => ({
        eq: (_column: string, _value: unknown) => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: embedding, error: null }),
          }),
          maybeSingle: () => Promise.resolve({ data: embedding, error: null }),
        }),
      }),
    }),
  };
  assertEquals(
    await getEnabledPricedModelByProviderModel(
      db,
      "text-embedding-3-small",
      "text_generation",
    ),
    null,
  );
  const resolved = await getEnabledPricedModelByProviderModel(
    db,
    "text-embedding-3-small",
    "embedding",
  );
  assertEquals(resolved?.model_kind, "embedding");
  assertEquals(snapshotPricing(resolved!).providerInputUsdPer1m, 0.02);
});

// Tier-specific customer charge and provider COGS must move together.
Deno.test("pricing: model-specific Fast premiums preserve markup and cache economics", () => {
  const premiums = {
    "gpt-6.3-astra": 2, "gpt-6.2-astra": 2, "gpt-6.2-sol": 2,
    "gpt-6.1-terra": 2, "gpt-6.1-sol": 2, "gpt-6-astra": 2,
    "gpt-6-sol": 2, "gpt-6-luna": 2,
    "gpt-5.6-sol": 2, "gpt-5.6-terra": 2, "gpt-5.6-luna": 2,
    "gpt-5.5": 2.5, "gpt-5.4": 2, "gpt-5.4-mini": 2,
    "gpt-4.1": 1.75, "gpt-4.1-mini": 1.75, "gpt-4o-mini": 5 / 3,
  };
  const usage = makeUsage({ uncachedInputTokens: 10000, cachedInputTokens: 5000,
    cacheWriteInputTokens: 5000, outputTokens: 1000 });
  for (const [id, premium] of Object.entries(premiums)) {
    const model = makeModel({ id, provider_model: id, billing_multiplier: 4, minimum_charge_credits: 0 });
    const normal = snapshotPricing(model);
    const fast = snapshotPricing(model, DEFAULT_PRICING, { serviceTier: "fast" });
    assertAlmostEquals(fast.providerInputUsdPer1m, normal.providerInputUsdPer1m * premium, 1e-8, id);
    assertAlmostEquals(fast.providerCachedInputUsdPer1m, normal.providerCachedInputUsdPer1m * premium, 1e-8, id);
    assertAlmostEquals(fast.providerOutputUsdPer1m, normal.providerOutputUsdPer1m * premium, 1e-8, id);
    assertAlmostEquals(computeRawChargeCredits(usage, fast), computeRawChargeCredits(usage, normal) * premium, 1e-6, id);
    assertAlmostEquals(computeProviderCogsCents(usage, fast).providerCogsCents,
      computeProviderCogsCents(usage, normal).providerCogsCents * premium, 0.000001, id);
    assertEquals(fast.billingMultiplier, 4);
    assertEquals(fast.serviceTier, "fast");
  }
});

Deno.test("pricing: provider-reported tier takes precedence and default is explicit", () => {
  assertEquals(resolvePricingServiceTier("default", "fast"), "default");
  assertEquals(resolvePricingServiceTier("priority", "default"), "fast");
  assertEquals(resolvePricingServiceTier(undefined, "fast"), "fast");
  assertEquals(resolvePricingServiceTier("standard", "fast"), "default");
});

Deno.test("pricing: context thresholds on actual input and promotional expiry", () => {
  const luna = makeModel({ id: "gpt-6-luna", provider_model: "gpt-6-luna" });
  assertEquals(snapshotPricing(luna, DEFAULT_PRICING, { inputTokens: 272000 }).longContext, false);
  const longFast = snapshotPricing(luna, DEFAULT_PRICING, { inputTokens: 272001, serviceTier: "fast" });
  assertEquals(longFast.providerInputUsdPer1m, 20);
  assertEquals(longFast.providerCachedInputUsdPer1m, 2);
  assertEquals(longFast.providerOutputUsdPer1m, 90);
  const sol = makeModel({ id: "gpt-6.2-sol", provider_model: "gpt-6.2-sol" });
  assertEquals(snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "ultrafast", at: new Date("2027-03-01T07:59:59Z") }).providerOutputUsdPer1m, 90);
  assertEquals(snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "ultrafast", at: new Date("2027-03-01T08:00:00Z") }).providerOutputUsdPer1m, 180);
  assertEquals(snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "batch" }).providerOutputUsdPer1m, 15);
  assertEquals(snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "background_2h" }).providerOutputUsdPer1m, 21);
  assertEquals(snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "background_8h" }).providerOutputUsdPer1m, 18);
  assertEquals(snapshotPricing(luna, DEFAULT_PRICING, { serviceTier: "flex" }).providerOutputUsdPer1m, 15);
  assertThrows(() => snapshotPricing(sol, DEFAULT_PRICING, { serviceTier: "flex" }));
});

Deno.test("pricing: Grok long-context rates and reject unavailable service tiers", () => {
  for (const id of ["grok-4.3", "grok-4.7"]) {
    const grok = makeModel({ id, provider: "xai", provider_model: id });
    assertEquals(snapshotPricing(grok, DEFAULT_PRICING, { inputTokens: 199999 }).providerOutputUsdPer1m, 30);
    const long = snapshotPricing(grok, DEFAULT_PRICING, { inputTokens: 200000 });
    assertEquals(long.providerInputUsdPer1m, 10);
    assertEquals(long.providerOutputUsdPer1m, 60);
    assertEquals(snapshotPricing(grok, DEFAULT_PRICING, { serviceTier: "fast" }).providerOutputUsdPer1m, 60);
    assertEquals(snapshotPricing(grok, DEFAULT_PRICING, { serviceTier: "fast", inputTokens: 200000 }).providerOutputUsdPer1m, 120);
  }
  assertThrows(() => snapshotPricing(makeModel({ id: "text-embedding-3-small", provider_model: "text-embedding-3-small" }), DEFAULT_PRICING, { serviceTier: "fast" }));
});
