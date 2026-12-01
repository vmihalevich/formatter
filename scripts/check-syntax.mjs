// `node --check` over every module we ship. There is no type checker and no
// linter here, so this is the cheapest thing that turns a typo into a failed
// build instead of a 500 in production — it costs milliseconds and it has
// caught a stray brace more than once.

import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOTS = ['src', 'scripts', 'test', 'web'];

async function walk(dir, found = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, found);
    else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) found.push(full);
  }
  return found;
}

const files = (await Promise.all(ROOTS.map((dir) => walk(path.join(ROOT, dir)))))
  .flat()
  .sort();

let failed = 0;
for (const file of files) {
  // Browser scripts are plain scripts, not modules; --check picks the goal
  // symbol from the extension, and a .js under web/assets is exactly that.
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    process.stderr.write(`x ${path.relative(ROOT, file)}\n${result.stderr}\n`);
  }
}

process.stdout.write(
  failed === 0
    ? `syntax  ${files.length} files parse\n`
    : `syntax  ${failed} of ${files.length} files failed\n`,
);
process.exit(failed === 0 ? 0 : 1);
