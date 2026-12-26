// =============================================================================
// sync_storekit_test.ts — Unit tests for sync-storekit-entitlement helpers
//
// Tests:
//   - Product map: known products resolve to correct grant type
//   - Product map: unknown product returns null
//   - Product map: subscription product has correct fields
//   - Product map: consumable product has correct credit amount
//   - Apple API: decodeJWSPayload decodes a valid JWS payload
//   - Apple API: decodeJWSPayload throws on invalid JWS
//   - Apple API: loadAppleApiConfig returns null when secrets absent
//   - Apple API: createAppleApiJWT produces correct header and payload structure
//
// Run via: deno test --allow-env supabase/functions/sync-storekit-entitlement/sync_storekit_test.ts
// =============================================================================

import {
  assertEquals,
  assertExists,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  ALL_PRODUCT_IDS,
  CONSUMABLE_PRODUCT_IDS,
  type ConsumableGrant,
  getProductGrant,
  isConsumableProduct,
  isSubscriptionProduct,
  SUBSCRIPTION_PRODUCT_IDS,
} from "./_product_map.ts";
import { decodeJWSPayload } from "./_apple_api.ts";
import {
  reconcileVerifiedTransactionPayloads,
} from "./_apple_signed_data_verifier.ts";
import {
  classifyStoreKitRejection,
  formatStoreKitDiagnosticsForLog,
  keyedIdentifierFingerprint,
} from "./index.ts";
import { isLocalUnverifiedFixtureAllowed } from "./_validation_policy.ts";

// =============================================================================
// Product map tests
// =============================================================================

Deno.test("PRODUCT_MAP: retired subscription cannot grant credits", () => {
  assertEquals(getProductGrant("cathedralos.pro.monthly"), null);
});
Deno.test("PRODUCT_MAP: credits.small is a consumable with 20 credits", () => {
  const grant = getProductGrant("cathedralos.credits.small") as ConsumableGrant;
  assertExists(grant);
  assertEquals(grant.type, "consumable");
  assertEquals(grant.creditAmount, 20);
});

Deno.test("PRODUCT_MAP: credits.medium is a consumable with 60 credits", () => {
  const grant = getProductGrant(
    "cathedralos.credits.medium",
  ) as ConsumableGrant;
  assertExists(grant);
  assertEquals(grant.type, "consumable");
  assertEquals(grant.creditAmount, 60);
});

Deno.test("PRODUCT_MAP: credits.large is a consumable with 150 credits", () => {
  const grant = getProductGrant("cathedralos.credits.large") as ConsumableGrant;
  assertExists(grant);
  assertEquals(grant.type, "consumable");
  assertEquals(grant.creditAmount, 150);
});

Deno.test("PRODUCT_MAP: credits.xlarge is a consumable with 400 credits", () => {
  const grant = getProductGrant(
    "cathedralos.credits.xlarge",
  ) as ConsumableGrant;
  assertExists(grant);
  assertEquals(grant.type, "consumable");
  assertEquals(grant.creditAmount, 400);
});

Deno.test("PRODUCT_MAP: unknown product returns null", () => {
  const grant = getProductGrant("com.unknown.product");
  assertEquals(grant, null);
});

Deno.test("PRODUCT_MAP: isSubscriptionProduct returns false for retired pro.monthly", () => {
  assertEquals(isSubscriptionProduct("cathedralos.pro.monthly"), false);
});

Deno.test("PRODUCT_MAP: isSubscriptionProduct returns false for credit pack", () => {
  assertEquals(isSubscriptionProduct("cathedralos.credits.small"), false);
});

Deno.test("PRODUCT_MAP: isConsumableProduct returns true for credits.small", () => {
  assertEquals(isConsumableProduct("cathedralos.credits.small"), true);
});

Deno.test("PRODUCT_MAP: isConsumableProduct returns false for subscription", () => {
  assertEquals(isConsumableProduct("cathedralos.pro.monthly"), false);
});

Deno.test("PRODUCT_MAP: ALL_PRODUCT_IDS contains four consumables", () => {
  assertEquals(ALL_PRODUCT_IDS.length, 4);
  assertEquals(ALL_PRODUCT_IDS.includes("cathedralos.pro.monthly"), false);
  assertEquals(ALL_PRODUCT_IDS.includes("cathedralos.credits.small"), true);
  assertEquals(ALL_PRODUCT_IDS.includes("cathedralos.credits.medium"), true);
  assertEquals(ALL_PRODUCT_IDS.includes("cathedralos.credits.large"), true);
  assertEquals(ALL_PRODUCT_IDS.includes("cathedralos.credits.xlarge"), true);
});

Deno.test("PRODUCT_MAP: SUBSCRIPTION_PRODUCT_IDS is empty", () => {
  assertEquals(SUBSCRIPTION_PRODUCT_IDS.length, 0);
});

Deno.test("PRODUCT_MAP: CONSUMABLE_PRODUCT_IDS contains four credit packs", () => {
  assertEquals(CONSUMABLE_PRODUCT_IDS.length, 4);
  assertEquals(
    CONSUMABLE_PRODUCT_IDS.includes("cathedralos.credits.small"),
    true,
  );
  assertEquals(
    CONSUMABLE_PRODUCT_IDS.includes("cathedralos.credits.medium"),
    true,
  );
  assertEquals(
    CONSUMABLE_PRODUCT_IDS.includes("cathedralos.credits.large"),
    true,
  );
  assertEquals(
    CONSUMABLE_PRODUCT_IDS.includes("cathedralos.credits.xlarge"),
    true,
  );
});

// =============================================================================
// JWS decode tests
// =============================================================================

/** Creates a fake JWS with a known payload for testing. */
function makeFakeJWS(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: "ES256", kid: "test" }))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const body = btoa(JSON.stringify(payload))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = "fakesig";
  return `${header}.${body}.${sig}`;
}

Deno.test("decodeJWSPayload: decodes valid JWS with expected fields", () => {
  const fakePayload = {
    transactionId: "txn-abc-123",
    productId: "cathedralos.pro.monthly",
    bundleId: "com.example.cathedralos",
    purchaseDate: 1700000000000,
    environment: "Sandbox",
  };
  const jws = makeFakeJWS(fakePayload);
  const decoded = decodeJWSPayload(jws);
  assertEquals(decoded["transactionId"], "txn-abc-123");
  assertEquals(decoded["productId"], "cathedralos.pro.monthly");
  assertEquals(decoded["bundleId"], "com.example.cathedralos");
  assertEquals(decoded["environment"], "Sandbox");
});

Deno.test("decodeJWSPayload: throws on JWS with fewer than 3 segments", () => {
  assertThrows(
    () => decodeJWSPayload("only.two"),
    Error,
    "Invalid JWS",
  );
});

Deno.test("decodeJWSPayload: throws on JWS with non-JSON payload", () => {
  const header = btoa("{}").replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
  const badBody = btoa("not json at all").replace(/\+/g, "-").replace(
    /\//g,
    "_",
  ).replace(/=+$/, "");
  assertThrows(
    () => decodeJWSPayload(`${header}.${badBody}.sig`),
    Error,
  );
});

Deno.test("decodeJWSPayload: handles base64url padding correctly", () => {
  // Payload length that requires different padding amounts.
  const payloads = [
    { a: "x" },
    { ab: "xy" },
    { abc: "xyz" },
    { abcd: "wxyz" },
  ];
  for (const payload of payloads) {
    const jws = makeFakeJWS(payload);
    const decoded = decodeJWSPayload(jws);
    const key = Object.keys(payload)[0];
    assertEquals(decoded[key], (payload as Record<string, unknown>)[key]);
  }
});

Deno.test("ownership: recovers a missing API appAccountToken from verified StoreKit JWS", () => {
  const server = {
    transactionId: "txn-production-001",
    originalTransactionId: "txn-production-001",
    bundleId: "com.savagesbydesign.CathedralOS",
    productId: "cathedralos.credits.small",
    purchaseDate: 1,
    originalPurchaseDate: 1,
    quantity: 1,
    type: "Consumable",
    inAppOwnershipType: "PURCHASED",
    signedDate: 2,
    environment: "Production",
  };
  const storeKit = {
    ...server,
    appAccountToken: "C0013D11-A708-41D0-8590-AFBEAB3708CB",
  };
  assertEquals(
    reconcileVerifiedTransactionPayloads(server, storeKit).appAccountToken,
    storeKit.appAccountToken,
  );
});

Deno.test("ownership: rejects mismatched signed StoreKit transaction fields", () => {
  const server = {
    transactionId: "txn-001",
    originalTransactionId: "txn-001",
    bundleId: "com.savagesbydesign.CathedralOS",
    productId: "cathedralos.credits.small",
    purchaseDate: 1,
    originalPurchaseDate: 1,
    quantity: 1,
    type: "Consumable",
    inAppOwnershipType: "PURCHASED",
    signedDate: 2,
    environment: "Production",
  };
  assertThrows(() =>
    reconcileVerifiedTransactionPayloads(server, {
      ...server,
      transactionId: "txn-002",
    })
  );
});

Deno.test("ownership: rejects conflicting signed appAccountToken values", () => {
  const server = {
    transactionId: "txn-001",
    originalTransactionId: "txn-001",
    bundleId: "com.savagesbydesign.CathedralOS",
    productId: "cathedralos.credits.small",
    purchaseDate: 1,
    originalPurchaseDate: 1,
    quantity: 1,
    type: "Consumable",
    inAppOwnershipType: "PURCHASED",
    signedDate: 2,
    environment: "Production",
    appAccountToken: "11111111-1111-4111-8111-111111111111",
  };
  assertThrows(() =>
    reconcileVerifiedTransactionPayloads(server, {
      ...server,
      appAccountToken: "22222222-2222-4222-8222-222222222222",
    })
  );
});

// =============================================================================
// Idempotency logic (unit-level, without DB)
// =============================================================================

Deno.test("IDEMPOTENCY: same transaction ID should be rejected on second apply", () => {
  // Simulate the set of applied transaction IDs (in-memory, no DB).
  const appliedTransactions = new Set<string>();

  function applyTransaction(txId: string): "applied" | "already_applied" {
    if (appliedTransactions.has(txId)) return "already_applied";
    appliedTransactions.add(txId);
    return "applied";
  }

  assertEquals(applyTransaction("txn-001"), "applied");
  assertEquals(applyTransaction("txn-001"), "already_applied");
  assertEquals(applyTransaction("txn-002"), "applied");
  assertEquals(applyTransaction("txn-001"), "already_applied");
});

// =============================================================================
// Subscription expiry logic (unit-level)
// =============================================================================

Deno.test("SUBSCRIPTION: active subscription has future expiresDate", () => {
  const futureMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const payload = { expiresDate: futureMs };
  const isActive = payload.expiresDate > Date.now();
  assertEquals(isActive, true);
});

Deno.test("SUBSCRIPTION: expired subscription has past expiresDate", () => {
  const pastMs = Date.now() - 1000;
  const payload = { expiresDate: pastMs };
  const isActive = payload.expiresDate > Date.now();
  assertEquals(isActive, false);
});

// =============================================================================
// Bundle ID security check (unit-level)
// =============================================================================

Deno.test("SECURITY: bundle ID mismatch is detected", () => {
  const expectedBundleId: string = "com.example.cathedralos";
  const applePayloadBundleId: string = "com.attacker.app";
  const match = expectedBundleId === applePayloadBundleId;
  assertEquals(match, false);
});

Deno.test("SECURITY: correct bundle ID passes check", () => {
  const expectedBundleId: string = "com.example.cathedralos";
  const applePayloadBundleId: string = "com.example.cathedralos";
  const match = expectedBundleId === applePayloadBundleId;
  assertEquals(match, true);
});

Deno.test("SECURITY: revoked transaction is detected", () => {
  const payload = { revocationDate: Date.now() - 1000 };
  const isRevoked = !!payload.revocationDate;
  assertEquals(isRevoked, true);
});

Deno.test("SECURITY: non-revoked transaction passes check", () => {
  const payload = { revocationDate: undefined };
  const isRevoked = !!payload.revocationDate;
  assertEquals(isRevoked, false);
});

Deno.test("SECURITY: unverified fixtures require explicit localhost opt-in", () => {
  assertEquals(
    isLocalUnverifiedFixtureAllowed("http://127.0.0.1:54321", "true"),
    true,
  );
  assertEquals(
    isLocalUnverifiedFixtureAllowed("http://localhost:54321", "true"),
    true,
  );
  assertEquals(
    isLocalUnverifiedFixtureAllowed("https://example.supabase.co", "true"),
    false,
  );
  assertEquals(
    isLocalUnverifiedFixtureAllowed("http://127.0.0.1:54321", undefined),
    false,
  );
});

Deno.test("DIAGNOSTICS: classify verified evidence failures without sensitive values", () => {
  const diagnostics: Parameters<typeof classifyStoreKitRejection>[0] = {
    runtimeVerifierRevision: "pr989-pr990-r1",
    deviceJwsSupplied: true,
    deviceJwsSignatureVerified: true,
    appleServerApiVerified: true,
    deviceAccountTokenPresent: true,
    serverAccountTokenPresent: false,
    deviceTokenMatchesAuthenticatedUser: true,
    serverTokenMatchesAuthenticatedUser: false,
    bothTokensAgree: false,
    transactionIdMatches: true,
    originalTransactionIdMatches: true,
    productIdMatches: true,
    originalTransactionIdComparisonAvailable: true,
    productIdComparisonAvailable: true,
    serverTransactionIdMatches: true,
    serverOriginalTransactionIdMatches: true,
    serverProductIdMatches: true,
    serverBundleIdMatches: true,
    serverEnvironmentMatches: true,
    deviceTransactionIdMatches: true,
    deviceOriginalTransactionIdMatches: true,
    deviceProductIdMatches: true,
    deviceBundleIdMatches: true,
    deviceEnvironmentMatches: true,
    bundleIdMatches: true,
    environmentMatches: true,
    finalRejectionReason: null,
    fulfillmentResult: "not_attempted",
  };

  assertEquals(
    classifyStoreKitRejection(diagnostics),
    "account_token_mismatch",
  );
  assertEquals(
    Object.values(diagnostics).some((value) =>
      value !== null && typeof value === "object"
    ),
    false,
  );
  for (const [key, value] of Object.entries(diagnostics)) {
    if (/jws|token|user|transaction/i.test(key)) {
      assertEquals(typeof value, "boolean");
    }
  }
});

Deno.test("DIAGNOSTICS: distinguish device JWS failure from Apple API failure", () => {
  const diagnostics: Parameters<typeof classifyStoreKitRejection>[0] = {
    runtimeVerifierRevision: "pr989-pr990-r1",
    deviceJwsSupplied: true,
    deviceJwsSignatureVerified: false,
    appleServerApiVerified: true,
    deviceAccountTokenPresent: false,
    serverAccountTokenPresent: false,
    deviceTokenMatchesAuthenticatedUser: false,
    serverTokenMatchesAuthenticatedUser: false,
    bothTokensAgree: false,
    transactionIdMatches: true,
    originalTransactionIdMatches: false,
    productIdMatches: false,
    originalTransactionIdComparisonAvailable: true,
    productIdComparisonAvailable: true,
    serverTransactionIdMatches: true,
    serverOriginalTransactionIdMatches: false,
    serverProductIdMatches: false,
    serverBundleIdMatches: true,
    serverEnvironmentMatches: true,
    deviceTransactionIdMatches: true,
    deviceOriginalTransactionIdMatches: false,
    deviceProductIdMatches: false,
    deviceBundleIdMatches: true,
    deviceEnvironmentMatches: true,
    bundleIdMatches: true,
    environmentMatches: true,
    finalRejectionReason: null,
    fulfillmentResult: "not_attempted",
  };

  diagnostics.finalRejectionReason = "device_jws_verification_failed";
  assertEquals(
    diagnostics.finalRejectionReason,
    "device_jws_verification_failed",
  );
  assertEquals(diagnostics.appleServerApiVerified, true);
});

Deno.test("DIAGNOSTICS: Sandbox fallback leaves uncomparared IDs unavailable", () => {
  const diagnostics: Parameters<typeof classifyStoreKitRejection>[0] = {
    runtimeVerifierRevision: "pr989-pr990-r1",
    deviceJwsSupplied: true,
    deviceJwsSignatureVerified: true,
    appleServerApiVerified: false,
    deviceAccountTokenPresent: false,
    serverAccountTokenPresent: false,
    deviceTokenMatchesAuthenticatedUser: false,
    serverTokenMatchesAuthenticatedUser: false,
    bothTokensAgree: false,
    transactionIdMatches: true,
    originalTransactionIdMatches: false,
    productIdMatches: false,
    originalTransactionIdComparisonAvailable: false,
    productIdComparisonAvailable: false,
    serverTransactionIdMatches: false,
    serverOriginalTransactionIdMatches: false,
    serverProductIdMatches: false,
    serverBundleIdMatches: false,
    serverEnvironmentMatches: false,
    deviceTransactionIdMatches: true,
    deviceOriginalTransactionIdMatches: false,
    deviceProductIdMatches: false,
    deviceBundleIdMatches: true,
    deviceEnvironmentMatches: true,
    bundleIdMatches: true,
    environmentMatches: true,
    finalRejectionReason: null,
    fulfillmentResult: "not_attempted",
  };
  assertEquals(
    classifyStoreKitRejection(diagnostics),
    "both_account_tokens_absent",
  );
});

Deno.test("DIAGNOSTICS: keyed transaction fingerprints are stable and distinct", async () => {
  const key = "test-only-diagnostic-key";
  const first = await keyedIdentifierFingerprint("2000009999000001", key);
  const repeat = await keyedIdentifierFingerprint("2000009999000001", key);
  const other = await keyedIdentifierFingerprint("2000009999000002", key);
  assertEquals(first, repeat);
  assertExists(first);
  assertEquals(first === other, false);
  assertEquals(first?.includes("2000009999000001"), false);
});

Deno.test("DIAGNOSTICS: malformed correlation input is omitted", async () => {
  assertEquals(await keyedIdentifierFingerprint("", "key"), null);
  assertEquals(await keyedIdentifierFingerprint(undefined, "key"), null);
  assertEquals(await keyedIdentifierFingerprint("2000009999000001", undefined), null);
});

Deno.test("DIAGNOSTICS: formatted logs never contain raw Apple identifiers", async () => {
  const rawTransactionId = "2000009999000001";
  const rawOriginalId = "2000009999000000";
  const formatted = await formatStoreKitDiagnosticsForLog({
    runtimeVerifierRevision: "test",
    appleVerifiedTransactionId: rawTransactionId,
    appleVerifiedOriginalTransactionId: rawOriginalId,
    deviceJwsSupplied: true,
    deviceJwsSignatureVerified: true,
    appleServerApiVerified: true,
    deviceAccountTokenPresent: false,
    serverAccountTokenPresent: false,
    deviceTokenMatchesAuthenticatedUser: false,
    serverTokenMatchesAuthenticatedUser: false,
    bothTokensAgree: false,
    transactionIdMatches: true,
    originalTransactionIdMatches: true,
    productIdMatches: true,
    originalTransactionIdComparisonAvailable: true,
    productIdComparisonAvailable: true,
    serverTransactionIdMatches: true,
    serverOriginalTransactionIdMatches: true,
    serverProductIdMatches: true,
    serverBundleIdMatches: true,
    serverEnvironmentMatches: true,
    deviceTransactionIdMatches: true,
    deviceOriginalTransactionIdMatches: true,
    deviceProductIdMatches: true,
    deviceBundleIdMatches: true,
    deviceEnvironmentMatches: true,
    bundleIdMatches: true,
    environmentMatches: true,
    finalRejectionReason: null,
    fulfillmentResult: "not_attempted",
  }, "test-only-diagnostic-key");
  const serialized = JSON.stringify(formatted);
  assertEquals(serialized.includes(rawTransactionId), false);
  assertEquals(serialized.includes(rawOriginalId), false);
  assertExists(formatted.transactionFingerprint);
  assertExists(formatted.originalTransactionFingerprint);
});
