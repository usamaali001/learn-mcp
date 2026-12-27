-- 0010: an HNSW index on the policy passages (step 8, instruction 8).
--
-- HNSW is an APPROXIMATE index: a graph of neighbours that jumps towards the nearest vectors instead of comparing the
-- question with every one. It is much faster on a large table, and it can miss a passage that an exact search would find.
--
-- At today's size it isn't used, and that is right: the primary key starts with org_id, so Postgres reads
-- one company's few passages and compares them all exactly. `npm run search:plan` shows the plans. The index is
-- here so that the plan can change by itself when one company has many thousands of passages.
--
-- The index covers every company together, and the company filter is applied AFTER the index has collected
-- candidates. nearestPassages() therefore turns on hnsw.iterative_scan, or a small company could get too few results.
-- That is a matter of recall, not of isolation: row-level security still decides which rows can be returned.
--
-- vector_cosine_ops must match the <=> operator in the query, or the index can never be used.
CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);
