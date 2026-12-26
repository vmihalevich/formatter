# formatter

*[Русская версия](README_ru.md)*

Minify and beautify CSS, JavaScript and HTML — in the browser or over an API.
No account, no key, nothing stored. Live at
**[formatter.nextwell.top](https://formatter.nextwell.top)**.

Everything runs on our own server: CSS, JavaScript and HTML minification and all
three beautifiers (`clean-css`, `terser`, `html-minifier-terser`,
`js-beautify`), in two worker threads with a time budget per request: one for
ordinary files, one for sources over 128 KB, so a big job holds up nobody else's.

The page is available in twelve languages (`en ru tr pl it es fr de uk zh ja ko`)
at `/` and `/{lang}/`, with the documentation at `/docs/` and `/{lang}/docs/`.

## API

Base: `/api/v1`. One process serves both the site and the API.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/v1/minify/{css,js,html}` | minify, JSON response |
| POST | `/api/v1/minify/{css,js,html}/raw` | minify, plain-text response |
| POST | `/api/v1/beautify/{css,js,html}` | beautify, JSON response |
| POST | `/api/v1/beautify/{css,js,html}/raw` | beautify, plain-text response |
| GET | `/api/v1/limits` | what this IP has left, without spending a request |
| GET | `/api/v1/health` | liveness, not rate limited |

Every POST accepts three body shapes: `application/x-www-form-urlencoded` with
an `input` field (the shape minifier APIs conventionally take), `application/json` with `{"input": "…"}`, or a raw
body (`curl --data-binary @file.css`). The cap is **2 MB** per request; over that
is a `413`.

One optional query parameter: `indent=2|4|tab` applies to beautify.

```bash
curl -X POST --data-urlencode 'input=p { color : red }' \
  https://formatter.nextwell.top/api/v1/minify/css/raw
```

Successful responses carry `X-Formatter-Duration`. Errors are JSON in one shape,
on the JSON and the `/raw` forms alike; a syntax error, or a source that runs past
the time budget, is a `422`:

```json
{ "errors": [ { "status": 429, "title": "Too many requests", "detail": "…" } ] }
```

## Rate limits

Per IP, five rolling windows, all enforced together:

| Window | Limit |
| --- | --- |
| second | 2 |
| minute | 50 |
| hour | 500 |
| day | 1000 |
| month | 10000 |

Every rate-limited response reports what is left in each window through
`X-RateLimit-Remaining-Second` … `-Month`; a `429` also carries `Retry-After`.
The counters are kept in SQLite so that restarting the service does not hand
anyone a fresh day.

## Privacy

Your code is sent to our server, processed in memory and dropped. It is never
written to disk and never logged. Pasting, dropping or opening a file on the page
sends it straight away; typing does not. Log lines carry a truncated hash of the IP, the
language, the action, the byte count and the duration, and nothing else.

## Running it locally

Node 24 or newer. There is no build step for the server, and no native module —
`node:sqlite` is built into Node and every formatter is pure JavaScript.

```bash
npm install
npm run build     # web/ -> dist/ : 24 pages plus minified, versioned, precompressed assets. Required before start.
npm start         # http://localhost:3050/
```

`npm run build` is not optional: the server serves `dist/`, never `web/`.

```bash
npm run check     # locale audit + node --check on every .mjs + engine tests + the smoke test
node scripts/bench.mjs   # latency, throughput and memory on a private server, about a minute
```

## Environment

Every variable is optional and has a working default; the file to copy is
[`.env.example`](.env.example).

| Variable | Default | Meaning |
| --- | --- | --- |
| `FORMATTER_PORT` | `3050` | the port the server listens on |
| `FORMATTER_MAX_BYTES` | `2097152` | hard cap on a request body; over it is a `413` |
| `FORMATTER_TIMEOUT_MS` | `15000` | time budget for one format job; a job over it is stopped and answered with a `422` |

There are no secrets — no account, no API key, no credential of any kind.

## Deployment

Served at the root of `formatter.<domain>`; the `apps` gallery of the lab frames it
from there. The folder travels in the labs `apps` content archive
(`node scripts/content.mjs push apps`), not in git. `Dockerfile` builds one
`node:24-alpine` image; the container `formatter-web` and its rate-limit volume are
declared in `websites/labs/compose.stack.yaml`, and the edge Caddy (`websites/infra/caddy/Caddyfile`)
proxies `formatter.<domain>` to it on `3050` with the security headers. Locally the
site is at `http://localhost:3050/`. `FORMATTER_BASE` (default empty; it must match
`BASE` in `web/seo.mjs`) serves it under a path prefix instead. Old links into
`labs.<domain>/apps/formatter/...` are redirected to the same path here by `labs-web`,
and a request that still reaches the process with that prefix gets a `308` to the
path without it.

```bash
cd ~/projects/websites/infra   # on the server
docker compose up -d --build formatter-web
```

The image contains only `node_modules`, `src`, `dist` and `package.json`, runs
as the non-root `node` user, and its healthcheck is a `wget` against
`/api/v1/health`.
