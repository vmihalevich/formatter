# formatter — one Node process serves the generated site and the API.
#
# Base: node:24-alpine, the stack default (../../_infra/README.md). Here it is
# the right base rather than a compromise, because this project has no native
# module at all: the rate-limit counters use `node:sqlite`, which is built into
# Node 24, and every formatter it can reach for (terser, clean-css, js-beautify,
# html-minifier-terser) is pure JavaScript. Nothing needs glibc prebuilds and
# nothing is compiled at install time, so the reason bookworm-slim exists in
# this stack does not apply. Alpine also wins on the property that matters most
# for this particular service: the image, and the process inside it, idle small.

# ── build ────────────────────────────────────────────────────────────────────
# node is needed to install and to generate dist/, and for nothing after that.
FROM node:24-alpine AS build
WORKDIR /app

# Manifests first: editing a template must not invalidate the install layer.
COPY package.json package-lock.json ./

# `ci`, not `install`: the lock is committed and is the only reason two builds
# of the same commit produce the same image. `--omit=dev` covers both jobs at
# once — package.json declares no devDependencies, and the build script is plain
# Node — so the tree installed here is exactly the tree the runtime stage copies,
# with nothing to prune and nothing to rebuild afterwards.
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .

# web/template + web/i18n + web/assets + public/ -> dist/: 24 pages (twelve
# languages x two) with the strings already substituted, plus the assets and the
# SEO files. The server serves dist/ and never web/, so this step is not
# optional — without it the image starts and answers every page with a 404.
RUN npm run build

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:24-alpine
WORKDIR /app

ENV NODE_ENV=production
ENV FORMATTER_PORT=3050

# The SQLite file with the per-IP counters lives here and a named volume is
# mounted over it (see compose.stack.yaml). Creating the directory in the image
# with the right owner is what makes Docker hand a *fresh* volume to `node`: a
# volume initialised from a root-owned path stays root-owned, and the first
# request would then fail on a database the process cannot open.
RUN mkdir -p /app/data && chown node:node /app/data

# Four things, and deliberately nothing else. web/, scripts/, test/, the lockfile
# and the markdown are all build-time or repository-time material; none of them is
# read while the service runs, and every one of them left in here would be a file
# that has to be rebuilt into the image for a change that cannot reach production.
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node --from=build /app/src ./src
COPY --chown=node:node --from=build /app/package.json ./package.json

VOLUME /app/data
EXPOSE 3050

# Never root. Nothing in here needs a privileged port or a host path: the edge
# terminates TLS and reaches this container by name on 3050.
USER node

# busybox `wget` is already in the image — alpine ships no curl, and a
# healthcheck that has to install its own tool is a healthcheck that fails as an
# outage the first time a mirror is slow. /api/v1/health is the one route with no
# rate limit, on purpose: a check that spent a request would eventually 429
# itself and report a healthy service as down. Shell form so FORMATTER_PORT is
# read from the environment rather than frozen at build time.
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${FORMATTER_PORT:-3050}/api/v1/health" >/dev/null || exit 1

# No process manager, no init, no shell wrapper, nothing preloaded. This service
# sits unused for days at a time and the whole design — lazy `import()`, a
# built-in SQLite, a single process — exists so that idling costs one bare Node
# heap. A supervisor in front of it would double that for nothing it can do here,
# and PID 1 has to be node regardless: compose sends SIGTERM on every deploy, and
# a shell in between swallows it and turns a clean stop into a ten-second kill.
#
# --max-old-space-size is the one flag that earns its place, and it costs nothing
# at idle: it is a ceiling, not a reservation, so the heap still starts small and
# grows only if something asks it to. The formatters run in two worker
# threads with heap limits of their own, 48 and 192 MB (src/engines/pool.mjs), so a
# pathological 2 MB source costs one 422 for one caller. The main thread only
# moves requests and files; 112 MB keeps the three heaps together under the 384 MB
# container limit, so the kernel never OOM-kills the process.
CMD ["node", "--max-old-space-size=112", "src/server.mjs"]
