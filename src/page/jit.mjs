export const SLOTS = [32768, 8192];
export const HOT = 256;
export const PER_POLL = 8;
export const MAX_FAILURES = 16;
const OFFSETS = 512;
const GONE = 64;
const ALL = 0xffffffffffffffffn;
const NEEDS = [
  'vm_jit_init',
  'vm_jit_poll_invalidations',
  'vm_jit_poll_compile_request',
  'vm_jit_register_compiled_page_entries',
  'vm_kirito_compile_page',
];
const HELPERS = [
  'jit_slow_load',
  'jit_slow_store',
  'jit_slow_load_v128',
  'jit_slow_store_v128',
  'jit_interp_one',
  'jit_dc_zva',
  'jit_tlb_refill',
];

function grown(table) {
  for (const size of SLOTS) {
    try {
      return { base: table.grow(size), size };
    } catch {}
  }
  throw new Error('the browser has no room for compiled code');
}

function sameHalf(page, va) {
  return (page.va ^ va) >> 55n === 0n;
}

export function createJit(wasm) {
  const missing = NEEDS.find((name) => typeof wasm[name] !== 'function');
  if (missing) throw new Error(`this kido has no ${missing}`);
  const { memory, __indirect_function_table: table } = wasm;
  const { base, size } = grown(table);
  const [request, gone, offsets] = [32, GONE * 8, OFFSETS * 4].map(
    (bytes) => wasm.wasm_alloc(bytes) >>> 0
  );
  const env = { memory, jit_table: table };
  for (const name of HELPERS) env[name] = wasm[name];
  const pages = new Map();
  const free = [];
  const info = { units: 0, failed: 0 };
  let next = base;

  const release = (slot) => {
    table.set(slot, null);
    free.push(slot);
  };
  const forget = (pa) => {
    pages.get(pa)?.slots.forEach(release);
    pages.delete(pa);
  };
  const slotFor = (run) => {
    const slot = next < base + size ? next++ : free.shift();
    table.set(slot, run);
    return slot;
  };
  const full = () => next === base + size && !free.length;

  const compile = (pa, va, offset) => {
    new Uint32Array(memory.buffer, offsets, 1)[0] = offset;
    const length = wasm.vm_kirito_compile_page(pa, va, offsets, 1, 0, 0) | 0;
    if (length <= 0) return;
    const code = new Uint8Array(memory.buffer, wasm.vm_kirito_out_ptr() >>> 0, length).slice();
    const count = Math.min(OFFSETS, wasm.vm_kirito_entries_len() >>> 0);
    const at = wasm.vm_kirito_entries_ptr() >>> 0;
    const entries = new Uint32Array(memory.buffer, at, count).slice();
    const hash = wasm.vm_kirito_page_hash();
    const { run } = new WebAssembly.Instance(new WebAssembly.Module(code), { env }).exports;
    const slot = slotFor(run);
    new Uint32Array(memory.buffer, offsets, count).set(entries);
    const list = count ? offsets : 0;
    if (wasm.vm_jit_register_compiled_page_entries(pa, va, slot, list, count, hash) !== 0) {
      release(slot);
      return;
    }
    if (pages.has(pa) && !sameHalf(pages.get(pa), va)) forget(pa);
    const page = pages.get(pa) ?? { va, offsets: new Set(), slots: [] };
    pages.set(pa, page);
    for (const entry of [offset, ...entries]) page.offsets.add(entry);
    page.slots.push(slot);
    info.units++;
  };

  const drop = () => {
    const count = wasm.vm_jit_poll_invalidations(gone, GONE) | 0;
    if (count <= 0) return;
    for (const pa of [...new BigUint64Array(memory.buffer, gone, count)]) {
      if (pa === ALL) for (const each of [...pages.keys()]) forget(each);
      else forget(pa);
    }
  };

  const wanted = () => {
    const [pa, va, ram, length] = [0, 8, 16, 20].map((at) => request + at);
    if ((wasm.vm_jit_poll_compile_request(pa, va, ram, length) | 0) <= 0) return null;
    const view = new DataView(memory.buffer, request, 24);
    return {
      pa: view.getBigUint64(0, true),
      va: view.getBigUint64(8, true),
      real: view.getUint32(16, true) !== 0 && view.getUint32(20, true) !== 0,
    };
  };

  return {
    info,
    start() {
      if (wasm.vm_jit_init(base, size, HOT) !== 0) throw new Error('kido refused its compiler');
    },
    poll() {
      drop();
      for (let i = 0; i < PER_POLL && info.failed < MAX_FAILURES && !full(); i++) {
        const unit = wanted();
        if (!unit) return;
        const offset = Number(unit.va & 0xffcn);
        const page = pages.get(unit.pa);
        const known = page && sameHalf(page, unit.va) && page.offsets.has(offset);
        if (!unit.real || known) continue;
        try {
          compile(unit.pa, unit.va, offset);
        } catch {
          info.failed++;
        }
      }
    },
  };
}
