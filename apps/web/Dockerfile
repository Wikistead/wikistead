# syntax=docker/dockerfile:1
# Web image: the single-page app's built static files, served by nginx. There is no Node.js at run time.
# nginx.conf serves index.html for every application path (client-side routing) and the CORS header the
# sandboxed PDF viewer frame needs to load its module scripts.
#
# The build context names the workspace packages the app depends on, one by one. Never copy the whole
# packages/ directory: the app needs only these, and anything else would bloat the build context.
#
# The build stage runs on the builder's platform: its output is static files, identical for every target, so
# an arm64 image does not run vite under emulation. Only the nginx stage is per target.
FROM --platform=$BUILDPLATFORM node:22-slim AS build
RUN corepack enable
WORKDIR /repo
# The lockfile travels too, and the install is frozen: a package.json change without a matching lockfile
# update fails this build instead of quietly re-resolving.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/macro-render ./packages/macro-render
COPY packages/extensions ./packages/extensions
COPY packages/i18n-shared ./packages/i18n-shared
COPY apps/web ./apps/web
# The development proxy is generated from the origin route table, and vite.config.ts imports it while
# building too.
COPY infra/routes ./infra/routes
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @wikistead/web... build
# Built output only: no source maps or documentation, whatever a dependency copied into the bundle.
RUN find apps/web/dist -type f \( -name '*.map' -o -iname '*.md' -o -iname '*.markdown' -o -iname '*.mdx' \) \
      ! -iname 'licen[cs]e*' ! -iname 'notice*' ! -iname 'copying*' -delete

# The base the final image starts from, as its own stage so the image check can list it.
FROM nginx:alpine AS runtime-base

FROM runtime-base AS runtime
# nginx runs as its own user (uid 101) on port 8080, set up like nginxinc/nginx-unprivileged: no `user`
# directive and the pid file under /tmp. The temporary directories are set in nginx.conf. The last two commands fail
# the build if the base image's configuration no longer has the lines edited here.
RUN sed -i -e '/^user  *nginx;/d' -e 's,^pid .*;,pid /tmp/nginx.pid;,' /etc/nginx/nginx.conf \
 && grep -qx 'pid /tmp/nginx.pid;' /etc/nginx/nginx.conf \
 && ! grep -q '^user ' /etc/nginx/nginx.conf
# Replaces the base image's own value.
LABEL maintainer="Wikistead"
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
# The security headers nginx.conf includes in every block that adds a header.
COPY apps/web/security-headers.conf /etc/nginx/wikistead/security-headers.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY LICENSE NOTICE /usr/share/licenses/wikistead/
EXPOSE 8080
USER 101:101
