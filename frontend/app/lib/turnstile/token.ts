// The client half of the Turnstile gate on the endpoint that mints a stream.
//
// The server enforces only when TURNSTILE_ENFORCE and TURNSTILE_SECRET_KEY are
// both set (app/lib/proxy/tier1.ts). The widget therefore has to be inert by
// default: with no site key it must render nothing, load no script and send no
// header, so a deploy that has not set up Turnstile behaves exactly as before.
//
// A Turnstile token is single use and short lived, so every resolve asks for a
// fresh one instead of caching the last.

export function turnstileSiteKey(): string {
  return (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "").trim();
}

/** Is a site key configured for this build? */
export function streamChallengeConfigured(): boolean {
  return turnstileSiteKey().length > 0;
}

/**
 * The header the watch route reads (`x-turnstile-token`), or an empty object
 * when there is no token. Never send the header with an empty value: the route
 * treats a present-but-empty token as a failed challenge rather than as absent.
 */
export function challengeHeaders(
  token: string | null | undefined,
): Record<string, string> {
  const value = (token || "").trim();

  return value ? { "x-turnstile-token": value } : {};
}
