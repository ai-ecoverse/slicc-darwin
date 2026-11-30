import { frame, reader, text } from '@ai-ecoverse/slicc-runtime/protocol';

export { frame, reader, text };
export const AGENT = {
  HELLO: 1,
  STDIN: 2,
  EOF: 3,
  SIGNAL: 5,
  STARTED: 16,
  STDOUT: 17,
  STDERR: 18,
  EXITED: 19,
  FAILED: 20,
  FILE_BEGIN: 32,
  FILE_DATA: 33,
  FILE_END: 34,
  FILED: 35,
  FILE_ACK: 36,
  READY: 48,
};
export const DARWIN_SIGNALS = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
  SIGUSR1: 30,
  SIGUSR2: 31,
};
export const LINUX_SIGNALS = {
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  8: 8,
  9: 9,
  10: 7,
  11: 11,
  12: 31,
  13: 13,
  14: 14,
  15: 15,
  30: 10,
  31: 12,
};
export const GUEST_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
export const KEPT_ENV = ['TERM', 'LANG', 'LC_ALL', 'TZ', 'USER', 'LOGNAME', 'NO_COLOR', 'COLUMNS'];
export const CHUNK = 32768;
export const FILE_WINDOW = 65536;
const encoder = new TextEncoder();

export const nul = (parts) => encoder.encode(parts.map((part) => `${part}\0`).join(''));

export function helloPayload({ cwd, file, argv, env }) {
  const pairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  return nul([cwd, file, String(argv.length), ...argv, String(pairs.length), ...pairs]);
}

export function guestEnv(env = {}) {
  const out = { PATH: GUEST_PATH, HOME: '/var/root', TMPDIR: '/tmp/', SLICC_DARWIN: '1' };
  for (const name of KEPT_ENV) if (typeof env[name] === 'string') out[name] = env[name];
  return out;
}

export function exitOf(said) {
  const [kind, number] = String(said).split(' ');
  const n = Number(number);
  if (kind === 'signal' && Number.isInteger(n)) return { signal: LINUX_SIGNALS[n] ?? n };
  return { code: kind === 'code' && Number.isInteger(n) ? n : 255 };
}

export function darwinSignal(name) {
  return DARWIN_SIGNALS[name] ?? DARWIN_SIGNALS.SIGTERM;
}

export function sendFile(link, path, bytes, mode) {
  let sent = 0;
  let acked = 0;
  let ended = false;
  const more = () => {
    while (sent < bytes.byteLength && sent - acked < FILE_WINDOW) {
      const chunk = bytes.slice(sent, sent + CHUNK);
      sent += chunk.byteLength;
      link.send(AGENT.FILE_DATA, chunk);
    }
    if (!ended && acked >= bytes.byteLength) {
      ended = true;
      link.send(AGENT.FILE_END);
    }
  };
  link.send(AGENT.FILE_BEGIN, nul([path, mode.toString(8)]));
  more();
  return (n) => {
    acked += n;
    more();
  };
}
