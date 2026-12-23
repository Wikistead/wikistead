-- A space's home page points at a regular page. The composite FK stays within the tenant, since
-- FK checks bypass RLS. Deleting the page clears the pointer instead of cascading.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS home_page_id TEXT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'spaces_home_page_fk'
  ) THEN
    ALTER TABLE spaces ADD CONSTRAINT spaces_home_page_fk
      FOREIGN KEY (tenant_id, home_page_id) REFERENCES pages (tenant_id, id)
      ON DELETE SET NULL (home_page_id);
  END IF;
END $$;
