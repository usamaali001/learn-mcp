-- 0008: each company's own settings (step 7, book lesson 19.11): per-company rules without per-company code.
--
-- One row per company, keyed by org_id, under the same row-level security as every other company table
-- (migration 0007): a company can only read and write its own row. A company with no row uses the
-- defaults below. The Worker caches the row in Workers KV under org:<orgId>:settings and clears the cache
-- whenever an admin updates it (src/tools/company-settings.ts).
--
-- Like every migration, this runs on EVERY tenant database: the shared one and each dedicated one
-- (`npm run db:migrate` walks them all).
CREATE TABLE public.company_settings (
  org_id                   text          PRIMARY KEY CHECK (btrim(org_id) <> ''),
  currency                 text          NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month  smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          numeric(14,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at               timestamptz   NOT NULL DEFAULT now(),
  updated_by               text          NOT NULL CHECK (btrim(updated_by) <> '')
);

COMMENT ON TABLE public.company_settings IS 'One row per company: its own currency, fiscal year and sales threshold.';
COMMENT ON COLUMN public.company_settings.currency IS 'ISO 4217 code money is reported in, such as PKR or USD.';
COMMENT ON COLUMN public.company_settings.fiscal_year_start_month IS 'The month (1 to 12) the company''s fiscal year starts; 7 is July.';
COMMENT ON COLUMN public.company_settings.sales_threshold IS 'An order total at or above this counts as a large order.';
COMMENT ON COLUMN public.company_settings.updated_by IS 'The user ID of the admin who last changed the settings.';

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker's role reads and changes settings, but never deletes them, and no role may TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON public.company_settings FROM CURRENT_USER;
