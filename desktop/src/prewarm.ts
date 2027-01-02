import { open, readFile } from 'node:fs/promises';
import path from 'node:path';

export function isFuseMount(target: string, mounts: string) {
  let longest = 0;
  let fuse = false;
  for (const row of mounts.split('\n')) {
    const [, raw, type] = row.split(/\s+/);
    if (!raw || !type) continue;
    const dir = raw.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    if (dir.length >= longest && (dir === '/' || target === dir || target.startsWith(dir + '/'))) {
      longest = dir.length;
      fuse = /^fuse(\.|$)/.test(type);
    }
  }
  return fuse;
}

// Pre-read only the static import graph, leaving lazy chunks cold.
export async function prewarmAppImage(root: string) {
  if (process.platform !== 'linux' || !process.env.APPIMAGE) return;
  try {
    if (!isFuseMount(root, await readFile('/proc/self/mounts', 'utf8'))) return;
    const files: string[] = JSON.parse(await readFile(path.join(root, 'startup-files.json'), 'utf8'));
    const worker = async () => {
      const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
      for (let file; (file = files.shift());) {
        if (!/^(server|chunks)\/[\w-]+\.mjs$/.test(file)) continue;
        const handle = await open(path.join(root, file), 'r');
        try {
          while ((await handle.read(buffer)).bytesRead) { /* populate page cache */ }
        } finally {
          await handle.close();
        }
      }
    };
    await Promise.all([worker(), worker()]);
  } catch { /* fail-open: a missing manifest or inaccessible mount must never prevent launch. */ }
}
