const encoder = new TextEncoder();
const ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]|\u0000/g;

export function plain(said) {
  return said.replace(ESCAPES, '');
}

export function consoleHub(worker) {
  const listeners = new Set();
  worker.addEventListener('message', ({ data }) => {
    if (data?.type !== 'console') return;
    for (const listener of listeners) listener(data.data);
  });
  return {
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    write(data) {
      const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
      if (bytes.byteLength) worker.postMessage({ type: 'input', data: bytes }, [bytes.buffer]);
    },
  };
}

export function marked(said, id) {
  const begin = said.indexOf(`KIDO${id}BEGIN`);
  if (begin < 0) return null;
  const start = said.indexOf('\n', begin);
  if (start < 0) return null;
  const end = new RegExp(`KIDO${id}END(\\d+)`).exec(said.slice(start));
  if (!end) return null;
  const body = said.slice(start + 1, start + end.index);
  return { stdout: body.replaceAll('\r\n', '\n'), exitCode: Number(end[1]) };
}

export function prompted(hub, prompt, ms) {
  const decoder = new TextDecoder();
  const started = performance.now();
  let seen = '';
  let settle;
  const done = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  const stop = hub.listen((bytes) => {
    seen = (seen + decoder.decode(bytes, { stream: true })).slice(-4096);
    if (!plain(seen).endsWith(prompt)) return;
    cancel();
    settle.resolve({ ms: performance.now() - started });
  });
  const timer = setTimeout(() => {
    stop();
    settle.reject(
      new Error(`no ${JSON.stringify(prompt)} prompt in ${ms} ms; saw ${seen.slice(-400)}`)
    );
  }, ms);
  const cancel = () => {
    clearTimeout(timer);
    stop();
  };
  return { done, cancel };
}

export function shell(hub, { timeout = 120000 } = {}) {
  let chain = Promise.resolve();
  let seq = 0;
  const once = (command, ms) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const decoder = new TextDecoder();
      let seen = '';
      const timer = setTimeout(() => {
        stop();
        reject(new Error(`${command} gave no end marker in ${ms} ms; saw ${seen.slice(-400)}`));
      }, ms);
      const stop = hub.listen((bytes) => {
        seen += decoder.decode(bytes, { stream: true });
        const found = marked(seen, id);
        if (!found) return;
        clearTimeout(timer);
        stop();
        resolve(found);
      });
      hub.write(`echo KIDO${id}''BEGIN; ${command}; echo KIDO${id}''END$?\r`);
    });
  return (command, { timeout: ms = timeout } = {}) => {
    const run = chain.then(() => once(command, ms));
    chain = run.catch(() => {});
    return run;
  };
}
