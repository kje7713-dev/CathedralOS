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
    __cathedralosAppleX509Shim?: boolean;
    raw: Buffer;
    toJSON: () => string;
  };
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "toString");
  const rawDescriptor = Object.getOwnPropertyDescriptor(prototype, "raw");
  const jsonDescriptor = Object.getOwnPropertyDescriptor(prototype, "toJSON");
  const marker = prototype.__cathedralosAppleX509Shim;
  try {
    prototype.__cathedralosAppleX509Shim = undefined;
    Object.defineProperty(prototype, "toString", {
      configurable: true,
      writable: true,
      value() {
        throw new Error("Not implemented: crypto.X509Certificate.prototype.toString");
      },
    });
    Object.defineProperty(prototype, "raw", {
      configurable: true,
      get() {
        throw new Error("Not implemented: crypto.X509Certificate.prototype.raw");
      },
    });
    ensureAppleX509CertificateToStringCompatibility(root);
    const certificate = new X509Certificate(root);
    if (certificate.raw.length !== root.length) throw new Error("DER raw fallback missing");
    const pem = certificate.toString();
    if (!pem.startsWith("-----BEGIN CERTIFICATE-----\n")) throw new Error("PEM header missing");
    if (!pem.endsWith("\n-----END CERTIFICATE-----\n")) throw new Error("PEM footer missing");
  } finally {
    if (descriptor) Object.defineProperty(prototype, "toString", descriptor);
    if (rawDescriptor) Object.defineProperty(prototype, "raw", rawDescriptor);
    if (jsonDescriptor) Object.defineProperty(prototype, "toJSON", jsonDescriptor);
    if (marker === undefined) delete prototype.__cathedralosAppleX509Shim;
    else prototype.__cathedralosAppleX509Shim = marker;
  }
});
