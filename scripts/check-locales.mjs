#!/usr/bin/env node
// Locale audit: web/i18n/*.json against en.json.
//
// en.json defines the key set. A translation that is missing a key would fail
// the build later; this script says so earlier and says it about every
// language at once, which is what you want when a translation lands.
//
// Four findings, two severities:
//   missing key      error   - the build cannot render that page
//   unknown key      error   - a key that is not in en.json is dead weight, or
//                              a typo that hides a missing translation
//   placeholder drift error  - "{n}" lost in translation silently prints the
//                              literal template text to a visitor
//   same as English  warning - often a real oversight, sometimes correct
//                              ("CSS", "HTML", "API" are the same everywhere)
//
// Zero dependencies by design: node:fs, node:path, node:url only.

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const I18N = path.join(ROOT, 'web', 'i18n');
const SOURCE = 'en';

// Every {name} in a string is a runtime substitution: {n}, {seconds}, {css},
// {base}, {type}, {input}, {example}, {raw},
// {endpoint} and the rest. Matching the shape rather
// than a fixed list means a placeholder added to en.json later is covered on
// the day it is added.
const PLACEHOLDER_RE = /\{[A-Za-z_][A-Za-z0-9_]*\}/g;

// Strings that legitimately read the same in most languages. Flagging these
// every run trains people to ignore the warning, so they are not counted.
const SAME_IS_FINE = /^(?:CSS|JS|JavaScript|HTML|API|JSON|Formatter|[\d\s.,%+-]*)$/;

async function readJson(file) {
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

/** Flatten a nested dictionary into ordered "a.b.c" -> value pairs. */
function flatten(node, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(node)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, full, out);
    else out.set(full, value);
  }
  return out;
}

const placeholders = (value) =>
  typeof value === 'string' ? [...new Set(value.match(PLACEHOLDER_RE) ?? [])].sort() : [];

/** At most `limit` items, with a count of what was left out. */
function sample(items, limit = 8) {
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')} (+${items.length - limit} more)`;
}

async function main() {
  const sourceFile = path.join(I18N, `${SOURCE}.json`);
  let source;
  try {
    source = flatten(await readJson(sourceFile));
  } catch (err) {
    process.stderr.write(`cannot read web/i18n/${SOURCE}.json: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const sourceKeys = [...source.keys()];
  process.stdout.write(`locale audit  -  ${SOURCE}.json defines ${sourceKeys.length} keys\n\n`);

  const files = (await readdir(I18N))
    .filter((name) => name.endsWith('.json') && name !== `${SOURCE}.json`)
    .sort();

  if (!files.length) {
    process.stdout.write('  no translations yet - web/i18n holds only the source dictionary.\n');
    return;
  }

  let failed = 0;
  const details = [];

  for (const file of files) {
    const lang = path.basename(file, '.json');
    let dict;
    try {
      dict = flatten(await readJson(path.join(I18N, file)));
    } catch (err) {
      process.stdout.write(`  ${lang.padEnd(4)} unreadable: ${err.message}\n`);
      failed += 1;
      continue;
    }

    const missing = sourceKeys.filter((key) => !dict.has(key));
    const unknown = [...dict.keys()].filter((key) => !source.has(key));
    const wrongType = [];
    const drift = [];
    const same = [];

    for (const key of sourceKeys) {
      if (!dict.has(key)) continue;
      const from = source.get(key);
      const to = dict.get(key);

      if (typeof to !== typeof from) {
        wrongType.push(`${key} (${typeof from} -> ${typeof to})`);
        continue;
      }
      if (typeof from !== 'string') continue;

      const want = placeholders(from);
      const got = placeholders(to);
      if (want.join('|') !== got.join('|')) {
        drift.push(`${key}: en ${want.join(' ') || '-'} / ${lang} ${got.join(' ') || '-'}`);
      }
      if (from === to && !SAME_IS_FINE.test(from.trim())) same.push(key);
    }

    // The contract asks for the same keys in the same order; a diverging order
    // makes every future diff between two dictionaries unreadable.
    const orderOff =
      !missing.length && !unknown.length && [...dict.keys()].join('|') !== sourceKeys.join('|');

    const problems = missing.length + unknown.length + wrongType.length + drift.length;
    if (problems) failed += 1;

    const parts = [];
    if (missing.length) parts.push(`${missing.length} missing`);
    if (unknown.length) parts.push(`${unknown.length} unknown`);
    if (wrongType.length) parts.push(`${wrongType.length} wrong type`);
    if (drift.length) parts.push(`${drift.length} placeholder`);
    if (same.length) parts.push(`${same.length} same as en`);
    if (orderOff) parts.push('key order differs');

    const mark = problems ? 'FAIL' : same.length || orderOff ? 'warn' : 'ok  ';
    process.stdout.write(
      `  ${lang.padEnd(4)} ${String(dict.size).padStart(4)} keys  ${mark}  ${parts.join(', ') || 'clean'}\n`
    );

    if (missing.length) details.push([lang, 'missing', sample(missing)]);
    if (unknown.length) details.push([lang, 'unknown', sample(unknown)]);
    if (wrongType.length) details.push([lang, 'wrong type', sample(wrongType, 4)]);
    for (const line of drift.slice(0, 6)) details.push([lang, 'placeholder', line]);
    if (drift.length > 6) details.push([lang, 'placeholder', `(+${drift.length - 6} more)`]);
    if (same.length) details.push([lang, 'same as en', sample(same)]);
  }

  if (details.length) {
    process.stdout.write('\n');
    for (const [lang, kind, text] of details) {
      process.stdout.write(`  ${lang}  ${kind.padEnd(11)} ${text}\n`);
    }
  }

  process.stdout.write(
    `\n  ${files.length} translation${files.length === 1 ? '' : 's'} checked, ` +
      `${failed} with problems.\n`
  );
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`locale audit failed: ${err.message}\n`);
  process.exitCode = 1;
});
