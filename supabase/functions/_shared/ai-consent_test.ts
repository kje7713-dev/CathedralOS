import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { AIConsentRequiredError, AI_CONSENT_POLICY_VERSION, consentScopedProvider, requireAIConsent } from "./ai-consent.ts";

function db(data: unknown, error: unknown = null) {
  return { from: () => ({ select: () => ({ eq: (_: string, userID: string) => {
    assertEquals(userID, "user-1");
    return { maybeSingle: async () => ({ data, error }) };
  } }) }) };
}

for (const data of [null, { allowed: false, policy_version: AI_CONSENT_POLICY_VERSION }, { allowed: true, policy_version: "old" }]) {
  Deno.test(`external AI cannot receive data without current explicit permission: ${JSON.stringify(data)}`, async () => {
    let calls = 0;
    const provider = consentScopedProvider({ complete: async () => { calls++; throw new Error("unexpected disclosure"); } }, db(data), "user-1");
    await assertRejects(() => provider.complete([], 1), AIConsentRequiredError);
    assertEquals(calls, 0);
  });
}
Deno.test("AI consent lookup errors fail closed", async () => {
  await assertRejects(() => requireAIConsent(db({ allowed: true, policy_version: AI_CONSENT_POLICY_VERSION }, {}), "user-1"), AIConsentRequiredError);
});
Deno.test("current explicit permission is checked before each provider call", async () => {
  let calls = 0;
  const row = { allowed: true, policy_version: AI_CONSENT_POLICY_VERSION };
  const provider = consentScopedProvider({ complete: async () => { calls++; throw new Error("test provider called"); } }, db(row), "user-1");
  await assertRejects(() => provider.complete([], 1), Error, "test provider called");
  row.allowed = false;
  await assertRejects(() => provider.complete([], 1), AIConsentRequiredError);
  assertEquals(calls, 1);
});
