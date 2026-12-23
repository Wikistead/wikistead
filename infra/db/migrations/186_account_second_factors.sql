-- Migration 186: hosted account second factors and recovery codes. Platform tables like 152;
-- both cascade from `accounts`.

-- One row per authenticator. totp_last_counter prevents code replay. A factor does not count
-- until confirmed_at is set.
CREATE TABLE IF NOT EXISTS account_factors (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('totp', 'passkey')),
  label              TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 64),
  totp_secret_enc    TEXT,
  totp_last_counter  BIGINT,
  credential_id      TEXT,
  public_key_cose    TEXT,           -- not `public_key`: the tenant sweep treats `_key` as storage
  sign_count         BIGINT,
  transports         TEXT[],
  rp_id              TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at       TIMESTAMPTZ,
  last_used_at       TIMESTAMPTZ,
  CONSTRAINT account_factors_totp_shape CHECK (kind <> 'totp' OR (totp_secret_enc IS NOT NULL AND credential_id IS NULL)),
  CONSTRAINT account_factors_passkey_shape CHECK (kind <> 'passkey' OR (credential_id IS NOT NULL AND public_key_cose IS NOT NULL AND sign_count IS NOT NULL AND rp_id IS NOT NULL AND totp_secret_enc IS NULL)),
  CONSTRAINT account_factors_credential_key UNIQUE (credential_id)
);
CREATE INDEX IF NOT EXISTS account_factors_account_idx ON account_factors (account_id);
GRANT SELECT, INSERT, DELETE ON TABLE account_factors TO app;
GRANT UPDATE (confirmed_at, last_used_at, totp_last_counter, sign_count) ON TABLE account_factors TO app;

-- Only SHA-256 is stored (80 random bits). Spending is a conditional UPDATE, so two racing uses
-- cannot both succeed.
CREATE TABLE IF NOT EXISTS account_recovery_codes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash   BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at     TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS account_recovery_codes_account_idx ON account_recovery_codes (account_id);
CREATE INDEX IF NOT EXISTS account_recovery_codes_hash_idx ON account_recovery_codes (code_hash);
GRANT SELECT, INSERT ON TABLE account_recovery_codes TO app;
GRANT UPDATE (used_at, revoked_at) ON TABLE account_recovery_codes TO app;

-- Add the factor events to the security log.
ALTER TABLE account_events DROP CONSTRAINT IF EXISTS account_events_kind_check;
ALTER TABLE account_events ADD CONSTRAINT account_events_kind_check CHECK (kind IN (
  'account.created', 'account.email_verified',
  'account.signin.succeeded', 'account.signin.failed',
  'account.locked', 'account.unlocked',
  'account.password_reset.requested', 'account.password_reset.completed', 'account.password_changed',
  'account.identity.linked', 'account.identity.unlinked',
  'account.suspended',
  'account.factor.enrolled', 'account.factor.removed',
  'account.recovery_codes.minted', 'account.recovery_code.used',
  'account.signin.factor_failed'));
