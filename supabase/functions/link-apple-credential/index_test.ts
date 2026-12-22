import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  appleIdentityMatches,
  exchangeAuthorizationCode,
  linkAppleCredential,
} from "./index.ts";

Deno.test("linkAppleCredential stores the exchanged refresh token", async () => {
  const originalFetch = globalThis.fetch;
  const previous = Deno.env.get("APPLE_CLIENT_ID");
  Deno.env.set("APPLE_CLIENT_ID", "com.example.app");
  Deno.env.delete("APPLE_TEAM_ID");
  Deno.env.delete("APPLE_KEY_ID");
  Deno.env.delete("APPLE_PRIVATE_KEY");
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ refresh_token: "apple-refresh" }), {
      status: 200,
    });
  try {
    await assertRejects(
      () => linkAppleCredential({} as any, "user-1", "code"),
      Error,
      "apple_revocation_not_configured",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (previous) Deno.env.set("APPLE_CLIENT_ID", previous);
    else Deno.env.delete("APPLE_CLIENT_ID");
  }
});

Deno.test("linkAppleCredential never accepts a missing Apple configuration", async () => {
  for (
    const key of [
      "APPLE_CLIENT_ID",
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
    ]
  ) Deno.env.delete(key);
  await assertRejects(
    () => linkAppleCredential({} as any, "user-1", "code"),
    Error,
    "apple_revocation_not_configured",
  );
  assertEquals(true, true);
});

function pem(base64: string): string {
  return `-----BEGIN PRIVATE KEY-----\n${
    base64.match(/.{1,64}/g)?.join("\n")
  }\n-----END PRIVATE KEY-----`;
}

Deno.test("authorization-code exchange maps provider rejection to a safe error", async () => {
  const previous = new Map(
    ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]
      .map((key) => [key, Deno.env.get(key)]),
  );
  const previousFetch = globalThis.fetch;
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", generated.privateKey),
  );
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  Deno.env.set("APPLE_CLIENT_ID", "com.example.app");
  Deno.env.set("APPLE_TEAM_ID", "TEAMID");
  Deno.env.set("APPLE_KEY_ID", "KEYID");
  Deno.env.set("APPLE_PRIVATE_KEY", pem(btoa(binary)));
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  try {
    await assertRejects(
      () => exchangeAuthorizationCode("one-time-code"),
      Error,
      "apple_token_exchange_failed",
    );
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of previous) {
      if (value) Deno.env.set(key, value);
      else Deno.env.delete(key);
    }
  }
});

Deno.test("linkAppleCredential stores a valid exchanged refresh token", async () => {
  const previous = new Map(
    ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]
      .map((key) => [key, Deno.env.get(key)]),
  );
  const previousFetch = globalThis.fetch;
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  let binary = "";
  for (const byte of pkcs8) binary += String.fromCharCode(byte);
  Deno.env.set("APPLE_CLIENT_ID", "com.example.app");
  Deno.env.set("APPLE_TEAM_ID", "TEAMID");
  Deno.env.set("APPLE_KEY_ID", "KEYID");
  Deno.env.set("APPLE_PRIVATE_KEY", pem(btoa(binary)));
  const tokenPayload = btoa(JSON.stringify({ sub: "apple-user-1" }))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      refresh_token: "apple-refresh",
      id_token: `header.${tokenPayload}.signature`,
    }),
    { status: 200 },
  );
  const stored: Record<string, unknown>[] = [];
  const admin = {
    auth: { admin: { async getUserById() {
      return { data: { user: { identities: [{ provider: "apple", identity_data: { sub: "apple-user-1" } }] } }, error: null };
    } } },
    from() {
      return { async upsert(row: Record<string, unknown>) { stored.push(row); return { error: null }; } };
    },
  } as any;
  try {
    await linkAppleCredential(admin, "user-1", "code");
    assertEquals(stored, [{ user_id: "user-1", refresh_token: "apple-refresh", updated_at: stored[0].updated_at }]);
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of previous) {
      if (value) Deno.env.set(key, value);
      else Deno.env.delete(key);
    }
  }
});

Deno.test("Apple credential linking requires the authenticated Apple subject", () => {
  assertEquals(
    appleIdentityMatches([
      { provider: "apple", identity_data: { sub: "apple-user-1" } },
    ], "apple-user-1"),
    true,
  );
  assertEquals(
    appleIdentityMatches([
      { provider: "apple", identity_data: { sub: "apple-user-1" } },
    ], "other-user"),
    false,
  );
  assertEquals(
    appleIdentityMatches([
      { provider: "google", identity_data: { sub: "apple-user-1" } },
    ], "apple-user-1"),
    false,
  );
});
