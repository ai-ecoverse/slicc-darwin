import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const KIDO_RELEASE = 'v0.3.1';
export const KIDO_WASM_SHA256 = 'c9077ef973a31b92685c78106fd2714637465dd3d5043b642ceda517815e52a4';
export const KIDO_ASSETS = 'https://assets.play.kido.sh/r4/';
const WASM = `https://github.com/kido-sh/kido-wasm/releases/download/${KIDO_RELEASE}/kido_wasm_entry.wasm`;

export const CURL = {
  version: '8.23.0-1',
  tarball:
    'https://github.com/stunnel/static-curl/releases/download/8.23.0-1/curl-macos-arm64-8.23.0-1.tar.xz',
  tarballSha256: 'dea0ecfa234f1c79f1473e19b73769a25ce517644cd1908eec7d530c419886d2',
  sha256: '86a92973fb5fab66f6ec3a9139c58459b56a030d0ff25e015665a83199c7beb2',
  bytes: 10827064,
};

export const cache = fileURLToPath(
  new URL('../../node_modules/.cache/slicc-darwin/', import.meta.url)
);

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function have(path, bytes) {
  const info = await stat(path).catch(() => null);
  return Boolean(info?.isFile() && (bytes === undefined || info.size === bytes));
}

async function download(url, path, bytes) {
  if (await have(path, bytes)) return readFile(path);
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      const body = Buffer.from(await response.arrayBuffer());
      if (bytes !== undefined && body.byteLength !== bytes)
        throw new Error(`${url}: ${body.byteLength} bytes, expected ${bytes}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.part`, body);
      await rename(`${path}.part`, path);
      return body;
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
}

async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (queue.length) await work(queue.shift());
    })
  );
}

async function manifestOf(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function wasmKido() {
  const dir = join(cache, 'wasm-kido');
  const wasm = await download(WASM, join(dir, 'lib', 'kido_wasm_entry.wasm'));
  if (sha(wasm) !== KIDO_WASM_SHA256) throw new Error(`kido_wasm_entry.wasm is ${sha(wasm)}`);
  await manifestOf(join(dir, 'package.json'), {
    name: '@ai-ecoverse/wasm-kido',
    version: '0.3.1-0',
    slicc: { kido: { wasm: 'lib/kido_wasm_entry.wasm', version: '0.3.1', commit: KIDO_RELEASE } },
  });
  return dir;
}

export async function kidoDarwin() {
  const top = join(cache, 'kido-darwin');
  const dir = join(top, 'share', 'darwin');
  const manifest = JSON.parse(
    await download(`${KIDO_ASSETS}manifest.json`, join(cache, 'r4', 'manifest.json'))
  );
  const disk = JSON.parse(
    await download(`${KIDO_ASSETS}disk.manifest.json`, join(dir, 'disk.manifest.json'))
  );
  const { snapshot: _, ...cold } = manifest;
  await manifestOf(join(dir, 'manifest.json'), cold);
  const { kernelPath, kernelBytes, initrdPath, initrdBytes } = manifest.coldBoot;
  await download(`${KIDO_ASSETS}${kernelPath}`, join(dir, kernelPath), kernelBytes);
  await download(`${KIDO_ASSETS}${initrdPath}`, join(dir, initrdPath), initrdBytes);
  await pool(disk.presentChunks, 16, async (index) => {
    const path = disk.chunkPathTemplate.replace('{idx}', String(index));
    await download(`${KIDO_ASSETS}${path}`, join(dir, path));
  });
  await manifestOf(join(top, 'package.json'), {
    name: '@ai-ecoverse/kido-darwin',
    version: '26.5.0-r4',
    slicc: {
      kido: { assets: 'share/darwin', manifest: 'share/darwin/manifest.json', boot: 'cold' },
    },
  });
  return top;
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

export const GUEST_BIN = fileURLToPath(new URL('../../guest/bin/', import.meta.url));

export async function guestAgent() {
  const dir = join(cache, 'kido-guest-agent');
  await mkdir(join(dir, 'bin'), { recursive: true });
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(
    join(dir, 'bin', 'slicc-darwin-agent'),
    await readFile(join(GUEST_BIN, 'slicc-darwin-agent'))
  );
  await writeFile(join(dir, 'lib', 'GSS'), await readFile(join(GUEST_BIN, 'GSS')));
  await manifestOf(join(dir, 'package.json'), {
    name: '@ai-ecoverse/kido-guest-agent',
    version: '0.0.0-local',
    slicc: {
      darwin: {
        agent: 'bin/slicc-darwin-agent',
        frameworks: {
          GSS: { file: 'lib/GSS', path: '/System/Library/Frameworks/GSS.framework/Versions/A/GSS' },
        },
      },
    },
  });
  return dir;
}

export const TARBALLS = process.env.SLICC_KIDO_TARBALLS;

async function unpacked(prefix) {
  const name = (await readdir(TARBALLS)).find(
    (file) => file.startsWith(prefix) && file.endsWith('.tgz')
  );
  if (!name) throw new Error(`SLICC_KIDO_TARBALLS has no ${prefix}*.tgz`);
  const dir = join(cache, 'tarballs', name.replace(/\.tgz$/, ''));
  if (!(await have(join(dir, 'package', 'package.json')))) {
    await mkdir(dir, { recursive: true });
    await promisify(execFile)('tar', ['xzf', join(TARBALLS, name)], { cwd: dir });
  }
  return join(dir, 'package');
}

export async function assets() {
  const [kido, darwin, guest, curl] = await Promise.all(
    TARBALLS
      ? [
          unpacked('ai-ecoverse-wasm-kido-'),
          unpacked('ai-ecoverse-kido-darwin-'),
          unpacked('ai-ecoverse-kido-guest-agent-'),
          curlMacos(),
        ]
      : [wasmKido(), kidoDarwin(), guestAgent(), curlMacos()]
  );
  return { kido, darwin, guest, curl };
}
