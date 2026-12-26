// The language redirect as built: `node --test test/language.test.mjs`, after `npm run build`.
// It runs the script inlined into each page, since minifying is what can break it.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as seo from '../web/seo.mjs';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const LANGS = ['ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];

/** Opens a built page and returns where it sends the visitor, or null when it stays. */
function visit(file, pathname, { saved = null, languages = ['en'], search = '' } = {}) {
  const html = readFileSync(path.join(DIST, file, 'index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let sent = null;
  const kept = new Map(saved ? [['formatter-lang', saved]] : []);
  vm.runInNewContext(script, {
    URLSearchParams,
    location: { pathname: seo.BASE + pathname, search, hash: '', replace: (to) => { sent = to; } },
    localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) },
    navigator: { languages },
    matchMedia: () => ({ matches: false }),
    document: { documentElement: { setAttribute() {} } },
  });
  return sent;
}

test('a page in a chosen language never redirects', () => {
  for (const lang of LANGS) {
    for (const page of ['', '/docs']) {
      for (const slash of ['', '/']) {
        const at = `/${lang}${page}${slash}`;
        for (const saved of [null, lang, 'de']) assert.equal(visit(lang + page, at, { saved, languages: [lang] }), null, `${at} saved=${saved}`);
      }
    }
  }
});

test('an English page sends the visitor to their own language once', () => {
  for (const lang of LANGS) {
    assert.equal(visit('', '/', { saved: lang }), `${seo.BASE}/${lang}/`);
    assert.equal(visit('docs', '/docs/', { languages: [`${lang}-XX`] }), `${seo.BASE}/${lang}/docs/`);
  }
  assert.equal(visit('', '/', { saved: 'en', languages: ['ru'] }), null);
  assert.equal(visit('', '/', { saved: 'ru', search: '?nolang' }), null);
});
