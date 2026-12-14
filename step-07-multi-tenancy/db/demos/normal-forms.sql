-- The flat sheet's problems, and how 1NF, 2NF and 3NF fixed each one.
-- Run with: npm run db:demo -- db/demos/normal-forms.sql
-- Everything here is rolled back at the end, so no data changes.

-- 1NF, before: a list in a cell. Predict: an ERROR, because '1, 5' is not a number.
SELECT sum(quantity::integer) AS units_sold FROM staging.flat_sales;

-- 1NF, after: one product per row and real numbers, so the sum works.
-- Predict: 342 lines (336 rows, plus one extra line for each of the 6 two-product cells).
SELECT count(*) AS lines, sum(quantity) AS units_sold FROM staging.sales_lines_1nf;

-- 2NF: each fact now sits with the key it depends on. Predict: 150 orders, 12 products, 342 lines.
SELECT (SELECT count(*) FROM staging.orders_2nf)      AS orders,
       (SELECT count(*) FROM staging.products_2nf)    AS products,
       (SELECT count(*) FROM staging.order_lines_2nf) AS lines;

-- 2NF fixed the product's two categories: one product row, one category. Predict: Oil & Ghee.
SELECT product_name, category FROM staging.products_2nf WHERE product_name = 'Cooking Oil 5L';

-- ... but 2NF still keeps the customer's city on every ORDER. Predict: still two cities.
SELECT customer_name, string_agg(DISTINCT customer_city, ' / ') AS cities
  FROM staging.orders_2nf
 WHERE customer_name = 'Karachi Foods'
 GROUP BY customer_name;

-- 3NF: the city is stored once, on the customer. Predict: one row, Hyderabad.
SELECT name, email, city FROM public.customers WHERE name = 'Karachi Foods';

-- 3NF: moving a customer is now ONE row. (Compare with the 64-row UPDATE on the flat sheet.)
UPDATE public.customers SET city = 'Hyderabad' WHERE name = 'Karachi Foods';

-- INSERT ANOMALY, fixed: Honey 500g is in the catalog with no orders at all.
SELECT p.name, c.name AS category, p.list_price,
       (SELECT count(*) FROM public.order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS times_sold
  FROM public.products p JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
 WHERE p.name = 'Honey 500g';

-- A COPY ON PURPOSE: the catalog price went up in July, but old order lines keep the price they were
-- sold at. Predict: list price 1950.00, and sales at both 1850.00 and 1950.00.
SELECT p.name, p.list_price, i.unit_price AS sold_at, count(*) AS lines
  FROM public.order_items i
  JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
 WHERE p.name = 'Basmati Rice 5kg'
 GROUP BY p.name, p.list_price, i.unit_price
 ORDER BY sold_at;

-- The same total from both designs. Predict: the two numbers are equal.
SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_lines_1nf) AS revenue_from_1nf,
       (SELECT sum(quantity * unit_price) FROM public.order_items)      AS revenue_from_3nf;

-- CONSTRAINTS at work. A negative quantity. Predict: ERROR, the CHECK constraint refuses it.
UPDATE public.order_items SET quantity = -1
 WHERE order_id = (SELECT min(order_id) FROM public.orders);

-- A second customer with the same email in the same company. Predict: ERROR, UNIQUE (org_id, email).
INSERT INTO public.customers (org_id, name, email, city)
VALUES ('demo-stockroom', 'Karachi Foods (copy)', 'purchasing@karachi-foods.example', 'Karachi');

-- THE COMPANY IN EVERY KEY. Make a second company with its own copy of the data...
SELECT * FROM staging.copy_demo_company('demo-other-company');

-- ... then try to give the demo company an order that points at the OTHER company's customer, by its
-- real customer_id. Predict: ERROR, a foreign key violation: (demo-stockroom, that id) is not a customer.
INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
VALUES ('demo-stockroom', 'SO-CROSS-1', '2026-12-01',
        (SELECT customer_id FROM public.customers WHERE org_id = 'demo-other-company' AND name = 'Karachi Foods'));

-- DELETE ANOMALY, fixed (last, because it removes an order the checks above count).
-- Cancel Quetta General Store's only order. Predict: DELETE 1 (its 2 lines go with it through
-- ON DELETE CASCADE).
-- Every query names the company (org_id): with a second company in the table, a query without it
-- would reach both companies' rows.
DELETE FROM public.orders
 WHERE org_id = 'demo-stockroom'
   AND customer_id = (SELECT customer_id FROM public.customers
                       WHERE org_id = 'demo-stockroom' AND name = 'Quetta General Store');

-- ... and the customer is still there. Predict: one row, Quetta.
SELECT name, email, city FROM public.customers WHERE org_id = 'demo-stockroom' AND name = 'Quetta General Store';
