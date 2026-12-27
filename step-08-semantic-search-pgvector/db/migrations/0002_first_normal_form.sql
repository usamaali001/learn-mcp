-- 0002: FIRST NORMAL FORM (1NF).
--
-- THE RULE: every cell holds ONE value of the right type, there are no repeating groups, and every
-- row can be told apart by a key made of its data.
--
-- WHAT BREAKS IT in staging.flat_sales:
--   * product_name, category, quantity and unit_price: six rows hold TWO values in each of these cells,
--     for example product_name 'Red Chilli Powder 200g, Garam Masala 100g' with quantity '1, 5'. That
--     is a repeating group squeezed into one row. SUM(quantity::int) fails on '1, 5'.
--   * quantity and unit_price are text, so the database can't check that they are numbers at all.
--   * The only key is sheet_row, the spreadsheet's row number, which says nothing about the sale.
--
-- THE FIX: one row per product per order, with typed columns, keyed by what the row IS: this order
-- (order_ref) and this product (product_name), inside this company (org_id). Two-product cells are
-- split into two rows. The customer and product details still repeat on every row: 2NF deals with that.

CREATE TABLE staging.sales_lines_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  quantity       integer       NOT NULL CHECK (quantity > 0),
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_ref, product_name)
);

COMMENT ON TABLE staging.sales_lines_1nf IS
  '1NF: one product per row, one typed value per cell, keyed by (org_id, order_ref, product_name).';

-- string_to_array splits each list cell at the commas; unnest with several arrays walks them side by
-- side, so the 1st product goes with the 1st category, quantity and price. A single-value cell becomes
-- a one-element array, so ordinary rows pass through unchanged. If one list were shorter than the
-- others, unnest would fill the gap with NULL and the NOT NULL constraints above would stop the migration.
INSERT INTO staging.sales_lines_1nf
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, quantity, unit_price)
SELECT f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       btrim(item.product_name), btrim(item.category),
       btrim(item.quantity)::integer, btrim(item.unit_price)::numeric(10,2)
  FROM staging.flat_sales AS f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ','),
         string_to_array(f.category, ','),
         string_to_array(f.quantity, ','),
         string_to_array(f.unit_price, ',')
       ) AS item(product_name, category, quantity, unit_price);
