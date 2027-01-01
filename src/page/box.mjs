import { explain, requirements } from '@ai-ecoverse/slicc-runtime/explain';
import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { sniff } from '@ai-ecoverse/slicc-runtime/sniff';
import { AGENT, darwinSignal, exitOf, guestEnv, helloPayload, sendFile, text } from './agent.mjs';
import { consoleHub, prompted, shell } from './console.mjs';
import { AGENT_PORT, BOOTSTRAP, newToken, wireNet } from './net.mjs';
import { closeWarm, dropWarm, readWarm, writeWarm } from './warm.mjs';

export const CACHE = '/var/slicc/cache';
export const AGENT_PATH = '/var/slicc/slicc-darwin-agent';
export const PROMPT = '# ';
export const GUEST_NET = {
  ifname: 'en0',
  addr: '10.0.2.15',
  mask: '255.255.255.0',
  gateway: '10.0.2.2',
  dns: '10.0.2.3',
};
export const DAEMONS = ['com.apple.notifyd', 'com.apple.mDNSResponder'];
export const NET_UP = [
  '/bin/sysctl -w net.inet.tcp.randomize_ports=1 >/dev/null',
  `/bin/netsetup ${Object.values(GUEST_NET).join(' ')} >/dev/null`,
  `/bin/launchctl load ${DAEMONS.map((name) => `/System/Library/LaunchDaemons/${name}.plist`).join(' ')}`,
].join(' && ');
export const FETCH_TRIES = 30;

export function setupOf(setup) {
  return Array.isArray(setup) && setup.length && setup.every((line) => typeof line === 'string')
    ? setup.join(' && ')
    : NET_UP;
}
export const JIT_SWITCH = 'SLICC_DARWIN_JIT';
export const WEBKIT = 'Apple Computer, Inc.';
export const COLD_MS = 600000;
export const AGENT_MS = 120000;
export const TAKE_MS = 60000;

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function bytesAt(fetcher, url) {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

function within(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function kidoReady(worker, handle, onHalt) {
  let up = false;
  return new Promise((resolve, reject) => {
    worker.addEventListener('message', ({ data }) => {
      if (data?.type === 'ready') {
        up = true;
        resolve(data);
      } else if (data?.type === 'error') reject(new Error(`kido: ${data.message}`));
      else if (data?.type === 'halted' && !up)
        reject(new Error('kido: the VM halted while booting'));
      else if (data?.type === 'halted') onHalt(data);
      else handle(data);
    });
    worker.addEventListener('error', (event) =>
      reject(new Error(`kido: ${event.message ?? 'the worker failed'}`))
    );
  });
}

function snapshotOf(worker) {
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve, reject) => {
    const listen = ({ data }) => {
      if (data?.type !== 'snapshot' || data.id !== id) return;
      worker.removeEventListener('message', listen);
      if (data.error) reject(new Error(`snapshot: ${data.error}`));
      else resolve(data.bytes);
    };
    worker.addEventListener('message', listen);
    worker.postMessage({ type: 'snapshot', id, compression: 'lz4' });
  });
}

async function setDate(box) {
  const { ctx } = box;
  await box.exec(`date -u @${Math.floor(ctx.date() / 1000)} >/dev/null`, {
    timeout: ctx.timeouts.agent,
  });
}

async function freshen({ exec, ctx }) {
  const hex = [...ctx.seed()].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const said = await exec(`echo ${hex} >/dev/random`, { timeout: ctx.timeouts.agent });
  if (said.exitCode !== 0) throw new Error(said.stdout.trim());
}

async function startAgent(box, restored) {
  const { exec, net, ctx } = box;
  const run = async (command) => {
    const said = await exec(command, { timeout: ctx.timeouts.agent });
    if (said.exitCode !== 0) throw new Error(`the guest agent didn't start: ${said.stdout.trim()}`);
  };
  await freshen(box).catch((error) => {
    throw new Error(`the guest got no fresh random numbers: ${error.message}`);
  });
  const agent = `${AGENT_PATH} ${net.enroll(ctx.token())} ${AGENT_PORT}`;
  if (restored) {
    const stale = box.agentPid ? `kill ${box.agentPid} 2>/dev/null; ` : '';
    await run(`${stale}${agent}`);
  } else {
    await run(setupOf(box.setup));
    const part = `${AGENT_PATH}.part`;
    const size = ctx.agent.byteLength;
    const fetched = await exec(
      `mkdir -p /var/slicc && for i in $(seq ${FETCH_TRIES}); do netcat ${BOOTSTRAP.host} ${BOOTSTRAP.port} </dev/null >${part} 2>/dev/null; [ "$(wc -c <${part})" -eq ${size} ] && break; sleep 1; done; wc -c <${part}`,
      { timeout: ctx.timeouts.agent }
    );
    if (Number(fetched.stdout.trim()) !== size)
      throw new Error(`the guest got ${fetched.stdout.trim()} of the agent's ${size} bytes`);
    await run(`chmod 755 ${AGENT_PATH}.part && mv ${AGENT_PATH}.part ${AGENT_PATH} && ${agent}`);
  }
  const link = await take(box);
  box.agentPid = link.pid;
  net.put(link);
}

function take(box) {
  return within(
    box.net.take(),
    box.ctx.timeouts.take,
    "the Darwin box's guest agent didn't answer"
  );
}

async function upload(box, path, data, mode) {
  const bytes = new Uint8Array(data);
  const began = box.ctx.now();
  const link = await take(box);
  const ack = sendFile(link, path, bytes, mode);
  const done = new Promise((resolve, reject) => {
    link.onframe = ({ type, payload }) => {
      if (type === AGENT.FILE_ACK) ack(Number(text(payload)));
      else if (type === AGENT.FILED) resolve();
      else if (type === AGENT.FAILED) reject(new Error(`${path}: ${text(payload)}`));
    };
    link.onclose = () => reject(new Error(`the guest agent closed while writing ${path}`));
  });
  try {
    await done;
  } finally {
    link.end();
  }
  box.ctx.info.uploads.push({
    path,
    bytes: bytes.byteLength,
    ms: Math.round(box.ctx.now() - began),
  });
}

async function persist(box) {
  const { ctx } = box;
  if (!ctx.warm || box.saving) return;
  box.saving = true;
  box.fresh = false;
  const began = ctx.now();
  ctx.info.warm = { state: 'saving' };
  try {
    const bytes = await snapshotOf(box.worker);
    const meta = { key: box.key, cached: [...box.cached], agentPid: box.agentPid };
    await writeWarm(ctx.root, meta, bytes);
    ctx.info.warm = {
      state: 'saved',
      bytes: bytes.byteLength,
      ms: Math.round(ctx.now() - began),
      cached: box.cached.size,
    };
  } catch (error) {
    ctx.info.warm = { state: 'failed', error: error.message };
  } finally {
    box.saving = false;
  }
}

async function launch(ctx, warm) {
  const { info, now } = ctx;
  const began = now();
  const worker = ctx.worker();
  const hub = consoleHub(worker);
  const net = wireNet(worker, {
    dial: ctx.dial,
    log: ctx.log,
    connects: info.connects,
    refused: info.refused,
  });
  net.serve(ctx.agent);
  const box = {
    ctx,
    worker,
    hub,
    net,
    exec: shell(hub),
    key: ctx.key,
    cached: new Set(warm?.meta.cached ?? []),
    agentPid: warm?.meta.agentPid ?? null,
    fresh: false,
    saving: false,
    active: 0,
  };
  let prompt = null;
  const ready = kidoReady(worker, net.handle, (halted) => ctx.halted(box, halted));
  worker.postMessage(
    {
      type: 'boot',
      assets: ctx.assets,
      wasmUrl: ctx.wasmUrl,
      jit: ctx.jit,
      ...(warm ? { snapshot: warm.bytes } : {}),
    },
    warm ? [warm.bytes] : []
  );
  try {
    const booted = await ready;
    if (!warm) prompt = prompted(hub, booted.prompt ?? PROMPT, ctx.timeouts.cold);
    box.setup = booted.setup;
    info.boot = { mode: booted.mode, ms: Math.round(now() - began) };
    info.jit = booted.jit;
    if (booted.jitError) ctx.log(`running without the compiler: ${booted.jitError}`);
    if (prompt) info.boot.promptMs = Math.round((await prompt.done).ms);
    const agentAt = now();
    await startAgent(box, Boolean(warm));
    if (warm) await setDate(box);
    info.agentMs = Math.round(now() - agentAt);
    if (!warm) {
      for (const { path, bytes } of ctx.frameworks) await upload(box, path, bytes, 0o755);
      worker.postMessage({ type: 'clock' });
      await setDate(box);
      await persist(box);
    }
  } catch (error) {
    prompt?.cancel();
    worker.terminate();
    throw error;
  }
  if (warm) info.warm = { state: 'restored', cached: box.cached.size };
  else if (!ctx.warm) info.warm = { state: 'off' };
  info.totalMs = Math.round(now() - began);
  return box;
}

async function boot(ctx) {
  ctx.info.state = 'booting';
  const found = await ctx.resolve();
  ctx.wasmUrl = found.wasm;
  ctx.assets = found.assets;
  const [agent, ...frameworks] = await Promise.all([
    bytesAt(ctx.fetch, found.agent),
    ...found.frameworks.map(async ({ url, path }) => ({
      path,
      bytes: await bytesAt(ctx.fetch, url),
    })),
  ]);
  ctx.agent = agent;
  ctx.frameworks = frameworks;
  const sums = await Promise.all([agent, ...frameworks.map(({ bytes }) => bytes)].map(sha256));
  ctx.key = [...sums, found.identity].join(' ');
  if (ctx.warm)
    await closeWarm(ctx.root, ctx.kernel).catch(async (error) => {
      ctx.log(`no warm snapshot: ${error.message}`);
      ctx.warm = false;
      await dropWarm(ctx.root);
    });
  const warm = ctx.warm ? await readWarm(ctx.root, ctx.key) : null;
  if (!warm) return launch(ctx, null);
  try {
    return await launch(ctx, warm);
  } catch (error) {
    ctx.log(`warm snapshot refused, booting cold: ${error.message}`);
    await dropWarm(ctx.root);
    return launch(ctx, null);
  }
}

export async function admit(ctx, argv0, bytes) {
  const head = bytes.subarray(0, 4096);
  const info = sniff(head);
  if (!info) {
    if (head[0] === 0x23 && head[1] === 0x21) return null;
    throw refuse(`darwin: ${argv0}: not a macOS program\n`);
  }
  if (info.os === 'macOS' && !requirements(info).cannot) return info;
  const installed = await ctx.installed().catch(() => []);
  throw refuse(explain({ argv0, info, installed }) ?? `darwin: ${argv0}: not a macOS program\n`);
}

async function bytesOf({ file, files }, argv0) {
  const [found] = await files.read([file]);
  if (!found) throw refuse(`darwin: ${argv0}: this user can't read it\n`);
  return found.data;
}

function versionOf({ file, files, stamp }) {
  const known = files.stamps.find(({ path }) => path === file);
  return known && JSON.stringify([stamp.uid, file, known.size, known.mtime]);
}

async function fileHash(ctx, request, argv0) {
  const version = versionOf(request);
  const known = version && ctx.hashes.get(version);
  if (known) return { hash: known, bytes: null };
  const bytes = await bytesOf(request, argv0);
  await admit(ctx, argv0, bytes);
  const hash = await sha256(bytes);
  if (version) ctx.hashes.set(version, hash);
  return { hash, bytes };
}

async function program(box, request, argv0) {
  const { file } = request;
  if (!file.includes('/')) return { path: '/usr/bin/env', prefix: [file] };
  const name = file.split('/').at(-1);
  const { hash, bytes } = await fileHash(box.ctx, request, argv0);
  const path = `${CACHE}/${hash}/${name}`;
  if (!box.cached.has(path)) {
    const data = bytes ?? (await bytesOf(request, argv0));
    await upload(box, path, data, 0o755);
    box.cached.add(path);
    box.fresh = true;
  }
  return { path, prefix: [] };
}

async function pumpStdin(link, stdin) {
  const input = stdin.getReader();
  link.input = input;
  for (;;) {
    const { done, value } = await input.read().catch(() => ({ done: true }));
    if (done || link.closed) break;
    link.send(AGENT.STDIN, value);
  }
  link.send(AGENT.EOF);
}

function outcome(ctx, link, request, asked) {
  let writes = Promise.resolve();
  return new Promise((resolve, reject) => {
    link.onframe = ({ type, payload }) => {
      if (type === AGENT.STARTED) {
        const pid = Number(text(payload));
        request.started({ pid, spawnMs: Math.round(ctx.now() - asked) });
        void pumpStdin(link, request.stdin);
      } else if (type === AGENT.STDOUT) writes = writes.then(() => request.stdout(payload));
      else if (type === AGENT.STDERR) writes = writes.then(() => request.stderr(payload));
      else if (type === AGENT.EXITED) void writes.then(() => resolve(exitOf(text(payload))));
      else if (type === AGENT.FAILED) reject(new Error(text(payload)));
    };
    link.onclose = () =>
      void writes.then(() => reject(new Error('the guest agent closed the session')));
  });
}

function forward(link, request) {
  const send = (name) => link.send(AGENT.SIGNAL, String(darwinSignal(name)));
  const stops = [request.on('signal', send), request.on('close', () => send('SIGHUP'))];
  return () => {
    for (const stop of stops) stop();
  };
}

export async function runIn(box, request) {
  const { ctx } = box;
  const { file, args = [], cwd = '/', env = {} } = request;
  const argv0 = request.argv0 ?? file;
  const asked = ctx.now();
  box.active++;
  try {
    const target = await program(box, request, argv0);
    const link = await take(box);
    const result = outcome(ctx, link, request, asked);
    const unwatch = forward(link, request);
    link.send(
      AGENT.HELLO,
      helloPayload({
        cwd,
        file: target.path,
        argv: [target.prefix.length ? 'env' : argv0, ...target.prefix, ...args],
        env: guestEnv(env),
      })
    );
    try {
      return await result;
    } finally {
      unwatch();
      link.end();
      link.input?.cancel().catch(() => {});
    }
  } finally {
    box.active--;
    if (box.fresh && !box.active) void persist(box);
  }
}

export function createBox({
  kernel,
  root,
  dial,
  resolve,
  token = () => newToken(),
  seed = () => crypto.getRandomValues(new Uint8Array(32)),
  installed = async () => [],
  worker = () => new Worker(new URL('./kido-worker.js', import.meta.url), { type: 'module' }),
  fetch: fetcher = (url) => fetch(url),
  log = () => {},
  warm = true,
  now = () => performance.now(),
  date = () => Date.now(),
  vendor = globalThis.navigator?.vendor,
  timeouts = {},
}) {
  const info = {
    state: 'off',
    boot: null,
    jit: null,
    agentMs: null,
    uploads: [],
    connects: [],
    refused: [],
    warm: null,
  };
  let started = null;
  let current = null;
  const ctx = {
    info,
    kernel,
    root,
    dial,
    resolve,
    token,
    seed,
    installed,
    worker,
    fetch: fetcher,
    log,
    warm,
    now,
    date,
    jit: true,
    timeouts: { cold: COLD_MS, agent: AGENT_MS, take: TAKE_MS, ...timeouts },
    hashes: new Map(),
    halted(box, halted) {
      log(`kido halted at pc ${halted.pc}`);
      box.worker.terminate();
      box.net.closeAll();
      if (current !== box) return;
      info.state = 'halted';
      started = null;
      current = null;
    },
  };
  const api = {
    info,
    start(env = {}) {
      if (!started) ctx.jit = env[JIT_SWITCH] ? env[JIT_SWITCH] !== '0' : vendor !== WEBKIT;
      started ??= boot(ctx).then(
        (box) => {
          current = box;
          info.state = 'ready';
          return box;
        },
        (error) => {
          started = null;
          info.state = 'failed';
          info.error = error.message;
          throw error;
        }
      );
      return started;
    },
    async run(request) {
      return runIn(await api.start(request.env), request);
    },
    async stop() {
      const box = await started?.catch(() => null);
      started = null;
      current = null;
      if (!box) return;
      box.worker.terminate();
      box.net.closeAll();
      info.state = 'off';
    },
  };
  return api;
}
