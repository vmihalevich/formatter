// Correctness of the formatters themselves: `node --test test/engines.test.mjs`.
// The rule under test is one: minified code has to mean what the source meant.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { compactCss, CssSyntaxError } from '../src/engines/css-compact.mjs';
import { minifyLocal, beautifyLocal } from '../src/engines/local.mjs';
import { runJob } from '../src/engines/pool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const min = async (language, code) => (await minifyLocal(language, code)).output;
const sheets = readdirSync(path.join(ROOT, 'web/assets')).filter((f) => f.endsWith('.css')).map((f) => read(`web/assets/${f}`));

test('css: nothing that only looks odd is lost', async () => {
  const keep = [
    ['.a { color: red; &:hover { color: blue; } }', '.a{color:red;&:hover{color:'],
    ['.a { .b & { top: 0 } @media (min-width: 1px) { top: 1px } }', '@media (min-width:1px){top:1px}'],
    ['.a { span { top: 0 } }', 'span{top:0}'],
    ['@scope (.a) to (.b) { p { top: 0 } }', '@scope (.a) to (.b){p{top:0}}'],
    ['@starting-style { .a { opacity: 0 } }', '@starting-style{.a{opacity:0}}'],
    ['@container side (width > 400px) { .a { top: 0 } }', '@container side (width > 400px){.a{top:0}}'],
    ['@layer base, theme;', '@layer base,theme;'],
    ['@property --x { syntax: "<length>"; inherits: false; initial-value: 0px }', 'initial-value:0px'],
    ['.a { width: calc(100% - (2 * var(--gap))) }', 'calc(100% - (2 * var(--gap)))'],
    ['.a :is(b, i) > c + d ~ e {top:0}', '.a :is(b,i)>c+d~e{top:0}'],
    ['.a { content: "  /* not a comment */  " }', '"  /* not a comment */  "'],
    ['.a { background: url( data:image/png;base64,AA//BB== ) }', 'data:image/png;base64,AA//BB=='],
    ['/*! licence */ .a { top: 0 }', '/*! licence */'],
  ];
  for (const [source, part] of keep) {
    const out = await min('css', source);
    assert.ok(out.includes(part), `${source}\n  -> ${out}\n  lacks ${part}`);
  }
});

test('css: a nested sheet inside a page keeps its rules', async () => {
  const out = await min('html', '<!doctype html><style>.a { color: red; &:hover { color: blue } }</style><p>x</p>');
  assert.match(out, /&:hover\{color:/);
});

test('css: broken sheets are refused, unclosed ones are closed', () => {
  for (const source of ['a{}}', '{color:red}', '@media {{{ ;;; }']) {
    assert.throws(() => compactCss(source), CssSyntaxError, source);
  }
  assert.equal(compactCss('.a{color:red').output, '.a{color:red}');
});

test('css: compacting twice changes nothing', () => {
  for (const sheet of sheets) {
    const once = compactCss(sheet).output;
    assert.equal(compactCss(once).output, once);
  }
});

test('css: clean-css reads the compacted sheet as it reads the source', () => {
  const CleanCSS = require('clean-css');
  const level1 = (css) => new CleanCSS({ level: 1, inline: ['none'], rebase: false }).minify(css).styles;
  const flat = (css) => css.replace(/,\s+/g, ',');
  let compared = 0;
  for (const sheet of sheets) {
    const { output, nested } = compactCss(sheet);
    if (nested) continue;
    assert.equal(flat(level1(output)), flat(level1(sheet)));
    compared += 1;
  }
  assert.ok(compared > 2, 'the comparison needs flat sheets to compare');
});

test('js: a minified library still does its job', async () => {
  for (const name of ['js/lib/beautify.js', 'js/lib/beautify-css.js']) {
    const file = require.resolve(`js-beautify/${name}`);
    const load = (code) => {
      const module = { exports: {} };
      vm.runInNewContext(`(function (module, exports, require) {${code}\n})`)(module, module.exports, require);
      return module.exports.js_beautify ?? module.exports.css_beautify;
    };
    const source = readFileSync(file, 'utf8');
    const before = load(source);
    const after = load(await min('js', source));
    const sample = name.includes('css') ? sheets.join('\n') : read('web/assets/editor.js');
    assert.equal(after(sample), before(sample), name);
  }
});

test('js: values, not only syntax, survive', async () => {
  const source = `
    class Box { #v = 1; static make(v = 2) { const b = new Box(); b.#v = v; return b; } get v() { return this.#v ?? 0; } }
    const tag = (s, ...v) => s.raw.join('|') + v.join(',');
    const { a, ...rest } = { a: 1, b: [1, , 3], c: null };
    var hoisted = typeof later; var later = 1;
    result = JSON.stringify([Box.make(7).v, tag\`x\\n\${1 + 1}y\`, rest, hoisted, 0.1 + 0.2, 2 ** 10, /a\\/b/gi.source,
      [3, 1, 2].sort((x, y) => x - y), rest?.c?.d === undefined, [..."añ😀"].length, -0 === 0, 1e21 + '']);`;
  const run = (code) => { const box = { result: null }; vm.runInNewContext(code, box); return box.result; };
  assert.equal(run(await min('js', source)), run(source));
});

test('js: top-level await parses, and top-level names stay', async () => {
  const out = await min('js', 'const reply = await fetch("/x");\nexport const answer = await reply.json();');
  assert.match(out, /reply/);
  assert.match(out, /answer/);
  await assert.rejects(min('js', 'await await await ('), { kind: 'invalid' });
});

test('html: text, pre and scripts keep their meaning', async () => {
  const out = await min('html', `<!doctype html><p>a <b>b</b> c</p><pre>  two
   lines </pre><textarea>  x </textarea><script>window.x = 1 // note
window.y = 2</script><script type="application/ld+json">{ "a": 1 }</script><script>function ( {</script>`);
  assert.match(out, /a <b>b<\/b> c/);
  assert.ok(out.includes('<pre>  two\n   lines </pre>'));
  assert.ok(out.includes('<textarea>  x </textarea>'));
  assert.ok(out.includes('function ( {'), 'a script that does not parse stays as written');
  const box = { window: {} };
  vm.runInNewContext(/<script>(.*?)<\/script>/s.exec(out)[1], box);
  assert.deepEqual({ ...box.window }, { x: 1, y: 2 });
});

test('beautify undoes minify for the reader, not for the machine', async () => {
  const source = '.a{color:red;&:hover{top:0}}@media (min-width:1px){.b{top:0}}';
  const { output } = await beautifyLocal('css', source, { indent: 2 });
  assert.match(output, /\n {2}&:hover \{\n/);
  assert.equal(compactCss(output).output, source);
});

test('pool: a small job does not wait for a big one', async () => {
  const big = Array.from({ length: 14_000 }, (_, i) => `function f${i}(alpha, beta) { return alpha * beta + ${i}; }`).join('\n');
  let bigDone = false;
  const heavy = runJob({ action: 'minify', language: 'js', code: big }).then((out) => { bigDone = true; return out; });
  const small = await runJob({ action: 'minify', language: 'css', code: '.a { top: 0 }' });
  assert.equal(small, '.a{top:0}');
  assert.equal(bigDone, false, 'the big job should still be running');
  assert.ok((await heavy).length < big.length);
});

test('pool: a caller who left gives up the place in the queue', async () => {
  const code = `x(${'1,'.repeat(150_000)}1)`;
  const first = runJob({ action: 'minify', language: 'js', code });
  const left = new AbortController();
  const second = runJob({ action: 'minify', language: 'js', code }, left.signal);
  left.abort();
  await assert.rejects(second, { kind: 'gone' });
  await first;
});

test('pool: too much waiting code is refused, and what waits is still served', async () => {
  const code = `/*${'x'.repeat(2_000_000)}*/a()`;
  const jobs = Array.from({ length: 12 }, () => runJob({ action: 'minify', language: 'js', code }));
  const done = await Promise.allSettled(jobs);
  const refused = done.filter((r) => r.status === 'rejected');
  assert.ok(refused.length >= 2, `${refused.length} refused`);
  for (const r of refused) assert.match(r.reason.detail, /busy/);
  for (const r of done) if (r.status === 'fulfilled') assert.equal(r.value, 'a();');
});
