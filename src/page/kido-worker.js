import { createJit } from './jit.mjs';

const BATCH = 250000;
const NAP = 8;
const IDLE = 1;
const COMPRESSION = { raw: 0, lz4: 1, deflate: 2 };
const CONNECT = 1;
const DATA = 2;
const CONTINUE = 3;
const CLOSE = 4;
const CREDITS = 32;
const SLICE = 8192;
const VOLUNTARY = 2;
const REFUSED = 0x42;

const UNUSED = [
  'host_fetch_ram_chunk',
  'host_sync_disk_read',
  'host_sync_disk_write',
  'host_sync_disk_flush',
  'host_extra_disk_read',
  'host_extra_disk_write',
  'host_extra_disk_flush',
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const loop = new MessageChannel();
let sleeper = null;

let wasm = null;
let statsAt = 0;
let chunkBase = null;
let template = 'chunks/{idx}.bin';
let running = false;
let queued = false;
let idleTimer = null;
let statsTimer = null;
let missing = 0;
let jit = null;
let clocked = false;
const streams = new Map();

loop.port1.onmessage = () => {
  queued = false;
  pump();
};

function memory() {
  return new Uint8Array(wasm.memory.buffer);
}

function lastError() {
  const at = wasm.vm_last_error_ptr() >>> 0;
  const size = wasm.vm_last_error_len() >>> 0;
  return at && size ? decoder.decode(memory().slice(at, at + size)) : 'unknown wasm error';
}

function held(list, use) {
  const placed = list.map((bytes) => {
    const at = wasm.wasm_alloc(Math.max(1, bytes.byteLength)) >>> 0;
    if (!at) throw new Error(`wasm_alloc failed for ${bytes.byteLength} bytes`);
    memory().set(bytes, at);
    return [at, bytes.byteLength];
  });
  try {
    return use(...placed);
  } finally {
    for (const [at, size] of placed) wasm.wasm_dealloc(at, Math.max(1, size));
  }
}

function copied(at, size) {
  return memory().slice(at >>> 0, (at >>> 0) + size);
}

function chunk(index, at, room) {
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', new URL(template.replace('{idx}', String(index >>> 0)), chunkBase).href, false);
    xhr.responseType = 'arraybuffer';
    xhr.send();
    if (xhr.status !== 200 || !xhr.response) {
      missing++;
      return -1;
    }
    const data = new Uint8Array(xhr.response);
    if (data.byteLength > room >>> 0) return -2;
    memory().set(data, at >>> 0);
    return data.byteLength;
  } catch {
    missing++;
    return -1;
  }
}

function stats() {
  wasm.vm_stats(statsAt);
  const view = new BigUint64Array(wasm.memory.buffer, statsAt, 8);
  return {
    pc: Number(view[0]),
    insns: Number(view[1]),
    exitReason: Number(view[2]),
    halted: view[3] !== 0n,
    fetchedChunks: Number(view[4]),
    fetchedBytes: Number(view[5]),
    dirtyBlocks: Number(view[6]),
    ramMib: Math.round(Number(view[7]) / 1048576),
    missing,
    ...(jit ? { jit: { ...jit.info } } : {}),
  };
}

function drainConsole() {
  const size = wasm.vm_drain_console() >>> 0;
  if (!size) return;
  const data = copied(wasm.vm_console_ptr(), size);
  self.postMessage({ type: 'console', data }, [data.buffer]);
}

function wisp(type, id, payload = new Uint8Array()) {
  const bytes = new Uint8Array(5 + payload.byteLength);
  bytes[0] = type;
  new DataView(bytes.buffer).setUint32(1, id >>> 0, true);
  bytes.set(payload, 5);
  return bytes;
}

function credit(id, count = CREDITS) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, count, true);
  return wisp(CONTINUE, id, payload);
}

function push(bytes) {
  held([bytes], ([at, size]) => wasm.vm_net_push_wisp(at, size));
  wasm.vm_net_poll(performance.now());
}

function flush() {
  for (const stream of streams.values()) {
    while (stream.out.length) {
      const next = stream.out[0];
      const room = wasm.vm_net_stream_rx_room(stream.id) | 0;
      if (room < 0) {
        stream.out.length = 0;
        stream.done = false;
        streams.delete(stream.id);
        self.postMessage({ type: 'net-close', id: stream.id });
        break;
      }
      const size = Math.min(SLICE, next.byteLength);
      if (room < size) break;
      push(wisp(DATA, stream.id, next.subarray(0, size)));
      if (size === next.byteLength) stream.out.shift();
      else stream.out[0] = next.subarray(size);
    }
    if (stream.done && !stream.out.length) {
      push(wisp(CLOSE, stream.id, Uint8Array.of(VOLUNTARY)));
      streams.delete(stream.id);
    }
  }
}

function opened(id, view, payload) {
  const port = view.getUint16(6, true);
  const host = decoder.decode(payload.subarray(3)).replace(/\.$/, '').toLowerCase();
  streams.set(id, { id, host, out: [], done: false });
  push(credit(id));
  self.postMessage({ type: 'net-open', id, host, port });
}

function sent(id, payload) {
  if (!streams.has(id)) return;
  const data = payload.slice();
  self.postMessage({ type: 'net-data', id, data }, [data.buffer]);
  push(credit(id));
}

function drainNet() {
  for (let round = 0; round < 64; round++) {
    const size = wasm.vm_net_drain_wisp() >>> 0;
    if (!size) return;
    const bytes = copied(wasm.vm_net_wisp_ptr(), size);
    if (bytes.byteLength < 5) continue;
    const view = new DataView(bytes.buffer);
    const id = view.getUint32(1, true);
    const payload = bytes.subarray(5);
    if (bytes[0] === CONNECT) opened(id, view, payload);
    else if (bytes[0] === DATA) sent(id, payload);
    else if (bytes[0] === CLOSE && streams.delete(id)) self.postMessage({ type: 'net-close', id });
  }
}

function pending() {
  for (const stream of streams.values()) if (stream.out.length || stream.done) return true;
  return false;
}

function nap() {
  const ns = clocked ? wasm.vm_next_timer_deadline_ns() : -1;
  return ns < 0 ? NAP : Math.min(NAP, ns / 1e6);
}

function keepTime() {
  clocked = typeof wasm.vm_step_batch_with_time === 'function';
}

function schedule(idle) {
  if (!running || queued || idleTimer !== null) return;
  if (idle && !globalThis.crossOriginIsolated) {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      pump();
    }, nap());
    return;
  }
  if (idle) Atomics.wait((sleeper ??= new Int32Array(new SharedArrayBuffer(4))), 0, 0, nap());
  queued = true;
  loop.port2.postMessage(0);
}

function wake() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  schedule(false);
}

function pump() {
  if (!running) return;
  wasm.vm_net_poll(performance.now());
  if (clocked) wasm.vm_step_batch_with_time(BATCH, performance.now() * 1e6);
  else wasm.vm_step_batch(BATCH);
  jit?.poll();
  wasm.vm_net_poll(performance.now());
  drainNet();
  flush();
  drainConsole();
  const now = stats();
  if (now.halted) {
    running = false;
    clearInterval(statsTimer);
    self.postMessage({ type: 'halted', ...now });
    return;
  }
  schedule(now.exitReason === IDLE && !pending());
}

async function bytesOf(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function jsonOf(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response.json();
}

async function instantiate(url) {
  const imports = { env: { host_fetch_disk_chunk: chunk } };
  for (const name of UNUSED) imports.env[name] = () => -1;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  try {
    return (await WebAssembly.instantiateStreaming(response.clone(), imports)).instance;
  } catch {
    return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
  }
}

function configureDisk(disk) {
  if (!/^[\w./-]*\{idx\}[\w./-]*$/.test(disk.chunkPathTemplate ?? template))
    throw new Error(`chunk template ${disk.chunkPathTemplate}`);
  template = disk.chunkPathTemplate ?? template;
  const compression = COMPRESSION[disk.compression];
  if (compression === undefined) throw new Error(`disk compression ${disk.compression}`);
  const bitmap = new Uint8Array(Math.ceil(disk.totalChunks / 8));
  for (const index of disk.presentChunks) bitmap[index >>> 3] |= 1 << (index & 7);
  const rc = held([bitmap], ([at, size]) =>
    wasm.vm_configure_disk(BigInt(disk.totalBytes), disk.chunkSize, compression, at, size)
  );
  if (rc !== 0) throw new Error(`vm_configure_disk: ${lastError()}`);
}

function restore(given) {
  const snapshot = new Uint8Array(given);
  const began = performance.now();
  const rc = held([snapshot], ([at, size]) => wasm.vm_restore_snapshot(at, size));
  if (rc !== 0) throw new Error(`vm_restore_snapshot: ${lastError()}`);
  return { mode: 'warm', bytes: snapshot.byteLength, loadMs: performance.now() - began };
}

async function coldBoot(base, cold) {
  const [kernel, initrd] = await Promise.all([
    bytesOf(new URL(cold.kernelPath, base)),
    bytesOf(new URL(cold.initrdPath, base)),
  ]);
  const began = performance.now();
  const args = encoder.encode(cold.bootArgs);
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const rc = held([kernel, initrd, args, seed], (k, i, b, r) =>
    wasm.vm_cold_boot(
      cold.ramMib,
      Math.floor(Date.now() / 1000),
      k[0],
      k[1],
      i[0],
      i[1],
      cold.initrdGzip ? 1 : 0,
      b[0],
      b[1],
      r[0],
      r[1]
    )
  );
  if (rc !== 0) throw new Error(`vm_cold_boot: ${lastError()}`);
  return {
    mode: 'cold',
    bytes: kernel.byteLength + initrd.byteLength,
    loadMs: performance.now() - began,
  };
}

function startJit() {
  try {
    const made = createJit(wasm);
    made.start();
    jit = made;
    return { jit: 'on' };
  } catch (error) {
    return { jit: 'off', jitError: error.message };
  }
}

async function boot({ wasmUrl, assets, snapshot, jit: compile = true }) {
  const started = performance.now();
  const base = new URL(assets, self.location.href);
  chunkBase = base;
  const [manifest, disk, instance] = await Promise.all([
    jsonOf(new URL('manifest.json', base)),
    jsonOf(new URL('disk.manifest.json', base)),
    instantiate(new URL(wasmUrl, self.location.href)),
  ]);
  wasm = instance.exports;
  statsAt = wasm.wasm_alloc(64) >>> 0;
  configureDisk(disk);
  const loaded = snapshot ? restore(snapshot) : await coldBoot(base, manifest.coldBoot);
  const compiler = compile ? startJit() : { jit: 'off' };
  if (snapshot) keepTime();
  wasm.vm_net_set_connected(1);
  push(credit(0));
  running = true;
  clearInterval(statsTimer);
  statsTimer = setInterval(() => self.postMessage({ type: 'stats', ...stats() }), 1000);
  self.postMessage({
    type: 'ready',
    guest: manifest.guest,
    prompt: manifest.coldBoot?.prompt,
    setup: manifest.guest?.setup,
    ...loaded,
    ...compiler,
    totalMs: performance.now() - started,
    ramMib: stats().ramMib,
  });
  schedule(false);
}

function hostNet(data) {
  const stream = streams.get(data.id);
  if (!stream) return;
  if (data.type === 'net-data') stream.out.push(new Uint8Array(data.data));
  if (data.type === 'net-end') stream.done = true;
  if (data.type === 'net-refuse') {
    streams.delete(data.id);
    push(wisp(CLOSE, data.id, Uint8Array.of(data.reason ?? REFUSED)));
  }
  wake();
}

function snapshot(data) {
  const rc = wasm.vm_save_snapshot(COMPRESSION[data.compression ?? 'lz4']) | 0;
  if (rc !== 0) {
    self.postMessage({ type: 'snapshot', id: data.id, error: lastError() });
    return;
  }
  const bytes = copied(wasm.vm_snapshot_ptr(), wasm.vm_snapshot_len() >>> 0);
  wasm.vm_snapshot_clear();
  self.postMessage({ type: 'snapshot', id: data.id, bytes }, [bytes.buffer]);
}

function input(data) {
  const bytes = new Uint8Array(data.data);
  if (!bytes.byteLength) return;
  held([bytes], ([at, size]) => wasm.vm_push_console_input(at, size));
  wake();
}

self.onmessage = async ({ data }) => {
  if (data?.type === 'input' && running) return input(data);
  if (data?.type?.startsWith('net-') && running) return hostNet(data);
  if (data?.type === 'snapshot' && running) return snapshot(data);
  if (data?.type === 'clock' && running) return keepTime();
  if (data?.type !== 'boot') return;
  try {
    await boot(data);
  } catch (error) {
    running = false;
    self.postMessage({ type: 'error', message: error.message });
  }
};
