-- 0004: THIRD NORMAL FORM (3NF): the design the server's tools use.
--
-- THE RULE: the table is in 2NF, and no non-key column depends on ANOTHER non-key column. Each fact
-- depends on "the key, the whole key, and nothing but the key", so it is stored once, in the table
-- it describes.
--
-- WHAT BREAKS IT in the 2NF tables:
--   * staging.orders_2nf: customer_name and customer_city depend on customer_email, which is not the
--     order's key (order -> customer_email -> city is a TRANSITIVE dependency). So one customer's city
--     is repeated on every order, and Karachi Foods still has two.
--   * staging.products_2nf: the category is stored as its name on every product. A category is a fact
--     of its own: it should exist once (so it can be renamed in one place, and added before any
--     product uses it), and products should point to it.
--
-- THE FIX, and the final tables, in the public schema:
--   customers    one row per customer: name, email, city stored ONCE
--   categories   one row per category
--   products     one row per product, pointing to its category; list_price is today's catalog price
--   orders       one row per order, pointing to its customer
--   order_items  one row per order line, pointing to its order and product
--
-- THE COMPANY IN EVERY KEY (book lesson 19.7). Every row belongs to one company (org_id, Stockroom's
-- tenant from step 4). Every primary key starts with org_id, and every foreign key includes it, so a
-- row can only ever point at a row of the SAME company: (org_id, customer_id) must exist in customers
-- as (org_id, customer_id). An order of company A can't reference a customer of company B, even with
-- the right number, because the database refuses it, not just our code.
--
-- A COPY ON PURPOSE: order_items.unit_price repeats a price that also lives in products.list_price,
-- which looks like a 3NF break. It isn't a mistake: unit_price is the price THIS sale was made at, a
-- fact about the order line, and it must not change when the catalog price changes (prices went up
-- on 1 July 2026, and old invoices must still add up). list_price is today's price, for new orders.
--
-- DATA DECISIONS made here: a customer's name and city are the ones on their MOST RECENT order (so
-- Karachi Foods is in Hyderabad, where it moved in June), and a product's list price is the price on
-- its most recent sale.

CREATE TABLE public.customers (
  org_id      text    NOT NULL CHECK (btrim(org_id) <> ''),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  email       text    NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$'),
  city        text    NOT NULL CHECK (btrim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  -- One customer per email within a company. Another company may have a customer with the same email.
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id      text    NOT NULL CHECK (btrim(org_id) <> ''),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id      text          NOT NULL CHECK (btrim(org_id) <> ''),
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (btrim(name) <> ''),
  category_id integer       NOT NULL,
  list_price  numeric(10,2) NOT NULL CHECK (list_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id      text    NOT NULL CHECK (btrim(org_id) <> ''),
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_ref   text    NOT NULL CHECK (btrim(order_ref) <> ''),
  order_date  date    NOT NULL,
  customer_id integer NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     text          NOT NULL CHECK (btrim(org_id) <> ''),
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order deletes its lines. It does NOT delete the customer or the products: that was the
  -- delete anomaly of the flat sheet.
  FOREIGN KEY (org_id, order_id)   REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Indexes for the foreign keys and the date filters the business questions use. (A primary key or
-- UNIQUE constraint already comes with its own index.)
CREATE INDEX orders_customer_idx      ON public.orders (org_id, customer_id);
CREATE INDEX orders_date_idx          ON public.orders (org_id, order_date);
CREATE INDEX products_category_idx    ON public.products (org_id, category_id);
CREATE INDEX order_items_product_idx  ON public.order_items (org_id, product_id);

-- Descriptions stored IN the database. describe_schema reads them, so the model explains the design
-- from the same words a developer reads here.
COMMENT ON TABLE public.customers IS 'One row per customer of the company: name, email and current city, stored once.';
COMMENT ON TABLE public.categories IS 'One row per product category.';
COMMENT ON TABLE public.products IS 'One row per product in the company''s catalog, with its category and current list price.';
COMMENT ON TABLE public.orders IS 'One row per order: when it was placed and by which customer.';
COMMENT ON TABLE public.order_items IS 'One row per order line: which product, how many, and the price it was sold at.';
COMMENT ON COLUMN public.customers.org_id IS 'The company (tenant) this row belongs to. Part of every key.';
COMMENT ON COLUMN public.customers.city IS 'The customer''s current city.';
COMMENT ON COLUMN public.products.list_price IS 'Today''s catalog price, used for new orders.';
COMMENT ON COLUMN public.orders.order_ref IS 'The order number people use, such as SO-10001. Unique within a company.';
COMMENT ON COLUMN public.order_items.unit_price IS 'The price this line was sold at. A copy on purpose: it must not change when the catalog price changes.';

-- Move the 2NF data into the final tables. ORDER BY makes the generated IDs predictable.

INSERT INTO public.customers (org_id, name, email, city)
SELECT org_id, customer_name, customer_email, customer_city
  FROM (SELECT DISTINCT ON (org_id, customer_email) org_id, customer_name, customer_email, customer_city
          FROM staging.orders_2nf
         ORDER BY org_id, customer_email, order_date DESC, order_ref DESC) AS latest
 ORDER BY org_id, customer_name;

INSERT INTO public.categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf
 ORDER BY org_id, category;

INSERT INTO public.products (org_id, name, category_id, list_price)
SELECT p.org_id, p.product_name, c.category_id, latest.unit_price
  FROM staging.products_2nf AS p
  JOIN public.categories AS c ON c.org_id = p.org_id AND c.name = p.category
  JOIN LATERAL (SELECT l.unit_price
                  FROM staging.order_lines_2nf AS l
                  JOIN staging.orders_2nf AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
                 WHERE l.org_id = p.org_id AND l.product_name = p.product_name
                 ORDER BY o.order_date DESC, o.order_ref DESC
                 LIMIT 1) AS latest ON true
 ORDER BY p.org_id, p.product_name;

INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
SELECT o.org_id, o.order_ref, o.order_date, cu.customer_id
  FROM staging.orders_2nf AS o
  JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.email = o.customer_email
 ORDER BY o.org_id, o.order_date, o.order_ref;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
  FROM staging.order_lines_2nf AS l
  JOIN public.orders   AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
  JOIN public.products AS p ON p.org_id = l.org_id AND p.name = l.product_name;

-- The INSERT ANOMALY, fixed: the demo company's new product, which nobody has ordered yet, now has a
-- place of its own, and so does its new category.
INSERT INTO public.categories (org_id, name) VALUES ('demo-stockroom', 'Pantry');
INSERT INTO public.products (org_id, name, category_id, list_price)
SELECT 'demo-stockroom', 'Honey 500g', category_id, 950.00
  FROM public.categories WHERE org_id = 'demo-stockroom' AND name = 'Pantry';
