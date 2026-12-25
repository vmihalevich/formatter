// One process serves the built site and the API. Two would idle at twice the
// cost for a service that spends most of its life asleep, and the static half is
// a few hundred kilobytes of files — there is nothing here a second container
// would do better.

import http from 'node:http';
import { config } from './config.mjs';
import { handleApi } from './routes/api.mjs';
import { serveStatic } from './http/static.mjs';
import { sendError } from './http/respond.mjs';

const server = http.createServer((req, res) => {
  // A URL object needs an origin; the host header is only used to parse the
  // query string, never to build a link, so an odd one cannot lead anywhere.
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    sendError(res, 400, 'The request line could not be parsed.');
    return;
  }

  const base = config.basePath;
  if (base && url.pathname === base) {
    res.writeHead(301, { Location: `${base}/${url.search}` });
    res.end();
    return;
  }
  if (base && url.pathname.startsWith(`${base}/`)) url.pathname = url.pathname.slice(base.length);

  // 308 keeps an old API POST a POST.
  const legacy = config.legacyBase;
  if (legacy !== base && (url.pathname === legacy || url.pathname.startsWith(`${legacy}/`))) {
    res.writeHead(308, { Location: `${base}${url.pathname.slice(legacy.length) || '/'}${url.search}` });
    res.end();
    return;
  }

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    if (!url.pathname.startsWith('/api/v1/')) {
      sendError(res, 404, 'The API is at /api/v1.');
      return;
    }
    handleApi(req, res, url).catch((error) => {
      process.stderr.write(`api handler failed: ${error?.message || error}\n`);
      sendError(res, 500, 'Something went wrong on our side.');
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'Only GET is served here.');
    return;
  }

  serveStatic(req, res, url.pathname, url.searchParams.get('v')).catch((error) => {
    process.stderr.write(`static handler failed: ${error?.message || error}\n`);
    sendError(res, 500, 'Something went wrong on our side.');
  });
});

// A request that has already been answered by the time the body finishes
// arriving — a 413, usually — leaves the socket in a state Node reports as an
// error. It is not one, and it must not take the process down.
server.on('clientError', (error, socket) => {
  if (!socket.writable) return;
  const status = error?.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
  socket.end(`HTTP/1.1 ${status} Bad Request\r\nConnection: close\r\n\r\n`);
});

// Keep-alive costs nothing while idle and saves a handshake for the burst of
// requests a page makes on load.
server.keepAliveTimeout = 30_000;
server.headersTimeout = 35_000;
server.requestTimeout = 60_000;

function shutdown(signal) {
  process.stdout.write(`${new Date().toISOString()} ev=stopping signal=${signal}\n`);
  server.close(() => process.exit(0));
  // If a connection refuses to drain, leave anyway rather than hanging a deploy.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(config.port, () => {
  process.stdout.write(
    `${new Date().toISOString()} ev=listening port=${config.port} `
    + `dist=${config.distDir}\n`,
  );
});
