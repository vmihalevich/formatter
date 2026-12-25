// Reading the request body is the one place where a careless line turns a
// public endpoint into a way to fill the machine's memory. Two rules hold here:
// the declared length is checked before a byte is read, and the running total is
// checked while reading, because Content-Length is a claim, not a fact.

import { config } from '../config.mjs';

export class BodyTooLarge extends Error {
  constructor() {
    super('Payload too large');
    this.kind = 'too_large';
  }
}

export function readBody(req, limit = config.maxBytes) {
  const declared = Number.parseInt(req.headers['content-length'] || '', 10);
  if (Number.isFinite(declared) && declared > limit) {
    return Promise.reject(new BodyTooLarge());
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Stop reading but keep the socket: destroying it here would drop the 413
        // on its way out. The route closes the connection behind the answer.
        req.pause();
        req.removeAllListeners('data');
        chunks.length = 0;
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks, size)));
    req.on('error', reject);
  });
}

// Three shapes reach us, and the code is in a different place in each:
//
//   application/x-www-form-urlencoded  ->  the `input` field, the shape
//       minifier APIs conventionally take.
//   application/json                   ->  { "input": "…" }
//   anything else                      ->  the body itself.
//
// A malformed JSON body is not an internal error: the caller sent it, so it
// comes back as 400 with a reason.
export function extractInput(buffer, contentType = '') {
  const type = contentType.split(';')[0].trim().toLowerCase();

  if (type === 'application/x-www-form-urlencoded') {
    const text = buffer.toString('utf8');
    const input = new URLSearchParams(text).get('input');
    // `curl --data-binary @file.css` claims to be a form unless told otherwise.
    // These characters never occur in an encoded one, so the body is the code.
    return { input: input ?? (/[\s{}<>;"]/.test(text) ? text : '') };
  }

  if (type === 'application/json') {
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      return { error: 'The body is not valid JSON.' };
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { error: 'The JSON body must be an object with an "input" string.' };
    }
    if (typeof parsed.input !== 'string') {
      return { error: 'The JSON body needs an "input" string.' };
    }
    return { input: parsed.input };
  }

  return { input: buffer.toString('utf8') };
}
