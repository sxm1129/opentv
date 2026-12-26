import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export async function safeReadProjectFileContent(
  projectDirRaw: string,
  relativePath: string,
  maxBytes = 200_000,
): Promise<{ path: string; content: string; size: number; truncated: boolean }> {
  const projectDir = path.resolve(projectDirRaw);
  const resolved = path.resolve(projectDir, relativePath);
  if (resolved !== projectDir && !resolved.startsWith(`${projectDir}${path.sep}`)) {
    throw new Error('Access denied: path escapes project directory');
  }
  const lInfo = await lstat(resolved);
  if (lInfo.isSymbolicLink()) {
    throw new Error('Access denied: symbolic links are not permitted');
  }
  const realProjectDir = await realpath(projectDir);
  const realResolved = await realpath(resolved);
  if (realResolved !== realProjectDir && !realResolved.startsWith(`${realProjectDir}${path.sep}`)) {
    throw new Error('Access denied: path escapes project directory');
  }
  const info = await stat(realResolved);
  if (!info.isFile()) {
    throw new Error('Not a file');
  }
  const readCap = Math.min(info.size, maxBytes + 1);
  let raw = '';
  let truncated = info.size > maxBytes;
  if (readCap > 0) {
    const fh = await open(realResolved, 'r');
    try {
      const buf = Buffer.allocUnsafe(readCap);
      let offset = 0;
      while (offset < readCap) {
        const { bytesRead } = await fh.read(buf, offset, readCap - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) truncated = true;
      raw = buf.subarray(0, Math.min(offset, maxBytes)).toString('utf8');
    } finally {
      await fh.close();
    }
  }
  return {
    path: path.relative(realProjectDir, realResolved).replace(/\\/g, '/'),
    content: truncated ? `${raw}\n... (file truncated)` : raw,
    size: info.size,
    truncated,
  };
}
