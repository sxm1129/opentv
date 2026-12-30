export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `Request body exceeds ${maxBytes} byte limit`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export async function readTextWithByteLimit(req: Request, maxBytes: number): Promise<string> {
  const rawLength = req.headers.get('content-length')?.trim();
  if (rawLength && /^\d+$/.test(rawLength) && Number(rawLength) > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  if (!req.body) {
    return '';
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        // fail-open: body already exceeded limit; ignore stream cancel teardown errors
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}
