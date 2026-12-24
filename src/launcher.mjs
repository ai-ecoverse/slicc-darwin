import { explain, requirements } from '@ai-ecoverse/slicc-runtime/explain';
import { runLauncher, stamps } from '@ai-ecoverse/slicc-runtime/launcher';

export const FACADE = 'darwin';
export const PORT = 7403;
export const LABEL = 'macOS';
export const USAGE = 'usage: darwin <program> [args...]';

export function check({ asked, path, info }) {
  if (!path || !info) return null;
  if (info.os !== 'macOS') return `${asked.file}: not a macOS program`;
  if (!requirements(info).cannot) return null;
  return { message: explain({ argv0: asked.argv0, info }) };
}

export async function hello({ ctx, path }) {
  return path ? { stamps: await stamps(ctx, path, ctx.cwd, { count: 0 }) } : {};
}

export default function main(ctx) {
  return runLauncher(ctx, {
    facade: FACADE,
    port: PORT,
    label: LABEL,
    usage: USAGE,
    tty: false,
    check,
    hello,
  });
}
