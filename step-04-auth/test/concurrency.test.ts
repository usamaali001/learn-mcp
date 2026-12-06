import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { type TestUser, callToolAs, rpcAs, seedUser } from "./helpers";

// Every test here runs as one signed-in user, created in D1 before the tests start.
// (Who may see what is tested in isolation.test.ts; the sign-in flow itself in auth.test.ts.)
let alice: TestUser;
beforeAll(async () => {
  alice = await seedUser("admin");
});

// create_note returns the saved note as structured content, so tests read the ID from there,
// not from the human-readable text.
function noteIdFrom(result: { structuredContent?: { id?: unknown } }): string {
  const id = result.structuredContent?.id;
  if (typeof id !== "string") throw new Error(`No note ID in: ${JSON.stringify(result)}`);
  return id;
}

describe("stateless server", () => {
  // The concurrency test below can pass even with one shared server, as long as no tool keeps
  // request data. This guard fails as soon as the factory hands out the same server twice.
  it("builds a new McpServer on every call to the factory", () => {
    const identity = { userId: "u", orgId: "o", role: "member" as const };
    const hooks = { notesChanged: () => {} };
    expect(createServer(identity, hooks)).not.toBe(createServer(identity, hooks));
  });

  it("keeps 20 concurrent create_note calls apart, and every note can be read back", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account-${i + 1}`);

    // Start all 20 requests before awaiting any, so they overlap in the same isolate.
    const created = await Promise.all(
      accounts.map((account, i) =>
        rpcAs(alice, i + 1, "tools/call", { name: "create_note", arguments: { account, kind: "call", text: `Called ${account}` } }),
      ),
    );

    created.forEach(({ reply }, i) => {
      // Each reply answers its own request id and names its own account.
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.content[0].text).toContain(accounts[i]);
    });

    // The notes are in KV, not in the memory of the request that saved them, so new requests find them.
    const read = await Promise.all(
      created.map(({ reply }, i) => callToolAs(alice, 100 + i, "get_note", { id: noteIdFrom(reply.result ?? {}) })),
    );
    read.forEach((result, i) => {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ account: accounts[i], text: `Called ${accounts[i]}` });
    });
    // The first request in a fresh isolate also loads the SDK, which can take a few seconds.
  }, 20_000);
});

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note", async () => {
    const created = await callToolAs(alice, 1, "create_note", {
      account: "Karachi Foods",
      kind: "follow_up",
      text: "Called Ali at Karachi Foods, he wants a price list on Friday.",
    });
    const id = noteIdFrom(created);

    // Every successful result carries structured content (for code) and a short text (for people).
    expect(created.structuredContent).toMatchObject({ id, account: "Karachi Foods", kind: "follow_up" });
    expect(created.content[0].text).toContain(id);

    const listed = await callToolAs(alice, 2, "list_notes");
    // The newest note comes first, even with the 20 notes from the test above already in KV.
    expect(listed.structuredContent.notes[0].id).toBe(id);
    expect(listed.content[0].text).toContain(id);

    const read = await callToolAs(alice, 3, "get_note", { id });
    expect(read.structuredContent).toMatchObject({ id, text: "Called Ali at Karachi Foods, he wants a price list on Friday." });

    const deleted = await callToolAs(alice, 4, "delete_note", { id });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toMatchObject({ deleted: { id } });

    // Once deleted, the note is gone, and reading it again is a tool error, not a crash.
    const again = await callToolAs(alice, 5, "get_note", { id });
    expect(again.isError).toBe(true);
  }, 20_000);

  it("marks the read tools read-only and delete_note destructive", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = Object.fromEntries(
      (reply.result?.tools as { name: string; annotations?: Record<string, boolean> }[]).map((t) => [t.name, t.annotations]),
    );
    expect(tools.list_notes).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.create_note).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.delete_note).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.list_company_members).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  }, 20_000);

  it("rejects a note with empty text before touching KV", async () => {
    const result = await callToolAs(alice, 1, "create_note", { account: "Karachi Foods", text: "   " });
    expect(result.isError).toBe(true);
  }, 20_000);
});

describe("errors the model can act on", () => {
  // A well-formed ID that no note has.
  const MISSING_ID = "8000000000000-0badc0de";

  it("tells the model how to recover when a note does not exist", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const result = await callToolAs(alice, 1, tool, { id: MISSING_ID });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`No note has the ID ${MISSING_ID}`);
      expect(result.content[0].text).toContain("list_notes");
    }
  }, 20_000);

  it("explains a malformed ID", async () => {
    const result = await callToolAs(alice, 1, "get_note", { id: "note-1" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("A note ID looks like");
  }, 20_000);

  it("lists the allowed kinds when the kind is wrong", async () => {
    const result = await callToolAs(alice, 1, "create_note", { account: "Karachi Foods", kind: "lunch", text: "Met Ali." });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Use "other" if none fits');
  }, 20_000);

  // Real KV rejects a cursor it did not issue, and list_notes then answers with the "start again without a
  // cursor" message. The local KV simulation accepts any cursor, so here we can only check the call never
  // crashes. Check the real message against the deployed Worker with the MCP Inspector.
  it("never crashes on a cursor KV did not issue", async () => {
    const result = await callToolAs(alice, 1, "list_notes", { cursor: "not-a-real-cursor" });
    expect(result).toBeDefined();
    if (result.isError) expect(result.content[0].text).toContain("without a cursor");
  }, 20_000);

  it("returns a tool error, not a crash, when a stored note is in the wrong shape", async () => {
    // Write a broken value straight into KV, under Alice's own prefix, as a bug or a manual edit might.
    const id = "8000000000000-0000beef";
    await env.NOTES.put(`org:${alice.orgId}:user:${alice.userId}:note:${id}`, JSON.stringify({ hello: "world" }));
    const result = await callToolAs(alice, 1, "get_note", { id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not a mistake in your request");
  }, 20_000);
});
