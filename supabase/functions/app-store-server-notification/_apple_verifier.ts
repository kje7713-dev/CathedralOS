import {
  Environment,
  SignedDataVerifier,
} from "npm:@apple/app-store-server-library@3.1.0";
import { Buffer } from "node:buffer";

const appleRootCertificates = [
  new URL("./certs/AppleRootCA-G2.cer", import.meta.url),
  new URL("./certs/AppleRootCA-G3.cer", import.meta.url),
];

export interface VerifiedNotification {
  notificationUUID?: string;
  notificationType?: string;
  subtype?: string;
  signedDate?: number;
  data?: {
    bundleId?: string;
    environment?: string;
    signedTransactionInfo?: string;
  };
  summary?: { bundleId?: string; environment?: string };
}

export interface VerifiedAppleNotification {
  notification: VerifiedNotification;
  transaction?: { transactionId?: string };
}

export async function verifyAppleNotification(
  signedPayload: string,
): Promise<VerifiedAppleNotification> {
  const bundleId = Deno.env.get("APP_STORE_BUNDLE_ID");
  const rawEnvironment = Deno.env.get("APP_STORE_ENVIRONMENT");
  const configuredEnvironment = rawEnvironment === undefined
    ? null
    : rawEnvironment.trim().toLowerCase() === "sandbox"
    ? "Sandbox"
    : rawEnvironment.trim().toLowerCase() === "production"
    ? "Production"
    : null;
  if (!configuredEnvironment) {
    throw new Error("APP_STORE_ENVIRONMENT must be Sandbox or Production");
  }
  if (!bundleId) throw new Error("APP_STORE_BUNDLE_ID is not configured");

  const environment = configuredEnvironment === "Sandbox"
    ? Environment.SANDBOX
    : Environment.PRODUCTION;
  const appAppleId = environment === Environment.PRODUCTION
    ? Number(Deno.env.get("APP_STORE_APPLE_ID"))
    : undefined;
  if (
    environment === Environment.PRODUCTION && !Number.isSafeInteger(appAppleId)
  ) {
    throw new Error(
      "APP_STORE_APPLE_ID is required for production notifications",
    );
  }

  const roots = await Promise.all(
    appleRootCertificates.map(async (url) =>
      Buffer.from(await Deno.readFile(url))
    ),
  );
  const verifier = new SignedDataVerifier(
    roots,
    true,
    environment,
    bundleId,
    appAppleId,
  );
  const notification = await verifier.verifyAndDecodeNotification(
    signedPayload,
  ) as VerifiedNotification;
  const signedTransactionInfo = notification.data?.signedTransactionInfo;
  const transaction = signedTransactionInfo
    ? await verifier.verifyAndDecodeTransaction(signedTransactionInfo)
    : undefined;
  return { notification, transaction };
}
