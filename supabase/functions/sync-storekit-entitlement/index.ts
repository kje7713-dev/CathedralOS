import { SupabaseCreditStore } from "../generate-story/_credits.ts";
import { normalizeUserEntitlement } from "../generate-story/_credits.ts";
import { isLocalUnverifiedFixtureAllowed } from "./_validation_policy.ts";
// =============================================================================
// index.ts — sync-storekit-entitlement Supabase Edge Function
//
// Validates an App Store transaction server-side and updates the user's
// entitlement / credit balance accordingly.
//
// Supports two modes:
//   "validate_transaction" — iOS client submits a signedTransactionInfo JWS
//                            (or transactionId alone). Backend calls Apple's
//                            App Store Server API to verify, then applies
//                            the entitlement/credit grant.
//
//   "manual_grant"         — Admin/operational override. Requires admin auth.
//
// Security model:
//   - iOS clients are authenticated via their Supabase JWT (user scope).
//   - Apple transaction data is ALWAYS verified via the App Store Server API
//     when APP_STORE_* secrets are configured.
//   - If Apple API secrets are absent, the JWS payload is decoded for the
//     transactionId but the function logs a warning and marks the transaction
//     as environment=unconfigured. Configure secrets before production launch.
//   - Idempotency: if a transaction has already been applied (row exists in
//     app_store_transactions), the function returns the current state without
//     re-granting credits.
//   - Client-reported productId values are NEVER trusted without Apple
//     server-side verification.
//
// Required secrets (set via `supabase secrets set`):
//   SUPABASE_SERVICE_ROLE_KEY — auto-injected
//   APP_STORE_KEY_ID          — App Store Connect API key identifier
//   APP_STORE_ISSUER_ID       — App Store Connect issuer ID
//   APP_STORE_PRIVATE_KEY     — .p8 private key contents (ES256, PEM)
//   APP_STORE_BUNDLE_ID       — App bundle identifier
//   APP_STORE_ENVIRONMENT     — "Sandbox" or "Production" (default: "Sandbox")
//
// Optional secrets:
//   ADMIN_SECRET              — for manual_grant calls
//
// See docs/storekit-entitlements.md for full setup instructions.
// =============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { type ConsumableGrant, getProductGrant } from "./_product_map.ts";
import {
  AppleApiUnauthorizedError,
  type AppleTransactionPayload,
  decodeJWSPayload,
  loadAppleApiConfig,
  verifyTransactionWithApple,
} from "./_apple_api.ts";
import {
  isSandboxFallbackEligible,
  reconcileVerifiedTransactionPayloads,
  STOREKIT_VERIFIER_REVISION,
  verifySandboxSignedTransaction,
  verifySignedTransaction,
} from "./_apple_signed_data_verifier.ts";
import { type UserEntitlement } from "../generate-story/_credits.ts";

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-admin-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function corsResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...(init.headers ?? {}),
    },
  });
}

// ---------------------------------------------------------------------------
// Request body types
// ---------------------------------------------------------------------------

interface ValidateTransactionRequest {
  mode: "validate_transaction";
  /** JWS-encoded signed transaction info from StoreKit 2 (transaction.jwsRepresentation). */
  signedTransactionInfo?: string;
  /** Transaction ID, used when signedTransactionInfo is unavailable. */
  transactionId?: string;
  /** Original transaction ID for subscription continuity tracking. */
  originalTransactionId?: string;
  /** appAccountToken set at purchase time, if any. */
  appAccountToken?: string;
}

interface ManualGrantRequest {
  mode: "manual_grant";
  /** Target user_id (admin use only). */
  userId: string;
  planName?: string;
  isPro?: boolean;
  monthlyCreditAllowance?: number;
  purchasedCreditDelta?: number;
}

type SyncRequest = ValidateTransactionRequest | ManualGrantRequest;

export type StoreKitVerificationDiagnostics = {
  runtimeVerifierRevision: string;
  transactionFingerprint?: string | null;
  originalTransactionFingerprint?: string | null;
  /** Internal-only Apple-verified values; never spread into logs. */
  appleVerifiedTransactionId?: string;
  appleVerifiedOriginalTransactionId?: string;
  productId?: string | null;
  purchaseDateMs?: number | null;
  signedDateMs?: number | null;
  deviceJwsSupplied: boolean;
  deviceJwsSignatureVerified: boolean;
  appleServerApiVerified: boolean;
  deviceAccountTokenPresent: boolean;
  serverAccountTokenPresent: boolean;
  deviceTokenMatchesAuthenticatedUser: boolean;
  serverTokenMatchesAuthenticatedUser: boolean;
  bothTokensAgree: boolean;
  transactionIdMatches: boolean;
  originalTransactionIdMatches: boolean;
  productIdMatches: boolean;
  originalTransactionIdComparisonAvailable: boolean;
  productIdComparisonAvailable: boolean;
  serverTransactionIdMatches: boolean;
  serverOriginalTransactionIdMatches: boolean;
  serverProductIdMatches: boolean;
  serverBundleIdMatches: boolean;
  serverEnvironmentMatches: boolean;
  deviceTransactionIdMatches: boolean;
  deviceOriginalTransactionIdMatches: boolean;
  deviceProductIdMatches: boolean;
  deviceBundleIdMatches: boolean;
  deviceEnvironmentMatches: boolean;
  bundleIdMatches: boolean;
  environmentMatches: boolean;
  finalRejectionReason: string | null;
  fulfillmentResult: string;
};

export async function keyedIdentifierFingerprint(
  value: string | undefined,
  keyMaterial: string | undefined,
): Promise<string | null> {
  if (!value || !keyMaterial) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyMaterial),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value),
  ));
  const encoded = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `v1_${encoded.slice(0, 16)}`;
}

export function classifyStoreKitRejection(
  diagnostics: StoreKitVerificationDiagnostics,
): string {
  return !diagnostics.transactionIdMatches
    ? "transaction_id_mismatch"
    : diagnostics.originalTransactionIdComparisonAvailable &&
        !diagnostics.originalTransactionIdMatches
    ? "original_transaction_id_mismatch"
    : diagnostics.productIdComparisonAvailable && !diagnostics.productIdMatches
    ? "product_id_mismatch"
    : !diagnostics.bundleIdMatches
    ? "bundle_id_mismatch"
    : !diagnostics.environmentMatches
    ? "environment_mismatch"
    : !diagnostics.serverAccountTokenPresent &&
        !diagnostics.deviceAccountTokenPresent
    ? "both_account_tokens_absent"
    : !diagnostics.serverTokenMatchesAuthenticatedUser &&
        !diagnostics.deviceTokenMatchesAuthenticatedUser
    ? "account_token_wrong_user"
    : "account_token_mismatch";
}

export async function formatStoreKitDiagnosticsForLog(
  diagnostics: StoreKitVerificationDiagnostics,
  keyMaterial: string | undefined,
): Promise<Record<string, unknown>> {
  // Deliberately return only fixed fields and keyed fingerprints derived after
  // Apple verification. Never return JWS, credentials, raw identifiers,
  // account tokens, or user IDs.
  const {
    appleVerifiedTransactionId,
    appleVerifiedOriginalTransactionId,
    ...publicDiagnostics
  } = diagnostics;
  return {
    ...publicDiagnostics,
    transactionFingerprint: await keyedIdentifierFingerprint(
      appleVerifiedTransactionId,
      keyMaterial,
    ),
    originalTransactionFingerprint: await keyedIdentifierFingerprint(
      appleVerifiedOriginalTransactionId,
      keyMaterial,
    ),
  };
}

async function emitStoreKitDiagnostics(
  diagnostics: StoreKitVerificationDiagnostics,
): Promise<void> {
  const keyMaterial = Deno.env.get("STOREKIT_DIAGNOSTIC_FINGERPRINT_KEY") ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  console.log(
    "storekit_verification_diagnostics",
    await formatStoreKitDiagnosticsForLog(diagnostics, keyMaterial),
  );
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return corsResponse(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
    });
  }

  const supabaseURL = Deno.env.get("SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const adminSecret = Deno.env.get("ADMIN_SECRET");

  if (!supabaseURL || !supabaseAnonKey || !serviceRoleKey) {
    return corsResponse(
      JSON.stringify({ error: "Server configuration error" }),
      { status: 500 },
    );
  }

  // Parse body first so we know the mode before auth checks.
  let body: SyncRequest;
  try {
    body = await req.json();
  } catch {
    return corsResponse(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
    });
  }

  // -------------------------------------------------------------------------
  // manual_grant — admin/service-role auth
  // -------------------------------------------------------------------------

  if (body.mode === "manual_grant") {
    const providedAdminSecret = req.headers.get("x-admin-secret");
    const authHeader = req.headers.get("Authorization");
    const bearerToken = authHeader?.replace(/^Bearer\s+/i, "");

    const isAdminSecretAuth = adminSecret &&
      providedAdminSecret === adminSecret;
    const isServiceRoleAuth = bearerToken === serviceRoleKey;

    if (!isAdminSecretAuth && !isServiceRoleAuth) {
      return corsResponse(
        JSON.stringify({
          error: "Forbidden",
          detail:
            "manual_grant requires admin authentication (x-admin-secret header or service-role bearer token).",
        }),
        { status: 403 },
      );
    }

    return handleManualGrant(body, createClient(supabaseURL, serviceRoleKey));
  }

  // -------------------------------------------------------------------------
  // validate_transaction — user JWT auth
  // -------------------------------------------------------------------------

  if (body.mode !== "validate_transaction") {
    return corsResponse(
      JSON.stringify({
        error: "Invalid mode. Use 'validate_transaction' or 'manual_grant'.",
      }),
      { status: 422 },
    );
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return corsResponse(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
    });
  }

  // Verify the user's Supabase JWT.
  const userClient = createClient(supabaseURL, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) {
    return corsResponse(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
    });
  }

  const adminClient = createClient(supabaseURL, serviceRoleKey);

  return handleValidateTransaction(body, user.id, adminClient);
});

// ---------------------------------------------------------------------------
// validate_transaction handler
// ---------------------------------------------------------------------------

async function handleValidateTransaction(
  // deno-lint-ignore no-explicit-any
  body: ValidateTransactionRequest,
  userId: string,
  // deno-lint-ignore no-explicit-any
  adminClient: any,
): Promise<Response> {
  const supabaseURL = Deno.env.get("SUPABASE_URL") ?? "";
  // 1. Extract transaction ID from the JWS payload OR from the raw field.
  let transactionId: string | null = null;
  let jwsPayload: Record<string, unknown> | null = null;

  if (body.signedTransactionInfo) {
    try {
      jwsPayload = decodeJWSPayload(body.signedTransactionInfo);
      transactionId = jwsPayload["transactionId"] as string ?? null;
    } catch (e) {
      console.error("Failed to decode signedTransactionInfo:", e);
      return corsResponse(
        JSON.stringify({
          error: "Invalid signedTransactionInfo: could not decode JWS payload",
        }),
        { status: 422 },
      );
    }
  }

  if (!transactionId && body.transactionId) {
    transactionId = body.transactionId;
  }

  if (!transactionId) {
    return corsResponse(
      JSON.stringify({
        error:
          "Missing transaction identifier. Provide signedTransactionInfo or transactionId.",
      }),
      { status: 422 },
    );
  }

  // 2. Idempotency check — has this transaction already been applied?
  const { data: existingTx } = await adminClient
    .from("app_store_transactions")
    .select("id, product_id, credited_amount, created_at")
    .eq("transaction_id", transactionId)
    .eq("user_id", userId)
    .maybeSingle();

  if (existingTx) {
    // Already applied — return current entitlement without re-granting.
    const currentState = await loadCurrentEntitlement(userId, adminClient);
    return corsResponse(
      JSON.stringify({
        status: "already_applied",
        alreadyApplied: true,
        transactionId,
        ...formatEntitlementResponse(currentState),
      }),
      { status: 200 },
    );
  }

  // 3. Validate transaction with Apple's App Store Server API.
  let applePayload: AppleTransactionPayload;
  const appleConfig = loadAppleApiConfig();
  const diagnostics: StoreKitVerificationDiagnostics = {
    runtimeVerifierRevision: STOREKIT_VERIFIER_REVISION,
    transactionFingerprint: null,
    originalTransactionFingerprint: null,
    productId: null,
    purchaseDateMs: null,
    signedDateMs: null,
    deviceJwsSupplied: Boolean(body.signedTransactionInfo),
    deviceJwsSignatureVerified: false,
    appleServerApiVerified: false,
    deviceAccountTokenPresent: false,
    serverAccountTokenPresent: false,
    deviceTokenMatchesAuthenticatedUser: false,
    serverTokenMatchesAuthenticatedUser: false,
    bothTokensAgree: false,
    transactionIdMatches: false,
    originalTransactionIdMatches: false,
    productIdMatches: false,
    originalTransactionIdComparisonAvailable: false,
    productIdComparisonAvailable: false,
    serverTransactionIdMatches: false,
    serverOriginalTransactionIdMatches: false,
    serverProductIdMatches: false,
    serverBundleIdMatches: false,
    serverEnvironmentMatches: false,
    deviceTransactionIdMatches: false,
    deviceOriginalTransactionIdMatches: false,
    deviceProductIdMatches: false,
    deviceBundleIdMatches: false,
    deviceEnvironmentMatches: false,
    bundleIdMatches: false,
    environmentMatches: false,
    finalRejectionReason: null,
    fulfillmentResult: "not_attempted",
  };

  if (appleConfig) {
    try {
      const appleServerTransaction = await verifyTransactionWithApple(
        transactionId,
        appleConfig,
      );
      applePayload = appleServerTransaction.payload;
      diagnostics.appleVerifiedTransactionId = applePayload.transactionId;
      diagnostics.appleVerifiedOriginalTransactionId =
        applePayload.originalTransactionId;
      diagnostics.productId = applePayload.productId || null;
      diagnostics.purchaseDateMs = applePayload.purchaseDate || null;
      diagnostics.signedDateMs = applePayload.signedDate || null;
      diagnostics.appleServerApiVerified = true;
      diagnostics.serverAccountTokenPresent = Boolean(
        applePayload.appAccountToken,
      );
      diagnostics.serverTokenMatchesAuthenticatedUser =
        applePayload.appAccountToken?.toLowerCase() === userId.toLowerCase();
      diagnostics.serverTransactionIdMatches =
        applePayload.transactionId === transactionId;
      diagnostics.serverBundleIdMatches =
        applePayload.bundleId === appleConfig.bundleId;
      diagnostics.serverEnvironmentMatches =
        applePayload.environment === appleConfig.environment;
      diagnostics.transactionIdMatches = diagnostics.serverTransactionIdMatches;
      diagnostics.bundleIdMatches = diagnostics.serverBundleIdMatches;
      diagnostics.environmentMatches = diagnostics.serverEnvironmentMatches;

      // Apple can omit the optional appAccountToken in its server response
      // even when it is present in the StoreKit transaction returned by the
      // device. Verify that device JWS independently, compare the same
      // transaction fields, and use only its Apple-signed token as the
      // ownership binding. Never use the unverified request payload here.
      if (body.signedTransactionInfo) {
        let storeKitPayload: AppleTransactionPayload;
        try {
          storeKitPayload = await verifySignedTransaction(
            body.signedTransactionInfo,
            appleConfig.bundleId,
            appleConfig.environment as "Sandbox" | "Production",
          );
          diagnostics.deviceJwsSignatureVerified = true;
          diagnostics.deviceAccountTokenPresent = Boolean(
            storeKitPayload.appAccountToken,
          );
          diagnostics.deviceTokenMatchesAuthenticatedUser =
            storeKitPayload.appAccountToken?.toLowerCase() ===
              userId.toLowerCase();
          diagnostics.deviceTransactionIdMatches =
            storeKitPayload.transactionId === transactionId;
          diagnostics.deviceOriginalTransactionIdMatches =
            applePayload.originalTransactionId ===
              storeKitPayload.originalTransactionId;
          diagnostics.deviceProductIdMatches =
            applePayload.productId === storeKitPayload.productId;
          diagnostics.deviceBundleIdMatches =
            storeKitPayload.bundleId === appleConfig.bundleId;
          diagnostics.deviceEnvironmentMatches =
            storeKitPayload.environment === appleConfig.environment;
          diagnostics.originalTransactionIdComparisonAvailable = true;
          diagnostics.productIdComparisonAvailable = true;
          diagnostics.originalTransactionIdMatches =
            diagnostics.deviceOriginalTransactionIdMatches;
          diagnostics.productIdMatches = diagnostics.deviceProductIdMatches;
          diagnostics.transactionIdMatches =
            diagnostics.serverTransactionIdMatches &&
            diagnostics.deviceTransactionIdMatches;
          diagnostics.bundleIdMatches = diagnostics.serverBundleIdMatches &&
            diagnostics.deviceBundleIdMatches;
          diagnostics.environmentMatches =
            diagnostics.serverEnvironmentMatches &&
            diagnostics.deviceEnvironmentMatches;
          diagnostics.bothTokensAgree = Boolean(
            applePayload.appAccountToken && storeKitPayload.appAccountToken &&
              applePayload.appAccountToken.toLowerCase() ===
                storeKitPayload.appAccountToken.toLowerCase(),
          );
        } catch (jwsError) {
          diagnostics.finalRejectionReason = "device_jws_verification_failed";
          await emitStoreKitDiagnostics(diagnostics);
          console.error(
            "StoreKit signed transaction verification failed:",
            jwsError,
          );
          return corsResponse(
            JSON.stringify({ error: "Transaction verification failed" }),
            { status: 402 },
          );
        }
        try {
          applePayload = reconcileVerifiedTransactionPayloads(
            applePayload,
            storeKitPayload,
          );
        } catch (reconciliationError) {
          diagnostics.finalRejectionReason = "verified_payload_mismatch";
          await emitStoreKitDiagnostics(diagnostics);
          console.error(
            "Verified StoreKit payload mismatch:",
            reconciliationError,
          );
          return corsResponse(
            JSON.stringify({
              error: "Transaction verification failed",
              detail: "Apple transaction evidence did not agree.",
            }),
            { status: 402 },
          );
        }
      }
    } catch (e) {
      if (
        e instanceof AppleApiUnauthorizedError &&
        isSandboxFallbackEligible(
          appleConfig.environment,
          Boolean(body.signedTransactionInfo),
        ) &&
        body.signedTransactionInfo
      ) {
        try {
          // The fallback still requires Apple's signed JWS and verifies it
          // with Web Crypto certificate-chain and signature verification,
          // retaining Apple's payload checks. No decoded client payload is
          // accepted for fulfillment.
          applePayload = await verifySandboxSignedTransaction(
            body.signedTransactionInfo,
            appleConfig.bundleId,
          );
          diagnostics.deviceJwsSignatureVerified = true;
          diagnostics.deviceAccountTokenPresent = Boolean(
            applePayload.appAccountToken,
          );
          diagnostics.deviceTokenMatchesAuthenticatedUser =
            applePayload.appAccountToken?.toLowerCase() ===
              userId.toLowerCase();
          diagnostics.transactionIdMatches =
            applePayload.transactionId === transactionId;
          diagnostics.bundleIdMatches =
            applePayload.bundleId === appleConfig.bundleId;
          diagnostics.environmentMatches =
            applePayload.environment === appleConfig.environment;
          diagnostics.deviceTransactionIdMatches =
            diagnostics.transactionIdMatches;
          diagnostics.deviceBundleIdMatches = diagnostics.bundleIdMatches;
          diagnostics.deviceEnvironmentMatches = diagnostics.environmentMatches;
          // The fallback has only one independently verified payload; there is
          // no second Apple payload against which product/original IDs can be
          // compared. Keep these comparisons explicitly unavailable rather
          // than misreporting presence as a match or a mismatch.
        } catch (fallbackError) {
          diagnostics.finalRejectionReason =
            "sandbox_signed_jws_verification_failed";
          await emitStoreKitDiagnostics(diagnostics);
          console.error(
            "Sandbox signed-data fallback verification failed:",
            fallbackError,
          );
          return corsResponse(
            JSON.stringify({
              error: "Transaction verification failed",
              detail:
                "Apple rejected server authorization and the signed transaction could not be independently verified.",
            }),
            { status: 402 },
          );
        }
      } else {
        diagnostics.finalRejectionReason = "apple_api_verification_failed";
        await emitStoreKitDiagnostics(diagnostics);
        console.error("Apple API verification failed:", e);
        return corsResponse(
          JSON.stringify({
            error: "Transaction verification failed",
            detail:
              "Could not verify transaction with Apple's servers. Please try again.",
          }),
          { status: 402 },
        );
      }
    }
  } else {
    // Never accept a client-decoded JWS in a hosted environment. A local
    // StoreKit fixture may opt in explicitly, but only when Supabase itself is
    // running on localhost. This keeps mock development useful without making
    // a missing production Apple credential a silent billing vulnerability.
    const localFixtureOptIn =
      Deno.env.get("APP_STORE_ALLOW_UNVERIFIED_TRANSACTIONS") ===
        "true";
    if (
      !isLocalUnverifiedFixtureAllowed(
        supabaseURL,
        localFixtureOptIn ? "true" : undefined,
      ) || !jwsPayload
    ) {
      return corsResponse(
        JSON.stringify({
          error: "Apple API not configured",
          detail:
            "APP_STORE_KEY_ID, APP_STORE_ISSUER_ID, APP_STORE_PRIVATE_KEY, and " +
            "APP_STORE_BUNDLE_ID must be configured to validate transactions. " +
            "Unverified transaction fixtures are allowed only for local development.",
        }),
        { status: 503 },
      );
    }
    console.warn(
      "Using an explicitly enabled local unverified StoreKit fixture.",
    );
    applePayload = jwsPayload as unknown as AppleTransactionPayload;
  }

  // 4. Security: ensure the transaction belongs to the authenticated user's bundle.
  const expectedBundleId = appleConfig?.bundleId ??
    Deno.env.get("APP_STORE_BUNDLE_ID");
  if (
    expectedBundleId && applePayload.bundleId &&
    applePayload.bundleId !== expectedBundleId
  ) {
    diagnostics.finalRejectionReason = "bundle_id_mismatch";
    diagnostics.bundleIdMatches = false;
    await emitStoreKitDiagnostics(diagnostics);
    console.error(
      `Bundle ID mismatch: expected ${expectedBundleId}, got ${applePayload.bundleId}`,
    );
    return corsResponse(
      JSON.stringify({
        error: "Transaction bundle ID does not match this app.",
      }),
      { status: 403 },
    );
  }

  // The Apple-authenticated transaction must identify the same purchase,
  // application, environment and signed-in StoryDonkey account.
  // The explicitly local, unverified fixture path remains a testing seam.
  if (
    appleConfig && (
      applePayload.transactionId !== transactionId ||
      applePayload.bundleId !== appleConfig.bundleId ||
      applePayload.environment !== appleConfig.environment ||
      applePayload.appAccountToken?.toLowerCase() !== userId.toLowerCase()
    )
  ) {
    diagnostics.finalRejectionReason = classifyStoreKitRejection(diagnostics);
    await emitStoreKitDiagnostics(diagnostics);
    // Record only booleans and the expected/verified environment, never a
    // receipt, account token or user identifier. Preserve the fail-closed gate.
    console.warn("StoreKit verified transaction rejected", {
      transactionIdMatches: applePayload.transactionId === transactionId,
      bundleIdMatches: applePayload.bundleId === appleConfig.bundleId,
      expectedEnvironment: appleConfig.environment,
      environmentMatches: applePayload.environment === appleConfig.environment,
      accountTokenPresent: Boolean(applePayload.appAccountToken),
      accountTokenMatches:
        applePayload.appAccountToken?.toLowerCase() === userId.toLowerCase(),
    });
    return corsResponse(
      JSON.stringify({
        error: "Transaction ownership or environment could not be verified.",
      }),
      { status: 403 },
    );
  }

  // 5. Check for revocation.
  if (applePayload.revocationDate) {
    return corsResponse(
      JSON.stringify({
        error: "Transaction has been revoked",
        detail: "This purchase was refunded or revoked by Apple.",
      }),
      { status: 402 },
    );
  }

  // 6. Map product ID to entitlement/credit grant.
  const productId = applePayload.productId;
  const grant = getProductGrant(productId);

  if (!grant) {
    console.error(`Unknown product ID: ${productId}`);
    return corsResponse(
      JSON.stringify({
        error: "Unknown product",
        detail: `Product ID '${productId}' is not recognized by this server.`,
      }),
      { status: 422 },
    );
  }

  if (
    grant.type === "consumable" &&
    (appleConfig && (applePayload.type !== "Consumable" ||
      !Number.isSafeInteger(applePayload.quantity) ||
      applePayload.quantity < 1 || applePayload.quantity > 10000))
  ) {
    return corsResponse(
      JSON.stringify({ error: "Invalid verified consumable transaction." }),
      { status: 422 },
    );
  }

  const environment = appleConfig
    ? appleConfig.environment
    : (applePayload.environment ?? "unknown");
  const originalTransactionId = applePayload.originalTransactionId ??
    body.originalTransactionId ?? transactionId;

  // 7. Apply the grant.
  let updatedEntitlement: UserEntitlement;
  try {
    updatedEntitlement = await applyGrant({
      userId,
      grant,
      applePayload,
      transactionId,
      originalTransactionId,
      productId,
      environment,
      adminClient,
      signedTransactionInfo: body.signedTransactionInfo,
    });
  } catch (error) {
    diagnostics.finalRejectionReason = "fulfillment_failed";
    diagnostics.fulfillmentResult = "failed";
    await emitStoreKitDiagnostics(diagnostics);
    console.error("StoreKit entitlement fulfillment failed:", error);
    return corsResponse(
      JSON.stringify({
        error: "Purchase fulfillment is temporarily unavailable",
        detail:
          "The transaction remains retryable and was not finished by the client.",
      }),
      { status: 503 },
    );
  }

  diagnostics.fulfillmentResult = "applied";
  await emitStoreKitDiagnostics(diagnostics);

  return corsResponse(
    JSON.stringify({
      status: "ok",
      alreadyApplied: false,
      transactionId,
      productId,
      ...formatEntitlementResponse(updatedEntitlement),
    }),
    { status: 200 },
  );
}

// ---------------------------------------------------------------------------
// Grant application
// ---------------------------------------------------------------------------

interface ApplyGrantParams {
  userId: string;
  grant: ReturnType<typeof getProductGrant>;
  applePayload: AppleTransactionPayload;
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  environment: string;
  // deno-lint-ignore no-explicit-any
  adminClient: any;
  signedTransactionInfo?: string;
}

async function applyGrant(params: ApplyGrantParams): Promise<UserEntitlement> {
  const {
    userId,
    grant,
    applePayload,
    transactionId,
    originalTransactionId,
    productId,
    environment,
    adminClient,
    signedTransactionInfo,
  } = params;

  if (grant?.type === "consumable") {
    const appAccountToken = applePayload.appAccountToken &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
          .test(
            applePayload.appAccountToken,
          )
      ? applePayload.appAccountToken
      : null;
    const { data, error } = await adminClient.rpc(
      "apply_consumable_purchase",
      {
        p_user_id: userId,
        p_transaction_id: transactionId,
        p_original_transaction_id: originalTransactionId,
        p_product_id: productId,
        p_environment: environment,
        p_credits: (grant as ConsumableGrant).creditAmount *
          Math.max(1, applePayload.quantity ?? 1),
        p_app_account_token: appAccountToken,
        p_raw_payload: signedTransactionInfo
          ? { signedTransactionInfo, decodedPayload: applePayload }
          : applePayload,
      },
    );
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    if (!result?.entitlement) {
      throw new Error("Atomic consumable fulfillment returned no entitlement");
    }
    return normalizeUserEntitlement(
      result.entitlement as Record<string, unknown>,
    );
  }

  throw new Error("Only consumable credit packs are available");
}

// ---------------------------------------------------------------------------
// manual_grant handler (admin only)
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
async function handleManualGrant(
  body: ManualGrantRequest,
  adminClient: any,
): Promise<Response> {
  if (!body.userId) {
    return corsResponse(JSON.stringify({ error: "userId is required" }), {
      status: 422,
    });
  }

  const creditDelta = body.purchasedCreditDelta ?? 0;
  if (!Number.isFinite(creditDelta)) {
    return corsResponse(JSON.stringify({ error: "Invalid credit delta" }), {
      status: 422,
    });
  }
  const { data, error } = await adminClient.rpc(
    "adjust_purchased_credit_balance",
    {
      p_user_id: body.userId,
      p_delta: creditDelta,
      p_reason: "admin_adjustment",
    },
  );
  const upserted = Array.isArray(data) ? data[0] : data;
  if (error || !upserted) {
    return corsResponse(
      JSON.stringify({ error: "Failed to update entitlement" }),
      { status: 500 },
    );
  }
  return corsResponse(
    JSON.stringify({ status: "ok", updatedEntitlement: upserted }),
    { status: 200 },
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
async function loadCurrentEntitlement(
  userId: string,
  adminClient: any,
): Promise<UserEntitlement> {
  return new SupabaseCreditStore(adminClient).loadOrDefault(userId);
}

function formatEntitlementResponse(
  e: UserEntitlement,
): Record<string, unknown> {
  return {
    planName: e.plan_name,
    isPro: e.is_pro,
    monthlyCreditAllowance: e.monthly_credit_allowance,
    purchasedCreditBalance: e.purchased_credit_balance,
    availableCredits: e.monthly_credit_allowance + e.purchased_credit_balance,
    currentPeriodEnd: e.current_period_end,
  };
}
