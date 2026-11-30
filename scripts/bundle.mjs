import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bundle } from '@ai-ecoverse/slicc-runtime/bundle';

export const ENTRIES = [
  ['src/launcher.mjs', 'darwin.mjs'],
  ['src/page/index.mjs', 'page.mjs'],
];

export function build(root, out) {
  mkdirSync(out, { recursive: true });
  for (const [entry, name] of ENTRIES)
    writeFileSync(resolve(out, name), bundle(resolve(root, entry)));
  copyFileSync(resolve(root, 'src/page/kido-worker.js'), resolve(out, 'kido-worker.js'));
  return [...ENTRIES.map(([, name]) => name), 'kido-worker.js'];
}

export function main(root = resolve(import.meta.dirname, '..'), say = console) {
  const out = resolve(root, 'dist');
  say.log(`bundle: ${build(root, out).join(', ')} in ${out}`);
}

if (import.meta.main) main();
