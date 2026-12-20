import { assertEquals, assertMatch } from "jsr:@std/assert@1";
import { jwtVerify } from "npm:jose@6.1.0";
import { appleApiBaseUrl, createAppleApiJWT } from "./_apple_api.ts";

function pem(bytes: ArrayBuffer, label: string): string {
  const data = new Uint8Array(bytes);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  const base64 = btoa(binary).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----`;
}

Deno.test("createAppleApiJWT emits an Apple-compatible ES256 JWT", async () => {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const privateKey = pem(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
    "PRIVATE KEY",
  );
  const token = await createAppleApiJWT({
    keyId: "TESTKEY123",
    issuerId: "00000000-0000-0000-0000-000000000000",
    privateKeyPem: privateKey,
    bundleId: "com.example.cathedralos",
    environment: "Sandbox",
  });

  assertMatch(token, /^[^.]+\.[^.]+\.[^.]+$/);
  const verified = await jwtVerify(token, keys.publicKey, {
    algorithms: ["ES256"],
  });
  assertEquals(verified.protectedHeader.kid, "TESTKEY123");
  assertEquals(verified.payload.iss, "00000000-0000-0000-0000-000000000000");
  assertEquals(verified.payload.aud, "appstoreconnect-v1");
  assertEquals(verified.payload.bid, "com.example.cathedralos");
});

Deno.test("Apple API routing uses the current sandbox hostname", () => {
  assertEquals(
    appleApiBaseUrl("Sandbox"),
    "https://api.storekit-sandbox.apple.com",
  );
  assertEquals(
    appleApiBaseUrl("Production"),
    "https://api.storekit.apple.com",
  );
});
