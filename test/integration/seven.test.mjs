import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CURL, curlMacos, ENGINES } from './assets.mjs';

env.SLICC_CDP_PORTS ??= '9390-9399';

const run = promisify(execFile);
const BIOS = env.SLICC_BIOS_DIR ? resolve(env.SLICC_BIOS_DIR) : null;
const skip = !BIOS
  ? 'needs SLICC_BIOS_DIR: a slicc-bios checkout with the runtime catalog (slicc-bios#1979), after npm ci'
  : !env.SLICC_KERNEL_TARBALL &&
    'needs SLICC_KERNEL_TARBALL: a slicc-kernel with magic binfmt rules';
const REPO = resolve(import.meta.dirname, '../..');
const NAME = '@ai-ecoverse/slicc-darwin';
const UNRELEASED = '0.0.1-e2e';
const DEMO = '/home/demo';

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

const scratch = await mkdtemp(join(tmpdir(), 'slicc-darwin-pack-'));
after(() => rm(scratch, { recursive: true, force: true }));

async function packOf(spec, cwd = REPO) {
  const dir = await mkdtemp(join(scratch, 'pack-'));
  await run('npm', ['pack', ...(spec ? [spec] : []), '--pack-destination', dir], { cwd });
  const name = (await readdir(dir)).find((file) => file.endsWith('.tgz'));
  return join(dir, name);
}

async function unpacked(tarball) {
  const dir = await mkdtemp(join(scratch, 'unpacked-'));
  await run('tar', ['xzf', tarball], { cwd: dir });
  return join(dir, 'package');
}

const own = await packOf();

test('the packed tarball holds the bundles, no binaries, and depends on the kido packages', async () => {
  const root = await unpacked(own);
  const files = (await walk(root)).map((path) => relative(root, path)).sort();
  assert.deepEqual(files, [
    'LICENSE',
    'README.md',
    'dist/darwin.mjs',
    'dist/kido-worker.js',
    'dist/page.mjs',
    'package.json',
  ]);
  assert.ok((await stat(join(root, 'dist/page.mjs'))).size > 10000);
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(manifest.dependencies).sort(),
    ENGINES.map((name) => `@ai-ecoverse/${name}`).sort()
  );
  assert.equal(manifest.slicc.runtime.engines['slicc-runtime'], '^1.0.0');
});

test('seven installs macOS from Install / Update and runs curl from bash, cold and warm', {
  skip,
  timeout: 2400000,
}, async (t) => {
  const from = (name) => import(pathToFileURL(join(BIOS, 'test/integration', name)).href);
  const [{ boot }, { launch }, boxes, runtimes] = await Promise.all([
    from('bios.mjs'),
    from('chrome.mjs'),
    from('boxes.mjs'),
    from('runtimes.mjs'),
  ]);
  const manifest = JSON.parse(await readFile(join(REPO, 'package.json'), 'utf8'));
  const engines = await Promise.all(
    Object.entries(manifest.dependencies).map(([name, version]) =>
      packOf(`${name}@${version}`, scratch)
    )
  );
  const mine = await runtimes.withDependencies(await readFile(own), {}, { version: UNRELEASED });
  const chrome = await launch({
    timeout: 600000,
    intercept: [],
    roots: [['/', join(BIOS, 'src/')]],
  });
  t.after(() => chrome.close());
  const { large } = await runtimes.runtimeRegistry(chrome, [mine, ...engines]);
  t.after(() => large.close());
  await runtimes.catalogOf(chrome, [NAME]);
  const page = await runtimes.seven(chrome, t);

  await boxes.place(page, `${DEMO}/curl-macos`, await readFile(await curlMacos()));
  await boxes.place(page, `${DEMO}/ls-arm64e`, boxes.macho(0x0100000c, 0x80000002));
  const chmod = await boxes.sh(page, 'chmod 755 curl-macos ls-arm64e', DEMO);
  assert.equal(chmod.status, 0, chmod.stderr);

  const missing = await boxes.sh(page, './curl-macos --version', DEMO);
  assert.equal(missing.status, 126, missing.stderr);
  assert.match(
    missing.stderr,
    /Seven can run it with macOS:\n {2}Install \/ Update → Optional packages → macOS, or: pnpm add -g @ai-ecoverse\/slicc-darwin\n$/
  );

  assert.equal(
    await runtimes.actPackage(page, 'macos', 'install', { budget: 20 * 60 * 1000 }),
    'ok'
  );
  const listed = await boxes.sh(page, 'ls /opt/slicc/runtimes/node_modules/@ai-ecoverse', DEMO);
  for (const name of ['slicc-darwin', ...ENGINES])
    assert.match(listed.stdout, new RegExp(`^${name}$`, 'm'));
  const { active, errors } = await runtimes.runtimesStatus(page);
  assert.deepEqual(errors, {});
  assert.equal(active[NAME], UNRELEASED);

  const version = await boxes.sh(page, './curl-macos --version | head -1', DEMO);
  t.diagnostic(`cold ./curl-macos --version: ${version.ms} ms`);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^curl 8\.23\.0 \(aarch64-apple-darwin\)/);

  const codes = await boxes.sh(
    page,
    'darwin sh -c "exit 3"; echo rc=$?; ./curl-macos -s http://localhost:1/; echo rc=$?',
    DEMO
  );
  assert.equal(codes.stdout, 'rc=3\nrc=7\n', codes.stderr);

  const config = `./curl-macos -s -K - -o /dev/null -w '%{http_code}\\n' <<< 'url = "http://registry.npmjs.org/unkernel"'`;
  const fetched = await boxes.sh(page, config, DEMO);
  t.diagnostic(`curl -K - of registry.npmjs.org: ${fetched.ms} ms`);
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.match(fetched.stdout, /^200\n$/);

  const refused = await boxes.sh(page, './ls-arm64e', DEMO);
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

  await boot(page);
  await page.until(() => globalThis.sliccRuntimes?.status().active?.['@ai-ecoverse/slicc-darwin']);
  const again = await boxes.sh(page, config, DEMO);
  t.diagnostic(`after a reload, from the warm snapshot: ${again.ms} ms`);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '200\n');
  const cached = await boxes.sh(page, 'darwin ls /var/slicc/cache', DEMO);
  assert.equal(cached.stdout, `${CURL.sha256}\n`);
});
