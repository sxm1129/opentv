import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const HOME_PREFIX_RE = /^~(?:[\\/]|$)/;

function isInsideRoot(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  const sep = normalizedRoot.endsWith(path.sep) ? '' : path.sep;
  if (process.platform === 'win32') {
    const t = normalizedTarget.toLowerCase();
    const r = normalizedRoot.toLowerCase();
    return t === r || t.startsWith(r + sep);
  }
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep);
}

function isStrictlyInsideRoot(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  const sep = normalizedRoot.endsWith(path.sep) ? '' : path.sep;
  if (process.platform === 'win32') {
    return normalizedTarget.toLowerCase().startsWith(normalizedRoot.toLowerCase() + sep);
  }
  return normalizedTarget.startsWith(normalizedRoot + sep);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

interface ResolvedRoot {
  resolvedRoot: string;
  realRoot: string;
}

async function resolveAllowedRoots(allowedRoots: readonly string[]): Promise<ResolvedRoot[]> {
  const roots: ResolvedRoot[] = [];
  for (const rawRoot of allowedRoots) {
    if (!rawRoot || !rawRoot.trim()) continue;
    const resolvedRoot = path.resolve(rawRoot);
    try {
      const realRoot = await realpath(resolvedRoot);
      roots.push({ resolvedRoot, realRoot });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw error;
    }
  }
  if (!roots.length) {
    throw new Error('No accessible export root directory available.');
  }
  return roots;
}

function matchAllowedRoot(candidate: string, roots: readonly ResolvedRoot[]) {
  for (const root of roots) {
    if (isStrictlyInsideRoot(candidate, root.resolvedRoot)) {
      return { rootPrefix: root.resolvedRoot, realRoot: root.realRoot };
    }
    if (isStrictlyInsideRoot(candidate, root.realRoot)) {
      return { rootPrefix: root.realRoot, realRoot: root.realRoot };
    }
  }
  return null;
}

function validateRelativeSegments(rel: string): string[] {
  const segments = rel.split(path.sep);
  if (!segments.length || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('Invalid export outputPath.');
  }
  if (segments.some((seg) => seg.startsWith('.'))) {
    throw new Error('Export outputPath cannot target hidden files or directories.');
  }
  const base = segments[segments.length - 1];
  if (!base.toLowerCase().endsWith('.zip')) {
    throw new Error('Export outputPath must end with .zip.');
  }
  return segments;
}

/**
 * Resolve and validate a project archive export target path.
 * - Defaults to `path.join(defaultDir, filename)` when `outputPath` is omitted or blank.
 * - Rejects control chars, home shortcuts, traversal segments, hidden segments, non-`.zip` extensions,
 *   paths outside `allowedRoots`, live or dangling symlinks at the target or any existing parent
 *   within the matched root, and pre-existing targets (never overwrites).
 */
export async function resolveSafeExportTargetPath(
  outputPath: unknown,
  allowedRoots: readonly string[],
  defaultDir: string,
  filename: string,
): Promise<string> {
  const roots = await resolveAllowedRoots(allowedRoots);
  if (!defaultDir || !defaultDir.trim() || CONTROL_CHARS_RE.test(defaultDir)) {
    throw new Error('Invalid export default directory.');
  }
  const isOmitted =
    outputPath === undefined ||
    outputPath === null ||
    (typeof outputPath === 'string' && !outputPath.trim());

  let candidate: string;
  if (isOmitted) {
    if (
      !filename ||
      CONTROL_CHARS_RE.test(filename) ||
      filename.includes('/') ||
      filename.includes('\\')
    ) {
      throw new Error('Invalid export filename.');
    }
    candidate = path.resolve(defaultDir, filename);
  } else {
    if (typeof outputPath !== 'string') {
      throw new Error('Export outputPath must be a string.');
    }
    if (CONTROL_CHARS_RE.test(outputPath)) {
      throw new Error('Export outputPath contains invalid control characters.');
    }
    const trimmed = outputPath.trim();
    if (HOME_PREFIX_RE.test(trimmed)) {
      throw new Error('Export outputPath cannot use home-directory shortcuts.');
    }
    if (trimmed.split(/[\\/]/).includes('..')) {
      throw new Error('Export outputPath cannot contain path traversal segments.');
    }
    candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(defaultDir, trimmed);
  }

  const matched = matchAllowedRoot(candidate, roots);
  if (!matched) {
    throw new Error('Export outputPath must be inside an allowed project directory.');
  }
  const rel = path.relative(matched.rootPrefix, candidate);
  const segments = validateRelativeSegments(rel);

  let current = matched.realRoot;
  let lastExistingParent = matched.realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error('Export outputPath cannot use symbolic links.');
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new Error('Export outputPath parent is not a directory.');
      }
      lastExistingParent = current;
    } else {
      const existsError = new Error('Export target already exists.') as NodeJS.ErrnoException;
      existsError.code = 'EEXIST';
      throw existsError;
    }
  }

  const realParent = await realpath(lastExistingParent);
  if (!isInsideRoot(realParent, matched.realRoot)) {
    throw new Error('Export outputPath escapes the allowed project directory.');
  }
  return path.join(matched.rootPrefix, rel);
}
