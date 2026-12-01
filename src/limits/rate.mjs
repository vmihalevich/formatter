// The five per-IP windows, all enforced together: a request has to fit in every
// one of them. Everything here is synchronous — node:sqlite is a synchronous API
// by design, the statements are prepared once at module load, and at these
// volumes a whole consume() is a handful of microseconds. Making it async would
// add a promise per request and buy nothing.

import { createHash, randomBytes } from 'node:crypto';

import { db } from './db.mjs';

/** The published limits, in the order they are reported. */
export const LIMITS = Object.freeze({
  second: 2,
  minute: 50,
  hour: 500,
  day: 1000,
  month: 10000,
});

// `size` is the period length in seconds; 0 means "calendar month, UTC".
// A month is not 30 days: a visitor reads "10 000 a month" and expects it to
// reset on the 1st, so the month bucket is keyed by the actual calendar month.
const WINDOWS = [
  { name: 'second', limit: LIMITS.second, size: 1 },
  { name: 'minute', limit: LIMITS.minute, size: 60 },
  { name: 'hour', limit: LIMITS.hour, size: 3600 },
  { name: 'day', limit: LIMITS.day, size: 86400 },
  { name: 'month', limit: LIMITS.month, size: 0 },
];

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

// The salt is what makes the stored key non-reversible. A bare SHA-256 of an
// IPv4 address is not anonymous at all: the whole space is 2^32, so anyone
// holding the database can hash every address in a few minutes and read the
// table straight back. Salting with a secret nobody else has turns that into a
// dead end, and truncating throws away what is left. That is what lets the site
// promise "we do not keep your IP" while still counting per visitor.
//
// FORMATTER_IP_SALT wins when set (so a fleet can share one). Otherwise the salt
// is generated once and kept in the database: it survives restarts, it never
// enters the repo, and rotating it simply means everyone's counters start over.
function installSalt() {
  const fromEnv = process.env.FORMATTER_IP_SALT;
  if (fromEnv) return fromEnv;

  // INSERT OR IGNORE + SELECT rather than SELECT-then-INSERT: two processes
  // starting at the same moment then agree on whichever salt landed first.
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)')
    .run('ip_salt', randomBytes(32).toString('hex'));
  return db.prepare('SELECT value FROM meta WHERE key = ?').get('ip_salt').value;
}

const SALT = installSalt();

// IPv6 is handed out a /64 per customer at minimum, so limiting a single /128
// limits nobody — a client rotates addresses inside its own prefix for free.
// The first four groups are the unit a rate limit has to be keyed on.
function ipv6Prefix64(addr) {
  let groups;
  if (addr.includes('::')) {
    const [head, tail = ''] = addr.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  } else {
    groups = addr.split(':');
  }
  return groups
    .slice(0, 4)
    .map((g) => (g || '0').replace(/^0+(?=.)/, ''))
    .join(':');
}

function normalize(ip) {
  let addr = String(ip ?? '').trim().toLowerCase();
  const zone = addr.indexOf('%'); // fe80::1%eth0 — the interface is not identity
  if (zone !== -1) addr = addr.slice(0, zone);
  if (addr.startsWith('::ffff:')) addr = addr.slice(7); // IPv4 wearing an IPv6 coat
  if (addr.includes(':') && !addr.includes('.')) return ipv6Prefix64(addr);
  return addr;
}

/**
 * A short, stable, non-reversible key for an address.
 * 16 base64url characters is 96 bits — a collision needs ~2^48 distinct
 * visitors, which this service will not see, and it is short enough to sit in
 * a log line without anyone mistaking it for an address.
 */
export function ipKey(ip) {
  return createHash('sha256')
    .update(SALT)
    .update('\0') // separator: salt+address can never be re-split into another pair
    .update(normalize(ip))
    .digest('base64url')
    .slice(0, 16);
}

// ---------------------------------------------------------------------------
// Statements — prepared once, reused forever
// ---------------------------------------------------------------------------

const selHits = db.prepare(
  'SELECT hits FROM rate_buckets WHERE ip_hash = ? AND win = ? AND bucket_start = ?',
);

const bumpHits = db.prepare(`
  INSERT INTO rate_buckets (ip_hash, win, bucket_start, hits, expires_at)
  VALUES (?, ?, ?, 1, ?)
  ON CONFLICT (ip_hash, win, bucket_start) DO UPDATE SET hits = hits + 1
`);

const delExpired = db.prepare('DELETE FROM rate_buckets WHERE expires_at <= ?');

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/** [start, end) of the period `now` (unix seconds) falls in, for one window. */
function bucketOf(win, now) {
  if (win.size > 0) {
    const start = now - (now % win.size);
    return [start, start + win.size];
  }
  const d = new Date(now * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return [Date.UTC(y, m, 1) / 1000, Date.UTC(y, m + 1, 1) / 1000];
}

function snapshot(key, now) {
  const state = [];
  for (const win of WINDOWS) {
    const [start, end] = bucketOf(win, now);
    const row = selHits.get(key, win.name, start);
    state.push({ win, start, end, hits: row ? row.hits : 0 });
  }
  return state;
}

function remainingOf(state) {
  const out = {};
  for (const s of state) out[s.win.name] = Math.max(0, s.win.limit - s.hits);
  return out;
}

function verdict(state, nowMs) {
  let retryAfterMs = 0;
  let allowed = true;
  for (const s of state) {
    if (s.hits >= s.win.limit) {
      allowed = false;
      // The binding constraint is the LONGEST spent window, not the shortest:
      // if both the second and the day are spent, the request can only succeed
      // once the day rolls over. Telling the client "1" there would be a lie
      // that costs it 86 399 pointless retries.
      retryAfterMs = Math.max(retryAfterMs, s.end * 1000 - nowMs);
    }
  }
  return {
    allowed,
    retryAfter: allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000)),
    remaining: remainingOf(state),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * What this address has left, without spending anything.
 * This is what GET /api/v1/limits answers with.
 */
export function check(ip) {
  const nowMs = Date.now();
  return verdict(snapshot(ipKey(ip), Math.floor(nowMs / 1000)), nowMs);
}

/**
 * Spend one request if all five windows have room. Same shape as check().
 *
 * One transaction, and BEGIN IMMEDIATE rather than a plain BEGIN: the write
 * lock is taken up front, so two processes on the same volume can never both
 * read "1 used" and both write "2 used". Nothing is spent unless every window
 * has room — a refused request must not eat the month.
 */
export function consume(ip) {
  const key = ipKey(ip);
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);

  db.exec('BEGIN IMMEDIATE');
  let out;
  try {
    const state = snapshot(key, now);
    out = verdict(state, nowMs);
    if (out.allowed) {
      for (const s of state) {
        bumpHits.run(key, s.win.name, s.start, s.end);
        s.hits += 1;
      }
      out.remaining = remainingOf(state); // report what is left AFTER this request
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  maybeSweep(now);
  return out;
}

// ---------------------------------------------------------------------------
// Sweeping
// ---------------------------------------------------------------------------

const SWEEP_EVERY_SEC = 600;
let lastSweepSec = Math.floor(Date.now() / 1000);

/** Drop every finished bucket. Returns how many rows went. */
export function sweep() {
  lastSweepSec = Math.floor(Date.now() / 1000);
  return Number(delExpired.run(lastSweepSec).changes);
}

// Both a write-path sweep and a timer, on purpose, because they bound different
// things: rows come from traffic, so sweeping on write keeps the table
// small during a flood; but a process that has gone quiet also has to tidy up,
// and only a timer does that. Each is a comparison of two integers ten minutes
// apart, so neither costs anything measurable.
function maybeSweep(now) {
  if (now - lastSweepSec >= SWEEP_EVERY_SEC) {
    try {
      sweep();
    } catch {
      // A failed sweep is housekeeping, never a failed request.
    }
  }
}

// unref() so this timer can never be the reason the process refuses to exit —
// a sweep is not worth holding a container open for.
const sweeper = setInterval(() => {
  try {
    sweep();
  } catch {
    /* see above */
  }
}, SWEEP_EVERY_SEC * 1000);
sweeper.unref();

/** Stop the backstop timer. Tests only; unref() already makes it harmless. */
export function stopSweeper() {
  clearInterval(sweeper);
}
