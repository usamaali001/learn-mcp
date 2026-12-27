import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import type { OrganizationOptions } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

/**
 * Where the auth pages live. Better Auth redirects the browser to these during sign-in; the Worker
 * serves them (src/auth/pages.ts).
 */
export const PAGES = {
  login: "/login",
  selectCompany: "/select-company",
  consent: "/consent",
} as const;

/**
 * The organization plugin's options, shared with the invite_member and remove_member tools (step 7),
 * which write through the plugin's own database adapter with these same rules.
 */
export const ORGANIZATION_OPTIONS = {
  // Two roles: "admin", which the creator of a company gets, and "member", the default for anyone added later.
  creatorRole: "admin",
  // Only the server creates companies (the personal one made at sign-up). People can't create more
  // from the browser.
  allowUserToCreateOrganization: false,
  // The server sends no email, so the only proof that a person owns the invited address is a VERIFIED
  // email on their account. Without this, anyone who signed up with that address (unverified) could
  // accept an invitation meant for its real owner. See step 7's TENANCY.md, "Invitations without email".
  requireEmailVerificationOnInvitation: true,
  // An invitation not accepted within 7 days expires; the admin can invite again.
  invitationExpiresIn: 7 * 24 * 60 * 60,
} as const satisfies OrganizationOptions;

export interface AuthConfig {
  /** Where Better Auth keeps users, sessions, companies and OAuth clients: D1 in the Worker. */
  database: Parameters<typeof betterAuth>[0]["database"];
  /** The server's public origin, such as https://learn-mcp-step-08.<you>.workers.dev. */
  baseURL: string;
  /** Signs cookies, signed sign-in links and the stored JWT keys. A secret, never in the code. */
  secret: string;
}

/**
 * Builds the Better Auth instance. It lives in a function so the Worker (with D1) and the schema
 * generator (auth.config.ts, with an in-memory SQLite) build exactly the same configuration.
 *
 * Better Auth plays two roles here:
 * - the OAuth AUTHORIZATION SERVER (the mcp() plugin): it signs people in and issues tokens;
 * - the source of truth for WHO someone is and WHICH COMPANY they belong to, with what role
 *   (the organization() plugin).
 * The /mcp endpoint is the RESOURCE SERVER: it only checks tokens (see src/index.ts).
 */
export function createAuth(config: AuthConfig) {
  const auth = betterAuth({
    // The public origin. Better Auth's own endpoints live under /api/auth, so the OAuth issuer is
    // <baseURL>/api/auth and its metadata is at /.well-known/oauth-authorization-server/api/auth.
    baseURL: config.baseURL,
    basePath: "/api/auth",
    secret: config.secret,
    database: config.database,

    // How people prove who they are. Email and password is the simplest way to start: nothing to
    // register with Google or GitHub. Step 4's optional SSO prompt adds "sign in with your company".
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // Every user belongs to a company. A first sign-up creates a personal company where the user is
    // the admin, and every new session starts in a company the user belongs to.
    databaseHooks: {
      user: {
        create: {
          after: async (user): Promise<void> => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                // Slugs must be unique; the user ID already is.
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          before: async (session): Promise<{ data: typeof session & { activeOrganizationId: string | null } }> => {
            const companies = await membershipsOf(session.userId);
            return { data: { ...session, activeOrganizationId: companies[0] ?? null } };
          },
        },
      },
    },

    plugins: [
      // Companies (Better Auth calls them organizations), members, roles and invitations.
      organization(ORGANIZATION_OPTIONS),

      // Signs access tokens as JWTs, so /mcp can verify a token with a public key instead of a
      // database lookup. The private key is stored in D1, encrypted with the secret.
      jwt(),

      // The OAuth 2.1 authorization server for MCP. `resource` is this server's /mcp URL: every token
      // is issued FOR it (its audience), so a token for another server is refused here.
      mcp({
        resource: `${config.baseURL}/mcp`,
        loginPage: PAGES.login,
        consentPage: PAGES.consent,

        // After signing in, a person who belongs to more than one company picks which company this
        // connection is for. That choice goes into the token, so it can't change mid-conversation.
        postLogin: {
          page: PAGES.selectCompany,
          shouldRedirect: async ({ user, session, isContinuation }): Promise<boolean> => {
            // Coming back from the picker: carry on only if the chosen company really is theirs.
            if (isContinuation) return (await chosenCompany(user.id, session)) === null;
            // Anyone in more than one company picks, every time they connect an app.
            return (await membershipsOf(user.id)).length > 1;
          },
          // The company the token will be for. Consent is remembered per company too: approving
          // ChatGPT for company A doesn't approve it for company B.
          consentReferenceId: async ({ user, session }) => {
            const company = await chosenCompany(user.id, session);
            if (!company) throw new Error("No company is selected for this sign-in.");
            return company;
          },
        },

        // Put the chosen company in the access token as `org_id`. The server reads the company ONLY
        // from here, never from a tool argument. (The role is NOT put in the token: it's looked up on
        // every request, so a demotion takes effect on the next call.)
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

        // Client registration. Client ID Metadata Documents (the cimd() plugin below) are the
        // 2026-07-28 spec's preferred way. Dynamic Client Registration stays on only as the fallback
        // the spec still allows for clients that don't support CIMD yet.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),

      // Client ID Metadata Documents: an AI app's client ID is a URL to a JSON file describing it.
      // `metadataProfile` applies the MCP 2026-07-28 rules (the document must name the client and
      // list its redirect URIs).
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  /** The IDs of every company the user belongs to, oldest membership first. */
  async function membershipsOf(userId: string): Promise<string[]> {
    const context = await auth.$context;
    const rows = await context.adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
      limit: 100,
    });
    return rows.map((row) => row.organizationId);
  }

  /**
   * Which company this sign-in is for: the one picked on /select-company (the session's active
   * company), if the user really belongs to it; otherwise their only company, if they have just one.
   * Memberships are looked up by user ID, not through the browser's cookie, because right after
   * sign-up the new session cookie hasn't reached the browser yet, and the session was created
   * before the personal company was.
   */
  async function chosenCompany(userId: string, session: object): Promise<string | null> {
    const companies = await membershipsOf(userId);
    const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
    if (active && companies.includes(active)) return active;
    return companies.length === 1 ? (companies[0] ?? null) : null;
  }

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
