// Every knob in one place, read once at boot. Nothing here reaches out to the
// network or the disk — importing this module has to stay free, because the
// process spends most of its life doing nothing at all.

import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const config = {
  root: ROOT,
  port: int('FORMATTER_PORT', 3050),

  // The public path prefix, empty at the root of formatter.<domain>; it must
  // match BASE in web/seo.mjs. Requests arrive with or without it.
  basePath: (process.env.FORMATTER_BASE ?? '').replace(/\/+$/, ''),

  // Where the site lived inside the lab. Old links that still carry it are
  // redirected to the same path without it.
  legacyBase: '/apps/formatter',

  // A public endpoint with no key: a 2 MB source is already far past what
  // anybody pastes into a browser.
  maxBytes: int('FORMATTER_MAX_BYTES', 2 * 1024 * 1024),

  // Time budget for one format job; the worker is killed when it runs out.
  timeoutMs: int('FORMATTER_TIMEOUT_MS', 15000),

  dataDir: process.env.FORMATTER_DATA_DIR
    ? path.resolve(process.env.FORMATTER_DATA_DIR)
    : path.join(ROOT, 'data'),

  // The built site. `web/` is the source and is never served.
  distDir: path.join(ROOT, 'dist'),

  // In production a single Caddy sits in front and rewrites nothing else, so
  // the first hop in X-Forwarded-For is the visitor. Turn this off and every
  // request counts against the proxy's own address instead — which would make
  // one visitor's burst everybody's problem.
  trustProxy: process.env.FORMATTER_TRUST_PROXY !== '0',
};
