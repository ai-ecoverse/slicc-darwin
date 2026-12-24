import { activate } from '/pkg/@ai-ecoverse/slicc-darwin/dist/page.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const state = {
  requests: [],
  dials: [],
  logs: [],
  commands: [],
  files: new Map(),
  refused: new Set(),
};

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function httpPeer(host, port) {
  const got = [];
  let controller;
  const readable = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  const writable = new WritableStream({
    write(chunk) {
      got.push(new Uint8Array(chunk));
      const head = decoder.decode(concat(got));
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const [line, ...headers] = head.slice(0, end).split('\r\n');
      const [method, target] = line.split(' ');
      state.requests.push({ host, port, method, target, headers });
      const body = encoder.encode(`hello from ${host}${target}\n`);
      controller.enqueue(
        encoder.encode(
          `HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${body.byteLength}\r\nconnection: close\r\n\r\n`
        )
      );
      controller.enqueue(body);
      controller.close();
    },
  });
  return { readable, writable, close() {} };
}

const kernel = {
  fs: {
    async stat(path) {
      const file = state.files.get(path);
      if (!file) throw Object.assign(new Error(`${path}: ENOENT`), { code: 'ENOENT' });
      return { size: file.bytes.byteLength, mtimeMs: file.mtimeMs };
    },
    async readFile(path) {
      return state.files.get(path).bytes.slice();
    },
  },
  async run(argv) {
    state.commands.push(argv.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  },
};

function filesFor(uid, file) {
  const readable = (path) => {
    const found = state.files.get(path);
    return found && (uid === 0 || (found.uid ?? uid) === uid) ? found : null;
  };
  const known = state.files.get(file);
  return {
    stamps: known ? [{ path: file, size: known.bytes.byteLength, mtime: known.mtimeMs }] : [],
    read: async (paths) =>
      paths.filter(readable).map((path) => ({ path, data: readable(path).bytes.slice() })),
    write: async () => {},
  };
}

const host = {
  kernel: async () => kernel,
  root: await navigator.storage.getDirectory(),
  files: (pkg, path) => new URL(`/pkg/${pkg}/${path}`, location.href),
  network: {
    async dial(to, port) {
      state.dials.push(`${to}:${port}`);
      if (state.refused.has(to)) throw new Error(`${to}:${port}: ECONNREFUSED`);
      return httpPeer(to, port);
    },
  },
  serveFacade: async () => ({ close() {} }),
  storage: localStorage,
  log: (line) => state.logs.push(line),
  runtimes: async () => [],
};

async function place(path, url, mtimeMs = 1) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  state.files.set(path, { bytes: new Uint8Array(await response.arrayBuffer()), mtimeMs });
}

function put(path, bytes, mtimeMs = 1, uid = undefined) {
  state.files.set(path, { bytes: new Uint8Array(bytes), mtimeMs, uid });
}

function listeners() {
  const all = new Map();
  return {
    on(name, listener) {
      if (!all.has(name)) all.set(name, new Set());
      all.get(name).add(listener);
      return () => all.get(name).delete(listener);
    },
    emit(name, value) {
      for (const listener of all.get(name) ?? []) listener(value);
    },
  };
}

async function run({
  argv,
  file,
  cwd = '/home/demo',
  env = {},
  stdin = '',
  signalAfter = null,
  uid = 0,
}) {
  const out = [];
  const err = [];
  let started = null;
  const bus = listeners();
  const input = new ReadableStream({
    start(controller) {
      if (stdin === null) return;
      if (stdin.length) controller.enqueue(encoder.encode(stdin));
      controller.close();
    },
  });
  const began = performance.now();
  try {
    const end = await globalThis.darwin.runtime.run({
      file,
      argv0: argv[0],
      args: argv.slice(1),
      argv,
      cwd,
      env,
      binfmt: false,
      info: null,
      tty: null,
      stamp: { uid },
      files: filesFor(uid, file),
      stdin: input,
      stdout: async (bytes) => out.push(decoder.decode(bytes, { stream: true })),
      stderr: async (bytes) => err.push(decoder.decode(bytes, { stream: true })),
      started: (info) => {
        started = info;
        if (signalAfter) setTimeout(() => bus.emit('signal', signalAfter.name), signalAfter.ms);
      },
      on: bus.on,
      signal: new AbortController().signal,
    });
    return {
      ...end,
      stdout: out.join(''),
      stderr: err.join(''),
      started,
      ms: Math.round(performance.now() - began),
    };
  } catch (error) {
    return {
      error: String(error?.message ?? error),
      refused: error?.name === 'Refusal',
      ms: Math.round(performance.now() - began),
    };
  }
}

async function fresh() {
  await globalThis.darwin.runtime?.stop();
  globalThis.darwin.runtime = await activate(host);
  return globalThis.darwin.runtime.info;
}

globalThis.darwin = { state, place, put, run, fresh, runtime: null };
document.title = 'ready';
