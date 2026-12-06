Live MCP URL: https://learn-mcp-step-03.usama-tts.workers.dev/mcp

# Step 03 notes: Resources and prompts

The step 2 notes server, now reachable three ways:
- the four **tools** (`list_notes`, `get_note`, `create_note`, `delete_note`),
- every note as a **resource** at `note://{id}`,
- one **prompt**, `summarize_notes`.

It deploys as its own Worker, `learn-mcp-step-03`, with its own KV namespace `learn-mcp-step-03-notes`, so step 2 stays live and keeps its own notes.

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**, because Windows Smart App Control blocks `workerd.exe`. Git stays in GitHub Desktop.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-03-resources-and-prompts"
npm install
npm run dev          # http://localhost:8787/mcp
npm run typecheck    # wrangler types && tsc
npm test             # 15 tests in the Workers runtime
npm run deploy       # publishes learn-mcp-step-03
```

## The three primitives, and who controls each

| Primitive | Who decides to use it | In this server |
|---|---|---|
| **Tool** | The **model**, from the name, description and schema | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | The **app or the user**, who attaches it to the conversation | Each note at `note://{id}`. `resources/list` shows the 100 newest; `resources/read` returns the note's text with a one-line header naming the account |
| **Prompt** | The **user**, who picks it, often from a slash or "+" menu | `summarize_notes`, with an optional `account` argument |

## Watching the list-changed notification

When `create_note` or `delete_note` changes the notes, the server calls the handler's notify control (`mcpHandler.notify.resourcesChanged()`). That sends `notifications/resources/list_changed` to every open `subscriptions/listen` stream, so clients can refresh their resource list.

With `npm run dev` running, open a second Ubuntu terminal and **hold a listen stream open**:

```bash
curl -N http://localhost:8787/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

It prints `notifications/subscriptions/acknowledged` and then waits. In a third terminal, **create a note**:

```bash
curl http://localhost:8787/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"account":"Lahore Traders","text":"Chase the unpaid invoice."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The first terminal then shows `notifications/resources/list_changed`. Press Ctrl+C to close it.

**Why the notification only reaches listen streams on the same handler.** The handler keeps its open listen streams in memory, in an in-process event bus inside one Worker isolate. `notify` publishes onto that bus only.
- With `wrangler dev` there is one isolate, so the stream above always hears it.
- In production, Cloudflare runs many copies of the Worker. If the `create_note` request lands on a different copy than the client's listen stream, that stream hears nothing.

That's fine for this step:
- A list-changed notification is only a hint to refresh. A client that misses it still sees the new note the next time it calls `resources/list`, because the notes themselves are in KV.
- Delivering it reliably across copies needs a shared place for listeners to wait, such as a Durable Object per company. That's step 11's job, so it's not built here.

**Testing note.** The Vitest test can't read a long-lived listen stream across separate requests in the Workers test runtime: it fails with "Cannot perform I/O on behalf of a different request". So the test watches one step earlier, with a spy on `mcpHandler.notify.resourcesChanged`. It checks a create and a delete each announce a change, and a read announces nothing. The two `curl` commands above show the real stream working.

## Why MCP prompts are rarely used today, and how a skill differs

`summarize_notes` works, but prompts have fallen out of use:
- **Many clients show them only in a menu, or not at all.** Support differs between clients, so the same server feels different in each one.
- **Nothing happens unless a person remembers to pick it.** The model can't reach for it when it would help.
- **It's a fixed opening message.** It can't carry longer know-how, examples or files.

A **skill served over MCP** (step 10) does the same job in a better way:

| | MCP prompt | Skill over MCP |
|---|---|---|
| **Who picks it** | The user, from a menu | The model, when a request matches the skill's description. A user can still ask for it by name |
| **When it loads** | All at once, when the user picks it | Only the short description at first; the full instructions (and any files) load only when needed, which keeps the context small |
| **Across clients** | Depends on each client showing a prompt menu | Built on resources (`skill://`) and read with `resources/read`, so any client that can read resources can use it, including ones that never show prompts |

So in step 10, "summarize my notes" becomes a skill the model loads when a manager asks for a weekly summary.

**Argument choice:** the README describes the prompt as "optionally for a tag", but our notes have an `account` and a `kind`, not tags. The prompt's optional argument is therefore `account`, which is how Stockroom's managers ask ("summarize the notes for Karachi Foods").

## Tool, resource or prompt? A review of the whole server

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool | The model decides when it needs it, chooses `limit` and `cursor`, and pages through results. That's a parameterised, model-initiated call. |
| `get_note` | Tool | The model fetches a full note in the middle of a task, for example after `list_notes` showed only a preview. |
| `create_note` | Tool | It has side effects, which only a tool can have. Resources and prompts only read. |
| `delete_note` | Tool | It has side effects, it's destructive, and it's annotated so the host can ask first. |
| Each note at `note://{id}` | Resource | A person attaching a note on purpose ("use this note") is the app's or user's choice, not the model's. This is the same data as `get_note`, reached the other way. |
| `summarize_notes` | Prompt | A task a manager starts by choice, which only sets up the conversation. It reads nothing itself. |

**Suggested moves:**
- **Add an account-level resource.** Stockroom asked to attach *an account's notes* to a chat, but each resource is one note. A resource template such as `account-notes://{account}`, returning every note for that account in one document, would match the ask better than attaching notes one by one.
- **Keep both `get_note` and `note://{id}`, even though they overlap.** The model uses the tool and a person uses the resource. Removing either takes one of those choices away.
- **Turn `summarize_notes` into a skill in step 10,** for the reasons in the table above.
- **Keep reads separate from writes.** No change is needed there.

## What I observed

- **Live check of the deployed server with the MCP Inspector CLI:**
  - `resources/templates/list` shows `note://{id}`.
  - `resources/list` shows each note titled with its account, kind and date.
  - `resources/read note://…` returns the note with its header.
  - `prompts/list` shows `summarize_notes` with an optional `account` argument.
  - `prompts/get` builds the message.
- **Locally, the two `curl` commands show** the acknowledgement and then `notifications/resources/list_changed` as soon as a note is created.
- **In claude.ai / Claude Desktop:**
  - Claude saved all three test notes with `create_note`, shown as "Create an account note". A `list_notes` call on the live server afterwards returned exactly those three notes.
  - **The prompt appears.** It's under **+** → **Plugins** as "Summarize my account notes" (the prompt's `title`). Picking it with `account` left empty added the prompt text to the message as an attached card. Claude then used the server's tools and returned a summary of all three notes, grouped by account, with follow-ups and their dates, and "Nothing looks overdue". That's exactly the shape the prompt asks for. (`claude.png`)
  - **The note resources don't appear.** Under **+** → **Plugins** → **Connectors**, the server shows only an on/off switch and **Tool access**, with no list of notes to attach. Typing `@` in the message box lists only artifacts. So this version of claude.ai shows prompts but doesn't let a user attach MCP resources. (`claude-menu.png`)
  - When I asked about "the note I attached" without attaching one, Claude said it couldn't see an attachment and answered correctly from the saved notes instead.
  - The server side of resources works: the Inspector check above lists and reads `note://{id}` on the live URL.
- **In ChatGPT:**
  - ChatGPT showed "Note saved", "Follow-up saved" and "Meeting note saved" badges, but none of those notes reached the server: the live `list_notes` shows only the three notes Claude created. Like the reminders in step 2, ChatGPT seems to have used its own feature rather than the server's `create_note`.
  - For "Using the note I attached…", it answered from the chat itself, with no tool call.
  - `@learn-mcp-step-03 What notes do I have?` returned "no saved notes", even though the server held three. The connector's URL is correct (`https://learn-mcp-step-03.usama-tts.workers.dev/mcp`), so either the call failed or ChatGPT answered without calling the tool. The screenshot doesn't show which. Either way, ChatGPT's answer didn't match the server.
  - ChatGPT showed no note resources and no `summarize_notes` prompt.

Screenshots: `claude.png` (`summarize_notes` run in Claude), `claude-menu.png` (where the prompt appears, and no resources) and `chatgpt.png`.

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

## Reflection

What I learned:

* Previously, I thought resources and prompts were similar to tools. Now I understand that resources provide data, prompts provide reusable templates, and tools perform actions.
* The app or user chooses resources and prompts, while the model decides when to call tools.
* The same note can exist as both a tool result and a resource so it can be accessed through different workflows.

What was hard and how I got past it:

* Understanding list-changed notifications and why notifications only reach clients connected to the same Worker instance.
* I worked through this by reviewing the examples, testing with MCP Inspector and reading the lesson.

What I will learn next on my own:

* How to build account-specific resources using `account-notes://{account}`.
* How MCP skills work and how they can replace reusable prompts.
* How Durable Objects can help send notifications across multiple Worker instances.
