// Runs inside a worker thread started by pool.mjs: one job in, one answer out.

import { parentPort } from 'node:worker_threads';
import { beautifyLocal, minifyLocal, preload } from './local.mjs';

parentPort.on('message', async ({ id, warm, action, language, code, indent }) => {
  if (warm) {
    // A failed import comes back again, with its reason, from the job itself.
    preload(action, language).catch(() => {});
    return;
  }
  try {
    const { output } = action === 'beautify'
      ? await beautifyLocal(language, code, { indent })
      : await minifyLocal(language, code);
    parentPort.postMessage({ id, ok: true, output });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      kind: err?.kind || 'error',
      message: err?.message,
      detail: err?.detail,
    });
  }
});
