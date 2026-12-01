// A single lazily started worker thread with a time budget per job.
//
// terser and the other formatters are synchronous CPU work; a pathological 2 MB
// source would otherwise freeze the event loop for every other caller. On a
// timeout the worker is terminated, which is the only way to stop it, and the
// next job starts a fresh one. An idle worker is released so the heap goes back.

import { Worker } from 'node:worker_threads';
import { config } from '../config.mjs';

const IDLE_MS = 60_000;
const WORKER_URL = new URL('./worker.mjs', import.meta.url);

let worker = null;
let idleTimer = null;
let current = null;
const queue = [];

function fail(kind, message, detail) {
  const err = new Error(message);
  err.kind = kind;
  if (detail !== undefined) err.detail = detail;
  return err;
}

function spawn() {
  const w = new Worker(WORKER_URL, {
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  w.unref();
  w.on('message', (msg) => {
    if (w !== worker || !current || msg.id !== current.id) return;
    const job = current;
    settle(job);
    if (msg.ok) {
      job.resolve(msg.output);
    } else {
      const err = new Error(msg.message || 'Formatting failed');
      err.kind = msg.kind;
      if (msg.detail !== undefined) err.detail = msg.detail;
      job.reject(err);
    }
    next();
  });
  w.on('error', (err) => retire(w, err));
  w.on('exit', () => retire(w));
  return w;
}

function retire(w, cause) {
  if (w !== worker) return;
  worker = null;
  if (!current) return;
  const job = current;
  settle(job);
  const oom = cause?.code === 'ERR_WORKER_OUT_OF_MEMORY';
  job.reject(oom
    ? fail('limited', 'Out of memory', 'The source is too large or too complex to process.')
    : fail('error', 'Worker failed'));
  next();
}

function settle(job) {
  clearTimeout(job.timer);
  current = null;
}

function next() {
  if (current) return;
  const job = queue.shift();
  if (!job) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!current && !queue.length && worker) {
        const w = worker;
        worker = null;
        w.terminate();
      }
    }, IDLE_MS);
    idleTimer.unref();
    return;
  }
  clearTimeout(idleTimer);
  current = job;
  worker ??= spawn();
  const w = worker;
  job.timer = setTimeout(() => {
    if (current !== job) return;
    worker = null;
    settle(job);
    w.terminate();
    job.reject(fail('limited', 'Time budget exceeded', 'The source took too long to process.'));
    next();
  }, config.timeoutMs);
  w.postMessage({ id: job.id, ...job.payload });
}

let seq = 0;

export function runJob(payload) {
  return new Promise((resolve, reject) => {
    queue.push({ id: ++seq, payload, resolve, reject, timer: null });
    next();
  });
}
