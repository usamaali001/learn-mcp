import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { MCP_RESOURCE, auth } from "./auth/auth";
import { resolveTenantContext } from "./tenant/context";
import { consentPage, invitationsPage, loginPage, selectCompanyPage } from "./auth/pages";
import { mcpHandler } from "./handler";

/**
 * Every URL this Worker answers, in one place:
 *
 *   /mcp                                         the MCP server: a valid token is required
 *   /.well-known/oauth-protected-resource[/mcp]  "who issues tokens for /mcp?" (step 1 of discovery)
 *   /.well-known/oauth-authorization-server/...  "where do I sign in and get tokens?" (step 2)
 *   /.well-known/openid-configuration/...        the same, in OpenID Connect form
 *   /api/auth/*                                  Better Auth: sign-in, OAuth authorize/token, JWKS…
 *   /login, /select-company, /consent            the pages a person sees while connecting
 *   /invitations                                 where an invited person accepts (step 7, invite_member)
 */

// Better Auth's issuer is <origin>/api/auth, so by the OAuth rules its metadata lives at
// /.well-known/oauth-authorization-server/api/auth. Better Auth can't answer outside /api/auth by itself,
// so these two helpers serve its metadata documents at the root.
const authServerMetadata = oauthProviderAuthServerMetadata(auth);
const openIdConfiguration = oauthProviderOpenIdConfigMetadata(auth);

/**
 * /mcp, behind sign-in. requireMcpAuth checks the bearer token's signature against Better Auth's keys,
 * its issuer, its expiry, and that its audience is THIS server's /mcp URL. With no token, or a bad one,
 * it answers 401 with a WWW-Authenticate header pointing at our protected-resource metadata, which is
 * how Claude and ChatGPT discover where to sign in.
 */
const protectedMcp = requireMcpAuth(auth, (request, claims) => serveMcp(request, claims), {
  resource: MCP_RESOURCE,
});

/**
 * Runs once the token is verified: resolve who is calling, then hand the request to the MCP handler.
 * Exported so the tests can drive it with chosen claims (as if a token had been verified).
 */
export async function serveMcp(request: Request, claims: JWTPayload): Promise<Response> {
  const tenant = await resolveTenantContext(env.AUTH_DB, claims);
  if (!tenant) {
    // A valid token, but the user is no longer in the company it was issued for (removed since they
    // connected). Signing in again would let them pick a company they still belong to.
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "Forbidden: you are not a member of this company any more. Reconnect to choose another." },
      },
      { status: 403 },
    );
  }
  const authorization = request.headers.get("Authorization") ?? "";
  return mcpHandler.fetch(request, {
    authInfo: {
      token: authorization.replace(/^(Bearer|DPoP)\s+/i, ""),
      clientId: typeof claims["azp"] === "string" ? claims["azp"] : "unknown",
      scopes: typeof claims["scope"] === "string" ? claims["scope"].split(" ") : [],
      ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
      resource: new URL(MCP_RESOURCE),
      extra: { tenant },
    },
  });
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return protectedMcp(request);

    // Protected-resource metadata: served by Better Auth's mcp() plugin.
    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      return auth.handler(request);
    }
    if (pathname.startsWith("/.well-known/oauth-authorization-server")) return authServerMetadata(request);
    if (pathname.startsWith("/.well-known/openid-configuration") || pathname === "/api/auth/.well-known/openid-configuration") {
      return openIdConfiguration(request);
    }
    if (pathname.startsWith("/api/auth/")) return auth.handler(request);

    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/select-company") return selectCompanyPage();
      if (pathname === "/consent") return consentPage();
      if (pathname === "/invitations") return invitationsPage();
      if (pathname === "/") {
        return new Response("Stockroom sales MCP server. Connect an AI app to /mcp.\n", {
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
