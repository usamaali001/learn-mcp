Live MCP URL: https://learn-mcp-step-04.usama-tts.workers.dev/mcp

# Step 04 notes: Authorization with Better Auth and D1

The step 3 notes server, now behind sign-in:
- **Every request needs a token.** Claude and ChatGPT get one by signing the user in through OAuth.
- **Every user belongs to a company with a role.** A first sign-up creates a personal company where the user is the `admin`.
- **Notes are per user, inside their company.** Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`.
- **New tool:** an admin-only `list_company_members`.

It deploys as its own Worker, `learn-mcp-step-04`, with its own resources:
- the KV namespace `learn-mcp-step-04-notes`;
- the D1 sign-in database `learn-mcp-step-04-auth`.

Earlier steps stay live and unchanged.

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**, because Windows Smart App Control blocks `workerd.exe`. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-04-auth"
cp .dev.vars.example .dev.vars    # then put a real secret in it: openssl rand -base64 32
npm install
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local    # auth tables for npm run dev
npm run dev          # http://localhost:8787/mcp
npm run typecheck    # wrangler types && tsc
npm test             # 35 tests in the Workers runtime
npm run deploy       # publishes learn-mcp-step-04
```

## The plan, and the choices made

| Choice | What we did | Why |
|---|---|---|
| How people sign in | Email and password | Simplest to start: nothing to register with Google or GitHub. SSO (optional instruction 9) can be added later without changing the rest. |
| Authorization server | Better Auth's `mcp()` plugin, the only OAuth provider | It issues tokens bound to our `/mcp` URL and serves the discovery metadata. It already *is* the OAuth provider, so we don't add `oauthProvider()` too. |
| Token format | JWT (the `jwt()` plugin) | `/mcp` checks a token with Better Auth's public key: signature, issuer, audience and expiry, with no database call. |
| Client registration | Client ID Metadata Documents (`cimd()`) first, Dynamic Client Registration (DCR) as the fallback | CIMD is what the 2026-07-28 spec prefers. DCR stays on only for clients that don't support CIMD yet. |
| Companies and roles | Better Auth's `organization()` plugin, with roles `admin` (whoever creates a company) and `member` | Every user belongs to a tenant from day one. |
| Which company a token is for | Chosen at sign-in, then stored in the token as `org_id` | People in more than one company pick on `/select-company`; everyone else uses their only company. The server reads the company only from the token, never from a tool argument. |
| Role | Looked up in D1's `member` table on **every** request | A removal or demotion takes effect on the very next call, not when the token expires an hour later. |
| Consent | A `/consent` page ("Allow ChatGPT to use your notes in <company>?") | The user approves each AI app, per company. The page can't be framed by another site (`frame-ancestors 'none'`). |

### How the sign-in works

1. Claude or ChatGPT calls `/mcp` without a token and gets **401**. The `WWW-Authenticate` header points to `/.well-known/oauth-protected-resource/mcp`.
2. That document names our authorization server, `…/api/auth`. Its metadata at `/.well-known/oauth-authorization-server/api/auth` lists the authorize and token endpoints, PKCE, CIMD support and the DCR endpoint.
3. The app identifies itself:
   - **with CIMD:** its client ID is a URL, and our server fetches the app's JSON description from it;
   - **with DCR:** it registers through the registration endpoint.
4. The browser goes to `/login`, then to `/select-company` if the user is in more than one company, then to `/consent`.
5. The app swaps the code (plus its PKCE verifier) for an access token. The token's audience is `https://learn-mcp-step-04.usama-tts.workers.dev/mcp`, and it carries `org_id`.
6. On each `/mcp` call:
   - `requireMcpAuth` checks the token;
   - `resolveIdentity` reads the user (`sub`) and the company (`org_id`) from it, and the role from D1;
   - the tools get that identity.

### Which registration method each client uses

- **ChatGPT: CIMD.** Checked on the live server. Starting a sign-in with `client_id=https://chatgpt.com/oauth/client.json` made our server fetch ChatGPT's document, and D1's `oauthClient` table now has a `ChatGPT` row that authenticates with `private_key_jwt`, a key ChatGPT signs with. We never register ChatGPT ourselves.
- **Claude: CIMD too.** After connecting from claude.ai, the query below shows a `Claude` client whose ID is the URL `https://claude.ai/oauth/mcp-oauth-client-metadata`. It is a public client (`none`): it has no secret and relies on PKCE instead. So neither client used the DCR fallback.

```bash
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "SELECT clientId, name, tokenEndpointAuthMethod FROM oauthClient"
```

## What changed in the code

| File | What it does |
|---|---|
| `src/auth/create-auth.ts` | The Better Auth configuration: email and password, `organization()`, `jwt()`, `mcp()` and `cimd()`, plus the personal company on sign-up and the company choice at sign-in. Each option is explained in comments. |
| `src/auth/auth.ts` | The Worker's one Better Auth instance (D1, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`). |
| `src/auth/cimd-fetch.ts` | How our server downloads an app's metadata document. It never follows redirects, lets `304 Not Modified` through, and gives up after 5 seconds. |
| `src/auth/identity.ts` | Turns a verified token into `{ userId, orgId, role }`, with the role read from D1 on every request. |
| `src/auth/pages.ts` | The `/login`, `/select-company` and `/consent` pages. |
| `src/index.ts` | Routes every URL, protects `/mcp` with `requireMcpAuth`, and answers 403 if the user has left the company. |
| `src/notes/store.ts` | Every KV key is prefixed with the company and user, and every list asks only for that prefix. |
| `src/tools/list-company-members.ts` | Admin-only; members get a clear `Forbidden (403)` tool error. |
| `auth.config.ts` | Used only by `npx auth generate`, which wrote `migrations/0001_better_auth.sql`. |

## Tests (35, all passing)

- `test/auth.test.ts`:
  - **Discovery:** the 401 and its `WWW-Authenticate` header; both metadata documents; a made-up token refused.
  - **The whole OAuth flow, end to end:** an app registers, the user signs up and gets a personal admin company, consents, and receives a token whose audience is `/mcp` and which carries `org_id`. Calling `/mcp` with that token works.
  - **The CIMD fetcher:** 301, 302, 303, 307 and 308 are never followed; 304 passes through; Better Auth refuses a client whose document redirects.
- `test/isolation.test.ts`:
  - Bob (same company) and Carol (another company) can't get, list, read as a resource, or delete Alice's note, even with its exact ID.
  - A member gets `Forbidden (403)` from `list_company_members`, and an admin sees only their own company.
  - A demotion takes effect on the next call, and a removed user gets 403 at once.
  - A token whose `org_id` was swapped to another company is refused.
- `test/concurrency.test.ts` and `test/resources-and-prompts.test.ts`: the step 2 and 3 tests, now run as a signed-in user.

## Security review (instruction 8)

- **Token validation:**
  - `requireMcpAuth` checks the signature against Better Auth's keys, the issuer, the expiry and the audience. A token not issued for our `/mcp` URL is refused.
  - The role isn't trusted from the token; membership is re-checked in D1 on every request.
- **Redirect URIs:**
  - Exact matching against the registered list. Plain `http` is refused except on loopback IPs for native apps; the test hit this rule and had to use `127.0.0.1` with `application_type: "native"`.
  - With CIMD, the redirect URIs come from the app's own document, served from its own domain.
- **The CIMD fetcher:**
  - Uses `redirect: "manual"`, so a 3xx is never followed, and Better Auth then rejects anything but 200 or 304.
  - A Worker's outbound fetch can't reach private addresses, which blocks the usual "point the server at an internal machine" trick.
  - All of this is covered by tests.
- **Secrets:**
  - `BETTER_AUTH_SECRET` is a Wrangler secret (`secret_text`), generated fresh for production and uploaded at deploy without being printed or saved.
  - Locally it lives in the git-ignored `.dev.vars`. Only `.dev.vars.example` (placeholders) is committed.
  - The JWT private key is stored in D1, encrypted with the secret.
- **CORS:**
  - `/mcp` answers cross-origin requests, but it accepts only bearer tokens, never cookies, so another website can't use a visitor's sign-in against it.
  - Better Auth's own endpoints trust only our origin and check `Origin` on POSTs.
  - The sign-in pages send a strict Content-Security-Policy, including `frame-ancestors 'none'`.
- **Nothing found needed fixing.** The known limits below are for later steps.

### Known limits (for later steps)

- **No email verification.** Anyone can create an account with any email address. That gives them only their own new, empty company, never access to someone else's. Verification (and SSO) come before a real client launch.
- **List-changed notifications aren't per company.** `notifications/resources/list_changed` goes to every open listen stream on the same Worker copy. It carries no data, only "something changed", so a user could learn that *someone* created or deleted a note. Step 11 (Durable Objects per company) fixes this properly.
- **DCR is open,** as the spec still allows for older clients. Anyone can register an app, but no app gets a token without a user signing in and clicking Allow.
- **No invitations yet.** New accounts only become admins of their own company. To see the member role live, add a second account to your company by hand (below).

### Optional: see the member role live

1. Create a second account by connecting with a different email.
2. Make it a member of your first company:

```bash
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT lower(hex(randomblob(16))), (SELECT organizationId FROM member WHERE userId = (SELECT id FROM user WHERE email = 'FIRST@EMAIL')), id, 'member', datetime('now') FROM user WHERE email = 'SECOND@EMAIL'"
```

3. Reconnect as the second account. You'll be asked which company to use. Pick the first company.
4. Ask for the company members, and you get `Forbidden (403)`.

## Connecting and signing in (checklist)

**claude.ai and Claude Desktop** (they share the same connectors):
- [ ] Remove the step 3 connector. The free plan allows one custom connector.
- [ ] Settings → Connectors → **Add custom connector**, with URL `https://learn-mcp-step-04.usama-tts.workers.dev/mcp`.
- [ ] Click **Connect**. A browser tab opens on our `/login` page. Create an account (a password of at least 10 characters).
- [ ] On `/consent`, check the app's name and your company, then click **Allow**. The tab closes and the connector shows as connected.
- [ ] In a new chat: "Jot this down for Karachi Foods: Ali wants the price list by Friday", then "What notes do I have?", then "Who is in my company?".
- [ ] Screenshot it as `claude.png`, showing your own notes after signing in.

**ChatGPT** (test against the deployed URL, never `npm run dev`):
- [ ] Settings → Apps & Connectors (Plugins) → create a custom MCP server, with URL `https://learn-mcp-step-04.usama-tts.workers.dev/mcp` and authentication **OAuth**.
- [ ] Sign in with the **same** account as in Claude.
- [ ] Allow on `/consent`. It should say **ChatGPT**, taken from ChatGPT's own metadata document.
- [ ] In a chat, use `@learn-mcp-step-04` and the word "note", so ChatGPT doesn't use its own notes feature: "@learn-mcp-step-04 What notes do I have?" It should list the note you saved from Claude, because it's the same user and company.
- [ ] Screenshot it as `chatgpt.png`.

## What I observed

- **Live checks on the deployed server:**
  - `/mcp` without a token answers 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
  - Both metadata documents are served.
  - ChatGPT's client was registered through CIMD.
  - `/login` loads.
- **In claude.ai:**
  - Clicking **Connect** opened our own `/login` page. I created an account, approved Claude on `/consent`, and the connector showed as connected. Claude registered itself through its Client ID Metadata Document.
  - In a new chat, "Jot this down for Karachi Foods…" called `create_note`, and "What notes do I have?" called `list_notes` and returned only my one note.
  - "Who is in my company?" called `list_company_members (admins only)` and showed one member, me, as admin of my personal company.
  - (`claude.png`, with my email address covered.)
- **In ChatGPT:**
  - Added as a custom MCP server with OAuth, then signed in on our `/login` page with the **same** account as in Claude and approved ChatGPT on `/consent`. ChatGPT registered itself through its Client ID Metadata Document.
  - `@learn-mcp-step-04 What notes do I have?` returned the **Karachi Foods** note I had saved from Claude (same note ID). It's the same user and company, so it's the same notes, whichever AI app asks.
  - `@learn-mcp-step-04 Who is in my company?` returned one member, me, as admin.
  - Unlike step 3, ChatGPT called the server's tools rather than its own notes feature, because the message started with the `@` mention.
  - (`chatgpt.png`, with my email address covered.)

Screenshots: `claude.png` and `chatgpt.png`.

## Optional: SSO and Enterprise-Managed Authorization (instruction 9)

Not built: it needs a test identity provider (a free Okta developer account or Microsoft Entra ID). _(If you do it, write here how SSO and the connector's OAuth sign-in fit together, and how Enterprise-Managed Authorization differs.)_

## Project defence

Video link: _(add your recording's link: up to five minutes covering that it works, one tool end to end, one tenant-isolation decision, and one change you made)_

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A

## Reflection

What I learned:

* Before this step, I thought the company ID could come from tool arguments. Now I understand that the company must come from the verified authentication token.
* I learned that user roles must be checked inside every tool handler because hiding tools doesn't prevent unauthorized users from calling them directly.

What was hard and how I got past it:

* The hardest part was understanding OAuth 401 responses, authorization discovery and how tokens work.
* It made sense when I reviewed the tests and understood how authentication protects user data across different AI clients.

What I will learn next on my own:

* Next I want to learn how SSO with Okta and Enterprise-Managed Authorization work because they help companies manage employee access securely from one place.
