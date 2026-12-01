// Every answer this service gives leaves through one of these functions, so the
// headers and the error shape are the same everywhere by construction rather
// than by discipline.

// Errors answer as { errors: [ { status, title, detail } ] }. The titles are
// stable strings — they are part of the contract, do not translate or reword them.
export const ERRORS = {
  400: 'Missing input',
  // The other half of 400: the request was understood and refused on its own
  // terms rather than for an empty body.
  BAD_REQUEST: 'Bad request',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Payload too large',
  415: 'Unsupported language',
  422: 'Malformed input',
  429: 'Too many requests',
  500: 'Internal error',
};

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function send(res, status, headers, body) {
  if (res.writableEnded) return;
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(body);
}

export function sendJson(res, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  send(res, status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...headers,
  }, body);
}

export function sendText(res, status, text, headers = {}) {
  const body = Buffer.from(text, 'utf8');
  send(res, status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    ...headers,
  }, body);
}

// The title is a stable, machine-readable label — a client may switch on it, so
// it never carries the specifics. Those go in `detail`. A status can have more
// than one condition behind it (a 400 is a missing input *or* a parameter that
// makes no sense), which is why the title can be overridden rather than being a
// pure function of the number.
export function sendError(res, status, detail, headers = {}, title = ERRORS[status] || 'Error') {
  sendJson(res, status, { errors: [{ status, title, detail }] }, headers);
}

// The API is meant to be called from anywhere — a build script, a page, a
// terminal — and it holds no session and reads no cookie, so there is nothing
// for a cross-origin request to abuse.
export function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}
