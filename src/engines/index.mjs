// The one place the routes ask "minify this, beautify that". The work itself
// runs in worker threads (pool.mjs) so a slow source cannot stall the server.

import { runJob } from './pool.mjs';

export { warmUp } from './pool.mjs';

function fail(kind, message) {
  const err = new Error(message);
  err.kind = kind;
  return err;
}

/**
 * @param {object} req
 * @param {'minify' | 'beautify'} req.action
 * @param {'css' | 'js' | 'html'} req.language
 * @param {string} req.code
 * @param {'2' | '4' | 'tab'} [req.indent]   beautify only
 * @param {AbortSignal} [req.signal]   drops a job that is still waiting
 * @returns {Promise<{ output: string, durationMs: number }>}
 * @throws {Error & { kind: 'invalid' | 'limited' | 'unsupported' | 'gone', detail?: string }}
 */
export async function format({ action, language, code, indent, signal }) {
  const startedAt = performance.now();

  if (action !== 'minify' && action !== 'beautify') {
    throw fail('unsupported', `Unknown action: ${action}.`);
  }

  const output = await runJob({ action, language, code, indent }, signal);
  return { output, durationMs: Math.round(performance.now() - startedAt) };
}
