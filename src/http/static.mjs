// Serving the built site. Files are streamed rather than cached in memory: this
// process should be nearly as small after a thousand page views as it was at
// boot, and the operating system's own page cache is better at this than
// anything worth writing here.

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

// The pages are rebuilt on every deploy and their asset URLs carry no hash, so
// a long max-age would strand somebody on yesterday's stylesheet. A short window
// plus revalidation costs one conditional request and never lies.
function cacheControl(file) {
  if (file.endsWith('.html')) return 'no-cache';
  return 'public, max-age=3600, must-revalidate';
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

export async function serveStatic(req, res, urlPath) {
  const target = resolveInDist(urlPath);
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

  const { file, stat } = found;
  const etag = `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl(file) });
    res.end();
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType(file),
    'Content-Length': stat.size,
    'Cache-Control': cacheControl(file),
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
