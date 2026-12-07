-- 0005: a function that copies the demo company's sales into another company.
--
-- Your own account (signed in through Claude or ChatGPT) belongs to its own company, with its own
-- org_id, so it sees none of the demo company's rows. `npm run db:seed -- --email you@example.com`
-- finds your company and calls this function, so your tools have data to answer from.
--
-- It is safe to run again: rows the company already has are skipped (ON CONFLICT DO NOTHING on each
-- table's natural key), so a second run adds nothing. New IDs are generated for the target company,
-- and the links between rows are rebuilt by natural key (email, category name, product name, order
-- number), never by copying another company's IDs.
--
-- The Worker can't call it: every tool query runs in a READ ONLY transaction (src/db/client.ts), and
-- this function writes. Only the seed script and the tests, connecting as the database owner, use it.

CREATE FUNCTION staging.copy_demo_company(target_org text)
RETURNS TABLE (table_name text, rows_added bigint)
LANGUAGE plpgsql
AS $$
DECLARE
  source_org constant text := 'demo-stockroom';
  added bigint;
BEGIN
  IF target_org IS NULL OR btrim(target_org) = '' OR target_org = source_org THEN
    RAISE EXCEPTION 'copy_demo_company needs a company ID other than %', source_org;
  END IF;

  -- The flat spreadsheet too, so compare_designs can compare the two designs for this company.
  INSERT INTO staging.flat_sales
    (org_id, sheet_row, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, category, quantity, unit_price)
  SELECT target_org, sheet_row, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, quantity, unit_price
    FROM staging.flat_sales WHERE org_id = source_org
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'staging.flat_sales'; rows_added := added; RETURN NEXT;

  INSERT INTO public.categories (org_id, name)
  SELECT target_org, name FROM public.categories WHERE org_id = source_org ORDER BY category_id
  ON CONFLICT (org_id, name) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'categories'; rows_added := added; RETURN NEXT;

  INSERT INTO public.customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM public.customers WHERE org_id = source_org ORDER BY customer_id
  ON CONFLICT (org_id, email) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'customers'; rows_added := added; RETURN NEXT;

  INSERT INTO public.products (org_id, name, category_id, list_price)
  SELECT target_org, p.name, target_category.category_id, p.list_price
    FROM public.products AS p
    JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    JOIN public.categories AS target_category ON target_category.org_id = target_org AND target_category.name = c.name
   WHERE p.org_id = source_org
   ORDER BY p.product_id
  ON CONFLICT (org_id, name) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'products'; rows_added := added; RETURN NEXT;

  INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
  SELECT target_org, o.order_ref, o.order_date, target_customer.customer_id
    FROM public.orders AS o
    JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN public.customers AS target_customer ON target_customer.org_id = target_org AND target_customer.email = cu.email
   WHERE o.org_id = source_org
   ORDER BY o.order_id
  ON CONFLICT (org_id, order_ref) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'orders'; rows_added := added; RETURN NEXT;

  INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, target_order.order_id, target_product.product_id, i.quantity, i.unit_price
    FROM public.order_items AS i
    JOIN public.orders   AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN public.products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN public.orders   AS target_order   ON target_order.org_id = target_org   AND target_order.order_ref = o.order_ref
    JOIN public.products AS target_product ON target_product.org_id = target_org AND target_product.name = p.name
   WHERE i.org_id = source_org
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  table_name := 'order_items'; rows_added := added; RETURN NEXT;
END;
$$;

COMMENT ON FUNCTION staging.copy_demo_company(text) IS
  'Copies the demo company''s sales into another company. Safe to run again. Used by npm run db:seed and the tests.';
