// Which address a request counts against. In production exactly one proxy sits
// in front — the shared Caddy — so the first entry of X-Forwarded-For is the
// visitor and the rest, if any, is somebody's guess. Behind no proxy the header
// is attacker-controlled, which is why trusting it is a decision made once in
// the config rather than a default assumed here.

import { config } from '../config.mjs';

export function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      const first = forwarded.split(',')[0].trim();
      if (first) return normalise(first);
    }
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return normalise(real.trim());
  }
  return normalise(req.socket?.remoteAddress || 'unknown');
}

// ::ffff:203.0.113.4 and 203.0.113.4 are the same visitor; counting them apart
// would hand anybody a second allowance for free.
function normalise(address) {
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return lower.slice(7);
  return lower;
}
