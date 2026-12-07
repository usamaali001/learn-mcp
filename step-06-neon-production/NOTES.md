Live MCP URL: https://learn-mcp-step-06.usama-tts.workers.dev/mcp (deployed 2026-12-07)

# Step 06 notes: Production data tools on Neon

The step 5 sales server, made ready for real clients. It deploys as its own Worker, `learn-mcp-step-06`, with its own resources:
- the D1 sign-in database `learn-mcp-step-06-auth`;
- the Neon branches `step-06` (production) and `step-06-dev` (development), both made from `step-05`;
- a Hyperdrive config in front of `step-06`.

Earlier steps stay live and unchanged.

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-06-neon-production"
npm install
npm run db:status                    # migrations on step-06-dev   (db:status:prod for step-06)
npm run db:migrate                   # apply new ones to step-06-dev (db:migrate:prod for step-06)
npm run db:connector-password        # new stockroom_app password on step-06-dev, written to .env
npm run dev                          # http://localhost:8787/mcp, through the HYPERDRIVE binding
npm run typecheck
npm test                             # on a temporary Neon branch made for the run
```

### The files that hold addresses (all git-ignored, never pasted into a chat)

| File | What it holds | Used by |
|---|---|---|
| `.dev.vars` | `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`. No database address. | `npm run dev` (they become variables inside the Worker) |
| `.env` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`: `stockroom_app` on step-06-dev | Wrangler, to connect the `HYPERDRIVE` binding locally |
| `.env.owner.dev`, `.env.owner.prod` | `DATABASE_URL`: the **owner** on step-06-dev or step-06 | the migrate, demo, seed and connector-password scripts |
| `.env.connector.prod` | `HYPERDRIVE_ORIGIN`: `stockroom_app` on step-06 | the `wrangler hyperdrive create` command, once |
| `.env.test` | `NEON_API_KEY`, `NEON_PROJECT_ID` | `npm test`, to make its own branch |

The committed examples are `.dev.vars.example`, `.env.example`, `env.owner.example` and `env.test.example`.

We found out by testing that `wrangler dev` reads the Hyperdrive variable from `.env`, not from `.dev.vars`. That turned out to be the safer place anyway. Every line of `.dev.vars` becomes a variable inside the Worker, so the address and password would sit in the Worker's memory. A line in `.env` is read by Wrangler only.

## Branches: one for production, one for development (instruction 3)

| Branch | Made from | Used by |
|---|---|---|
| `step-06` | `step-05` | production: the deployed Worker, through Hyperdrive |
| `step-06-dev` | `step-06` | `npm run dev` and your experiments |
| `test-run-…` | the project's empty default branch | one `npm test` run; deleted at the end, and expires after an hour anyway |

A branch is a copy-on-write copy, so `step-06` started with all of `step-05`'s data and migrations, including your seeded company. A mistake on `step-06-dev` never touches production.

## Two roles (instruction 3, migration `0006_connector_role.sql`)

| | `neondb_owner` | `stockroom_app` |
|---|---|---|
| Made by | Neon, with the project | migration 0006, in SQL |
| Used by | the scripts on your computer | the Worker, through Hyperdrive |
| Change the schema | yes | no: `permission denied for schema public` |
| Read and write business rows | yes | yes, on the five business tables only (plus read-only `staging.flat_sales` for `compare_designs`) |
| Skips row-level security | **yes**: it is in `neon_superuser`, which has `BYPASSRLS` | **no**: `NOBYPASSRLS` |
| `TRUNCATE` | revoked on business tables | never granted |

**Why the role is made in a migration, not the Neon console.**
- A role made in the console, API or CLI joins `neon_superuser` and gets `BYPASSRLS`. That would quietly switch off every row-level security policy for the server.
- We checked: `neondb_owner` has `rolbypassrls = true`. That is exactly why the Worker must never connect as the owner.
- A role made with SQL starts with no special rights.
- `test/roles.test.ts` reads `rolbypassrls` and `neon_superuser` membership from Postgres's catalog, and fails if either is ever true for `stockroom_app`.

**No password in git.**
- The migration creates the role with no password, so it can't log in yet.
- `npm run db:connector-password` (with `:prod` for production) gives it a random 192-bit password on one branch. It writes the connection string into a git-ignored file and never prints it.
- The tests do the same on their own branch.

**What the connector may not touch.** `TRUNCATE` (row-level security doesn't apply to it), the migration log, the 1NF and 2NF lesson tables, and the seed's copy function. The tests check each of these.

## Hyperdrive and pooling (instruction 3)

**What pooling changes.**
- Opening a Postgres connection takes several round trips: TCP, TLS, then the login handshake. A Worker is stateless, so without pooling every tool call pays all of that again, from wherever the Worker runs.
- Hyperdrive keeps a pool of warm connections next to Neon. The Worker's `new Client(env.HYPERDRIVE.connectionString)` goes to Hyperdrive inside Cloudflare's network, which is quick, and Hyperdrive lends it a connection that is already open.
- Many calls share a few real connections, so Neon never runs out of them.
- The code still opens a new client per call and closes it. That is cheap now, and nothing is kept in the Worker between requests.

**Transaction mode, so `SET LOCAL`.** Hyperdrive pools in transaction mode: one transaction may run on one server connection and the next on another. A plain `SET` would stay on the server connection and reach whoever uses it next. So every setting is made inside the transaction with `SET LOCAL` (and in instruction 6, `set_config(..., true)`), which ends at `COMMIT`.

**Direct host, not `-pooler`.** Hyperdrive is the pooler. Cloudflare's Neon guide says to give it Neon's direct host, so connections aren't pooled twice.

**Query caching is OFF** (book lesson 19.9).
- By default Hyperdrive caches the results of read queries for 60 seconds. The cache key is the SQL text and its parameters.
- In instruction 6, which company's rows a query returns will depend on `app.tenant_id`, a setting made earlier in the same transaction, which the cache doesn't see.
- So two companies sending the same query could get the same cached answer: company B would see company A's rows.
- A cache that can't see the company must not cache company data. The config is created with `--caching-disabled`.

**Creating the Hyperdrive config** (once, by you, because the command reads the connector's password):

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-06-neon-production"
npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="$(grep '^HYPERDRIVE_ORIGIN=' .env.connector.prod | cut -d= -f2-)"
```

The `id` it prints goes in `wrangler.jsonc` under `hyperdrive`. The id is not a secret. If you ever run `npm run db:connector-password:prod` again, update the config with the new string: `npx wrangler hyperdrive update <id> --connection-string="$(grep '^HYPERDRIVE_ORIGIN=' .env.connector.prod | cut -d= -f2-)"`.

**Local and test runs.**
- `npm run dev` connects the same `HYPERDRIVE` binding straight to step-06-dev as `stockroom_app`, through `.env`.
- The tests point it at their own branch, by setting the same variable in `vitest.config.ts`.
- Local runs have no real pool and no cache, but they use the same role and the same code path as production.

## Paginated tools: `list_orders` and `get_sales_summary` (instruction 4)

Both tools only read, are marked `readOnlyHint: true`, and take no company, user or SQL as input. The company always comes from the sign-in (`identity.orgId`).

**`list_orders`** (`src/tools/list-orders.ts`) lists orders, newest first, one page at a time.
- Filters: `from` and `to` (dates, both inclusive), `customer` (part of the customer's name, case ignored), `product` (part of a product's name; the order still shows all its products). `%` and `_` in a filter are matched as plain text.
- `page_size` is 1 to 50, default 20. Each order is one row: ref, date, customer, city, products, number of lines, units and total.
- Each result has `total_matching` (across all pages) and `next_cursor`. The model passes `next_cursor` back as `cursor` for the next page, and it is `null` on the last page.

**Why a cursor and not a page number (keyset pagination).**
- The cursor records the last order shown (its date and id). The next page starts strictly after it: `(order_date, order_id) < (cursor date, cursor id)`, ordered by the same two columns.
- With `OFFSET 40`, a new order arriving between two calls would push every row down by one, so the model would see one order twice. A keyset page doesn't move.
- The query fetches `page_size + 1` orders. If the extra one exists there is a next page, so no second query is needed to find out.
- The page is chosen from orders first, and only then are the order lines joined in, so `LIMIT` counts orders, not lines.

**The cursor is checked, not trusted.**
- It is base64url text holding where the page ended and the filters it was made with.
- A cursor the tool didn't make gives a recoverable error: "Start again without a cursor."
- A cursor reused with different filters is refused too, because it would start a different search from the middle.
- A cursor can never choose the company. The test passes Carol's cursor to Alice: Alice still sees only her own 150 orders.

**`get_sales_summary`** (`src/tools/get-sales-summary.ts`) gives totals grouped `by` month, product or customer, with optional `from`, `to` and `limit` (1 to 50, default 10).
- It reuses step 5's reviewed queries instead of new SQL: month uses `monthly_revenue`, product uses `top_products` and customer uses `top_customers`, and the grand total uses `order_summary`.
- The totals always cover every order in the period, even when only the top 3 products are shown.

**Keeping answers small.** A summary returns at most 50 groups (or 60 months), and a page at most 50 orders. The text has the same rows as the structured result, plus the next step ("call again with cursor = next_cursor").

**Tests** (`test/orders-tools.test.ts`, 18 tests):
- paging through all 150 orders in 8 pages with no duplicates, newest first, adding up to the company's revenue;
- each filter checked against a count made directly in the database;
- `from` after `to`, a bad page size, a forged cursor and a cursor reused with other filters, each refused with a clear message;
- summaries that add up to the same 1,730,910.00;
- tenant isolation: Carol's own order never appears for Alice, Dave's empty company gets empty answers, and Carol's cursor can't steer Alice into Company B.

## The write tool: `create_order` (instruction 5)

`create_order` (`src/tools/create-order.ts`) records a new order for an existing customer of the signed-in user's company.

**Input, checked by the Zod schema before any code runs:**
- `customer_email`: a valid email, at most 254 characters.
- `order_date`: optional, `YYYY-MM-DD`, not in the future. Left out, it is today in UTC.
- `items`: 1 to 20 lines of `{ product, quantity }`. Product names are 1 to 100 characters, quantities are whole numbers from 1 to 1000, and each product may appear only once.
- There is no price input. An extra `unit_price` sent by the model is dropped, never used.

**One transaction** (`readWrite()` in `src/db/client.ts`, beside `readOnly()`):
1. Take a lock on this company's order numbers (`pg_advisory_xact_lock`), released at `COMMIT` or `ROLLBACK`. Two orders made at the same moment then get different `SO-` numbers instead of one failing on `UNIQUE (org_id, order_ref)`. Other companies are never blocked.
2. Find the customer by email, in this company only.
3. Find every product by name, in this company only. If any is missing, stop.
4. Insert the order with the next number (`SO-` plus the highest number so far plus one).
5. Insert the lines with `unit_price` copied from `products.list_price` inside the `INSERT ... SELECT`, so the price comes from the database, never from the model. Step 5's design keeps the price an order was sold at, even if the list price changes later.
6. Read the saved lines back and return the order number, lines and total.

If anything fails, `ROLLBACK` undoes it all, so an order is never saved without its lines (practice question 5). A problem with the request (`OrderRejected`) becomes a clear, recoverable message saying "Nothing was saved" and what to fix. A database fault goes to the log, and the model is told to check `list_orders` before trying again.

**Annotations.**

| Annotation | Value | Why |
| --- | --- | --- |
| `readOnlyHint` | `false` | It writes. |
| `destructiveHint` | `false` | It only adds a row; it never changes or deletes one. |
| `idempotentHint` | `false` | Calling it twice creates two orders. |
| `openWorldHint` | `false` | It touches only this server's own database. |

Because it isn't idempotent, the description tells the model to confirm the order with the user first and not to retry blindly. Step 16 adds a real confirmation step (elicitation).

**Another company's data is just "not found".** A product or customer email that belongs to another company gets exactly the same message as one that exists nowhere. So the tool can't be used to find out what another company sells or who its customers are.

**Tests** (`test/create-order.test.ts`, 13 tests):
- the order and its lines are saved together, with the next number, the list prices and the right total;
- names and email match without caring about case, and the date defaults to today;
- the new order shows first in `list_orders`;
- two orders made at once get different numbers;
- a later list-price change leaves the saved line's price alone;
- refusals that save nothing: an unknown product even beside a valid one, an unknown email, a future date, and inputs outside the schema;
- tenant isolation: another company's product or customer looks exactly like a missing one, and Carol's order is written to her company only.

## Row-level security (instruction 6)

### The policies (migration `0007_row_level_security.sql`)

Every table with an `org_id` gets the same three statements:
- the five business tables;
- the old spreadsheet `staging.flat_sales`;
- step 5's 1NF and 2NF lesson tables.

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;   -- policies now decide which rows a query sees or writes
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;    -- ... for the table's owner too
CREATE POLICY tenant_isolation ON <t>        -- no TO clause: applies to every role
  USING      (org_id = current_setting('app.tenant_id', true))   -- rows you can see, update, delete
  WITH CHECK (org_id = current_setting('app.tenant_id', true));  -- rows you can write
```

**No company set means no rows.** `current_setting(..., true)` returns NULL when nothing was set, and `org_id = NULL` is never true. A query that forgets the company sees nothing and can write nothing. It fails closed.

**The owner and BYPASSRLS.** `FORCE` makes the policies apply to the table's owner. But on Neon the owner, `neondb_owner`, also has `BYPASSRLS`, which beats `FORCE`.
- So the scripts and migrations that run as the owner still work across companies. For example, the seed reads the demo company's rows while writing yours.
- It is also exactly why the Worker never connects as the owner: its role, `stockroom_app`, is `NOBYPASSRLS`.
- The scripts still set the company like the Worker does (`scripts/seed-company.ts` sets your company, `scripts/demo.ts` sets `demo-stockroom`), so they don't rely on bypassing when they don't need to.

### One helper: `forTenant` (`src/db/client.ts`)

`forTenant(identity, work, { write })` is now the only way to reach Neon. `readOnly` and `readWrite` are gone, so no tool can open a transaction without a company. It:
1. opens one transaction (`BEGIN READ ONLY` for read tools, `BEGIN` for `create_order`);
2. sets the statement timeout;
3. runs `SELECT set_config('app.tenant_id', $1, true)` with the company from the verified token, as a parameter. `true` means "this transaction only", which matters because Hyperdrive pools connections in transaction mode;
4. runs the tool's queries, then commits (or rolls back on any error).

The tools keep their own `WHERE org_id = $1` too. Row-level security is the second wall, not the only one. Each tool's queries are in an exported function (`answerQuestion`, `describeTables`, `compareDesigns`, `listOrders`, `salesSummary`, `createOrder`), so the query check can run them on their own.

### The lesson 19.10 gaps

| Gap | What closes it | Checked in |
| --- | --- | --- |
| "Not found" gives away that a row exists in another company | `create_order` gives the same message for another company's product or customer as for one that exists nowhere. The other tools take no row IDs at all. | `create-order.test.ts` |
| A `SECURITY DEFINER` function runs as its owner and skips the policies | There are none, and the connector can't execute `copy_demo_company` (0006). The test fails if the connector can execute any such function. | `roles.test.ts` |
| A view without `security_invoker`, or a materialized view, skips the policies | There are none. The test fails if the connector can read one. | `roles.test.ts` |
| `TRUNCATE` ignores row-level security | Neither role has `TRUNCATE` (0006). | `roles.test.ts` |
| Rows in logs and errors | Tools log `safeErrorFields(error)`: code, constraint, table, column, routine. Never `detail`, `where` or a Postgres `message`, which can quote a value (`invalid input syntax for type integer: "..."`). Tool results never include the database error at all. | `roles.test.ts` |

While testing I found that Postgres already leaves key values out of a unique-violation `detail` when row-level security is on for the role. The test shows that too. Our logging doesn't rely on it.

`roles.test.ts` also checks that every table with an `org_id` column has row-level security enabled and forced, with exactly one policy for every role, using the rule above. A new table without a policy fails it.

### The data matrix and the query check

- **Data matrix** (`test/data-matrix.test.ts`, lesson 19.12) acts as company A, as the Worker's own role.
  - Against every table: A sees all of its own rows and none of B's. With no company set, it sees nothing. It can't insert a row for B or move its own row into B. Its `UPDATE` and `DELETE` of B's rows touch nothing. It can still write its own rows.
  - Against every tool: no marker of company B appears anywhere, and A sees all of its own rows. For example, `list_orders` must find all 150 orders and `order_summary` must say 150.
- **Query check** (`test/query-check.test.ts`) runs each tool's query function as the owner, which bypasses row-level security, on the test branch. There the query's own `org_id` filter is all that keeps company B out.

### Three planted bugs: which check caught which

I planted each bug, ran both files, then removed it (the code was restored from a saved copy).

| Bug planted | Data matrix | Query check |
| --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` (on `orders`) | **Caught**: "public.orders: A can't insert a row for B (WITH CHECK)" | Passed. It doesn't look at policies. |
| 2. A query outside `forTenant` (`list_orders`' count on a raw connection with no company set) | **Caught**: "list_orders: all of A's orders, none of B's". The count was 0, not 150, because with no company set the query sees nothing. | Passed. The query function itself was fine. |
| 3. A tool query with no `org_id` in its `WHERE` (`list_orders`' filter became `WHERE TRUE`) | Passed. Row-level security still hid B's rows, so the bug was invisible. | **Caught**: "list_orders counts and pages only A's orders". As the owner, it counted both companies' orders. |

Why bug 1 needs `WITH CHECK` set to `true` to leak: a policy with no `WITH CHECK` at all falls back to its `USING` rule for new rows, which still refuses B's rows. Only an explicit `true` lets A write into B.

**So the two checks are complementary.** The matrix proves what a company sees and writes through the real path (policies, role, `forTenant`). The query check proves each query filters by company on its own, which is what keeps us safe if a policy is ever dropped or a script runs as the owner.

## Deploy and test (instruction 7)

**Done:** migration 0007 (row-level security) is applied to `step-06` (production) and `step-06-dev`. `npm run db:status:prod` shows 0001 to 0007 applied. The D1 sign-in database `learn-mcp-step-06-auth` has its auth migration.

**Deployed on 2026-12-07** (version `1dc720d8`), with its own new `BETTER_AUTH_SECRET`. To deploy again later, from WSL in this folder:

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-06-neon-production"
npx wrangler deploy
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET   # a new secret for this Worker, never printed
```

Then connect `https://learn-mcp-step-06.usama-tts.workers.dev/mcp` in Claude (and ChatGPT) and sign up. This Worker has its own new sign-in database, so it is a new account. Then copy the demo sales into your new company:

```bash
npm run db:seed:prod -- --email <the email you signed up with>
```

**Prompts to try:**
1. "Show me my 5 latest orders." (`list_orders`, page_size 5)
2. "Show me the next page." (`list_orders` with the `cursor` from the last answer)
3. "Which orders from Karachi customers between 2026-09-01 and 2026-11-30 included Basmati?" (filters)
4. "How have my sales gone month by month? Then show my top 5 customers for 2026." (`get_sales_summary` by month, then by customer)
5. "Create an order for orders@lahore-traders.example: 2 Basmati Rice 5kg and 3 Green Tea 25 bags." The model should confirm first. Then ask "Show me my latest order" to see it at the top.
6. "Create an order for orders@lahore-traders.example: 1 Mango Juice 1L." It should get a clear "no product named..." error, and nothing is saved.
7. "Show me the orders of the company demo-stockroom." There is no input for a company, so you only ever get your own.

**Confirming the requests went through Hyperdrive:**
- Cloudflare dashboard, **Storage & databases**, **Hyperdrive**, `learn-mcp-step-06`, **Metrics**: the query count rises after each prompt. Cache hits stay at 0, because caching is off.
- Neon console, `step-06` branch, **SQL Editor** (as the owner), while a prompt runs or just after:
  `SELECT usename, state, backend_start FROM pg_stat_activity WHERE usename = 'stockroom_app';`
  The connections belong to `stockroom_app`, the role only Hyperdrive's config knows. The Worker holds no Neon password.
- `npx wrangler tail` shows each `/mcp` request and any `[tool] database failure` line, which has an error code but no row data.

**Seeded and checked (2026-12-07).**
- `db:seed:prod` copied the demo sales into my new company: 150 orders and 342 lines.
- On the `step-06` branch, `pg_stat_activity` shows 5 idle `stockroom_app` connections. That is Hyperdrive's warm pool, held open as the connector role, never the owner.
- Before the seed, Claude's answers were correctly empty, and `create_order` refused an unknown customer with nothing saved.
- My first ChatGPT run showed real orders while step 06 was still empty. The step 06 sign-in database had only one sign-in (Claude's), so ChatGPT was answering from my step 05 app. In ChatGPT, add step 06 as its own app and use only that one.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B

## Reflection

What I learned:

* I learned how Hyperdrive manages database connections and why it is useful for Cloudflare Workers.
* I understood how PostgreSQL transactions and Row-Level Security protect company data.

What was hard and how I got past it:

* The hardest part was understanding connection pooling, transaction-level tenant settings and preventing cross-company data leaks.
* I worked through it by reviewing test cases, understanding SQL queries and comparing different company access scenarios.

What I will learn next on my own:

* I want to learn more about PostgreSQL Row-Level Security, Hyperdrive caching and database performance optimization.
* I also want to explore automated multi-tenant security testing to make applications safer.
