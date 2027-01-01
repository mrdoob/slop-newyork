// The workers that do the slow, self-contained parts of the loading (worker-tasks.js) while the main thread builds the city.
// All of it goes through one queue, first come, first served: with a worker for every job they'd fight over the processor, and
// what the city waits for would be the last to finish.

const SIZE = Math.min(8, Math.max(2, (globalThis.navigator?.hardwareConcurrency ?? 4) - 2)); // (the main thread & the GPU's process keep a core each)
const available = typeof Worker !== 'undefined' && typeof document !== 'undefined';

// The jobs that the cars & the pedestrians' picture are shared out in
const CAR_JOBS = ['bus', 'taxi', 'suv,police', 'pickup', 'sedan', 'minivan', 'van'];
const PAINT_JOBS = Array.from({ length: Math.min(6, SIZE) }, (_, i) => `${i},${Math.min(6, SIZE)}`);

const queue = [];
const idle = [];
let count = 0;

async function work(worker, { task, input, prepare, resolve, reject }) {
  try {
    const value = await prepare(input);
    resolve(await new Promise((done, failed) => {
      worker.onmessage = ({ data }) => (data.error ? failed(new Error(`${task}: ${data.error}`)) : done(data.result));
      worker.onerror = (e) => failed(new Error(`${task}: ${e.message}`));
      worker.postMessage({ task, input: value }, value instanceof Uint8Array ? [value.buffer] : []);
    }));
  } catch (error) {
    reject(error);
  }
  idle.push(worker);
  next();
}

function next() {
  while (queue.length) {
    const worker = idle.pop() ?? (count < SIZE && count++ >= 0 && new Worker(new URL('./worker-tasks.js', import.meta.url), { type: 'module' }));
    if (!worker) return;
    work(worker, queue.shift());
  }
}

function add(task, input, prepare, first) {
  if (!available) return import('./worker-tasks.js').then(async ({ TASKS }) => (await TASKS[task](await prepare(input))).result);
  return new Promise((resolve, reject) => {
    queue[first ? 'unshift' : 'push']({ task, input, prepare, resolve, reject });
    next();
  });
}

const started = new Map();

/** What a task (worker-tasks.js) makes of prepare(input). It goes to the head of the queue, unless start() has put it there already */
function run(task, input, prepare = (x) => x) {
  const key = `${task} ${input}`, early = started.get(key);
  started.delete(key);
  return early ?? add(task, input, prepare, true);
}

/** Queues a task before the one who needs it runs it, with the same input: a string or none */
function start(task, input, prepare = (x) => x) {
  const result = add(task, input, prepare, false);
  result.catch(() => {}); // (whoever runs it finds out)
  started.set(`${task} ${input}`, result);
}

/** Ends the workers, once everything is made */
function dismissWorkers() {
  for (const worker of idle.splice(0)) {
    worker.terminate();
    count--;
  }
}

export { CAR_JOBS, PAINT_JOBS, run, start, dismissWorkers };
