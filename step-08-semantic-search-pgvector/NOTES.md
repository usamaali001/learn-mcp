Live MCP URL: https://learn-mcp-step-08.usama-tts.workers.dev/mcp (deployed 2026-12-27)

# Step 08 notes: Search by meaning with pgvector

The step 7 server, plus search by meaning over each company's own sales policies and products. It deploys as its own Worker, `learn-mcp-step-08`, with its own resources:

- the D1 sign-in database `learn-mcp-step-08-auth`;
- the Neon branches `step-08` (production, from `step-07`) and `step-08-dev` (from `step-08`), each with `neondb` (shared) and `stockroom_enterprise` (dedicated);
- two Hyperdrive configs with query caching off: `learn-mcp-step-08` and `learn-mcp-step-08-enterprise`;
- the KV namespace `learn-mcp-step-08-settings`;
- new in this step: Workers AI, through the `AI` binding.

The multi-tenant design hasn't changed. It is recorded in [step 7's TENANCY.md](../step-07-multi-tenancy/TENANCY.md).

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-08-semantic-search-pgvector"
npm run db:migrate                # every tenant database of step-08-dev (db:migrate:prod for step-08)
npm run typecheck
npm test                          # borrows a Neon branch, so run only one at a time (the free plan has 10 branches)
npm run embed:prod -- --email <member> --policies company-a    # load and embed the sample policies for a company
npm run eval:retrieval            # the question set with the real model
npm run eval:retrieval:test       # the same with the test embedder, as CI runs it
npm run eval:codes                # search by words beside search by meaning
npm run search:plan               # does a search use the vector index?
```

`embed` and the evals need `.env.ai` (git-ignored), with `WORKERS_AI_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN`. The names are not `CLOUDFLARE_...` on purpose: Wrangler would pick those up and use the token for deploys. The other address files are the same as in step 7.

## First change: the Allow page told people the wrong thing

In step 7's client tests, ChatGPT was silently connected as the person who had signed in for Claude, and the page said the app "can't change anything", although it could create orders. The page (`src/auth/pages.ts`) now:

- shows **which account** is signed in, with a **"Use a different account"** button that keeps the same connection request;
- lists what the app can do, changes included;
- names the company for brand-new accounts too. It used to say only "your company", because a new session is created before the person's company is.

`test/auth.test.ts` checks the wording, and that the token really belongs to the second person. I also clicked through it in a browser with two local test accounts.

## How search by meaning works (instructions 2 to 4)

- **Passage:** one numbered rule, stored with the line it starts on, so an answer can cite `returns, line 5`.
- **Embedding:** 1,024 numbers that bge-m3 makes from the text. Texts with similar meaning get similar directions.
- **Similarity:** 1 minus the cosine distance (`<=>`). 1 is the same meaning, 0 is unrelated.
- **Threshold:** the lowest similarity accepted. Below it the search **abstains**: no passages, `abstained: true`, and a message to say that the policies don't cover it. Without it, a nearest-neighbour search always returns something.
- **Same model for questions and passages:** the numbers only mean something inside one model. Every vector is stored with its model's name, and a search reads only vectors from its own model.

**Tables (migration 0009):** `policy_documents` and `policy_passages`, with `org_id` first in every key and forced row-level security, plus a description and its embedding on `products`. The vectors are in the same databases as the business data, so a dedicated company's passages are in its own database.

**`src/search/`** holds the shared code. The tools, the scripts, the evals and the tests all use the same functions. The model is always called **before** a transaction opens, so a slow model never holds a database connection.

**The test embedder** (`EMBEDDER=test`) is a small word list, not a model. It lets tests and CI run without a network or a login. It proves that the splitting, the SQL, the threshold and the isolation work. It says nothing about how good bge-m3 is.

## Tools (instructions 5 and 6)

| Tool | Who | What |
|---|---|---|
| `search_sales_policy` | anyone | Up to three rules, each with document, line and similarity, or an abstention. |
| `find_products` | anyone | Up to three products by meaning, or an abstention. |
| `add_policy_document` | admins (403 for members) | Splits, embeds and saves a document, replacing the old version in one transaction. Limits: 20,000 characters, 50 rules, 1,000 characters per rule. Reports the lines that are not numbered rules, because they can't be found. |

## Retrieval results (instruction 7)

`evals/retrieval.json` has 12 questions, six per company: five the policies answer and one off-topic.

| Model | Threshold | Found in the top three | Abstained when it should |
|---|---|---|---|
| bge-m3 | 0.50 (the book's starting value) | 10 of 10 | **1 of 2** |
| **bge-m3** | **0.55 (chosen)** | **10 of 10** | **2 of 2** |
| bge-m3 | 0.60 | 9 of 10 | 2 of 2 |
| test embedder | 0.40 | 10 of 10 | 2 of 2 |

The lowest right rule scored 0.586 and the highest off-topic question 0.508, so 0.55 is in the middle of the gap.

**The gap is narrower than it looks.** Two off-topic questions are few, so I also tried 28 fresh ones that are not in the set:

- **Policies at 0.55:** all 6 answerable questions got through, and 6 of 8 off-topic ones abstained. "Do we offer free delivery?" (0.57) and "What salary does a sales manager earn?" (0.56) did not, because they sound like business rules. A right answer also scored 0.57, so no threshold can separate them. The tool therefore tells the model that the closest rule may still not answer the question, and to say so.
- **Products:** right matches went down to 0.53 and unrelated requests up to 0.47. So products have their own threshold, **0.50**.

**CI:** `.github/workflows/step-08-retrieval.yml` runs the question set with the test embedder on an empty Postgres with pgvector, and fails if either number drops below `evals/baseline.json`. It needs no secrets. On a fork, workflows must be turned on once in the **Actions** tab.

**Search by words beside search by meaning.** The catalog has no SKU column, so I used pack sizes as the "codes":

| Asked | By words | By meaning (0.50) |
|---|---|---|
| `950g` | found | not found (0.49) |
| `5L` | found | found (0.59) |
| `25 bags` | found | found (0.58) |

Words are better for exact codes. I did **not** add hybrid search: the question set has no code questions and already scores 10 of 10, so it shows no gain. I would add it when the catalog gets a SKU column.

## Index, storage and cost (instruction 8)

Measured with `npm run search:plan`:

| Passages of the company | Without HNSW | With HNSW |
|---|---|---|
| 12 (today) | exact, 0.1 ms | Postgres doesn't use it, and doesn't need it |
| 6,000 | exact, 32 ms | index used, 1.5 ms, but it found 2 of the true top 3 (random vectors, the hardest case) |

- **When it matters:** when one **company** has thousands of passages. The primary key starts with `org_id`, so Postgres first narrows to one company.
- **The trap:** the index covers all companies, and the company filter runs after it. A small company pushed onto the index got **0 of 3** right answers. With `hnsw.iterative_scan = strict_order`, which every policy search sets, it got 3 of 3.
- **Storage per 1,000 passages:** about 5.3 MB for rows and vectors and 7.8 MB for the index, so about 13 MB.
- **Workers AI per 1,000 passages:** an estimate of 25 tokens per rule gives 25,000 tokens, about 27 neurons or $0.0003. The free allowance is 10,000 neurons a day.

## Tenant isolation

- `test/policy-search.test.ts`: a neighbour's rule is never returned, even asked for word for word, for shared and dedicated companies. A query given the wrong company ID returns nothing, and so does one with no company filter.
- `test/data-matrix.test.ts`: both new tables and both searches. `test/policy-search.test.ts` covers `add_policy_document`.
- `test/query-check.test.ts`: the queries stay inside the company even with row-level security out of the way.
- `test/roles.test.ts`: both tables have forced row-level security with the exact policy.

## Three problems worth remembering

- **Test companies that shared an ID.** Three tests failed in the plain copy of step 7. The test files run side by side, and the company IDs were made from the time in milliseconds, so two files could get the same company. They are random now.
- **A pooled connection remembers.** My index script's temporary table was still there on the next run, because Neon's pooled address shares its connections. Anything temporary now lives inside one transaction that is rolled back.
- **Random "Connection terminated unexpectedly" in the tests**, in step 7 too. It always happened while connecting to Neon, and it comes from my computer, not from the server:
  - A separate idle program lost connections to Neon and to Cloudflare at the same moments, so my network or WSL drops packets in short bursts.
  - The tests' local stand-in for Hyperdrive runs in Node, which gives each address only 250 ms. `vitest.config.ts` now allows 5 seconds, which removes some of the failures, not all.
  - I first added a shorter limit and a retry to the server. It made things worse, so I took it out.
  - I did **not** turn on automatic test retries. They would have hidden the shared-ID bug above. If a run fails with this message, run it again and check that a different test failed.

## Deploy and test (instruction 8)

**Deployed on 2026-12-27** (version `6f126b46`), with a new `BETTER_AUTH_SECRET`. Migrations 0001 to 0010 were already on both production databases.

Smoke test right after: `/mcp` without a token answers 401, the sign-in pages load, the Allow page shows the new text, and the sign-in metadata and signing key are served.

### Setting up two users in two companies

This Worker has a new sign-in database, so everyone signs up again.

1. **User 1, company A (shared).** In Claude, add `https://learn-mcp-step-08.usama-tts.workers.dev/mcp` and sign up with email 1. Then, in this order:
   ```bash
   npm run db:seed:prod -- --email <email 1>
   npm run embed:prod -- --email <email 1> --policies company-a
   ```
2. **User 2, company B (dedicated).** In ChatGPT, add the same URL. If the Allow page shows user 1, choose **Use a different account**. Sign up with email 2. Then:
   ```bash
   npm run tenant:set-tier:prod -- --email <email 2> --tier dedicated --database enterprise
   npm run db:seed:prod -- --email <email 2>
   npm run embed:prod -- --email <email 2> --policies company-b
   ```

The seed comes before the embed, because the embed also fills in the products' embeddings.

### Prompts to try, in both apps

| Prompt | Company A | Company B |
|---|---|---|
| "A regular customer wants money off a big order. How much can I give them?" | up to 15 percent, `discounts`, line 4 | up to 8 percent, `discounts`, line 4 |
| "What is the dress code for warehouse staff?" | says the policies don't cover it | the same |
| "What salary does a sales manager earn?" (the hard one) | must still say the policies don't cover it | the same |
| "Do we sell something to sweeten tea?" | honey or sugar | the same |

### Client results on the deployed server (2026-12-27)

The users: Usama, admin of Usama's company (A, shared tier, 15 percent limit), in Claude; Ali, admin of Ali's company (B, dedicated tier, 8 percent limit), in ChatGPT. After loading, I read both databases: A's rows are only in `neondb` and B's only in `stockroom_enterprise`.

| Prompt | Claude, company A | ChatGPT, company B |
|---|---|---|
| A regular customer wants money off a big order | Up to 15% above PKR 50,000 (discounts, line 4), and more needs written approval (discounts, line 6) | Up to 8% above PKR 100,000 (line 4), and more needs written approval from the finance director (line 6) |
| The dress code for warehouse staff | Says the policies don't cover it | The same |
| What a sales manager earns | Says the policies don't say. It mentions the approval rule as the only related one and makes nothing up. | (not asked) |
| Something to sweeten tea | Honey 500g and White Sugar 5kg, with prices | The same two, and it says that prices are not stock levels |

**Adding a document.** In ChatGPT, Ali (admin of B) added a two-rule dress code with `add_policy_document`. Nothing was skipped. The dress code question, which was "not covered" a moment before, was then answered with "Dress code, line 1".

**The isolation check.** After B added its dress code, Usama (company A) asked Claude the same question again. Claude searched again and said A's policies still don't cover it (`claude-dress-code-isolation.png`). The databases agree: only B has the `dress-code` document.

**The Allow page fix, on the live server.** When I connected ChatGPT, the page showed my first account, because the browser was still signed in from Claude. **Use a different account** let me sign up as the second user. In step 7 the page didn't show who was signed in, and ChatGPT connected as the wrong person.

Screenshots: `claude.png` and `chatgpt.png` (a cited answer and an abstention in each), `claude-more.png` (the salary question and the product search), `chatgpt-add-policy.png` and `chatgpt-dress-code.png`. The product photos in ChatGPT are its own: my server sends no pictures.

## Project defence

Video link: (to be added)

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A

## Reflection

**What I learned:**

I learned how semantic search and embeddings work, why the same embedding model must be used for both documents and queries, and how hybrid search combines keyword and vector search. I also understood how to use pgvector, cosine distance, abstention thresholds, and evaluation datasets to improve search accuracy and reliability.

**What was hard, and how I got past it:**

Understanding vector similarity, cosine distance, and how to choose the right abstention threshold was challenging. I got past it by understanding the concepts through practical scenarios and learning how retrieval evaluation helps identify problems.

**What I will learn next on my own:**

I will explore RAG (Retrieval-Augmented Generation) in more depth, practice implementing semantic and hybrid search with PostgreSQL and pgvector, and learn how to build reliable AI-powered search systems with proper citations and evaluation.
