// Catalogue of the environment variables a deployment can set, checked against the code.
//
// Many knobs (rate limits, lockout windows, token TTLs, the import threshold) are only read in source,
// so the reference is generated from a scan. The generator fails when:
//
//   * the code reads a variable with no row here
//   * a row here names a variable the code no longer reads
//   * `.env.example` has a key with no row here
//
// The scan finds `process.env.NAME`, `process.env['NAME']`, and `env.NAME` on a passed-in environment
// (as in `openfga-guard.ts`). Reads through a computed key (`process.env[KEY_ENV]`) are invisible to it.
// Those rows carry `indirect`, and the name must still appear as a quoted string in the scanned tree.
// Comments are stripped before scanning so prose cannot register a variable.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

/** Roots to walk, and what to skip inside them. */
export const ENV_SCAN = {
  // `infra` holds the seed and the OpenFGA bootstrap, which read developer configuration.
  roots: ['apps', 'packages', 'infra'],
  skipDirs: ['node_modules', 'dist', '.turbo', '__tests__'],
  // Repository-relative directories the scan leaves out.
  skipPaths: [],
  // Test files set variables to exercise behaviour. They are not deployment configuration.
  skipFile: (name) => /\.test\.[cm]?tsx?$/.test(name),
  fileExts: ['.ts', '.tsx', '.mts', '.mjs'],
  // `import.meta.env.DEV` and friends are Vite build-time properties. VITE_* variables are
  // configuration and stay.
  ignoreNames: ['DEV', 'PROD', 'MODE', 'SSR', 'BASE_URL'],
}

/**
 * Every variable, with its group, its default when unset, and one sentence.
 *
 * `internal: <reason>` marks a variable an operator must not set. It is still listed, in its own
 * section. `indirect: true` marks a read the scan cannot see. `where` names files the name
 * must keep appearing in when the reader is outside the scanned tree (compose, proxy config, a
 * third-party SDK). `unread: <reason>` marks a `.env.example` key that no code reads.
 */
export const ENV_DOCS = {
  // ── Runtime ───────────────────────────────────────────────────────────────────────────────────
  NODE_ENV: {
    group: 'Runtime',
    default: 'development',
    what: 'Set to `production` in any real deployment. It is not cosmetic: below production the API accepts the literal bearer `dev-token`, and the session cookie is not marked `secure`.',
  },
  SERVER_PORT: { group: 'Runtime', default: '4000', what: 'Port the API server listens on.' },
  COLLAB_PORT: { group: 'Runtime', default: '4100', what: 'Port the collaboration (WebSocket) server listens on.' },
  PORT: { group: 'Runtime', default: '4100', what: 'Port for the optional operator console process (`operator:console`). Set it when the console and the collaboration server run on one host, since both default to 4100.' },
  WEB_PORT: { group: 'Runtime', default: '5173', what: 'Port the web dev server listens on. Build output is static, so this affects development only.' },
  // The cap counts rooms. Besides Excalidraw modals, co-editing opens rooms automatically.
  TENANT_MAX_OPEN_DOCS: {
    group: 'Runtime',
    default: 'unset (no limit)',
    what: 'Maximum collaboration rooms one workspace may hold open in a single collab-server process. A page and each temporary room on it (an Excalidraw dialog, a shared drawing) count separately. Protects the server\'s memory; it is not a plan limit. Read by the collab server (enforcement) and the API server (GET /billing/usage).',
  },
  // A separate cap for anonymous/guest share-link rooms, so one abused edit link cannot use up the
  // tenant's whole budget. Independent of TENANT_MAX_OPEN_DOCS. Only the collab process reads it, so
  // GET /billing/usage does not reflect it.
  TENANT_GUEST_MAX_OPEN_DOCS: {
    group: 'Runtime',
    default: 'unset (no guest sub-cap)',
    what: 'Maximum rooms that one guest connection may have opened and still hold in a collab-server process. A room stops counting when the guest who opened it disconnects, even if others keep it open. Only takes effect below TENANT_MAX_OPEN_DOCS; the server warns at boot otherwise.',
  },
  // Collab process only: how often an open connection's access is re-checked.
  COLLAB_REAUTH_INTERVAL_MS: {
    group: 'Runtime',
    default: '45000',
    what: 'How often (milliseconds, ±25% jitter) the collab server re-checks the permissions of every open editing connection. A connection that lost access is closed; one that lost edit access becomes read-only. If the permission store is unreachable, connections are kept until the next pass. Accepts 200 to 600000; other values fall back to the default with a warning.',
  },
  // ── Observability ─────────────────────────────────────────────────────────────────────────────
  METRICS_TOKEN: {
    group: 'Observability',
    default: '(unset — metrics off)',
    what: 'Bearer token a Prometheus scrape presents to `GET /metrics`. Unset, the route does not exist and its listener is not started; the server says so at boot. Set it to any long random string and give the same value to your scrape config (`bearer_token`).',
  },
  METRICS_PORT: {
    group: 'Observability',
    default: '9464',
    what: 'Port the metrics listener binds. It is a separate listener from the API (`SERVER_PORT`) so the ingress never publishes it; scrape it from inside the cluster or network.',
  },
  OTEL_EXPORTER_OTLP_ENDPOINT: {
    group: 'Observability',
    default: 'unset (tracing is off)',
    what: 'OTLP/HTTP collector the API server exports OpenTelemetry traces to (Jaeger, Tempo, a vendor\'s OTLP ingest). Unset, no SDK is loaded and no span is recorded; the boot log says so. Spans carry route templates, never tenant, user or page identifiers.',
  },
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: {
    group: 'Observability',
    default: 'unset (OTEL_EXPORTER_OTLP_ENDPOINT + /v1/traces)',
    what: 'The traces URL verbatim, when the collector does not follow the OTLP path convention. Per the OpenTelemetry exporter specification it takes precedence over the general endpoint; it does not turn tracing on by itself.',
  },
  OTEL_SERVICE_NAME: {
    group: 'Observability',
    default: 'unset (the product name, lower-cased, plus `-server`)',
    what: 'The `service.name` resource attribute on exported traces. Set it when several deployments share one collector; unset, the server names itself after the product.',
  },
  SENTRY_DSN: {
    group: 'Observability',
    default: 'unset (error reporting is off)',
    what: 'Sentry DSN for error reports from every process (API, collab, operator console, migration runner, scheduled jobs). Unset, the SDK is not loaded. When set, only errors are sent (no traces), with request bodies, cookies, headers, query strings, email and IP addresses and page content removed; the workspace is an opaque id tag.',
  },
  SENTRY_ENVIRONMENT: {
    group: 'Observability',
    default: 'unset',
    what: 'The environment name attached to reported errors (for example `production` or `staging`). Only read when `SENTRY_DSN` is set.',
  },
  GIT_SHA: {
    group: 'Observability',
    default: 'unset',
    what: 'The build\'s commit id, used as the release name on reported errors so they can be matched to a build. Only read when `SENTRY_DSN` is set.',
  },
  WKS_BRAND_NAME: { group: 'Runtime', default: 'Wikistead', what: 'Product name shown in the interface and in outgoing mail, for a rebranded deployment.' },
  WKS_PUBLIC_BASE_URL: {
    group: 'Runtime',
    default: 'unset (mail that needs a link is dropped)',
    // This is the parent zone. The workspace slug is prefixed onto it, so setting the app
    // origin would produce `<slug>.app.example.com`, outside the wildcard and the certificate.
    // Reset and invite links are built from this, never from the request's Host header, so a spoofed
    // Host cannot redirect them. Used after a verified custom domain and WKS_TENANT_URL_TEMPLATE.
    what:
      'Parent zone for workspace addresses in mail, password resets and invitations, which have no trustworthy Host header. ' +
      'The workspace slug is prefixed: `https://example.com` produces `https://<slug>.example.com`. ' +
      'A verified custom domain or WKS_TENANT_URL_TEMPLATE takes precedence. ' +
      'Unset, messages that need a link are dropped and logged. ' +
      'In single-workspace mode (WKS_SINGLE_TENANT), set it to the site\'s own address; it is used as written.',
  },
  WKS_SINGLE_TENANT: {
    group: 'Runtime',
    default: 'off (each host\'s first label names a workspace)',
    // Only the resolver (tenant.ts) acts on it. The self-host compose profile and the Helm chart enable it.
    what:
      'Single-workspace mode for self-hosting: every request belongs to one workspace whatever its host, so no wildcard DNS is needed, and WKS_PUBLIC_BASE_URL is used as written. ' +
      'While the workspace is empty, the server prints a one-time setup token and `/setup` creates the first administrator. ' +
      'Off (the default), the host\'s first label or a verified custom domain names the workspace. ' +
      'The server refuses to start with WKS_TENANT_URL_TEMPLATE also set.',
  },
  WKS_SINGLE_TENANT_SLUG: {
    group: 'Runtime',
    default: '`default`',
    what: 'Internal name of the workspace in single-workspace mode; it never appears in an address. Set it only to adopt an existing workspace. Lowercase letters, digits and hyphens, at most 63 characters. Ignored unless WKS_SINGLE_TENANT is on.',
  },
  WKS_TENANT_URL_TEMPLATE: {
    group: 'Runtime',
    default: 'unset (addresses fall back to WKS_PUBLIC_BASE_URL)',
    // Read through a constant (`process.env[TENANT_URL_TEMPLATE_ENV]`), so the scan sees it only as a
    // string literal. email/base-url.ts uses the same template to address mail, resets, and invitations.
    indirect: true,
    what: 'Shape of a workspace address, with `{slug}` as the whole first label of the host, e.g. `https://{slug}.example.com`. Also used for links in mail, after a verified custom domain and before WKS_PUBLIC_BASE_URL. It only shapes addresses: workspaces are still created by the operator. Not needed to serve one workspace on one host.',
  },
  TRUST_PROXY: {
    group: 'Runtime',
    default: 'unset (trust no proxy)',
    what:
      'Which reverse proxies to believe for the client address (X-Forwarded-For) and protocol (X-Forwarded-Proto). ' +
      'Unset or `false` trusts none, so per-IP rate limits cannot be bypassed with a forged header. ' +
      'Behind a proxy, name it: `loopback,uniquelocal`, a list of addresses or CIDR ranges, or a hop count; otherwise every client shares the proxy\'s address. ' +
      '`true` trusts every hop; use it only in development. ' +
      'An unreadable value stops the server at boot.',
  },
  IMPORT_MAX_ARCHIVE_BYTES: {
    group: 'Runtime',
    default: '209715200 (200 MiB)',
    what: 'Largest zip an import accepts, in bytes. Enforced by the signed upload and checked again on confirmation. The worker holds the archive in memory and inflates up to the same amount again, so allow about three times this figure of memory.',
  },
  IMPORT_UPLOAD_ISSUE_MAX: {
    group: 'Runtime',
    default: '20',
    what: 'How many import upload destinations one member can be issued per hour. Each issued destination lets the holder park up to the archive limit in object storage until the upload is confirmed or swept, so this bounds how much a single member can cost.',
  },
  PUBLIC_SHELL_INDEX: {
    group: 'Runtime',
    default: 'unset (the public HTML shell is off)',
    what: "Path to the built web `index.html` the server injects public page metadata into. Unset means crawlers and link previews get the SPA's empty shell, so any deployment that publishes pages wants it set.",
  },
  SITE_HOST: {
    group: 'Runtime',
    default: 'dev.localhost',
    indirect: true,
    where: ['docker-compose.yml', 'deploy/caddy/Caddyfile'],
    what: 'The one public host the self-host compose profile answers on. Read by compose and by the Caddy configuration rather than by the application, which learns its host from each request.',
  },

  // ── Database ──────────────────────────────────────────────────────────────────────────────────
  DATABASE_URL: {
    group: 'Database',
    default: 'unset (required)',
    what: 'Postgres connection string for the restricted runtime role (no superuser, no BYPASSRLS). This is the credential the API and the collaboration server run every request under.',
  },
  DATABASE_ADMIN_URL: {
    group: 'Database',
    default: 'unset (required by the commands that need it)',
    what: 'Privileged connection string (a superuser, or a role with BYPASSRLS and CREATEROLE) for the migration runner and the operator commands. It never falls back to DATABASE_URL. Keep it out of processes that do not need it: row-level security is what confines the runtime role to one workspace.',
  },
  MIGRATIONS_DIR: {
    group: 'Database',
    default: 'the SQL shipped beside the app (`/app/migrations` in the image), else the checkout',
    what: 'Where the migration runner reads its SQL. Set it only when the schema lives somewhere the runner would not look — a chart mounting the files, or a run against a copy. The published image carries the migrations, so a normal deployment leaves this unset.',
  },

  // ── Cache and queues ──────────────────────────────────────────────────────────────────────────
  VALKEY_URL: {
    group: 'Cache and queues',
    default: 'redis://localhost:6379',
    what: 'Valkey/Redis connection string. Collaboration uses it to fan out between server instances, and rate limits count in it, so all instances must share one.',
  },

  // ── Authorization ─────────────────────────────────────────────────────────────────────────────
  OPENFGA_API_URL: { group: 'Authorization', default: 'http://localhost:8080', what: 'OpenFGA endpoint. Every permission decision in the product is asked here.' },
  OPENFGA_STORE_ID: {
    group: 'Authorization',
    default: 'unset (found by name, or created on first boot)',
    what: 'OpenFGA store for this deployment. Unset, the API server finds the store named `wikistead` or creates it on first boot. Set, no lookup happens and a wrong id stops the boot. The collab server only looks the store up (never creates one), so start the API server first or set this on both.',
  },
  OPENFGA_MODEL_ID: {
    group: 'Authorization',
    default: 'unset (reconciled to the image\'s model.fga on every boot)',
    what: 'Records the model you expect. The API server always brings the model up to the DSL in the running image and reports at boot if that differs from this id. The collab server uses this id when set, and the store\'s newest model otherwise.',
  },
  OPENFGA_DATASTORE_ENGINE: {
    group: 'Authorization',
    default: 'memory',
    what: 'What the OpenFGA service stores tuples in, declared to the API so it can refuse to start on `memory` under production — in-memory tuples vanish on restart, and every permission in the deployment with them.',
  },
  OPENFGA_DATASTORE_URI: {
    group: 'Authorization',
    default: 'unset (the migration runner leaves OpenFGA\'s role alone)',
    what: 'Postgres URI the OpenFGA service connects with. The migration runner uses it to create or verify OpenFGA\'s own login-only role (owner of the `openfga` database) and refuses a URI that connects as the admin or runtime role. The application never reads it.',
  },
  WIKISTEAD_SKIP_FGA_MODEL_GUARD: {
    group: 'Authorization',
    internal: 'Test harnesses set this to bring a server up against a store whose model is deliberately mismatched. A deployment that sets it turns off the check that its authorization model is the one it thinks it is.',
  },
  WIKISTEAD_SKIP_MIGRATION_GUARD: {
    group: 'Database',
    internal: 'Starts the server even when migrations the image ships are missing from the database, for diagnosis only: requests that touch the missing schema fail. Accepts true/1/yes/on; anything else is off.',
  },
  WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD: {
    group: 'Database',
    internal: 'Starts the server even when OIDC_SECRET_ENC_KEY can decrypt none of the secrets stored in the database, for when the previous key is lost: those secrets stop working until they are entered again. Accepts true/1/yes/on; anything else is off.',
  },
  WIKISTEAD_ALLOW_PROMOTION: {
    group: 'Database',
    internal: 'Overrides `pnpm tenant:promote`\'s refusal (the migration runner does not reach `ns_*` schemas, so a promoted tenant stops receiving schema changes the moment it is promoted). Set it only after understanding that gap and accepting ownership of the resulting drift by hand.',
  },

  // ── Search ────────────────────────────────────────────────────────────────────────────────────
  MEILI_HOST: { group: 'Search', default: 'http://localhost:7700', what: 'Meilisearch endpoint.' },
  MEILI_MASTER_KEY: {
    group: 'Search',
    default: 'unset',
    what: 'Meilisearch master key. Production refuses to start on the development value shipped in the compose and env files, so generate one.',
  },
  SEARCH_CURSOR_SECRET: {
    group: 'Search',
    default: 'falls back to GUEST_TOKEN_SECRET',
    what: 'Signs search pagination cursors so a cursor cannot be edited into a query the caller was not authorized for.',
  },
  EMBEDDINGS_URL: {
    group: 'Search',
    default: 'unset (related pages by meaning, topics and hybrid search are off)',
    what: 'OpenAI-compatible embeddings endpoint (`/v1/embeddings`) that computes one vector per published page, e.g. the bundled text-embeddings-inference service or Ollama. Published page text is sent to it. Text search does not depend on it.',
  },
  EMBEDDINGS_MODEL: {
    group: 'Search',
    default: 'intfloat/multilingual-e5-small',
    what: 'Model name sent to the embeddings endpoint and stored beside every vector; changing it re-embeds each page on its next reindex. The model must accept the e5 `passage:` / `query:` prefixes.',
  },
  EMBEDDINGS_DIMENSIONS: {
    group: 'Search',
    default: '384',
    what: 'Length of the vectors the model returns. It is fixed in the search index, so changing it needs a fresh index (an empty MEILI_DB_PATH and a reindex).',
  },
  EMBEDDINGS_API_KEY: {
    group: 'Search',
    default: 'unset (no Authorization header)',
    what: 'Bearer token for an embeddings endpoint that needs one. The bundled service does not.',
  },

  // ── Object storage ────────────────────────────────────────────────────────────────────────────
  S3_ENDPOINT: { group: 'Object storage', default: 'the AWS default for the region', what: 'S3-compatible endpoint the server itself talks to (MinIO, SeaweedFS, R2, S3).' },
  S3_PUBLIC_ENDPOINT: {
    group: 'Object storage',
    default: 'same as S3_ENDPOINT',
    what: 'The address the browser reaches the store at, when it differs from the one the server uses. A presigned URL\'s signature covers the Host header, so a URL signed for an internal name is refused the moment a browser opens it under a public one.',
  },
  S3_REGION: { group: 'Object storage', default: 'us-east-1', what: 'Region used when signing. S3-compatible gateways usually ignore it but still expect it to match the signature.' },
  S3_BUCKET: { group: 'Object storage', default: 'unset (required)', what: 'Bucket that holds attachments, icons and import archives.' },
  ERASURE_JOURNAL_BUCKET: { group: 'Object storage', default: 'unset (the data bucket)', what: 'Bucket for the account-erasure journal, on the same endpoint and with the same credentials as S3_BUCKET; created on first write. Unset keeps the journal under a prefix of the data bucket. Entries written earlier in the old place are still read, withdrawn and pruned.' },
  ERASURE_JOURNAL_PREFIX: { group: 'Object storage', default: 'erasure-journal/', what: 'Key prefix of the account-erasure journal inside its bucket. Entries written under the default prefix of the data bucket before a change are still read, withdrawn and pruned.' },
  S3_ACCESS_KEY: { group: 'Object storage', default: 'unset (required)', what: 'Access key id for the bucket.' },
  S3_SECRET_KEY: { group: 'Object storage', default: 'unset (required)', what: 'Secret key for the bucket.' },
  S3_FORCE_PATH_STYLE: {
    group: 'Object storage',
    default: 'false',
    what: 'Set to `true` (accepts true/1/yes/on) for gateways that serve `host/bucket/key` rather than `bucket.host/key` — MinIO and SeaweedFS both want it.',
  },
  AWS_REQUEST_CHECKSUM_CALCULATION: {
    group: 'Object storage',
    default: 'the SDK default (`WHEN_SUPPORTED`)',
    indirect: true,
    where: ['.env.example', 'charts/wikistead/templates/config.yaml'],
    what: 'Read by the AWS SDK, not by this product. Set it to `WHEN_REQUIRED` so a browser presigned PUT (which sends no checksum header) is accepted by S3-compatible gateways.',
  },
  AWS_RESPONSE_CHECKSUM_VALIDATION: {
    group: 'Object storage',
    default: 'the SDK default',
    indirect: true,
    where: ['.env.example', 'charts/wikistead/templates/config.yaml'],
    what: 'The reading half of the setting above; `WHEN_REQUIRED` for the same gateways.',
  },

  // ── Email ─────────────────────────────────────────────────────────────────────────────────────
  SMTP_HOST: { group: 'Email', default: 'unset (email is off)', what: 'SMTP host. With it unset the product never sends mail — invitations are copy-a-link instead, which is a workable self-host mode rather than a broken one.' },
  SMTP_PORT: { group: 'Email', default: '587', what: 'SMTP port.' },
  INVITE_MAIL_TENANT_MAX: { group: 'Email', default: '100', what: 'Invitations that send an email, per workspace per hour (create and resend). Past it the request is refused with 429 before anything is written. Issuing a new link for a pending invitation without sending mail is not counted.' },
  INVITE_MAIL_ACTOR_MAX: { group: 'Email', default: '30', what: 'The same budget per administrator per hour, so one account cannot spend the whole workspace budget.' },
  SMTP_SECURE: { group: 'Email', default: 'false', what: 'Set to `true` (accepts true/1/yes/on) for implicit TLS (port 465). STARTTLS on 587 is the off case.' },
  SMTP_USER: { group: 'Email', default: 'unset (no authentication)', what: 'SMTP username.' },
  SMTP_PASS: { group: 'Email', default: 'unset (no authentication)', what: 'SMTP password.' },
  EMAIL_FROM: { group: 'Email', default: '`<product name> <noreply@wikistead.local>`', what: 'From address on outgoing mail. Set it to a domain you actually control, or your mail will be filed as spam.' },
  EMAIL_OUTBOX_POLL_MS: { group: 'Email', default: '5000', what: 'How often the mail drain looks for queued messages.' },
  EMAIL_FOLD_WINDOW_S: { group: 'Email', default: '30', what: 'Hold window for immediate notifications: mentions arriving inside it fold into one message instead of a burst.' },
  EMAIL_DIGEST_HOUR: { group: 'Email', default: '8', what: 'Hour of day the daily digest is sent, in EMAIL_DIGEST_TZ.' },
  EMAIL_DIGEST_TZ: { group: 'Email', default: 'UTC', what: 'Time zone the digest hour is interpreted in.' },
  UNSUB_TOKEN_TTL_S: { group: 'Email', default: '2592000 (30 days)', what: 'How long an unsubscribe link in a notification email keeps working.' },
  // NIST SP 800-63B-4 §4.6: the contact every security notice names for "this was not me".
  SECURITY_CONTACT: {
    group: 'Email',
    default: 'unset (the mails say to contact a workspace administrator)',
    what: 'Where a member reports a security event they did not cause: an email address or an `https://` URL, printed in every security notice mail (password, two-factor, sign-in method or email changes, account deletion). Unset, those mails point to a workspace administrator. Any other value stops the server at boot.',
  },

  // ── Sign-in ───────────────────────────────────────────────────────────────────────────────────
  OIDC_SECRET_ENC_KEY: {
    group: 'Sign-in',
    default: 'unset (required)',
    indirect: true,
    what: 'Base64 AES-256 key that encrypts tenant OIDC client secrets at rest. The server refuses to start without it rather than storing those secrets in plaintext, and refuses to start on the development key shipped in the compose and env files.',
  },
  OIDC_CLIENT_ID: {
    group: 'Sign-in',
    default: 'unset',
    what: "Client id the development seed writes into the dev workspace's OIDC connection. Production workspaces register their own in the admin console, so this is a seeding convenience rather than a deployment setting.",
  },
  OIDC_CLIENT_SECRET: {
    group: 'Sign-in',
    default: 'unset (a public client)',
    what: 'Client secret for the seeded development connection. It is encrypted with OIDC_SECRET_ENC_KEY before it reaches the database, exactly as a secret entered in the console would be.',
  },
  OIDC_REDIRECT_URI: {
    group: 'Sign-in',
    default: 'unset',
    what: 'Redirect URI for the seeded development connection. It has to match what the identity provider has registered, including port.',
  },
  OIDC_ALLOW_PRIVATE_ISSUER: {
    group: 'Sign-in',
    default: 'off',
    what: 'Set to `true` (or 1/yes/on) to let a workspace reach an identity provider on a private network address (OIDC discovery, keys and token, or a SAML metadata URL). Off by default because it allows server-side requests to internal hosts. With it off, a private SAML IdP can still be set up by pasting its metadata XML.',
  },
  LOGIN_METHODS: {
    group: 'Sign-in',
    default: 'unset (every method permitted)',
    what: 'Comma-separated ceiling of sign-in methods this deployment allows (`tenant-oidc`, `platform-oidc`, `saml`). Workspaces choose within it; a value naming no valid method fails at boot rather than 404-ing every login.',
  },
  PLATFORM_OIDC_ISSUER: { group: 'Sign-in', default: 'unset (platform sign-in is off)', what: 'Issuer for the deployment-wide identity provider, used when a workspace has not registered its own.' },
  PLATFORM_OIDC_CLIENT_ID: { group: 'Sign-in', default: 'unset', what: 'Client id at the platform issuer.' },
  PLATFORM_OIDC_CLIENT_SECRET: { group: 'Sign-in', default: 'unset (public client)', what: 'Client secret at the platform issuer, when it issues one.' },
  PLATFORM_OIDC_REDIRECT_URI: { group: 'Sign-in', default: 'unset', what: 'Redirect URI registered with the platform issuer. It must match exactly, including scheme and port.' },
  PLATFORM_OIDC_SCOPES: { group: 'Sign-in', default: 'openid email profile', what: 'Scopes requested from the platform issuer.' },
  PLATFORM_OIDC_GROUPS_CLAIM: { group: 'Sign-in', default: 'groups', what: 'Claim carrying group membership, for deployments whose provider names it something else.' },
  PLATFORM_OIDC_TRUST_EMAIL: { group: 'Sign-in', default: 'off', what: 'Treat every email the platform issuer releases as verified. Off, an invitation is accepted through the platform connection only when the ID token has `email_verified: true`. Turn it on only if the issuer releases verified addresses only.' },
  // Cosmetic only. Unset keeps the default wording on the button and in admin settings.
  PLATFORM_OIDC_LABEL: { group: 'Sign-in', default: 'unset (fixed wording)', what: 'A proper noun naming the platform identity provider (for example "Wikistead"). Set, the sign-in screen\'s platform button reads "Continue with <name>" and the admin sign-in-methods row wears the same name, instead of the generic platform wording.' },
  PLATFORM_OIDC_SUBJECT_NAMESPACE: { group: 'Sign-in', default: 'unset (no exception)', what: 'Set to `wacct_` only when the platform issuer is the Wikistead account issuer: then, and only through the platform connection, a subject of the form `wacct_<uuid>` is accepted. Every other sign-in route refuses that prefix whatever this says. Any other value fails at boot.' },
  PASSWORD_BREACH_CHECK: { group: 'Sign-in', default: 'off (self-host); on in a hosted deployment', what: '`on` or `off`: check new passwords against the Pwned Passwords range API. Only the first five characters of the SHA-1 hash leave the server. If the check cannot complete, the password is accepted and a warning is logged. A local check for common password shapes always runs.' },
  // The password sign-in has no per-address lockout. These five tune its throttle (apps/server/src/auth/signin-throttle.ts).
  LOCAL_LOGIN_PAIR_FREE: { group: 'Sign-in', default: '5', what: 'Failed password sign-ins one source address may make for one email address before it has to wait. Each further failure doubles the wait. Only that source is held up for that address; the owner signing in from anywhere else is not.' },
  LOCAL_LOGIN_IP_FREE: { group: 'Sign-in', default: '30', what: 'Failed password sign-ins one source address may make across all email addresses before it has to wait (the doubling wait again). This is what bounds trying one password against many accounts.' },
  LOCAL_LOGIN_BASE_DELAY_S: { group: 'Sign-in', default: '30', what: 'The first wait, in seconds, once a source has used its free failures. Each further failure doubles it.' },
  LOCAL_LOGIN_MAX_DELAY_S: { group: 'Sign-in', default: '3600', what: 'The longest wait, in seconds, the doubling reaches.' },
  LOCAL_LOGIN_ACCOUNT_MAX: { group: 'Sign-in', default: '100', what: 'Consecutive failed password sign-ins for one email address, from all sources, after which only a source that signed in to it before may try, until a successful sign-in or a password reset. NIST SP 800-63B-4 allows at most 100.' },
  LOCAL_LOGIN_WINDOW_S: { group: 'Sign-in', default: '900', what: 'Window over which failed attempts are counted at the password entry points: invitation acceptance, using a reset link, the second-factor step and factor enrolment.' },
  LOCAL_LOGIN_ID_MAX: { group: 'Sign-in', default: '5', what: 'Failed second-factor attempts (and factor enrolments) per person inside the window before that step waits. Only reachable after the password was right, so nobody else can use it to hold an account up.' },
  LOCAL_LOGIN_IP_MAX: { group: 'Sign-in', default: '30', what: 'Failed attempts per source address inside the window at the password entry points (invitation acceptance, reset links, the second-factor step).' },
  LOCAL_LOGIN_LOCK_S: { group: 'Sign-in', default: '1800', what: 'The retry time the second-factor step and factor enrolment announce once their limit is reached.' },
  LOCAL_RESET_ADDR_MAX: { group: 'Sign-in', default: '3', what: 'Password-reset requests accepted per address per window.' },

  // ── Second factors ────────────────────────────────────────────────────────────────────────────
  FACTOR_VERIFY_WINDOW_S: { group: 'Second factors', default: '900', what: 'Window over which failed second-factor attempts are counted.' },
  FACTOR_VERIFY_MAX: { group: 'Second factors', default: '5', what: 'Failed second-factor attempts inside the window before verification locks.' },
  FACTOR_VERIFY_LOCK_S: { group: 'Second factors', default: '1800', what: 'How long that lock lasts.' },
  MAX_FACTORS_PER_MEMBER: { group: 'Second factors', default: '10', what: 'How many factors one member may register. It bounds the enrolment surface rather than expressing a security policy.' },
  SECOND_FACTOR_RECOVERY: {
    group: 'Second factors',
    default: 'on',
    what: 'Set to `off` to stop issuing recovery codes. Off means a member who loses every factor needs an administrator, which is the trade a deployment makes deliberately.',
  },

  // ── Guests and sharing ────────────────────────────────────────────────────────────────────────
  GUEST_TOKEN_SECRET: {
    group: 'Guests and sharing',
    default: 'unset (required)',
    what: 'Signs the short-lived tokens anonymous share-link visitors carry. Production refuses to start on the development value shipped in the compose and env files.',
  },
  PLACEHOLDER_CURSOR_SECRET: {
    group: 'Guests and sharing',
    default: 'falls back to GUEST_TOKEN_SECRET; refuses to mint a cursor (resume fails) if neither is set',
    what: 'Encrypts (AES-256-GCM, not merely signs) the page tree\'s placeholder-walk continuation cursor, so its contents are unreadable without the key and a resumed walk cannot be redirected to a different reader, tenant, space or branch than the one it was minted for.',
  },
  SPACE_CURSOR_SECRET: {
    group: 'Guests and sharing',
    default: 'falls back to GUEST_TOKEN_SECRET; refuses to mint a cursor (page listing fails) if neither is set',
    what: 'Encrypts (AES-256-GCM, not merely hashes) the space list\'s keyset-pagination tiebreaker id, so a caller who already knows a candidate space id cannot confirm it still exists in this tenant by matching a keyless public hash against the cursor.',
  },
  GUEST_TOKEN_TTL_SECONDS: {
    group: 'Guests and sharing',
    default: '300',
    what: 'Lifetime of a guest token. Keep it short: a revoked link disconnects the guests it can reach at once, and this is how long access lasts for any it cannot. Never longer than the link\'s remaining life.',
  },
  EXCHANGE_RL_IP_MAX: { group: 'Guests and sharing', default: '120', what: 'Share-link token exchanges accepted per source address per minute.' },
  SIMILAR_RL_IP_MAX: { group: 'Guests and sharing', default: '60', what: 'Similar-page lookups accepted per source address per minute from share-link guests and from anonymous public readers (each counted separately). Members are not limited. A non-positive or non-numeric value turns the limit off.' },
  EXCHANGE_RL_LINK_MAX: { group: 'Guests and sharing', default: '600', what: 'Token exchanges accepted per share link per minute, over all its visitors together. Opening or reloading the link counts once.' },
  REFRESH_RL_IP_MAX: { group: 'Guests and sharing', default: '120', what: 'Token renewals accepted per source address per minute. A renewal is cheaper than an exchange and a guest makes many over one visit, so this sits well above the exchange limit.' },
  REFRESH_RL_LINK_MAX: { group: 'Guests and sharing', default: '600', what: 'Token renewals accepted per share link per minute. Sized for the number of guests a link is meant to hold at once, not for how often one of them renews.' },
  REFRESH_RL_SESSION_MAX: { group: 'Guests and sharing', default: '20', what: 'Token renewals accepted per guest session per minute. This is the narrow one: a session renews when its token is near expiry, so a well-behaved guest never approaches it.' },
  SHARE_LINK_SWEEP_POLL_MS: { group: 'Guests and sharing', default: '60000', what: 'How often expired share links are swept out of the authorization store.' },

  // ── Billing ───────────────────────────────────────────────────────────────────────────────────
  // `/billing/status` checks the presence of STRIPE_SECRET_KEY to decide `billingEnabled`.
  STRIPE_SECRET_KEY: {
    group: 'Billing',
    default: 'unset (billing is off)',
    what: 'Stripe secret key. The server reads only its presence (ANDed with billingRegistered()) to decide `/billing/status`’s billingEnabled; the key itself is used only by an optional billing module.',
  },
  PLAN_DOWNGRADE_GRACE_S: {
    group: 'Billing',
    default: '604800 (7 days)',
    what: 'How long a workspace keeps the features of its old plan after a downgrade, so a lapsed card does not take one away the same minute.',
  },
  STORAGE_QUOTA_ENFORCING: {
    group: 'Billing',
    default: 'unset (counting-only)',
    what: 'Storage quota switch. Unset, the full storage total (attachments plus revision bodies) is reported but blocks nothing new; the attachment-only checks still apply. `true` (or 1/yes/on): creating pages and publishing are refused once a workspace reaches that total (edits never are). Turn it on after reviewing the reported usage.',
  },

  // ── Background workers ────────────────────────────────────────────────────────────────────────
  SEARCH_OUTBOX_POLL_MS: { group: 'Background workers', default: '2000', what: 'How often the search index drain runs. It is the delay between an edit and the edit being findable.' },
  WEBHOOK_OUTBOX_POLL_MS: { group: 'Background workers', default: '5000', what: 'How often queued webhook deliveries are drained.' },
  MENTION_SCAN_POLL_MS: { group: 'Background workers', default: '5000', what: 'How often the drain that notifies people newly mentioned in a published page retries the mentions that could not be sent at publish time. A publish sends its mentions straight away; this only sets how soon a retry happens.' },
  ACCOUNT_ERASURE_POLL_MS: { group: 'Background workers', default: '3600000 (1 hour)', what: 'How often accounts whose 30-day deletion grace has passed are erased, unconfirmed erasures are retried, and erasure-journal entries past their 15-day retention are deleted.' },
  TRASH_SWEEP_POLL_MS: { group: 'Background workers', default: '3600000 (1 hour)', what: 'How often trashed pages past their retention are purged.' },
  TUPLE_OUTBOX_POLL_MS: { group: 'Background workers', default: '30000', what: 'How often the permission store is asked again to drop the entries a removed member left behind. They are retried until they land; the drain reports how many are waiting and how long the oldest has waited.' },
  STORAGE_PURGE_OUTBOX_POLL_MS: { group: 'Background workers', default: '60000', what: 'How often objects whose permanent delete has passed the 14-day grace period are removed from object storage. The grace period itself is fixed.' },
  CUSTOM_DOMAIN_RECHECK_MS: {
    group: 'Background workers',
    default: '21600000 (6 hours)',
    what: 'How often verified custom domains are re-checked for ownership. Set to `0` to switch the sweep off while developing against a placeholder domain.',
  },
  ABUSE_FLAG_WINDOW_S: { group: 'Background workers', default: '600', what: 'Window over which repeated abuse reports from one source are folded into one flag.' },
  YDOC_STORE_BACKOFF_MS: { group: 'Background workers', default: '500', what: 'Base backoff for retrying a failed document persist in the collaboration server.' },

  // ── Import ────────────────────────────────────────────────────────────────────────────────────
  IMPORT_SYNC_MAX_NODES: {
    group: 'Import',
    default: '200',
    what: 'Archives with more pages than this become a background job answered with an import id, instead of being materialised inside the request.',
  },
  IMPORT_JOB_POLL_MS: { group: 'Import', default: '5000', what: 'How often the import worker looks for a queued archive.' },
  IMPORT_MAX_TEXT_FILE_BYTES: {
    group: 'Import',
    default: '10485760 (10 MiB)',
    what: 'The largest single Markdown or HTML file an import will accept, in bytes. A zip is bounded by IMPORT_MAX_ARCHIVE_BYTES instead.',
  },
  IMPORT_MAX_DOCX_BYTES: {
    group: 'Import',
    default: '52428800 (50 MiB)',
    what: 'The largest single Word (.docx) file an import will accept, in bytes. It is also inflated under the same caps as a zip archive before it is converted.',
  },
  IMPORT_DOCX_TIMEOUT_MS: {
    group: 'Import',
    default: '60000',
    what: 'How long converting one Word file may run before the worker thread doing it is stopped and the import fails as timed out.',
  },
  IMPORT_DOCX_MAX_HEAP_MB: {
    group: 'Import',
    default: '512',
    what: 'The heap ceiling, in MiB, of the worker thread that converts one Word file. A conversion that needs more is stopped and the import fails, without taking the server down.',
  },

  // ── AI and MCP ────────────────────────────────────────────────────────────────────────────────
  AI_RATE_LIMIT_PER_TENANT: { group: 'AI and MCP', default: '60', what: 'AI requests accepted per workspace per window.' },
  AI_RATE_LIMIT_WINDOW_S: { group: 'AI and MCP', default: '60', what: 'Length of that window.' },
  API_RATE_LIMIT_WINDOW_S: { group: 'AI and MCP', default: '60', what: 'Window the collaboration server counts abusive request bursts over.' },
  MCP_TOKEN_TTL_S: { group: 'AI and MCP', default: '3600', what: 'Lifetime of an MCP OAuth access token, 60 to 86400 seconds; out of range falls back to the default. There is no revocation list, so keep it short and rely on the refresh token (MCP_REFRESH_TOKEN_TTL_S).' },
  MCP_REFRESH_TOKEN_TTL_S: { group: 'AI and MCP', default: '2592000', what: 'Idle lifetime of a rotating MCP OAuth refresh token, 3600 to 31536000 seconds; out of range falls back to the default. Revoked when the member is removed or suspended, and when a rotated token is reused.' },
  MCP_TOKEN_RL_MAX: { group: 'AI and MCP', default: '60', what: 'Token exchanges accepted per source address per window.' },
  MCP_DCR_RL_MAX: { group: 'AI and MCP', default: '20', what: 'Dynamic client registrations accepted per source address per window.' },
  AI_TOOL_LOOP_MAX_TURNS: {
    group: 'AI and MCP',
    default: '25',
    what: 'Maximum provider round trips in one AI assistant tool-calling run before it stops with stoppedReason \'max_turns\'.',
  },
  AI_TOOL_LOOP_DEADLINE_MS: {
    group: 'AI and MCP',
    default: '60000',
    what: 'Wall-clock limit (milliseconds) on one AI assistant tool-calling run, checked between turns. Raise it if a hosted provider needs more time; local models are not a good guide.',
  },
  AI_ALLOW_CUSTOM_ENDPOINT: {
    group: 'AI and MCP',
    default: 'off',
    what: 'Set to `true` (or 1/yes/on) to let workspace admins point an OpenAI-compatible provider at their own base URL (Ollama, vLLM, LiteLLM), including private and loopback addresses. Off by default, like OIDC_ALLOW_PRIVATE_ISSUER, because it allows server-side requests to internal hosts. Read at boot. On a multi-workspace deployment it applies to every workspace admin, not just the operator.',
  },

  // ── Diagrams ──────────────────────────────────────────────────────────────────────────────────
  PLANTUML_RENDER_URL: {
    group: 'Diagrams',
    default: 'unset (diagrams degrade to their source)',
    what: 'Kroki-compatible endpoint for rendering PlantUML. Diagram source is sent to it, so self-host Kroki if content must stay in your deployment. The engine is GPL and is not bundled.',
  },

  // ── Extensions ────────────────────────────────────────────────────────────────────────────────
  EXTENSION_FRAME_ORIGIN: {
    group: 'Extensions',
    default: 'unset (installed extensions do not run; bundled ones such as Mermaid are unaffected)',
    what: 'Cookieless origin that installed extensions run on, with `{tenant}` replaced by the workspace slug, e.g. `https://{tenant}.wks-usercontent.example`. It must be a different registrable domain from the app and route to this server. Unset, installed extensions show their source instead of running.',
  },
  EXTENSION_TRUSTED_KEYS: {
    group: 'Extensions',
    default: 'unset (no package can be installed)',
    what: 'JSON object of the signing keys whose extension packages may be installed: `{"<key id>": "<base64 DER SPKI ed25519 public key>"}`. A package signed by any other key, or unsigned, is refused at upload.',
  },
  EXTENSION_MAX_PACKAGE_BYTES: {
    group: 'Extensions',
    default: '5000000 (5 MB)',
    what: 'The largest extension package an admin may upload on this deployment. On a hosted deployment the plan sets it; the smaller of the two applies.',
  },

  // ── Development and tooling ───────────────────────────────────────────────────────────────────
  SEED_TENANT_PLAN: {
    group: 'Development and tooling',
    default: 'unset (the schema default)',
    what: 'Plan the seed puts on the development workspace, for working on a screen that only appears above a certain tier.',
  },
  DEV_OIDC_ISSUER: { group: 'Development and tooling', default: '`https://auth.example.com/` (a placeholder)', what: "Issuer the seed writes into the development workspace's OIDC connection." },
  DEV_CUSTOM_DOMAIN: {
    group: 'Development and tooling',
    default: 'unset',
    what: 'Custom domain the seed mirrors onto the development workspace on every run, so it survives a `down -v`. Seeded as verified locally; production still requires the DNS challenge.',
  },
  DEV_ENROLL_POLICY: {
    group: 'Development and tooling',
    default: 'the schema default (invite_only)',
    what: 'Enrolment policy the seed sets on the development workspace: `open`, `domain`, `groups` or `invite_only`.',
  },
  DEV_ENROLL_DOMAIN: { group: 'Development and tooling', default: 'unset', what: 'Verified email domain for the seeded `domain` enrolment policy.' },
  DEV_ENROLL_ALLOWED_GROUPS: { group: 'Development and tooling', default: 'unset', what: 'Comma-separated groups for the seeded `groups` enrolment policy.' },
  API_PROXY_TARGET: { group: 'Development and tooling', default: 'http://localhost:4000', what: 'Where the web dev server proxies `/api`. Development only — a built deployment reaches the API through its own origin.' },
  COLLAB_PROXY_TARGET: { group: 'Development and tooling', default: 'http://localhost:4100', what: 'Where the web dev server proxies the collaboration socket.' },
  VITE_TENANT: { group: 'Development and tooling', default: 'unset', what: 'Workspace slug the dev web app pretends to be on, for working on a tenant other than the host name would resolve to.' },
  VITE_DEV_TOKEN: { group: 'Development and tooling', default: 'unset', what: 'Bearer the dev web app sends instead of signing in. It only works against a server that is not in production mode.' },
  VITE_DEV_TOKEN_DISABLE: { group: 'Development and tooling', default: 'unset', what: 'Set to turn the dev bearer off and exercise the real cookie session locally — the mode most sign-in bugs only appear in.' },
  WIKISTEAD_OPERATOR: { group: 'Development and tooling', default: 'the OS user name', what: 'Name recorded as the actor when an operator CLI writes to the audit ledger.' },
  WIKISTEAD_TEST_STACK: {
    group: 'Development and tooling',
    internal: 'The test runner sets this to prove a suite is pointed at the isolated stack rather than a development database. Setting it by hand makes that check pass without the isolated stack.',
  },
  WKS_VITE_CACHE_DIR: {
    group: 'Development and tooling',
    internal: 'The e2e harness points its second dev web server (the real sign-in one) at a cache directory of its own, so the two servers do not replace each other\'s prepared dependencies mid-run. Unset, the web app uses the default cache; a deployment never runs this dev server.',
  },
  POOL_END_QUIESCE_MS: {
    group: 'Development and tooling',
    internal: 'How long shutdown waits for tenant connections still being returned before it forces the close. Only for machines too slow for the default.',
  },
}

// ── Scan and comparison (shared by the generator and the tests) ──────────────────────────────────

const DIRECT = /process\.env\.([A-Z_][A-Z0-9_]*)|process\.env\[['"]([A-Z_][A-Z0-9_]*)['"]\]/g
// `env.NAME` on a passed-in environment (openfga-guard.ts). Upper case only, so an ordinary object named
// `env` does not register lower-case properties.
const HANDED = /(?<!process\.)\benv\.([A-Z_][A-Z0-9_]{2,})\b|(?<!process\.)\benv\[['"]([A-Z_][A-Z0-9_]{2,})['"]\]/g

/** Comments are prose about the environment, so they do not count as reads. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** Every variable the tree reads, mapped to the files that read it. */
export function scanEnvUsage(root, scan = ENV_SCAN) {
  const found = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry)
      const rel = relative(root, abs)
      if (scan.skipPaths.some((p) => rel === p || rel.startsWith(`${p}/`))) continue
      if (statSync(abs).isDirectory()) {
        if (scan.skipDirs.includes(entry)) continue
        walk(abs)
        continue
      }
      if (!scan.fileExts.some((e) => entry.endsWith(e))) continue
      if (scan.skipFile(entry)) continue
      const text = stripComments(readFileSync(abs, 'utf8'))
      for (const re of [DIRECT, HANDED]) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(text)) !== null) {
          const name = m[1] ?? m[2]
          if (scan.ignoreNames.includes(name)) continue
          const files = found.get(name) ?? new Set()
          files.add(rel)
          found.set(name, files)
        }
      }
    }
  }
  for (const r of scan.roots) walk(join(root, r))
  return found
}

/**
 * Where an `indirect` row's name must still appear: as a quoted string in the scanned tree, or in the
 * files the row names (compose, proxy config, the sample env).
 */
export function scanStringLiterals(root, names, scan = ENV_SCAN, extraFiles = []) {
  const seen = new Set()
  for (const file of extraFiles) {
    let text
    try { text = readFileSync(join(root, file), 'utf8') } catch { continue }
    for (const name of names) if (text.includes(name)) seen.add(name)
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry)
      const rel = relative(root, abs)
      if (scan.skipPaths.some((p) => rel === p || rel.startsWith(`${p}/`))) continue
      if (statSync(abs).isDirectory()) {
        if (scan.skipDirs.includes(entry)) continue
        walk(abs)
        continue
      }
      if (!scan.fileExts.some((e) => entry.endsWith(e))) continue
      const text = readFileSync(abs, 'utf8')
      for (const name of names) if (text.includes(`'${name}'`) || text.includes(`"${name}"`)) seen.add(name)
    }
  }
  for (const r of scan.roots) walk(join(root, r))
  return seen
}

/** Keys declared in `.env.example`. */
export function scanEnvExample(text) {
  return new Set(
    text
      .split('\n')
      .map((l) => /^([A-Z_][A-Z0-9_]*)=/.exec(l)?.[1])
      .filter((n) => n != null),
  )
}

/**
 * Compares both directions plus the sample file. Returns readable violations. Empty means they agree.
 */
export function evaluateEnvCatalog({ used, literals, example, docs = ENV_DOCS }) {
  const violations = []
  for (const name of [...used].sort()) {
    if (!docs[name]) violations.push(`${name}: read by the code with no row in scripts/env-catalog.mjs — document it (or mark it internal, with the reason)`)
  }
  for (const [name, row] of Object.entries(docs)) {
    if (used.has(name)) continue
    if (row.indirect) {
      if (!literals.has(name)) {
        violations.push(
          `${name}: documented as an indirect read, but the name no longer appears in the code${row.where ? ` or in ${row.where.join(', ')}` : ''} — drop the row`,
        )
      }
      continue
    }
    if (row.unread) continue
    violations.push(`${name}: documented, but nothing reads it any more — drop the row (or mark it \`unread\` with the reason it stays in .env.example)`)
  }
  for (const name of [...example].sort()) {
    if (!docs[name]) violations.push(`${name}: declared in .env.example with no row in scripts/env-catalog.mjs — the sample file is documentation too`)
  }
  return violations
}
