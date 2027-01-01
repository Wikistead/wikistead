<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
  <img src=".github/assets/logo-light.svg" alt="" width="76" height="76">
</picture>

# Wikistead

**A wiki for the age of AI**

A self-hosted Markdown wiki with live editing, free single sign-on, page permissions, Vim mode and an MCP server.

**[Try the demo](https://wikistead.com/demo/)** · [Website](https://wikistead.com) · [Documentation](https://docs.wikistead.com) · [Self-hosting](docs/self-hosting.md) · [API reference](docs/api-reference.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

[![Release](https://img.shields.io/github/v/release/wikistead/wikistead)](https://github.com/wikistead/wikistead/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/wikistead/wikistead/ci.yml?branch=main&label=CI)](https://github.com/wikistead/wikistead/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/wikistead/wikistead)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/film-dark.webp">
  <img src=".github/assets/film-light.webp" width="900" alt="Half a minute in a workspace called Sample. A page with a warning, a diagram, a table and tasks. A diagram added with a slash command and typed in place. A share link that can edit, opened without an account, where a guest types next to a member's named cursor. Two people adding a box to a shared architecture sketch. A word changed in Vim mode.">
</picture>

</div>

## Features

- Share a page or a space by link: people view or edit without an account.
- Live editing by several people, with named cursors and shared drawings.
- One editor for preview and source, saved as plain Markdown, with an optional Vim mode.
- Mermaid, Excalidraw, math, tables, callouts and task lists render where you type.
- Permissions per space and per page, with groups and roles.
- Sign in with a password, passkeys or any OpenID Connect provider, with two-factor login.
- Search that only shows what you may open, and page history with diffs and restore.
- An API and an MCP server, held to the same permission checks as a person.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/still-editor-dark.png">
    <img src=".github/assets/still-editor-light.png" width="270" alt="Editing the page Incident response, with the page tree of the Engineering space on the left and a warning, a diagram, a table and tasks in the page.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/still-sharing-dark.png">
    <img src=".github/assets/still-sharing-light.png" width="270" alt="The Share dialog of the page Release plan: who has access, the access that comes from the space, and a share link that can edit.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/still-search-dark.png">
    <img src=".github/assets/still-search-light.png" width="270" alt="Search results for the word release: four pages with excerpts, and a preview of the first one beside them.">
  </picture>
</p>

## Before you install

- **What runs**: Wikistead itself (web, server and real-time editing), plus Postgres, Valkey, OpenFGA, Meilisearch,
  SeaweedFS and Caddy. There is no single-container or SQLite version.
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
curl -fsSL https://github.com/wikistead/wikistead/releases/latest/download/wikistead.tar.gz | tar xz
cd wikistead && ./install.sh
```

- `install.sh` starts Wikistead and prints the address to open and a one-time setup token.
- Open **https://localhost/setup** and accept the certificate warning, also once at **https://s3.localhost** (an error
  page there is normal), or images will not load.
- Enter the token, name the workspace and create the first administrator.
- Your own domain (`./install.sh wiki.example.com`), other setups and building from source: see
  [Self-hosting](docs/self-hosting.md#quickstart-single-host-one-command).

## Also included

- A share link can have an expiry and a password. Revoking it disconnects the guests who came through it.
- More blocks: columns, tabs, details, page transclusion, embeds, and PlantUML through a service you run (off by default).
- Comments, mentions, watches and notifications.
- Pages and spaces can be published to the web; this is off by default.
- Import from Confluence, Notion, Obsidian, Docmost, Outline and Word.
- Export a page as Markdown or HTML, or a whole space as an archive you can import back.
- One workspace by default. One deployment can also host several, kept apart by row-level security in Postgres; that
  needs a wildcard domain and is off unless you turn it on.
- Twelve interface languages: English, Japanese, German, Spanish, French, Italian, Korean, Dutch, Brazilian
  Portuguese, Russian, Ukrainian and Simplified Chinese. All except English and Japanese are machine translations that
  no native speaker has reviewed yet.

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
The maintainer decides what is built and what is released. A version is tagged only after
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
