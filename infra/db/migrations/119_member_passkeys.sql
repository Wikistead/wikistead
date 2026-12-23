-- Migration 119: passkeys, the detail table beside TOTP. Nothing stored here is secret.
CREATE TABLE IF NOT EXISTS member_passkeys (
  factor_id   TEXT PRIMARY KEY REFERENCES member_factors(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  -- The authenticator's credential id, base64url. Unique per tenant so one key cannot have two
  -- rows with diverging sign counters.
  credential_id TEXT NOT NULL,
  public_key    TEXT NOT NULL,           -- base64url COSE key
  -- Monotonic counter, often always 0. A decrease indicates a cloned authenticator.
  sign_count    BIGINT NOT NULL DEFAULT 0,
  -- 'usb', 'nfc', 'ble', 'internal', 'hybrid': hints for the browser prompt and the list label.
  transports    TEXT[] NOT NULL DEFAULT '{}',
  -- The RP ID the credential was created under. A custom-domain move invalidates credentials, and
  -- this column tells which ones still work.
  rp_id         TEXT NOT NULL,
  UNIQUE (tenant_id, credential_id)
);

ALTER TABLE member_passkeys ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_passkeys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_passkeys;
CREATE POLICY tenant_isolation ON member_passkeys
  USING (tenant_id = current_setting('app.tenant_id', TRUE))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_passkeys TO app;

-- Assertion lookup by credential id, before anyone is identified.
CREATE INDEX IF NOT EXISTS idx_member_passkeys_credential
  ON member_passkeys (tenant_id, credential_id);
