-- Nested pages. The composite FK blocks cross-tenant parents (FK checks bypass RLS).
-- The application cleans up FGA grants and search entries of descendants before the cascade.
ALTER TABLE pages
  ADD CONSTRAINT pages_parent_fk
  FOREIGN KEY (tenant_id, parent_id) REFERENCES pages(tenant_id, id) ON DELETE CASCADE;

-- Sibling order. A move updates one row to a value between its new neighbours, so concurrent
-- moves do not corrupt the order. Repeated midpoints eventually exhaust float precision.
ALTER TABLE pages ADD COLUMN position DOUBLE PRECISION NOT NULL DEFAULT 0;
CREATE INDEX pages_sibling_order_idx ON pages (tenant_id, space_id, parent_id, position);
