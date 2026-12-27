import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";
import { ORIGIN, mcpRequest, readJsonRpc } from "./helpers";

const MCP_URL = `${ORIGIN}/mcp`;
const ISSUER = `${ORIGIN}/api/auth`;
// A loopback IP address, as desktop apps use. Better Auth refuses plain-http redirects anywhere else,
// and treats only loopback IPs (not the name "localhost") as loopback.
const REDIRECT_URI = "http://127.0.0.1:9999/callback";

/** Sends a request through the real Worker, exactly as a browser or an AI app would reach it. */
// redirect: "manual" so the test sees each redirect, as the AI app does, instead of following it.
function worker(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function json(body: unknown, extra: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, ...extra },
    body: JSON.stringify(body),
  };
}

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The session cookie Better Auth sets, ready to send back as a Cookie header. */
function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

describe("discovery: how an AI app finds where to sign in", () => {
  it("answers /mcp without a token with 401 and a pointer to the protected-resource metadata", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource`);
  }, 20_000);

  it("refuses a made-up token", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list", {}, { Authorization: "Bearer not-a-real-token" }));
    expect(response.status).toBe(401);
  }, 20_000);

  it("publishes protected-resource metadata naming /mcp and its authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await worker(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ resource: MCP_URL, authorization_servers: [ISSUER] });
    }
  }, 20_000);

  it("publishes authorization-server metadata with PKCE, CIMD and the registration fallback", async () => {
    const response = await worker("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
    expect(metadata["registration_endpoint"]).toBe(`${ISSUER}/oauth2/register`);
  }, 20_000);
});

describe("the whole sign-in flow, as Claude or ChatGPT runs it", () => {
  it("registers, signs up, consents, gets a token for /mcp, and uses it", async () => {
    // 1. The app registers. (A real client would use a Client ID Metadata Document; this uses the
    //    Dynamic Client Registration fallback, because a test can't host a public HTTPS document.)
    const registered = await worker(
      "/api/auth/oauth2/register",
      json({
        client_name: "Test AI app",
        // A desktop app (like Claude Desktop) registers as native, which allows a loopback redirect.
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    );
    const registration = (await registered.json()) as { client_id: string };
    expect(registered.status, JSON.stringify(registration)).toBeLessThan(300);
    const clientId = registration.client_id;

    // 2. The app sends the browser to /authorize with PKCE and the resource it wants a token for.
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid offline_access",
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP_URL,
    });
    const authorize = await worker(`/api/auth/oauth2/authorize?${authorizeQuery}`, { headers: { Accept: "text/html" } });
    expect(authorize.status, await authorize.clone().text()).toBe(302);
    const loginUrl = new URL(authorize.headers.get("Location") ?? "", ORIGIN);
    expect(loginUrl.pathname).toBe("/login");

    // 3. The person creates an account on our /login page, which posts the signed query back.
    const email = `new-${Date.now()}@example.test`;
    const signUp = await worker(
      "/api/auth/sign-up/email",
      json({ name: "Nadia", email, password: "a-long-test-password", oauth_query: loginUrl.search.slice(1) }),
    );
    expect(signUp.status, await signUp.clone().text()).toBe(200);
    const cookie = cookiesFrom(signUp);
    const afterSignUp = (await signUp.json()) as { url: string };
    const consentUrl = new URL(afterSignUp.url, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");

    // Signing up created a personal company, with Nadia as its admin.
    const membership = await env.AUTH_DB.prepare(
      `SELECT m."role", m."organizationId" FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?1`,
    )
      .bind(email)
      .first<{ role: string; organizationId: string }>();
    expect(membership?.role).toBe("admin");

    // 4. They click Allow on /consent.
    const consent = await worker(
      "/api/auth/oauth2/consent",
      json({ accept: true, oauth_query: consentUrl.search.slice(1) }, { Cookie: cookie }),
    );
    expect(consent.status, await consent.clone().text()).toBe(200);
    const callback = new URL(((await consent.json()) as { url: string }).url);
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe("state-123");
    const code = callback.searchParams.get("code") ?? "";

    // 5. The app swaps the code (plus the PKCE verifier) for tokens.
    const token = await worker("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: MCP_URL,
      }),
    });
    expect(token.status, await token.clone().text()).toBe(200);
    const { access_token: accessToken } = (await token.json()) as { access_token: string };

    // The access token is a JWT issued by us, FOR /mcp, carrying the chosen company. (Because the app
    // asked for `openid`, Better Auth's own userinfo endpoint is a second audience. /mcp only checks
    // that its own URL is one of them.)
    const claims = JSON.parse(atob(accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims).toMatchObject({ iss: ISSUER, org_id: membership?.organizationId });
    expect([claims.aud].flat()).toContain(MCP_URL);

    // 6. The app calls /mcp with the token, and the tools know who is calling.
    const bearer = { Authorization: `Bearer ${accessToken}` };
    const members = await readJsonRpc(
      await exports.default.fetch(mcpRequest(1, "tools/call", { name: "list_company_members", arguments: {} }, bearer)),
    );
    expect(members.result?.structuredContent.members).toEqual([expect.objectContaining({ email, role: "admin" })]);
  }, 30_000);
});

describe("the Allow page (/consent)", () => {
  it("says who is signed in and everything the app can do, changes included", async () => {
    const html = await (await worker("/consent")).text();
    expect(html).not.toContain("can't change anything");
    expect(html).toContain("You are signed in as");
    expect(html).toContain("Use a different account");
    for (const right of ["Read", "Create", "change", "invite or remove"]) expect(html).toContain(`<strong>${right}</strong>`);
  });

  it("lets a second person take over from the first one's sign-in, and the token is the second person's", async () => {
    const registered = await worker(
      "/api/auth/oauth2/register",
      json({
        client_name: "Second app",
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    );
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const signUp = async (name: string, oauthQuery?: string) => {
      const email = `${name}-${crypto.randomUUID()}@example.test`;
      const response = await worker(
        "/api/auth/sign-up/email",
        json({ name, email, password: "a-long-test-password", ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return { email, cookie: cookiesFrom(response), body: (await response.json()) as { url?: string } };
    };
    const sara = await signUp("sara");

    // Ali connects: the browser is signed in as Ali and lands on /consent.
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid offline_access",
      state: "s",
      resource: MCP_URL,
      code_challenge: base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
      code_challenge_method: "S256",
    });
    const authorize = await worker(`/api/auth/oauth2/authorize?${authorizeQuery}`, { headers: { Accept: "text/html" } });
    const ali = await signUp("ali", new URL(authorize.headers.get("Location") ?? "", ORIGIN).search.slice(1));
    const consentUrl = new URL(ali.body.url ?? "", ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");

    // "Use a different account": signs Ali out, then /login gets the SAME signed query that /consent had.
    const signedOut = await worker("/api/auth/sign-out", json({}, { Cookie: ali.cookie }));
    expect(signedOut.status).toBe(200);
    const signIn = await worker(
      "/api/auth/sign-in/email",
      json({ email: sara.email, password: "a-long-test-password", oauth_query: consentUrl.search.slice(1) }),
    );
    expect(signIn.status, await signIn.clone().text()).toBe(200);
    const saraConsent = new URL(((await signIn.clone().json()) as { url: string }).url, ORIGIN);
    expect(saraConsent.pathname).toBe("/consent");

    const consent = await worker(
      "/api/auth/oauth2/consent",
      json({ accept: true, oauth_query: saraConsent.search.slice(1) }, { Cookie: cookiesFrom(signIn) }),
    );
    expect(consent.status, await consent.clone().text()).toBe(200);
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code") ?? "";
    const token = await worker("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: MCP_URL,
      }),
    });
    expect(token.status, await token.clone().text()).toBe(200);
    const { access_token: accessToken } = (await token.json()) as { access_token: string };
    const members = await readJsonRpc(
      await exports.default.fetch(
        mcpRequest(1, "tools/call", { name: "list_company_members", arguments: {} }, { Authorization: `Bearer ${accessToken}` }),
      ),
    );
    expect(members.result?.structuredContent.members).toEqual([expect.objectContaining({ email: sara.email })]);
  }, 30_000);
});

describe("the Client ID Metadata Document fetcher", () => {
  afterEach(() => vi.restoreAllMocks());

  // Every redirect status is handed back as it is, never followed, so Better Auth can refuse it.
  for (const status of [301, 302, 303, 307, 308]) {
    it(`never follows a ${status} redirect`, async () => {
      const spy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status, headers: { Location: "https://elsewhere.example/" } }));
      const response = await fetchClientMetadataResource("https://client.example/client.json");
      expect(response.status).toBe(status);
      expect(spy).toHaveBeenCalledWith("https://client.example/client.json", expect.objectContaining({ redirect: "manual" }));
    });
  }

  it("lets 304 Not Modified through, so Better Auth can revalidate a cached document", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    const response = await fetchClientMetadataResource("https://client.example/client.json", {
      headers: { "If-None-Match": '"v1"' },
    });
    expect(response.status).toBe(304);
  });

  it("makes Better Auth refuse a client whose metadata document redirects", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: "https://evil.example/client.json" } }),
    );
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "https://client.example/client.json",
      redirect_uri: "https://client.example/callback",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      resource: MCP_URL,
    });
    const response = await worker(`/api/auth/oauth2/authorize?${query}`, { headers: { Accept: "text/html" } });
    // Refused: no redirect to our login page, and no code for the client.
    expect(response.headers.get("Location") ?? "").not.toContain("/login");
    expect(response.headers.get("Location") ?? "").not.toContain("code=");
  }, 20_000);
});
