# syntax=docker/dockerfile:1
# Server image.
#
# The build context names the workspace packages the server depends on, one by one. Never copy the whole
# packages/ directory: the image needs only these, and anything else would end up in it.
#
# The final stage holds built output only: compiled JavaScript, production dependencies, the database
# migrations, the authorization model and the license files. scripts/check-image-contents.mjs lists the
# image and refuses anything else.
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /repo
# The lockfile travels too. Without it every dependency re-resolves to the newest match of its range, and
# the image compiles against different versions than the repository pins.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/types ./packages/types
COPY packages/hooks ./packages/hooks
COPY packages/auth ./packages/auth
COPY packages/authz ./packages/authz
COPY packages/entitlements ./packages/entitlements
COPY packages/events ./packages/events
COPY packages/macro-render ./packages/macro-render
COPY packages/extensions ./packages/extensions
COPY packages/i18n-shared ./packages/i18n-shared
COPY apps/server ./apps/server
# Tests, and the check of a new deployment over HTTP, which runs from a checkout.
RUN rm -rf apps/server/src/__tests__ apps/server/src/deploy
# Maintenance scripts that no published version needs: three one-time conversions of data older than the
# first release, and a move to a separate database schema that migrations do not reach.
RUN cd apps/server/src/scripts && rm migrate-editor.ts revisions-backfill.ts revisions-size-backfill.ts promote-tenant.ts
# Frozen: a package.json change without a matching lockfile update fails the build.
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @wikistead/server... build
# A self-contained production tree: the server and its workspace packages (each limited to the files its
# package.json lists) with production dependencies only.
RUN pnpm --filter @wikistead/server deploy --prod /out
# Source maps, type declarations, documentation and hidden directories are not needed at run time, in this
# project's packages or in third-party ones. Tests that sit beside the code they test are compiled with it;
# they are removed from this project's own output.
RUN find /out -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \) -delete \
 && find /out/dist /out/node_modules/.pnpm/@wikistead+*/node_modules/@wikistead -type d -name __tests__ -prune -exec rm -rf {} + \
 && find /out/dist /out/node_modules/.pnpm/@wikistead+*/node_modules/@wikistead -type f \( -name '*.test.js' -o -name '*.spec.js' \) -delete \
 && find /out -type f \( -iname '*.md' -o -iname '*.markdown' -o -iname '*.mdx' \) \
      ! -iname 'licen[cs]e*' ! -iname 'notice*' ! -iname 'copying*' -delete \
 && find /out -mindepth 1 -type d -name '.*' ! -name .bin ! -name .pnpm -prune -exec rm -rf {} +
# The release this image is, read by build-info.ts beside the package. The version is the repository's
# package.json, which the release commit sets to the tag the image is built from.
RUN node -e "const fs=require('fs');fs.writeFileSync('/out/build-info.json',JSON.stringify({version:require('./package.json').version,commit:null}))"

# The base the final image starts from, as its own stage so the image check can list it.
FROM node:22-slim AS runtime-base

FROM runtime-base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
# The schema travels with the code that expects it: an operator holding only this image can create and
# migrate a database. migrate.js looks for it beside the package.
COPY infra/db/migrations/*.sql /app/migrations/
# The raw checksums recorded before checksums ignored comments. Without it, a database migrated by an older
# image would refuse any migration file whose comments differ from the copy it applied.
COPY infra/db/migrations/legacy-checksums.json /app/migrations/legacy-checksums.json
# The authorization model the server resolves its store against. It may not differ from the one this code
# was built with, so it ships beside the package and has no override.
COPY infra/openfga/model.fga /app/model.fga
COPY LICENSE NOTICE /app/
EXPOSE 4000
# The base image's `node` user, by number so Kubernetes can check runAsNonRoot. Nothing in /app needs to be
# written.
USER 1000:1000
CMD ["node", "dist/index.js"]
