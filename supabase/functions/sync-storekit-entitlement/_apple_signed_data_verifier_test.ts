import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  embeddedAppleRootCertificates,
  isSandboxFallbackEligible,
  verifySandboxSignedTransaction,
  verifySignedTransaction,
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

Deno.test("official verifier exposes the Production path without accepting decoded data", async () => {
  await assertRejects(
    () =>
      verifySignedTransaction(
        "eyJhbGciOiJFUzI1NiJ9.invalid.invalid",
        "com.savagesbydesign.CathedralOS",
        "Production",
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
