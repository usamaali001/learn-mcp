import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";

// The 2026-07-28 spec has no handshake: every request carries its protocol version and the
// client's capabilities in params._meta, and the routing headers must match the body.
const PROTOCOL_VERSION = "2026-07-28";

function envelope() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
  };
}

// The parts of a JSON-RPC tools/call reply these tests check.
interface ToolCallReply {
  id: number;
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: unknown;
  };
}

// The handler may answer with plain JSON or as a one-message event stream; read either.
async function readJsonRpc(response: Response): Promise<ToolCallReply> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

// Sends one tools/call through the real Worker's fetch handler and returns the reply.
async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<ToolCallReply> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        // The handler rejects requests without an allowed Host (DNS-rebinding protection).
        // A browser or MCP client always sends one; a Request built in a test does not.
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args, _meta: envelope() },
      }),
    }),
  );
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}

// create_note returns the saved note as structured content, so tests read the ID from there,
// not from the human-readable text.
function noteIdFrom(reply: ToolCallReply): string {
  const note = reply.result.structuredContent as { id?: unknown } | undefined;
  if (typeof note?.id !== "string") throw new Error(`No note ID in: ${JSON.stringify(reply.result)}`);
  return note.id;
}

// Sends one tools/list through the real Worker's fetch handler.
async function listTools(): Promise<{ name: string; annotations?: Record<string, boolean> }[]> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: envelope() } }),
    }),
  );
  expect(response.status).toBe(200);
  const reply = (await readJsonRpc(response)) as unknown as {
    result: { tools: { name: string; annotations?: Record<string, boolean> }[] };
  };
  return reply.result.tools;
}

describe("stateless server", () => {
  // The concurrency test below can pass even with one shared server, as long as no tool keeps
  // request data. This guard fails as soon as the factory hands out the same server twice.
  it("builds a new McpServer on every call to the factory", () => {
    const hooks = { notesChanged: () => {} };
    const first = createServer(hooks);
    const second = createServer(hooks);
    expect(second).not.toBe(first);
  });

  it("keeps 20 concurrent create_note calls apart, and every note can be read back", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account-${i + 1}`);

    // Start all 20 requests before awaiting any, so they overlap in the same isolate.
    const created = await Promise.all(
      accounts.map((account, i) => callTool(i + 1, "create_note", { account, kind: "call", text: `Called ${account}` })),
    );

    created.forEach((reply, i) => {
      // Each reply answers its own request id and names its own account.
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.content[0].text).toContain(accounts[i]);
    });

    // The notes are in KV, not in the memory of the request that saved them, so new requests find them.
    const read = await Promise.all(created.map((reply, i) => callTool(100 + i, "get_note", { id: noteIdFrom(reply) })));
    read.forEach((reply, i) => {
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.structuredContent).toMatchObject({ account: accounts[i], text: `Called ${accounts[i]}` });
    });
    // The first request in a fresh isolate also loads the SDK, which can take a few seconds.
  }, 20_000);
});

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      kind: "follow_up",
      text: "Called Ali at Karachi Foods, he wants a price list on Friday.",
    });
    const id = noteIdFrom(created);

    // Every successful result carries structured content (for code) and a short text (for people).
    expect(created.result.structuredContent).toMatchObject({ id, account: "Karachi Foods", kind: "follow_up" });
    expect(created.result.content[0].text).toContain(id);

    const listed = await callTool(2, "list_notes", {});
    // The newest note comes first, even with the 20 notes from the test above already in KV.
    const page = listed.result.structuredContent as { notes: { id: string }[] };
    expect(page.notes[0].id).toBe(id);
    expect(listed.result.content[0].text).toContain(id);

    const read = await callTool(3, "get_note", { id });
    expect(read.result.structuredContent).toMatchObject({
      id,
      text: "Called Ali at Karachi Foods, he wants a price list on Friday.",
    });

    const deleted = await callTool(4, "delete_note", { id });
    expect(deleted.result.isError).toBeFalsy();
    expect(deleted.result.structuredContent).toMatchObject({ deleted: { id } });

    // Once deleted, the note is gone, and reading it again is a tool error, not a crash.
    const again = await callTool(5, "get_note", { id });
    expect(again.result.isError).toBe(true);
  }, 20_000);

  it("marks the read tools read-only and delete_note destructive", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t.annotations]));
    expect(tools.list_notes).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.create_note).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.delete_note).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  }, 20_000);

  it("rejects a note with empty text before touching KV", async () => {
    const reply = await callTool(1, "create_note", { account: "Karachi Foods", text: "   " });
    expect(reply.result.isError).toBe(true);
  }, 20_000);
});

describe("errors the model can act on", () => {
  // A well-formed ID that no note has.
  const MISSING_ID = "8000000000000-0badc0de";

  it("tells the model how to recover when a note does not exist", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(1, tool, { id: MISSING_ID });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toContain(`No note has the ID ${MISSING_ID}`);
      expect(reply.result.content[0].text).toContain("list_notes");
    }
  }, 20_000);

  it("explains a malformed ID", async () => {
    const reply = await callTool(1, "get_note", { id: "note-1" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("A note ID looks like");
  }, 20_000);

  it("lists the allowed kinds when the kind is wrong", async () => {
    const reply = await callTool(1, "create_note", { account: "Karachi Foods", kind: "lunch", text: "Met Ali." });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain('Use "other" if none fits');
  }, 20_000);

  // Real KV rejects a cursor it did not issue, and list_notes then answers with the "start again without a
  // cursor" message. The local KV simulation accepts any cursor, so here we can only check the call never
  // crashes. Check the real message against the deployed Worker with the MCP Inspector.
  it("never crashes on a cursor KV did not issue", async () => {
    const reply = await callTool(1, "list_notes", { cursor: "not-a-real-cursor" });
    expect(reply.result).toBeDefined();
    if (reply.result.isError) expect(reply.result.content[0].text).toContain("without a cursor");
  }, 20_000);

  it("returns a tool error, not a crash, when a stored note is in the wrong shape", async () => {
    // Write a broken value straight into KV, as a bug or a manual edit might.
    const id = "8000000000000-0000beef";
    await env.NOTES.put(`note:${id}`, JSON.stringify({ hello: "world" }));
    const reply = await callTool(1, "get_note", { id });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("not a mistake in your request");
  }, 20_000);
});
