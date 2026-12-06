import { exports } from "cloudflare:workers";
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

// Sends one tools/call to greet through the real Worker's fetch handler.
async function callGreet(id: number, name: string): Promise<Response> {
  return exports.default.fetch(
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
        "Mcp-Name": "greet",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "greet", arguments: { name }, _meta: envelope() },
      }),
    }),
  );
}

// The parts of a JSON-RPC tools/call reply this test checks.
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

describe("stateless server", () => {
  // The concurrency test below can pass even with one shared server, as long as no tool keeps
  // request data. This guard fails as soon as the factory hands out the same server twice.
  it("builds a new McpServer on every call to the factory", () => {
    const first = createServer();
    const second = createServer();
    expect(second).not.toBe(first);
  });

  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i + 1}`);

    // Start all 20 requests before awaiting any, so they overlap in the same isolate.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));
    const messages = await Promise.all(responses.map(readJsonRpc));

    messages.forEach((message, i) => {
      expect(responses[i].status).toBe(200);
      // Each reply answers its own request id ...
      expect(message.id).toBe(i + 1);
      expect(message.result.isError).toBeFalsy();
      // ... and carries its own name, in both the text and the structured result.
      expect(message.result.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome to Stockroom.`,
      });
      expect(message.result.content[0].text).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
    // The first request in a fresh isolate also loads the SDK, which can take a few seconds.
  }, 20_000);
});
