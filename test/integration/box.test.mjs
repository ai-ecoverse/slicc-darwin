import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import { assets, CURL } from './assets.mjs';

process.env.SLICC_CDP_PORTS ??= '9390-9399';

const found = await assets();
const chrome = await launch({
  roots: [
    ['/pkg/@ai-ecoverse/wasm-kido/', `${found.kido}/`],
    ['/pkg/@ai-ecoverse/kido-darwin/', `${found.darwin}/`],
    ['/pkg/@ai-ecoverse/kido-guest-agent/', `${found.guest}/`],
    ['/files/', found.curl.replace(/curl-macos$/, '')],
    ['/pkg/@ai-ecoverse/slicc-darwin/', './'],
    ['/', 'test/integration/page/'],
  ],
  isolated: true,
  persistent: true,
  coverage: [],
  timeout: 120000,
});
after(() => chrome.close());

const DEMO = '/home/demo';
const CURL_PATH = `${DEMO}/curl-macos`;

const run = (page, request, ms = 600000) =>
  page.run(
    { maxMs: ms, label: request.argv.join(' ') },
    (request) => globalThis.darwin.run(request),
    request
  );

const info = (page) =>
  page.evaluate(() => JSON.parse(JSON.stringify(globalThis.darwin.runtime.info)));

test('boots Darwin cold, saves its own warm snapshot, runs curl, and comes back warm', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => document.title === 'ready');
  await page.evaluate(() => globalThis.darwin.fresh());

  const uname = await run(page, { argv: ['uname', '-sm'], file: 'uname' });
  const cold = await info(page);
  t.diagnostic(`cold: ${uname.ms} ms ${JSON.stringify(cold.boot)} agent ${cold.agentMs} ms`);
  assert.equal(uname.error, undefined, uname.error);
  assert.equal(uname.stdout, 'Darwin arm64\n', uname.stderr);
  assert.equal(uname.code, 0);
  assert.equal(cold.boot.mode, 'cold');
  assert.equal(cold.jit, 'on', JSON.stringify(cold));
  assert.equal(cold.warm.state, 'saved', JSON.stringify(cold.warm));
  t.diagnostic(`warm snapshot: ${cold.warm.bytes} bytes in ${cold.warm.ms} ms`);

  assert.deepEqual(await page.evaluate(() => globalThis.darwin.state.commands), [
    'chmod 700 /var/cache/slicc-darwin',
  ]);

  const clock = async () => {
    const said = await run(page, { argv: ['date', '+%s'], file: 'date' });
    assert.ok(Math.abs(Number(said.stdout) - Date.now() / 1000) < 60, said.stdout);
  };
  await clock();
  const LOOP = 'for n in 1 2 3 4 5 6 7 8 9 10; do ls / | wc -l; done | uniq -c';
  const ten = await run(page, { argv: ['sh', '-c', LOOP], file: 'sh' });
  t.diagnostic(`ten times ls | wc: ${ten.ms} ms`);
  assert.match(ten.stdout, /^ *10 +\d+\n$/, ten.stderr);

  const failed = await run(page, { argv: ['sh', '-c', 'echo oops >&2; exit 3'], file: 'sh' });
  assert.deepEqual([failed.code, failed.stdout, failed.stderr], [3, '', 'oops\n']);

  const killed = await run(page, { argv: ['sh', '-c', 'kill -TERM $$'], file: 'sh' });
  assert.equal(killed.signal, 15);

  const sorted = await run(page, { argv: ['sort'], file: 'sort', stdin: 'b\na\nc\n' });
  assert.equal(sorted.stdout, 'a\nb\nc\n');

  const interrupted = await run(page, {
    argv: ['sleep', '60'],
    file: 'sleep',
    signalAfter: { name: 'SIGINT', ms: 1500 },
  });
  assert.equal(interrupted.signal, 2, JSON.stringify(interrupted));

  const thin = (cpu, sub) => {
    const head = new Uint8Array(4096);
    head.set([0xcf, 0xfa, 0xed, 0xfe]);
    new DataView(head.buffer).setUint32(4, cpu, true);
    new DataView(head.buffer).setUint32(8, sub, true);
    new DataView(head.buffer).setUint32(12, 2, true);
    return [...head];
  };
  await page.evaluate(
    (arm64e, x86) => {
      globalThis.darwin.put('/home/demo/ls-arm64e', arm64e);
      globalThis.darwin.put('/home/demo/x86-tool', x86);
    },
    thin(0x0100000c, 0x80000002),
    thin(0x01000007, 3)
  );
  const apple = await run(page, { argv: ['./ls-arm64e'], file: '/home/demo/ls-arm64e' });
  assert.equal(apple.refused, true, JSON.stringify(apple));
  assert.match(
    apple.error,
    /^\.\/ls-arm64e: a macOS program \(Mach-O 64-bit arm64e\)\. Seven can't run it/
  );
  const intel = await run(page, { argv: ['./x86-tool'], file: '/home/demo/x86-tool' });
  assert.equal(intel.refused, true, JSON.stringify(intel));
  assert.match(intel.error, /x86/);

  const script = [...new TextEncoder().encode('#!/bin/sh\necho "ran $1"\n')];
  await page.evaluate((bytes) => globalThis.darwin.put('/home/a/tool', bytes, 1, 1001), script);
  for (const [uid, wanted] of [
    [1002, "darwin: ./tool: this user can't read it\n"],
    [1001, undefined],
    [1002, "darwin: ./tool: this user can't read it\n"],
  ]) {
    const got = await run(page, { argv: ['./tool', 'a'], file: '/home/a/tool', uid });
    assert.equal(got.error, wanted, `uid ${uid}: ${JSON.stringify(got)}`);
    assert.equal(got.stdout, wanted ? undefined : 'ran a\n');
  }

  const pwd = await run(page, { argv: ['pwd'], file: 'pwd', cwd: '/home/demo/deep/er' });
  assert.equal(pwd.stdout, '/home/demo/deep/er\n');

  await page.evaluate((path) => globalThis.darwin.place(path, '/files/curl-macos'), CURL_PATH);
  const version = await run(page, { argv: ['./curl-macos', '--version'], file: CURL_PATH });
  t.diagnostic(`curl --version, first: ${version.ms} ms`);
  assert.match(version.stdout, /^curl 8\.23\.0 \(aarch64-apple-darwin\)/, version.stderr);
  assert.equal(version.code, 0);
  const uploaded = (await info(page)).uploads.map((upload) => upload.bytes);
  assert.ok(uploaded.includes(CURL.bytes), JSON.stringify(uploaded));

  const impostor = await run(page, {
    argv: [
      'sh',
      '-c',
      "for name in agent.slicc-darwin.invalid agent-00000000000000000000000000000000.slicc-darwin.invalid; do (printf '\\060\\000\\000\\000\\0019'; sleep 1) | netcat $name 2 >/dev/null 2>&1; done",
    ],
    file: 'sh',
  });
  assert.equal(impostor.code, 0, impostor.stderr);
  assert.deepEqual((await info(page)).refused, [
    'agent.slicc-darwin.invalid:2',
    'agent-00000000000000000000000000000000.slicc-darwin.invalid:2',
  ]);
  const after = await run(page, { argv: ['echo', 'still mine'], file: 'echo' });
  assert.equal(after.stdout, 'still mine\n');

  const COPY = `${DEMO}/curl-copy`;
  await page.evaluate((path) => globalThis.darwin.place(path, '/files/curl-macos'), COPY);
  const copied = await run(page, { argv: ['./curl-copy', '--version'], file: COPY });
  assert.match(copied.stdout, /^curl 8\.23\.0/, copied.stderr);

  const config = 'url = "http://registry.example.test/unkernel"\n';
  const fetched = await run(page, {
    argv: ['./curl-macos', '-s', '-K', '-'],
    file: CURL_PATH,
    stdin: config,
  });
  t.diagnostic(`curl -K - over host.network.dial: ${fetched.ms} ms`);
  assert.equal(fetched.stdout, 'hello from registry.example.test/unkernel\n', fetched.stderr);
  assert.equal(fetched.code, 0);
  const seen = await page.evaluate(() => globalThis.darwin.state.requests);
  assert.deepEqual(
    seen.map(({ host, port, method, target }) => `${method} ${host}:${port}${target}`),
    ['GET registry.example.test:80/unkernel']
  );

  await page.evaluate(() => globalThis.darwin.state.refused.add('down.example.test'));
  const down = await run(page, {
    argv: ['./curl-macos', '-s', '-S', 'http://down.example.test/'],
    file: CURL_PATH,
  });
  assert.notEqual(down.code, 0);
  assert.match(down.stderr, /curl: \(\d+\)/);

  await page.within(120000, () => {
    const { warm } = globalThis.darwin.runtime.info;
    return warm?.state === 'saved' && warm.cached > 0;
  });
  await page.reload();
  await page.until(() => document.title === 'ready');
  await page.evaluate((path) => globalThis.darwin.place(path, '/files/curl-macos'), CURL_PATH);
  await page.evaluate(() => globalThis.darwin.fresh());
  const again = await run(page, {
    argv: ['./curl-macos', '-s', '-K', '-'],
    file: CURL_PATH,
    stdin: config,
  });
  const warm = await info(page);
  t.diagnostic(
    `after reload: ${again.ms} ms ${JSON.stringify(warm.boot)} agent ${warm.agentMs} ms`
  );
  assert.equal(warm.boot.mode, 'warm');
  assert.equal(warm.warm.state, 'restored');
  assert.deepEqual(warm.uploads, []);
  assert.equal(again.stdout, 'hello from registry.example.test/unkernel\n', again.stderr);
  assert.equal(warm.jit, 'on');
  await clock();

  await page.evaluate(() => globalThis.darwin.fresh());
  const plain = await run(page, {
    argv: ['sh', '-c', LOOP],
    file: 'sh',
    env: { SLICC_DARWIN_JIT: '0' },
  });
  t.diagnostic(`ten times ls | wc, interpreted: ${plain.ms} ms`);
  assert.equal(plain.stdout, ten.stdout, plain.stderr);
  const interpreted = await info(page);
  assert.deepEqual([interpreted.jit, interpreted.boot.mode], ['off', 'warm']);
});
