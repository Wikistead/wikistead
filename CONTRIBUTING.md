# Contributing to Wikistead

Wikistead is open source, but it does not accept outside pull requests at this time. A pull request
from outside the project is closed without review. The code stays under one author while the project
is young, which keeps its licensing simple. This file will say so if the policy changes.

## Issues are welcome

Bug reports, feature requests and questions are welcome as
[issues](https://github.com/wikistead/wikistead/issues/new/choose).

- For a bug, give the steps to reproduce, what you expected, what happened, the version and your
  environment.
- For a feature request, describe the problem you want to solve.

Do not report a security vulnerability in a public issue. [SECURITY.md](SECURITY.md) explains how to
report one privately.

## Running it from source

```bash
cp .env.example .env
cp apps/web/.env.example apps/web/.env.local   # web → API on dev.localhost (tenant routing)
pnpm install
pnpm dev:up                                    # middleware + first-run bootstrap
pnpm dev                                       # server, collab and web on the host
```

`pnpm dev:up` is `docker compose up -d` plus `dev:setup`, which builds the workspace packages
(a fresh clone has no `dist/`, and the seed imports one of them), migrates and seeds the
application database (a demo tenant, space and page) and creates the OpenFGA store and
authorization model. Running `pnpm dev` without it leaves you on an empty database with no
authorization model, which looks like a broken app. The bootstrap is idempotent and
first-run-only: OpenFGA persists to Postgres, so a restart never needs it again — only
`docker compose down -v` does.

Then open **http://dev.localhost:5173/p/demo**. The API resolves the tenant from the `Host` header,
and the web app calls a relative `/api` — the dev server proxies it (the proxy table is generated
from `infra/routes/origin-routes.mjs`). The host matters, not the port: `localhost:5173` and
`dev.localhost:5173` resolve to different tenants.

To run the whole product in containers instead — web, server, collab and a reverse proxy on one
origin — `docker compose --profile apps up -d --build`, then open **https://dev.localhost**. That
profile pins `NODE_ENV=production`, so the `dev-token` bearer the dev server accepts does not work
there, and the certificate is Caddy's internal one until you `caddy trust` it.

### Checks

```bash
pnpm build && pnpm typecheck && pnpm license:check
pnpm setup:server-test        # server integration tests get their own stack: separate
pnpm test                     # containers, ports and volumes — dev data is never touched
pnpm teardown:server-test     # optional
```

The server suite runs against a real Postgres and a real OpenFGA, not fakes;
`apps/server/vitest.config.mts` points it at that isolated stack. Set it up once — the
containers persist between runs.
