import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bundle } from '@ai-ecoverse/slicc-runtime/bundle';

export const ENTRIES = [
  ['src/launcher.mjs', 'darwin.mjs'],
  ['src/page/index.mjs', 'page.mjs'],
  ['src/page/kido-worker.js', 'kido-worker.js'],
];

export function build(root, out) {
  mkdirSync(out, { recursive: true });
  for (const [entry, name] of ENTRIES)
    writeFileSync(resolve(out, name), bundle(resolve(root, entry)));
  return ENTRIES.map(([, name]) => name);
}

export function main(root = resolve(import.meta.dirname, '..'), say = console) {
  const out = resolve(root, 'dist');
  say.log(`bundle: ${build(root, out).join(', ')} in ${out}`);
}

if (import.meta.main) main();
