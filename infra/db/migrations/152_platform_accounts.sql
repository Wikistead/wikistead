-- Migration 152: platform accounts. One row per person, whose subject `wacct_<id>` is the
-- `members.sub` in every workspace. No tenant_id or RLS. The table is empty unless an account
-- issuer is registered. Grants are per table and verb; `operator_ro` and PUBLIC
-- get nothing.

-- `sub` is generated from the id. `email_normalized` (trim, NFC, lower-case; no plus or dot
-- folding) is unique; the CHECK refuses obviously unnormalised values. `email_verified_at` is
-- NOT NULL, which prevents pre-account takeover.
CREATE TABLE IF NOT EXISTS accounts (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sub                TEXT NOT NULL GENERATED ALWAYS AS ('wacct_' || id::text) STORED,
  email              TEXT NOT NULL,                                   -- as typed; 254 is RFC 5321's limit
  email_normalized   TEXT NOT NULL,
  email_verified_at  TIMESTAMPTZ NOT NULL,
  display_name       TEXT,
  locale             TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  suspended_at       TIMESTAMPTZ,                                     -- suspension
  CONSTRAINT accounts_sub_key UNIQUE (sub),
  CONSTRAINT accounts_email_normalized_key UNIQUE (email_normalized),
  CONSTRAINT accounts_email_length CHECK (char_length(email) BETWEEN 3 AND 254),
  CONSTRAINT accounts_email_normalized_shape CHECK (
    email_normalized LIKE '%_@_%'
    AND email_normalized = lower(email_normalized COLLATE "C")
    AND email_normalized !~ '^[[:space:]]|[[:space:]]$'
  )
);
GRANT SELECT, INSERT ON TABLE accounts TO app;
-- UPDATE is column-scoped: id, subject and address never change through the runtime role.
GRANT UPDATE (display_name, locale, suspended_at) ON TABLE accounts TO app;

-- Kept off the account row. The CHECK refuses anything but the scrypt format.
CREATE TABLE IF NOT EXISTS account_passwords (
  account_id     UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  password_hash  TEXT NOT NULL CHECK (password_hash LIKE 's2$%'),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON TABLE account_passwords TO app;
GRANT UPDATE (password_hash, updated_at) ON TABLE account_passwords TO app;

-- Linked social sign-ins, keyed by the provider's stable subject. `email_at_link` is informational.
CREATE TABLE IF NOT EXISTS account_identities (
  provider          TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{0,31}$'),
  provider_subject  TEXT NOT NULL CHECK (char_length(provider_subject) BETWEEN 1 AND 255),
  account_id        UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email_at_link     TEXT,
  linked_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_subject)
);
CREATE INDEX IF NOT EXISTS account_identities_account_idx ON account_identities (account_id);
GRANT SELECT, INSERT, DELETE ON TABLE account_identities TO app;

-- Single-use mailed tokens, stored as SHA-256. A `verify_signup` token has no account yet and
-- carries the password hash in `pending`; `reset` and `unlock` always name an account.
CREATE TABLE IF NOT EXISTS account_tokens (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose           TEXT NOT NULL CHECK (purpose IN ('verify_signup', 'reset', 'unlock')),
  token_hash        TEXT NOT NULL,
  email_normalized  TEXT NOT NULL,
  account_id        UUID REFERENCES accounts(id) ON DELETE CASCADE,
  pending           JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ NOT NULL,
  consumed_at       TIMESTAMPTZ,
  CONSTRAINT account_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT account_tokens_account_by_purpose CHECK ((purpose = 'verify_signup') = (account_id IS NULL)),
  CONSTRAINT account_tokens_pending_by_purpose CHECK (pending IS NULL OR purpose = 'verify_signup'),
  CONSTRAINT account_tokens_email_normalized_shape CHECK (
    email_normalized = lower(email_normalized COLLATE "C")
    AND email_normalized !~ '^[[:space:]]|[[:space:]]$'
  )
);
CREATE INDEX IF NOT EXISTS account_tokens_expires_idx ON account_tokens (expires_at);
GRANT SELECT, INSERT, DELETE ON TABLE account_tokens TO app;
GRANT UPDATE (consumed_at) ON TABLE account_tokens TO app;

-- Append-only security log: the runtime role can only INSERT. No FK, since events may outlive or
-- precede an account. The IP is stored as a keyed hash.
CREATE TABLE IF NOT EXISTS account_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID,
  kind        TEXT NOT NULL CHECK (kind IN (
                'account.created', 'account.email_verified',
                'account.signin.succeeded', 'account.signin.failed',
                'account.locked', 'account.unlocked',
                'account.password_reset.requested', 'account.password_reset.completed', 'account.password_changed',
                'account.identity.linked', 'account.identity.unlinked',
                'account.suspended')),
  ip_hash     TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS account_events_account_idx ON account_events (account_id, at);
CREATE INDEX IF NOT EXISTS account_events_at_idx ON account_events (at);
GRANT INSERT ON TABLE account_events TO app;
