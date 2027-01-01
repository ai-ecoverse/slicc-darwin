import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { installed } from './assets.mjs';

const STARTS = 50;
const AT_ONCE = 3;

const urlOf = (name, path) => pathToFileURL(`${installed(name)}/${path}`).href;
const kido = JSON.parse(readFileSync(`${installed('wasm-kido')}/package.json`, 'utf8')).slicc.kido;
const found = {
  wasm: urlOf('wasm-kido', kido.wasm),
  assets: urlOf('kido-darwin', 'share/darwin/'),
  agent: urlOf('kido-guest-agent', 'bin/slicc-darwin-agent'),
  frameworks: [],
  identity: 'random',
};

function start(warm, how = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('clockwork.mjs', import.meta.url), {
      workerData: { warm, found, ...how },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

test('the guest gets fresh random numbers after each start', async (t) => {
  const { files, mode } = await start({});
  assert.equal(mode, 'cold');
  const draw = async (how) => {
    const { said, mode, error } = await start(files, how);
    assert.equal(error, null);
    assert.equal(mode, 'warm');
    assert.match(said, /^[0-9a-f]{32}\n$/);
    return said;
  };
  const fixed = { seed: new Uint8Array(32).fill(7) };
  const same = await Promise.all([draw(fixed), draw(fixed), draw(fixed)]);
  assert.equal(
    new Set(same).size,
    1,
    'everything but the bytes from the page is the same each time'
  );

  const drawn = [];
  const some = async () => {
    for (let n = drawn.length; n < STARTS; n = drawn.length) {
      drawn.push(null);
      drawn[n] = await draw();
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, some));
  assert.equal(new Set(drawn).size, STARTS);

  const again = await start(files, { refuse: 1 });
  assert.equal(again.mode, 'cold', 'no fresh bytes after a restore: the box boots cold');
  assert.match(again.said, /^[0-9a-f]{32}\n$/);

  const never = await start(files, { refuse: 9 });
  assert.equal(never.said, '', 'no fresh bytes at all: nothing runs');
  assert.match(never.error, /^the guest got no fresh random numbers: no bytes$/);
  t.diagnostic(`${STARTS} starts`);
});
