/** Unverified StoreKit fixtures are permitted only for local development. */
export function isLocalUnverifiedFixtureAllowed(
  supabaseURL: string,
  optIn: string | undefined,
): boolean {
  return optIn === "true" &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?:\/|$)/i.test(supabaseURL);
}
