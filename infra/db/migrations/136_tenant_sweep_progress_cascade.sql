-- Migration 136: progress rows are deleted with their manifest. The two share one lifecycle, and
-- without CASCADE callers had to delete them in order.
ALTER TABLE tenant_sweep_progress DROP CONSTRAINT IF EXISTS tenant_sweep_progress_manifest_id_fkey;
ALTER TABLE tenant_sweep_progress ADD CONSTRAINT tenant_sweep_progress_manifest_id_fkey
  FOREIGN KEY (manifest_id) REFERENCES tenant_sweep_manifests(id) ON DELETE CASCADE;
