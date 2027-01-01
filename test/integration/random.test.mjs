import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { installed } from './assets.mjs';

const RESTORES = 50;

const urlOf = (name, path) => pathToFileURL(`${installed(name)}/${path}`).href;
const kido = JSON.parse(readFileSync(`${installed('wasm-kido')}/package.json`, 'utf8')).slicc.kido;
const found = {
  wasm: urlOf('wasm-kido', kido.wasm),
  assets: urlOf('kido-darwin', 'share/darwin/'),
  agent: urlOf('kido-guest-agent', 'bin/slicc-darwin-agent'),
  frameworks: [],
  identity: 'random',
};

function start(warm, seed) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('clockwork.mjs', import.meta.url), {
      workerData: { warm, seed, found },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

test('a guest restored again and again from one snapshot gets new random numbers', async (t) => {
  const { files, mode } = await start({});
  assert.equal(mode, 'cold');
  const draw = async (seed) => {
    const { said, mode } = await start(files, seed);
    assert.equal(mode, 'warm');
    assert.match(said, /^[0-9a-f]{32}\n$/);
    return said;
  };
  const fixed = new Uint8Array(32).fill(7);
  const same = [await draw(fixed), await draw(fixed), await draw(fixed)];
  assert.equal(
    new Set(same).size,
    1,
    'with one seed every start is the same, so only the seed differs below'
  );
  const drawn = [];
  for (let i = 0; i < RESTORES; i++) drawn.push(await draw());
  t.diagnostic(`${new Set(drawn).size} different numbers in ${RESTORES} starts`);
  assert.equal(new Set(drawn).size, RESTORES);
});
