import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { assets, CURL } from './assets.mjs';

env.SLICC_CDP_PORTS ??= '9390-9399';

const BIOS = env.SLICC_BIOS_DIR ? resolve(env.SLICC_BIOS_DIR) : null;
const skip = !BIOS
  ? 'needs SLICC_BIOS_DIR: a slicc-bios checkout with runtime hosting (slicc-bios#1973), after npm ci'
  : !env.SLICC_KERNEL_TARBALL &&
    'needs SLICC_KERNEL_TARBALL: a slicc-kernel with magic binfmt rules';
const REPO = resolve(import.meta.dirname, '../..');
const MODULES = '/opt/slicc/runtimes/node_modules';
const DEMO = '/home/demo';

const helpers = async () => {
  const from = (name) => import(pathToFileURL(join(BIOS, 'test/integration', name)).href);
  const [bios, boxes, chrome] = await Promise.all([
    from('bios.mjs'),
    from('boxes.mjs'),
    from('chrome.mjs'),
  ]);
  return { ...bios, ...boxes, ...chrome };
};

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

async function packed() {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-darwin-pack-'));
  const run = promisify(execFile);
  const { stdout } = await run('npm', ['pack', '--pack-destination', dir, '--json'], { cwd: REPO });
  const [{ filename }] = JSON.parse(stdout.slice(stdout.search(/^\[/m)));
  await run('tar', ['xzf', filename], { cwd: dir });
  return { dir, root: join(dir, 'package') };
}

let chrome = null;
let unpacked = null;
after(async () => {
  await chrome?.close();
  if (unpacked) await rm(unpacked.dir, { recursive: true, force: true });
});

async function install(h, page, packages) {
  const files = [];
  for (const [name, dir] of Object.entries(packages))
    for (const path of await walk(dir))
      files.push({
        url: `/darwin-test/${name}/${relative(dir, path)}`,
        path: `${name}/${relative(dir, path)}`,
      });
  const stage = await page.evaluate(async (files) => {
    const stage = `tmp/darwin-stage-${crypto.randomUUID()}`;
    const root = await navigator.storage.getDirectory();
    for (const { url, path } of files) {
      const names = `${stage}/${path}`.split('/');
      let dir = root;
      for (const part of names.slice(0, -1))
        dir = await dir.getDirectoryHandle(part, { create: true });
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      const writable = await (
        await dir.getFileHandle(names.at(-1), { create: true })
      ).createWritable();
      await response.body.pipeTo(writable);
    }
    return `/${stage}`;
  }, files);
  const copied = await page.evaluate(
    async (stage, modules) => {
      globalThis.sliccTestInstaller ??= await globalThis.sliccInstallerClient();
      const script = `set -e; mkdir -p ${modules}/@ai-ecoverse; cp -R ${stage}/@ai-ecoverse/. ${modules}/@ai-ecoverse/; rm -rf ${stage}`;
      return globalThis.sliccTestInstaller.run(['bash', '-c', script], { cwd: '/' });
    },
    stage,
    MODULES
  );
  assert.equal(copied.status, 0, copied.stderr);
  return page.evaluate(async () => {
    await globalThis.sliccRuntimes.refresh();
    return globalThis.sliccRuntimes.status();
  });
}

test('seven runs macOS curl from bash through the installed runtime, and comes back warm', {
  skip,
  timeout: 1800000,
}, async (t) => {
  const h = await helpers();
  const found = await assets();
  unpacked = await packed();
  const packages = {
    '@ai-ecoverse/slicc-darwin': unpacked.root,
    '@ai-ecoverse/wasm-kido': found.kido,
    '@ai-ecoverse/kido-darwin': found.darwin,
    '@ai-ecoverse/kido-guest-agent': found.guest,
  };
  chrome = await h.launch({
    tools: false,
    timeout: 600000,
    roots: [
      ...Object.entries(packages).map(([name, dir]) => [`/darwin-test/${name}/`, `${dir}/`]),
      ['/darwin-test/curl/', `${found.curl.replace(/curl-macos$/, '')}`],
      ['/', join(BIOS, 'src/')],
    ],
  });
  const page = await chrome.page(t);
  await page.init(h.debug);
  await h.patchedKernel(chrome);
  await h.boot(page);

  const status = await install(h, page, packages);
  assert.deepEqual(status.errors, {});
  assert.equal(status.active['@ai-ecoverse/slicc-darwin'], '0.0.0');

  const placed = await page.evaluate(async (demo) => {
    const response = await fetch('/darwin-test/curl/curl-macos');
    const root = await navigator.storage.getDirectory();
    let dir = root;
    for (const part of demo.split('/').filter(Boolean))
      dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (
      await dir.getFileHandle('curl-macos', { create: true })
    ).createWritable();
    await response.body.pipeTo(writable);
    return (await (await dir.getFileHandle('curl-macos')).getFile()).size;
  }, DEMO);
  assert.equal(placed, CURL.bytes);
  const apple = h.macho(0x0100000c, 0x80000002);
  await h.place(page, `${DEMO}/ls-arm64e`, apple);
  const chmod = await h.sh(page, 'chmod 755 curl-macos ls-arm64e', DEMO);
  assert.equal(chmod.status, 0, chmod.stderr);

  const version = await h.sh(page, './curl-macos --version | head -1', DEMO);
  t.diagnostic(`cold ./curl-macos --version: ${version.ms} ms`);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^curl 8\.23\.0 \(aarch64-apple-darwin\)/);

  const codes = await h.sh(
    page,
    'darwin sh -c "exit 3"; echo rc=$?; ./curl-macos -s http://localhost:1/; echo rc=$?',
    DEMO
  );
  assert.equal(codes.stdout, 'rc=3\nrc=7\n', codes.stderr);

  const config = `./curl-macos -s -K - -o /dev/null -w '%{http_code}\\n' <<< 'url = "http://registry.npmjs.org/unkernel"'`;
  const fetched = await h.sh(page, config, DEMO);
  t.diagnostic(`curl -K - of registry.npmjs.org: ${fetched.ms} ms, ${JSON.stringify(fetched)}`);
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.match(fetched.stdout, /^(200|301|302)\n$/);

  const refused = await h.sh(page, './ls-arm64e', DEMO);
  assert.equal(refused.status, 126);
  assert.match(
    refused.stderr,
    /^\.\/ls-arm64e: a macOS program \(Mach-O 64-bit arm64e\)\. Seven can't run it: arm64e is Apple's own ABI/
  );

  await page.within(120000, async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root
      .getDirectoryHandle('var')
      .then((d) => d.getDirectoryHandle('cache'))
      .then((d) => d.getDirectoryHandle('slicc-darwin'))
      .catch(() => null);
    const meta = await dir
      ?.getFileHandle('warm.json')
      .then((f) => f.getFile())
      .then((f) => f.text())
      .catch(() => null);
    return meta && JSON.parse(meta).cached.length === 1;
  });

  await h.boot(page);
  await page.evaluate(() => globalThis.sliccRuntimes.refresh());
  const again = await h.sh(page, config, DEMO);
  t.diagnostic(`after a reload, from the warm snapshot: ${again.ms} ms`);
  assert.equal(again.status, 0, again.stderr);
  const cached = await h.sh(page, 'darwin ls /var/slicc/cache', DEMO);
  assert.match(cached.stdout, new RegExp(`^${CURL.sha256}\\n$`));
});

test('the packed tarball holds the bundles and no binaries', async () => {
  unpacked ??= await packed();
  const files = (await walk(unpacked.root)).map((path) => relative(unpacked.root, path)).sort();
  assert.deepEqual(files, [
    'LICENSE',
    'README.md',
    'dist/darwin.mjs',
    'dist/kido-worker.js',
    'dist/page.mjs',
    'package.json',
  ]);
  assert.ok((await stat(join(unpacked.root, 'dist/page.mjs'))).size > 10000);
});
