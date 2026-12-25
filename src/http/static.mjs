// Serving the built site. Files are streamed rather than cached in memory: this
// process should be nearly as small after a thousand page views as it was at
// boot, and the operating system's own page cache is better at this than
// anything worth writing here.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.mjs';
import { sendError } from './respond.mjs';

const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff2': 'font/woff2',
}));

function contentType(file) {
  return TYPES.get(path.extname(file).toLowerCase()) || 'application/octet-stream';
}

const hashes = new Map(); // file -> { mtimeMs, hash }

/** The build's `?v=`: the head of the SHA-256 of the uncompressed file. */
async function contentHash(file, stat) {
  const known = hashes.get(file);
  if (known?.mtimeMs === stat.mtimeMs) return known.hash;
  const hash = createHash('sha256').update(await fsp.readFile(file)).digest('hex').slice(0, 8);
  hashes.set(file, { mtimeMs: stat.mtimeMs, hash });
  return hash;
}

// A year only for the exact version asked for: a stale `?v=` that cached today's
// bytes would come back wrong after a rollback.
async function cacheControl(file, stat, version) {
  if (file.endsWith('.html')) return 'no-cache';
  if (version && version === await contentHash(file, stat)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600, must-revalidate';
}

const PACKED = [['br', '.br'], ['gzip', '.gz']];

/** The encodings a client takes, leaving out any it refuses with q=0. */
function accepted(header) {
  return new Set(String(header || '').toLowerCase().split(',')
    .filter((part) => !/;\s*q=0(?:\.0*)?\s*$/.test(part))
    .map((part) => part.split(';')[0].trim()));
}

function resolveInDist(urlPath) {
  // decodeURIComponent can throw on a malformed escape — that is a bad request,
  // not a crash.
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const relative = decoded.replace(/^\/+/, '');
  const target = path.resolve(config.distDir, relative);

  // path.resolve collapses '..' before we look at the result, so this single
  // check is what keeps a request inside the built site.
  if (target !== config.distDir && !target.startsWith(config.distDir + path.sep)) {
    return null;
  }
  return target;
}

async function statFile(target) {
  try {
    const stat = await fsp.stat(target);
    if (stat.isDirectory()) {
      const index = path.join(target, 'index.html');
      const indexStat = await fsp.stat(index);
      return indexStat.isFile() ? { file: index, stat: indexStat } : null;
    }
    return stat.isFile() ? { file: target, stat } : null;
  } catch {
    return null;
  }
}

export async function serveStatic(req, res, urlPath, version) {
  // The packed copies are an encoding of their neighbour, not files of the site.
  const target = /\.(?:br|gz)$/.test(urlPath) ? null : resolveInDist(urlPath);
  if (!target) {
    sendError(res, 404, 'No such path.');
    return;
  }

  let found = await statFile(target);

  // /docs and /ru/docs are directories in the build; a visitor who leaves the
  // slash off should still land on the page rather than a 404.
  if (!found && !urlPath.endsWith('/') && !path.extname(urlPath)) {
    found = await statFile(path.join(target, 'index.html'));
  }

  if (!found) {
    const custom = path.join(config.distDir, '404.html');
    const fallback = await statFile(custom);
    if (fallback) {
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(fallback.file).pipe(res);
      return;
    }
    sendError(res, 404, 'No such path.');
    return;
  }

  const { file } = found;
  const wanted = accepted(req.headers['accept-encoding']);
  let body = found;
  let encoding = null;
  for (const [name, ext] of PACKED) {
    const packed = wanted.has(name) ? await statFile(file + ext) : null;
    if (packed) { body = packed; encoding = name; break; }
  }

  const headers = {
    'Cache-Control': await cacheControl(file, found.stat, version),
    ETag: `W/"${body.stat.size.toString(16)}-${body.stat.mtimeMs.toString(16)}"`,
    Vary: 'Accept-Encoding',
  };

  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  res.writeHead(200, {
    ...headers,
    'Content-Type': contentType(file),
    'Content-Length': body.stat.size,
    'X-Content-Type-Options': 'nosniff',
    ...(encoding && { 'Content-Encoding': encoding }),
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(body.file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
