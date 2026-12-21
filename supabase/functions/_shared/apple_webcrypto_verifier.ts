// Apple 3.1.0's native X509 methods are not implemented in older Edge Runtime.
// Keep Apple's public transaction/notification and schema checks; override
// only its protected JWS verification hook with Web Crypto primitives.
import {
  Environment,
  SignedDataVerifier,
  VerificationException,
  VerificationStatus,
} from "npm:@apple/app-store-server-library@3.1.0";
import { Buffer } from "node:buffer";
import {
  compactVerify,
  decodeProtectedHeader,
  importX509,
} from "npm:jose@6.3.1";
import {
  BasicConstraints,
  BasicOCSPResponse,
  CertID,
  Certificate,
  ExtKeyUsage,
  InfoAccess,
  OCSPRequest,
  OCSPResponse,
  RelativeDistinguishedNames,
} from "npm:pkijs@4.0.1";
import { fromBER, OctetString } from "npm:asn1js@4.1.0";

const MAX_JWS_LENGTH = 256 * 1024;
const MAX_CERT_LENGTH = 16 * 1024;
const MAX_OCSP_BYTES = 256 * 1024;
const CLOCK_SKEW_MS = 60_000;
const OCSP_TIMEOUT_MS = 15_000;
const LEAF_OID = "1.2.840.113635.100.6.11.1";
const INTERMEDIATE_OID = "1.2.840.113635.100.6.2.1";

type Fetcher = typeof fetch;

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function parseCertificate(der: Buffer): Certificate {
  requireValid(
    der.length > 0 && der.length <= MAX_CERT_LENGTH,
    "Invalid certificate size",
  );
  const parsed = fromBER(der);
  requireValid(parsed.offset === der.length, "Invalid certificate DER");
  return new Certificate({ schema: parsed.result });
}

function decodeCertificate(value: unknown): Buffer {
  requireValid(
    typeof value === "string" &&
      value.length <= Math.ceil(MAX_CERT_LENGTH / 3) * 4,
    "Invalid certificate encoding",
  );
  requireValid(
    /^[A-Za-z0-9+/]+={0,2}$/.test(value),
    "Invalid certificate encoding",
  );
  const der = Buffer.from(value, "base64");
  requireValid(der.toString("base64") === value, "Invalid certificate base64");
  return der;
}

function pem(der: Buffer): string {
  return "-----BEGIN CERTIFICATE-----\n" +
    der.toString("base64").match(/.{1,64}/g)!.join("\n") +
    "\n-----END CERTIFICATE-----";
}

function checkDate(cert: Certificate, now: number): void {
  const start = cert.notBefore.value.getTime();
  const end = cert.notAfter.value.getTime();
  requireValid(
    Number.isFinite(start) && Number.isFinite(end) &&
      start <= now + CLOCK_SKEW_MS && end >= now - CLOCK_SKEW_MS,
    "Certificate outside validity period",
  );
}

function sameCertificate(left: Certificate, right: Certificate): boolean {
  return Buffer.from(left.toSchema(true).toBER(false)).equals(
    Buffer.from(right.toSchema(true).toBER(false)),
  );
}

function hasDigitalSignatureUsage(cert: Certificate): boolean {
  const extension = cert.extensions?.find((item) =>
    item.extnID === "2.5.29.15"
  );
  if (!extension) return true;
  const parsed = fromBER(extension.extnValue.valueBlock.valueHexView);
  requireValid(parsed.offset !== -1, "Invalid responder key usage");
  const value = parsed.result as { valueBlock?: { valueHex?: ArrayBuffer } };
  const bytes = new Uint8Array(
    value.valueBlock?.valueHex ?? new ArrayBuffer(0),
  );
  return bytes.length > 0 && (bytes[0] & 0x80) !== 0;
}

function hasOcspSigningUsage(cert: Certificate): boolean {
  const extension = cert.extensions?.find((item) =>
    item.extnID === "2.5.29.37"
  );
  if (!extension) return false;
  if (extension.parsedValue instanceof ExtKeyUsage) {
    return extension.parsedValue.keyPurposes.includes("1.3.6.1.5.5.7.3.9");
  }
  const parsed = fromBER(extension.extnValue.valueBlock.valueHexView);
  requireValid(parsed.offset !== -1, "Invalid responder extended key usage");
  const value = parsed.result as {
    valueBlock?: { value?: Array<{ valueBlock?: { value?: string } }> };
  };
  return value.valueBlock?.value?.some((item) =>
    item.valueBlock?.value === "1.3.6.1.5.5.7.3.9"
  ) === true;
}

async function matchesResponderId(
  cert: Certificate,
  responderId: unknown,
): Promise<boolean> {
  if (responderId instanceof RelativeDistinguishedNames) {
    return cert.subject.isEqual(responderId);
  }
  if (responderId instanceof OctetString) {
    const key =
      cert.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView;
    const digest = await crypto.subtle.digest("SHA-1", Buffer.from(key));
    return Buffer.from(digest).equals(
      Buffer.from(responderId.valueBlock.valueHex),
    );
  }
  return false;
}

async function verifyOcspResponder(
  basic: BasicOCSPResponse,
  issuer: Certificate,
  requestedId: CertID,
): Promise<void> {
  requireValid(
    basic.tbsResponseData.responses.length === 1 &&
      basic.tbsResponseData.responses[0].certID.isEqual(requestedId),
    "OCSP response contains an unexpected certificate identity",
  );
  basic.certs = [...(basic.certs ?? []), issuer];
  const candidates = basic.certs;
  for (const candidate of candidates) {
    if (
      !await matchesResponderId(candidate, basic.tbsResponseData.responderID)
    ) {
      continue;
    }
    if (!sameCertificate(candidate, issuer)) {
      checkDate(candidate, Date.now());
      requireValid(
        candidate.issuer.isEqual(issuer.subject),
        "OCSP responder is not authorized: not directly issued by the certificate issuer",
      );
      requireValid(
        hasOcspSigningUsage(candidate),
        "OCSP responder is not authorized: lacks OCSP signing usage",
      );
      requireValid(
        hasDigitalSignatureUsage(candidate),
        "OCSP responder is not authorized: lacks digital-signature usage",
      );
      requireValid(
        await candidate.verify(issuer),
        "OCSP responder is not authorized: issuer signature is invalid",
      );
    }
    // PKI.js's normal path builder rejects the responder in Supabase Deno even
    // when the responder is the verified issuer or a directly issued, authorized
    // OCSP signer. We have performed that narrow authorization above; use PKI.js
    // only for the response signature and SingleResponse authorization.
    requireValid(
      await basic.verify({ trustedResponders: [candidate] }),
      "Invalid OCSP response signature or responder",
    );
    return;
  }
  throw new Error("OCSP response signer identity is not authorized");
}

function hasExtension(cert: Certificate, oid: string): boolean {
  return cert.extensions?.some((extension) => extension.extnID === oid) ===
    true;
}

function isCA(cert: Certificate): boolean {
  const constraints = cert.extensions?.find((extension) =>
    extension.extnID === "2.5.29.19"
  )?.parsedValue;
  return constraints instanceof BasicConstraints && constraints.cA;
}

function ocspUrl(cert: Certificate): URL {
  const access = cert.extensions?.find((extension) =>
    extension.extnID === "1.3.6.1.5.5.7.1.1"
  )?.parsedValue;
  requireValid(access instanceof InfoAccess, "Missing OCSP access information");
  const entry = access.accessDescriptions.find((description) =>
    description.accessMethod === "1.3.6.1.5.5.7.48.1" &&
    description.accessLocation.type === 6 &&
    typeof description.accessLocation.value === "string"
  );
  requireValid(entry, "Missing OCSP responder URL");
  const url = new URL(entry.accessLocation.value);
  // Only called for an already verified Apple chain. No redirects or arbitrary hosts.
  requireValid(
    (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && !url.port &&
      (url.hostname === "ocsp.apple.com" || url.hostname === "ocsp2.apple.com"),
    "Unexpected Apple OCSP responder",
  );
  return url;
}

async function limitedResponse(response: Response): Promise<ArrayBuffer> {
  requireValid(response.ok && response.body, "OCSP request unsuccessful");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_OCSP_BYTES) {
        await reader.cancel();
        throw new Error("OCSP response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data.buffer;
}

async function checkOCSP(
  cert: Certificate,
  issuer: Certificate,
  fetcher: Fetcher,
): Promise<void> {
  const id = await CertID.create(cert, {
    hashAlgorithm: "SHA-256",
    issuerCertificate: issuer,
  });
  const request = new OCSPRequest();
  await request.createForCertificate(cert, {
    hashAlgorithm: "SHA-256",
    issuerCertificate: issuer,
  });
  const response = await fetcher(ocspUrl(cert), {
    method: "POST",
    headers: { "Content-Type": "application/ocsp-request" },
    body: request.toSchema(true).toBER(false),
    redirect: "error",
    signal: AbortSignal.timeout(OCSP_TIMEOUT_MS),
  });
  const bytes = await limitedResponse(response);
  const decoded = OCSPResponse.fromBER(bytes);
  requireValid(
    decoded.responseStatus.valueBlock.valueDec === 0 &&
      decoded.responseBytes?.responseType === "1.3.6.1.5.5.7.48.1.1",
    "Invalid OCSP response",
  );
  const basic = BasicOCSPResponse.fromBER(
    decoded.responseBytes.response.getValue(),
  );
  const matching = basic.tbsResponseData.responses.filter((entry) =>
    entry.certID.isEqual(id)
  );
  requireValid(
    matching.length === 1,
    "OCSP response does not uniquely identify certificate",
  );
  // OCSP responses may omit the issuer certificate when the issuer is the signer.
  // Authorize only that verified issuer or a directly issued OCSP-signing
  // responder; do not let PKI.js rebuild a broader responder path in Deno.
  await verifyOcspResponder(basic, issuer, id);
  const entry = matching[0];
  const status = await basic.getCertificateStatus(cert, issuer);
  requireValid(
    status.isForCertificate && status.status === 0,
    "Certificate revoked or unknown",
  );
  const now = Date.now();
  const thisUpdate = entry.thisUpdate.getTime();
  const nextUpdate = entry.nextUpdate?.getTime();
  requireValid(
    Number.isFinite(thisUpdate) && nextUpdate !== undefined &&
      Number.isFinite(nextUpdate) && thisUpdate <= now + CLOCK_SKEW_MS &&
      nextUpdate >= now - CLOCK_SKEW_MS && nextUpdate >= thisUpdate,
    "Stale or invalid OCSP response",
  );
}

/** Uses the official public Apple validation methods and always requires online checking. */
export class AppleWebCryptoVerifier extends SignedDataVerifier {
  private readonly trustedDer: Buffer[];
  private readonly ocspFetch: Fetcher;

  constructor(
    roots: Buffer[],
    environment: Environment,
    bundleId: string,
    appAppleId?: number,
    fetcher: Fetcher = fetch,
  ) {
    requireValid(
      environment === Environment.SANDBOX ||
        environment === Environment.PRODUCTION,
      "Unsupported Apple verification environment",
    );
    super(roots, true, environment, bundleId, appAppleId);
    this.trustedDer = roots.map((root) => Buffer.from(root));
    this.ocspFetch = fetcher;
  }

  protected override async verifyJWT<T>(
    jws: string,
    validator: { validate(value: unknown): value is T },
    _signedDateExtractor: (decodedJWT: T) => Date,
  ): Promise<T> {
    try {
      requireValid(jws.length <= MAX_JWS_LENGTH, "Apple JWS too large");
      const header = decodeProtectedHeader(jws);
      requireValid(header.alg === "ES256", "Unexpected Apple JWS algorithm");
      requireValid(
        Array.isArray(header.x5c) && header.x5c.length === 3,
        "Invalid Apple certificate chain length",
      );
      const [leafDer, intermediateDer, headerRootDer] = header.x5c.map(
        decodeCertificate,
      );
      const pinnedRoot = this.trustedDer.find((root) =>
        root.equals(headerRootDer)
      );
      requireValid(pinnedRoot, "Untrusted Apple root certificate");
      const leaf = parseCertificate(leafDer);
      const intermediate = parseCertificate(intermediateDer);
      const root = parseCertificate(pinnedRoot);
      const now = Date.now();
      for (const cert of [leaf, intermediate, root]) checkDate(cert, now);
      requireValid(
        isCA(intermediate) && !isCA(leaf) &&
          hasExtension(leaf, LEAF_OID) &&
          hasExtension(intermediate, INTERMEDIATE_OID),
        "Missing Apple certificate constraints",
      );
      requireValid(
        intermediate.issuer.isEqual(root.subject) &&
          leaf.issuer.isEqual(intermediate.subject) &&
          await intermediate.verify(root) && await leaf.verify(intermediate),
        "Invalid Apple certificate chain",
      );
      // Authenticate the JWS before making any revocation network requests.
      const key = await importX509(pem(leafDer), "ES256");
      const verified = await compactVerify(jws, key, { algorithms: ["ES256"] });
      const decoded: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(verified.payload),
      );
      requireValid(validator.validate(decoded), "Invalid Apple payload schema");
      await Promise.all([
        checkOCSP(leaf, intermediate, this.ocspFetch),
        checkOCSP(intermediate, root, this.ocspFetch),
      ]);
      return decoded;
    } catch (error) {
      throw new VerificationException(
        VerificationStatus.VERIFICATION_FAILURE,
        error instanceof Error ? error : undefined,
      );
    }
  }
}
