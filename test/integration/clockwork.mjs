import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createBox } from '../../src/page/box.mjs';

const TOKENS = { cold: 'c'.repeat(32), warm: 'a'.repeat(32) };
const DATE = Date.UTC(2027, 0, 1);

let now = 1000;
let pump = null;
const inbox = [];
const outbox = new Set();
performance.now = () => now;
Atomics.wait = () => 'timed-out';
globalThis.crossOriginIsolated = true;
globalThis.MessageChannel = class {
  port1 = {};
  port2 = {
    postMessage: () => {
      pump = () => this.port1.onmessage({});
    },
  };
};
globalThis.self = {
  location: { href: import.meta.url },
  postMessage: (data) => {
    for (const listen of [...outbox]) listen({ data });
  },
};
globalThis.fetch = async (url) => new Response(readFileSync(fileURLToPath(url)));
globalThis.XMLHttpRequest = class {
  open(_, url) {
    this.url = url;
  }
  send() {
    try {
      this.response = new Uint8Array(readFileSync(fileURLToPath(this.url))).buffer;
      this.status = 200;
    } catch {
      this.status = 404;
    }
  }
};
globalThis.setInterval = () => 0;
await import('../../src/page/kido-worker.js');

const files = workerData.warm;
const dir = {
  getDirectoryHandle: async () => dir,
  getFileHandle: async (name) => ({
    getFile: async () => new Blob([files[name]]),
    createWritable: async () => ({
      write: async (data) => {
        files[name] = data;
      },
      close: async () => {},
    }),
  }),
  removeEntry: async () => {},
};
function refusing(times) {
  let left = times;
  return () => {
    if (left-- > 0) throw new Error('no bytes');
    return crypto.getRandomValues(new Uint8Array(32));
  };
}

const start = files['warm.json'] ? 'warm' : 'cold';
const box = createBox({
  kernel: async () => ({ run: async () => ({ status: 0 }) }),
  root: dir,
  resolve: async () => workerData.found,
  dial: async () => {
    throw new Error('no network');
  },
  token: () => TOKENS[start],
  date: () => DATE,
  ...(workerData.seed ? { seed: () => workerData.seed } : {}),
  ...(workerData.refuse ? { seed: refusing(workerData.refuse) } : {}),
  worker: () => ({
    addEventListener: (name, listen) => {
      if (name === 'message') outbox.add(listen);
    },
    removeEventListener: (_, listen) => outbox.delete(listen),
    postMessage: (data) => inbox.push(data),
    terminate() {
      outbox.clear();
      inbox.length = 0;
    },
  }),
});
const out = [];
let done = false;
const ended = box
  .run({
    file: 'openssl',
    argv0: 'openssl',
    args: ['rand', '-hex', '16'],
    cwd: '/tmp',
    stdin: new Response('').body ?? new Blob([]).stream(),
    stdout: async (bytes) => out.push(new TextDecoder().decode(bytes)),
    stderr: async (bytes) => out.push(new TextDecoder().decode(bytes)),
    started() {},
    on: () => () => {},
  })
  .then(
    () => null,
    (error) => error.message
  )
  .finally(() => {
    done = true;
  });
while (!done) {
  await new Promise(setImmediate);
  while (inbox.length) await self.onmessage({ data: inbox.shift() });
  await new Promise(setImmediate);
  now += 2;
  const next = pump;
  pump = null;
  next?.();
}
const error = await ended;
parentPort.postMessage({ said: out.join(''), mode: box.info.boot?.mode, files, error });
process.exit(0);
