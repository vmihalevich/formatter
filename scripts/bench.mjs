#!/usr/bin/env node
// Load bench over HTTP against a private server on a throwaway data directory.
//   node scripts/bench.mjs [port] [--server=/path/to/server.mjs] [--only='minify css']
// Every request carries its own X-Forwarded-For, so the per-IP windows stay out
// of the numbers while their cost stays in.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv.find((a) => /^\d+$/.test(a)) || 4375);
const SERVER = process.argv.find((a) => a.startsWith('--server='))?.slice(9) || path.join(ROOT, 'src/server.mjs');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
const KB = 1024;
const SIZES = { '1KB': KB, '100KB': 100 * KB, '1.9MB': 1900 * KB };

const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

function corpus() {
  const css = readdirSync(path.join(ROOT, 'web/assets')).filter((f) => f.endsWith('.css'))
    .map((f) => read(`web/assets/${f}`)).join('\n');
  const jsFiles = ['node_modules/js-beautify/js/lib/beautify.js', 'node_modules/js-beautify/js/lib/beautify-html.js',
    'web/assets/editor.js', 'web/assets/app.js', 'web/assets/chrome.js'].map(read);
  const html = read('web/template/app.html') + read('web/template/docs.html');
  const rules = css.split(/(?<=\n\})\n/).filter((r) => (r.match(/\{/g) || []).length === (r.match(/\}/g) || []).length);
  const blocks = html.split(/\n(?=\s*<section)/).filter((b) => b.includes('</section>')).map((b) => b.slice(0, b.lastIndexOf('</section>') + 10));
  const fill = (parts, size, wrap) => {
    let out = '';
    for (let i = 0; ; i++) {
      const next = wrap(parts[i % parts.length], i);
      if (out.length + next.length > size && out) return out;
      out += next;
      if (out.length > size) return out;
    }
  };
  const fns = jsFiles[2].split(/\n(?= {2}function )/).slice(1, -6)
    .map((f) => f.slice(0, f.lastIndexOf('\n  }') + 4)).filter((f) => f.length < 3000 && f.endsWith('}'));
  return (lang, size) => {
    if (lang === 'css') return fill(rules, size, (r, i) => `${r.replace(/\.([a-z])/, `.x${i}-$1`)}\n`);
    if (lang === 'html') return `<!doctype html><html><head><title>t</title></head><body>${fill(blocks, size, (b) => b)}</body></html>`;
    if (size < 5000) return fill(fns, size, (f) => `${f}\n`);
    return fill(jsFiles, size, (f, i) => `(function m${i}(module, exports, require){${f}\n})({},{},x);\n`);
  };
}

const pct = (list, p) => list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] : NaN;
let ip = 0;
const nextIp = () => { ip += 1; return `10.${(ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`; };

async function shoot(url, body) {
  const t = performance.now();
  const res = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'text/plain', 'x-forwarded-for': nextIp() } });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${res.status} ${url} ${text.slice(0, 200)}`);
  return performance.now() - t;
}

const rss = (pid) => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024);

async function boot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'formatter-bench-'));
  const child = spawn(process.execPath, [`--max-old-space-size=${process.env.BENCH_HEAP || 112}`, SERVER], {
    env: { ...process.env, FORMATTER_PORT: String(PORT), FORMATTER_DATA_DIR: dir }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 100; i++) {
    try { await (await fetch(`${base}/api/v1/health`)).text(); break; } catch { await new Promise((r) => setTimeout(r, 30)); }
  }
  return { base, pid: child.pid, stop: () => { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); } };
}

const make = corpus();
const f1 = (n) => n.toFixed(n < 10 ? 1 : 0).padStart(7);

// How long a 1 KB stylesheet takes while somebody else's 1.9 MB script is running.
async function besideHeavyJob() {
  const s = await boot();
  const css = make('css', KB);
  const url = `${s.base}/api/v1/minify/css/raw`;
  try {
    await shoot(url, css);
    let done = false;
    const heavy = shoot(`${s.base}/api/v1/minify/js/raw`, make('js', 1900 * KB)).finally(() => { done = true; });
    await new Promise((r) => setTimeout(r, 200));
    const runs = [];
    while (!done) { runs.push(await shoot(url, css)); await new Promise((r) => setTimeout(r, 20)); }
    await heavy;
    console.log(`minify css 1KB beside a 1.9 MB js job: n=${runs.length} p50=${f1(pct(runs, 0.5)).trim()} max=${f1(Math.max(...runs)).trim()} ms, ${rss(s.pid)} MB`);
  } finally { s.stop(); }
}

async function staticFiles() {
  const s = await boot();
  try {
    for (const url of ['/', '/assets/app.js', '/docs/']) {
      const runs = [];
      let bytes = 0;
      const t0 = performance.now();
      for (let i = 0; i < 300; i++) {
        const t = performance.now();
        const res = await fetch(s.base + url, { headers: { 'accept-encoding': 'br, gzip' } });
        bytes = Number(res.headers.get('content-length')) || bytes;
        await res.arrayBuffer();
        runs.push(performance.now() - t);
      }
      console.log(`GET ${url.padEnd(16)} p50=${pct(runs, 0.5).toFixed(2)} p95=${pct(runs, 0.95).toFixed(2)} ms, ${bytes} bytes on the wire, ${(300 / (performance.now() - t0) * 1000).toFixed(0)} req/s`);
    }
  } finally { s.stop(); }
}

if (!ONLY) {
  await besideHeavyJob();
  await staticFiles();
}
console.log('case                      first    p50    p95   c4-p50  c4-p95  req/s  peakRSS');

for (const action of ['minify', 'beautify']) {
  for (const lang of ['css', 'js', 'html']) {
    if (ONLY && ONLY !== `${action} ${lang}`) continue;
    const s = await boot();
    try {
      for (const [name, size] of Object.entries(SIZES)) {
        const body = make(lang, size);
        const url = `${s.base}/api/v1/${action}/${lang}/raw`;
        const first = await shoot(url, body);
        const runs = [];
        const until = performance.now() + 1500;
        const max = name === '1KB' ? 200 : 30;
        while (runs.length < max && (runs.length < 2 || performance.now() < until)) runs.push(await shoot(url, body));
        const par = [];
        const t0 = performance.now();
        const n = name === '1KB' ? 200 : name === '100KB' ? 24 : 4;
        let left = n;
        await Promise.all([0, 1, 2, 3].map(async () => { while (left-- > 0) par.push(await shoot(url, body)); }));
        const rps = n / ((performance.now() - t0) / 1000);
        console.log(`${`${action} ${lang} ${name}`.padEnd(22)}${f1(first)}${f1(pct(runs, 0.5))}${f1(pct(runs, 0.95))}  ${f1(pct(par, 0.5))} ${f1(pct(par, 0.95))}${f1(rps)}  ${rss(s.pid)} MB`);
      }
    } catch (e) { console.log(`${action} ${lang}: ${e.message}`); } finally { s.stop(); }
  }
}
