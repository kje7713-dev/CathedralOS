import {
  assertEquals,
  assertGreater,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  actualAiCoverBilling,
  AI_COVER_IMAGE_OUTPUT_TOKENS,
  AI_COVER_MODEL,
  AiCoverInsufficientCreditsError,
  estimateAiCoverBilling,
  publicAiCoverReservationFailureMessage,
  reserveAiCoverCredits,
  settleAiCoverCredits,
} from "./_cover_billing.ts";
import { stub } from "https://deno.land/std@0.224.0/testing/mock.ts";
import { SupabaseCreditStore } from "../generate-story/_credits.ts";

Deno.test("AI cover pricing charges exactly 20 credits", () => {
  const billing = actualAiCoverBilling(
    1000,
    AI_COVER_IMAGE_OUTPUT_TOKENS,
    "cover prompt",
  );

  // Provider usage affects telemetry only; the authoritative customer charge
  // is the fixed 20-credit AI-cover product price.
  assertEquals(billing.actualCharge, 20);
  assertGreater(billing.customerRevenueCents, billing.providerCogsCents);
  assertEquals(billing.providerCogsCents, 4.7);
});

Deno.test("AI cover preflight covers the configured portrait output budget", () => {
  const billing = estimateAiCoverBilling("A cohesive story-wide cover prompt.");
  assertEquals(billing.usage.outputTokens, AI_COVER_IMAGE_OUTPUT_TOKENS);
  assertEquals(billing.actualCharge, 20);
});

Deno.test("20-credit cover price covers stressed provider usage after discounted pack proceeds", () => {
  // Approved 400-credit pack: $14.99; assume the full 30% store fee.
  // Stress at 32K text tokens and the retired model's much larger 6,240
  // image-token budget, not merely the new ~1,400 token estimate.
  const stress = actualAiCoverBilling(32_000, 6240, "cover prompt");
  const netPackProceedsCents = 1499 / 400 * stress.actualCharge * 0.70;
  assertEquals(stress.actualCharge, 20);
  assertEquals(stress.customerRevenueCents, 100);
  assertEquals(stress.providerCogsCents, 34.72);
  assertGreater(netPackProceedsCents, stress.providerCogsCents);
});

Deno.test("AI cover billing falls back to conservative usage when provider omits it", () => {
  const billing = actualAiCoverBilling(undefined, undefined, "A short prompt");
  assertEquals(billing.usage.outputTokens, AI_COVER_IMAGE_OUTPUT_TOKENS);
  assertEquals(billing.actualCharge, 20);
});

Deno.test("AI cover reservation failures use sanitized public messages", () => {
  const providerFailure = new Error(
    "AI cover credit reservation failed: SQLSTATE 42501 secret-user-detail",
  );
  const sanitized = publicAiCoverReservationFailureMessage(providerFailure);
  assertEquals(
    sanitized,
    "AI cover credit reservation failed. Please try again later.",
  );
  assertEquals(sanitized.includes("secret-user-detail"), false);
  assertEquals(
    publicAiCoverReservationFailureMessage(
      new AiCoverInsufficientCreditsError("insufficient_credits"),
    ),
    "Not enough credits for an AI-generated cover.",
  );
});

Deno.test("AI cover reservation, settlement and telemetry all identify Sunburst", async () => {
  const reserved: Record<string, unknown>[] = [];
  const settled: Record<string, unknown>[] = [];
  const recorded: Record<string, unknown>[] = [];
  const reserve = stub(SupabaseCreditStore.prototype, "reserve", async (
    _userId,
    cost,
    _jobId,
    metadata,
  ) => {
    assertEquals(cost, 20);
    reserved.push(metadata ?? {});
    return { remainingCredits: 5, alreadyReserved: false };
  });
  const settle = stub(
    SupabaseCreditStore.prototype,
    "settleReservation",
    async (
      _userId,
      cost,
      _jobId,
      metadata,
    ) => {
      assertEquals(cost, 20);
      settled.push(metadata ?? {});
      return {
        user_id: "user",
        plan_name: "free",
        is_pro: false,
        monthly_credit_allowance: 5,
        purchased_credit_balance: 0,
        current_period_start: null,
        current_period_end: null,
        entitlement_source: "test",
        updated_at: "2026-12-15T00:00:00Z",
      };
    },
  );
  const client = {
    from(table: string) {
      assertEquals(table, "generation_usage_events");
      return {
        upsert(row: Record<string, unknown>) {
          recorded.push(row);
          return Promise.resolve({ error: null });
        },
      };
    },
  } as unknown as Parameters<typeof reserveAiCoverCredits>[0];
  try {
    const estimate = estimateAiCoverBilling("Cover prompt");
    await reserveAiCoverCredits(client, "user", "job", estimate);
    const actual = actualAiCoverBilling(1000, 2000, "Cover prompt");
    await settleAiCoverCredits(client, "user", "job", actual);
    assertEquals(AI_COVER_MODEL, "gpt-image-2.6-sunburst");
    for (const row of [...reserved, ...settled, ...recorded]) {
      assertEquals(row.model_name, AI_COVER_MODEL);
    }
    assertEquals(reserved.length, 1);
    assertEquals(settled.length, 1);
    assertEquals(recorded.length, 1);
    assertEquals(recorded[0].provider_cogs_cents, 6.5);
    assertEquals(recorded[0].output_tokens, 2000);
  } finally {
    reserve.restore();
    settle.restore();
  }
});
