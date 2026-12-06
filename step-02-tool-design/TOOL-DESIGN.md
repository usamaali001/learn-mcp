# Bad tool vs good tool: `save` vs `create_note`

Both tools save an account note in the same KV store. The bad one is [`src/tools/bad-create-note.ts`](src/tools/bad-create-note.ts), and it is never registered on the server. The good one is [`src/tools/create-note.ts`](src/tools/create-note.ts). The model never reads either file. It sees only what `tools/list` returns, so that's what this comparison looks at.

## What the model sees

**Bad:**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "data": { "type": "string" }, "type": { "type": "string" } },
    "required": ["data"]
  }
}
```

**Good** (shortened):

```json
{
  "name": "create_note",
  "title": "Create an account note",
  "description": "Saves a new note about a customer account, for example after a sales call or meeting (\"Called Ali at Karachi Foods, he wants a price list on Friday\"). Returns the new note's ID. Each call saves one separate note. To read notes that already exist, use list_notes or get_note.",
  "inputSchema": {
    "properties": {
      "account": { "type": "string", "minLength": 1, "maxLength": 100, "description": "The customer account the note is about, for example \"Karachi Foods\"." },
      "kind": { "enum": ["call", "meeting", "email", "follow_up", "other"], "default": "other", "description": "What happened: …" },
      "text": { "type": "string", "minLength": 1, "maxLength": 2000, "description": "The note itself, in plain words. …" }
    },
    "required": ["account", "text"]
  },
  "outputSchema": { "…": "the saved note, with its id" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Why the good version gets called correctly more often

| | `save` (bad) | `create_note` (good) | What it changes for the model |
|---|---|---|---|
| **Name** | `save`, which could mean anything | `create_note`, in the user's own word | Some clients (claude.ai among them) search tool names for words from the request. "Note" finds `create_note`, but nothing about notes finds `save`, so it may never be offered at all. |
| **Description** | none | Says what it does, gives an example, what it returns, and which sibling tool to use instead | The model picks tools from their descriptions. With none, it guesses from the name, and may call `save` for "save this file" or skip it for "jot down that Ali called". |
| **Input schema** | One free-text `data` string, and an optional `type` with any value | Three named fields, with length limits, an enum for `kind` and a description on each | The model knows exactly what to send. With `data`, it has to invent a format ("Karachi Foods: called Ali"? JSON? a sentence?), and the server has to guess it back. |
| **Validation** | Anything gets in: empty text, 50,000 characters, `type: "lunch"` (silently turned into `other`) | Bad calls fail early with a message that says how to fix them (`Use "other" if none fits`) | A wrong call is corrected on the next try instead of saving bad data. A note `save` stored with text that's too long or empty can't even be read back by `get_note`. |
| **Result** | `"ok"` | Text with the new ID, plus `structuredContent` that matches the output schema | After `save`, the model can't show, open or delete the note it just made, because it never learned the ID. |
| **Annotations** | none, so hosts assume the worst | Marked as a non-destructive write that isn't idempotent | Hosts can decide how much to ask the user, and know a retry would save a second note. |
| **Errors** | KV problems are thrown, and reach the model as an opaque failure | Returned as `isError` with a next step ("call list_notes to check before trying again") | The model recovers instead of telling the user the server is down. |

## The lesson

The model never sees your code. It sees only a name, a description and a schema. So the tool definition *is* the interface: every word and limit you leave out is a guess the model has to make, and every guess is a chance of a wrong call in front of a customer's staff.
