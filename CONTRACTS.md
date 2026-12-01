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

Every format job runs in a lazily started worker thread (`src/engines/pool.mjs`,
`worker.mjs`) with a time budget, `FORMATTER_TIMEOUT_MS` (default 15000), so one
pathological source cannot stall the event loop. A job that overruns is stopped
by terminating the worker and answered with `422`; an idle worker is released
after a minute.

Dependencies (all lazy):

| Package | Used for |
| --- | --- |
| `terser` | JS minify |
| `clean-css` | CSS minify |
| `html-minifier-terser` | HTML minify |
| `js-beautify` | beautify — JS, CSS and HTML |

## HTTP surface

One process serves both the static site and the API.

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
| `src/engines/local.mjs` | minify + beautify, lazy imports |
| `src/limits/db.mjs`, `src/limits/rate.mjs` | SQLite, the five windows |
| `web/template/app.html`, `web/assets/app.{css,js}`, `web/assets/theme.js` | the tool page |
| `web/template/docs.html`, `web/assets/docs.css` | the documentation page |
| `web/assets/tokens.css` | design tokens shared by both pages — the contract, do not fork |
| `web/i18n/en.json` | source strings |
| `web/i18n/{other}.json` | translations, same keys, same order |
| `web/seo.mjs`, `public/*` | meta, JSON-LD, robots, llms, manifest, icons |
| `scripts/build.mjs`, `scripts/check-locales.mjs` | the localised build |
| `test/smoke.mjs` | the whole safety net |
| `Dockerfile`, `README*.md` | shipping (the container is declared in `labs/compose.stack.yaml`) |

## Design tokens

Defined once in `web/assets/tokens.css`. Both pages use these names and add
nothing to `:root` of their own.

```
--bg --bg-raised --bg-sunken --fg --fg-dim --fg-faint
--line --line-strong --accent --accent-ink --accent-soft
--ok --warn --err
--radius --radius-sm --radius-lg --shadow --shadow-lg --glow --edge-hi
--accent-2                      (decorative gradients only, never a state)
--font-ui --font-mono
--space-1 … --space-6
```

The two faces — IBM Plex Sans (400, 600) for the interface and Geist Mono (400)
for code — are self-hosted in `web/assets/fonts/` and declared with
`unicode-range` subsets at the top of `tokens.css`.

Light and dark are two blocks of the same names; nothing else in the site reads
a raw colour.

## Commands

```bash
npm start          # serve on FORMATTER_PORT (default 3050)
npm run build      # web/template + web/i18n -> dist/ (24 pages + assets)
npm run check      # locale audit + node --check on every .mjs + smoke test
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

The generated language menu, which both pages style:

```html
<div class="langbar" data-langbar>
  <button class="langbar-btn" type="button" aria-haspopup="listbox" aria-expanded="false">
    <span data-langbar-current>English</span>
  </button>
  <ul class="langbar-menu" role="listbox" hidden>
    <li><a class="langbar-item is-current" role="option" aria-selected="true"
           hreflang="en" lang="en" href="/">English</a></li>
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

## Shared front-end scripts

| File | Loaded by | Does |
| --- | --- | --- |
| `web/assets/theme-init.js` | inlined in `<head>` of both pages | reads `?theme=`, then localStorage, then the system, sets `data-theme` before first paint |
| `web/assets/chrome.js` | both pages, deferred | theme toggle, language menu |
| `web/assets/app.js` | the app page only | tabs, editors, requests, copy, download |

---

# Visual language (rev 2)

The first pass shipped a page that worked and looked like nothing. This section
is the agreement for the second: still quiet, still fast, still a tool — but one
somebody would choose on purpose. Two rules stand above the rest:

1. **No remote anything.** The CSP is `default-src 'self'`: no CDN, no web font,
   no remote image. Everything ships in the repo.
2. **Nothing heavy.** No framework, no build step for the front end, no editor
   library. If a component needs 40 lines of vanilla JS, it gets 40 lines.

## Page structure — the tool page

In this order, and the order is the point: a developer sees the tool without
scrolling, a search engine and a first-time reader find prose underneath it.

```
header (shared)
hero        h1 + kicker + lead        ← the h1 the page never had
tool        controls, two editors, run, stats
about       h2 + two paragraphs of real prose
features    h2 + four short cards
faq         h2 + five Q/A, reusing docs.faq.* (already translated)
cta         a link to the documentation
footer (shared)
```

The hero is compact — two lines and a sub-line, not a landing page. The tool
starts above the fold on a 900px viewport.

## Asset files and load order

| File | Owner | Loaded by |
| --- | --- | --- |
| `tokens.css` | palette and scale — the contract | both pages |
| `backdrop.css` | the page background layer | both pages |
| `chrome.css` | header, footer, language menu, theme toggle | both pages |
| `app.css` / `docs.css` | page-specific | one page each |
| `editor.css` | the code editor component | the tool page |
| `theme-init.js` | inline in `<head>` | both pages |
| `chrome.js` | theme toggle, language menu | both pages |
| `editor.js` | the editor component | the tool page, before `app.js` |
| `app.js` | the tool | the tool page |

## The editor component

`web/assets/editor.js` exports one function on `window.FormatterEditor`:

```js
window.FormatterEditor.attach(textarea, { language, readOnly })
// -> { setLanguage(lang), setValue(text), getValue(), focus(), destroy() }
```

A `<textarea>` stays the source of truth — it keeps selection, undo, IME, spell
control, form semantics and every phone keyboard behaviour that a contenteditable
throws away. Highlighting is a `<pre>` painted underneath it, kept in sync on
input and scroll, with the textarea's own text transparent and its caret visible.
That is the whole trick, and it is the reason this costs kilobytes instead of a
megabyte.

Requirements:

- Tokenisers for CSS, JavaScript and HTML. They do not have to be perfect — they
  have to be **fast and never wrong in a way that misleads**: strings, comments,
  numbers, keywords, properties, selectors, tags, attributes.
- Above a size threshold (start at 100 KB) highlighting switches off and the
  editor degrades to a plain textarea. A pasted megabyte must never freeze the
  tab. Say so in a small note when it happens.
- Colours come from tokens (`--syn-*`, below). Both themes must be legible; the
  light theme is not a dimmed dark theme.
- Line numbers in a gutter, optional per editor, off on narrow screens.
- Wrapping off, horizontal scroll on, and the gutter scrolls with the content.

## Syntax tokens

Added to `tokens.css`, defined for both themes:

```
--syn-plain --syn-comment --syn-string --syn-number --syn-keyword
--syn-name --syn-prop --syn-punct --syn-tag --syn-attr --syn-value
```

## Motion

One vocabulary, used everywhere:

- `--ease-out: cubic-bezier(.2, .8, .2, 1)` — things arriving.
- `--ease-spring: cubic-bezier(.34, 1.4, .64, 1)` — the sliding indicator, and
  only it. A hint of overshoot, not a bounce.
- 140ms for hovers, 220ms for indicators and menus, 320ms for anything that
  moves a whole panel. Nothing slower.
- Every animation is inside `@media (prefers-reduced-motion: no-preference)`, or
  neutralised in a `reduce` block. No exceptions.

## Segmented controls

The language, mode and indent groups are segmented controls with a **single
indicator that slides**, not three backgrounds that light up. The indicator is
one absolutely positioned element per group; `transform: translateX()` and
`width` are set from the checked item's offsets, measured once per change and on
resize. Native radios stay underneath — arrow keys, labels and grouping come
free, and the control still works with JavaScript off (the indicator simply does
not move; the checked item keeps a visible state of its own).

## Language menu

Opens with a 220ms scale-and-lift from the top-right corner, items staggered
about 18ms apart. Escape closes, click-outside closes, Up/Down/Home/End move,
Enter follows. The current language is marked with a check, not a colour alone.

## Background

A calm, static backdrop in `backdrop.css`, painted on a `::before` fixed layer:
soft radial washes in the accent and a cool second hue at very low opacity, over
a hairline grid that fades out downwards. No canvas, no JavaScript, no animation
that runs while the tab is open — it must cost nothing on a laptop battery. It
sits behind everything at `z-index: -1` and must never reduce text contrast
below WCAG AA.
