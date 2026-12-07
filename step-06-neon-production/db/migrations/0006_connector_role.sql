-- 0006: THE CONNECTOR ROLE, the only database role the Worker ever connects as.
--
-- TWO ROLES, TWO JOBS:
--   * neondb_owner (Neon made it with the project) OWNS the tables and runs these migrations and the
--     seed script, from your computer. Neon puts it in neon_superuser, which has BYPASSRLS: it skips
--     row-level security even when a table FORCEs it. So the Worker must never connect as it.
--   * stockroom_app, made here, is what the Worker uses, through Hyperdrive. It can read and write
--     business rows, and nothing else: it can't change the schema, can't skip row-level security
--     (NOBYPASSRLS), and can't empty a table with TRUNCATE.
--
-- WHY IN A MIGRATION, NOT THE NEON CONSOLE: a role made in the console, API or CLI joins
-- neon_superuser and gets BYPASSRLS, which would quietly switch off every policy for the server.
-- A role made with SQL starts with no special rights. test/roles.test.ts fails if that ever changes.
--
-- NO PASSWORD HERE: this file is in git. `npm run db:connector-password` (scripts/connector-password.ts)
-- gives the role a random password on one branch and writes its connection string to a git-ignored
-- file. Until then the role can't log in at all.

-- A role belongs to the whole Postgres instance, not one database, and a branch copies its parent's
-- roles. So create it only if this branch doesn't already have it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

COMMENT ON ROLE stockroom_app IS
  'The Worker''s role (through Hyperdrive): reads and writes business rows, cannot change the schema, cannot bypass row-level security.';

-- Nobody but the owner may create objects in public (PostgreSQL 15+ already defaults to this; we say
-- it out loud so it holds on any server).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- The five business tables: read and write rows. No TRUNCATE (row-level security doesn't apply to
-- it, so it would empty every company's rows at once), no REFERENCES, no TRIGGER, no ownership.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE
   ON public.customers, public.categories, public.products, public.orders, public.order_items
   TO stockroom_app;

-- compare_designs reads the old flat spreadsheet. Read only, and only that table: the 1NF and 2NF
-- tables are for the lessons and the demos, which run as the owner.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- Functions are callable by everyone (PUBLIC) unless revoked. The seed's copy function writes into any
-- company it is given, so only the owner (the seed script) may run it.
REVOKE EXECUTE ON FUNCTION staging.copy_demo_company(text) FROM PUBLIC;

-- The owner keeps every other right, but not TRUNCATE on business data either: no script needs it,
-- and it skips row-level security. (The owner could grant it back to itself; the role test would see.)
REVOKE TRUNCATE
    ON public.customers, public.categories, public.products, public.orders, public.order_items,
       staging.flat_sales
  FROM CURRENT_USER;
