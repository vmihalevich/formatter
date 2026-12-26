#!/usr/bin/env node
// Static site build: web/template + web/i18n -> dist/
//
// Twelve languages x two pages = 24 HTML files, plus assets, public files and
// the SEO artefacts. The server serves dist/, never web/, so this has to run
// before `npm start` and on every Docker build.
//
// Three properties matter, in this order:
//   correct  - a missing translation key is a build failure naming the key and
//              the file. Never a silent English fallback: a half-translated
//              page that looks fine is the bug this build exists to prevent.
//   loud     - every page is rendered in memory first. If anything is wrong we
//              report *all* of it and exit non-zero without touching dist/, so
//              a broken build never half-replaces a working one.
//   fast     - no parsing library, one pass per page.
//
// The stylesheets and scripts go through the service's own minifier.

import { readFile, writeFile, mkdir, rm, readdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlib } from 'node:zlib';
import { minifyLocal } from '../src/engines/local.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WEB = path.join(ROOT, 'web');
const DIST = path.join(ROOT, 'dist');

// English is the root of the site, never /en/. The order here is the order the
// language menu is rendered in, and it must match web/seo.mjs LANGS.
const LANGS = ['en', 'ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];

// Each language is written in its own language - a visitor who cannot read the
// current page still has to be able to find their own row in the menu.
const LANG_NAMES = {
  en: 'English',
  ru: 'Русский',
  tr: 'Türkçe',
  pl: 'Polski',
  it: 'Italiano',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  uk: 'Українська',
  zh: '中文',
  ja: '日本語',
  ko: '한국어',
};

// page id -> template file, and where the rendered page lands per language.
const PAGES = [
  { id: 'app', template: 'app.html', out: (lang) => (lang === 'en' ? 'index.html' : `${lang}/index.html`) },
  { id: 'docs', template: 'docs.html', out: (lang) => (lang === 'en' ? 'docs/index.html' : `${lang}/docs/index.html`) },
];

// Anything that still looks like a placeholder in the finished HTML is a bug.
// This check has caught more real breakage than every other guard here, so it
// runs over the *final* bytes of every page, after all substitution.
const LEFTOVER_PATTERNS = [
  { name: 'mustache variable', re: /\{\{[^}\n]*\}\}/g },
  { name: 'comment placeholder', re: /<!--\s*[A-Z][A-Z0-9_-]*\s*-->/g },
];

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

const errors = [];
const warnings = [];

const fail = (message) => errors.push(message);
const warn = (message) => warnings.push(message);

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

/** Read a text file, dropping a UTF-8 BOM: a BOM spliced into the middle of a
 *  page by a partial would be invisible here and broken in a browser. */
async function readText(file) {
  const raw = await readFile(file, 'utf8');
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

/** Literal replace - String.replace() would interpret $& in the replacement,
 *  and translated text may legitimately contain a dollar sign. */
function replaceAll(haystack, needle, value) {
  return haystack.split(needle).join(value);
}

const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Attribute values are always emitted double-quoted, but both quote characters
// are escaped anyway so the output survives being re-quoted downstream.
const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Public URL of a page in a language. English lives at the root. */
function pageUrl(pageId, lang) {
  const base = lang === 'en' ? '/' : `/${lang}/`;
  return pageId === 'docs' ? `${base}docs/` : base;
}

// ---------------------------------------------------------------------------
// dictionaries
// ---------------------------------------------------------------------------

/** Resolve "a.b.c" against a dictionary. Returns undefined if any hop misses. */
function lookup(dict, key) {
  let node = dict;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

async function loadDictionaries() {
  const dicts = new Map();
  const missing = [];
  for (const lang of LANGS) {
    const file = path.join(WEB, 'i18n', `${lang}.json`);
    try {
      dicts.set(lang, JSON.parse(await readText(file)));
    } catch (err) {
      if (err.code === 'ENOENT') missing.push(rel(file));
      else throw new Error(`${rel(file)} is not valid JSON: ${err.message}`);
    }
  }
  if (missing.length) {
    throw new Error(
      `missing dictionaries: ${missing.join(', ')}\n` +
        `       every language in LANGS needs web/i18n/<lang>.json - copy en.json and translate it.`
    );
  }
  return dicts;
}

// ---------------------------------------------------------------------------
// a very small HTML tag scanner
// ---------------------------------------------------------------------------
//
// Not a parser: it only needs to find start tags, their attributes and the
// matching end tag of the elements that carry data-i18n. It skips comments and
// the raw text inside <script>/<style>, which is the only place a bare "<" can
// legally appear in our pages (the inlined theme-init script, for one).

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style']);

function scanTags(html) {
  const tokens = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const m = /^<\/([a-zA-Z][^\s>]*)\s*>/.exec(html.slice(lt));
      if (!m) { i = lt + 1; continue; }
      tokens.push({ kind: 'close', name: m[1].toLowerCase(), start: lt, end: lt + m[0].length });
      i = lt + m[0].length;
      continue;
    }

    const m = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(lt));
    if (!m) { i = lt + 1; continue; }
    const name = m[1].toLowerCase();

    // Walk to the '>' that closes the start tag, ignoring quoted attribute
    // values so a ">" inside a title or a JSON-ish attribute cannot fool us.
    let j = lt + m[0].length;
    let quote = null;
    while (j < n) {
      const c = html[j];
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j++;
    }
    if (j >= n) break; // unterminated start tag - the leftover scan will catch it

    const end = j + 1;
    const selfClosed = html[j - 1] === '/';
    tokens.push({ kind: 'open', name, start: lt, end, raw: html.slice(lt, end), selfClosed });
    i = end;

    // Raw text elements: their contents are not markup, jump straight past them.
    if (RAW_TEXT_ELEMENTS.has(name) && !selfClosed) {
      const cm = new RegExp(`</${name}\\s*>`, 'i').exec(html.slice(i));
      if (cm) {
        tokens.push({ kind: 'close', name, start: i + cm.index, end: i + cm.index + cm[0].length });
        i += cm.index + cm[0].length;
      }
    }
  }
  return tokens;
}

/** Attributes of a start tag, with their span inside tok.raw so we can rewrite
 *  one in place instead of rebuilding (and reordering) the whole tag. */
function parseAttrs(raw) {
  const attrs = new Map();
  const head = /^<([a-zA-Z][^\s/>]*)/.exec(raw);
  if (!head) return attrs;

  const bodyStart = head[0].length;
  let bodyEnd = raw.length - 1; // the '>'
  if (raw[bodyEnd - 1] === '/') bodyEnd -= 1;
  const body = raw.slice(bodyStart, bodyEnd);

  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    if (m[0] === '') { re.lastIndex += 1; continue; }
    const value = m[2] ?? m[3] ?? m[4] ?? null;
    attrs.set(m[1].toLowerCase(), {
      value,
      start: bodyStart + m.index,
      end: bodyStart + m.index + m[0].length,
    });
  }
  return attrs;
}

/** Span of an element's inner content, or null if it has none / is unclosed. */
function contentRange(tokens, openIndex) {
  const open = tokens[openIndex];
  if (open.selfClosed || VOID_ELEMENTS.has(open.name)) return null;
  let depth = 0;
  for (let t = openIndex + 1; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.name !== open.name) continue;
    if (tok.kind === 'open') {
      if (!tok.selfClosed && !VOID_ELEMENTS.has(tok.name)) depth += 1;
    } else if (depth === 0) {
      return { start: open.end, end: tok.start };
    } else {
      depth -= 1;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// text substitution
// ---------------------------------------------------------------------------

/**
 * Apply data-i18n (element content) and data-i18n-attr (attribute values).
 *
 * The data-i18n* attributes themselves are left in the output: they cost a few
 * bytes and they give the front-end scripts a stable hook for the strings they
 * have to change at runtime (the "Copied" flash, the error line). Removing
 * them would be a silent breaking change to files this script does not own.
 */
function substituteI18n(html, dict, where) {
  const tokens = scanTags(html);
  const edits = [];
  const owned = []; // content ranges claimed by a data-i18n element

  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    if (tok.kind !== 'open') continue;

    const attrs = parseAttrs(tok.raw);
    const textKey = attrs.get('data-i18n')?.value;
    const attrSpec = attrs.get('data-i18n-attr')?.value;
    if (textKey == null && attrSpec == null) continue;

    // An i18n element nested inside another one would be silently erased when
    // the outer element's content is replaced. Refuse instead of losing it.
    const enclosing = owned.find((r) => tok.start >= r.start && tok.start < r.end);
    if (enclosing) {
      fail(`${where}: <${tok.name}> carrying data-i18n sits inside "${enclosing.key}" - the outer replacement would delete it`);
      continue;
    }

    if (attrSpec != null) {
      const attrEdits = [];
      for (const pair of attrSpec.split(';').map((s) => s.trim()).filter(Boolean)) {
        const colon = pair.indexOf(':');
        if (colon < 0) {
          fail(`${where}: malformed data-i18n-attr entry "${pair}" - expected attr:key.path`);
          continue;
        }
        const attrName = pair.slice(0, colon).trim().toLowerCase();
        const key = pair.slice(colon + 1).trim();
        const value = lookup(dict, key);
        if (typeof value !== 'string') {
          fail(missingKeyMessage(where, key, value, `attribute ${attrName} of <${tok.name}>`));
          continue;
        }
        const existing = attrs.get(attrName);
        const replacement = `${attrName}="${escapeAttr(value)}"`;
        if (existing) {
          attrEdits.push({ start: existing.start, end: existing.end, text: replacement });
        } else {
          // No such attribute yet: insert it just before the closing bracket.
          let at = tok.raw.length - 1;
          if (tok.raw[at - 1] === '/') at -= 1;
          attrEdits.push({ start: at, end: at, text: ` ${replacement}`, insert: true });
        }
      }
      if (attrEdits.length) {
        edits.push({ start: tok.start, end: tok.end, text: applyEdits(tok.raw, attrEdits) });
      }
    }

    if (textKey != null) {
      const value = lookup(dict, textKey);
      if (typeof value !== 'string') {
        fail(missingKeyMessage(where, textKey, value, `<${tok.name} data-i18n>`));
        continue;
      }
      const range = contentRange(tokens, k);
      if (!range) {
        fail(`${where}: <${tok.name} data-i18n="${textKey}"> has no closing tag, so it has no content to replace`);
        continue;
      }
      owned.push({ ...range, key: textKey });
      edits.push({ start: range.start, end: range.end, text: withVars(escapeText(value), attrs) });
    }
  }

  return applyEdits(html, edits);
}

/** {name} in a translation -> the value the element declares in data-vars,
 *  set as code unless data-vars-plain is there too. */
function withVars(text, attrs) {
  const spec = attrs.get('data-vars')?.value;
  if (!spec) return text;
  const vars = new Map(spec.split('|').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
  return text.replace(/\{(\w+)\}/g, (whole, name) => {
    if (!vars.has(name)) return whole;
    return attrs.has('data-vars-plain') ? vars.get(name) : `<code>${vars.get(name)}</code>`;
  });
}

function missingKeyMessage(where, key, value, at) {
  if (value === undefined) return `${where}: missing key "${key}" (used by ${at})`;
  return `${where}: key "${key}" is ${Array.isArray(value) ? 'an array' : typeof value}, not a string (used by ${at})`;
}

/** Apply non-overlapping edits back-to-front so earlier offsets stay valid. */
function applyEdits(source, edits) {
  if (!edits.length) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  for (const edit of sorted) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

// ---------------------------------------------------------------------------
// generated fragments
// ---------------------------------------------------------------------------

/**
 * The language menu. The build is the only place that knows every language and
 * every URL, which is why this markup is generated rather than handwritten
 * in a partial. Shape is fixed by CONTRACTS.md - both pages style it.
 */
/* A language is easier to find by its flag than by reading twelve names in
 * twelve scripts - the eye lands on a shape before it reads a word. The files
 * live in public/flags/, one per region rather than per language code: English
 * flies the union flag, Ukrainian the Ukrainian one, and so on. */
const LANG_FLAGS = {
  en: 'gb', ru: 'ru', tr: 'tr', pl: 'pl', it: 'it', es: 'es',
  fr: 'fr', de: 'de', uk: 'ua', zh: 'cn', ja: 'jp', ko: 'kr',
};

function flagImg(code) {
  // Decorative: the language name is right beside it in every row.
  return '<img class="langbar-flag" src="/flags/' + LANG_FLAGS[code]
    + '.svg" alt="" width="20" height="15" loading="lazy" decoding="async">';
}

function langSwitcher(pageId, lang) {
  const items = LANGS.map((code) => {
    const current = code === lang;
    return `    <li role="none"><a class="langbar-item${current ? ' is-current' : ''}" role="option" aria-selected="${current}"`
      + ` hreflang="${code}" lang="${code}" href="${pageUrl(pageId, code)}">`
      + `${flagImg(code)}<span class="langbar-name">${escapeText(LANG_NAMES[code])}</span></a></li>`;
  }).join('\n');

  return `<div class="langbar" data-langbar>
  <button class="langbar-btn" type="button" aria-haspopup="listbox" aria-expanded="false">
    <span>${lang.toUpperCase()}</span><svg class="chev" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9.5l6 6 6-6"/></svg>
  </button>
  <ul class="langbar-menu" role="listbox">
${items}
  </ul>
</div>`;
}

// ---------------------------------------------------------------------------
// asset versions

/* Eight hex characters of a sha-256 over the served bytes. src/http/static.mjs
 * computes the same value to decide what may be cached for good. */
const versionOf = (body) => createHash('sha256').update(body).digest('hex').slice(0, 8);

/** Every file of web/assets as it will be served: url -> { body, version }. */
async function loadAssets(dir, seo) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !IGNORED_FILES.has(entry.name))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    // Fonts first: a stylesheet carries the versions of the fonts it names.
    .sort((a, b) => Number(/\.(?:css|js)$/.test(a)) - Number(/\.(?:css|js)$/.test(b)) || (a < b ? -1 : 1));

  const assets = new Map();
  for (const name of files) {
    let body = await readFile(path.join(dir, name));
    const type = /\.(css|js)$/.exec(name)?.[1];
    if (type) {
      let text = body.toString('utf8');
      // Before minifying: the minifier folds the placeholder's own length into the code.
      text = replaceAll(text, '{{BASE}}', seo.BASE);
      if (type === 'css') {
        text = text.replace(/url\('(?!data:)([^'?#]+)'\)/g, (whole, url) => {
          const asset = assets.get(path.posix.join('/assets', path.posix.dirname(name), url));
          if (!asset) { fail(`web/assets/${name}: ${url} does not exist`); return whole; }
          return `url('${url}?v=${asset.version}')`;
        });
      }
      body = Buffer.from((await minifyLocal(type, text)).output);
    }
    assets.set(`/assets/${name}`, { body, version: versionOf(body) });
  }
  return assets;
}

const PACKABLE = /\.(?:html|css|js|svg|txt|xml|webmanifest)$/;

/** Writes .br and .gz beside every text file that gets smaller by it. */
async function packTree(dir) {
  const names = (await readdir(dir, { recursive: true })).filter((name) => PACKABLE.test(name));
  await Promise.all(names.map(async (name) => {
    const file = path.join(dir, name);
    const raw = await readFile(file);
    const packed = [
      ['.br', await promisify(brotliCompress)(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length } })],
      ['.gz', await promisify(gzip)(raw, { level: 9 })],
    ];
    for (const [ext, body] of packed) if (body.length < raw.length) await writeFile(file + ext, body);
  }));
  return names.length;
}

/* The site is served under a path prefix (seo.BASE), so every root-relative
 * src/href/action the templates and seo.mjs write gets that prefix here, once. */
function rebase(html, base) {
  if (!base || base === '/') return html;
  return html.replace(/((?:src|href|action)=")\/(?!\/)/g, `$1${base}/`);
}

function versionAssets(html, assets) {
  // Only the src/href we wrote ourselves; a URL that already carries a query is
  // left alone rather than guessed at.
  return html.replace(/(src|href)="(\/assets\/[^"?#]+)"/g, (whole, attr, url) => {
    const version = assets.get(url)?.version;
    return version ? `${attr}="${url}?v=${version}"` : whole;
  });
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function renderPage({ page, lang, template, header, footer, themeInit, dict, seo }) {
  const where = `${rel(path.join(WEB, 'template', page.template))} [${lang}]`;
  let html = template;

  // 1. partials first: they may themselves carry placeholders and data-i18n.
  html = replaceAll(html, '<!--HEADER-->', header);
  html = replaceAll(html, '<!--FOOTER-->', footer);

  // 2. generated language menu (usually lives inside the header partial).
  html = replaceAll(html, '<!--LANG-SWITCHER-->', langSwitcher(page.id, lang));

  // 3. theme init, inline in <head>, so the theme is set before first paint.
  html = replaceAll(html, '<!--THEME-INIT-->', `<script>${themeInit}</script>`);

  // 4. head tags: title, meta, canonical, hreflang, OpenGraph, JSON-LD.
  let head;
  try {
    head = seo.headTags({ page: page.id, lang, dict });
  } catch (err) {
    fail(`${where}: seo.headTags() threw: ${err.message}`);
    head = '';
  }
  if (typeof head !== 'string') {
    fail(`${where}: seo.headTags() returned ${typeof head}, expected a string`);
    head = '';
  }
  html = replaceAll(html, '<!--SEO-->', head);

  // 5. simple variables.
  html = replaceAll(html, '{{LANG}}', lang);
  html = replaceAll(html, '{{BASE}}', seo.BASE);
  html = replaceAll(html, '{{HOME}}', pageUrl('app', lang));
  html = replaceAll(html, '{{DOCS}}', pageUrl('docs', lang));

  // 6. all translated text and attributes.
  html = substituteI18n(html, dict, where);

  // 7. nothing that looks like a placeholder may survive.
  for (const { name, re } of LEFTOVER_PATTERNS) {
    const found = [...new Set(html.match(re) ?? [])];
    if (found.length) fail(`${where}: unreplaced ${name}: ${found.join(', ')}`);
  }

  return html;
}

// ---------------------------------------------------------------------------
// file copying
// ---------------------------------------------------------------------------

const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Recursive copy. Entries are sorted so two runs do identical work. */
async function copyTree(src, dest) {
  let entries;
  try {
    entries = await readdir(src, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let count = 0;
  await mkdir(dest, { recursive: true });
  for (const entry of entries) {
    if (IGNORED_FILES.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) count += await copyTree(from, to);
    else if (entry.isFile()) { await copyFile(from, to); count += 1; }
  }
  return count;
}

async function writeOut(relPath, content) {
  const file = path.join(DIST, relPath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function loadSeo() {
  const file = path.join(WEB, 'seo.mjs');
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (err) {
    throw new Error(`cannot load ${rel(file)}: ${err.message}`);
  }
  for (const fn of ['headTags', 'sitemapXml', 'robotsTxt', 'llmsTxt', 'llmsFullTxt']) {
    if (typeof mod[fn] !== 'function') throw new Error(`${rel(file)} does not export ${fn}()`);
  }
  // Drift guard: the menu, the sitemap and the hreflang list have to agree.
  if (Array.isArray(mod.LANGS) && mod.LANGS.join(',') !== LANGS.join(',')) {
    throw new Error(`${rel(file)} LANGS (${mod.LANGS.join(' ')}) does not match the build's language list (${LANGS.join(' ')})`);
  }
  return mod;
}

async function main() {
  const started = Date.now();
  process.stdout.write(`formatter build\n  root ${rel(ROOT) || '.'} -> ${rel(DIST)}\n\n`);

  const seo = await loadSeo();
  const dicts = await loadDictionaries();

  const assets = await loadAssets(path.join(WEB, 'assets'), seo);

  // Templates and partials are read once and reused for all 24 renders.
  const templates = new Map();
  for (const page of PAGES) {
    templates.set(page.id, await readText(path.join(WEB, 'template', page.template)));
  }
  const header = await readText(path.join(WEB, 'template', 'partials', 'header.html'));
  const footer = await readText(path.join(WEB, 'template', 'partials', 'footer.html'));
  const themeInit = assets.get('/assets/theme-init.js').body.toString('utf8');

  for (const page of PAGES) {
    const source = templates.get(page.id);
    for (const marker of ['<!--SEO-->', '<!--THEME-INIT-->']) {
      if (!source.includes(marker)) {
        throw new Error(`web/template/${page.template} has no ${marker} - every page needs one`);
      }
    }
    for (const marker of ['<!--HEADER-->', '<!--FOOTER-->']) {
      if (!source.includes(marker)) warn(`web/template/${page.template} has no ${marker}`);
    }
  }

  // Render everything before writing anything: a build that is going to fail
  // must not leave a half-written dist/ behind.
  const rendered = [];
  for (const lang of LANGS) {
    for (const page of PAGES) {
      rendered.push({
        lang,
        page,
        path: page.out(lang),
        html: renderPage({
          page,
          lang,
          template: templates.get(page.id),
          header,
          footer,
          themeInit,
          dict: dicts.get(lang),
          seo,
        }),
      });
    }
  }

  if (!rendered.some((r) => r.html.includes('data-langbar'))) {
    warn('no page contains the language menu - is <!--LANG-SWITCHER--> in the header partial?');
  }

  if (errors.length) {
    process.stderr.write(`\n${errors.length} error${errors.length === 1 ? '' : 's'}:\n`);
    for (const message of errors) process.stderr.write(`  x ${message}\n`);
    process.stderr.write('\ndist/ left untouched.\n');
    process.exitCode = 1;
    return;
  }

  // Clearing first is what makes the build idempotent: a renamed page or a
  // deleted asset must not survive in dist/ from the previous run.
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  for (const item of rendered) await writeOut(item.path, rebase(versionAssets(item.html, assets), seo.BASE));

  for (const lang of LANGS) {
    const pages = rendered.filter((r) => r.lang === lang);
    const urls = pages.map((p) => pageUrl(p.page.id, lang)).join('  ');
    process.stdout.write(`  ${lang.padEnd(3)} ${String(pages.length).padStart(2)} pages  ${urls}\n`);
  }

  // theme-init.js lives inside the pages.
  assets.delete('/assets/theme-init.js');
  for (const [url, asset] of assets) await writeOut(url, asset.body);
  const publicCount = await copyTree(path.join(ROOT, 'public'), DIST);

  const artefacts = [
    ['sitemap.xml', seo.sitemapXml()],
    ['robots.txt', seo.robotsTxt()],
    ['llms.txt', seo.llmsTxt()],
    ['llms-full.txt', seo.llmsFullTxt()],
  ];
  for (const [name, content] of artefacts) {
    if (typeof content !== 'string' || content === '') throw new Error(`seo.mjs produced an empty ${name}`);
    await writeOut(name, content);
  }

  const packedCount = await packTree(DIST);

  process.stdout.write(
    `\n  assets  ${assets.size} files -> dist/assets\n` +
      `  public  ${publicCount} files -> dist\n` +
      `  seo     ${artefacts.map(([n]) => n).join(' ')}\n` +
      `  packed  ${packedCount} files as .br and .gz\n`
  );

  for (const message of warnings) process.stdout.write(`  ! ${message}\n`);

  process.stdout.write(
    `\n  ${rendered.length} pages, ${LANGS.length} languages, ` +
      `${warnings.length} warning${warnings.length === 1 ? '' : 's'}  (${Date.now() - started} ms)\n`
  );
}

main().catch((err) => {
  process.stderr.write(`\nbuild failed: ${err.message}\n`);
  process.exitCode = 1;
});
