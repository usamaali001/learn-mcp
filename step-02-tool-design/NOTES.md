Live MCP URL: https://learn-mcp-step-02.usama-tts.workers.dev/mcp

# Step 02 notes: Designing good tools

Stockroom's account-notes toolset: `list_notes`, `get_note`, `create_note` and `delete_note`, stored in Workers KV (namespace `learn-mcp-step-02-notes`, bound as `NOTES`) and served at `/mcp` with Cloudflare's stateless `createMcpHandler` and MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0). It deploys as its own Worker, `learn-mcp-step-02`, so step 1 stays live.

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**, not in Windows PowerShell, because Windows Smart App Control blocks Cloudflare's local runtime (`workerd.exe`). Git stays in GitHub Desktop on Windows.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-02-tool-design"
npm install          # once, from Ubuntu
```

The KV namespace was created once with:

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes --binding NOTES
```

Its id is in `wrangler.jsonc`. It isn't a secret. `wrangler dev` and the tests use a local copy of KV, so they never touch the real notes.

## Run locally

```bash
npm run dev          # http://localhost:8787/mcp
```

```bash
npx @modelcontextprotocol/inspector@2.18.0 --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector@2.18.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name create_note --tool-arg "account=Karachi Foods" --tool-arg kind=call --tool-arg "text=Called Ali, he wants a price list on Friday."
npx @modelcontextprotocol/inspector@2.18.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name list_notes
```

## Test

```bash
npm run typecheck    # wrangler types && tsc
npm test             # Vitest in the Workers runtime: 10 tests
```

The tests cover:
- 20 concurrent `create_note` calls, each read back from KV in a new request
- a create, list, read and delete round trip, with the newest note first
- the annotations from `tools/list`
- the error cases: an empty text, a missing note, a malformed ID, a wrong kind, a bad cursor and a broken stored value

## Deploy

```bash
npm run deploy       # publishes the Worker learn-mcp-step-02
```

## How the tools are designed

| Tool | Annotations | Returns |
|---|---|---|
| `list_notes` | read-only, idempotent | A page of summaries (`limit` 1 to 50, plus a `cursor`), newest first, and `nextCursor` when there are more |
| `get_note` | read-only, idempotent | One full note |
| `create_note` | write, not destructive, not idempotent | The saved note, with its new ID |
| `delete_note` | write, **destructive**, idempotent | The deleted note |

- **Schemas:** every input has a tight Zod schema: `account` 1 to 100 characters, `text` 1 to 2,000, `kind` an enum (`call`, `meeting`, `email`, `follow_up`, `other`), and the ID a regex.
- **Results:** every result has `structuredContent` that matches an `outputSchema`, plus a short text summary.
- **Comparison:** `TOOL-DESIGN.md` compares `create_note` with a deliberately bad tool, `src/tools/bad-create-note.ts`, which is never registered.

**`title` decision:** I kept `title` at the top level of each tool only, not in `annotations.title`. The 2026-07-28 spec displays the top-level `title` first, the SDK sends it there, and every client shows it. `annotations.title` matters only for the Anthropic Directory review, so I'll revisit it in step 20.

## What I observed

- **Errors are results, not crashes.** A bad argument comes back as a tool result with `isError: true` and the rule's own message (for example `Use "other" if none fits`). An unknown tool is a JSON-RPC protocol error (`-32602`).
- **A `.refine()` rule doesn't show in the schema the model sees.** I saw this with step 1's time-zone check. I used rules JSON Schema can express (enums, length limits, a regex) so the model sees them before it calls.
- **Real KV and the local simulation differ.** The deployed server rejected a made-up cursor and `list_notes` answered "start again without a cursor". The local simulation accepted the same cursor.
- **A test found a design bug.** KV lists keys in name order, and random UUID IDs put a new note on a random page, so a just-saved note could be missing from page 1. Note IDs now count down in milliseconds (`8203457287417-9938c22d`), so the newest notes come first on every page.
- **In claude.ai (Sonnet 5.5):** Claude picked the right tool for all five prompts without being told the tool names:
  - "Jot this down…" went to `create_note` (kind `call`).
  - "Remind me to follow up…" went to `create_note` (kind `follow_up`). Claude also said it can only save notes, not set alerts.
  - "What notes do I have…" went to `list_notes`.
  - "Show me everything… the whole note" went to `get_note`.
  - "Remove the Lahore Traders reminder" went straight to `delete_note`, using the ID from the earlier list.
  - No confirmation appeared in my recording before the delete, even though `delete_note` is marked `destructiveHint: true`. A host's confirmation depends on its own permission settings, so the annotation is a hint and not a guarantee. Step 16 adds a server-side confirmation.
- **In ChatGPT:** ChatGPT used my server for saving and listing notes, but it sent both "reminder" prompts to its own built-in reminders feature:
  - "Remind me to follow up with Lahore Traders…" created a ChatGPT reminder ("Lahore Traders Invoice"), not a note.
  - "Remove the Lahore Traders reminder" cancelled that reminder. It never called `delete_note`, so I couldn't see ChatGPT's delete confirmation in this run.
  - So the word "reminder" competes with a client's own features. To reach my tools, I have to say "note" or mention `@learn-mcp-step-02`.
  - **Retest with `@learn-mcp-step-02` and the word "note":** "Add a follow-up note for Lahore Traders…" saved a note through `create_note` (kind follow-up), and "Delete the Lahore Traders follow-up note…" removed it through `delete_note`. ChatGPT showed no confirmation before the delete, the same as Claude, so I can't rely on hosts to confirm destructive tools.
- **Both clients share one list of notes.** ChatGPT showed two Karachi Foods notes and called them duplicates: one was saved by Claude and one by ChatGPT. The server has no users yet, so every client reads and writes the same notes. Step 4 makes notes per-user.

Screenshots: `claude.png` and `chatgpt.png`.

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

## Reflection

What I learned:

* Annotations like `destructiveHint` help the host identify potentially dangerous tools and ask for confirmation.
* Notes should be stored in KV because Cloudflare Workers can run multiple instances.

What was hard and how I got past it:

* Understanding why local KV simulation and real KV sometimes behave differently.
* I worked through it by reading test failures and comparing local and live behaviour.

What I will learn next on my own:

* How to mark note content as untrusted data to prevent prompt injection.
* How KV metadata works and what its limitations are.
