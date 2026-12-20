import {
  Environment,
  SignedDataVerifier,
} from "npm:@apple/app-store-server-library@3.1.0";
import { Buffer } from "node:buffer";
import type { AppleTransactionPayload } from "./_apple_api.ts";

export function isSandboxFallbackEligible(
  environment: string,
  hasSignedTransactionInfo: boolean,
): boolean {
  return environment === "Sandbox" && hasSignedTransactionInfo;
}

const appleRootCertificates = [
  new URL(
    "../app-store-server-notification/certs/AppleRootCA-G2.cer",
    import.meta.url,
  ),
  new URL(
    "../app-store-server-notification/certs/AppleRootCA-G3.cer",
    import.meta.url,
  ),
];

/**
 * Verifies a StoreKit 2 transaction locally with Apple's official verifier.
 * This is deliberately Sandbox-only and never accepts decoded client data.
 */
export async function verifySandboxSignedTransaction(
  signedTransactionInfo: string,
  bundleId: string,
): Promise<AppleTransactionPayload> {
  const roots = await Promise.all(
    appleRootCertificates.map(async (url) =>
      Buffer.from(await Deno.readFile(url))
    ),
  );
  const verifier = new SignedDataVerifier(
    roots,
    true, // online certificate revocation and freshness checks
    Environment.SANDBOX,
    bundleId,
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
