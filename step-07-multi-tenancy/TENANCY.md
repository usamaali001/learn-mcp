# Tenancy decision record: Stockroom sales server (step 7)

Stockroom serves many companies (tenants) from one deployment. Most are small distributors on a shared plan. One large retailer insists on its own database. This record covers four things:

- how their data is kept apart;
- how every request learns which company it is for;
- every place the server touches company data;
- what the cross-tenant tests proved.

Sources: book lessons 18.9 to 18.14 and 19.7 to 19.12, the field guide checklists F7 and F9, and Neon's [multitenancy guide](https://neon.com/docs/guides/multitenancy).

## 1. The three isolation models

| | Shared schema + row-level security ("pool") | Schema per tenant ("bridge") | Database (or Neon project) per tenant ("silo") |
|---|---|---|---|
| **How** | One set of tables. Every row has `org_id`. A policy shows a transaction only the rows of the company set for it. | One Postgres schema per company (`acme.orders`), with the same tables in each. | Each company has its own database. The strongest form gives each company its own Neon project. |
| **Isolation** | Logical. It depends on the policies being right and forced on every table, and on the app role not bypassing them. A missing policy is a leak. | Better. A query must name the schema. But it is one database, one set of roles and one compute, so a wrong `search_path` still crosses. | Strongest. Another company's rows are not in the database at all. A bug in our SQL cannot reach them. |
| **Cost** | Lowest: one database and one compute for everyone. A new company costs one row. | Low: still one database, but catalogue bloat grows with tenants × tables. | Highest: a database, compute and Hyperdrive config per company. With a project per tenant, also separate billing and limits. |
| **Migrations** | Run once. | Run once per schema. Hundreds of schemas means hundreds of runs, and a half-migrated fleet. | Run once per database. Needs a runner that walks every tenant database and reports drift (ours does). |
| **Noisy neighbours** | One company's heavy query slows everyone on the same compute. Handled with per-company limits (step 20). | Same as pool. | None. Each company has its own compute, sized to its plan. |
| **Backups and restore** | One backup for all. Restoring one company means extracting its rows, a careful hand job. | Per schema with `pg_dump -n`, but point-in-time restore is still for the whole database. | Per company. Neon's branching and point-in-time restore work on one company alone. |
| **Compliance** | Hard to promise "your data is in its own store" or "in region X". | Same. | Easy: its own database, and with its own project, its own region, its own deletion and its own access log. |
| **Deleting a company** | `DELETE ... WHERE org_id = $1` across every table, which is easy to get incomplete. | `DROP SCHEMA ... CASCADE`. | Drop the database or project. |

## 2. Decision

- **Default, the shared tier:** shared schema with row-level security for every company. It is cheapest, it has one migration run, and step 6 already forced the policies on every business table.
- **Enterprise tier, dedicated:** a dedicated Neon database for a company that pays for it or must comply. The same numbered migrations run there, so **row-level security is on there too**, as a second wall.
- **Not chosen: schema per tenant.** It costs nearly as much work as a silo and isolates far less.

What this step built for the dedicated tier:

- a second database, `stockroom_enterprise`, on the same Neon branch, owned by the same owner role;
- its own Hyperdrive config, `learn-mcp-step-07-enterprise`, bound as `HYPERDRIVE_ENTERPRISE`.

A real enterprise client should get a **Neon project of its own** instead. That gives it its own region, compute, backups, billing and access log. The router does not change: the client's Hyperdrive config simply points at that project. We used a database on the same branch because it is free and the bootcamp's Neon account has one project.

The trade-off: a database on the same branch shares a compute and a `stockroom_app` password with the shared database. It isolates the **data**, but not the noisy neighbour or the credential.

### Where the tier is recorded

The tier lives in a `tenant` table in **D1** (`migrations/0002_tenants.sql`), with these columns:

- `org_id`, referencing `organization(id)`;
- `tier`, which is `shared` or `dedicated`;
- `database_binding`, which is `HYPERDRIVE` or `HYPERDRIVE_<NAME>`.

It sits in D1 because:

- it is **routing** data, read before we know which Neon database to open, so it can't live in one of them;
- the membership check already queries D1 on every request, and a `LEFT JOIN` adds the tier with no extra round trip.

A company with no row is shared. A CHECK constraint ties `shared` to `HYPERDRIVE` and `dedicated` to a `HYPERDRIVE_*` name.

To set a company's tier, run `npm run tenant:set-tier:prod -- --email <member> --tier dedicated --database enterprise`. The script **refuses** if the company already has orders in the database it would leave.

### Changing a company's tier

Moving a live company from shared to dedicated is a planned migration, not a switch:

1. Copy its rows into the new database, by table, in foreign-key order, keeping the natural keys.
2. Check the counts on both sides.
3. Flip the tier.
4. Delete the old rows.

All of this happens in a maintenance window, because writes made between steps 1 and 3 would be lost. The script does not do this. The safe order for a new enterprise client is: set the tier first, then load their data.

## 3. One tenant context per request

`src/tenant/context.ts` resolves a `TenantContext` once per request, in `serveMcp`, from two sources:

- the **verified token**: `sub` (the user) and `org_id` (the company chosen on `/select-company` when they connected);
- **one D1 query**, which re-reads the membership, the role and the tier on every request.

The context is `{ orgId, userId, role, tier, databaseBinding }`.

- If the user is no longer a member of the token's company, the request gets **403** before any tool runs. A removed person's token stops working on the next call, not when it expires (book lesson 18.14).
- The role is never in the token. A demoted admin loses admin tools on the next call.
- No tool, resource or prompt takes a company or user ID. The tests check every tool's input schema for this.
- A token speaks for one company for its whole life. There is no switch-company tool: `list_my_companies` tells the user to reconnect and pick. A tool that could switch companies would let a prompt injection in one company's data carry the model into another's.

The **tenant router** (`hyperdriveFor` in `src/db/client.ts`) is the only code that turns a context into a database. It accepts only `HYPERDRIVE` or `HYPERDRIVE_<NAME>`, and only if that binding really exists on the Worker. Anything else fails closed with an error, never a fallback to the shared database.

`forTenant()` then opens one transaction and sets `app.tenant_id` for that transaction only, as in step 6. Tools call `forTenant(tenant, ...)` and never see the tier.

## 4. Every place the server touches company data

| Where | What | How it gets the company |
|---|---|---|
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary` | Read sales data in Neon | `forTenant(tenant)`: routed by tier, `app.tenant_id` set for the transaction, row-level security, plus `WHERE org_id = $1` in every query |
| `create_order` | Writes an order and its lines | The same, with `{ write: true }`. `WITH CHECK` refuses a row for another company. |
| `get_company_settings`, `update_company_settings` | `company_settings` in Neon (migration 0008), cached in KV | `forTenant(tenant)` for Neon. The KV key is `tenantKey(tenant, "settings")`, giving `org:<orgId>:settings`. An update clears it. |
| `list_company_members`, `invite_member`, `remove_member` | Members and invitations in D1 (Better Auth) | `WHERE organizationId = tenant.orgId`. The admin role is checked in the handler on every call. Invitations go through Better Auth's organization adapter. |
| `list_my_companies` | The caller's own memberships in D1 | `WHERE userId = tenant.userId`. It shows names, not IDs. |
| Resources and prompts | **None** since step 5 (step 4's notes resources were removed) | The tests confirm that `resources/list` and `prompts/list` are empty and that guessed URIs and names return nothing. |
| Workers KV `SETTINGS_KV` | The settings cache only | Every key is built by `tenantKey()`. A part containing `:` or anything outside `[A-Za-z0-9_.-]` is refused, so no key can impersonate another company's prefix. |
| Durable Objects, queues, Workflows, tasks, events | None yet (steps 11 to 15) | Ready: `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>`. `tenantEnvelope(ctx)` gives `{ orgId, userId, requestId }`. `envelopeMatches()` is for re-checking when a job is handled. |
| Logs | `console.error` on failures | Only `safeErrorFields` (code, constraint, table), never row values (lesson 19.10). Log lines don't carry a company field yet; that comes with OpenTelemetry in step 17. |
| Operator scripts | `db:seed`, `tenant:set-tier`, `auth:verify-email`, `db:migrate` | They run as the owner, from my computer. The seed script finds the company from D1 by email and writes into the database its tier routes to, with `app.tenant_id` set. |

## 5. Invitations without email

`invite_member` creates a pending invitation in the caller's company. **The server sends no email.** The admin passes on the address `/invitations`, where the invited person signs in and accepts.

Better Auth's own endpoints then check that the invitation is pending, unexpired and **for the signed-in user's email**.

What proves the person owns that email? Normally a verification email does. We send none. So the organization plugin runs with `requireEmailVerificationOnInvitation: true`: listing and accepting invitations are refused unless the account's email is **verified**.

Until the server sends verification emails, **I, the operator, verify an address by hand** with `npm run auth:verify-email:prod -- --email <address>`. I do it only after confirming the address with the person another way.

The limits:

- Without that rule, anyone who signed up with an address they don't own could accept an invitation meant for its real owner.
- With it, invitations depend on a manual step until email sending exists. Verification email with Cloudflare Email Service or another provider is a later improvement.

## 6. Per-company single sign-on (instruction 6, optional): not built

I skipped the optional SSO instruction. Linking one company's OIDC provider to its organization needs a real identity provider to test against (a company's Okta, Entra ID or Google Workspace), and I have none.

Design notes for when a client asks:

- Better Auth's `@better-auth/sso` plugin registers the provider **with an `organizationId`**. Staff who sign in through it are added to that company with the `member` role.
- Step 4's optional SSO was sign-in **for everyone**. This would be sign-in for **one company's** staff.
- Someone in two companies still picks one on `/select-company`. Each token is still for one company.

## 7. What isolation here does not cover (limits)

- The dedicated database shares a compute and the `stockroom_app` password with the shared one. A project per tenant would fix both (section 2).
- Each new tenant database also holds the demo company's **template** rows (`demo-stockroom`), which the seed function copies from. Row-level security hides them from every real company. The tests prove this for the dedicated database.
- KV is eventually consistent. Another Cloudflare location may serve an old cached copy of settings for up to about 60 seconds after an update. Settings tolerate this; anything that can't must not be cached in KV.
- Per-company limits, the noisy-neighbour control on the shared tier, come in step 20.
- The owner role bypasses row-level security. It is used only by migrations, the seed script and the tests, from my computer, never by the Worker.

## 8. Test results

Command: `npm test`. Each run creates a temporary Neon branch with **both** tenant databases (`neondb` and `stockroom_enterprise`), migrates them, and deletes the branch at the end.

Latest run, on 2026-12-14: **200 of 200 passed**, in 13 files.

In the first full run, on 2026-12-07, one step 5 test failed because Neon dropped the connection mid-query. It passed when rerun.

The tenancy tests, all passing:

**`test/tenancy/cross-tenant.test.ts` (18 tests).** Three companies:

- A: shared tier;
- B: dedicated tier, in `stockroom_enterprise`;
- C: shared tier, A's neighbour.

Each has the demo sales plus one order only it owns. Every attempt to cross must fail.

| Attempt | Result |
|---|---|
| B's rows in the shared database, A's rows in the dedicated one | none (0 orders each); each company's rows are only in its own database |
| `forTenant` as B, then as A, with `current_database()` | `stockroom_enterprise` and `neondb`: the router picks the right one |
| Guessed order IDs: A asks for `SO-C-ONLY` (shared neighbour) and `SO-B-ONLY` (dedicated); B asks for A's; C asks for A's | refused, with text **identical** to the answer for an order that doesn't exist |
| `list_orders` on the day of the planted orders | A sees `SO-A-ONLY`, never B's or C's |
| A tool argument naming another company (`org_id`, `orgId`, `company`, `user_id`) | ignored; still only A's data |
| Any tool input that accepts a company or user | none, in all 13 tools |
| `resources/list`, `prompts/list` | empty |
| Guessed `resources/read` (`stockroom://orders/SO-B-ONLY`, `note://<B>/1`, `ui://<B>/dashboard`, ...) and `prompts/get` | no contents, no B or C data |
| KV: settings changed by A | stored only under `org:<A>:settings`; B and C unchanged; every key starts with `org:` |
| KV: a key part trying to break out (`x:org:<B>`); a poisoned entry under B's key | refused by `tenantKey`; A never reads it |
| Query with the WHERE clause removed, as A, across six tables | only A's `org_id` |
| The same in the dedicated database, as B | only B's rows (the demo template rows stay hidden) |
| `get_order`'s query handed C's or B's ID inside A's transaction | `null` |
| An insert into `company_settings` for C, in A's transaction | rejected by row-level security (`WITH CHECK`) |
| A token for B or C with A's user (switching companies) | **403** on every tool and on `tools/list` |
| A switch-company tool | none exists |
| A member of A and B removed from B (dedicated) | B token refused (403) on the next call; A token still works, for A's data only |
| An admin demoted mid-session | the next `update_company_settings` is refused (403) |

**`test/company-tools.test.ts` (11 tests):**

- `list_my_companies` lists only the caller's own companies;
- settings start at the defaults;
- a member's update is refused with a 403-style error and changes nothing;
- an admin's update changes only the given fields and clears the KV copy, and the other company is untouched;
- bad values are refused by the schema;
- `invite_member` and `remove_member` refuse members;
- invitations go only into the caller's company, and asking twice doesn't invite twice;
- an admin can't remove themselves;
- removing a person in another company gives the same answer as removing an address nobody uses;
- a removed member is refused on the next call;
- on `/invitations`, an **unverified** invitee and a **different, verified** user are both refused (403), and the verified invitee joins as `member`.

**`test/tenant-module.test.ts` (13 tests):**

- `tenantKey`, `tenantObjectName` and `tenantEnvelope` build the right names and refuse unsafe parts;
- `envelopeMatches` matches only the same company and user;
- the context reads the role and tier from the database;
- a token without a user or company resolves to nothing;
- the router refuses any binding that isn't one of this Worker's Hyperdrive configs.

**Kept from step 6 and still passing:**

- `isolation.test.ts`: removal, demotion, and a token for a company never joined;
- `data-matrix.test.ts`: every table and tool as company A, 34 tests;
- `query-check.test.ts`: each tool's own SQL keeps to one company, run as a role that skips row-level security. It now also covers `get_order` and the settings query;
- `roles.test.ts`: it now expects **11** business tables with forced row-level security, including `company_settings`.

### Planted bugs: would these tests catch a leak?

A suite that has only ever passed proves little. So on 2026-12-14 I planted one bug at a time, ran the five isolation test files (68 tests), and restored the code from a saved copy. With no bug, all 68 passed. **Every bug was caught:**

| Bug planted | Caught by | What the failure said |
|---|---|---|
| `get_order` loses its `org_id` filter | `query-check` only | 11 order lines instead of 2: other companies' orders with the same reference came back too |
| The settings query loses its `org_id` filter | `query-check` only | Rows for other companies, where company A has none |
| Settings cached under `settings`, with no company in the key | `cross-tenant` and `company-tools` | Nothing was stored under `org:<A>:settings` |
| A user who isn't a member is let in as a member | `cross-tenant`, `company-tools` and `isolation` (5 tests) | 200 instead of 403, after a removal and for another company's token |
| The router always uses the shared database | `cross-tenant` and `tenant-module` (5 tests) | `neondb` instead of `stockroom_enterprise` |

What this shows:

- **The cross-tenant suite can't see a missing company filter.** In the first two rows it still passed, because row-level security hid the other companies' rows. Only `query-check`, which runs as a role that skips row-level security, caught them. Both checks are needed.
- **KV has no second wall.** Row-level security doesn't cover it, so the company in the key is the only thing keeping cached settings apart.

`query-check` did not cover `get_order` or the settings query until I added those two tests for this exercise. The settings *update* is not in `query-check`: it writes only the row for the company it is given, and the cross-tenant suite shows the database refusing a row for another company.

**On the deployed server (2026-12-14)**, with one shared-tier company in Claude and one dedicated-tier company in ChatGPT:

- each user saw only their own company's orders and settings;
- another company's order was "not found" in both clients;
- a member's settings change was refused (403);
- a user in two companies could pick each one in turn;
- a removed member was refused on the next call, without reconnecting.

Each company's orders were only in its own database. The details and screenshots are in [NOTES.md](NOTES.md).
