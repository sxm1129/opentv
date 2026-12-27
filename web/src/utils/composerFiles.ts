import type { AssetKind } from '../../../shared/types.ts';

export const MAX_COMPOSER_FILES = 30;
export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_FILE_BYTES = 200 * 1024 * 1024;

const VIDEO_UPLOAD_EXT_RE = /\.(mp4|mov|webm|m4v|mkv|avi)$/i;

export function isVideoUploadFile(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = (file.type || '').toLowerCase();
  return mime.startsWith('video/') || VIDEO_UPLOAD_EXT_RE.test(file.name);
}

export function maxUploadBytesForFile(file: Pick<File, 'name' | 'type'>): number {
  return isVideoUploadFile(file) ? MAX_VIDEO_UPLOAD_FILE_BYTES : MAX_UPLOAD_FILE_BYTES;
}

type MinimalFsEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: MinimalFsEntry[]) => void, error?: (err: unknown) => void) => void;
  };
};

export async function collectDroppedFiles(dataTransfer: DataTransfer | null): Promise<File[]> {
  if (!dataTransfer) return [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = items
    .map((item) => {
      const getter = (item as unknown as { webkitGetAsEntry?: () => MinimalFsEntry | null }).webkitGetAsEntry;
      return typeof getter === 'function' ? getter.call(item) : null;
    })
    .filter((entry): entry is MinimalFsEntry => Boolean(entry));

  if (entries.length > 0) {
    const collected: File[] = [];
    const readAllEntries = async (
      reader: NonNullable<MinimalFsEntry['createReader']> extends () => infer R ? R : never,
    ): Promise<MinimalFsEntry[]> => {
      const out: MinimalFsEntry[] = [];
      while (true) {
        const batch = await new Promise<MinimalFsEntry[]>((resolve) => {
          reader.readEntries(
            (list) => resolve(list),
            () => resolve([]),
          );
        });
        if (!batch.length) break;
        out.push(...batch);
      }
      return out;
    };

    const walk = async (entry: MinimalFsEntry, prefix = ''): Promise<void> => {
      if (collected.length >= MAX_COMPOSER_FILES) return;
      if (entry.isFile && typeof entry.file === 'function') {
        const file = await new Promise<File | null>((resolve) => {
          entry.file!(
            (f) => resolve(f),
            () => resolve(null),
          );
        });
        if (file) {
          if (file.name.startsWith('.')) return;
          const nextName = prefix ? `${prefix}/${file.name}` : file.name;
          collected.push(
            nextName !== file.name
              ? new File([file], nextName, { type: file.type, lastModified: file.lastModified })
              : file,
          );
        }
        return;
      }
      if (entry.isDirectory && typeof entry.createReader === 'function') {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') return;
        const reader = entry.createReader();
        const children = await readAllEntries(reader);
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const child of children) {
          if (collected.length >= MAX_COMPOSER_FILES) break;
          await walk(child, nextPrefix);
        }
      }
    };

    for (const entry of entries) {
      if (collected.length >= MAX_COMPOSER_FILES) break;
      await walk(entry);
    }
    if (collected.length > 0) return collected;
  }

  return dataTransfer.files ? Array.from(dataTransfer.files).slice(0, MAX_COMPOSER_FILES) : [];
}

export function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];
  if (clipboardData.files && clipboardData.files.length > 0) {
    return Array.from(clipboardData.files).slice(0, MAX_COMPOSER_FILES);
  }
  const files: File[] = [];
  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  return files.slice(0, MAX_COMPOSER_FILES);
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function middleTruncateFilename(name: string, maxLen = 28): string {
  if (name.length <= maxLen) return name;
  const keepStart = Math.ceil((maxLen - 1) * 0.6);
  const keepEnd = Math.max(4, maxLen - 1 - keepStart);
  return `${name.slice(0, keepStart)}…${name.slice(-keepEnd)}`;
}

export type FileVisualKind = 'image' | 'video' | 'audio' | 'code' | 'document' | 'archive' | 'model3d' | 'file';

export function getFileVisualKind(name: string, mimeType?: string, kind?: AssetKind): FileVisualKind {
  const lower = name.toLowerCase();
  const mime = (mimeType || '').toLowerCase();
  if (kind === 'image' || mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i.test(lower)) {
    return 'image';
  }
  if (kind === 'video' || mime.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(lower)) {
    return 'video';
  }
  if (kind === 'audio' || mime.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(lower)) {
    return 'audio';
  }
  if (kind === 'model3d' || /\.(glb|gltf|obj|stl|3mf)$/i.test(lower)) {
    return 'model3d';
  }
  if (/\.(zip|tar|gz|rar|7z)$/i.test(lower) || mime.includes('zip')) {
    return 'archive';
  }
  if (/\.(json|ya?ml|xml|toml|ts|tsx|js|jsx|mjs|cjs|py|sh|html?|css|scss|sql)$/i.test(lower)) {
    return 'code';
  }
  if (
    kind === 'script' ||
    mime.startsWith('text/') ||
    /\.(txt|md|markdown|csv|fountain|srt|vtt|lrc|ass|ssa|pdf|docx?|xlsx?|pptx?)$/i.test(lower)
  ) {
    return 'document';
  }
  return 'file';
}
