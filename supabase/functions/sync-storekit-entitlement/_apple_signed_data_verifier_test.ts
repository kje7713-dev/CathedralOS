import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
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
  const g2Notification = await Deno.readFile(
    new URL(
      "../app-store-server-notification/certs/AppleRootCA-G2.cer",
      import.meta.url,
    ),
  );
  assertEquals(
    g2,
    g2Notification,
    "deployed functions must use the same Apple G2 root",
  );
});
