import { assertEquals } from "jsr:@std/assert@1";
import { loadAppleApiConfig } from "./_apple_api.ts";

const names = [
  "APP_STORE_KEY_ID",
  "APP_STORE_ISSUER_ID",
  "APP_STORE_PRIVATE_KEY",
  "APP_STORE_BUNDLE_ID",
  "APP_STORE_ENVIRONMENT",
];

Deno.test("Apple environment accepts normalized Sandbox and Production values", () => {
  const previous = new Map(names.map((name) => [name, Deno.env.get(name)]));
  try {
    Deno.env.set("APP_STORE_KEY_ID", "key");
    Deno.env.set("APP_STORE_ISSUER_ID", "issuer");
    Deno.env.set("APP_STORE_PRIVATE_KEY", "pem");
    Deno.env.set("APP_STORE_BUNDLE_ID", "com.example.cathedralos");

    Deno.env.set("APP_STORE_ENVIRONMENT", "  sandbox ");
    assertEquals(loadAppleApiConfig()?.environment, "Sandbox");
    Deno.env.set("APP_STORE_ENVIRONMENT", "PRODUCTION");
    assertEquals(loadAppleApiConfig()?.environment, "Production");
    Deno.env.set("APP_STORE_ENVIRONMENT", "staging");
    assertEquals(loadAppleApiConfig(), null);
    Deno.env.delete("APP_STORE_ENVIRONMENT");
    assertEquals(loadAppleApiConfig(), null);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});
