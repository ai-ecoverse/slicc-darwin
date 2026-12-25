import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { frame, reader, text } from '@ai-ecoverse/slicc-runtime/protocol';
import { AGENT, helloPayload, nul } from '../../src/page/agent.mjs';

const AGENT_BIN = fileURLToPath(new URL('../../guest/bin/slicc-darwin-agent', import.meta.url));
const native = process.platform === 'darwin' && process.arch === 'arm64';
const skip = !native
  ? 'the guest agent is a macOS arm64 program'
  : !process.env.CI &&
    !existsSync(AGENT_BIN) &&
    'guest/bin/slicc-darwin-agent is missing: npm run guest';

let server;
let child;
let scratch;
const waiting = [];
const spare = [];
const sockets = new Set();

function link(socket) {
  const parse = reader();
  const frames = [];
  const wanted = [];
  socket.on('data', (bytes) => {
    for (const message of parse(new Uint8Array(bytes))) {
      const next = wanted.shift();
      if (next) next(message);
      else frames.push(message);
    }
  });
  const closed = new Promise((resolve) => socket.on('close', resolve));
  return {
    send: (type, payload) => socket.write(frame(type, payload)),
    next: () =>
      frames.length ? Promise.resolve(frames.shift()) : new Promise((r) => wanted.push(r)),
    end: () => socket.end(),
    closed,
  };
}

async function take() {
  const conn = spare.length ? spare.shift() : await new Promise((resolve) => waiting.push(resolve));
  const ready = await conn.next();
  assert.equal(ready.type, AGENT.READY);
  return conn;
}

async function until(conn, type) {
  const seen = [];
  for (;;) {
    const message = await conn.next();
    seen.push(message);
    if (message.type === type) return seen;
  }
}

before(async () => {
  if (skip) return;
  await stat(AGENT_BIN);
  scratch = await mkdtemp(join(tmpdir(), 'slicc-darwin-agent-'));
  server = createServer((socket) => {
    sockets.add(socket);
    const conn = link(socket);
    const next = waiting.shift();
    if (next) next(conn);
    else spare.push(conn);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  child = spawn(AGENT_BIN, ['127.0.0.1', String(server.address().port), '--foreground'], {
    stdio: 'ignore',
  });
});

after(async () => {
  child?.kill('SIGKILL');
  for (const socket of sockets) socket.destroy();
  server?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('the agent writes an uploaded file, acknowledging each chunk', { skip }, async () => {
  const conn = await take();
  const path = join(scratch, 'deep', 'dir', 'tool');
  const body = new Uint8Array(100000).map((_, i) => i % 251);
  conn.send(AGENT.FILE_BEGIN, nul([path, '755']));
  for (let at = 0; at < body.length; at += 32768)
    conn.send(AGENT.FILE_DATA, body.subarray(at, at + 32768));
  conn.send(AGENT.FILE_END);
  const seen = await until(conn, AGENT.FILED);
  const acked = seen
    .filter((message) => message.type === AGENT.FILE_ACK)
    .reduce((sum, message) => sum + Number(text(message.payload)), 0);
  assert.equal(acked, body.length);
  assert.equal(text(seen.at(-1).payload), path);
  assert.deepEqual(new Uint8Array(await readFile(path)), body);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  conn.end();
});

test('the agent runs a program with streamed stdin, separate stdout and stderr, and its exit code', {
  skip,
}, async () => {
  const conn = await take();
  const cwd = join(scratch, 'work', 'here');
  conn.send(
    AGENT.HELLO,
    helloPayload({
      cwd,
      file: '/bin/sh',
      argv: ['sh', '-c', 'pwd; cat; echo "$GREETING" >&2; exit 3'],
      env: { PATH: '/usr/bin:/bin', GREETING: 'hi there' },
    })
  );
  const started = await conn.next();
  assert.equal(started.type, AGENT.STARTED);
  assert.ok(Number(text(started.payload)) > 0);
  conn.send(AGENT.STDIN, new TextEncoder().encode('line one\n'));
  conn.send(AGENT.STDIN, new TextEncoder().encode('line two\n'));
  conn.send(AGENT.EOF);
  const seen = await until(conn, AGENT.EXITED);
  const out = seen
    .filter((m) => m.type === AGENT.STDOUT)
    .map((m) => text(m.payload))
    .join('');
  const err = seen
    .filter((m) => m.type === AGENT.STDERR)
    .map((m) => text(m.payload))
    .join('');
  assert.equal(out, `${await realpath(cwd)}\nline one\nline two\n`);
  assert.equal(err, 'hi there\n');
  assert.equal(text(seen.at(-1).payload), 'code 3');
  await conn.closed;
});

test('the agent delivers a signal and reports the signal that ended the program', {
  skip,
}, async () => {
  const conn = await take();
  conn.send(
    AGENT.HELLO,
    helloPayload({ cwd: '/', file: '/bin/sleep', argv: ['sleep', '30'], env: {} })
  );
  assert.equal((await conn.next()).type, AGENT.STARTED);
  conn.send(AGENT.SIGNAL, '2');
  const seen = await until(conn, AGENT.EXITED);
  assert.equal(text(seen.at(-1).payload), 'signal 2');
});

test('the agent reports a program that cannot start with 127', { skip }, async () => {
  const conn = await take();
  conn.send(
    AGENT.HELLO,
    helloPayload({ cwd: '/', file: '/no/such/tool', argv: ['tool'], env: {} })
  );
  const seen = await until(conn, AGENT.EXITED);
  const err = seen
    .filter((m) => m.type === AGENT.STDERR)
    .map((m) => text(m.payload))
    .join('');
  assert.match(err, /^tool: No such file or directory\n$/);
  assert.equal(text(seen.at(-1).payload), 'code 127');
});

test('the agent hangs up the program when the session closes', { skip }, async () => {
  const conn = await take();
  const marker = join(scratch, 'hup');
  conn.send(
    AGENT.HELLO,
    helloPayload({
      cwd: '/',
      file: '/bin/sh',
      argv: ['sh', '-c', `trap 'echo hup > ${marker}; exit 0' HUP; while :; do sleep 0.1; done`],
      env: { PATH: '/usr/bin:/bin' },
    })
  );
  assert.equal((await conn.next()).type, AGENT.STARTED);
  await new Promise((resolve) => setTimeout(resolve, 300));
  conn.end();
  for (let i = 0; i < 50 && !existsSync(marker); i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await readFile(marker, 'utf8'), 'hup\n');
});
