# CONTRACTS

The single agreement every part of this service is written against. If a change
contradicts this file, change this file first.

## What the service is

`formatter.nextwell.top` — minify and beautify CSS, JavaScript and HTML, in the
browser or over an API. Everything is processed on this server. No account, no
key, no stored code.

## Runtime

Node 24, plain ESM, **no build step for the server**. `node:sqlite` (built in) for
the rate-limit counters — no native modules. Heavy formatters are `import()`ed
**lazily, on first use**, never at boot: the process must idle small, because
this service will sit unused most of the time.

Every format job runs in one of two lazily started worker threads
(`src/engines/pool.mjs`, `worker.mjs`) with a time budget, `FORMATTER_TIMEOUT_MS`
(default 15000), so one pathological source cannot stall the event loop. A job
that overruns is stopped by terminating the worker and answered with `422`; an
idle worker is released after a minute.

- The *light* worker (48 MB heap) takes sources up to 128 K characters, the
  *heavy* one (192 MB) takes any. A light job uses whichever is free, so a big
  file never holds up a small one; a light job that runs out of heap is retried
  on the heavy worker.
- A job waits at most `FORMATTER_TIMEOUT_MS`, and at most 16 M characters wait at
  once. Past either the answer is the same `422`, with the detail "The server is
  busy. Try again in a moment." A caller who disconnects leaves the queue.
- The heap limits and `--max-old-space-size=112` in the `Dockerfile` add up to
  less than the container's 384 MB. Change them together.

Dependencies (all lazy):

| Package | Used for |
| --- | --- |
| `terser` | JS minify |
| `clean-css` | CSS minify, value shortening on top of `css-compact.mjs` |
| `html-minifier-terser` | HTML minify |
| `js-beautify` | beautify — JS, CSS and HTML |

CSS is first compacted by `src/engines/css-compact.mjs`, which only drops comments
and whitespace and keeps every other token. `clean-css` runs on its result, and
counts only when the sheet has no nested rules and it gave no warning: it silently
deletes syntax it does not know (nesting, `@scope`, `@starting-style`).

`npm run build` uses the same minifiers on the site's own CSS and JS.

## HTTP surface

One process serves both the static site and the API.

Static files: the build writes `.br` and `.gz` beside every text file and the
server picks one by `Accept-Encoding`. Pages are `no-cache`. An asset asked for with
the `?v=` the build gave it (the head of its SHA-256) is `immutable` for a year;
without it, or with another one, it is good for an hour.

Everything sits at the root of `formatter.nextwell.top`. A path prefix is possible
(`BASE` in `web/seo.mjs`, `FORMATTER_BASE` on the server, both empty by default): paths
below are relative to it, the server answers with or without it, and the build writes
every root-relative link with it. The lab's old prefix `/apps/formatter` answers `308`
to the same path without it.

### API

Base: `/api/v1`

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/v1/minify/{css,js,html}` | minify, JSON response |
| POST | `/api/v1/minify/{css,js,html}/raw` | minify, plain-text response |
| POST | `/api/v1/beautify/{css,js,html}` | beautify, JSON response |
| POST | `/api/v1/beautify/{css,js,html}/raw` | beautify, plain-text response |
| GET | `/api/v1/limits` | what this IP has left |
| GET | `/api/v1/health` | liveness, no rate limit |

### Request body

Three shapes, all accepted on every POST:

1. `application/x-www-form-urlencoded` with an `input` field.
2. `application/json` with `{"input": "..."}`.
3. Anything else — the raw body is the input (`curl --data-binary @file.css`).

curl labels that raw body as a form. A "form" with no `input` field that contains
characters an encoded form cannot (whitespace, braces, `<>;"`) is taken as raw code.

Hard cap: **2 MB** per request (`FORMATTER_MAX_BYTES`). Over that: `413`.

Optional query parameters:

| Parameter | Values | Meaning |
| --- | --- | --- |
| `indent` | `2` \| `4` \| `tab` | beautify only, default `2` |

Unknown query parameters are ignored.

### JSON response (200)

```json
{
  "ok": true,
  "action": "minify",
  "language": "css",
  "input_bytes": 1024,
  "output_bytes": 640,
  "saved_bytes": 384,
  "saved_percent": 37.5,
  "duration_ms": 42,
  "output": "p{color:red}"
}
```

`saved_percent` is rounded to one decimal and may be negative for beautify.

### Raw response (200)

`Content-Type: text/plain; charset=utf-8`, body = the result, nothing else. The
same `X-Formatter-*` and `X-RateLimit-*` headers as the JSON form.

### Error response

Every error, on both forms, is JSON in one shape:

```json
{ "errors": [ { "status": 429, "title": "Too many requests", "detail": "…" } ] }
```

| Status | Title | When |
| --- | --- | --- |
| 400 | `Missing input` | no body, or an empty `input` |
| 400 | `Bad request` | the request was understood and refused: a body that is not the JSON it claims |
| 404 | `Not found` | unknown path |
| 405 | `Method not allowed` | not POST on a format route |
| 413 | `Payload too large` | body over 2 MB |
| 415 | `Unsupported language` | not css/js/html |
| 422 | `Malformed input` | the formatter refused the source (a syntax error), or the job ran past its time budget |
| 429 | `Too many requests` | a per-IP window is spent (see below) |
| 500 | `Internal error` | anything else |

### Response headers

| Header | On | Meaning |
| --- | --- | --- |
| `X-Formatter-Duration` | success | milliseconds |
| `X-RateLimit-Remaining-Second` … `-Month` | every rate-limited response | what is left in each window |
| `Retry-After` | 429 | seconds until a retry can actually succeed — the longest of the spent windows, not the shortest |

## Rate limits

Per IP, five rolling windows, all enforced together:

| Window | Limit |
| --- | --- |
| second | 2 |
| minute | 50 |
| hour | 500 |
| day | 1000 |
| month | 10000 |

Counted in SQLite so a restart does not hand anyone a fresh day. `GET /api/v1/limits`
reports the current state without spending a request.

## Privacy

The code is sent to this server, processed in memory, and never written to disk or
logged. Logs carry a truncated IP hash, the language, the action, the byte count
and the duration — nothing else. Say so on the site, and mean it. No copy of the
code goes anywhere else: the service makes no outgoing calls.

## Pages

Built from one template per page into twelve languages.

| Page | English | Localised |
| --- | --- | --- |
| App | `/` | `/{lang}/` |
| Docs | `/docs/` | `/{lang}/docs/` |

Languages (the labs set): `en ru tr pl it es fr de uk zh ja ko`. English is the
root, never `/en/`.

Every page carries `hreflang` alternates for all twelve plus `x-default`, a
`canonical`, OpenGraph/Twitter meta, and JSON-LD. `sitemap.xml` lists all 24
URLs.

## Theme

`data-theme="dark" | "light"` on `<html>`. Resolution order:

1. `?theme=dark|light` in the URL — wins, and is remembered,
2. `localStorage["formatter-theme"]`,
3. the system preference.

A small inline script in `<head>` sets the attribute before first paint. The
toggle cycles system → light → dark.

## i18n

`web/i18n/{lang}.json`, one flat-ish tree, `en.json` defines the key set —
adding a key anywhere else without adding it to `en.json` is an error the build
reports. Markup carries `data-i18n="key.path"` for text and
`data-i18n-attr="attr:key.path;attr2:key.path"` for attributes. The English
string stays inline in the template as the fallback.

The build renders the template with the values substituted, so a visitor on
`/de/` gets a German page, not an English page that swaps strings after load.

## File ownership

Each path has one owner; a change outside it goes through that owner's contract.

| Path | Contents |
| --- | --- |
| `src/server.mjs`, `src/config.mjs`, `src/http/*`, `src/routes/api.mjs` | HTTP core, routing, body parsing, responses |
| `src/engines/index.mjs`, `pool.mjs`, `worker.mjs` | the entry point and the worker thread with its time budget |
| `src/engines/local.mjs`, `css-compact.mjs` | minify + beautify, lazy imports |
| `src/limits/db.mjs`, `src/limits/rate.mjs` | SQLite, the five windows |
| `web/template/app.html`, `web/assets/app.{css,js}`, `web/assets/editor.{css,js}` | the tool page |
| `web/template/docs.html`, `web/assets/docs.{css,js}` | the documentation page |
| `web/assets/tokens.css` | design tokens shared by both pages — the contract, do not fork |
| `web/i18n/en.json` | source strings |
| `web/i18n/{other}.json` | translations, same keys, same order |
| `web/seo.mjs`, `public/*` | meta, JSON-LD, robots, llms, manifest, icons |
| `scripts/build.mjs`, `scripts/check-locales.mjs` | the localised build |
| `test/engines.test.mjs` | what the formatters may never do to the code; the worker pool |
| `test/language.test.mjs` | the language redirect as built: no page may send a visitor to itself |
| `test/smoke.mjs` | the HTTP contract, end to end |
| `scripts/bench.mjs` | latency, throughput and memory over HTTP |
| `Dockerfile`, `README*.md` | shipping (the container is declared in `labs/compose.stack.yaml`) |

## Design tokens

Defined once in `web/assets/tokens.css`. Both pages use these names and add
nothing to `:root` of their own.

```
--bg --bg-raised --bg-sunken --fg --fg-dim --fg-faint
--line --line-strong --accent --accent-soft
--hot --hot-deep --hot-ink --score
--ok --warn --err --glass --glass-edge --cast
--syn-plain --syn-comment --syn-string --syn-number --syn-keyword
--syn-name --syn-prop --syn-punct --syn-tag --syn-attr --syn-value
--font-ui --font-display --font-mono
--radius --radius-sm --space-1 … --space-6 --pad
--ease-out --dur-fast --dur-mid --dur-slow
```

Three self-hosted faces, declared with `unicode-range` subsets at the top of
`tokens.css`: Roboto Flex for the interface, Roboto Flex Display (one weight, the
whole 25–151% width axis) for headlines and the result, Geist Mono for code. CJK
falls back to the system's own fonts.

Light and dark are two blocks of the same names; nothing else in the site reads
a raw colour, except the highlights inside the warm button.

## Commands

```bash
npm start          # serve on FORMATTER_PORT (default 3050)
npm run build      # web/template + web/i18n -> dist/ (24 pages + assets)
npm run check      # node --check on every .mjs + locale audit + engine tests + smoke test
```

`npm run build` must run before `npm start` serves anything: the server serves
`dist/`, never `web/`.

## Template placeholders

The build reads `web/template/{app,docs}.html`, substitutes, and writes
`dist/…/index.html`. A template is not a valid page on its own — it is a
template.

| Placeholder | Replaced with |
| --- | --- |
| `<!--SEO-->` | `<title>`, meta, canonical, hreflang, OpenGraph and JSON-LD, from `web/seo.mjs` |
| `<!--THEME-INIT-->` | `<script>` + the contents of `web/assets/theme-init.js`, inline, before any paint |
| `<!--HEADER-->` | `web/template/partials/header.html` |
| `<!--FOOTER-->` | `web/template/partials/footer.html` |
| `<!--LANG-SWITCHER-->` | the language menu, generated — it is the build that knows every language and URL |
| `{{LANG}}` | the language code, e.g. `de` |
| `{{HOME}}` | this language's app URL — `/` for English, `/de/` otherwise |
| `{{DOCS}}` | this language's docs URL — `/docs/` or `/de/docs/` |

Text substitution runs over the whole result: `data-i18n="key.path"` replaces the
element's content, `data-i18n-attr="title:key;aria-label:key"` replaces
attributes. A missing key is a build error, not a silent English fallback.
`data-vars="name=value|…"` fills `{name}` in that text, as `<code>` unless
`data-vars-plain` is there too.

The generated language menu, which both pages style:

```html
<div class="langbar" data-langbar>
  <button class="langbar-btn" type="button" aria-haspopup="listbox" aria-expanded="false">
    <span>EN</span><svg class="chev">…</svg>
  </button>
  <ul class="langbar-menu" role="listbox">
    <li role="none"><a class="langbar-item is-current" role="option" aria-selected="true"
           hreflang="en" lang="en" href="/"><img class="langbar-flag" …><span class="langbar-name">English</span></a></li>
  </ul>
</div>
```

## web/seo.mjs

```js
export const SITE = 'https://formatter.nextwell.top';
export const LANGS = ['en', 'ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];
export function headTags({ page, lang, dict });   // page: 'app' | 'docs' -> string
export function sitemapXml();                     // -> string
export function robotsTxt();                      // -> string
export function llmsTxt();                        // -> string, English
export function llmsFullTxt();                    // -> string, English
```

# Visual language

The page is about type under pressure: a word is set as tight or as wide as what
it does to the code. Everything else stays quiet.

1. **No remote anything.** The CSP is `default-src 'self'`: no CDN, no web font,
   no remote image, and no `style=""` in the markup — only `style.setProperty`.
2. **Nothing heavy.** No framework, no bundler, no editor library.

## The tool page

```
header      brand, API, language, theme (shared)
top         h1 in one quiet line, then the headline that is the control:
            Minify / Beautify, the language, the indent (beautify only)
slab        input | output, edge to edge, no cards
bar         run, two size bars, the saved percentage
rows        three short notes, the API one with a live curl line
faq         five Q/A, reusing docs.faq.*
footer (shared)
```

- The chosen verb moves along the width axis: `minify` to 25%, `beautify` to 151%
  (less where the word is long). The saved percentage is set narrower the more was
  saved. CJK faces have no width axis, so letter-spacing tells it.
- `--em` in `app.css` is the measured width of the headline row in each language.
  Remeasure it when `app.mode.*` or `app.indent.*` changes.
- The bar has to stay on the first screen on a laptop.
- One warm button at a time: Run until the output belongs to the input, then Copy.
- Pasting, dropping or opening a file detects the language and runs. Typing does
  not. Changing an option re-runs only what has already been run.
- The page posts raw `text/plain`: JSON escaping would push a file near 2 MB over
  the limit.
- Glass is only for what floats over the code: the drop-down lists and the drop
  overlay.
- On hover nothing lifts or grows: buttons close two jaws from the sides, links
  press an underline together, the verbs give a little on the width axis.

## Assets

| File | Holds | Loaded by |
| --- | --- | --- |
| `tokens.css` | palette, scale, faces — the contract | both pages |
| `chrome.css` | base, header, footer, drop-down lists, buttons, questions | both pages |
| `app.css` / `docs.css` | page-specific | one page each |
| `editor.css` | the code editor component | the tool page |
| `theme-init.js` | theme and first-visit language before first paint | inline in both pages |
| `chrome.js` | theme button, `window.FormatterDrop(root, onPick)` | both pages |
| `editor.js` | `window.FormatterEditor` | the tool page, before `app.js` |
| `app.js` | the tool | the tool page |
| `docs.js` | copy buttons, the mark in the contents | the documentation page |

## The editor component

```js
window.FormatterEditor.attach(textarea, { language, readOnly })
// -> { setLanguage(lang), setWrap(on), setValue(text), getValue(), focus(), destroy() }
```

A `<textarea>` stays the source of truth — it keeps selection, undo, IME and every
phone keyboard behaviour that a contenteditable throws away. Highlighting is a
`<pre>` painted underneath it, kept in sync on input and scroll, with the
textarea's own text transparent and its caret visible.

- The tokenisers do not have to be perfect; they have to be fast and never wrong
  in a way that misleads.
- Above 100 KB or 5 000 lines the file is not drawn until asked for: a pasted
  megabyte must never freeze the tab.
- Line numbers on the input only, and not on a phone. Minified output wraps,
  everything else scrolls sideways.

## Drop-down lists

A mouse opens them by hovering, a finger by tapping, a keyboard with the arrows,
Enter or Space. Only the keyboard moves focus into the list, so no focus ring
appears on open. Escape, Tab and a press outside close; Up, Down, Home, End and
typing the first letters move.

## Motion

Transitions, not keyframes, so a newer state takes over mid-way: 160 ms for
colour, 280 ms for things that open, 560 ms for type changing width and the gauge.
The one keyframe animation is the stroke across the output while the server
works. `prefers-reduced-motion` turns all of it off.
