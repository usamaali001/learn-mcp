-- 0003: SECOND NORMAL FORM (2NF).
--
-- THE RULE: the table is in 1NF, and every column that isn't part of the key depends on the WHOLE key,
-- not on just part of it. (It only matters when the key has more than one column.)
--
-- WHAT BREAKS IT in staging.sales_lines_1nf, whose key is (org_id, order_ref, product_name):
--   * order_date, customer_name, customer_email, customer_city depend on order_ref ALONE: every line of
--     one order has the same date and customer. Partial dependency on the "order" part of the key.
--   * category depends on product_name ALONE: it describes the product, whichever order it is in.
--     Partial dependency on the "product" part of the key.
--   * quantity and unit_price depend on the WHOLE key: how many of THIS product in THIS order, and at
--     what price it was sold then. They stay with the order line.
--
-- THE FIX: split by what each fact depends on.
--   staging.orders_2nf       one row per order    (key: org_id, order_ref)
--   staging.products_2nf     one row per product  (key: org_id, product_name)
--   staging.order_lines_2nf  one row per line     (key: org_id, order_ref, product_name)
-- The lines point to their order and product with foreign keys that include org_id.
--
-- A DATA DECISION, made here on purpose: "Cooking Oil 5L" was filed under two categories. A product
-- now has exactly one category, so we keep the one used on most rows ("Oil & Ghee", via mode()).
-- Every such choice is a business decision; in a real project you confirm it with the client.
--
-- What 2NF does NOT fix: customer_name and customer_city still sit on every ORDER, so Karachi Foods
-- still has two cities across its orders. They depend on the customer, not the order: that's 3NF.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref)    REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

COMMENT ON TABLE staging.orders_2nf IS '2NF: the facts that depend on the order alone.';
COMMENT ON TABLE staging.products_2nf IS '2NF: the facts that depend on the product alone.';
COMMENT ON TABLE staging.order_lines_2nf IS '2NF: the facts that depend on both the order and the product.';

-- One row per order. If two lines of the same order disagreed about its date or customer, DISTINCT
-- would give two rows for that order and the primary key would stop the migration: a safe failure.
INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_lines_1nf;

-- One row per product, with its most common category.
INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT org_id, product_name, mode() WITHIN GROUP (ORDER BY category)
  FROM staging.sales_lines_1nf
 GROUP BY org_id, product_name;

INSERT INTO staging.order_lines_2nf (org_id, order_ref, product_name, quantity, unit_price)
SELECT org_id, order_ref, product_name, quantity, unit_price
  FROM staging.sales_lines_1nf;
