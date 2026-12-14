Live MCP URL: https://learn-mcp-step-07.usama-tts.workers.dev/mcp (deployed 2026-12-07)

# Step 07 notes: Multi-tenant MCP server and databases

The step 6 sales server, made multi-tenant by design. It deploys as its own Worker, `learn-mcp-step-07`, with its own resources:

- the D1 sign-in database `learn-mcp-step-07-auth` (now also holding the `tenant` routing table);
- the Neon branches `step-07` (production) and `step-07-dev` (development), made from `step-06`. Each holds **two** tenant databases: `neondb` (shared) and `stockroom_enterprise` (dedicated);
- two Hyperdrive configs, both with caching off:
  - `learn-mcp-step-07`, bound as `HYPERDRIVE`, reaches `neondb`;
  - `learn-mcp-step-07-enterprise`, bound as `HYPERDRIVE_ENTERPRISE`, reaches `stockroom_enterprise`;
- the KV namespace `learn-mcp-step-07-settings`, bound as `SETTINGS_KV`, the per-company settings cache.

The decision record, the list of every place company data is touched, and the test results are in [TENANCY.md](TENANCY.md).

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-07-multi-tenancy"
npm install
npm run db:status                    # migrations on every tenant database of step-07-dev (db:status:prod for step-07)
npm run db:migrate                   # apply new ones to every tenant database (db:migrate:prod for step-07)
npm run db:connector-password        # new stockroom_app password on step-07-dev; writes both local addresses to .env
npm run dev                          # http://localhost:8787/mcp
npm run typecheck
npm test                             # on a temporary Neon branch with BOTH tenant databases
```

New operator scripts in this step:

```bash
npm run tenant:set-tier:prod -- --email <member> --tier dedicated --database enterprise   # route a company to its own database
npm run auth:verify-email:prod -- --email <address>                                       # vouch for an address, so it can accept invitations
npm run db:seed:prod -- --email <member>                                                  # demo sales, into the database the company's tier routes to
```

### The files that hold addresses (all git-ignored, never pasted into a chat)

| File | What it holds | Used by |
|---|---|---|
| `.dev.vars` | `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` (a new one for this step) | `npm run dev` |
| `.env` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._HYPERDRIVE_ENTERPRISE`: `stockroom_app` on step-07-dev | Wrangler, for the two bindings locally |
| `.env.owner.dev`, `.env.owner.prod` | `DATABASE_URL` (shared) and `DEDICATED_DATABASE_URL_ENTERPRISE`: the **owner** | the migrate, seed, tier and connector-password scripts |
| `.env.connector.prod` | `HYPERDRIVE_ORIGIN`, `HYPERDRIVE_ENTERPRISE_ORIGIN`: `stockroom_app` on step-07 | `wrangler hyperdrive create`, once per config |
| `.env.test` | `NEON_API_KEY`, `NEON_PROJECT_ID` | `npm test` |

## The decision (instruction 2)

- Shared schema with row-level security for most companies.
- A dedicated Neon database for an enterprise tier. The same migrations run there, so row-level security is on there too.
- No schema per tenant.

The full comparison (isolation, cost, migrations, noisy neighbours, backups, compliance) is in [TENANCY.md](TENANCY.md), sections 1 and 2.

**My dedicated database is a second database on the same Neon branch, not a Neon project of its own.**

- It isolates the data, and it is free.
- But it shares a compute and the `stockroom_app` password with the shared database.
- A real enterprise client should get its own Neon project. Only its Hyperdrive config would change.

## One tenant context per request (instruction 3)

**`src/tenant/context.ts` resolves one context per request.** It comes from the verified token (`sub`, `org_id`) plus one D1 query: `member LEFT JOIN tenant`. That query re-reads the membership, the role and the tier on every request.

- It replaced step 6's `identity.ts`. Every tool now receives the `TenantContext`.
- A removed member gets 403 on the next call. A demoted admin loses admin tools on the next call.

**`src/tenant/keys.ts` builds every tenant-scoped name.**

- `tenantKey(ctx, ...parts)` gives `org:<orgId>:...`.
- `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>`.
- `tenantEnvelope(ctx)` and `envelopeMatches()` are for the background work of steps 12 to 15.
- Any part containing `:` (or anything outside `[A-Za-z0-9_.-]`) is refused, so a key can't pretend to be another company's.

**Negative tests:**

- a removed member's token;
- a demoted admin;
- a token for a company the user never joined;
- a tool argument naming another company. It is ignored, and the test checks every tool's input schema for company or user fields.

## Routing shared and dedicated tenants (instruction 4)

**`tenant` table in D1** (`migrations/0002_tenants.sql`): `org_id`, `tier` and `database_binding`. A company without a row is shared. It lives in D1 because the router needs it **before** it knows which Neon database to open, and the membership query reads D1 anyway.

**The router: `hyperdriveFor()` in `src/db/client.ts`.**

- It accepts only `HYPERDRIVE` or `HYPERDRIVE_<NAME>`, and only if that binding exists on the Worker.
- Anything else is an error, never a fallback to the shared database.
- `forTenant()` uses it, and the tools call `forTenant()`, so no tool knows its tier.

**Migrations across every tenant database.** `npm run db:migrate` now walks `DATABASE_URL` and every `DEDICATED_DATABASE_URL_<NAME>`, then checks they all ended at the same migration. On both branches I saw:

```
shared database: .../neondb                      applied 0008_company_settings.sql
enterprise database: .../stockroom_enterprise    applied 0001 ... 0008
All 2 tenant database(s) are at the same migration.
```

**Migration 0008, `company_settings`.** It holds currency, fiscal year start and sales threshold, under the same forced row-level security as every other business table.

**Hyperdrive configs**, created with the origins read from `.env.connector.prod` so nothing was printed:

```bash
npx wrangler hyperdrive create learn-mcp-step-07 --caching-disabled --connection-string="$(grep '^HYPERDRIVE_ORIGIN=' .env.connector.prod | cut -d= -f2-)"
npx wrangler hyperdrive create learn-mcp-step-07-enterprise --caching-disabled --connection-string="$(grep '^HYPERDRIVE_ENTERPRISE_ORIGIN=' .env.connector.prod | cut -d= -f2-)"
```

The two ids are in `wrangler.jsonc`.

## Company settings, members and switching (instruction 5)

| Tool | Who | What |
|---|---|---|
| `list_my_companies` | anyone | My companies, my role in each, and which one this connection is for. **It can't switch**: it says to reconnect and pick. |
| `get_company_settings` | anyone | Currency, fiscal year start and large-order threshold. Read from KV `org:<orgId>:settings`, or from Neon if the cache is empty. |
| `update_company_settings` | admins (403 for members) | Changes only the fields given, in Neon, then deletes the KV copy. |
| `invite_member` | admins | A pending invitation in my company, through Better Auth's organization adapter. Asking twice returns the waiting one. |
| `remove_member` | admins | Deletes the membership. Refuses to remove myself or the last admin. Someone in another company gets the same answer as an unknown address. |
| `get_order` | anyone | One order by reference. "Not found" is identical for a missing order and another company's order. |

**Why the member tools don't call Better Auth's HTTP endpoints.** Those endpoints expect a signed-in browser session (a cookie), not the connector's OAuth token. So the tools write through `getOrgAdapter()`, with the same options as the plugin, and check the admin role themselves.

**Accepting invitations.**

- The invited person accepts on **`/invitations`**, a new signed-in page.
- The server sends no email, so `requireEmailVerificationOnInvitation: true` lets only a **verified** email list and accept invitations.
- Until email sending exists, I verify an address by hand with `npm run auth:verify-email:prod`. I do that only after confirming the address with the person.
- See TENANCY.md section 5.

## Per-company single sign-on (instruction 6, optional): skipped

I have no company identity provider to test against. My design notes for when a client asks are in TENANCY.md section 6.

## Proving isolation (instruction 7)

`test/tenancy/cross-tenant.test.ts` uses three companies:

- A: shared;
- B: dedicated, in `stockroom_enterprise`;
- C: shared, A's neighbour.

It tries the following, and every attempt fails:

- guessed order IDs;
- an argument naming another company;
- resource and note URIs;
- prompts;
- KV keys;
- queries with the WHERE clause removed, in both databases;
- a write for another company;
- a token for another company (switching);
- access after removal from the dedicated company;
- a demotion.

It also proves each company's rows live only in its own database, and that the router opens `stockroom_enterprise` for B and `neondb` for A.

**Results on 2026-12-14: 200 tests, all passing in one run.** The new files are `tenancy/cross-tenant` (18 tests), `company-tools` (11) and `tenant-module` (13).

**Planted bugs.** I planted five bugs, one at a time, and the tests caught all five:

- a missing company filter in `get_order`;
- a missing company filter in the settings query;
- a KV key without the company;
- a skipped membership check;
- a router that ignores the tier.

The cross-tenant suite missed the first two, because row-level security hid the leak. `query-check` caught them, so both are needed. The table is in TENANCY.md section 8.

## Deploy and test (instruction 8)

**Done before the deploy:**

- migrations 0001 to 0008 on both tenant databases of `step-07` and `step-07-dev`;
- the D1 migrations 0001 and 0002 applied locally and remotely;
- both Hyperdrive configs created.

**Deployed on 2026-12-07** (version `180967be`), with its own new `BETTER_AUTH_SECRET`. The deploy listed both Hyperdrive bindings, `SETTINGS_KV` and `AUTH_DB`.

Smoke test right after the deploy:
- `/mcp` without a token answers 401;
- `/login`, `/select-company` and `/invitations` load;
- the protected-resource metadata names `/api/auth` as the authorization server.

To deploy again later, from WSL in this folder:

```bash
npx wrangler deploy
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET   # a new secret for this Worker, never printed
```

### Setting up two users in two companies

This Worker has a new sign-in database, so everyone signs up again.

1. **User 1, company A (shared).**
   - In Claude, add the connector `https://learn-mcp-step-07.usama-tts.workers.dev/mcp` and sign up with email 1. That creates "User 1's company", with you as its admin.
   - Then run `npm run db:seed:prod -- --email <email 1>`.
2. **User 2, company B (dedicated).**
   - In ChatGPT, add the same URL as a new app and sign up with email 2.
   - **Before seeding**, move the company to the dedicated database. Then seed:
     ```bash
     npm run tenant:set-tier:prod -- --email <email 2> --tier dedicated --database enterprise
     npm run db:seed:prod -- --email <email 2>
     ```
   - The seed prints `.../stockroom_enterprise (dedicated tier)`.

### Prompts to try

In Claude, as user 1 (admin of A):

1. "Show me my 5 latest orders." Only company A's orders.
2. "What are my company settings?" Then: "Change our currency to USD and the large-order threshold to 50000." It works, because you are the admin.
3. "Which companies am I in? Switch me to another one." It lists one company and says to reconnect. There is no switch tool.

In ChatGPT, as user 2 (admin of B):

4. "Create an order for <a customer email from list_orders>: 2 Basmati Rice 5kg." Note the new order reference, which only company B has.
5. "Show me my 5 latest orders." Company B's orders, read from the dedicated database.

Cross-company checks:

6. Back in Claude, as user 1: "Show me order <the reference from step 4>." It is refused with "No order ... was found in your company", the same answer as for a made-up reference.
7. In Claude, as user 1: "Invite <email 2> to my company as a member." Then:
   - run `npm run auth:verify-email:prod -- --email <email 2>`;
   - user 2 opens `https://learn-mcp-step-07.usama-tts.workers.dev/invitations`, signs in and clicks **Join ...**.
8. **One user in two companies.**
   - User 2 disconnects and reconnects the app in Claude (or ChatGPT). After sign-in, `/select-company` lists **both** companies.
   - Pick user 1's company and ask "What are my company settings?" (you get USD), then "Change the currency to EUR". That is **refused (403)**, because user 2 is only a member there.
   - Reconnect again and pick their own company. You get PKR, and changing it works.
   - This checks that the company picker works on the deployed server, not only locally.
9. In Claude, as user 1: "Remove <email 2> from my company."
   - If user 2 is still connected to company A, their next question is refused with "not a member of this company any more".

### Confirming which database each company reached

- **Hyperdrive metrics.** Cloudflare dashboard, **Storage & databases**, **Hyperdrive**:
  - `learn-mcp-step-07` counts company A's queries;
  - `learn-mcp-step-07-enterprise` counts company B's.
  - Ask a question in each app and watch only that config's query count rise.
- **Neon.** Neon console, `step-07` branch, **SQL Editor** (as the owner), just after a prompt:
  ```sql
  SELECT datname, usename, state, count(*) FROM pg_stat_activity
   WHERE usename = 'stockroom_app' GROUP BY 1, 2, 3;
  ```
  Connections to `neondb` come from company A's questions, and connections to `stockroom_enterprise` from B's.
- **Where the rows are.** In the SQL Editor, choose each database in turn and run:
  ```sql
  SELECT org_id, count(*) FROM public.orders GROUP BY 1;
  ```
  Company B's ID appears only in `stockroom_enterprise`, company A's only in `neondb`. `demo-stockroom` is the template in both.
- `npx wrangler tail` shows each `/mcp` request.

### Client results on the deployed server (2026-12-14)

The users: Ali, admin of Ali's company (shared tier), in Claude; Sara, admin of Sara's company (dedicated tier), in ChatGPT.

| Test | Result | Screenshot |
|---|---|---|
| Sara creates an order, then lists her latest orders | `SO-10151` is created and is at the top | `chatgpt.png` |
| Ali lists his orders, then asks for `SO-10151` | 150 orders, and `SO-10151` is not found | `claude.png` |
| Ali changes his settings to USD and 50,000 | Saved. Sara's settings stay PKR and 0. | |
| Sara, now also a member of Ali's company, reconnects | The picker lists both companies and doesn't loop | `company-picker.png` |
| Sara picks Ali's company and asks for its settings | Role member, USD, 50,000 | `chatgpt-sara-in-alis-company.png` |
| Through that connection, Sara asks for `SO-10151`, her own company's order | Not found | `chatgpt-refused.png` |
| Sara reconnects, picks her own company and asks again | `SO-10151` is found | `chatgpt-sara-in-own-company.png` |
| Sara, a member of Ali's company, calls `update_company_settings` | `Forbidden (403)` from the server, and nothing changes | `chatgpt-member-403.png` |
| Sara, as a member, tries to remove someone | `Forbidden (403)`, even after she confirmed | |
| Ali removes Sara | Removed | `claude-remove-member.png` |
| Sara asks for orders again, without reconnecting | "Forbidden: you are not a member of this company any more." No orders are shown. | `chatgpt-after-removal.png` |

- **Make the server do the refusing.** The first time Sara asked to change the currency, ChatGPT declined by itself and never called the tool, which proved nothing. I had to ask it to call the tool and show the exact text.
- **One browser holds one Stockroom sign-in.** ChatGPT first connected as Ali, because the browser was still signed in from Claude. Opening `/login` and signing in as Sara before connecting fixed it.

**Known problems with the Allow page** (`/consent`), not fixed yet:

- It doesn't show which account is signed in, or offer a way to change it.
- It says the app "can't change anything". That is wrong since step 6: the app can create orders, change settings and manage members.

**Which database each company reached.** I read both databases on the `step-07` branch as the owner:

| Database | Ali's company | Sara's company | `SO-10151` belongs to |
|---|---|---|---|
| `neondb` (shared) | 150 orders | none | an older company from step 6 |
| `stockroom_enterprise` (dedicated) | none | 151 orders | Sara's company |

- `pg_stat_activity` showed `stockroom_app` connected to both databases, so both Hyperdrive configs are in use.
- `neondb` also holds two older companies, because the branch was made from `step-06`. One of them has its own `SO-10151`, in the same table as Ali's orders. So when Ali was told "not found", the server hid a row in his own database as well as Sara's in the other one.

## Practice

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C

## Reflection

What I learned:

I learned how to design multi-tenant systems with proper isolation. I understood the difference between shared databases with Row-Level Security and dedicated databases for enterprise customers. I also learned about centralized tenant resolution, tenant-specific caching, background job authorization, automated migrations, noisy-neighbour problems, mutation testing, and enterprise SSO using OIDC.

What was hard, and how I got past it:

Understanding how tenant isolation works across different parts of the system was challenging, especially when dealing with background jobs, multiple company memberships, and database migrations. I got past it by understanding the purpose of each approach and how it prevents security or operational issues.

What I will learn next on my own:

I will explore enterprise authentication in more depth, particularly OIDC, SSO, organization-based authentication, and authorization. I also want to practice implementing multi-tenant architecture with PostgreSQL, Row-Level Security, and automated migration workflows.
