import { assertRejects } from "jsr:@std/assert@1";
import { verifyAppleNotification } from "./_apple_verifier.ts";

Deno.test("notification verifier rejects missing or invalid environment configuration", async () => {
  const previousEnvironment = Deno.env.get("APP_STORE_ENVIRONMENT");
  const previousBundle = Deno.env.get("APP_STORE_BUNDLE_ID");
  try {
    Deno.env.set("APP_STORE_BUNDLE_ID", "com.example.cathedralos");
    Deno.env.delete("APP_STORE_ENVIRONMENT");
    await assertRejects(
      () => verifyAppleNotification("not-a-jws"),
      Error,
      "APP_STORE_ENVIRONMENT must be Sandbox or Production",
    );
    Deno.env.set("APP_STORE_ENVIRONMENT", "staging");
    await assertRejects(
      () => verifyAppleNotification("not-a-jws"),
      Error,
      "APP_STORE_ENVIRONMENT must be Sandbox or Production",
    );
  } finally {
    if (previousEnvironment === undefined) {
      Deno.env.delete("APP_STORE_ENVIRONMENT");
    } else Deno.env.set("APP_STORE_ENVIRONMENT", previousEnvironment);
    if (previousBundle === undefined) Deno.env.delete("APP_STORE_BUNDLE_ID");
    else Deno.env.set("APP_STORE_BUNDLE_ID", previousBundle);
  }
});

Deno.test("notification verifier restores PEM conversion when Deno X509 toString is unavailable", async () => {
  const { X509Certificate } = await import("node:crypto");
  const { embeddedAppleRootCertificates, ensureAppleX509CertificateToStringCompatibility } =
    await import("./_apple_verifier.ts");
  const root = embeddedAppleRootCertificates()[0];
  const prototype = X509Certificate.prototype as InstanceType<typeof X509Certificate> & {
    toString: (this: InstanceType<typeof X509Certificate>) => string;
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
    if (!pem.startsWith("-----BEGIN CERTIFICATE-----\n")) throw new Error("PEM header missing");
    if (!pem.endsWith("\n-----END CERTIFICATE-----\n")) throw new Error("PEM footer missing");
  } finally {
    if (descriptor) Object.defineProperty(prototype, "toString", descriptor);
    if (marker === undefined) delete prototype.__cathedralosAppleToStringShim;
    else prototype.__cathedralosAppleToStringShim = marker;
  }
});
