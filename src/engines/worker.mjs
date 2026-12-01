// Runs inside the worker thread started by pool.mjs: one job in, one answer out.

import { parentPort } from 'node:worker_threads';
import { beautifyLocal, minifyLocal } from './local.mjs';

parentPort.on('message', async ({ id, action, language, code, indent }) => {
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
