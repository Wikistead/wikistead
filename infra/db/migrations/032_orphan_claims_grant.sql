-- Grants the app role on orphan_claims for databases that applied an earlier 031 without it.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orphan_claims TO app;
