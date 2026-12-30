const BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/;

export function parseByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | null {
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) return null;
  const match = BYTE_RANGE_RE.exec(rangeHeader.trim());
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;

  if (!startRaw) {
    const suffixLen = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return null;
    return { start: Math.max(0, fileSize - suffixLen), end: fileSize - 1 };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) return null;

  if (!endRaw) {
    return { start, end: fileSize - 1 };
  }

  const end = Number.parseInt(endRaw, 10);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end: Math.min(end, fileSize - 1) };
}

export function redactUnhandledErrorMessage(raw: string): string {
  return raw
    .replace(/(?:^|(?<=[\s'"(=,:]))\/(?:Users|home|private|var|tmp)\/[^\s'"`),;]+/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s'"`),;]+/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])Bearer\s+[^\s'"`),;]+/gi, 'Bearer [redacted]')
    .replace(/(?<![A-Za-z0-9_])sk-[A-Za-z0-9._-]{4,}/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])eyJ[A-Za-z0-9._-]{4,}/g, '[redacted]');
}
