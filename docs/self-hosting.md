# Self-hosting Wikistead

This guide covers installing, upgrading, backing up and running Wikistead on your own
server: with Docker Compose on one machine, or with the Helm chart on Kubernetes.

## What you are deploying

Wikistead is three application processes over five infrastructure services, with a reverse proxy in front:

| Component | Role | Image / source |
|---|---|---|
| `web` | Static SPA (Vite + React + CodeMirror) | built from `apps/web` |
| `server` | Fastify API — tenants, spaces/pages, search, share links, MCP | built from `apps/server` |
| `collab` | Hocuspocus WebSocket server — real-time CRDT editing | built from `apps/collab` |
| Postgres 16 | App database (row-level-security tenant isolation) + OpenFGA datastore | `postgres:16` |
| Valkey | Collab scale-out + rate limiting + short-lived flow state | `valkey/valkey:8` |
| OpenFGA | Authorization (ReBAC) — **the** source of truth for permissions | `openfga/openfga` |
| Meilisearch | Full-text search (single index, tenant tokens) | `getmeili/meilisearch:v1.13.3` |
| SeaweedFS | Default S3-compatible object storage (attachments, revision snapshots) | `chrislusf/seaweedfs` — swappable for S3 / R2 |
| Caddy | Reverse proxy and HTTPS certificates, in the Docker Compose bundle | `caddy:2.10-alpine` |
| SMTP (optional) | Invitation / notification email | any relay; dev uses Mailpit |
| Kroki (optional) | Server-side PlantUML rendering | `yuzutech/kroki` |

Two invariants shape every deployment:

1. **One origin.** Web, `/api`, and `/collab` must be served from the same origin
   through a reverse proxy — the session cookie is a host-only BFF cookie and the
   collab WebSocket is same-host. Never expose `server:4000` or `collab:4100`
   directly.
2. **OpenFGA must run on a persistent datastore** (Postgres — never the in-memory
   engine: a restart would silently erase every permission in the system). The
   compose file keeps it in a named volume; on Kubernetes that means a
   PVC-backed StatefulSet or a managed/operator database — a Postgres pod without
   a volume loses the app database and every permission on restart.

## Requirements

- Docker with Docker Compose, or a Kubernetes cluster with an nginx
  ingress controller and cert-manager. The chart does not install a controller. Its Ingress
  annotations are written for the community ingress-nginx, which
  [was retired in March 2026](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/) and gets no
  more security fixes, so do not set it up for a new cluster. Support for the Gateway API is planned; until
  then, Docker Compose, which uses Caddy, is the simpler choice for a new install.
- For a sense of size: an idle installation of version 0.4.1 with Docker Compose used about 551 MiB of memory for
  all containers together. Its images were about 720 MB to download and took 1.8 GB of disk space. These are
  measurements of an idle installation, not a minimum. People, pages and files need more.
- Node.js 22+ and pnpm only if you build images yourself. Running migrations does
  not need them — the server image carries the schema and can apply it.
- Optional: an OIDC identity provider for member login (anything spec-compliant: Authentik,
  Keycloak, Entra ID, Google, …). Without one, members sign in with an email address and a password.
- DNS: one host per deployment. A self-host serves **one workspace on that host**
  (single-workspace mode, the default of the compose profile and the Helm chart), so no
  wildcard DNS or certificate is needed. Only a multi-workspace deployment adds
  per-workspace subdomains (wildcard TLS requires DNS-01 — see “TLS” below).

## Quickstart (single host, one command)

`deploy/compose/` is a self-contained stack: a compose file that runs only published, pinned images
(`ghcr.io/wikistead/wikistead-{server,web,collab}` plus Postgres, OpenFGA, Meilisearch, Valkey,
SeaweedFS and Caddy), its `.env.example`, the `Caddyfile` it mounts, and `install.sh`. You need
Docker with the Compose plugin (v2.23 or newer) and nothing else — no checkout, Node or build. Ports 80 and
443 must be free on the machine. With other ports, pages work but attachments do not load. If a reverse proxy
already uses them, see [Behind a reverse proxy you already run](#behind-a-reverse-proxy-you-already-run).

1. Download the four files:

   ```bash
   mkdir wikistead && cd wikistead
   for f in docker-compose.yml Caddyfile install.sh; do
     curl -fsSLO "https://github.com/wikistead/wikistead/releases/latest/download/$f"
   done
   curl -fsSL -o .env.example "https://github.com/wikistead/wikistead/releases/latest/download/example.env"
   chmod +x install.sh
   ```

2. Run `./install.sh` (or `./install.sh wiki.example.com` for a real host name). It copies
   `.env.example` to `.env`, fills every empty secret with a random value — a value already set is
   never overwritten, so re-running it, restarts and upgrades keep the same keys — runs
   `docker compose up -d`, waits until the server is healthy, and prints the address and the
   one-time setup token. Once setup is complete, running it again prints only the address. If you fill `.env` yourself instead, `docker compose up -d` starts the same
   stack and refuses to start while a required secret is empty.
3. Open the printed address (**https://localhost/setup** by default). For a `.localhost` name the
   certificate is Caddy's internal one, so the browser warns. Accept the warning there and, once, at
   **https://s3.localhost** (an error page there is normal): images and files come from that address and
   do not load until you do. To end both warnings, trust the certificate as described below. A real
   host name that resolves to the machine gets a certificate over ACME. Attachments are served from
   `s3.<host>`, which has to resolve to the same machine.

   **On your own network without a public domain**, use a name such as `wiki.home.arpa` or `wiki.lan`:
   `./install.sh wiki.lan`. Point both `wiki.lan` and `s3.wiki.lan` at the machine in your router's DNS
   or in each computer's hosts file. No public authority can issue a certificate for such a name, so
   Caddy signs it itself (`CADDY_GLOBAL_OPTIONS=local_certs` in `.env`, which `install.sh` sets).
   An IP address does not work, because attachments need the `s3.` name.

   **To end the browser warnings**, for `localhost` too, copy the authority's certificate out with
   `docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt .` and trust it on each device.
   Without that, accept the warning at both `https://<name>` and `https://s3.<name>` in each browser.
4. On `/setup`, enter the token, name the workspace and create the first administrator (details
   below). The token is also in `docker compose logs server | grep "setup token"`.

What the stack does on its own: the `migrate` one-shot applies the schema from the server image and
creates the restricted `app` role; the server finds or creates its OpenFGA store; and every service
waits on the health of what it needs, so a first `up` cannot lose a start-order race. To move to a
new release, see [Upgrading](#upgrading).
Back up the `pgdata` and `seaweeddata` volumes **and `.env`** — `OIDC_SECRET_ENC_KEY` in it is what
decrypts stored identity-provider secrets.

### Behind a reverse proxy you already run

If Traefik, nginx or another Caddy already uses ports 80 and 443, keep it in front and let it pass both host names to
the bundled Caddy over HTTPS. The browser then sees only your proxy's certificate.

1. Point `wiki.example.com` and `s3.wiki.example.com` at your proxy, with a certificate for each.
2. Download the files as in the quickstart and run `cp .env.example .env`. In `.env`, set these two lines. The bundled
   Caddy then signs its own certificate and believes the client addresses your proxy sends:

   ```bash
   SITE_HOST=wiki.example.com
   CADDY_GLOBAL_OPTIONS="local_certs\nservers {\ntrusted_proxies static private_ranges\n}"
   ```

3. Create `docker-compose.override.yml`, so that only this machine can reach the bundled Caddy (Docker Compose 2.24.4
   or newer):

   ```yaml
   services:
     proxy:
       ports: !override
         - "127.0.0.1:8443:443"
   ```

4. Run `./install.sh` without a host name.
5. Send both names from your proxy to `https://127.0.0.1:8443`. It has to keep the `Host` header, send the same name
   in the TLS handshake (SNI), accept the bundled Caddy's certificate, pass WebSocket connections, and allow uploads as
   large as your files.

With nginx, inside the `server` block for both names:

```nginx
client_max_body_size 0;
location / {
  proxy_pass https://127.0.0.1:8443;
  proxy_ssl_server_name on;
  proxy_ssl_name $host;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;
  proxy_read_timeout 1h;
}
```

and once, in the `http` block:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}
```

With Caddy:

```
wiki.example.com, s3.wiki.example.com {
  reverse_proxy https://127.0.0.1:8443 {
    header_up Host {host}
    transport http {
      tls_server_name {host}
      tls_insecure_skip_verify
    }
  }
}
```

A proxy that runs in a container of its own cannot reach `127.0.0.1` of the machine. Publish the port on an address it
can reach, and keep everybody else away from that port: the bundled Caddy believes the client address that any private
address sends.

### Without a mail server

The bundle runs without one. Nothing is emailed until `SMTP_HOST` is set, and the screens say so:

- **Invitations:** create the invitation under Members, then copy its link and give it to the person.
  Password sign-up through an invitation sent to an address needs a mailed code, so it is not offered.
  Sign-in through an identity provider still works.
- **Forgotten password:** an administrator issues a password setup link from the member list and hands
  it over.
- **Data export:** come back to the account settings to download it.
- **Mention and digest mail, and the security notices:** not sent.

## From source (build the images yourself)

```bash
git clone https://github.com/wikistead/wikistead.git && cd wikistead
cp .env.example .env
cp apps/web/.env.example apps/web/.env.local   # web → API host wiring (tenant routing)
```

Edit `.env` — every value marked `change_me` must change. **Five of them are refusals, not advice**:
`OIDC_SECRET_ENC_KEY`, `GUEST_TOKEN_SECRET` and `MEILI_MASTER_KEY` below, and the `S3_ACCESS_KEY`/`S3_SECRET_KEY`
pair after them. Under `NODE_ENV=production` (which the `apps` profile pins) the server checks them against the
values published in this repository's fixtures and refuses to start on a match.

```bash
# 32-byte AES key for encrypting tenant OIDC client secrets at rest (server refuses to boot without it)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # → OIDC_SECRET_ENC_KEY

# signs anonymous share-link tokens; keep the TTL short (it bounds the post-revoke window)
openssl rand -base64 32                                                        # → GUEST_TOKEN_SECRET

# the search master key. Set it before `pnpm dev:up`: the Meilisearch container takes it from this
# same file, so changing it afterwards leaves the server unable to authenticate to search.
openssl rand -base64 24                                                        # → MEILI_MASTER_KEY
```

Also set real values for `S3_ACCESS_KEY`/`S3_SECRET_KEY` (the compose file hands the same pair to
the bundled SeaweedFS at startup, so changing them in `.env` is the whole move — and production
refuses to boot on the published `wksadmin` fixture pair). `DATABASE_URL` is the restricted runtime role;
`DATABASE_ADMIN_URL` is for the migration runner and the operator commands. The Docker
Compose files also hand it to the `server` container, so that those commands run there;
`collab` does not get it, and with the Helm chart no serving pod does. The two must be **different roles**:
the server and collab refuse to start when `DATABASE_URL` is a superuser, has
`BYPASSRLS`, or owns tables, because row-level security is the second layer that
keeps one workspace out of another's rows and a role like that skips it. The
bundled Postgres already creates the restricted `app` role for you.

Then:

```bash
pnpm install
pnpm dev:up          # docker compose up -d + first-run bootstrap (idempotent):
                     #   - builds the workspace packages (a fresh clone has no dist/)
                     #   - migrates + seeds the app database
                     #   - creates the OpenFGA store + authorization model
                     #   - pins OPENFGA_STORE_ID / OPENFGA_MODEL_ID into .env
docker compose --profile apps up -d --build   # web, server, collab and the reverse proxy
# optional: server-side PlantUML rendering
# set PLANTUML_RENDER_URL=http://kroki:8000/ in .env and run the line above again, then:
docker compose --profile diagrams up -d       # Kroki
```

Open **https://dev.localhost**.

Three things about that URL, because each one is a way the stack silently does not work:

- **One origin, and the proxy is not optional.** The SPA calls a relative `/api`, so a web container
  on its own answers its own page to every API call. `--profile apps` starts a Caddy in front, and
  only its ports 80 and 443 are open to other machines. The database and the other services also publish their
  ports, but only on `127.0.0.1`, for `pnpm dev` and the setup commands.
- **HTTPS, and the browser will warn once.** The profile runs with `NODE_ENV=production`, which makes
  the session cookie `secure` — over plain `http://` the browser drops it and sign-in fails with no
  error at all. Caddy issues an internal certificate for a `.localhost` name without contacting a CA;
  `caddy trust` (on the host, from a Caddy install) adds it to your trust store and the warning goes.
- **A different host is one variable.** `SITE_HOST=app.example.com docker compose --profile apps up -d`
  serves that name and gets a real certificate over ACME instead — which needs the name to resolve to
  the machine from the public internet. For a server that people use, take the
  [quickstart](#quickstart-single-host-one-command) instead: it generates every password, while this file
  keeps the published ones for Postgres.

Then finish setup in the browser — no checkout or command needed:

1. Read the one-time **setup token** from the server log:

   ```bash
   docker compose logs server | grep "setup token"
   ```

   The server prints it at every start until setup is done, and it is the same token each time.
2. Open **https://dev.localhost/setup** (opening the site root sends you there too), enter the
   token, name the workspace, and create the first administrator with an email and a password
   (at least 12 characters).
3. You are signed in as the administrator. The last step offers two-factor authentication for
   this account; it is also under account settings → Security later.

The setup page closes for good once it has run: afterwards `/setup` sends you to the sign-in screen
and the token stops working. Why a token: the server is listening before anybody has set it up, and
the token (only readable by whoever runs the server) stops a stranger who finds the URL first from
claiming the instance.

The profile serves **one workspace** on `SITE_HOST`, whatever that host is called
(`WKS_SINGLE_TENANT`; see the configuration reference). The command-line alternative for the first
administrator is described under “First workspace and sign-in” below.

The bootstrap (`scripts/dev-setup.mjs`) is safe to run repeatedly: on an existing
volume it detects the store and does nothing. Because OpenFGA persists to
Postgres, a plain restart never needs re-bootstrapping; only `docker compose down
-v` (volume wipe) re-triggers it.

`deploy/caddy/Caddyfile` is the proxy the `apps` profile runs, and it is also the reference for
running one yourself (`caddy run --config deploy/caddy/Caddyfile` with `SITE_HOST` / `*_UPSTREAM`
set). Its routes are checked against `infra/routes/origin-routes.mjs` on every commit, so this
stack and a production edge answer the same paths by construction — including `s3.<SITE_HOST>`, which
is how the browser reaches attachment uploads: a presigned URL's signature covers the host, so the
object store needs a public name of its own rather than a path on the app.

The same holds on Kubernetes: the Helm chart (`charts/wikistead`) serves `s3.<host>` from a third
Ingress object (no rewrite — the path is part of what was signed) and the server signs with it
(`S3_PUBLIC_ENDPOINT`). If your certificate covers only one label (`*.example.com` behind a proxy
cannot serve `s3.app.example.com`), give the store a one-label name instead — the chart's
`seaweedfs.publicHost` — and the server, the Ingress and the gateway's allowed origins follow it. A
deployment that skips this signs every upload for a cluster-internal name, and pasting an image
silently does nothing.

## Production (Kubernetes)

The Helm chart in `charts/wikistead` deploys the same topology as the compose
file above (the same services and the two invariants); other manifests that
express it work too. What production needs beyond the compose defaults:

- **Secrets**: provide the runtime env (database URLs, `MEILI_MASTER_KEY`,
  S3 keys, `OIDC_SECRET_ENC_KEY`, `GUEST_TOKEN_SECRET`, SMTP) through
  your cluster's secret tooling (Kubernetes Secrets, SOPS, sealed-secrets,
  an external manager — your choice). Never commit real credential values.
- **Postgres / OpenFGA**: run OpenFGA against Postgres (the persistent engine is
  mandatory) on a PVC-backed StatefulSet or a managed or operator-run Postgres
  — never a volume-less Deployment. On first deploy, create
  the store + write `infra/openfga/model.fga`, then set
  `OPENFGA_STORE_ID`/`OPENFGA_MODEL_ID` in the server/collab env. The server
  asserts the datastore/model at boot and refuses to start misconfigured.
- **Storage**: point `S3_*` at managed object storage (S3/R2), or at a SeaweedFS
  you give a PersistentVolume (keep `AWS_*_CHECKSUM_*=WHEN_REQUIRED` so browser
  presigned PUTs work).
- **Ingress / TLS**: route `/`, `/api`, and `/collab` on one host (the
  same-origin invariant), with WebSocket upgrade, sticky sessions and ≥1h
  read timeouts on `/collab`. Per-tenant subdomains ride the same services via
  the Host header; a wildcard cert needs DNS-01 — until then use explicit hosts.
- **Migrations**: apply them as a release step, before the new code serves
  traffic. Migrations are idempotent and ordered, and re-running is safe, so run
  them on every upgrade. **From the image** — no checkout needed:

  ```bash
  docker run --rm -e DATABASE_ADMIN_URL=postgres://... -e DATABASE_URL=postgres://... <server-image> node dist/migrate.js
  ```

  Both URLs are required: the runner also makes sure the restricted runtime role
  exists (it creates it when the admin role is a superuser, and only checks it
  when the admin role is not), so it needs to know that role's name and password.
  It refuses, naming the fix, when either URL is missing, when both are the same
  role, or when they point at different servers. `node dist/migrate.js
  --ensure-roles` does only that step and applies no schema.

  On Kubernetes the same command is a Job against the image the release is
  rolling out, so the schema and the code that expects it come from one artifact
  (the Helm chart ships it). The serving pods do not hold
  the admin credential, so an operator command such as the first-admin one runs
  in a one-off pod that mounts it, not through `kubectl exec` into a server pod.
  From a checkout the equivalent is `pnpm --filter @wikistead/server migrate`.
  The SQL lives in `infra/db/migrations` and is copied into the image at
  `/app/migrations`; set `MIGRATIONS_DIR` if you keep it somewhere else. The
  admin role is a **superuser, or a role that holds both `BYPASSRLS` and
  `CREATEROLE`** — the runtime role deliberately cannot create tables.

### Moving an existing install to the restricted database role

An older Kubernetes install (the bundled Postgres started as `POSTGRES_USER=app`)
ran the application as the cluster's **bootstrap superuser**, which PostgreSQL will
not demote. The server and collab refuse to start on it — the pods that refuse
leave the old ones serving — so the way forward is to recreate the database and
restore into it. Run every step against the new cluster as the bootstrap
superuser (`postgres`), never as `app`.

1. Bring up a new Postgres with `POSTGRES_USER=postgres`. With **both** URLs of
   the *new* cluster set (`DATABASE_ADMIN_URL` as `postgres`, `DATABASE_URL` as the
   new `app` credential) run `node dist/migrate.js --ensure-roles`. It creates
   `app` and `operator_ro` and applies no schema. With `OPENFGA_DATASTORE_URI`
   set as well (OpenFGA's own `openfga` role, never `postgres`), it also creates
   that role and the `openfga` database owned by it.
2. Dump the old `app` and `openfga` databases with `pg_dump` in custom format and
   **`--no-owner`** (the old owner is the runtime role, which must own nothing).
   Do not use `pg_dumpall --roles-only`: it would carry the old superuser
   attribute across.
3. `pg_restore --no-owner` into the new cluster as `postgres`, then run the
   migration runner once (a no-op on a restored schema; given
   `OPENFGA_DATASTORE_URI`, it hands the restored `openfga` tables, which
   `--no-owner` left to `postgres`, back to the `openfga` role) and switch
   `DATABASE_URL` / `DATABASE_ADMIN_URL` to the new credentials. With the Helm
   chart, delete the kept runtime Secret first (or write the new values by hand):
   the chart keeps it across uninstall and would re-emit the old superuser URL.
4. Update the backup job's credential and check a restore of the new cluster.
5. Start the application; the start-up check passes; retire the old cluster.

## First workspace and sign-in

A self-host runs in **single-workspace mode** by default (`WKS_SINGLE_TENANT=true` in the compose
profile, `singleTenant.enabled: true` in the Helm chart): every request belongs to one workspace,
whatever host it arrives on, and `WKS_PUBLIC_BASE_URL` is that workspace's address, used as written
for links in mail. The first administrator is created in the browser at `/setup` (see the quick start
above). On Kubernetes, the token is in the server pod's log:
`kubectl -n <namespace> logs deploy/<release>-server | grep "setup token"`.

To host **several** workspaces on per-workspace subdomains instead (as a hosted deployment does), turn the mode
off and declare `WKS_TENANT_URL_TEMPLATE` with a wildcard host and certificate. The server refuses to
start with both set, because they describe the workspace's address two different ways. The browser
setup exists only in single-workspace mode; a multi-workspace deployment makes workspaces with the
command below.

Members can sign in with a password (the first administrator does), or via **per-workspace OIDC**: each workspace registers its issuer /
client / JWKS in the admin console (`/admin` → Auth), and the server validates
against that tenant's registered configuration at request time. Auto-enrollment
policy (open / verified email domain / IdP groups / invite-only) is configured in
the same place; email-domain enrollment requires a DNS-TXT ownership challenge.

For development, the compose bootstrap also seeds a `dev` tenant wired to whatever IdP your
`DEV_OIDC_ISSUER` and the `OIDC_*` env point at; the single-workspace apps profile does not use it (its workspace is the one
`/setup` creates). Guests never touch the IdP —
share links mint short-lived app-signed tokens (`GUEST_TOKEN_SECRET`).

### Connecting an identity provider

What to register **on the IdP side**, before filling in the console:

| The IdP asks for | Give it |
|---|---|
| Redirect / callback URI | `https://<the workspace's host>/auth/callback` |
| Scopes | `openid email profile` (the default; the console can change it) |
| Response type / flow | Authorization code with PKCE |
| Client type | Confidential (a client secret) or public (no secret) — both work |

**The redirect URI is derived from the request**, not from configuration: the server
builds it as `<scheme>://<host>/auth/callback` for whichever host the browser used.
A workspace reached on two hosts (for example after moving to a custom domain) needs
**both** registered at the IdP. The console shows the URI for the host you are on;
that is the value to paste, and there is nothing to type back.

**A second redirect URI is needed for account-settings linking**: a
member adding this connection to an account they already have completes the round
trip at `<scheme>://<host>/auth/link-callback`, not `/auth/callback` — register
**both** on any IdP that allowlists redirect URIs (most do). Omitting the second one
does not break ordinary sign-in; it only breaks the "link this sign-in method" button
in account settings, which fails at the IdP before reaching this product's code.

**Discovery is required.** Only the issuer URL is configured, and the server fetches
`<issuer>/.well-known/openid-configuration` to find the authorization, token and JWKS
endpoints. There is no manual-endpoint mode. Enabling a connection **fails with a 400
if discovery fails** — deliberately, since a broken IdP that saves cleanly locks out
every future login.

That fetch is SSRF-hardened: **https only, no private or link-local addresses**, no
redirects, no credentials, a 5-second timeout and a 256 KiB cap. A self-hosted IdP on
a private network therefore needs the operator (not a tenant admin) to set
`OIDC_ALLOW_PRIVATE_ISSUER=1`. The same flag covers SAML setup where it is available: importing an IdP's
metadata from a URL goes through the same guard, so a SAML IdP on a private network needs it
too (or the admin pastes the metadata XML instead, which fetches nothing).

**Claims the server reads** from the verified `id_token`:

| Claim | Used for |
|---|---|
| `sub` | the member's identity (prefixed per connection — see the invite note below) |
| `email` | the member's address; `email_verified` gates domain auto-enrolment |
| `name` | the display name (the IdP is authoritative; the member may override it) |
| `picture` | the avatar shown on the collab cursor and member list |
| `groups` | group sync, when the connection trusts groups |

The groups claim's **name** is configurable per connection (blank means `groups`,
which is what Authentik and Keycloak emit; Entra ID and others often use `roles`).
Its **value must be a JSON array of strings** — a comma-separated string is not
accepted. Entries are trimmed, de-duplicated and bounded (at most 100 groups, 200
characters each); anything dropped is logged rather than silently ignored. Group sync
only happens when the connection is marked as trusting groups, because the claim
rides a token the IdP controls.

**Presets.** Google and Microsoft are offered as presets: the issuer and branding are
fixed by the product, so only the client id and secret are needed (Entra additionally
needs its directory GUID). Any other provider is configured with an issuer URL.

**Sign-out is local.** `POST /auth/logout` destroys the Wikistead session and clears
the cookie; it does not call the IdP's end-session endpoint, so a member who signs
out here is still signed in to the IdP and can return without re-entering
credentials. If your policy needs a full single sign-out, drive it from the IdP.

### Making the first admin from the command line

The browser setup is the usual way. The operator command still works — for automation, for a
multi-workspace deployment, or when no browser can reach the server yet:

```
pnpm --filter @wikistead/server tenant:local-admin <tenant-slug> <email> --create [--plan=free] [--by=<you>] --origin=https://wiki.example.com
```

In single-workspace mode the slug is `default` (or whatever `WKS_SINGLE_TENANT_SLUG` says), and
`--origin` can be left out: the invite link is built from `WKS_PUBLIC_BASE_URL`. Making the first
administrator this way closes the browser setup, since the workspace is no longer empty.

It creates the tenant, turns password sign-in on for it, and prints a **first-admin
invite link**. Hand that link to the person: they set a password, and they are the
tenant's administrator. From there they configure OIDC in the admin console and can
turn password sign-in back off.

**`--origin` is the address that goes into that link.** In single-workspace mode it
defaults to `WKS_PUBLIC_BASE_URL`. A multi-workspace deployment either declares the
shape once (`WKS_TENANT_URL_TEMPLATE`, in the configuration reference) or passes
`--origin`; without either the command refuses rather than printing a link nobody can
open.

**Multi-workspace mode only: the host's first label is the workspace.** With
`WKS_SINGLE_TENANT` off, workspaces are resolved from the first label of the hostname,
so a workspace answers on `<slug>.<zone>`, and hosts whose first label is a reserved
word (`docs`, `app`, `www`, `api`, `help`, `blog`, `admin`, `status`, `dev`) cannot
name a workspace. Single-workspace mode has neither rule: `docs.example.com` works.

**There is no self-serve sign-up.** A single-workspace deployment has exactly one
workspace, so there is no "create your own workspace" page, and a multi-workspace
deployment creates each workspace with the command below. `WKS_TENANT_URL_TEMPLATE`
only shapes the addresses those workspaces answer on.

The command does not take a subject id, and cannot. A tenant's sign-in connections
stamp a prefix onto the subjects that arrive through them, so the id a real login
carries is not one an operator can type — passing the "right" one is refused, and
passing one that is accepted creates an administrator nobody can sign in as. The
invite is what makes the account real.

Run it with the same admin database credentials as the other `tenant:` commands. It
bypasses RLS, has no HTTP surface, and records what it did in the operator ledger.

### Recovering a tenant nobody can get into

The same command without `--create` works on an existing tenant that has no
administrator — after a restore, or one that was provisioned and never used:

```
pnpm --filter @wikistead/server tenant:local-admin <tenant-slug> <email> --origin=https://wiki.example.com
```

With the Docker Compose bundle that is `… tenant:local-admin default you@example.com`,
with no `--create` and no `--origin` (the link is built from `WKS_PUBLIC_BASE_URL`). The address must not
belong to a member yet. If the only administrator has lost the password and mail is not set up, use a second
address of yours. An existing
workspace whose slug is reserved (the development seed's `dev`, say) can still be recovered: the
reserved list only stops a name being *created*.

If that tenant requires SSO, the recovery goes past that requirement to issue the
invite, **says so in its output**, and records it in the operator ledger as a
separate entry. It does not switch the requirement off: the tenant's policy still
applies to everybody else, and to the recovered administrator as soon as they are
in. Only the one invite link is exempt, and it expires on the invite's own schedule.

If a tenant's OIDC config locks everyone out, recover it the same way.

## Configuration reference

**[`docs/generated/environment-variables.md`](generated/environment-variables.md) is the complete list** — every
variable this product reads, with its default and what it does, generated from the code itself, so a
knob added in a release is in it. `.env.example` is the smaller set a fresh checkout needs to start.

The ones a deployment almost always sets:

| Variable | Notes |
|---|---|
| `DATABASE_URL` / `DATABASE_ADMIN_URL` | runtime (restricted, RLS-bound) vs migration (admin) roles — never swap them |
| `VALKEY_URL` | collab scale-out, rate limits, publish flush, OAuth flow state |
| `OPENFGA_API_URL` / `OPENFGA_STORE_ID` / `OPENFGA_MODEL_ID` | filled by bootstrap; server boot-asserts them |
| `MEILI_HOST` / `MEILI_MASTER_KEY` | search; the server derives scoped tenant tokens |
| `S3_*` + `AWS_*_CHECKSUM_*` | SeaweedFS default; set endpoint/keys for S3 or R2 |
| `OIDC_SECRET_ENC_KEY` | **required**; AES-256 key for tenant OIDC secrets at rest |
| `GUEST_TOKEN_SECRET` / `GUEST_TOKEN_TTL_SECONDS` | share-link token signing; short TTL bounds the revocation window |
| `SMTP_*` / `EMAIL_FROM` | leave `SMTP_HOST` empty to disable email (see [Without a mail server](#without-a-mail-server)) |
| `WKS_PUBLIC_BASE_URL` | this workspace's address, used for links in mail. The compose bundle and the Helm chart set it to your site host. With several workspaces and no `WKS_TENANT_URL_TEMPLATE`, it is the zone the workspace's name is put in front of. Unset, mention and digest mail is not sent |
| `PLANTUML_RENDER_URL` | optional Kroki-compatible base URL; unset → PlantUML fences degrade to source |
| `METRICS_TOKEN` / `METRICS_PORT` | Prometheus `/metrics` on its own listener (default port 9464, never published by the ingress); unset token = metrics off, said at boot — see Operations |

## Upgrading

Before any upgrade:

1. Read the [changelog](../CHANGELOG.md) of every version between yours and the
   new one. A step you have to take first is at the top, under "Before you upgrade". You can skip versions:
   the database migrations of all of them run in order.
2. Back up Postgres (the app database and the OpenFGA database), the object storage, and your secrets
   (`.env`, or the Kubernetes Secrets). Migrations only go forward, so the way back to an older version is
   to restore this backup.
   If you go back to 0.4.1 with Docker Compose, `docker compose up -d` can stop with "server is unhealthy".
   Wait 30 seconds and run it again.

Expect a short interruption while the services restart. Sessions are kept in Postgres, so nobody has to sign
in again, except once after the first upgrade to 0.4.2 or later: older versions kept sessions in Valkey.

### Docker Compose

In the directory with your `.env`, replace `X.Y.Z` with the new version:

```bash
V=X.Y.Z
for f in docker-compose.yml Caddyfile .env.example install.sh; do
  curl -fsSLO "https://raw.githubusercontent.com/wikistead/wikistead/v$V/deploy/compose/$f"
done
sed -i.bak "s/^WIKISTEAD_VERSION=.*/WIKISTEAD_VERSION=$V/" .env
./install.sh
docker compose restart proxy
```

- The download replaces those four files and leaves `.env` alone. Keep changes of your own in a
  `docker-compose.override.yml`; if you edited the `Caddyfile`, carry your edit over.
- `install.sh` keeps every secret that is already set, generates any the new version adds, starts the new
  images and waits until the server is healthy. The `migrate` step updates the database before the new
  server starts, and the server updates the authorization model itself.
- The proxy reads its `Caddyfile` only when it starts, hence the restart.

### Helm

```bash
helm upgrade wikistead oci://ghcr.io/wikistead/charts/wikistead \
  --namespace wikistead --version X.Y.Z -f my-values.yaml
kubectl -n wikistead rollout status deployment/wikistead-server
kubectl -n wikistead rollout restart deployment/wikistead-collab
```

Pass the same values you installed with (`helm get values wikistead -n wikistead` prints them). The chart
version is the product version and selects the matching images; if your values set `image.tag` or a
`digest`, change those too. The chart migrates the database in a Job right after it applies the new
manifests, and `helm upgrade` fails if that Job fails; the server updates the authorization model itself.
`collab` reads that model once, when it starts, and may have started before the server was done; the last
command makes it read the new one.

### Your own manifests

Run the migration command from the new server image (see [Production](#production-kubernetes)), then roll
`server`, `collab` and `web` to the same version. None of the images needs root or a writable root file
system: `server` and `collab` run as uid 1000 and `web` as uid 101, which writes only under `/tmp`. They
listen on 4000, 4100 and 8080. If you set `OPENFGA_MODEL_ID` yourself, `collab` uses it as
given: change it to the id after `model=` in the server's `openfga-resolve:` start-up line, or remove the
variable, and restart `collab`.

## Operations

- **Upgrades**: see [Upgrading](#upgrading) above.
- **Meilisearch 1.10 → 1.13** (the release that adds related pages): v1.13 cannot open a v1.10
  database and has no dumpless upgrade from it, so the shipped manifests start it
  on a fresh path in the same volume (`MEILI_DB_PATH=/meili_data/data.ms-v1.13`).
  The index is a projection of Postgres: run migrations (one enqueues a reindex of
  every live page) and the server's outbox worker rebuilds it — or drain it at once
  with `pnpm search:sync`. Search returns fewer results until the rebuild finishes.
  Delete the old `/meili_data/data.ms` afterwards to reclaim the space.
- **Backups**: see [Backing up and restoring](#backing-up-and-restoring) below.
- **Version**: `GET /api/healthz` answers `{"ok":true,"version":"X.Y.Z"}` — the release the server
  runs, the same version the account menu shows at its foot and MCP's `initialize` reports as
  `serverInfo.version`. A workspace admin also sees the commit (`GET /api/admin/version`). Images built
  from a release carry the commit; a local build shows the version alone.
- **Health**: `GET /api/healthz` answers 200 while the server process is up (the liveness
  probe). `GET /api/readyz` answers 200 only when the server reaches Postgres, OpenFGA
  and Valkey, and 503 naming which one failed otherwise (the readiness probe). Search does
  not decide it: while the search engine is down, pages open, save and publish as usual,
  search says it is unavailable, and the index catches up afterwards. Watch `deps.search`
  in the answer or the `search_up` metric (1 or 0). `/api/readyz` also answers 503, with
  `deps.requests: false`, when every database connection for requests has been in use for 30
  seconds without one coming back. The metrics `db_request_connections_in_use`,
  `db_request_connections_max` and `db_request_connection_timeouts_total` show the same.
- **Metrics**: `server` exposes Prometheus text on **its own listener**,
  `:9464/metrics` (`METRICS_PORT`), bearer-gated by `METRICS_TOKEN`. It is a separate
  port on purpose: the ingress publishes only the API port, so the exposition is
  reachable from inside your cluster or network and nowhere else. Leave the token
  unset and the route does not exist — the server logs `metrics: disabled` at boot
  so you can tell that state from a wrong token. To scrape:

  ```yaml
  scrape_configs:
    - job_name: wikistead
      bearer_token: <the METRICS_TOKEN value>
      static_configs: [{ targets: ["server:9464"] }]
  ```

  Labels never carry a workspace, member, page or space identifier — only the route
  template, method and status class — so the exposition is safe to ship to a shared
  Prometheus. The Helm chart mints `metrics-token` into its generated secret; with
  your own manifests, add a `metrics-token` key to the Secret the server reads (it is optional). The
  compose profile does not publish the port; add one to `docker-compose.override.yml`
  if your Prometheus is outside the compose network.
- **Tracing**: `server` speaks OpenTelemetry, off by default. Set
  `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://tempo:4318`, any OTLP/HTTP
  collector — Jaeger, Tempo, or a vendor's OTLP ingest) and it exports one span
  per request with child spans for the tenant connection acquire, OpenFGA,
  Meilisearch, object storage and the outbox drains (individual SQL statements
  are not spans yet). With the variable unset nothing is loaded and nothing is
  recorded — the boot log says `[tracing] disabled` so a mistyped variable name
  is visible. Spans carry route templates, never tenant, user or page
  identifiers. `OTEL_SERVICE_NAME` (default: the product name plus `-server`)
  and `OTEL_EXPORTER_OTLP_HEADERS` apply. The server honours an inbound W3C
  `traceparent` header, the standard behaviour — which also means any client
  can mark its own requests as not-sampled, or join a trace id of its choosing;
  strip the header at your edge for traffic you do not trust.
- **Error reporting**: every process — `server`, `collab`, the operator
  console, the migration runner and each scheduled job — can report errors to a
  Sentry project, off by default. Set `SENTRY_DSN` (optionally
  `SENTRY_ENVIRONMENT` and `GIT_SHA`, the release name) in each one's
  environment and unhandled exceptions, 5xx responses, errors the code logs,
  background-job failures and a job that exits non-zero are reported; 4xx
  responses and refused connections are not, and no traces are sent. With the variable unset the SDK is never loaded and nothing leaves
  the process — the boot log says `[error-tracking] disabled`. Every event is
  stripped before it is sent: no request bodies, cookies, headers, query
  strings, email addresses, IP addresses or page content, and a workspace shows
  up only as an opaque id tag. Self-hosted Sentry works the same way; point the
  DSN at it.
- **Request logs**: `server`, `web` and the shipped Caddyfile log the method, path
  and status of a request, never the client's address, the query string (sign-in,
  invitation and password-reset links carry their secret there) or the id of a
  share link, which is all it takes to open one. `collab` logs no requests. A proxy you run
  yourself, such as the ingress controller in front of the Helm chart, has its own
  log format and usually records all three; set it to match if that matters to you.
- **Pre-production gate**: before going live, walk the items that can only be
  verified in a real environment — cookie scoping across tenant subdomains,
  XFF trust, WS timeouts, noindex behaviour, and rate-limit fan-out across
  replicas.

### Backing up and restoring

Three things hold your data. Back them up together, and keep a copy on another machine:

- **Postgres**: pages, history, comments, members and settings (the `app` database) and permissions (the `openfga`
  database).
- **Object storage**: uploaded files and images.
- **`.env`** (or the Kubernetes Secrets): without `OIDC_SECRET_ENC_KEY`, the secrets stored in the database cannot
  be read.

The search index is not needed, because it is rebuilt from Postgres. On Kubernetes, use the backup function of your
Postgres and of your object storage. With the Docker Compose bundle, run this in the directory with your `.env`. The
site is down while it runs:

```bash
docker compose stop
docker run --rm --volumes-from "$(docker compose ps -aq postgres)" -v "$PWD:/backup" postgres:16 \
  tar czf /backup/pgdata.tgz -C /var/lib/postgresql/data .
docker run --rm --volumes-from "$(docker compose ps -aq seaweedfs)" -v "$PWD:/backup" postgres:16 \
  tar czf /backup/files.tgz -C /data .
docker compose start
```

Keep `pgdata.tgz`, `files.tgz` and `.env`. Anyone who has them can read everything, so store them accordingly.

To restore, put the three files and the bundle's `docker-compose.yml`, `Caddyfile` and `install.sh`, in the version
you backed up, into an empty directory. First check that no data of this project is left on the machine. This must
print nothing:

```bash
docker volume ls -q --filter "label=com.docker.compose.project=$(docker compose config | sed -n 's/^name: //p')"
```

If it prints volumes, this machine already has an installation. Restore on another machine rather than writing over
them. Then:

```bash
docker compose create postgres seaweedfs
docker run --rm --volumes-from "$(docker compose ps -aq postgres)" -v "$PWD:/backup" postgres:16 \
  tar xzf /backup/pgdata.tgz -C /var/lib/postgresql/data
docker run --rm --volumes-from "$(docker compose ps -aq seaweedfs)" -v "$PWD:/backup" postgres:16 \
  tar xzf /backup/files.tgz -C /data
./install.sh
docker compose run --rm server node dist/scripts/erasure-journal-replay.js
docker compose run --rm server node dist/search-sync.js --all
```

The command after `./install.sh` signs everybody out, because the backup can hold sessions that were ended after it
was made. If your object storage is newer than the database backup, it also repeats the permanent deletions made
since. On Kubernetes, run the same `node` command in a pod with the server's image and environment. Let people use
the site only after it has finished.

Open a few pages and a file to check the result.

Try a restore once before you depend on it.

### Changing passwords

These steps are for the Docker Compose bundle. Use letters and digits only, because some of the values become
part of a URL (`openssl rand -hex 32` makes a suitable one). Copy `.env` somewhere safe first. Applying a
change restarts the services, so expect a short interruption.

**Database passwords** (`POSTGRES_PASSWORD` for the role `postgres`, `POSTGRES_APP_PASSWORD` for the role `app`).
Postgres keeps its own copy, so change it there and in `.env`:

1. Set it in the database. The command asks for the new password twice:

   ```bash
   docker compose exec postgres psql -U postgres -c '\password postgres'   # POSTGRES_PASSWORD
   docker compose exec postgres psql -U postgres -c '\password app'        # POSTGRES_APP_PASSWORD
   ```

2. Put the same value in `.env` and run `./install.sh`.

If you edited `.env` first, `install.sh` stops and says which password the database refused. The site is down until
you put the old value back or do step 1, and then run `./install.sh` again.

**The other values** need only the edit in `.env` and `./install.sh`:

| Variable | What changes |
|---|---|
| `MEILI_MASTER_KEY` | Nothing else. The search index is kept. |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Nothing else with the bundled file store. With your own S3 service, change them there first. |
| `GUEST_TOKEN_SECRET` | Share links keep working. A guest who is editing may have to reload the page, and unsubscribe links in emails already sent stop working. |

**Do not change `OIDC_SECRET_ENC_KEY`.** It encrypts the client secrets of sign-in connections, authenticator-app
secrets, webhook secrets, invitation links and AI provider keys, and there is no command that encrypts them again
under a new key. With a value that can read none of them, the server refuses to start and says so in its log. Put the
old value back and run `./install.sh` again.

#### If OIDC_SECRET_ENC_KEY is lost

Without the old value, the secrets it encrypted cannot be recovered. Pages, files, accounts and passwords are not
affected. To continue with a new value:

1. Set a new `OIDC_SECRET_ENC_KEY` in `.env` (`openssl rand -base64 32`). The database must be running
   (`docker compose up -d postgres`).
2. Remove the unreadable secrets. This turns off authenticator apps for every member, and deletes invitation links,
   webhooks and AI provider keys:

   ```bash
   docker compose exec -T postgres psql -U postgres -d app --single-transaction -v ON_ERROR_STOP=1 <<'SQL'
   DELETE FROM member_factors WHERE kind = 'totp';
   DELETE FROM invite_links;
   DELETE FROM webhooks;
   DELETE FROM ai_provider_configs;
   UPDATE tenant_oidc SET client_secret_enc = NULL;
   SQL
   ```

3. Run `./install.sh`. Then set up authenticator apps and invitation links again, and enter the client secret of each
   sign-in connection, the webhooks and the AI provider keys again.

To start the server without removing anything, for example to look at the site first, set
`WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD=true` in `.env` (with Helm, in `extraEnv`). Until step 2 is done, members with an
authenticator app can sign in only with a recovery code.

### Maintenance commands

The server image carries these commands as compiled scripts. Run one with the deployment's
environment, for example `docker compose run --rm server node dist/scripts/storage-gc.js`. From a
source checkout with the same `.env`, run `pnpm --filter @wikistead/server <name>` instead.

| Name | Script in the image | What it does |
|---|---|---|
| `migrate` | `dist/migrate.js` | Applies database migrations. With `--ensure-roles`, it only creates or checks the database roles. |
| `search:sync` | `dist/search-sync.js` | Drains the search outbox into Meilisearch now, instead of waiting for the server. With `--all`, queues every page first, which rebuilds the index (after a restore, for example). |
| `revisions:gc` | `dist/scripts/revisions-gc.js` | Deletes stored revision copies that no revision points at. With `--prune-retention`, it also prunes revisions past retention. The Helm chart runs it on a schedule. |
| `storage:gc` | `dist/scripts/storage-gc.js` | Removes attachments whose upload never finished, and old soft-deleted attachments. |
| `storage:purge-inventory` | `dist/scripts/storage-purge-inventory.js` | Finds stored objects left behind before deletions were queued. Dry run by default; `--execute` queues them for deletion. |
| `attachment-orphan-count` | `dist/scripts/attachment-orphan-count.js` | Counts unreferenced attachments and old revisions. Deletes nothing. |
| `page-parents:repair` | `dist/scripts/page-parents-repair.js` | Finds pages whose permission data does not match the page tree. Changes nothing by default; `--apply` repairs them. Run it once after upgrading to the release that adds it. |
| `orphan:sweep` | `dist/scripts/orphan-claim-sweep.js` | Ends expired claims on orphaned drafts and removes their temporary grant. |
| `fga:orphans` | `dist/scripts/orphan-tuple-count.js` | Counts permission tuples that point at deleted objects. |
| `workspace-removal:sweep` | `dist/scripts/workspace-removal-sweep.js` | Removes workspaces whose thirty-day removal grace period has ended. The Helm chart runs it on a schedule. |
| `erasure:replay` | `dist/scripts/erasure-journal-replay.js` | The step after a database restore, before the workspace is reopened: ends every session and replays the erasure journal. |
| `ledger:verify` | `dist/audit/operator-ledger-cli.js` | Reads, verifies and exports the operator ledger. |
| `operator-ledger:drain` | `dist/scripts/operator-ledger-drain.js` | Appends queued operator-ledger entries. Run it every 15 minutes. |
| `operator:console` | `dist/operator/main.js` | Starts the optional read-only operator console, a separate process on `PORT`. It refuses to start until every `OPERATOR_CONSOLE_*` variable and `OPERATOR_DATABASE_URL` are set. |
| `tenant:local-admin` | `dist/scripts/local-admin.js` | Creates a local administrator for a workspace, or restores one. See [Making the first admin from the command line](#making-the-first-admin-from-the-command-line). |
| `tenant:login-methods` | `dist/scripts/login-methods.js` | Shows or changes a workspace's sign-in methods. |
| `connections:report` | `dist/scripts/connection-report.js` | Lists who may manage sign-in connections without being an administrator, and which connections were edited after they were created. Changes nothing. |
| `tenant:oidc-disable` | `dist/scripts/oidc-disable.js` | Turns off a workspace's own OIDC sign-in when its identity provider is broken. |
| `tenant:reset` | `dist/scripts/tenant-reset.js` | Empties a workspace. Its members and sign-in settings stay. |
| `openfga:forget-store-binding` | `dist/scripts/forget-openfga-store-binding.js` | Lets the server resolve its OpenFGA store again at the next start. Deletes no store or tuple. |

The header comment of each script under `apps/server/src/` lists its arguments and flags.

## Where the user documentation lives

This file is the deployment guide. The end-user documentation
(getting started, editor guide, feature docs) is at <https://docs.wikistead.com>.
