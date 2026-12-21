import { Environment } from "npm:@apple/app-store-server-library@3.1.0";
import { Buffer } from "node:buffer";
import { CompactSign } from "npm:jose@6.3.1";
import {
  AccessDescription,
  AttributeTypeAndValue,
  BasicConstraints,
  BasicOCSPResponse,
  CertID,
  Certificate,
  Extension,
  ExtKeyUsage,
  GeneralName,
  InfoAccess,
  OCSPRequest,
  OCSPResponse,
  ResponseBytes,
  SingleResponse,
} from "npm:pkijs@4.0.1";
import {
  BitString,
  Constructed,
  Enumerated,
  GeneralizedTime,
  Integer,
  Null,
  OctetString,
  Primitive,
  Utf8String,
} from "npm:asn1js@4.1.0";
import { AppleWebCryptoVerifier } from "./apple_webcrypto_verifier.ts";
import {
  embeddedAppleRootCertificates,
  isSandboxFallbackEligible,
  verifySandboxSignedTransaction,
} from "../sync-storekit-entitlement/_apple_signed_data_verifier.ts";
import { embeddedAppleRootCertificates as notificationRoots } from "../app-store-server-notification/_apple_verifier.ts";

const bundle = "com.example.cathedralos";
const now = Date.now();
let serial = 0;
type Identity = { cert: Certificate; keys: CryptoKeyPair; der: Buffer };

function assert(
  condition: unknown,
  message = "Assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejects(
  action: () => Promise<unknown>,
  expected?: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (expected) {
      const reason = error instanceof Error
        ? String(error.cause ?? error.message)
        : String(error);
      assert(reason.includes(expected), "Unexpected rejection: " + reason);
    }
    return;
  }
  throw new Error("Expected verifier to reject");
}

function extension(
  extnID: string,
  schema: { toBER(): ArrayBuffer },
  critical = false,
): Extension {
  return new Extension({ extnID, critical, extnValue: schema.toBER() });
}

async function identity(
  name: string,
  ca: boolean,
  issuer?: Identity,
  marker?: string,
  ocspSigner = false,
  signer = issuer,
  digitalSignature = true,
  notBefore = new Date(now - 86_400_000),
  notAfter = new Date(now + 86_400_000),
  signatureHash?: "SHA-256" | "SHA-384" | "SHA-512",
): Promise<Identity> {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: issuer ? "P-256" : "P-384" },
    true,
    ["sign", "verify"],
  );
  const cert = new Certificate();
  cert.version = 2;
  cert.serialNumber = new Integer({ value: ++serial });
  cert.subject.typesAndValues.push(
    new AttributeTypeAndValue({
      type: "2.5.4.3",
      value: new Utf8String({ value: name }),
    }),
  );
  cert.issuer = issuer?.cert.subject ?? cert.subject;
  cert.notBefore.value = notBefore;
  cert.notAfter.value = notAfter;
  cert.extensions = [
    extension("2.5.29.19", new BasicConstraints({ cA: ca }).toSchema(), true),
    extension(
      "2.5.29.15",
      new BitString({
        unusedBits: ca ? 1 : 7,
        valueHex: new Uint8Array([
          ca ? 0x86 : digitalSignature ? 0x80 : 0x40,
        ]).buffer,
      }),
      true,
    ),
  ];
  if (marker) cert.extensions.push(extension(marker, new Null()));
  if (ocspSigner) {
    cert.extensions.push(
      extension(
        "2.5.29.37",
        new ExtKeyUsage({ keyPurposes: ["1.3.6.1.5.5.7.3.9"] }).toSchema(),
      ),
    );
  }
  if (issuer) {
    cert.extensions.push(extension(
      "1.3.6.1.5.5.7.1.1",
      new InfoAccess({
        accessDescriptions: [
          new AccessDescription({
            accessMethod: "1.3.6.1.5.5.7.48.1",
            accessLocation: new GeneralName({
              type: 6,
              value: "http://ocsp.apple.com/" + name,
            }),
          }),
        ],
      }).toSchema(),
    ));
  }
  await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
  await cert.sign(
    signer?.keys.privateKey ?? keys.privateKey,
    signatureHash ?? (!signer ||
        (signer.keys.privateKey.algorithm as EcKeyAlgorithm).namedCurve ===
          "P-384"
      ? "SHA-384"
      : "SHA-256"),
  );
  const der = Buffer.from(cert.toSchema(true).toBER(false));
  return { cert, keys, der };
}

async function ocsp(
  subject: Identity,
  issuer: Identity,
  status = 0,
  signer = issuer,
  stale = false,
  responderByKey = false,
): Promise<Response> {
  const id = await CertID.create(subject.cert, {
    hashAlgorithm: "SHA-256",
    issuerCertificate: issuer.cert,
  });
  const basic = new BasicOCSPResponse();
  basic.tbsResponseData.responderID = responderByKey
    ? new OctetString({
      valueHex: await crypto.subtle.digest(
        "SHA-1",
        signer.cert.subjectPublicKeyInfo.subjectPublicKey.valueBlock
          .valueHexView as BufferSource,
      ),
    })
    : signer.cert.subject;
  basic.tbsResponseData.producedAt = new Date();
  basic.tbsResponseData.responses.push(
    new SingleResponse({
      certID: id,
      certStatus: status === 1
        ? new Constructed({
          idBlock: { tagClass: 3, tagNumber: 1 },
          value: [new GeneralizedTime({ valueDate: new Date(now - 60_000) })],
        })
        : new Primitive({ idBlock: { tagClass: 3, tagNumber: status } }),
      thisUpdate: new Date(now - 120_000),
      nextUpdate: new Date(stale ? now - 90_000 : now + 3_600_000),
    }),
  );
  basic.certs = signer === issuer ? [] : [signer.cert];
  await basic.sign(
    signer.keys.privateKey,
    (signer.keys.privateKey.algorithm as EcKeyAlgorithm).namedCurve === "P-384"
      ? "SHA-384"
      : "SHA-256",
  );
  const response = new OCSPResponse({
    responseStatus: new Enumerated({ value: 0 }),
    responseBytes: new ResponseBytes({
      responseType: "1.3.6.1.5.5.7.48.1.1",
      response: new OctetString({ valueHex: basic.toSchema().toBER() }),
    }),
  });
  return new Response(response.toSchema().toBER(), { status: 200 });
}

async function signed(
  leaf: Identity,
  inter: Identity,
  root: Identity,
  payload: object,
): Promise<string> {
  return await new CompactSign(
    new TextEncoder().encode(JSON.stringify(payload)),
  )
    .setProtectedHeader({
      alg: "ES256",
      x5c: [leaf, inter, root].map((c) => c.der.toString("base64")),
    })
    .sign(leaf.keys.privateKey);
}

Deno.test("Web Crypto Apple verifier: positive transaction, notification, and fail-closed regressions", async () => {
  const root = await identity("Root", true);
  const inter = await identity(
    "Intermediate",
    true,
    root,
    "1.2.840.113635.100.6.2.1",
    false,
    root,
    true,
    new Date(now - 86_400_000),
    new Date(now + 86_400_000),
    "SHA-256",
  );
  const leaf = await identity(
    "Leaf",
    false,
    inter,
    "1.2.840.113635.100.6.11.1",
    false,
    inter,
    true,
    new Date(now - 86_400_000),
    new Date(now + 86_400_000),
    "SHA-384",
  );
  const delegate = await identity("Responder", false, inter, undefined, true);
  const noEkuDelegate = await identity("No EKU Responder", false, inter);
  const noDigitalDelegate = await identity(
    "No Digital Signature Responder",
    false,
    inter,
    undefined,
    true,
    inter,
    false,
  );
  const expiredDelegate = await identity(
    "Expired Responder",
    false,
    inter,
    undefined,
    true,
    inter,
    true,
    new Date(now - 172_800_000),
    new Date(now - 86_400_000),
  );
  const badSignatureDelegate = await identity(
    "Bad Signature Responder",
    false,
    inter,
    undefined,
    true,
    root,
  );
  const impostor = await identity("Impostor", false, root, undefined, true);
  const tx = {
    bundleId: bundle,
    environment: "Sandbox",
    transactionId: "123",
    productId: "credits",
  };
  const jws = await signed(leaf, inter, root, tx);
  let calls = 0;
  let mode = "good";
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    const path = new URL(String(input)).pathname;
    assert(init?.method === "POST" && init.body instanceof ArrayBuffer);
    const request = OCSPRequest.fromBER(init.body);
    const expectedID = await CertID.create(
      path === "/Leaf" ? leaf.cert : inter.cert,
      {
        hashAlgorithm: "SHA-256",
        issuerCertificate: path === "/Leaf" ? inter.cert : root.cert,
      },
    );
    assert(
      request.tbsRequest.requestList.length === 1 &&
        request.tbsRequest.requestList[0].reqCert.isEqual(expectedID),
    );
    if (path === "/Leaf") {
      if (mode === "wrong-cert") return await ocsp(inter, root);
      if (mode === "network") throw new Error("network failure");
      if (mode === "unknown") return await ocsp(leaf, inter, 2);
      if (mode === "revoked") return await ocsp(leaf, inter, 1);
      if (mode === "stale") return await ocsp(leaf, inter, 0, inter, true);
      if (mode === "impostor") return await ocsp(leaf, inter, 0, impostor);
      if (mode === "no-eku") return await ocsp(leaf, inter, 0, noEkuDelegate);
      if (mode === "no-digital") {
        return await ocsp(leaf, inter, 0, noDigitalDelegate);
      }
      if (mode === "expired") {
        return await ocsp(leaf, inter, 0, expiredDelegate);
      }
      if (mode === "bad-signature") {
        return await ocsp(leaf, inter, 0, badSignatureDelegate);
      }
      if (mode === "key-hash") {
        return await ocsp(leaf, inter, 0, delegate, false, true);
      }
      return await ocsp(
        leaf,
        inter,
        0,
        mode === "delegated" ? delegate : inter,
      );
    }
    assert(path === "/Intermediate");
    return await ocsp(inter, root);
  };
  const verifier = () =>
    new AppleWebCryptoVerifier(
      [root.der],
      Environment.SANDBOX,
      bundle,
      undefined,
      fetcher,
    );
  assert(
    (await verifier().verifyAndDecodeTransaction(jws)).transactionId === "123",
  );
  assert(calls === 2, "Both certificates must receive revocation checks");
  // This delegated responder is directly signed by the verified issuer but is
  // not itself a trusted root. It reproduces the Supabase-Deno path-builder
  // failure and must be accepted only through narrow responder authorization.
  mode = "delegated";
  assert(
    (await verifier().verifyAndDecodeTransaction(jws)).transactionId === "123",
  );
  mode = "key-hash";
  assert(
    (await verifier().verifyAndDecodeTransaction(jws)).transactionId === "123",
  );
  mode = "good";
  const notification = await signed(leaf, inter, root, {
    notificationType: "ONE_TIME_CHARGE",
    notificationUUID: "id",
    data: {
      bundleId: bundle,
      environment: "Sandbox",
      signedTransactionInfo: jws,
    },
  });
  const decoded = await verifier().verifyAndDecodeNotification(notification);
  assert(decoded.data?.signedTransactionInfo === jws);
  const nested = await verifier().verifyAndDecodeTransaction(
    decoded.data!.signedTransactionInfo!,
  );
  assert(nested.transactionId === "123");
  for (
    const [failure, reason] of [
      ["unknown", "revoked or unknown"],
      ["revoked", "revoked or unknown"],
      ["stale", "Stale or invalid"],
      ["impostor", "not authorized"],
      ["no-eku", "not authorized"],
      ["no-digital", "not authorized"],
      ["expired", ""],
      ["bad-signature", ""],
      ["network", "network failure"],
      ["wrong-cert", "does not uniquely identify"],
    ]
  ) {
    mode = failure;
    await rejects(() => verifier().verifyAndDecodeTransaction(jws), reason);
  }
  mode = "good";
  const parts = jws.split(".");
  parts[1] = Buffer.from(JSON.stringify({ ...tx, transactionId: "tampered" }))
    .toString("base64url");
  calls = 0;
  await rejects(() => verifier().verifyAndDecodeTransaction(parts.join(".")));
  assert(calls === 0, "Invalid signature must not make OCSP requests");
  const wrongBundle = await signed(leaf, inter, root, {
    ...tx,
    bundleId: "other",
  });
  await rejects(() => verifier().verifyAndDecodeTransaction(wrongBundle));
  const wrongEnvironment = await signed(leaf, inter, root, {
    ...tx,
    environment: "Production",
  });
  await rejects(() => verifier().verifyAndDecodeTransaction(wrongEnvironment));
  const otherRoot = await identity("Other Root", true);
  const untrusted = new AppleWebCryptoVerifier(
    [otherRoot.der],
    Environment.SANDBOX,
    bundle,
    undefined,
    fetcher,
  );
  await rejects(() => untrusted.verifyAndDecodeTransaction(jws));
  const missingMarker = await identity("Bad", false, inter);
  const noMarker = await signed(missingMarker, inter, root, tx);
  await rejects(() => verifier().verifyAndDecodeTransaction(noMarker));
});

Deno.test("both deployed wrappers retain embedded Apple roots and sandbox-only eligibility", async () => {
  const roots = embeddedAppleRootCertificates();
  assert(roots.length === 2 && notificationRoots().length === 2);
  assert(roots.every((root, i) => root.equals(notificationRoots()[i])));
  assert(isSandboxFallbackEligible("Sandbox", true));
  assert(!isSandboxFallbackEligible("Production", true));
  assert(!isSandboxFallbackEligible("Sandbox", false));
  await rejects(() =>
    verifySandboxSignedTransaction(
      "eyJhbGciOiJFUzI1NiJ9.invalid.invalid",
      bundle,
    )
  );
});
