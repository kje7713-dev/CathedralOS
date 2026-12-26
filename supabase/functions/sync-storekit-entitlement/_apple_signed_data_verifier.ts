import { Environment } from "npm:@apple/app-store-server-library@3.1.0";
import { AppleWebCryptoVerifier } from "../_shared/apple_webcrypto_verifier.ts";
import { Buffer } from "node:buffer";
import type { AppleTransactionPayload } from "./_apple_api.ts";

/** Non-sensitive marker for proving which verifier implementation is active. */
export const STOREKIT_VERIFIER_REVISION = "pr989-pr990-r3";

export function isSandboxFallbackEligible(
  environment: string,
  hasSignedTransactionInfo: boolean,
): boolean {
  return environment === "Sandbox" && hasSignedTransactionInfo;
}

// Embedded DER roots keep the deployed bundle self-contained. The checked-in
// .cer files remain the auditable source copies and are compared in tests.
const APPLE_ROOT_CERTIFICATE_BASE64 = [
  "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",
] as const;

export function embeddedAppleRootCertificates(): Buffer[] {
  return APPLE_ROOT_CERTIFICATE_BASE64.map((certificate) =>
    Buffer.from(certificate, "base64")
  );
}

function configuredProductionAppAppleId(): number {
  const value = Number(Deno.env.get("APP_STORE_APPLE_ID"));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      "APP_STORE_APPLE_ID is required as a positive safe integer for production verification",
    );
  }
  return value;
}

/**
 * Verifies a StoreKit 2 transaction locally with Apple's certificate and
 * payload checks. The caller supplies the expected environment; no decoded
 * client data is accepted.
 */
export async function verifySignedTransaction(
  signedTransactionInfo: string,
  bundleId: string,
  environment: "Sandbox" | "Production",
): Promise<AppleTransactionPayload> {
  const roots = embeddedAppleRootCertificates();
  const appAppleId = environment === "Production"
    ? configuredProductionAppAppleId()
    : undefined;
  const verifier = new AppleWebCryptoVerifier(
    roots,
    environment === "Sandbox" ? Environment.SANDBOX : Environment.PRODUCTION,
    bundleId,
    appAppleId,
  );
  const decoded = await verifier.verifyAndDecodeTransaction(
    signedTransactionInfo,
  );

  return {
    transactionId: decoded.transactionId ?? "",
    originalTransactionId: decoded.originalTransactionId ?? "",
    bundleId: decoded.bundleId ?? "",
    productId: decoded.productId ?? "",
    purchaseDate: decoded.purchaseDate ?? 0,
    originalPurchaseDate: decoded.originalPurchaseDate ?? 0,
    quantity: decoded.quantity ?? 0,
    type: decoded.type ?? "",
    inAppOwnershipType: decoded.inAppOwnershipType ?? "",
    signedDate: decoded.signedDate ?? 0,
    environment: decoded.environment ?? "",
    expiresDate: decoded.expiresDate,
    isUpgraded: decoded.isUpgraded,
    offerType: decoded.offerType,
    offerIdentifier: decoded.offerIdentifier,
    revocationDate: decoded.revocationDate,
    revocationReason: decoded.revocationReason,
    appAccountToken: decoded.appAccountToken,
  };
}

export async function verifySandboxSignedTransaction(
  signedTransactionInfo: string,
  bundleId: string,
): Promise<AppleTransactionPayload> {
  return verifySignedTransaction(signedTransactionInfo, bundleId, "Sandbox");
}

/**
 * Merge the two Apple-signed views of one transaction. The App Store Server
 * API remains authoritative for the transaction, while the StoreKit JWS is
 * independently verified and supplies appAccountToken when Apple's API
 * response omits that optional field.
 */
export function reconcileVerifiedTransactionPayloads(
  server: AppleTransactionPayload,
  storeKit: AppleTransactionPayload,
): AppleTransactionPayload {
  const fields: Array<keyof AppleTransactionPayload> = [
    "transactionId",
    "originalTransactionId",
    "bundleId",
    "productId",
    "type",
    "quantity",
    "environment",
  ];
  for (const field of fields) {
    if (server[field] !== storeKit[field]) {
      throw new Error(`Apple transaction mismatch: ${String(field)}`);
    }
  }

  if (
    server.appAccountToken && storeKit.appAccountToken &&
    server.appAccountToken.toLowerCase() !==
      storeKit.appAccountToken.toLowerCase()
  ) {
    throw new Error("Apple transaction mismatch: appAccountToken");
  }

  return {
    ...server,
    appAccountToken: server.appAccountToken ?? storeKit.appAccountToken,
  };
}
