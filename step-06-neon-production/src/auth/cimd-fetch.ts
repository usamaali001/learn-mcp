import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * How the auth server downloads a Client ID Metadata Document (CIMD): the small JSON file an AI app
 * publishes to describe itself. ChatGPT's client ID, for example, is the URL
 * https://chatgpt.com/oauth/client.json, and our auth server fetches that URL to learn ChatGPT's name
 * and its allowed redirect URIs.
 *
 * Better Auth's CIMD plugin asks the application to supply this fetcher, because what is safe
 * depends on the runtime. Its Node version pins DNS, which Workers can't do. On Workers we rely on
 * the platform instead: a Worker's outbound fetch goes out through Cloudflare's network and can't
 * reach private or link-local addresses, so a client ID URL can't point the server at internal
 * machines (the classic SSRF trick).
 *
 * What we still have to do ourselves:
 * - Refuse redirects. A document at one URL must not send us somewhere else, so 301, 302, 303,
 *   307 and 308 are returned to Better Auth as they are, never followed, and Better Auth rejects them.
 * - Let 304 Not Modified through. Better Auth revalidates a cached document with If-None-Match,
 *   and a 304 means "your cached copy is still good".
 * - Give up after a few seconds, so a slow site can't hold a sign-in open.
 */
const TIMEOUT_MS = 5_000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
  // redirect: "manual" hands any 3xx back to us instead of following it.
  return fetch(input, { ...init, redirect: "manual", signal });
};

/** True for the redirect statuses this fetcher must never follow. Exported for the tests. */
export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}
