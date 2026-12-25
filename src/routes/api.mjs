// The API. Everything a caller can reach lives in this file, in the order it
// happens: what was asked for, whether they may, what they sent, who does the
// work, what comes back.

import { config } from '../config.mjs';
import { readBody, extractInput, BodyTooLarge } from '../http/body.mjs';
import { sendJson, sendText, sendError, corsHeaders, ERRORS } from '../http/respond.mjs';
import { clientIp } from '../http/ip.mjs';
import { check, consume, LIMITS } from '../limits/rate.mjs';
import { storageKind } from '../limits/db.mjs';
import { format, warmUp } from '../engines/index.mjs';

const ACTIONS = new Set(['minify', 'beautify']);
const LANGUAGES = new Set(['css', 'js', 'html']);

const STARTED = Date.now();

function rateHeaders(remaining) {
  return {
    'X-RateLimit-Remaining-Second': String(remaining.second),
    'X-RateLimit-Remaining-Minute': String(remaining.minute),
    'X-RateLimit-Remaining-Hour': String(remaining.hour),
    'X-RateLimit-Remaining-Day': String(remaining.day),
    'X-RateLimit-Remaining-Month': String(remaining.month),
  };
}

// One line per API call, and never the code itself. What is here is what an
// operator needs to answer "is it up, is it fast" — and nothing that would make this log worth stealing.
function log(fields) {
  const parts = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
  process.stdout.write(`${new Date().toISOString()} ${parts.join(' ')}\n`);
}

function indentFrom(url) {
  const raw = url.searchParams.get('indent');
  if (raw === 'tab') return 'tab';
  if (raw === '4') return 4;
  return 2;
}

export async function handleApi(req, res, url) {
  const segments = url.pathname.split('/').filter(Boolean); // api v1 …
  const rest = segments.slice(2);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  // Liveness is deliberately outside the rate limit: a health check that can be
  // throttled is a health check that reports an outage during a busy minute.
  if (rest.length === 1 && rest[0] === 'health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, 'Use GET.', corsHeaders());
      return;
    }
    sendJson(res, 200, {
      ok: true,
      uptime_s: Math.round((Date.now() - STARTED) / 1000),
      // 'memory' means the counters did not find node:sqlite and will reset on
      // the next restart. Nothing else changes, which is exactly why it has to
      // be visible from outside rather than left in a log line nobody reads.
      counters: storageKind(),
    }, corsHeaders());
    return;
  }

  if (rest.length === 1 && rest[0] === 'limits') {
    if (req.method !== 'GET') {
      sendError(res, 405, 'Use GET.', corsHeaders());
      return;
    }
    // Reporting the state must not change it, or the endpoint that tells you how
    // much is left would be the thing that spends it.
    const state = check(clientIp(req));
    sendJson(res, 200, {
      ok: true,
      limits: LIMITS,
      remaining: state.remaining,
      retry_after: state.allowed ? 0 : state.retryAfter,
    }, { ...corsHeaders(), ...rateHeaders(state.remaining) });
    return;
  }

  // /api/v1/{action}/{language}[/raw]
  const [action, language, maybeRaw] = rest;
  const raw = maybeRaw === 'raw';

  if (rest.length < 2 || rest.length > 3 || (rest.length === 3 && !raw)) {
    sendError(res, 404, 'No such path.', corsHeaders());
    return;
  }
  if (!ACTIONS.has(action)) {
    sendError(res, 404, 'No such path.', corsHeaders());
    return;
  }
  if (req.method !== 'POST') {
    sendError(res, 405, 'Only POST is accepted here.', { ...corsHeaders(), Allow: 'POST' });
    return;
  }
  if (!LANGUAGES.has(language)) {
    sendError(res, 415, 'The language must be css, js or html.', corsHeaders());
    return;
  }

  // Quota is checked before the body is read: somebody who is over their limit
  // should not get to push two megabytes at us first.
  const ip = clientIp(req);
  const spend = consume(ip);
  const headers = { ...corsHeaders(), ...rateHeaders(spend.remaining) };

  if (!spend.allowed) {
    log({ ev: 'limited', action, lang: language, retry: spend.retryAfter });
    sendError(res, 429,
      `Rate limit reached. Try again in ${spend.retryAfter} s.`,
      { ...headers, 'Retry-After': String(spend.retryAfter) });
    return;
  }

  const declared = Number.parseInt(req.headers['content-length'] || '', 10) || 0;
  if (declared > 0 && declared <= config.maxBytes) warmUp({ action, language, bytes: declared });

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      // The rest of the body is never read, so the connection cannot be reused.
      sendError(res, 413,
        `The body is over the ${Math.floor(config.maxBytes / 1024 / 1024)} MB limit.`,
        { ...headers, Connection: 'close' });
      return;
    }
    sendError(res, 400, 'The request body could not be read.', headers, ERRORS.BAD_REQUEST);
    return;
  }

  const parsed = extractInput(body, req.headers['content-type'] || '');
  if (parsed.error) {
    sendError(res, 400, parsed.error, headers, ERRORS.BAD_REQUEST);
    return;
  }
  if (!parsed.input.trim()) {
    sendError(res, 400, 'There is nothing to format — send the code as "input".', headers);
    return;
  }

  const gone = new AbortController();
  res.on('close', () => gone.abort());

  try {
    const result = await format({
      action,
      language,
      code: parsed.input,
      indent: indentFrom(url),
      signal: gone.signal,
    });

    const inputBytes = Buffer.byteLength(parsed.input, 'utf8');
    const outputBytes = Buffer.byteLength(result.output, 'utf8');

    log({
      ev: 'ok',
      action,
      lang: language,
      in: inputBytes,
      out: outputBytes,
      ms: result.durationMs,
    });

    const success = {
      ...headers,
      'X-Formatter-Duration': String(result.durationMs),
    };

    if (raw) {
      sendText(res, 200, result.output, success);
      return;
    }

    sendJson(res, 200, {
      ok: true,
      action,
      language,
      input_bytes: inputBytes,
      output_bytes: outputBytes,
      saved_bytes: inputBytes - outputBytes,
      saved_percent: inputBytes === 0
        ? 0
        : Math.round(((inputBytes - outputBytes) / inputBytes) * 1000) / 10,
      duration_ms: result.durationMs,
      output: result.output,
    }, success);
  } catch (error) {
    const kind = error?.kind;

    if (kind === 'gone') {
      log({ ev: 'gone', action, lang: language });
      return;
    }

    if (kind === 'invalid') {
      log({ ev: 'invalid', action, lang: language });
      sendError(res, 422, error.detail || 'The code could not be parsed.', headers);
      return;
    }
    if (kind === 'limited') {
      log({ ev: 'limited_job', action, lang: language });
      sendError(res, 422, error.detail || 'The source could not be processed within the limits.', headers);
      return;
    }
    if (kind === 'unsupported') {
      sendError(res, 400, error.message, headers, ERRORS.BAD_REQUEST);
      return;
    }

    log({ ev: 'error', action, lang: language, kind: kind || 'unknown' });
    sendError(res, 500, 'Something went wrong on our side.', headers);
  }
}
