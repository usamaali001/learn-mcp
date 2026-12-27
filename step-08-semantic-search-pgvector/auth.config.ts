// Used only by Better Auth's CLI to write the D1 schema: npx auth generate --config auth.config.ts
//
// The CLI runs in Node.js, outside the Worker, so it can't see the D1 binding. It builds the SAME
// configuration (createAuth) against a throwaway in-memory SQLite database, which speaks the same SQL
// dialect as D1, and writes the CREATE TABLE statements into migrations/. Wrangler then applies them
// to D1. Nothing here runs in production, and the secret below protects nothing.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/create-auth";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-this-is-not-a-real-secret",
});
