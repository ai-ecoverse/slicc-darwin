import { AGENT, frame, reader } from './agent.mjs';

export const HOST = '10.0.2.2';
export const DOMAIN = '.slicc-darwin.invalid';
export const BOOTSTRAP = { host: `boot${DOMAIN}`, port: 1 };
export const AGENT_PORT = 2;

export function agentName(token) {
  return `agent-${token}${DOMAIN}`;
}

export function newToken(random = (bytes) => crypto.getRandomValues(bytes)) {
  return [...random(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
export const REFUSED = 0x42;

export function agentLink(worker, id) {
  const parse = reader();
  const link = { id, onframe: null, onclose: null, closed: false, pid: null };
  link.ready = new Promise((resolve) => {
    link.onframe = ({ type, payload }) => {
      if (type !== AGENT.READY) return;
      link.pid = Number(new TextDecoder().decode(payload)) || null;
      resolve(link);
    };
  });
  link.send = (type, payload) => {
    if (link.closed) return;
    const data = frame(type, payload);
    worker.postMessage({ type: 'net-data', id, data }, [data.buffer]);
  };
  link.end = () => {
    if (link.closed) return;
    link.closed = true;
    worker.postMessage({ type: 'net-end', id });
  };
  link.data = (bytes) => {
    let messages;
    try {
      messages = parse(bytes);
    } catch {
      link.end();
      link.gone();
      return;
    }
    for (const message of messages) link.onframe?.(message);
  };
  link.gone = () => {
    link.closed = true;
    link.onclose?.();
  };
  return link;
}

export function proxied(worker, dial, { id, host, port }, log, forget = () => {}) {
  const pending = [];
  let far = null;
  let writer = null;
  let input = null;
  let closed = false;
  const post = (data) => worker.postMessage({ type: 'net-data', id, data }, [data.buffer]);
  const opened = (async () => {
    try {
      far = await dial(host, port);
    } catch (error) {
      log(`${host}:${port}: ${error?.message ?? error}`);
      forget();
      if (!closed) worker.postMessage({ type: 'net-refuse', id, reason: REFUSED });
      return;
    }
    if (closed) return far.close?.();
    writer = far.writable.getWriter();
    for (const bytes of pending.splice(0)) await writer.write(bytes).catch(() => {});
    input = far.readable.getReader();
    for (;;) {
      const { done, value } = await input.read().catch(() => ({ done: true }));
      if (done || closed) break;
      post(value.slice());
    }
    if (!closed) worker.postMessage({ type: 'net-end', id });
  })();
  return {
    data(bytes) {
      if (writer) void writer.write(bytes).catch(() => {});
      else pending.push(bytes);
    },
    gone() {
      if (closed) return;
      closed = true;
      if (!far) return;
      void input?.cancel().catch(() => {});
      far.close?.();
    },
    opened,
  };
}

export function wireNet(worker, { dial, log = () => {}, connects = [], refused = [] }) {
  const links = new Map();
  const idle = [];
  const waiting = [];
  let agentBytes = null;
  let agentHost = null;
  const offer = (link) => {
    const next = waiting.shift();
    if (next) next(link);
    else idle.push(link);
  };
  const post = (message, transfer) => worker.postMessage(message, transfer);
  const opened = ({ id, host, port }) => {
    connects.push(`${host}:${port}`);
    if (host === BOOTSTRAP.host && port === BOOTSTRAP.port && agentBytes) {
      const data = agentBytes.slice();
      post({ type: 'net-data', id, data }, [data.buffer]);
      post({ type: 'net-end', id });
    } else if (agentHost && host === agentHost && port === AGENT_PORT) {
      const link = agentLink(worker, id);
      links.set(id, link);
      void link.ready.then((ready) => {
        if (!ready.closed) offer(ready);
      });
    } else if (host === HOST || host.endsWith(DOMAIN)) {
      refused.push(`${host}:${port}`);
      post({ type: 'net-refuse', id });
    } else
      links.set(
        id,
        proxied(worker, dial, { id, host, port }, log, () => links.delete(id))
      );
  };
  const handle = (data) => {
    if (data?.type === 'net-open') opened(data);
    else if (data?.type === 'net-data') links.get(data.id)?.data(new Uint8Array(data.data));
    else if (data?.type === 'net-close') {
      const link = links.get(data.id);
      links.delete(data.id);
      const spare = idle.indexOf(link);
      if (spare >= 0) idle.splice(spare, 1);
      link?.gone();
    }
  };
  return {
    handle,
    serve(bytes) {
      agentBytes = bytes;
    },
    enroll(token) {
      agentHost = agentName(token);
      return agentHost;
    },
    take: () =>
      idle.length ? Promise.resolve(idle.shift()) : new Promise((resolve) => waiting.push(resolve)),
    put: (link) => idle.unshift(link),
    closeAll() {
      idle.length = 0;
      for (const link of links.values()) link.gone();
      links.clear();
    },
  };
}
