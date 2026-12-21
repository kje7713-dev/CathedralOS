import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  type VerifiedNotification,
  verifyAppleNotification,
} from "./_apple_verifier.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function notificationEnvironment(notification: VerifiedNotification): string {
  const configured = Deno.env.get("APP_STORE_ENVIRONMENT")?.trim()
    .toLowerCase();
  const fallback = configured === "sandbox"
    ? "Sandbox"
    : configured === "production"
    ? "Production"
    : "invalid";
  return notification.data?.environment ?? notification.summary?.environment ??
    fallback;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  let body: { signedPayload?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  if (typeof body.signedPayload !== "string" || !body.signedPayload) {
    return jsonResponse({ error: "Missing signedPayload" }, 400);
  }

  let notification: VerifiedNotification;
  let verifiedTransaction: { transactionId?: string } | undefined;
  try {
    const verified = await verifyAppleNotification(body.signedPayload);
    notification = verified.notification;
    verifiedTransaction = verified.transaction;
  } catch (error) {
    console.error("Apple notification verification failed:", error);
    return jsonResponse({ error: "Invalid Apple notification" }, 400);
  }

  const notificationUUID = notification.notificationUUID;
  if (!notificationUUID || !notification.notificationType) {
    return jsonResponse(
      { error: "Verified notification is missing identity" },
      400,
    );
  }

  const transactionId = verifiedTransaction?.transactionId ?? null;
  if (
    notification.signedDate !== undefined &&
    (!Number.isSafeInteger(notification.signedDate) ||
      notification.signedDate < 0)
  ) {
    return jsonResponse(
      { error: "Invalid Apple notification chronology" },
      400,
    );
  }

  const supabaseURL = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseURL || !serviceRoleKey) {
    console.error("Supabase service-role configuration is missing");
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  const adminClient = createClient(supabaseURL, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await adminClient.rpc(
    "reconcile_app_store_notification",
    {
      p_notification_uuid: notificationUUID,
      p_notification_type: notification.notificationType,
      p_subtype: notification.subtype ?? null,
      p_transaction_id: transactionId,
      p_environment: notificationEnvironment(notification),
      p_signed_date: notification.signedDate ?? null,
    },
  );
  if (error) {
    console.error("App Store notification reconciliation failed:", error);
    return jsonResponse({ error: "Notification reconciliation failed" }, 500);
  }

  const result = Array.isArray(data) ? data[0] : data;
  if (
    result?.reconciliation_status === "transaction_not_found" ||
    result?.reconciliation_status === "entitlement_not_found"
  ) {
    // The verified event is already durably persisted as pending. A 2xx
    // acknowledges it without relying on Apple Sandbox retry delivery.
    return jsonResponse({
      status: "pending_reconciliation",
      notificationUUID,
      transactionId,
    });
  }
  return jsonResponse({
    status: result?.reconciliation_status ?? "acknowledged",
    notificationUUID,
    transactionId,
    appliedCreditDelta: result?.applied_credit_delta ?? 0,
  });
});
