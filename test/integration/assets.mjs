import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const CURL = {
  version: '8.23.0-1',
  tarball:
    'https://github.com/stunnel/static-curl/releases/download/8.23.0-1/curl-macos-arm64-8.23.0-1.tar.xz',
  tarballSha256: 'dea0ecfa234f1c79f1473e19b73769a25ce517644cd1908eec7d530c419886d2',
  sha256: '86a92973fb5fab66f6ec3a9139c58459b56a030d0ff25e015665a83199c7beb2',
  bytes: 10827064,
};

export const ENGINES = ['wasm-kido', 'kido-darwin', 'kido-guest-agent'];

export const cache = fileURLToPath(
  new URL('../../node_modules/.cache/slicc-darwin/', import.meta.url)
);

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function have(path, bytes) {
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isFile() && (bytes === undefined || info.size === bytes));
}

async function download(url, path) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      const body = Buffer.from(await response.arrayBuffer());
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.part`, body);
      await rename(`${path}.part`, path);
      return body;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
}

export async function curlMacos() {
  const path = join(cache, 'curl-macos');
  if ((await have(path, CURL.bytes)) && sha(await readFile(path)) === CURL.sha256) return path;
  const tarball = await download(CURL.tarball, join(cache, 'curl-macos.tar.xz'));
  if (sha(tarball) !== CURL.tarballSha256) throw new Error(`${CURL.tarball} is ${sha(tarball)}`);
  const scratch = await mkdtemp(join(cache, 'curl-'));
  try {
    await promisify(execFile)('tar', ['xf', join(cache, 'curl-macos.tar.xz'), 'curl'], {
      cwd: scratch,
    });
    const binary = await readFile(join(scratch, 'curl'));
    if (sha(binary) !== CURL.sha256) throw new Error(`curl-macos is ${sha(binary)}`);
    await rename(join(scratch, 'curl'), path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return path;
}

export function installed(name) {
  return fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}`, import.meta.url));
}

export async function assets() {
  const [kido, darwin, guest] = ENGINES.map(installed);
  return { kido, darwin, guest, curl: await curlMacos() };
}
