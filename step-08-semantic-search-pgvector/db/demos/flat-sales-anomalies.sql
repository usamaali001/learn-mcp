-- The three anomalies of a flat table, shown on staging.flat_sales.
-- Run with: npm run db:demo -- db/demos/flat-sales-anomalies.sql
-- Everything here runs in a transaction that is rolled back at the end, so no data changes.
--
-- An ANOMALY is a way the design lets the data go wrong. A flat table stores each fact (a customer's
-- city, a product's category) on MANY rows, so changing, adding or removing ONE fact means touching
-- many rows, or isn't possible at all.

-- Warm-up. The sheet: how many rows, orders and customers?
-- Predict: 336 rows (order lines) for 150 orders, 13 customers. Customer and product details repeat on every row.
SELECT count(*)                        AS rows,
       count(DISTINCT order_ref)       AS orders,
       count(DISTINCT customer_email)  AS customers
  FROM staging.flat_sales;

-- UPDATE ANOMALY (1/3): one customer, two cities.
-- Karachi Foods moved to Hyderabad in June. Its city is stored on every one of its rows, and the
-- person keeping the sheet didn't change them all. Predict: Karachi Foods shows TWO cities.
SELECT customer_name, customer_email,
       string_agg(DISTINCT customer_city, ' / ') AS cities,
       count(*)                                  AS rows_holding_the_city
  FROM staging.flat_sales
 GROUP BY customer_name, customer_email
HAVING count(DISTINCT customer_city) > 1;

-- UPDATE ANOMALY (2/3): which orders say what? The move was in mid-June 2026, yet some later orders
-- still say Karachi, and two orders from January and February already say Hyderabad. Predict: the
-- two cities' date ranges overlap, so no query can tell which city is true today.
SELECT order_ref, order_date, customer_city
  FROM staging.flat_sales
 WHERE customer_email = 'purchasing@karachi-foods.example'
 GROUP BY order_ref, order_date, customer_city
 ORDER BY order_date;

-- The same, summed up per city.
SELECT customer_city,
       min(order_date) AS first_order,
       max(order_date) AS last_order,
       count(*)        AS rows
  FROM staging.flat_sales
 WHERE customer_email = 'purchasing@karachi-foods.example'
 GROUP BY customer_city;

-- UPDATE ANOMALY (3/3): fixing ONE fact means changing MANY rows. Predict: dozens of rows change,
-- and if this UPDATE missed even one (say, a WHERE on the name, and one row spelled it differently),
-- the contradiction would be back. (Rolled back at the end, like everything in this file.)
UPDATE staging.flat_sales
   SET customer_city = 'Hyderabad'
 WHERE customer_email = 'purchasing@karachi-foods.example';

-- The same kind of contradiction for a product: one product filed under two categories.
-- Predict: Cooking Oil 5L appears under "Oil & Ghee" and "Cooking Oil", so a "sales by category"
-- report splits its revenue in two.
SELECT product_name,
       string_agg(DISTINCT category, ' / ') AS categories,
       count(*)                             AS rows
  FROM staging.flat_sales
 GROUP BY product_name
HAVING count(DISTINCT category) > 1;

-- INSERT ANOMALY: a fact you can't record on its own.
-- Stockroom's customer starts selling "Honey 500g" but nobody has ordered it yet. Every row in this
-- table IS an order line, so there is nowhere to put a product without inventing an order.
-- Predict: an ERROR, because order_ref, order_date and the customer columns may not be empty.
INSERT INTO staging.flat_sales (org_id, sheet_row, product_name, category, unit_price, quantity)
VALUES ('demo-stockroom', 9001, 'Honey 500g', 'Pantry', '950.00', '0');

-- ... and the workaround people use: a made-up order. It goes in, and now it is a fake sale that
-- every count of orders and customers includes. Predict: INSERT 1 row.
INSERT INTO staging.flat_sales
  (org_id, sheet_row, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, quantity, unit_price)
VALUES ('demo-stockroom', 9001, 'NOT-AN-ORDER', '2026-12-01', '(none)', '(none)', '(none)',
        'Honey 500g', 'Pantry', '0', '950.00');

-- The fake order now counts as a sale. Predict: 151 orders and 14 customers, one more of each than before.
SELECT count(DISTINCT order_ref) AS orders, count(DISTINCT customer_email) AS customers
  FROM staging.flat_sales;

-- DELETE ANOMALY: removing one fact destroys another.
-- Quetta General Store placed one order, two lines. First, what we know about this customer:
SELECT DISTINCT customer_name, customer_email, customer_city
  FROM staging.flat_sales
 WHERE customer_name = 'Quetta General Store';

-- The order is cancelled, so its lines are deleted. Predict: DELETE 2 rows.
DELETE FROM staging.flat_sales
 WHERE order_ref = (SELECT order_ref FROM staging.flat_sales
                     WHERE customer_name = 'Quetta General Store' LIMIT 1);

-- ... and the customer is gone too: their email and city were only stored on those order lines.
-- Predict: no rows. We lost a customer we still want to sell to.
SELECT DISTINCT customer_name, customer_email, customer_city
  FROM staging.flat_sales
 WHERE customer_name = 'Quetta General Store';
