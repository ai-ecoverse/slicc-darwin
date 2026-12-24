export const WARM_DIR = 'var/cache/slicc-darwin';
export const WARM_FILE = 'warm.kwsn';
export const WARM_META = 'warm.json';

async function warmDir(root, create = false) {
  let dir = root;
  for (const name of WARM_DIR.split('/')) dir = await dir.getDirectoryHandle(name, { create });
  return dir;
}

export async function closeWarm(root, kernel) {
  await warmDir(root, true);
  const done = await (await kernel()).run(['chmod', '700', `/${WARM_DIR}`]);
  if (done.status !== 0) throw new Error(`chmod: ${done.stderr.trim()}`);
}

export async function readWarm(root, key) {
  try {
    const dir = await warmDir(root);
    const meta = JSON.parse(await (await (await dir.getFileHandle(WARM_META)).getFile()).text());
    if (meta.key !== key) return null;
    const file = await (await dir.getFileHandle(WARM_FILE)).getFile();
    if (meta.bytes !== file.size) return null;
    return { meta, bytes: await file.arrayBuffer() };
  } catch {
    return null;
  }
}

async function writeFileTo(dir, name, data) {
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

export async function writeWarm(root, meta, bytes) {
  const dir = await warmDir(root, true);
  await dir.removeEntry(WARM_META).catch(() => {});
  await writeFileTo(dir, WARM_FILE, bytes);
  await writeFileTo(dir, WARM_META, JSON.stringify({ ...meta, bytes: bytes.byteLength }));
}

export async function dropWarm(root) {
  const dir = await warmDir(root).catch(() => null);
  if (!dir) return;
  await dir.removeEntry(WARM_META).catch(() => {});
  await dir.removeEntry(WARM_FILE).catch(() => {});
}
