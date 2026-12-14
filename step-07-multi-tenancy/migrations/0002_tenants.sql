-- 0002: which isolation tier each company uses, and which database binding reaches its data (step 7).
--
-- This is routing data about a company, not business data: it says WHERE a company's rows live, never
-- what they are. It sits in D1 beside the organization and member tables because the per-request
-- membership check (src/tenant/context.ts) reads it in the same query, so routing costs no extra
-- round trip. See TENANCY.md.
--
-- A company with no row here is a shared-tier company: shared tables in the shared Neon database,
-- kept apart by row-level security. That is the default for every new sign-up. An operator moves a
-- company to the dedicated tier with `npm run tenant:set-tier` (scripts/set-tier.ts).
CREATE TABLE "tenant" (
  "org_id" TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'dedicated')),
  -- The Worker's Hyperdrive binding for the company's database: HYPERDRIVE (shared) or HYPERDRIVE_<NAME>.
  "database_binding" TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- A shared company always uses the shared database; a dedicated one never does.
  CHECK (("tier" = 'shared' AND "database_binding" = 'HYPERDRIVE')
      OR ("tier" = 'dedicated' AND "database_binding" GLOB 'HYPERDRIVE_[A-Z0-9]*'))
);
