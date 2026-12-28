# syntax=docker/dockerfile:1
# Collaboration server image.
#
# The build context names the workspace packages collab depends on, one by one. Never copy the whole
# packages/ directory: the image needs only these, and anything else would end up in it.
#
# The final stage holds built output only: compiled JavaScript, production dependencies and the license
# files. scripts/check-image-contents.mjs lists the image and refuses anything else.
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /repo
# The lockfile travels too, and the install is frozen: a package.json change without a matching lockfile
# update fails this build instead of quietly re-resolving.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/types ./packages/types
COPY packages/hooks ./packages/hooks
COPY packages/auth ./packages/auth
COPY packages/authz ./packages/authz
COPY packages/macro-render ./packages/macro-render
COPY apps/collab ./apps/collab
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @wikistead/collab... build
# A self-contained production tree: collab and its workspace packages (each limited to the files its
# package.json lists) with production dependencies only.
RUN pnpm --filter @wikistead/collab deploy --prod /out
# Source maps, type declarations, documentation and hidden directories are not needed at run time, in this
# project's packages or in third-party ones. Tests that sit beside the code they test are compiled with it;
# they are removed from this project's own output.
RUN find /out -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \) -delete \
 && find /out/dist /out/node_modules/.pnpm/@wikistead+*/node_modules/@wikistead -type d -name __tests__ -prune -exec rm -rf {} + \
 && find /out/dist /out/node_modules/.pnpm/@wikistead+*/node_modules/@wikistead -type f \( -name '*.test.js' -o -name '*.spec.js' \) -delete \
 && find /out -type f \( -iname '*.md' -o -iname '*.markdown' -o -iname '*.mdx' \) \
      ! -iname 'licen[cs]e*' ! -iname 'notice*' ! -iname 'copying*' -delete \
 && find /out -mindepth 1 -type d -name '.*' ! -name .bin ! -name .pnpm -prune -exec rm -rf {} +

# The base the final image starts from, as its own stage so the image check can list it.
FROM node:22-slim AS runtime-base

FROM runtime-base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
COPY LICENSE NOTICE /app/
EXPOSE 4100
# The base image's `node` user, by number so Kubernetes can check runAsNonRoot. Nothing in /app needs to be
# written.
USER 1000:1000
CMD ["node", "dist/index.js"]
