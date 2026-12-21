import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { X509Certificate } from "node:crypto";
import {
  embeddedAppleRootCertificates,
  ensureAppleX509CertificateToStringCompatibility,
  isSandboxFallbackEligible,
  verifySandboxSignedTransaction,
} from "./_apple_signed_data_verifier.ts";

Deno.test("fallback is limited to Sandbox with a signed transaction", () => {
  assert(isSandboxFallbackEligible("Sandbox", true));
  assert(!isSandboxFallbackEligible("Production", true));
  assert(!isSandboxFallbackEligible("Sandbox", false));
  assert(!isSandboxFallbackEligible("sandbox", true));
});

Deno.test("official verifier rejects an invalid transaction signature", async () => {
  await assertRejects(
    () =>
      verifySandboxSignedTransaction(
        "eyJhbGciOiJFUzI1NiJ9.invalid.invalid",
        "com.savagesbydesign.CathedralOS",
      ),
  );
});

Deno.test("Apple root certificates are present beside the deployed function", async () => {
  for (const name of ["G2", "G3"]) {
    const bytes = await Deno.readFile(
      new URL(`./certs-AppleRootCA-${name}.cer`, import.meta.url),
    );
    assert(bytes.byteLength > 0);
  }
  const g2 = await Deno.readFile(
    new URL("./certs-AppleRootCA-G2.cer", import.meta.url),
  );
  const g3 = await Deno.readFile(
    new URL("./certs-AppleRootCA-G3.cer", import.meta.url),
  );
  const embedded = embeddedAppleRootCertificates();
  assertEquals(
    Array.from(embedded[0]),
    Array.from(g2),
    "G2 bytes are embedded in the compiled verifier",
  );
  assertEquals(
    Array.from(embedded[1]),
    Array.from(g3),
    "G3 bytes are embedded in the compiled verifier",
  );
  const g2Notification = await Deno.readFile(
    new URL(
      "../app-store-server-notification/certs/AppleRootCA-G2.cer",
      import.meta.url,
    ),
  );
  assertEquals(
    g2,
    g2Notification,
    "checked-in deployment roots must remain identical",
  );
});


Deno.test("Apple verifier restores PEM conversion when Deno X509 toString is unavailable", async () => {
  const root = embeddedAppleRootCertificates()[0];
  const prototype = X509Certificate.prototype as X509Certificate & {
    toString: (this: X509Certificate) => string;
    __cathedralosAppleToStringShim?: boolean;
  };
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "toString");
  const marker = prototype.__cathedralosAppleToStringShim;
  try {
    prototype.__cathedralosAppleToStringShim = undefined;
    Object.defineProperty(prototype, "toString", {
      configurable: true,
      writable: true,
      value() {
        throw new Error("Not implemented: crypto.X509Certificate.prototype.toString");
      },
    });
    ensureAppleX509CertificateToStringCompatibility(root);
    const pem = new X509Certificate(root).toString();
    assert(pem.startsWith("-----BEGIN CERTIFICATE-----\n"));
    assert(pem.endsWith("\n-----END CERTIFICATE-----\n"));
  } finally {
    if (descriptor) Object.defineProperty(prototype, "toString", descriptor);
    if (marker === undefined) {
      delete prototype.__cathedralosAppleToStringShim;
    } else {
      prototype.__cathedralosAppleToStringShim = marker;
    }
  }
});
