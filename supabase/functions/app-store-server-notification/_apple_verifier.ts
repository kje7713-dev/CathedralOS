import {
  Environment,
  SignedDataVerifier,
} from "npm:@apple/app-store-server-library@3.1.0";
import { Buffer } from "node:buffer";
import { X509Certificate } from "node:crypto";

// Embedded DER roots make the deployed notification verifier self-contained.
// The checked-in .cer files remain auditable source copies and are compared in tests.
const APPLE_ROOT_CERTIFICATE_BASE64 = [
  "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",
] as const;

export function embeddedAppleRootCertificates(): Buffer[] {
  return APPLE_ROOT_CERTIFICATE_BASE64.map((certificate) =>
    Buffer.from(certificate, "base64")
  );
}

const APPLE_CERTIFICATE_DER_BY_FINGERPRINT = new Map<string, Buffer>();

function registerAppleCertificateDer(certificate: Buffer): void {
  const fingerprint = new X509Certificate(certificate).fingerprint256;
  APPLE_CERTIFICATE_DER_BY_FINGERPRINT.set(fingerprint.toUpperCase(), certificate);
}

function registerAppleCertificateChainFromJws(jws: string): void {
  const encodedHeader = jws.split(".")[0];
  if (!encodedHeader) return;
  const base64 = encodedHeader.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(encodedHeader.length / 4) * 4, "=");
  const header = JSON.parse(
    new TextDecoder().decode(Buffer.from(base64, "base64")),
  ) as { x5c?: string[] };
  for (const certificate of header.x5c ?? []) {
    registerAppleCertificateDer(Buffer.from(certificate, "base64"));
  }
}

function certificateDerBytes(certificate: X509Certificate): Buffer {
  const der = APPLE_CERTIFICATE_DER_BY_FINGERPRINT.get(
    certificate.fingerprint256.toUpperCase(),
  );
  if (!der) {
    throw new Error(
      "Unable to recover X509 certificate DER bytes from the verified JWS chain",
    );
  }
  return der;
}

/**
 * Supabase's Deno runtime currently exposes X509Certificate.raw and all of the
 * certificate primitives used by Apple's verifier, but its inherited
 * X509Certificate.prototype.toString throws ERR_NOT_IMPLEMENTED. The official
 * library uses toString only for PEM/cache/OCSP inputs. Restore the documented
 * Node-compatible PEM representation without changing certificate validation.
 */
export function ensureAppleX509CertificateToStringCompatibility(
  rootCertificate: Buffer,
): void {
  const prototype = X509Certificate.prototype as X509Certificate & {
    raw: Buffer;
    toJSON: () => string;
    toString: (this: X509Certificate) => string;
    __cathedralosAppleX509Shim?: boolean;
  };
  registerAppleCertificateDer(rootCertificate);
  if (prototype.__cathedralosAppleX509Shim) return;

  let rawUnsupported = false;
  try {
    void new X509Certificate(rootCertificate).raw;
  } catch (error) {
    if (!(error instanceof Error) ||
      !error.message.includes("X509Certificate.prototype.raw")) {
      throw error;
    }
    rawUnsupported = true;
  }
  if (rawUnsupported) {
    Object.defineProperty(prototype, "raw", {
      configurable: true,
      get(this: X509Certificate): Buffer {
        return certificateDerBytes(this);
      },
    });
  }

  let toStringUnsupported = false;
  try {
    new X509Certificate(rootCertificate).toString();
  } catch (error) {
    if (!(error instanceof Error) ||
      !error.message.includes("X509Certificate.prototype.toString")) {
      throw error;
    }
    toStringUnsupported = true;
  }
  if (toStringUnsupported) {
    Object.defineProperty(prototype, "toString", {
      configurable: true,
      writable: true,
      value(this: X509Certificate): string {
        const base64 = certificateDerBytes(this).toString("base64");
        const body = base64.match(/.{1,64}/g)?.join("\n") ?? "";
        return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
      },
    });
  }
  Object.defineProperty(prototype, "__cathedralosAppleX509Shim", {
    configurable: true,
    writable: true,
    value: rawUnsupported || toStringUnsupported,
  });
}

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

  const roots = embeddedAppleRootCertificates();
  registerAppleCertificateChainFromJws(signedPayload);
  ensureAppleX509CertificateToStringCompatibility(roots[0]);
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
  let transaction: VerifiedAppleNotification["transaction"];
  if (signedTransactionInfo) {
    registerAppleCertificateChainFromJws(signedTransactionInfo);
    transaction = await verifier.verifyAndDecodeTransaction(
      signedTransactionInfo,
    );
  }
  return { notification, transaction };
}
