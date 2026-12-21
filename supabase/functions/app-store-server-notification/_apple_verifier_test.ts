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
