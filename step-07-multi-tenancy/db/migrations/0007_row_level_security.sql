-- 0007: row-level security on every table that holds company data (book lessons 19.8 and 19.9).
--
-- Until now, each tool's WHERE org_id = $1 was the only thing keeping one company's rows from another.
-- One forgotten filter would leak. From here on Postgres itself also enforces it, on every query:
--
--   ENABLE ROW LEVEL SECURITY   the table's policies now decide which rows a query can see or write.
--   FORCE ROW LEVEL SECURITY    the policies apply to the table's owner too, not only to other roles.
--                               (A role with BYPASSRLS still skips them. On Neon, neondb_owner has
--                               BYPASSRLS, which is why the Worker never connects as it: the Worker's
--                               role, stockroom_app, is NOBYPASSRLS, migration 0006.)
--
--   USING (...)                 which existing rows a SELECT, UPDATE or DELETE can see.
--   WITH CHECK (...)            which new or changed rows an INSERT or UPDATE may write. The same rule,
--                               so nobody can write a row into another company either.
--
-- The rule: the row's org_id equals the setting app.tenant_id, which forTenant() in src/db/client.ts
-- sets at the start of every transaction from the VERIFIED token's company, with
-- set_config('app.tenant_id', <company>, true). The `true` makes it last for that transaction only, which
-- matters because Hyperdrive pools connections in transaction mode.
--
-- current_setting('app.tenant_id', true): the `true` means "return NULL if it was never set" instead of
-- raising an error. org_id = NULL is never true, so a query with no company set sees NO rows and may
-- write none. Forgetting to set the company fails closed, not open.
--
-- No TO clause: each policy applies to every role (PUBLIC), so it can't be skipped by connecting as a
-- role the policy forgot to name.
--
-- Covered: the five business tables, the old spreadsheet (staging.flat_sales), and step 5's lesson tables
-- (1NF and 2NF), because they hold company rows too. test/roles.test.ts checks that every table with an
-- org_id column has row-level security enabled, forced and a policy, so a new table can't be missed.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_lines_1nf',
    'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

COMMENT ON POLICY tenant_isolation ON public.orders IS
  'Rows are visible and writable only when org_id equals app.tenant_id, set per transaction by forTenant().';
