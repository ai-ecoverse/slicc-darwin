import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { attachKernel, createNodeKernel } from '@ai-ecoverse/slicc-kernel/node';
import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { activate } from '../../dist/page.mjs';

const ROOT = '/opt/slicc/runtimes/node_modules/@ai-ecoverse/slicc-darwin';
const DEMO = '/home/demo';
const PRIVATE = '/root/tool';
const decoder = new TextDecoder();
const seen = [];
let kernel;
let served = null;

function machO(cpu, subtype) {
  const head = new Uint8Array(4096);
  const view = new DataView(head.buffer);
  head.set([0xcf, 0xfa, 0xed, 0xfe]);
  view.setUint32(4, cpu, true);
  view.setUint32(8, subtype, true);
  view.setUint32(12, 2, true);
  return head;
}

function fat(arches) {
  const head = new Uint8Array(4096);
  const view = new DataView(head.buffer);
  view.setUint32(0, 0xcafebabe);
  view.setUint32(4, arches.length);
  arches.forEach(([cpu, subtype], i) => {
    view.setUint32(8 + i * 20, cpu);
    view.setUint32(12 + i * 20, subtype);
  });
  return head;
}

async function fakeRun(request) {
  seen.push({
    file: request.file,
    argv0: request.argv0,
    args: request.args,
    cwd: request.cwd,
    binfmt: request.binfmt,
    machine: request.info?.machine ?? null,
  });
  const [mode] = request.args;
  if (mode === 'read') {
    const got = await request.files.read([request.file, PRIVATE]);
    await request.stdout(new TextEncoder().encode(got.map(({ path }) => `${path}\n`).join('')));
    return { code: request.files.stamps.length };
  }
  if (mode === 'refuse') throw refuse('./prog: refused by the box\n');
  if (mode === 'signal') return { signal: 15 };
  const chunks = [];
  const input = request.stdin.getReader();
  for (;;) {
    const { done, value } = await input.read();
    if (done) break;
    chunks.push(decoder.decode(value, { stream: true }));
  }
  await request.stdout(
    new TextEncoder().encode(`argv0=${request.argv0} args=${request.args.join(',')}\n`)
  );
  await request.stdout(new TextEncoder().encode(`stdin=${chunks.join('')}`));
  await request.stderr(new TextEncoder().encode('to stderr\n'));
  return { code: Number(request.args.at(-1)) || 0 };
}

before(async () => {
  kernel = await createNodeKernel({
    commands: { append: ['/opt/slicc/runtimes/node_modules'] },
    facades: { darwin: { port: 7403 } },
  });
  const manifest = await readFile(new URL('../../package.json', import.meta.url));
  await kernel.writeFile(`${ROOT}/package.json`, manifest);
  await kernel.writeFile(
    `${ROOT}/dist/darwin.mjs`,
    await readFile(new URL('../../dist/darwin.mjs', import.meta.url))
  );
  const host = {
    serveFacade: async (name, hook) => {
      const attached = await attachKernel(await kernel.connect());
      served = await attached.serveFacade(name, hook);
      return served;
    },
    files: (pkg, path) => new URL(`file:///${pkg}/${path}`),
    kernel: async () => ({ fs: {} }),
    network: { dial: async () => assert.fail('no network in this test') },
    root: null,
    log: () => {},
    runtimes: async () => [],
  };
  await activate(host, { create: () => ({ run: fakeRun, stop: async () => {}, info: {} }) });
  await kernel.writeFile(`${DEMO}/curl-macos`, machO(0x0100000c, 0), { mode: 0o755 });
  await kernel.writeFile(`${DEMO}/ls`, machO(0x0100000c, 0x80000002), { mode: 0o755 });
  await kernel.writeFile(`${DEMO}/intel`, machO(0x01000007, 3), { mode: 0o755 });
  await kernel.writeFile(
    `${DEMO}/universal`,
    fat([
      [0x01000007, 3],
      [0x0100000c, 0],
    ]),
    { mode: 0o755 }
  );
  await kernel.writeFile(PRIVATE, machO(0x0100000c, 0), { mode: 0o700 });
  await kernel.users.add({ name: 'someone' });
  const elf = new Uint8Array(4096);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  new DataView(elf.buffer).setUint16(16, 2, true);
  new DataView(elf.buffer).setUint16(18, 183, true);
  await kernel.writeFile(`${DEMO}/elf`, elf, { mode: 0o755 });
});

after(async () => {
  await served?.close();
  await kernel?.terminate();
});

test('darwin runs a program through the facade, with stdin, stdout, stderr and its exit code', async () => {
  const got = await kernel.run(['darwin', './curl-macos', '-s', '-K', '-', '7'], {
    cwd: DEMO,
    stdin: 'url = "http://registry.npmjs.org/unkernel"\n',
  });
  assert.equal(got.status, 7, got.stderr);
  assert.equal(
    got.stdout,
    'argv0=./curl-macos args=-s,-K,-,7\nstdin=url = "http://registry.npmjs.org/unkernel"\n'
  );
  assert.equal(got.stderr, 'to stderr\n');
  const last = seen.at(-1);
  assert.equal(last.file, `${DEMO}/curl-macos`);
  assert.equal(last.cwd, DEMO);
  assert.equal(last.machine, 'arm64');
});

test('the page gets files as the user who runs darwin', async () => {
  const run = (user) => kernel.run(['darwin', './curl-macos', 'read'], { cwd: DEMO, user });
  const root = await run('root');
  assert.equal(root.stdout, `${DEMO}/curl-macos\n${PRIVATE}\n`, root.stderr);
  const other = await run('someone');
  assert.equal(other.stdout, `${DEMO}/curl-macos\n`, other.stderr);
  assert.equal(other.status, 1);
});

test('darwin passes a bare name to the box unresolved', async () => {
  const got = await kernel.run(['darwin', 'uname', '-sm'], { cwd: DEMO });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(seen.at(-1).file, 'uname');
});

test('darwin runs a universal binary with an arm64 slice', async () => {
  const got = await kernel.run(['darwin', './universal'], { cwd: DEMO });
  assert.equal(got.status, 0, got.stderr);
});

test('darwin refuses arm64e, x86-64 and other programs with exit 126 and a plain message', async () => {
  const apple = await kernel.run(['darwin', './ls'], { cwd: DEMO });
  assert.equal(apple.status, 126);
  assert.equal(
    apple.stderr,
    "./ls: a macOS program (Mach-O 64-bit arm64e). Seven can't run it: arm64e is Apple's own ABI, which only Apple's system binaries use.\n"
  );
  const intel = await kernel.run(['darwin', './intel'], { cwd: DEMO });
  assert.equal(intel.status, 126);
  assert.match(
    intel.stderr,
    /^\.\/intel: a macOS program \(Mach-O 64-bit x86-64\)\. Seven can't run it: seven runs arm64 macOS programs only\.\n$/
  );
  const linux = await kernel.run(['darwin', './elf'], { cwd: DEMO });
  assert.equal(linux.status, 126);
  assert.equal(linux.stderr, 'darwin: ./elf: not a macOS program\n');
});

test('darwin prints its usage without a program', async () => {
  const got = await kernel.run(['darwin']);
  assert.equal(got.status, 2);
  assert.equal(got.stderr, 'usage: darwin <program> [args...]\n');
});

test('a refusal from the box prints verbatim, and a signal ends the launcher with it', async () => {
  const refused = await kernel.run(['darwin', './curl-macos', 'refuse'], { cwd: DEMO });
  assert.equal(refused.status, 126);
  assert.equal(refused.stderr, './prog: refused by the box\n');
  const killed = await kernel.run(['darwin', './curl-macos', 'signal'], { cwd: DEMO });
  assert.equal(killed.status, 143);
  assert.equal(killed.signal, 'SIGTERM');
});

test('binfmt runs a thin arm64 Mach-O by its path, argv0 kept', async () => {
  const got = await kernel.run(['./curl-macos', '--version', '0'], { cwd: DEMO });
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /^argv0=\.\/curl-macos args=--version,0\n/);
  assert.equal(seen.at(-1).binfmt, true);
  assert.equal(seen.at(-1).file, `${DEMO}/curl-macos`);
});

test('binfmt runs a universal Mach-O and refuses arm64e with exit 126', async () => {
  const universal = await kernel.run(['./universal', '3'], { cwd: DEMO });
  assert.equal(universal.status, 3, universal.stderr);
  const apple = await kernel.run(['./ls'], { cwd: DEMO });
  assert.equal(apple.status, 126);
  assert.match(apple.stderr, /arm64e is Apple's own ABI/);
});
