import { normalizeUserEntitlement } from "../generate-story/_credits.ts";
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
//   - Apple transaction data is ALWAYS verified via the App Store Server API.
//   - Missing APP_STORE_* secrets fail closed with 503; a client-decoded JWS
//     is never sufficient to credit an account.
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
import { getProductGrant } from "./_product_map.ts";
import {
  type AppleTransactionPayload,
  decodeJWSPayload,
  loadAppleApiConfig,
  verifyTransactionWithApple,
} from "./_apple_api.ts";
import {
  INTRODUCTORY_CREDIT_GRANT,
  type UserEntitlement,
} from "../generate-story/_credits.ts";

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

  if (appleConfig) {
    try {
      applePayload = await verifyTransactionWithApple(
        transactionId,
        appleConfig,
      );
    } catch (e) {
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
  } else {
    // Never credit a transaction from a client-decoded JWS. Missing Apple
    // server credentials are an operator blocker, not a verification fallback.
    return corsResponse(
      JSON.stringify({
        error: "Apple API not configured",
        detail:
          "Server-side Apple transaction verification is required before a purchase can be credited.",
      }),
      { status: 503 },
    );
  }

  // 4. Security: ensure the transaction belongs to the authenticated user's bundle.
  const expectedBundleId = appleConfig?.bundleId ??
    Deno.env.get("APP_STORE_BUNDLE_ID");
  if (
    expectedBundleId && applePayload.bundleId &&
    applePayload.bundleId !== expectedBundleId
  ) {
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

  // Only one-time consumables are supported by the current product model.
  if (applePayload.type !== "Consumable") {
    return corsResponse(
      JSON.stringify({
        error: "Only consumable credit purchases are supported.",
      }),
      { status: 422 },
    );
  }

  // Bind the verified Apple transaction to the authenticated account. Legacy
  // transactions without an appAccountToken remain recoverable only when the
  // transaction is already recorded for this same user.
  const transactionAccountToken = applePayload.appAccountToken?.toLowerCase();
  if (transactionAccountToken !== userId.toLowerCase()) {
    const { data: legacyOwnedTransaction } = await adminClient
      .from("app_store_transactions")
      .select("transaction_id")
      .eq("transaction_id", transactionId)
      .eq("user_id", userId)
      .maybeSingle();
    if (!legacyOwnedTransaction) {
      return corsResponse(
        JSON.stringify({
          error: "Purchase account binding could not be verified.",
        }),
        { status: 403 },
      );
    }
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
    console.error("Consumable purchase fulfillment rejected:", error);
    return corsResponse(
      JSON.stringify({
        error: "Purchase fulfillment failed",
        detail: "No credit balance or ledger mutation was committed.",
      }),
      { status: 503 },
    );
  }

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

  if (!grant || grant.type !== "consumable") {
    throw new Error("Only consumable credit grants are supported");
  }

  const accountToken = applePayload.appAccountToken?.toLowerCase();
  if (!accountToken || accountToken !== userId.toLowerCase()) {
    throw new Error(
      "Verified Apple appAccountToken does not match the authenticated account",
    );
  }

  const credits = grant.creditAmount * Math.max(1, applePayload.quantity ?? 1);
  const { data, error } = await adminClient.rpc("apply_consumable_purchase", {
    p_user_id: userId,
    p_transaction_id: transactionId,
    p_original_transaction_id: originalTransactionId,
    p_product_id: productId,
    p_environment: environment,
    p_credits: credits,
    p_app_account_token: accountToken,
    p_raw_payload: signedTransactionInfo
      ? { signedTransactionInfo, decodedPayload: applePayload }
      : applePayload,
  });

  if (error) {
    console.error("Atomic consumable purchase fulfillment failed:", error);
    throw new Error("Purchase could not be fulfilled atomically");
  }

  const result = Array.isArray(data) ? data[0] : data;
  if (!result?.entitlement) {
    throw new Error("Purchase fulfillment returned no entitlement");
  }
  return normalizeUserEntitlement(
    result.entitlement as Record<string, unknown>,
  );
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

  const { data: existing } = await adminClient
    .from("user_entitlements")
    .select("*")
    .eq("user_id", body.userId)
    .single();

  const currentPurchased = existing?.purchased_credit_balance ?? 0;
  const creditDelta = body.purchasedCreditDelta ?? 0;
  const newPurchasedBalance = Math.max(0, currentPurchased + creditDelta);

  const upsertPayload = {
    user_id: body.userId,
    plan_name: body.planName ?? existing?.plan_name ?? "free",
    is_pro: body.isPro ?? existing?.is_pro ?? false,
    monthly_credit_allowance: body.monthlyCreditAllowance ??
      existing?.monthly_credit_allowance ?? INTRODUCTORY_CREDIT_GRANT,
    purchased_credit_balance: newPurchasedBalance,
    entitlement_source: "admin_adjustment",
    current_period_start: existing?.current_period_start ?? null,
    current_period_end: existing?.current_period_end ?? null,
  };

  const { data: upserted, error: upsertError } = await adminClient
    .from("user_entitlements")
    .upsert(upsertPayload, { onConflict: "user_id" })
    .select("*")
    .single();

  if (upsertError) {
    console.error("user_entitlements upsert error:", upsertError);
    return corsResponse(
      JSON.stringify({ error: "Failed to update entitlement" }),
      { status: 500 },
    );
  }

  if (creditDelta !== 0) {
    const { error: ledgerError } = await adminClient
      .from("user_credit_ledger")
      .insert({
        user_id: body.userId,
        delta: creditDelta,
        reason: "admin_adjustment",
        metadata: { mode: "manual_grant" },
      });

    if (ledgerError) {
      console.error("user_credit_ledger insert error:", ledgerError);
    }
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
  const { data, error } = await adminClient
    .from("user_entitlements")
    .select("*")
    .eq("user_id", userId)
    .single();

  if (error || !data) {
    return {
      user_id: userId,
      plan_name: "free",
      is_pro: false,
      monthly_credit_allowance: INTRODUCTORY_CREDIT_GRANT,
      purchased_credit_balance: 0,
      current_period_start: null,
      current_period_end: null,
      entitlement_source: "introductory_grant",
      updated_at: new Date().toISOString(),
    };
  }

  return normalizeUserEntitlement(data as Record<string, unknown>);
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
