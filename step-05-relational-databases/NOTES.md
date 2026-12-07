Live MCP URL: https://learn-mcp-step-05.usama-tts.workers.dev/mcp

# Step 05 notes: Relational databases on Neon

The step 4 server now uses **Neon Postgres** as its business database. D1 still holds only sign-in data.
- **The notes are gone.** The KV notes tools and the `NOTES` binding are removed; the server now serves Stockroom's sales data.
- **Every query is read-only.** All tool queries go through `src/db/client.ts`, which runs them inside `BEGIN READ ONLY` with a 5-second statement timeout, on a new connection per call.
- **The schema is built by migrations.** `db/migrations/` holds numbered SQL files, applied in order by `scripts/migrate.ts`. Each run is recorded in `public.schema_migrations`, with a fingerprint, so a file edited after it ran is refused.

It deploys as its own Worker, `learn-mcp-step-05`, with its own resources:
- the D1 sign-in database `learn-mcp-step-05-auth`;
- the Neon branch `step-05`, with a `step-05-dev` branch from it to experiment on.

Earlier steps stay live and unchanged.

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-05-relational-databases"
cp .dev.vars.example .dev.vars      # then paste BETTER_AUTH_SECRET and DATABASE_URL (pooled string of the branch)
cp env.test.example .env.test       # then paste NEON_API_KEY and NEON_PROJECT_ID, for the tests
npm install
npm run db:status                   # which migrations ran on the DATABASE_URL branch
npm run db:migrate                  # apply the new ones, in order
npm run db:demo -- db/demos/flat-sales-anomalies.sql   # the three anomalies (always rolled back)
npm run db:demo -- db/demos/normal-forms.sql           # 1NF to 3NF, checked (always rolled back)
npm run db:seed -- --email you@example.com             # copy the demo company into your own company
npm run dev                         # http://localhost:8787/mcp
npm run typecheck                   # wrangler types && tsc
npm test                            # 59 tests, on a temporary Neon branch made for the run
```

`npm test` creates its own Neon branch from the project's empty default branch, runs every migration on it, runs the tests against it, and deletes it at the end (it also expires on its own after an hour if a run is cut short). The tests never touch `step-05` or `step-05-dev`, and nothing is mocked: a wrong SQL statement fails a test.

## Deploying (instruction 7)

The deployed Worker uses the `step-05` branch; `.dev.vars` points at `step-05-dev` for local work. The scripts read the `step-05` address from `.env.step05`, a git-ignored file with one `DATABASE_URL=` line (the branch's pooled string).

```bash
node --env-file=.env.step05 scripts/migrate.ts --status   # which migrations ran on step-05
node --env-file=.env.step05 scripts/migrate.ts            # apply them (all 5 applied on 2026-12-07)
npm run deploy                                            # publishes learn-mcp-step-05
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL                      # paste the step-05 pooled string
node --env-file=.env.step05 scripts/seed-company.ts --email you@example.com   # after signing up
```

## The flat spreadsheet and its anomalies (instruction 4)

Migration `0001_staging_flat_sales.sql` loads `staging.flat_sales`: a year of sales for the demo company `demo-stockroom`, one row per order line, 336 rows for 150 orders and 13 customers. Every row repeats the customer's name, email and city and the product's name, category and price, like the spreadsheet a small distributor keeps.

`db/demos/flat-sales-anomalies.sql` shows the three anomalies:

| Anomaly | What the flat table does |
|---|---|
| Update | Karachi Foods moved to Hyderabad in June, but its city is on all 64 of its rows and not all were changed: 40 say Karachi, 24 say Hyderabad. "Cooking Oil 5L" is filed under two categories the same way. |
| Insert | A new product (Honey 500g) can't be added until somebody buys it, because a row is a sale. |
| Delete | Quetta General Store has one order. Delete it, and the customer's name, email and city disappear with it. |

## Normalizing, one form at a time (instruction 5)

Each step is its own migration, so you can look at every stage in the database.

### 1NF: one value per cell (`0002_first_normal_form.sql`)

- **The rule.** Every cell holds one value of the right type, there are no repeating groups, and every row has a key made of its data.
- **What breaks it.**
  - Six rows hold two products in `product_name`, `category`, `quantity` and `unit_price` (for example `'1, 5'`), so `SUM(quantity::int)` fails.
  - `quantity` and `unit_price` are text.
  - The only key is `sheet_row`, the spreadsheet's row number.
- **The fix.** `staging.sales_lines_1nf`: the two-product cells are split into two rows, the columns get real types (`date`, `integer`, `numeric`), and the key is `(org_id, order_ref, product_name)`.
- **Result.** 336 rows become 342 order lines, 1,826 units.

### 2NF: every fact depends on the whole key (`0003_second_normal_form.sql`)

- **The rule.** In 1NF, and every non-key column depends on the whole key, not part of it.
- **What breaks it** (key `org_id, order_ref, product_name`):
  - `order_date` and the customer's name, email and city depend on `order_ref` alone.
  - `category` depends on `product_name` alone.
  - Only `quantity` and `unit_price` depend on the whole key.
- **The fix.** Split by what each fact depends on: `staging.orders_2nf` (150), `staging.products_2nf` (12) and `staging.order_lines_2nf` (342), linked by foreign keys that include `org_id`.
- **A data decision.** A product now has one category, so Cooking Oil 5L keeps the one most rows used, "Oil & Ghee". In a real project this is the client's call.
- **What 2NF does not fix.** The customer's city still sits on every order, so Karachi Foods still has two cities.

### 3NF: nothing but the key (`0004_third_normal_form.sql`)

- **The rule.** In 2NF, and no non-key column depends on another non-key column.
- **What breaks it.**
  - In `orders_2nf`, the city depends on the customer's email, not on the order: order → customer → city is a transitive dependency.
  - In `products_2nf`, the category is a name repeated on every product, not a fact stored once.
- **The fix.** The final tables in the `public` schema: `customers`, `categories`, `products`, `orders` and `order_items`. Each fact is stored once:
  - Karachi Foods has one row, with its latest city, Hyderabad. Changing a city now changes one row (update anomaly fixed).
  - Honey 500g and a new category, Pantry, are in the catalog with no sales (insert anomaly fixed).
  - Deleting Quetta General Store's only order removes the order and its lines (`ON DELETE CASCADE`), and the customer stays (delete anomaly fixed).

### The company in every key (book lesson 19.7)

- Every row has an `org_id`: the company (tenant) from step 4. It is never blank (`CHECK`).
- Every primary key starts with it, for example `(org_id, order_id)`.
- Every foreign key includes it, for example `(org_id, customer_id) REFERENCES customers (org_id, customer_id)`. An order of one company can't point at another company's customer, even with that customer's real ID: the database refuses it, not just our code. A test proves this.
- `UNIQUE` constraints are per company too, for example `(org_id, email)`: two companies may each have a customer with the same email.

### Constraints

| Constraint | Where | Stops |
|---|---|---|
| `NOT NULL` | every column | missing facts |
| `CHECK` | `quantity > 0`, `unit_price >= 0`, `list_price > 0`, an email pattern, no blank names | impossible values |
| `UNIQUE` | `(org_id, email)`, `(org_id, order_ref)`, `(org_id, name)` for products and categories | duplicates inside one company |
| `FOREIGN KEY` | every link, always with `org_id` | lines pointing at nothing, or at another company |
| `GENERATED ALWAYS AS IDENTITY` | the `_id` columns | made-up or reused IDs |

### A copy on purpose: `order_items.unit_price`

`order_items.unit_price` repeats a price that also lives in `products.list_price`, which looks like a 3NF break. It isn't:
- `unit_price` is the price **this sale** was made at, a fact about the order line;
- `list_price` is **today's** catalog price.

Prices went up on 1 July 2026 (Basmati Rice 5kg from 1,850 to 1,950). If an old order line looked the price up in `products`, every old invoice and every past month's revenue would change when the catalog changes. So Basmati Rice has a list price of 1,950, and its order lines keep both prices: 11 lines at 1,850 and 11 at 1,950.

The check that nothing was lost: revenue from the 1NF lines and from `order_items` is the same, 1,730,910.00.

### The demo company and the seed

- **Demo company.** The sample data belongs to `demo-stockroom`. Nobody signs in as it.
- **The copy.** `0005_copy_demo_company.sql` adds the function `staging.copy_demo_company(target_org)`. It copies the demo company's rows into another company, matching rows by their natural keys (email, order ref, product name) because each company gets its own IDs.
  - It refuses to copy the demo company onto itself.
  - It is safe to run twice: the second run adds nothing (`ON CONFLICT DO NOTHING`).
- **The seed script.** `npm run db:seed -- --email you@example.com` (add `--local` for the local D1) looks up your company in the D1 sign-in database and calls the function, so your signed-in account sees the data.

### The ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "has"
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : "groups"

    customers {
        text org_id PK "the company"
        int customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK
        int product_id PK
        text name "UNIQUE per company"
        int category_id FK "with org_id"
        numeric list_price "today's price, > 0"
    }
    orders {
        text org_id PK
        int order_id PK
        text order_ref "UNIQUE per company"
        date order_date
        int customer_id FK "with org_id"
    }
    order_items {
        text org_id PK
        int order_id PK "FK with org_id, ON DELETE CASCADE"
        int product_id PK "FK with org_id"
        int quantity "> 0"
        numeric unit_price "price at sale, a copy on purpose"
    }
```

The `staging` schema keeps the flat table and the 1NF and 2NF tables for teaching and for `compare_designs`. The tools read the `public` tables.

### How it was checked

- `npm run db:demo -- db/demos/normal-forms.sql` runs every stage with a prediction for each result, inside a transaction that is always rolled back.
- `test/schema.test.ts` (16 tests) checks the same things on a fresh branch:
  - the counts at each form;
  - Karachi Foods in Hyderabad, Honey with no sales, the two Basmati prices and equal revenue;
  - the `CHECK`, `UNIQUE` and foreign key refusals, including the cross-company one;
  - the seed adding nothing the second time;
  - deleting an order keeping the customer.

## The read-only tools (instruction 6)

Three tools, for every member of the company:

| Tool | What it does | Input |
|---|---|---|
| `describe_schema` | The five sales tables: what a row is, columns and types, keys and rules, read from Postgres's own catalog (the descriptions are the `COMMENT ON` texts from 0004), and how many rows the caller's company has in each | optional `table` |
| `answer_business_question` | One of ten named questions, each a fixed query: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `order_summary`, `recent_orders`, `largest_orders`, `unsold_products`, `price_history` | `question`, optional `from` and `to` (YYYY-MM-DD), `limit` (1 to 50) |
| `compare_designs` | Asks one question of `staging.flat_sales` and of the normalized tables, and lists where they disagree and which anomaly causes it | `comparison`: `customer_cities`, `product_categories`, `total_revenue`, `product_catalog`, `single_order_customers` |

How they stay safe:
- **No SQL from the model.** The model picks a name from a fixed list (a Zod enum). The SQL for each name is written in `src/tools/business-questions.ts` and `src/tools/compare-designs.ts`. Values (company, dates, limit) are sent as parameters, never pasted into the SQL.
- **Read-only twice over.** Every tool is marked `readOnlyHint: true`, and every query runs in `BEGIN READ ONLY`, so Postgres refuses a write even if a bug adds one.
- **The company comes from the token.** No tool has a company or user input. Every query, including every table it joins, is filtered by `org_id = $1`, where `$1` is `identity.orgId`. A company slipped into the arguments is ignored.
- **Small answers, all in the text.** Ranked questions take a limit (default 10, at most 50), and the other questions end in a fixed `LIMIT`. Every row goes into both the text and `structuredContent`, because some clients give the model only the text. (The first version showed 15 rows in the text; in the Claude test, `price_history` has 18, and Claude said three were cut off.)
- **Recoverable errors.** A period with `from` after `to`, or an unknown question, returns `isError` with a message saying what to change. A company with no data gets empty answers and a note saying its data hasn't been loaded.

`test/sales-tools.test.ts` (19 tests) checks the answers on the demo data, and tenant isolation with three companies:
- Company A has the demo data.
- Company B has the demo data plus one big order of a product only B sells. Only B's users see that product, even when A's request slips B's ID into the arguments.
- Company C has no data. Its users get empty answers and a note, never another company's rows.

## Practice

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C

## Reflection

What I learned:

* I learned why database normalization is important and how separate tables prevent duplicate and inconsistent data.
* I understood why SQL queries should use parameters and why migrations should be versioned.

What was hard and how I got past it:

* The hardest part was understanding database relationships, migrations and secure Neon connections.
* I worked through it by reading errors, checking migration files and testing queries.

What I will learn next on my own:
- I want to learn more about SQL joins, indexes and row-level security because they are important for building secure and scalable applications.
