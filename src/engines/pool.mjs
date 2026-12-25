// Two lazily started worker threads with a time budget per job.
//
// The formatters are synchronous CPU work, so they never run on the main thread,
// and a big source has a worker of its own: a two-second job must not hold up
// everybody else's stylesheet. On a timeout the worker is terminated, which is
// the only way to stop it, and the next job starts a fresh one. An idle worker
// is released so its heap goes back.

import { Worker } from 'node:worker_threads';
import { config } from '../config.mjs';

const IDLE_MS = 60_000;
const WORKER_URL = new URL('./worker.mjs', import.meta.url);

// Heap limits in MB. Together with the main thread's own (--max-old-space-size
// in the Dockerfile) they have to stay under the container's memory limit.
const LIGHT = { name: 'light', heap: 48, young: 8, worker: null, job: null, idle: null };
const HEAVY = { name: 'heavy', heap: 192, young: 16, worker: null, job: null, idle: null };
const LANES = [LIGHT, HEAVY];

/** Longest source, in characters, that the light worker takes. */
const LIGHT_MAX = 128 * 1024;

/** Waiting sources are held in memory: past this many characters, refuse. */
const MAX_WAITING = 16 * 1024 * 1024;

const queue = [];
let waiting = 0;
let seq = 0;

function fail(kind, message, detail) {
  const err = new Error(message);
  err.kind = kind;
  if (detail !== undefined) err.detail = detail;
  return err;
}

const isLight = (job) => job.payload.code.length <= LIGHT_MAX;

function spawn(lane) {
  const w = new Worker(WORKER_URL, {
    resourceLimits: { maxOldGenerationSizeMb: lane.heap, maxYoungGenerationSizeMb: lane.young },
  });
  w.on('message', (msg) => {
    if (w !== lane.worker || msg.id !== lane.job?.id) return;
    const job = release(lane);
    if (msg.ok) job.resolve(msg.output);
    else job.reject(fail(msg.kind, msg.message || 'Formatting failed', msg.detail));
    next();
  });
  w.on('error', (err) => retire(lane, w, err));
  w.on('exit', () => retire(lane, w));
  // After the listeners: adding one refs the worker again.
  w.unref();
  lane.worker = w;
}

function retire(lane, w, cause) {
  if (w !== lane.worker) return;
  lane.worker = null;
  if (!lane.job) return;
  const job = release(lane);
  if (cause?.code !== 'ERR_WORKER_OUT_OF_MEMORY') {
    job.reject(fail('error', 'Worker failed'));
  } else if (lane === LIGHT) {
    // Small but heap-hungry: the bigger worker gets a try before it is refused.
    job.heavy = true;
    enqueue(job, true);
  } else {
    job.reject(fail('limited', 'Out of memory', 'The source is too large or too complex to process.'));
  }
  next();
}

/** Takes the finished job off its lane and starts the lane's idle countdown. */
function release(lane) {
  const { job } = lane;
  clearTimeout(job.timer);
  lane.job = null;
  rest(lane);
  return job;
}

function rest(lane) {
  clearTimeout(lane.idle);
  lane.idle = setTimeout(() => {
    if (lane.job || !lane.worker) return;
    const w = lane.worker;
    lane.worker = null;
    w.terminate();
  }, IDLE_MS);
  lane.idle.unref();
}

function enqueue(job, first = false) {
  waiting += job.payload.code.length;
  if (first) queue.unshift(job);
  else queue.push(job);
  // Time spent waiting counts too, so nobody hangs on a queue that cannot move.
  job.timer = setTimeout(() => {
    dequeue(job);
    job.reject(fail('limited', 'Queue timeout', 'The server is busy. Try again in a moment.'));
  }, config.timeoutMs);
}

function dequeue(job) {
  const at = queue.indexOf(job);
  if (at < 0) return false;
  queue.splice(at, 1);
  waiting -= job.payload.code.length;
  clearTimeout(job.timer);
  return true;
}

/** The free lane for a job: a running worker first, so a second one starts only under load. */
function laneFor(job) {
  if (job.heavy || !isLight(job)) return HEAVY.job ? null : HEAVY;
  const free = LANES.filter((lane) => !lane.job);
  return free.find((lane) => lane.worker) ?? free[0] ?? null;
}

function next() {
  for (const job of [...queue]) {
    const lane = laneFor(job);
    if (!lane) continue;
    dequeue(job);
    run(lane, job);
  }
}

function run(lane, job) {
  clearTimeout(lane.idle);
  if (!lane.worker) spawn(lane);
  const w = lane.worker;
  lane.job = job;
  job.timer = setTimeout(() => {
    if (lane.job !== job) return;
    lane.worker = null;
    lane.job = null;
    w.terminate();
    job.reject(fail('limited', 'Time budget exceeded', 'The source took too long to process.'));
    next();
  }, config.timeoutMs);
  w.postMessage({ id: job.id, ...job.payload });
}

/**
 * Starts the worker a request is about to need while its body is still on the
 * way. Does nothing when that worker is already running.
 */
export function warmUp({ action, language, bytes }) {
  const lane = bytes > LIGHT_MAX ? HEAVY : LIGHT;
  if (lane.worker || (lane === LIGHT && HEAVY.worker && !HEAVY.job)) return;
  spawn(lane);
  lane.worker.postMessage({ warm: true, action, language });
  rest(lane);
}

/** @param {AbortSignal} [signal] drops the job if it is still waiting */
export function runJob(payload, signal) {
  return new Promise((resolve, reject) => {
    if (waiting + payload.code.length > MAX_WAITING) {
      reject(fail('limited', 'Queue full', 'The server is busy. Try again in a moment.'));
      return;
    }
    const job = { id: ++seq, payload, resolve, reject, timer: null, heavy: false };
    signal?.addEventListener('abort', () => {
      if (dequeue(job)) reject(fail('gone', 'The caller left'));
    }, { once: true });
    enqueue(job);
    next();
  });
}
