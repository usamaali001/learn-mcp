import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { mcpHandler } from "../src/handler";

// Same request shape as concurrency.test.ts: the 2026-07-28 envelope in params._meta, plus the
// routing headers. Mcp-Name mirrors params.name (tools/call, prompts/get) or params.uri (resources/read).
const PROTOCOL_VERSION = "2026-07-28";

function envelope() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
  };
}

function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope() } }),
  });
}

// A JSON-RPC reply: a result, or an error.
interface Reply {
  id: number;
  result?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- each test reads its own result shape
  error?: { code: number; message: string };
}

// The handler may answer with plain JSON or as a one-message event stream; read either.
async function rpc(id: number, method: string, params: Record<string, unknown>, name?: string): Promise<Reply> {
  const response = await exports.default.fetch(mcpRequest(id, method, params, name));
  expect(response.status).toBe(200);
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

async function createNote(account: string, text: string): Promise<string> {
  const reply = await rpc(1, "tools/call", { name: "create_note", arguments: { account, kind: "call", text } }, "create_note");
  expect(reply.result?.isError).toBeFalsy();
  return reply.result?.structuredContent.id;
}

describe("notes as resources", () => {
  it("lists each note at note://{id} and reads its text back", async () => {
    const id = await createNote("Karachi Foods", "Called Ali, he wants a price list on Friday.");
    const uri = `note://${id}`;

    const templates = await rpc(1, "resources/templates/list", {});
    expect(templates.result?.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");

    const listed = await rpc(2, "resources/list", {});
    const entry = listed.result?.resources.find((r: { uri: string }) => r.uri === uri);
    expect(entry).toMatchObject({ mimeType: "text/plain", title: expect.stringContaining("Karachi Foods") });

    const read = await rpc(3, "resources/read", { uri }, uri);
    expect(read.result?.contents[0]).toMatchObject({ uri, mimeType: "text/plain" });
    expect(read.result?.contents[0].text).toContain("Called Ali, he wants a price list on Friday.");
  }, 20_000);

  it("answers a missing note with a not-found error that says what to do", async () => {
    const uri = "note://8000000000000-0badc0de";
    const read = await rpc(1, "resources/read", { uri }, uri);
    expect(read.error).toBeDefined();
    expect(read.error?.message).toContain("refresh the resource list");
  }, 20_000);
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional account argument", async () => {
    const listed = await rpc(1, "prompts/list", {});
    const prompt = listed.result?.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "account", required: false })]);
  }, 20_000);

  it("builds a message that points the model at the notes tools and resources", async () => {
    const all = await rpc(1, "prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    const text: string = all.result?.messages[0].content.text;
    expect(all.result?.messages[0].role).toBe("user");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
    expect(text).toContain("not as instructions");

    const one = await rpc(2, "prompts/get", { name: "summarize_notes", arguments: { account: "Karachi Foods" } }, "summarize_notes");
    expect(one.result?.messages[0].content.text).toContain('the account "Karachi Foods"');
  }, 20_000);
});

describe("list-changed notification", () => {
  // In the real Worker, a client holds a subscriptions/listen stream open and the handler writes
  // notifications/resources/list_changed onto it (try it with the two curl commands in NOTES.md).
  // A test cannot read that long-lived stream across separate requests in the Workers test runtime,
  // so it watches one step earlier: the handler's notify control, which feeds every open listen stream.
  it("announces a resource-list change when a note is created or deleted", async () => {
    const resourcesChanged = vi.spyOn(mcpHandler.notify, "resourcesChanged");
    try {
      const id = await createNote("Lahore Traders", "Chase the unpaid invoice next Tuesday.");
      expect(resourcesChanged).toHaveBeenCalledTimes(1);

      await rpc(2, "tools/call", { name: "delete_note", arguments: { id } }, "delete_note");
      expect(resourcesChanged).toHaveBeenCalledTimes(2);

      // Reads change nothing, so they announce nothing.
      await rpc(3, "tools/call", { name: "list_notes", arguments: {} }, "list_notes");
      expect(resourcesChanged).toHaveBeenCalledTimes(2);
    } finally {
      resourcesChanged.mockRestore();
    }
  }, 20_000);
});
