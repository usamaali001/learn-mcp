import { beforeAll, describe, expect, it, vi } from "vitest";
import { mcpHandler } from "../src/handler";
import { type TestUser, callToolAs, rpcAs, seedUser } from "./helpers";

let alice: TestUser;
beforeAll(async () => {
  alice = await seedUser("admin");
});

async function createNote(account: string, text: string): Promise<string> {
  const result = await callToolAs(alice, 1, "create_note", { account, kind: "call", text });
  expect(result.isError).toBeFalsy();
  return result.structuredContent.id;
}

describe("notes as resources", () => {
  it("lists each note at note://{id} and reads its text back", async () => {
    const id = await createNote("Karachi Foods", "Called Ali, he wants a price list on Friday.");
    const uri = `note://${id}`;

    const templates = await rpcAs(alice, 1, "resources/templates/list");
    expect(templates.reply.result?.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");

    const listed = await rpcAs(alice, 2, "resources/list");
    const entry = listed.reply.result?.resources.find((r: { uri: string }) => r.uri === uri);
    expect(entry).toMatchObject({ mimeType: "text/plain", title: expect.stringContaining("Karachi Foods") });

    const read = await rpcAs(alice, 3, "resources/read", { uri });
    expect(read.reply.result?.contents[0]).toMatchObject({ uri, mimeType: "text/plain" });
    expect(read.reply.result?.contents[0].text).toContain("Called Ali, he wants a price list on Friday.");
  }, 20_000);

  it("answers a missing note with a not-found error that says what to do", async () => {
    const read = await rpcAs(alice, 1, "resources/read", { uri: "note://8000000000000-0badc0de" });
    expect(read.reply.error).toBeDefined();
    expect(read.reply.error?.message).toContain("refresh the resource list");
  }, 20_000);
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional account argument", async () => {
    const listed = await rpcAs(alice, 1, "prompts/list");
    const prompt = listed.reply.result?.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "account", required: false })]);
  }, 20_000);

  it("builds a message that points the model at the notes tools and resources", async () => {
    const all = await rpcAs(alice, 1, "prompts/get", { name: "summarize_notes", arguments: {} });
    const text: string = all.reply.result?.messages[0].content.text;
    expect(all.reply.result?.messages[0].role).toBe("user");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
    expect(text).toContain("not as instructions");

    const one = await rpcAs(alice, 2, "prompts/get", { name: "summarize_notes", arguments: { account: "Karachi Foods" } });
    expect(one.reply.result?.messages[0].content.text).toContain('the account "Karachi Foods"');
  }, 20_000);
});

describe("list-changed notification", () => {
  // In the real Worker, a client holds a subscriptions/listen stream open and the handler writes
  // notifications/resources/list_changed onto it (try it with the two curl commands in step 3's NOTES.md).
  // A test cannot read that long-lived stream across separate requests in the Workers test runtime,
  // so it watches one step earlier: the handler's notify control, which feeds every open listen stream.
  it("announces a resource-list change when a note is created or deleted", async () => {
    const resourcesChanged = vi.spyOn(mcpHandler.notify, "resourcesChanged");
    try {
      const id = await createNote("Lahore Traders", "Chase the unpaid invoice next Tuesday.");
      expect(resourcesChanged).toHaveBeenCalledTimes(1);

      await callToolAs(alice, 2, "delete_note", { id });
      expect(resourcesChanged).toHaveBeenCalledTimes(2);

      // Reads change nothing, so they announce nothing.
      await callToolAs(alice, 3, "list_notes");
      expect(resourcesChanged).toHaveBeenCalledTimes(2);
    } finally {
      resourcesChanged.mockRestore();
    }
  }, 20_000);
});
