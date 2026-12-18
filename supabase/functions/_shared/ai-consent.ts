import type { LLMProvider } from "../generate-story/_provider.ts";

export const AI_CONSENT_POLICY_VERSION = "2026-12-17-v1";
export const AI_CONSENT_MESSAGE =
  "AI data sharing is off. Review and allow AI data sharing in Account before using this feature.";

export class AIConsentRequiredError extends Error {
  readonly errorCode = "ai_consent_required";
  constructor() {
    super(AI_CONSENT_MESSAGE);
    this.name = "AIConsentRequiredError";
  }
}

/** Never infer consent from sign-in, payment, past usage, or a prior policy version. */
export async function requireAIConsent(adminClient: any, userID: string): Promise<void> {
  if (!adminClient || !userID) throw new AIConsentRequiredError();
  try {
    const { data, error } = await adminClient.from("ai_transfer_consents")
      .select("policy_version, allowed")
      .eq("user_id", userID)
      .maybeSingle();
    if (!error && data?.allowed === true && data.policy_version === AI_CONSENT_POLICY_VERSION) return;
  } catch {
    // Fail closed, including database/connectivity failure.
  }
  throw new AIConsentRequiredError();
}

/** Check again before each actual third-party disclosure, including resumed jobs. */
export function consentScopedProvider(provider: LLMProvider, adminClient: any, userID: string): LLMProvider {
  return {
    async complete(...args) {
      await requireAIConsent(adminClient, userID);
      return provider.complete(...args);
    },
  };
}
