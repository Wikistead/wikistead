-- Optional share-link password, checked after the FGA check when exchanging the link for a token.
-- Stored as a salted scrypt hash. Set only at issuance.
ALTER TABLE share_links ADD COLUMN password_hash TEXT;
