import { apiFetch } from './transport.ts';
import { CloudApiError, readCloudErrorPayload } from './cloud.ts';

export interface CloudUploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface CloudUploadDirectInput {
  projectId: string;
  file: Blob;
  rel: string;
  mimeType?: string;
  label?: string;
  onProgress?: (progress: CloudUploadProgress) => void;
  signal?: AbortSignal;
}

export interface CloudUploadDirectResult {
  uploadId: string;
  objectKey: string;
  versionId: string;
  sizeBytes: number;
  asset: Record<string, unknown>;
}

interface PresignPayload {
  uploadId?: string;
  objectKey?: string;
  putUrl?: string;
  expiresSec?: number;
  upload?: {
    uploadId?: string;
    objectKey?: string;
    putUrl?: string;
    expiresSec?: number;
  };
}

interface CommitPayload {
  asset?: Record<string, unknown>;
  versionId?: string;
  sizeBytes?: number;
}

export class CloudUploadError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'CloudUploadError';
    this.code = code;
    this.status = status;
  }
}

function makeAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('Upload aborted', 'AbortError');
  }
  const err = new Error('Upload aborted');
  err.name = 'AbortError';
  return err;
}

function assertSafePutUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudUploadError('INVALID_PUT_URL', 'Presigned upload URL is invalid');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CloudUploadError(
      'INVALID_PUT_URL',
      `Disallowed presigned upload URL protocol: ${parsed.protocol}`,
    );
  }
  return parsed.href;
}

function computePercent(loaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

function putPresignedObject(options: {
  putUrl: string;
  file: Blob;
  mimeType: string;
  onProgress?: (progress: CloudUploadProgress) => void;
  signal?: AbortSignal;
}): Promise<{ etag?: string }> {
  const safeUrl = assertSafePutUrl(options.putUrl);
  if (options.signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  if (typeof XMLHttpRequest !== 'function') {
    return Promise.reject(new CloudUploadError('XHR_UNAVAILABLE', 'XMLHttpRequest is unavailable in this environment'));
  }

  return new Promise<{ etag?: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      options.signal?.removeEventListener('abort', handleAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleAbort = () => {
      xhr.abort();
      fail(makeAbortError());
    };

    options.signal?.addEventListener('abort', handleAbort, { once: true });

    xhr.open('PUT', safeUrl, true);
    if (options.mimeType) {
      xhr.setRequestHeader('Content-Type', options.mimeType);
    }

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (!options.onProgress) return;
        const total = event.lengthComputable && event.total > 0 ? event.total : options.file.size;
        const loaded = Math.max(0, event.loaded);
        options.onProgress({
          loaded,
          total,
          percent: computePercent(loaded, total),
        });
      };
    }

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        const rawEtag = typeof xhr.getResponseHeader === 'function'
          ? xhr.getResponseHeader('ETag') ?? xhr.getResponseHeader('etag')
          : null;
        resolve(rawEtag ? { etag: rawEtag } : {});
        return;
      }
      reject(new CloudUploadError(
        'UPLOAD_PUT_FAILED',
        `Direct object upload failed: HTTP ${xhr.status}`,
        xhr.status,
      ));
    };

    xhr.onerror = () => {
      fail(new CloudUploadError('UPLOAD_NETWORK_ERROR', 'Direct object upload failed due to a network error'));
    };

    xhr.ontimeout = () => {
      fail(new CloudUploadError('UPLOAD_TIMEOUT', 'Direct object upload timed out'));
    };

    xhr.onabort = () => {
      fail(makeAbortError());
    };

    xhr.send(options.file);
  });
}

/**
 * Three-step direct cloud asset upload:
 * 1. POST /cloud/projects/:id/assets/presign (via apiFetch)
 * 2. Direct PUT to presigned S3 URL via XMLHttpRequest for byte-level progress
 * 3. POST /cloud/projects/:id/assets/commit (via apiFetch)
 */
export async function uploadAssetDirectCloud(
  input: CloudUploadDirectInput,
): Promise<CloudUploadDirectResult> {
  if (input.signal?.aborted) throw makeAbortError();
  const mimeType = (input.mimeType ?? input.file.type ?? '').trim();
  const encodedProjectId = encodeURIComponent(input.projectId);

  const presignRes = await apiFetch(`/cloud/projects/${encodedProjectId}/assets/presign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: input.signal,
    body: JSON.stringify({
      rel: input.rel,
      mimeType,
      sizeBytes: input.file.size,
      ...(input.label ? { label: input.label } : {}),
    }),
  });
  if (!presignRes.ok) {
    const err = await readCloudErrorPayload(presignRes, `Presign request failed: ${presignRes.status}`);
    throw new CloudUploadError(err.code ?? 'PRESIGN_FAILED', err.message, presignRes.status);
  }

  const presignJson = (await presignRes.json()) as PresignPayload;
  const presign = presignJson.upload ?? presignJson;
  if (!presign.uploadId || !presign.objectKey || !presign.putUrl) {
    throw new CloudUploadError('INVALID_PRESIGN_RESPONSE', 'Server returned an incomplete presign response');
  }

  const putResult = await putPresignedObject({
    putUrl: presign.putUrl,
    file: input.file,
    mimeType,
    onProgress: input.onProgress,
    signal: input.signal,
  });

  if (input.signal?.aborted) throw makeAbortError();

  const commitRes = await apiFetch(`/cloud/projects/${encodedProjectId}/assets/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: input.signal,
    body: JSON.stringify({
      uploadId: presign.uploadId,
      ...(putResult.etag ? { etag: putResult.etag } : {}),
    }),
  });
  if (!commitRes.ok) {
    const err = await readCloudErrorPayload(commitRes, `Commit request failed: ${commitRes.status}`);
    throw new CloudUploadError(err.code ?? 'COMMIT_FAILED', err.message, commitRes.status);
  }

  const commitJson = (await commitRes.json()) as CommitPayload;
  const asset = commitJson.asset ?? {};
  const versionId = commitJson.versionId
    ?? (typeof asset.versionId === 'string' ? asset.versionId : undefined)
    ?? (typeof asset.uploadId === 'string' ? asset.uploadId : undefined)
    ?? presign.uploadId;
  const sizeBytes = typeof commitJson.sizeBytes === 'number'
    ? commitJson.sizeBytes
    : typeof asset.sizeBytes === 'number'
      ? asset.sizeBytes
      : input.file.size;

  input.onProgress?.({
    loaded: input.file.size,
    total: input.file.size,
    percent: 100,
  });

  return {
    uploadId: presign.uploadId,
    objectKey: presign.objectKey,
    versionId,
    sizeBytes,
    asset,
  };
}

export { CloudApiError };
