import RiCloseLine from 'open-design-ui/icons/close-line';
import RiLoader4Line from 'open-design-ui/icons/loader-4-line';
import { IconButton } from 'open-design-ui/icon-button';
import { isCloudDomMarker } from '../../api/transport';
import { getCloudStudioCopy } from '../../i18n/cloud-studio';
import type { Locale } from '../../i18n/locale';

const DIRECT_UPLOAD_ALLOWED_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'model/gltf-binary',
  'model/gltf+json',
]);

const FALLBACK_ERROR_CODES: ReadonlySet<string> = new Set([
  'DISALLOWED_MIME_TYPE',
  'XHR_UNAVAILABLE',
]);

export interface CloudUploadProgressState {
  fileName: string;
  loaded: number;
  total: number;
  percent: number;
  active: boolean;
}

export function isDirectUploadCandidate(file: File): boolean {
  const mime = (file.type || '').split(';', 1)[0].trim().toLowerCase();
  return file.size > 0 && DIRECT_UPLOAD_ALLOWED_MIMES.has(mime);
}

export function buildDirectUploadRel(file: File, stamp = Date.now()): string {
  const rawBase = file.name.trim().replace(/^.*[\\/]/, '');
  const safeBase = rawBase.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 96) || 'asset.bin';
  return `assets/uploads/${stamp}-${safeBase}`;
}

export function formatUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function uploadAssetBatch(options: {
  projectId: string;
  files: File[];
  fallbackUpload: (projectId: string, file: File) => Promise<unknown>;
  refreshProjectAssets: (projectId: string) => Promise<unknown>;
  onProgress: (state: CloudUploadProgressState | null) => void;
  signal: AbortSignal;
}): Promise<{ usedDirect: boolean; aborted: boolean }> {
  let usedDirect = false;
  for (const file of options.files) {
    if (options.signal.aborted) return { usedDirect, aborted: true };
    if (isCloudDomMarker() && isDirectUploadCandidate(file)) {
      const { uploadAssetDirectCloud, CloudUploadError } = await import('../../api/cloud-upload');
      options.onProgress({ fileName: file.name, loaded: 0, total: file.size, percent: 0, active: true });
      try {
        await uploadAssetDirectCloud({
          projectId: options.projectId,
          file,
          rel: buildDirectUploadRel(file),
          mimeType: file.type,
          label: file.name,
          signal: options.signal,
          onProgress: (p) => {
            options.onProgress({
              fileName: file.name,
              loaded: p.loaded,
              total: p.total,
              percent: p.percent,
              active: true,
            });
          },
        });
        usedDirect = true;
        continue;
      } catch (err) {
        if ((err as { name?: unknown } | null)?.name === 'AbortError' || options.signal.aborted) {
          return { usedDirect, aborted: true };
        }
        const code = err instanceof CloudUploadError ? err.code : '';
        if (!FALLBACK_ERROR_CODES.has(code)) throw err;
      }
    }
    options.onProgress({ fileName: file.name, loaded: 0, total: file.size, percent: 0, active: false });
    await options.fallbackUpload(options.projectId, file);
  }
  if (usedDirect) {
    await options.refreshProjectAssets(options.projectId);
  }
  return { usedDirect, aborted: false };
}

export function CloudUploadProgressBar({
  locale,
  state,
  onCancel,
}: {
  locale: Locale;
  state: CloudUploadProgressState | null;
  onCancel: () => void;
}) {
  const copy = getCloudStudioCopy(locale);
  const label = state?.active ? copy.upload.uploading : copy.upload.committing;
  const percent = state ? Math.max(0, Math.min(100, state.percent)) : 0;
  return (
    <div
      className="otv-asset-skeleton"
      data-testid="cloud-upload-progress"
      aria-label={label}
      style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-6)', padding: 'var(--od-space-10)' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--od-space-6)' }}>
        <RiLoader4Line size={16} className="otv-spin" aria-hidden="true" />
        <span className="otv-asset-skeleton-label otv-subtle" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {state?.fileName || label}
        </span>
        {state?.active && (
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={copy.pats.revokeCancelBtn}
            data-testid="cloud-upload-cancel-btn"
            icon={<RiCloseLine size={13} aria-hidden="true" />}
            onClick={onCancel}
          />
        )}
      </div>
      {state?.active && (
        <>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            style={{ width: '100%', height: 6, borderRadius: 'var(--otv-radius-pill)', background: 'var(--otv-surface-2)', overflow: 'hidden' }}
          >
            <div style={{ width: `${percent}%`, height: '100%', background: 'var(--od-accent)' }} />
          </div>
          <span className="otv-subtle" style={{ fontSize: 'var(--od-text-xs)' }} data-testid="cloud-upload-progress-text">
            {`${percent}% · ${formatUploadBytes(state.loaded)} / ${formatUploadBytes(state.total)}`}
          </span>
        </>
      )}
    </div>
  );
}
