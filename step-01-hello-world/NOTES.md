Live MCP URL: https://learn-mcp-step-01.usama-tts.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal remote MCP server on Cloudflare Workers with two read-only tools, `greet` and `get_time`, served at `/mcp` with Cloudflare's stateless `createMcpHandler` and MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0).

## Where commands run

Run every npm and Wrangler command in **Ubuntu (WSL)**, not in Windows PowerShell. Windows Smart App Control blocks Cloudflare's local runtime (`workerd.exe`), while the Linux build runs fine in WSL. Git stays in GitHub Desktop on Windows.

```bash
cd "/mnt/d/PERSONAL PROJ/learn-mcp/step-01-hello-world"
npm install          # once, from Ubuntu (a Windows install brings back the blocked binary)
```

## Run locally

```bash
npm run dev          # http://localhost:8787/mcp
```

Inspect it with the MCP Inspector (from Windows or Ubuntu):

```bash
npx @modelcontextprotocol/inspector@2.18.0 --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector@2.18.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ayesha
```

Or run `npx @modelcontextprotocol/inspector@2.18.0` for the web UI, add a server with transport Streamable HTTP and the URL above, and connect.

## Test

```bash
npm run typecheck    # wrangler types && tsc (TypeScript 7, no emit)
npm test             # Vitest in the Workers runtime (@cloudflare/vitest-plugin)
```

The tests prove the server keeps no request state: 20 concurrent `greet` calls each get their own name back, and `createServer()` returns a new `McpServer` on every call (this second test fails if the server is shared at module level).

## Deploy

```bash
npx wrangler login   # once per machine (WSL has its own login)
npm run deploy       # publishes the Worker learn-mcp-step-01
```

The MCP URL is the printed `workers.dev` address plus `/mcp`. A browser `GET` on it returns 405, which is expected: MCP clients send `POST`.

## What I observed

- Requests on the 2026-07-28 protocol carry `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`, plus `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers that must match the body. The Inspector's web UI connected with the older 2025-11-25 `initialize` flow, and the handler served it statelessly too.
- A bad argument (an unknown time zone, an empty name) comes back as a tool result with `isError: true` and a readable message, not a protocol error.
- In claude.ai, Claude called `greet` when asked, and chose `get_time` on its own for "What time is it in Lahore right now?". In ChatGPT (Free, as a plugin), `greet` worked through `@learn-mcp-step-01`, but the Lahore question without the `@` mention was answered by ChatGPT's built-in clock, not my tool.

Screenshots: `claude.png` and `chatgpt.png`.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C

## Reflection

What I learned:

* How MCP servers work with Cloudflare Workers.
* Why stateless architecture is important for handling multiple users.
* How tool descriptions help AI choose the correct tools.
* How to use MCP Inspector to test servers.
* Difference between Local, Cloud and SSH environments.

What was hard and how I got past it:

* Understanding stateless vs stateful MCP servers and how concurrent requests can mix user data.
* Understanding why tool descriptions matter more than output schemas or annotations.
* I got past these by reviewing practical examples and understanding each MCQ scenario.

What I will learn next on my own:

* Build a remote MCP server using Cloudflare Workers.
* Practice testing tools with MCP Inspector.
* Learn more about Streamable HTTP and stateless architecture.
* Explore Claude Code and improve my AI-assisted development workflow.
