<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
  <img src=".github/assets/logo-light.svg" alt="" width="76" height="76">
</picture>

# Wikistead

**Share a link, write together.**

A self-hosted Markdown wiki with live editing, free single sign-on, page permissions, Vim mode and an MCP server.

[Website](https://wikistead.com) · [Documentation](https://docs.wikistead.com) · [Self-hosting](docs/self-hosting.md) · [API reference](docs/api-reference.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

<br>

<img src=".github/assets/tour.gif" alt="Half a minute of Wikistead from a guest's seat: a share link opens straight into the page, a teammate's labelled cursor types alongside, a slash command drops in a table, a Mermaid diagram is typed and renders in place, two people draw on the same Excalidraw board, and vim mode is switched on without leaving the surface.">

## What makes it different

Send someone a share link and they can **edit with you immediately**, without an account or an
invitation. A link opens one page or one space. It can have an expiry and a password, and revoking it
disconnects the guests who came through it.

Everything is written on **one live-preview surface** over a single CRDT document. Diagrams, tables
and callouts render where you type them while the source underneath stays plain Markdown, so what
you export is what you wrote. Vim users get a real vim mode on that same surface — a keymap toggle,
not a separate editor.

<img src=".github/assets/screenshot-editor.png" alt="A page open in Wikistead: a Mermaid diagram, a callout and a table rendering in place on the editing surface, with the page tree alongside.">

## Features

- **Anonymous real-time co-editing** through share links, with an optional expiry and password.
- **One Markdown surface.** Live preview and source are the same editor; no block format to convert into and out of.
- **Real vim mode** — a keymap toggle, with ex commands and blockwise visual selection.
- **Rich blocks that stay Markdown**: Mermaid, Excalidraw, PlantUML (rendered by a service you run, off by default), KaTeX math, tables, callouts, columns, tabs, details, task lists, page transclusion and embeds.
- **Page permissions** — pages inherit from their space, with per-page overrides, groups and roles. OpenFGA makes the decisions.
- **Sign-in your way** — password, OIDC single sign-on and passkeys, with two-factor authentication.
- **Search that follows permissions** — results are filtered by what the viewer may open, and each hit is checked again before it is shown.
- **History** — revisions, diffs and restore.
- **Publishing** — pages and spaces can be made public, off by default for the whole tenant.
- **Comments, mentions, watches and notifications.**
- **Bring what you have** — import from Confluence, Notion, Obsidian, Docmost, Outline and Word.
- **Export** — a page as Markdown or HTML, or a whole space as an archive you can import back.
- **An API and an MCP endpoint** — scoped API keys, and assistants that read and write pages under the same permission checks a person gets.
- **One workspace by default.** One deployment can also host several workspaces, kept apart by row-level security in Postgres; that needs a wildcard domain and is off unless you turn it on.
- **Twelve interface languages** — English, Japanese, German, Spanish, French, Italian, Korean, Dutch, Brazilian Portuguese, Russian, Ukrainian and Simplified Chinese. All except English and Japanese are machine translations that no native speaker has reviewed yet.

## Before you install

- **Status**: young. The first public release was 0.4.1 in December 2026, and one person maintains the project. Take
  backups, and read the changelog before you upgrade.
- **What runs**: nine containers. Three are Wikistead (web, server and real-time editing); the others are Postgres,
  Valkey, OpenFGA, Meilisearch, SeaweedFS and Caddy. There is no single-container or SQLite version.
- **Size**: an idle installation used about 550 MiB of memory, and its images took 1.8 GB of disk space
  ([how it was measured](docs/self-hosting.md#requirements)).
- **Network**: Caddy takes ports 80 and 443 and handles HTTPS. For a trial on the same machine, `localhost` is enough.
  Otherwise you need a host name and a second one for files, such as `wiki.example.com` and `s3.wiki.example.com`; an
  IP address does not work. If you already run a reverse proxy, see
  [Behind a reverse proxy you already run](docs/self-hosting.md#behind-a-reverse-proxy-you-already-run).
- **Releases**: every version is on the [releases page](https://github.com/wikistead/wikistead/releases), with its
  changes in the [changelog](CHANGELOG.md). [Upgrading](docs/self-hosting.md#upgrading) explains how to move to a newer one.
- **Docker images**: `ghcr.io/wikistead/wikistead-server`, `-web` and `-collab`, for amd64 and arm64. There is also a
  [Helm chart](docs/self-hosting.md#production-kubernetes).
- **Sign-in**: email and password, passkeys, two-factor login, and any OpenID Connect provider, such as Keycloak,
  Authentik, Entra ID or Google. There is no limit on users.
- **Backup**: your data is in Postgres and an S3-compatible file store. The guide has the
  [commands to back up and restore](docs/self-hosting.md#backing-up-and-restoring).

## Getting started

On a machine with Docker and the Compose plugin, with ports 80 and 443 free:

```bash
mkdir wikistead && cd wikistead
for f in docker-compose.yml Caddyfile install.sh; do
  curl -fsSLO "https://github.com/wikistead/wikistead/releases/latest/download/$f"
done
curl -fsSL -o .env.example "https://github.com/wikistead/wikistead/releases/latest/download/example.env"
chmod +x install.sh && ./install.sh             # or ./install.sh wiki.example.com
```

`install.sh` generates the secrets into `.env` (and never overwrites one already set), runs
`docker compose up -d`, waits for the server to be healthy, and prints the address to open with the
one-time setup token. The certificate for `localhost` is the proxy's own, so the browser warns: accept
the warning at **https://localhost/setup** and, once, at **https://s3.localhost** (an error page there is
normal), or images and files will not load. Then enter the token, name the workspace and create the
first administrator. If you would rather fill `.env` yourself, `docker compose up -d`
starts the same stack; it refuses to start while a required secret is empty.

If you were only trying it out, `docker compose down -v` in the same directory removes the containers and deletes all
of its data.

> The stack runs the published images `ghcr.io/wikistead/wikistead-{server,web,collab}`, at the version
> `WIKISTEAD_VERSION` in `.env` names.

### From source

```bash
git clone https://github.com/wikistead/wikistead.git && cd wikistead
cp .env.example .env                          # five secrets must be fresh (docs/self-hosting.md); production won't boot on the samples
cp apps/web/.env.example apps/web/.env.local
pnpm install
pnpm dev:up                                   # middleware + first-run bootstrap (safe to re-run)
docker compose --profile apps up -d --build   # web, server, collab and the reverse proxy
```

Then open **https://dev.localhost**. The proxy serves everything on one origin, which is
what the product assumes — the SPA calls a relative `/api`, so a stack without it answers its own
page to every API call. The certificate is Caddy's internal one, so the browser warns until you run
`caddy trust`; `SITE_HOST=app.example.com docker compose --profile apps up -d` uses a real ACME
certificate instead. A fresh instance sends you to `/setup`; the setup token is in
`docker compose logs server`.

**[docs/self-hosting.md](docs/self-hosting.md)** is the full guide: the secrets to generate, single-host
Docker Compose and what production needs beyond it, reverse-proxy and TLS rules, the configuration
reference, and how to create the first tenant and get into it.

## How it is built

TypeScript throughout — Fastify on the server, React and CodeMirror 6 on the web, Yjs and Hocuspocus
for realtime. Postgres holds the documents, OpenFGA answers every permission question, Meilisearch
serves search, Valkey carries realtime fan-out, and attachments go to any S3-compatible store
(SeaweedFS by default, swappable for R2 or S3).

## Editions

This repository is the open-source edition of Wikistead, licensed AGPL-3.0-only. It is complete on
its own: everything described above runs from this code.

Wikistead Cloud, the hosted service, adds paid modules through the extension interface
(`@wikistead/server/cloud-host` and `registerCloudModules` in `@wikistead/hooks`). Those modules are
not open source and are not in this repository. They add:

- SAML single sign-on and SCIM user provisioning, with an admin view of each member's linked sign-in
  identities
- an audit log with a tamper-evident chain, and an access-transparency log
- page-view analytics
- API keys narrowed to particular spaces and actions
- plans and billing
- custom domains with managed TLS certificates
- Cloud accounts: one sign-in across workspaces, with a workspace switcher
- managed email delivery with bounce and complaint suppression, and the operational pieces of the
  hosted service (site failover, service metrics)

The registration points they use start empty in this repository. Without the modules the matching
routes answer 404 and the admin screens stay hidden.

Pull requests are not accepted at this time (see below).

## AI usage

Wikistead is developed with extensive use of AI coding tools: much of the code is written with them.
The maintainer decides what is built and what is released. Since 0.4.2, a version is tagged only after
the automated tests have passed on that commit. If something is wrong, please open an issue.

AI features inside the app are a separate matter. They are off by default and use your own key.

## Contributing

Wikistead has a [Code of Conduct](CODE_OF_CONDUCT.md). **Security issues** must go through the
private channel described in [SECURITY.md](SECURITY.md) — never a public issue.

Wikistead is open source, but it does not accept outside pull requests at this time. Bug reports,
feature requests and questions are welcome as [issues](https://github.com/wikistead/wikistead/issues/new/choose). [CONTRIBUTING.md](CONTRIBUTING.md)
explains the policy and how to run the project from source.

## License

This repository is **AGPL-3.0-only**. Its dependencies are under permissive licenses such as MIT, Apache-2.0, BSD
and ISC; MPL-2.0 is also allowed, for packages used without changes. CI checks the licenses on every push.

The name and logo are not covered by the code license. See [TRADEMARKS.md](TRADEMARKS.md).

Copyright (C) 2026 4nm1tsu.
