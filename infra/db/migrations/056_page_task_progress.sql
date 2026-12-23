-- Counts of :::todo checkboxes in the published content, for the sidebar progress ring, so the
-- tree query need not parse published_md. Recomputed on every publish and task toggle.
-- task_total = 0 shows no ring.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS task_done  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS task_total INTEGER NOT NULL DEFAULT 0;
