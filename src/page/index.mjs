import { activateRuntime, installed } from '@ai-ecoverse/slicc-runtime/page';
import { createBox } from './box.mjs';

export const PACKAGE = '@ai-ecoverse/slicc-darwin';
export const KIDO = '@ai-ecoverse/wasm-kido';
export const DARWIN = '@ai-ecoverse/kido-darwin';
export const GUEST = '@ai-ecoverse/kido-guest-agent';
export const LABEL = 'macOS';
export const FACADE = 'darwin';

export async function manifestOf(host, pkg, fetcher = (url) => fetch(url)) {
  const url = host.files(pkg, 'package.json');
  const response = await fetcher(url).catch(() => null);
  if (!response?.ok)
    throw new Error(
      `${pkg} isn't installed. Reinstall ${LABEL}: Install / Update → Optional packages → ${LABEL}, or: pnpm add -g ${PACKAGE}`
    );
  return response.json();
}

export function identity(...manifests) {
  return manifests
    .map(({ name, version, slicc }) => {
      const commit = slicc?.kido?.commit;
      return `${name}@${version}${commit ? `+${commit}` : ''}`;
    })
    .join(' ');
}

export function guestFiles(host, manifest) {
  const darwin = manifest.slicc?.darwin;
  if (typeof darwin?.agent !== 'string')
    throw new Error(`${GUEST} ${manifest.version} names no guest agent (slicc.darwin.agent)`);
  return {
    agent: host.files(GUEST, darwin.agent).href,
    frameworks: Object.values(darwin.frameworks ?? {}).map(({ file, path }) => ({
      url: host.files(GUEST, file).href,
      path,
    })),
  };
}

export function engineFiles(host, kido, darwin) {
  const assets = darwin.slicc?.kido?.assets;
  return {
    wasm: host.files(KIDO, kido.slicc?.kido?.wasm ?? 'kido_wasm_entry.wasm').href,
    assets: host.files(DARWIN, assets ? `${assets.replace(/\/+$/, '')}/` : '').href,
  };
}

export async function resolved(host, fetcher) {
  const [kido, darwin, guest] = await Promise.all(
    [KIDO, DARWIN, GUEST].map((pkg) => manifestOf(host, pkg, fetcher))
  );
  return {
    ...engineFiles(host, kido, darwin),
    ...guestFiles(host, guest),
    identity: identity(kido, darwin, guest),
  };
}

export function boxOptions(host, fetcher = (url) => fetch(url)) {
  return {
    kernel: () => host.kernel(),
    root: host.root,
    dial: (to, port) => host.network.dial(to, port),
    resolve: () => resolved(host, fetcher),
    installed: () => installed(host),
    fetch: fetcher,
    log: (line) => host.log(`darwin: ${line}`),
  };
}

export async function activate(host, { create = createBox } = {}) {
  const box = create(boxOptions(host));
  const active = await activateRuntime(host, {
    facade: FACADE,
    run: (request) => box.run(request),
    stop: () => box.stop(),
  });
  return Object.assign(active, { info: box.info, box });
}
