/**
 * Smoke test for the formatter service.
 *
 * Boots the real server (`src/server.mjs`) as a child process on a throwaway
 * port with a throwaway data directory, talks to it over HTTP, and tears it
 * down again. Every assertion comes from CONTRACTS.md.
 *
 * Why a hand-rolled runner instead of node:test: the API is rate limited to
 * 2 requests per second per IP, and every test here shares one IP. Tests must
 * therefore run strictly one at a time, in a known order, against a server
 * whose lifetime spans a group of them. A ~60-line sequential runner buys that
 * plus the exact summary line, and keeps the file dependency-free.
 *
 * Run: node test/smoke.mjs   (or npm run check)
 */

import { get as httpGet, request as httpRequest } from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const BOOT_TIMEOUT_MS = 30_000;
const LOG_CAP = 4 * 1024 * 1024;

/* CONTRACTS.md — rate limits, per IP */
const PER_SECOND = 2;
const MAX_BYTES = 2 * 1024 * 1024;

/* CONTRACTS.md — twelve languages, two pages each */
const LANGS = ['en', 'ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];

// ---------------------------------------------------------------------------
// Samples. Each carries a marker a minifier must never drop.
// ---------------------------------------------------------------------------

const NONCE = `PRIVACY-${randomUUID().toUpperCase()}`;

const CSS_SRC = `/* sample */
.keep-css-marker {
  color: #ff0000;
  content: "café ✓";
  width: calc(100% + 5px);
}
.card :is(a, b) {
  margin: 0 auto;
  padding: 10px 20px 10px 20px;
}
`;

const CSS_MIN_SRC = '.keep-css-marker{color:red;width:calc(100% + 5px)}.card :is(a,b){margin:0 auto}';

/* Both traps in one sample: calc() spacing and a descendant combinator. */
const CSS_TRAPS = `.trap { width: calc(100% + 5px); height: calc(50% - 10px); }
.card :is(a, b) { color: #00ff00; }
`;

const JS_SRC = `function keepJsMarker(first, second) {
  // a comment the minifier should drop
  const total = first + second;
  console.log("KEEP_JS_MARKER", total);
  return total;
}

const result = keepJsMarker(1, 2);
if (result > 0) {
  console.log("positive", result);
}
`;

const JS_MIN_SRC = 'function keepJsMarker(o,e){const n=o+e;return console.log("KEEP_JS_MARKER",n),n}keepJsMarker(1,2);';

const HTML_SRC = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>   sample   </title>
  </head>
  <body>
    <!-- a comment the minifier should drop -->
    <div id="keep-html-marker" class="box">
        hello        there
    </div>
  </body>
</html>
`;

const HTML_MIN_SRC =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>sample</title></head>' +
  '<body><div id="keep-html-marker" class="box">hello there</div></body></html>';

const PRIVACY_SRC = `.p-${NONCE.toLowerCase()} { content: "${NONCE}"; width: calc(100% + 5px); }\n`;

/* Fragments of submitted code that must never reach disk or a log. */
const SECRETS = [NONCE, NONCE.toLowerCase(), 'KEEP_JS_MARKER', 'keep-css-marker', 'keep-html-marker'];

// ---------------------------------------------------------------------------
// Tiny runner
// ---------------------------------------------------------------------------

class Skipped extends Error {}
const skip = (reason) => {
  throw new Skipped(reason);
};

/** Servers, by phase. `null` means the phase needs no server. */
const PHASE_SERVER = {
  site: {},
  format: {},
  error: {},
  budget: { env: { FORMATTER_TIMEOUT_MS: '1' } },
  limit: {},
  privacy: null,
};

const phases = new Map();
function test(phase, title, fn) {
  if (!phases.has(phase)) phases.set(phase, []);
  phases.get(phase).push({ title, fn });
}

const state = {}; // carried between tests inside a phase
const records = []; // every server started, kept for the privacy sweep
const notes = [];
const note = (msg) => notes.push(msg);

let BASE = ''; // current phase's origin

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 240) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** Timestamps of recent rate-limited requests, so the suite paces itself. */
let paceLog = [];
async function slot() {
  for (;;) {
    const now = Date.now();
    paceLog = paceLog.filter((t) => now - t < 1100);
    if (paceLog.length < PER_SECOND) {
      paceLog.push(now);
      return;
    }
    await sleep(1100 - (now - paceLog[0]) + 25);
  }
}

/** One request, no pacing. Used for the static site and deliberate bursts. */
async function http(url, { method = 'GET', body, type, headers = {} } = {}) {
  const h = { ...headers };
  if (type) h['content-type'] = type;
  let res;
  try {
    res = await fetch(url.startsWith('http') ? url : BASE + url, {
      method,
      body,
      headers: h,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    assert.fail(`${method} ${url} failed at the socket: ${err?.message ?? err}`);
  }
  return { status: res.status, headers: res.headers, text: await res.text(), url, method };
}

/** A rate-limited API request: paced, and patient with an unexpected 429. */
async function api(url, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    await slot();
    const res = await http(url, opts);
    if (res.status !== 429 || opts.allow429 || attempt >= 3) return res;
    const wait = Math.min(6000, (Number(res.headers.get('retry-after')) || 1) * 1000 + 150);
    note(`rate limiter pushed back on ${url}; waited ${wait}ms`);
    paceLog = [];
    await sleep(wait);
  }
}

const post = (url, body, type, opts = {}) => api(url, { method: 'POST', body, type, ...opts });
const postForm = (url, src, opts) =>
  post(url, `input=${encodeURIComponent(src)}`, 'application/x-www-form-urlencoded', opts);
const postJson = (url, src, opts) => post(url, JSON.stringify({ input: src }), 'application/json', opts);
const postRaw = (url, src, opts) => post(url, src, 'text/plain; charset=utf-8', opts);

function jsonOf(res, what = `${res.method} ${res.url}`) {
  const ct = res.headers.get('content-type') ?? '(none)';
  assert.match(ct, /application\/json/, `${what}: expected a JSON content-type, got "${ct}". Body: ${clip(res.text)}`);
  try {
    return JSON.parse(res.text);
  } catch (err) {
    return assert.fail(`${what}: body is not JSON (${err.message}). Body: ${clip(res.text)}`);
  }
}

// ---------------------------------------------------------------------------
// Shared assertions
// ---------------------------------------------------------------------------

/** CONTRACTS.md — every error, on both forms, is `{errors:[{status,title,detail}]}`. */
function expectError(res, status, title) {
  const what = `${res.method} ${res.url}`;
  assert.equal(res.status, status, `${what}: expected ${status} ${title}, got ${res.status}. Body: ${clip(res.text)}`);
  const body = jsonOf(res, what);
  assert.ok(
    Array.isArray(body.errors) && body.errors.length > 0,
    `${what}: expected {"errors":[…]}, got ${clip(res.text)}`,
  );
  const e = body.errors[0];
  assert.equal(
    typeof e.status,
    'number',
    `${what}: errors[0].status must be a number — CONTRACTS.md shows {"status": 429}. Got ${JSON.stringify(e.status)}`,
  );
  assert.equal(e.status, status, `${what}: errors[0].status disagrees with the HTTP status`);
  assert.equal(e.title, title, `${what}: errors[0].title must be the exact string from the CONTRACTS.md table`);
  assert.equal(typeof e.detail, 'string', `${what}: errors[0].detail must be a string`);
  assert.ok(e.detail.length > 0, `${what}: errors[0].detail must say something`);
  return body;
}

/** CONTRACTS.md — the 200 JSON envelope. */
function expectEnvelope(res, { action, language, input }) {
  const what = `${res.method} ${res.url}`;
  assert.equal(res.status, 200, `${what}: expected 200, got ${res.status}. Body: ${clip(res.text)}`);
  const body = jsonOf(res, what);
  assert.equal(body.ok, true, `${what}: ok must be true`);
  assert.equal(body.action, action, `${what}: wrong action`);
  assert.equal(body.language, language, `${what}: wrong language`);
  assert.equal(body.engine, undefined, `${what}: there is no engine field`);
  assert.equal(typeof body.output, 'string', `${what}: output must be a string`);

  assert.equal(
    body.input_bytes,
    Buffer.byteLength(input),
    `${what}: input_bytes must be the byte length of the submitted source (not its character count)`,
  );
  assert.equal(
    body.output_bytes,
    Buffer.byteLength(body.output),
    `${what}: output_bytes must be the byte length of output`,
  );
  assert.equal(
    body.saved_bytes,
    body.input_bytes - body.output_bytes,
    `${what}: saved_bytes must be input_bytes - output_bytes`,
  );
  const pct = Number(((body.saved_bytes / body.input_bytes) * 100).toFixed(1));
  assert.ok(
    Math.abs(body.saved_percent - pct) < 0.06,
    `${what}: saved_percent should be ${pct}, got ${body.saved_percent}`,
  );
  assert.ok(
    Math.abs(body.saved_percent * 10 - Math.round(body.saved_percent * 10)) < 1e-6,
    `${what}: saved_percent must be rounded to one decimal, got ${body.saved_percent}`,
  );
  assert.equal(typeof body.duration_ms, 'number', `${what}: duration_ms must be a number`);
  assert.ok(body.duration_ms >= 0, `${what}: duration_ms must not be negative`);

  const dur = Number(res.headers.get('x-formatter-duration'));
  assert.ok(Number.isFinite(dur) && dur >= 0, `${what}: X-Formatter-Duration must be a number of milliseconds`);
  return body;
}

/** The two CSS traps: both must survive. */
function assertCssTrapsIntact(out, engine) {
  assert.ok(
    out.includes('calc(100% + 5px)'),
    `LOUD — ${engine}: the spaces inside calc() were eaten.\n` +
      `  got: ${clip(out)}\n` +
      `  calc(100%+5px) is invalid CSS: the browser drops the declaration, so this silently\n` +
      `  breaks the layout of anything pushed through the service. clean-css keeps these\n` +
      `  spaces on its own, so a failure here is a bug in the wrapper.`,
  );
  assert.ok(
    /\.card\s+:is\(/.test(out) && !/\.card:is\(/.test(out),
    `LOUD — ${engine}: the descendant combinator before :is() was swallowed.\n` +
      `  got: ${clip(out)}\n` +
      `  ".card :is(a,b)" matches descendants; ".card:is(a,b)" matches the card itself.\n` +
      `  Collapsing that whitespace changes which elements are styled — never acceptable.`,
  );
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

async function freePort() {
  const srv = createServer();
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  const { port } = srv.address();
  await new Promise((res) => srv.close(res));
  return port;
}

function nodeHint() {
  const major = Number(process.versions.node.split('.')[0]);
  return major < 24
    ? `\n  note: this box runs node v${process.versions.node}; CONTRACTS.md requires Node 24 ` +
        `(node:sqlite is only unflagged there).`
    : '';
}

async function startServer({ env = {} } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'formatter-smoke-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      FORMATTER_PORT: String(port),
      FORMATTER_DATA_DIR: dataDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const rec = { child, dataDir, port, base: `http://127.0.0.1:${port}`, log: '', logTruncated: false };
  records.push(rec);
  const collect = (chunk) => {
    if (rec.log.length < LOG_CAP) rec.log += chunk;
    else rec.logTruncated = true;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  child.on('error', (err) => {
    exited = { code: null, signal: null, err };
  });

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    if (exited) {
      throw new Error(
        `server exited before it answered (code ${exited.code}, signal ${exited.signal})` +
          `${nodeHint()}\n--- server output ---\n${rec.log || '(nothing)'}`,
      );
    }
    try {
      // Any HTTP answer means it is listening; whether health is *correct* is a test.
      const res = await fetch(`${rec.base}/api/v1/health`, { signal: AbortSignal.timeout(2000) });
      await res.arrayBuffer();
      return rec;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      throw new Error(
        `server did not answer GET /api/v1/health on ${rec.base} within ${BOOT_TIMEOUT_MS / 1000}s ` +
          `(FORMATTER_DATA_DIR=${dataDir})${nodeHint()}\n` +
          `--- server output ---\n${rec.log || '(nothing)'}`,
      );
    }
    await sleep(150);
  }
}

/**
 * Ask the server to stop, then insist. fetch() holds keep-alive sockets open,
 * so a graceful close would sit there draining connections this process owns —
 * and killing it outright is the harsher privacy test anyway: nothing gets a
 * chance to tidy up on the way out.
 */
async function stopServer(rec) {
  if (!rec?.child) return;
  // exitCode stays null when a process is killed by a signal; signalCode is the
  // one that gets set. Checking only exitCode makes every later call wait again.
  const gone = () => rec.child.exitCode !== null || rec.child.signalCode !== null;
  if (gone()) return;
  const exited = once(rec.child, 'exit').catch(() => {});
  rec.child.kill();
  await Promise.race([exited, sleep(1200)]);
  if (gone()) return;
  try {
    rec.child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  await Promise.race([exited, sleep(3000)]);
}

// ---------------------------------------------------------------------------
// Small filesystem helpers
// ---------------------------------------------------------------------------

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

// ===========================================================================
// 1. The static site
// ===========================================================================

function assertHtmlPage(res, url, lang) {
  assert.equal(res.status, 200, `GET ${url}: expected 200, got ${res.status}. Body: ${clip(res.text)}`);
  const ct = res.headers.get('content-type') ?? '(none)';
  assert.match(ct, /text\/html/, `GET ${url}: expected a text/html content-type, got "${ct}"`);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.text);
  assert.ok(title, `GET ${url}: no <title> in the page — CONTRACTS.md puts one in via <!--SEO-->`);
  assert.ok(title[1].trim().length > 0, `GET ${url}: <title> is empty`);
  const html = /<html[^>]*\blang="([^"]+)"/i.exec(res.text);
  assert.ok(html, `GET ${url}: <html> carries no lang attribute`);
  assert.equal(html[1], lang, `GET ${url}: wrong lang attribute`);
  assert.ok(
    !res.text.includes('<!--SEO-->') && !res.text.includes('{{LANG}}'),
    `GET ${url}: an unsubstituted template placeholder reached dist/ — the build did not finish the page`,
  );
  return res.text;
}

test('site', 'GET / serves the English app page', async () => {
  assertHtmlPage(await http('/'), '/', 'en');
});

test('site', 'GET /ru/ serves the Russian app page', async () => {
  const html = assertHtmlPage(await http('/ru/'), '/ru/', 'ru');
  assert.ok(
    /[а-яё]{4}/i.test(html),
    'GET /ru/: no Russian text in the page — CONTRACTS.md says the build renders the strings in, ' +
      'so a visitor on /ru/ must not get an English page that swaps strings after load',
  );
});

test('site', 'GET /docs/ and /ru/docs/ serve the documentation page', async () => {
  assertHtmlPage(await http('/docs/'), '/docs/', 'en');
  assertHtmlPage(await http('/ru/docs/'), '/ru/docs/', 'ru');
});

test('site', 'the old /apps/formatter prefix is a 308 to the same path without it', async () => {
  for (const [from, to] of [['/apps/formatter', '/'], ['/apps/formatter/ru/docs/?x=1', '/ru/docs/?x=1']]) {
    const res = await fetch(BASE + from, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    assert.equal(res.status, 308, `GET ${from}: expected 308, got ${res.status}`);
    assert.equal(res.headers.get('location'), to, `GET ${from}: wrong Location`);
  }
});

test('site', 'an unknown path is a 404', async () => {
  const res = await http('/no/such/page-4f2a');
  assert.equal(res.status, 404, `GET /no/such/page-4f2a: expected 404, got ${res.status}`);
  // A site 404 may be an HTML page; if it answers JSON it must be the error shape.
  if (/application\/json/.test(res.headers.get('content-type') ?? '')) {
    expectError(res, 404, 'Not found');
  }
});

test('site', 'assets are served with sane content types', async () => {
  const files = [];
  for await (const file of walk(DIST)) files.push(file);
  const urlOf = (file) => `/${path.relative(DIST, file).split(path.sep).join('/')}`;
  const pick = (ext) =>
    files
      .filter((f) => f.toLowerCase().endsWith(ext))
      .map(urlOf)
      .sort((a, b) => a.length - b.length)[0];

  const css = pick('.css');
  const js = pick('.js');
  assert.ok(css, 'no .css file in dist/ — the build should have copied web/assets there');
  assert.ok(js, 'no .js file in dist/ — the build should have copied web/assets there');

  const cssRes = await http(css);
  assert.equal(cssRes.status, 200, `GET ${css}: expected 200, got ${cssRes.status}`);
  assert.match(
    cssRes.headers.get('content-type') ?? '(none)',
    /text\/css/,
    `GET ${css}: a stylesheet must be served as text/css`,
  );
  const jsRes = await http(js);
  assert.equal(jsRes.status, 200, `GET ${js}: expected 200, got ${jsRes.status}`);
  assert.match(
    jsRes.headers.get('content-type') ?? '(none)',
    /(text|application)\/javascript/,
    `GET ${js}: a script must be served as text/javascript`,
  );
  state.assets = { css, js };
});

test('site', 'the static site is not rate limited', async () => {
  // A single page pulls several assets at once; a 2/second cap on static files
  // would break the site on first load. CONTRACTS.md scopes the per-IP windows
  // to the API, and /api/v1/limits reports "what this IP has left" of it.
  const urls = ['/', '/docs/', '/ru/', '/ru/docs/', state.assets?.css, state.assets?.js].filter(Boolean);
  const results = await Promise.all(urls.map((u) => http(u)));
  const limited = results.filter((r) => r.status === 429).map((r) => r.url);
  assert.equal(
    limited.length,
    0,
    `the static site answered 429 for ${limited.join(', ')} — the rate limiter is reaching past the API`,
  );
});

test('site', 'text files come precompressed, and a versioned asset is cached for good', async () => {
  const get = (url, encoding) => new Promise((resolve, reject) => {
    httpGet(BASE + url, { headers: { 'Accept-Encoding': encoding } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)).on('end', () => resolve({ headers: res.headers, status: res.statusCode, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const page = await get('/', 'gzip, br');
  const plain = await get('/', 'identity');
  assert.equal(page.headers['content-encoding'], 'br');
  assert.equal(page.headers['cache-control'], 'no-cache');
  assert.match(page.headers.vary ?? '', /accept-encoding/i);
  assert.ok(brotliDecompressSync(page.body).equals(plain.body), 'the packed page must be the page');
  assert.ok(gunzipSync((await get('/', 'gzip, br;q=0')).body).equals(plain.body), 'br;q=0 must get gzip');
  assert.notEqual(page.headers.etag, plain.headers.etag, 'each encoding needs its own ETag');

  const asset = /(?:src|href)="(\/assets\/[^"]+\.css)\?v=([0-9a-f]{8})"/.exec(plain.body.toString());
  assert.ok(asset, 'the page must link versioned stylesheets');
  const cached = async (query) => (await get(asset[1] + query, 'br')).headers['cache-control'];
  assert.match(await cached(`?v=${asset[2]}`), /immutable/);
  assert.doesNotMatch(await cached('?v=00000000'), /immutable/, 'an unknown version must not be cached for good');
  assert.doesNotMatch(await cached(''), /immutable/);
  assert.equal((await get('/index.html.br', 'br')).status, 404);
});

test('site', 'sitemap.xml lists all 24 URLs', async () => {
  const res = await http('/sitemap.xml');
  assert.equal(res.status, 200, `GET /sitemap.xml: expected 200, got ${res.status}`);
  assert.match(res.headers.get('content-type') ?? '(none)', /xml/, 'GET /sitemap.xml: expected an XML content-type');
  const locs = res.text.match(/<loc>/g) ?? [];
  assert.equal(
    locs.length,
    LANGS.length * 2,
    `GET /sitemap.xml: expected ${LANGS.length * 2} <loc> entries (12 languages x 2 pages), got ${locs.length}`,
  );
  assert.ok(!res.text.includes('/en/'), 'GET /sitemap.xml: English is the root, never /en/');
});

// ===========================================================================
// 2. Format round-trips
// ===========================================================================

const ROUNDTRIPS = [
  { lang: 'css', src: CSS_SRC, min: CSS_MIN_SRC, marker: 'keep-css-marker' },
  { lang: 'js', src: JS_SRC, min: JS_MIN_SRC, marker: 'KEEP_JS_MARKER' },
  { lang: 'html', src: HTML_SRC, min: HTML_MIN_SRC, marker: 'keep-html-marker' },
];

for (const { lang, src, min, marker } of ROUNDTRIPS) {
  test('format', `${lang}: minify shrinks the source and keeps its marker`, async () => {
    const res = await postForm(`/api/v1/minify/${lang}`, src);
    const body = expectEnvelope(res, { action: 'minify', language: lang, input: src });
    assert.ok(
      body.output_bytes < body.input_bytes,
      `minify ${lang}: output (${body.output_bytes} B) is not smaller than the input (${body.input_bytes} B)` +
        `\n  got: ${clip(body.output)}`,
    );
    assert.ok(body.saved_bytes > 0, `minify ${lang}: saved_bytes must be positive`);
    assert.ok(
      body.output.includes(marker),
      `minify ${lang}: the marker "${marker}" did not survive minification\n  got: ${clip(body.output)}`,
    );
    state[`${lang}Min`] = body.output;
  });

  test('format', `${lang}: beautify grows the minified source back out`, async () => {
    const input = state[`${lang}Min`] ?? min;
    const res = await postForm(`/api/v1/beautify/${lang}`, input);
    const body = expectEnvelope(res, { action: 'beautify', language: lang, input });
    assert.ok(
      body.output_bytes > body.input_bytes,
      `beautify ${lang}: output (${body.output_bytes} B) is not bigger than the input (${body.input_bytes} B)` +
        `\n  got: ${clip(body.output)}`,
    );
    assert.ok(body.saved_bytes < 0, `beautify ${lang}: saved_bytes must be negative here (the source grew)`);
    assert.ok(
      body.output.includes('\n'),
      `beautify ${lang}: the output has no newlines, so nothing was beautified\n  got: ${clip(body.output)}`,
    );
    assert.ok(
      body.output.includes(marker),
      `beautify ${lang}: the marker "${marker}" did not survive\n  got: ${clip(body.output)}`,
    );
  });
}

test('format', 'minified output is comparable to a good minifier', async () => {
  const big = ('{' + JS_SRC + '}\n').repeat(40);
  const css = (CSS_SRC + '\n').repeat(40);
  const jsRes = expectEnvelope(await postForm('/api/v1/minify/js', big), { action: 'minify', language: 'js', input: big });
  assert.ok(jsRes.saved_percent > 40, `js minify saved only ${jsRes.saved_percent}%`);
  const cssRes = expectEnvelope(await postForm('/api/v1/minify/css', css), { action: 'minify', language: 'css', input: css });
  assert.ok(cssRes.saved_percent > 20, `css minify saved only ${cssRes.saved_percent}%`);
});

test('format', 'js minify mangles locals and drops comments', async () => {
  const body = expectEnvelope(await postForm('/api/v1/minify/js', JS_SRC), { action: 'minify', language: 'js', input: JS_SRC });
  assert.ok(!body.output.includes('a comment the minifier should drop'), 'comments must be dropped');
  assert.ok(!body.output.includes('first'), 'local names must be mangled');
  assert.ok(!body.output.includes('\n'), 'the output must be one line');
});

test('format', 'indent=4 and indent=tab change the beautified indentation', async () => {
  const four = await postForm('/api/v1/beautify/css?indent=4', CSS_MIN_SRC);
  const fourBody = expectEnvelope(four, { action: 'beautify', language: 'css', input: CSS_MIN_SRC });
  assert.match(
    fourBody.output,
    /\n {4}\S/,
    `indent=4: expected a line indented with four spaces\n  got: ${clip(fourBody.output)}`,
  );
  const tab = await postForm('/api/v1/beautify/css?indent=tab', CSS_MIN_SRC);
  const tabBody = expectEnvelope(tab, { action: 'beautify', language: 'css', input: CSS_MIN_SRC });
  assert.match(tabBody.output, /\n\t\S/, `indent=tab: expected a tab-indented line\n  got: ${clip(tabBody.output)}`);
});

// ===========================================================================
// 3. The safety property that matters most
// ===========================================================================

test('format', 'calc() spacing and a descendant :is() survive minification', async () => {
  const res = await postForm('/api/v1/minify/css', CSS_TRAPS);
  const body = expectEnvelope(res, { action: 'minify', language: 'css', input: CSS_TRAPS });
  assertCssTrapsIntact(body.output, 'minify');
});

test('format', 'calc() spacing survives beautification too', async () => {
  const res = await postForm('/api/v1/beautify/css', CSS_MIN_SRC);
  const body = expectEnvelope(res, { action: 'beautify', language: 'css', input: CSS_MIN_SRC });
  assertCssTrapsIntact(body.output, 'beautify');
});

// ===========================================================================
// 4. Request shapes
// ===========================================================================

test('format', 'form, JSON and raw bodies produce the same output', async () => {
  const url = '/api/v1/minify/css';
  const form = expectEnvelope(await postForm(url, CSS_SRC), { action: 'minify', language: 'css', input: CSS_SRC });
  const json = expectEnvelope(await postJson(url, CSS_SRC), { action: 'minify', language: 'css', input: CSS_SRC });
  const raw = expectEnvelope(await postRaw(url, CSS_SRC), { action: 'minify', language: 'css', input: CSS_SRC });

  assert.equal(json.output, form.output, 'the JSON body produced different output than the form-encoded one');
  assert.equal(raw.output, form.output, 'the raw body produced different output than the form-encoded one');
  assert.equal(json.input_bytes, form.input_bytes, 'input_bytes must count the submitted source, not the envelope');
  assert.equal(raw.input_bytes, form.input_bytes, 'input_bytes must count the submitted source, not the envelope');
});

test('format', 'curl --data-binary works without a content type of its own', async () => {
  const res = await post('/api/v1/minify/css', CSS_SRC, 'application/x-www-form-urlencoded');
  expectEnvelope(res, { action: 'minify', language: 'css', input: CSS_SRC });
  expectError(await post('/api/v1/minify/css', 'code=%2Ea%7B%7D', 'application/x-www-form-urlencoded'), 400, 'Missing input');
});

// ===========================================================================
// 5. Raw endpoints
// ===========================================================================

test('format', '/raw answers text/plain with exactly the output', async () => {
  const json = expectEnvelope(await postForm('/api/v1/minify/css', CSS_SRC), {
    action: 'minify',
    language: 'css',
    input: CSS_SRC,
  });
  const raw = await postForm('/api/v1/minify/css/raw', CSS_SRC);
  assert.equal(raw.status, 200, `POST /minify/css/raw: expected 200, got ${raw.status}. Body: ${clip(raw.text)}`);
  assert.equal(
    raw.headers.get('content-type'),
    'text/plain; charset=utf-8',
    'CONTRACTS.md spells the raw content type out exactly',
  );
  assert.equal(raw.text, json.output, 'the raw body must be the result and nothing else — no wrapper, no newline');
  assert.equal(raw.headers.get('x-formatter-engine'), null, 'there is no engine header');
  assert.ok(
    Number.isFinite(Number(raw.headers.get('x-formatter-duration'))),
    '/raw carries the same X-Formatter-Duration header',
  );
});

// ===========================================================================
// 6. Errors
// ===========================================================================

test('error', 'an empty body is 400 Missing input', async () => {
  expectError(await post('/api/v1/minify/css', '', 'text/plain'), 400, 'Missing input');
});

test('error', 'an empty input field is 400 Missing input', async () => {
  expectError(
    await post('/api/v1/minify/css', 'input=', 'application/x-www-form-urlencoded'),
    400,
    'Missing input',
  );
});

test('error', 'an unknown language is 415 Unsupported language', async () => {
  expectError(await postForm('/api/v1/minify/ruby', 'puts 1'), 415, 'Unsupported language');
});

test('error', 'GET on a format route is 405 Method not allowed', async () => {
  expectError(await api('/api/v1/minify/css'), 405, 'Method not allowed');
});

test('error', 'an unknown API path is 404 Not found', async () => {
  expectError(await api('/api/v1/no-such-route'), 404, 'Not found');
});

test('error', 'a body over 2 MB is 413 Payload too large', async () => {
  const chunk = '.filler-rule{color:#abcdef;padding:1px}\n';
  const body = chunk.repeat(Math.ceil((MAX_BYTES + 8192) / chunk.length));
  assert.ok(Buffer.byteLength(body) > MAX_BYTES, 'test bug: the oversized body is not oversized');
  expectError(
    await post('/api/v1/minify/css', body, 'text/plain'),
    413,
    'Payload too large',
  );
});

test('error', 'an oversized body sent without a length still gets its 413', async () => {
  const chunk = 'a'.repeat(64 * 1024);
  const { status, text } = await new Promise((resolve, reject) => {
    const req = httpRequest(`${BASE}/api/v1/minify/css`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked', 'X-Forwarded-For': '198.51.100.77' },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; }).on('end', () => { req.destroy(); resolve({ status: res.statusCode, text: body }); });
    });
    req.on('error', reject);
    for (let sent = 0; sent <= MAX_BYTES; sent += chunk.length) req.write(chunk);
  });
  assert.equal(status, 413, clip(text));
  assert.equal(JSON.parse(text).errors[0].title, 'Payload too large');
});

test('error', 'broken JavaScript is 422 Malformed input with a position', async () => {
  const body = expectError(await postForm('/api/v1/minify/js', 'function ( {'), 422, 'Malformed input');
  assert.match(body.errors[0].detail, /Unexpected|line|\(\d+,\d+\)/i, `no parser detail: ${body.errors[0].detail}`);
});

test('error', 'broken CSS is 422 Malformed input', async () => {
  expectError(await postForm('/api/v1/minify/css', '@media {{{ ;;; }'), 422, 'Malformed input');
});

test('error', 'broken HTML is 422 Malformed input', async () => {
  expectError(await postForm('/api/v1/minify/html', '<div><p></div></span'), 422, 'Malformed input');
});

test('error', 'a syntax error on a /raw route is the same JSON error', async () => {
  expectError(await postForm('/api/v1/minify/js/raw', 'function ( {'), 422, 'Malformed input');
});

test('error', 'errors on a /raw route are JSON too', async () => {
  // CONTRACTS.md: "Every error, on both forms, is JSON".
  expectError(await postForm('/api/v1/minify/ruby/raw', 'puts 1'), 415, 'Unsupported language');
});

test('error', 'the health endpoint answers', async () => {
  const res = await http('/api/v1/health');
  assert.equal(res.status, 200, `GET /api/v1/health: expected 200, got ${res.status}. Body: ${clip(res.text)}`);
  assert.ok(res.text.length > 0, 'GET /api/v1/health: expected a body');
});

// ===========================================================================
// 7. The time budget — a server with a 1 ms budget, so every job overruns it
// ===========================================================================

test('budget', 'a job over its time budget is 422 and the server keeps answering', async () => {
  const body = expectError(await postForm('/api/v1/minify/js', JS_SRC), 422, 'Malformed input');
  assert.match(body.errors[0].detail, /too long/, `unexpected detail: ${body.errors[0].detail}`);
  const health = await http('/api/v1/health');
  assert.equal(health.status, 200, 'the server must survive a killed worker');
  expectError(await postForm('/api/v1/minify/css', CSS_SRC), 422, 'Malformed input');
});

// ===========================================================================
// 8. Rate limiting — its own server, so the windows start empty
// ===========================================================================

/** Read a window's remaining count: headers first, then whatever the body offers. */
function remainingOf(res, body, window) {
  const header = res.headers.get(`x-ratelimit-remaining-${window}`);
  if (header !== null && header !== '') {
    const n = Number(header);
    assert.ok(Number.isFinite(n), `X-RateLimit-Remaining-${window} is not a number: "${header}"`);
    return n;
  }
  const dug = dig(body, window);
  assert.notEqual(
    dug,
    undefined,
    `no remaining count for the ${window} window — expected an X-RateLimit-Remaining-${window} header ` +
      `or a body carrying {"${window}":{"remaining":n}} / {"remaining":{"${window}":n}}. Got: ${clip(res.text)}`,
  );
  return dug;
}

const norm = (key) => key.toLowerCase().replace(/[^a-z]/g, '');
/** Keys that hold the cap rather than what is left of it — never read those. */
const CAP_KEYS = new Set(['limit', 'limits', 'cap', 'caps', 'max', 'quota']);

function dig(node, window) {
  if (node === null || typeof node !== 'object') return undefined;
  const entries = Object.entries(node);
  // {"remaining": {"second": 0}}
  for (const [key, value] of entries) {
    if (norm(key) === 'remaining' && value && typeof value === 'object' && typeof value[window] === 'number') {
      return value[window];
    }
  }
  // {"remaining_second": 0} or {"second": {"remaining": 0}}
  for (const [key, value] of entries) {
    const k = norm(key);
    if ((k === `remaining${window}` || k === `${window}remaining`) && typeof value === 'number') return value;
    if (k === window && value && typeof value === 'object') {
      for (const name of ['remaining', 'left', 'available']) {
        if (typeof value[name] === 'number') return value[name];
      }
    }
  }
  for (const [key, value] of entries) {
    if (CAP_KEYS.has(norm(key))) continue;
    if (norm(key) === window && typeof value === 'number') return value;
    const found = dig(value, window);
    if (found !== undefined) return found;
  }
  return undefined;
}

test('limit', 'the third request inside a second is 429 with Retry-After', async () => {
  const url = '/api/v1/minify/css';
  const src = '.rate-marker{color:#ff0000}';
  // Warm the lazy formatter import first, then let the second window clear, so
  // the burst below really does land inside one second.
  await postForm(url, src);

  let burst = null;
  for (let attempt = 1; attempt <= 3 && !burst; attempt++) {
    paceLog = [];
    await sleep(1300);
    const started = Date.now();
    const first = await http(url, {
      method: 'POST',
      body: `input=${encodeURIComponent(src)}`,
      type: 'application/x-www-form-urlencoded',
    });
    const second = await http(url, {
      method: 'POST',
      body: `input=${encodeURIComponent(src)}`,
      type: 'application/x-www-form-urlencoded',
    });
    const third = await http(url, {
      method: 'POST',
      body: `input=${encodeURIComponent(src)}`,
      type: 'application/x-www-form-urlencoded',
    });
    const limits = await http('/api/v1/limits');
    const elapsed = Date.now() - started;
    if (elapsed < 900) burst = { first, second, third, limits, elapsed };
    else note(`rate-limit burst took ${elapsed}ms, retrying (attempt ${attempt})`);
  }
  assert.ok(burst, 'could not fire three requests inside one second — the server is answering too slowly to test');

  assert.equal(burst.first.status, 200, `first request of the second: expected 200, got ${burst.first.status}`);
  assert.equal(burst.second.status, 200, `second request of the second: expected 200, got ${burst.second.status}`);
  assert.equal(
    burst.third.status,
    429,
    `third request inside one second: expected 429 (the limit is ${PER_SECOND}/second), got ${burst.third.status}`,
  );

  expectError(burst.third, 429, 'Too many requests');

  const retryAfter = burst.third.headers.get('retry-after');
  assert.ok(retryAfter !== null, 'a 429 must carry Retry-After');
  const seconds = Number(retryAfter);
  assert.ok(
    Number.isInteger(seconds) && seconds > 0,
    `Retry-After must be a whole number of seconds until the tightest window reopens, got "${retryAfter}"`,
  );

  assert.equal(
    burst.third.headers.get('x-ratelimit-remaining-second'),
    '0',
    'a 429 from the second window must report X-RateLimit-Remaining-Second: 0',
  );
  for (const window of ['second', 'minute', 'hour', 'day', 'month']) {
    assert.ok(
      burst.third.headers.get(`x-ratelimit-remaining-${window}`) !== null,
      `a rate-limited response must report every window; X-RateLimit-Remaining-${window} is missing`,
    );
  }
  // The two that got through are rate-limited responses too, and must count down.
  const firstLeft = remainingOf(burst.first, null, 'second');
  const secondLeft = remainingOf(burst.second, null, 'second');
  assert.ok(
    firstLeft > secondLeft && secondLeft === 0,
    `the second window must count down 1 then 0 across the two accepted requests, got ${firstLeft} then ${secondLeft}`,
  );
  state.burst = burst;
});

test('limit', 'GET /api/v1/limits reports the same state without spending a request', async () => {
  const burst = state.burst;
  assert.ok(burst, 'the burst test did not get far enough to leave a spent window behind');

  // Captured inside the same second as the 429 above.
  assert.equal(burst.limits.status, 200, 'GET /api/v1/limits must answer even when a window is spent');
  const snapshot = jsonOf(burst.limits);
  assert.equal(
    remainingOf(burst.limits, snapshot, 'second'),
    0,
    'GET /api/v1/limits disagreed with the 429 it was asked about: the second window was spent',
  );

  // Asking twice must not change the answer.
  const a = await http('/api/v1/limits');
  const b = await http('/api/v1/limits');
  assert.equal(a.status, 200, `GET /api/v1/limits: expected 200, got ${a.status}`);
  assert.equal(b.status, 200, `GET /api/v1/limits: expected 200, got ${b.status}`);
  const aBody = jsonOf(a);
  const bBody = jsonOf(b);
  for (const window of ['minute', 'hour', 'day', 'month']) {
    assert.equal(
      remainingOf(b, bBody, window),
      remainingOf(a, aBody, window),
      `the ${window} window moved between two consecutive GET /api/v1/limits — reading the limits spent a request`,
    );
  }
});

test('limit', 'GET /api/v1/health is never rate limited', async () => {
  const results = [];
  for (let i = 0; i < 6; i++) results.push(await http('/api/v1/health'));
  const limited = results.filter((r) => r.status === 429).length;
  assert.equal(
    limited,
    0,
    `${limited} of 6 rapid health checks came back 429 — CONTRACTS.md exempts /api/v1/health, ` +
      'and a rate-limited liveness probe takes the container down',
  );
  for (const res of results) {
    assert.equal(res.status, 200, `GET /api/v1/health: expected 200, got ${res.status}`);
  }
});

// ===========================================================================
// 9. Privacy — the claim the site makes
// ===========================================================================

test('error', 'a request carrying a nonce is accepted (privacy fixture)', async () => {
  const res = await postForm('/api/v1/minify/css', PRIVACY_SRC);
  const body = expectEnvelope(res, { action: 'minify', language: 'css', input: PRIVACY_SRC });
  assert.ok(body.output.includes(NONCE), 'the nonce should survive minification, or the sweep below proves nothing');
  state.privacySubmitted = true;
});

test('privacy', 'no submitted code is written under the data directory', async () => {
  assert.ok(state.privacySubmitted, 'the privacy fixture never reached the server');
  const hits = [];
  let seen = 0;
  for (const rec of records) {
    for await (const file of walk(rec.dataDir)) {
      seen++;
      const buf = await readFile(file);
      for (const secret of SECRETS) {
        if (buf.includes(secret)) hits.push(`${path.relative(rec.dataDir, file)} contains "${clip(secret, 40)}"`);
      }
    }
  }
  if (seen === 0) {
    const memory = records.some((rec) => /in memory|node:sqlite/i.test(rec.log));
    note(
      memory
        ? 'the data directory stayed empty because this Node build has no node:sqlite, so the counters ' +
          'were held in memory — re-run the sweep on Node 24 to exercise it against a real database'
        : 'the data directory held no files — the server may keep its counters somewhere else',
    );
  }
  assert.deepEqual(
    hits,
    [],
    `submitted code reached disk under FORMATTER_DATA_DIR:\n  ${hits.join('\n  ')}\n` +
      'CONTRACTS.md: "The code that passes through is never written to disk and never logged."',
  );
});

test('privacy', 'no submitted code appears in the server log', async () => {
  const hits = [];
  for (const rec of records) {
    for (const secret of SECRETS) {
      if (rec.log.includes(secret)) hits.push(`the server logged "${clip(secret, 40)}"`);
    }
    if (rec.logTruncated) note(`the server printed more than ${LOG_CAP} bytes; the log scan is partial`);
  }
  assert.deepEqual(
    hits,
    [],
    `submitted code was logged:\n  ${hits.join('\n  ')}\n` +
      'CONTRACTS.md: logs carry a truncated IP hash, the language, the action, the byte count, ' +
      'and the duration — nothing else.',
  );
});

// ===========================================================================
// Runner
// ===========================================================================

async function main() {
  process.stdout.write(`formatter smoke — node ${process.versions.node}, ${ROOT}\n`);

  if (!existsSync(path.join(DIST, 'index.html'))) {
    process.stdout.write(
      '\ndist/ has not been built.\n' +
        '  Run `npm run build` first — the server serves dist/, never web/, so there is\n' +
        '  nothing for these tests to talk to until the localised build has run.\n',
    );
    return 1;
  }

  const started = Date.now();
  const failures = [];
  let passed = 0;
  let skipped = 0;

  for (const [phase, list] of phases) {
    process.stdout.write(`\n# ${phase}\n`);
    let bootError = null;
    let server = null;
    const opts = PHASE_SERVER[phase];
    if (opts) {
      try {
        server = await startServer(opts);
        BASE = server.base;
        paceLog = [];
      } catch (err) {
        bootError = err;
      }
    }

    for (const { title, fn } of list) {
      const at = Date.now();
      if (bootError) {
        failures.push({ phase, title, error: bootError });
        process.stdout.write(`  FAIL ${title} (server never started)\n`);
        continue;
      }
      try {
        await fn();
        passed++;
        process.stdout.write(`  ok   ${title} (${Date.now() - at}ms)\n`);
      } catch (err) {
        if (err instanceof Skipped) {
          skipped++;
          process.stdout.write(`  skip ${title} — ${err.message}\n`);
        } else {
          failures.push({ phase, title, error: err });
          process.stdout.write(`  FAIL ${title} (${Date.now() - at}ms)\n`);
        }
      }
    }

    if (server) await stopServer(server);
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (notes.length) {
    process.stdout.write('\nnotes:\n');
    for (const n of notes) process.stdout.write(`  - ${n}\n`);
  }
  if (failures.length) {
    process.stdout.write('\nfailures:\n');
    for (const f of failures) {
      const message = String(f.error?.message ?? f.error).trim().replace(/\n/g, '\n      ');
      process.stdout.write(`\n  ${f.phase}: ${f.title}\n      ${message}\n`);
    }
  }
  process.stdout.write(
    `\n${passed} passed, ${failures.length} failed, ${skipped} skipped in ${seconds}s\n`,
  );
  return failures.length ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  process.stdout.write(`\nthe suite itself broke: ${err?.stack ?? err}\n`);
  code = 1;
} finally {
  for (const rec of records) {
    await stopServer(rec);
    await rm(rec.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}
// Flush before exiting: fetch keeps sockets alive for a few seconds otherwise.
await new Promise((resolve) => process.stdout.write('', resolve));
process.exit(code);
