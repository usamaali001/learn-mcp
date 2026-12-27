-- 0009: search by meaning with pgvector (step 8, book lessons 19.13 to 19.15).
--
-- A PASSAGE is one rule of one policy document, stored with the line it starts on, so every answer can
-- cite exactly where it came from. Its EMBEDDING is 1,024 numbers a model made from the rule's text;
-- passages with similar meaning have embeddings that point the same way, and <=> (cosine distance) measures
-- how far apart two of them point.
--
-- The vectors live here, in the business database, not in a separate vector database. So they are under the
-- same forced row-level security as every other company row, they are replaced in the same transaction as
-- their text, and there is no second copy of a company's documents to protect.
--
-- Like every migration, this runs on EVERY tenant database. An extension belongs to one database, so the
-- shared and the dedicated database each need their own.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id       text        NOT NULL CHECK (btrim(org_id) <> ''),
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(document_id) <= 60),
  title        text        NOT NULL CHECK (btrim(title) <> ''),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text        NOT NULL CHECK (btrim(updated_by) <> ''),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL CHECK (btrim(org_id) <> ''),
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (btrim(content) <> ''),
  -- The length is part of the type: Postgres refuses a vector of any other length.
  embedding       vector(1024) NOT NULL,
  -- Which model made the vector. Vectors from two models can't be compared, so a search reads only its own.
  embedding_model text         NOT NULL CHECK (btrim(embedding_model) <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the link, so a passage can only belong to its own company's document.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.policy_documents IS 'One row per policy document of a company, such as its returns policy.';
COMMENT ON TABLE public.policy_passages IS 'One row per rule of a policy document: its line, its text and its embedding.';
COMMENT ON COLUMN public.policy_documents.document_id IS 'A short name that is unique within the company, such as returns.';
COMMENT ON COLUMN public.policy_documents.updated_by IS 'The user ID of the admin who last replaced the document, or the script that loaded it.';
COMMENT ON COLUMN public.policy_passages.line IS 'The line the rule starts on, counted from the first line of the document.';
COMMENT ON COLUMN public.policy_passages.embedding_model IS 'The model that made the embedding. A search compares only vectors from its own model.';

-- The same rule as migrations 0007 and 0008: no company set means no rows, and nobody writes into another company.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_app;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM CURRENT_USER;

-- PRODUCTS BY MEANING: one plain sentence per product, and its embedding. Both may be empty: a product with no
-- description, or one not embedded yet, is simply not found by meaning. `npm run embed` fills the
-- embeddings in. (products already has row-level security, and the Worker's rights cover new columns.)
ALTER TABLE public.products
  ADD COLUMN description           text CHECK (description IS NULL OR btrim(description) <> ''),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN embedding_model       text,
  ADD CONSTRAINT products_embedding_has_model CHECK ((description_embedding IS NULL) = (embedding_model IS NULL));

COMMENT ON COLUMN public.products.description IS 'One plain sentence saying what the product is and what it is used for.';
COMMENT ON COLUMN public.products.description_embedding IS 'The embedding of the product''s name and description, for search by meaning.';
COMMENT ON COLUMN public.products.embedding_model IS 'The model that made description_embedding.';

-- The sample products, in every company that has them.
UPDATE public.products AS p
   SET description = d.description
  FROM (VALUES
    ('Chakki Atta 10kg',       'Stone-ground whole wheat flour for making roti, chapati and other flatbreads.'),
    ('Banaspati Ghee 1kg',     'Solid vegetable fat for frying and for rich curries and sweets.'),
    ('Cooking Oil 5L',         'A large can of liquid vegetable oil for everyday frying and cooking.'),
    ('Honey 500g',             'A jar of natural honey, a sweetener for tea, breakfast and desserts.'),
    ('Basmati Rice 5kg',       'Long-grain aromatic rice for biryani, pulao and special meals.'),
    ('Sella Rice 5kg',         'Parboiled rice whose grains stay firm and separate, made for large catering pots.'),
    ('Garam Masala 100g',      'A warm blend of ground spices added at the end of cooking for aroma.'),
    ('Red Chilli Powder 200g', 'Ground dried red chillies that make food hot and spicy.'),
    ('Turmeric Powder 200g',   'A ground yellow root that gives curries their colour and an earthy taste.'),
    ('Iodized Salt 800g',      'Fine table salt with added iodine for cooking and seasoning.'),
    ('White Sugar 5kg',        'Refined white sugar for sweetening drinks, baking and desserts.'),
    ('Black Tea 950g',         'Strong loose black tea leaves for brewing milk tea, with caffeine.'),
    ('Green Tea 25 bags',      'Light green tea in single-cup bags, drunk without milk.')
  ) AS d(name, description)
 WHERE p.name = d.name;

-- The demo copy (migration 0005) now carries each product's description and embedding too. The same text has
-- the same embedding in any company, so copying it is correct and saves a call to the model.
CREATE OR REPLACE FUNCTION staging.copy_demo_company(target_org text)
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

  INSERT INTO public.products (org_id, name, category_id, list_price, description, description_embedding, embedding_model)
  SELECT target_org, p.name, target_category.category_id, p.list_price, p.description, p.description_embedding, p.embedding_model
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


-- Replacing a function keeps its rights; say it again so this file is right on its own.
REVOKE EXECUTE ON FUNCTION staging.copy_demo_company(text) FROM PUBLIC;
