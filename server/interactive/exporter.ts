import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';
import { compressedStream } from '../projects/archive-output.ts';
import interactiveCopy from '../../shared/interactive-copy.json' with { type: 'json' };
import {
  applyEffects, buildInitialVariables, clamp, createPlaySession, evaluateCondition,
  getSpoilerSafeTree, getStoryEdges, getVisibleChoices, resolveBranchInteraction, restoreSave, serializeSave, stepPlaySession, unlock,
} from '../../shared/interactive-engine.ts';
import {
  INTERACTIVE_SCHEMA_VERSION, type InteractiveExportOptions, type InteractiveExportSummary,
  type InteractiveStoryDocument, type ValidationReport,
} from '../../shared/interactive-types.ts';
import { validateInteractiveStory } from '../../shared/interactive-validator.ts';
import type { ProjectStore } from '../projects/store.ts';
import { exportMediaExtensions, portableJson, readExportMedia, sanitizeStoryForPublicExport } from './exporter-assets.ts';
import copy from './exporter-copy.json' with { type: 'json' };
import { renderInteractivePlayerScript } from './exporter-player-script.ts';
import { EXPORTER_PLAYER_STYLES } from './exporter-player-styles.ts';
import { projectIdSchema, storySchema } from './service.ts';

function blocked(validation: ValidationReport): never {
  throw Object.assign(new Error(copy.exportBlocked), {
    status: 422, code: 'EXPORT_BLOCKED', validation,
  });
}

export type ExportAssetOptimizer = (input: {
  mime: string; bytes: Buffer; source: string;
}) => Promise<{ mime: string; bytes: Buffer }>;

export interface PreparedInteractiveExport {
  manifest: InteractiveStoryDocument;
  json: string;
  validation: ValidationReport;
  files: Map<string, Buffer>;
  inline: Record<string, string>;
  external: Set<string>;
  referencedAssetCount: number;
  dedupedAssetCount: number;
}

export const MAX_INLINE_EXPORT_BYTES = 50 * 1024 * 1024;
export const MAX_FILE_EXPORT_BYTES = 256 * 1024 * 1024;

export async function prepareInteractiveExport(
  store: ProjectStore,
  story: InteractiveStoryDocument,
  opts: {
    allowPlaceholders?: boolean;
    inlineAssets?: boolean;
    optimizeAsset?: ExportAssetOptimizer;
    maxInlineBytes?: number;
    maxTotalBytes?: number;
  },
): Promise<PreparedInteractiveExport> {
  const validation = validateInteractiveStory(story, { strictMedia: !opts.allowPlaceholders });
  if (validation.budgetExceeded || validation.issues.some(issue => issue.severity === 'error')) blocked(validation);
  const manifest = storySchema.parse(story);
  const projectId = projectIdSchema.parse(manifest.projectId);
  await store.resolveProjectRoot(projectId);
  const files = new Map<string, Buffer>();
  const inline: Record<string, string> = {};
  const paths = new Map<string, string>();
  const hashes = new Map<string, string>();
  const external = new Set<string>();
  const maxInlineBytes = opts.maxInlineBytes ?? MAX_INLINE_EXPORT_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? (opts.inlineAssets ? maxInlineBytes : MAX_FILE_EXPORT_BYTES);
  let referencedAssetCount = 0;
  let totalBytes = 0;

  function rejectBudget(): never {
    validation.valid = validation.publishable = false;
    validation.budgetExceeded = true;
    blocked(validation);
  }

  async function media(file?: string, url?: string, nodeId?: string) {
    const source = file || url;
    if (!source) return;
    try {
      referencedAssetCount++;
      if (!file && /^https:\/\//i.test(source)) {
        const remote = new URL(source);
        if (remote.username || remote.password) throw new Error('Invalid media URL.');
        external.add(source);
        return source;
      }
      const cached = paths.get(source);
      if (cached) return cached;
      const loaded = await readExportMedia(store, projectId, source);
      const { mime, bytes } = opts.optimizeAsset ? await opts.optimizeAsset({ ...loaded, source }) : loaded;
      if (!bytes.length) throw new Error('Empty file.');
      const ext = exportMediaExtensions.get(mime);
      if (!ext) throw new Error('Unsupported media.');
      const assetBytes = opts.inlineAssets ? Math.ceil(bytes.length / 3) * 4 + mime.length + 13 : bytes.length;
      if ((opts.inlineAssets && assetBytes > maxInlineBytes) || assetBytes > maxTotalBytes) rejectBudget();
      const hash = createHash('sha256').update(bytes).digest('hex');
      let asset = hashes.get(hash);
      if (!asset) {
        if (totalBytes + assetBytes > maxTotalBytes) rejectBudget();
        asset = `./assets/${hash}.${ext}`;
        if (opts.inlineAssets) inline[asset] = `data:${mime};base64,${bytes.toString('base64')}`;
        else files.set(asset.slice(2), bytes);
        totalBytes += assetBytes;
        hashes.set(hash, asset);
      }
      paths.set(source, asset);
      return asset;
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'EXPORT_BLOCKED') throw error;
      validation.valid = validation.publishable = false;
      validation.issues.push({
        id: `missing-media-${nodeId ?? 'cover'}`, nodeId, severity: 'error', code: 'missing_media',
        message: copy.mediaReadError, fixHint: copy.mediaFixHint,
      });
      blocked(validation);
    }
  }

  for (const node of manifest.nodes) {
    const binding = node.media;
    delete binding.previousMedia;
    binding.url = await media(binding.assetPath, binding.url, node.id);
    binding.posterUrl = await media(binding.posterPath, binding.posterUrl, node.id);
    binding.audioUrl = await media(binding.audioPath, binding.audioUrl, node.id);
    binding.assetPath = binding.url?.startsWith('./assets/') ? binding.url : undefined;
    binding.posterPath = binding.posterUrl?.startsWith('./assets/') ? binding.posterUrl : undefined;
    binding.audioPath = binding.audioUrl?.startsWith('./assets/') ? binding.audioUrl : undefined;
  }
  manifest.coverUrl = await media(manifest.coverAssetPath, manifest.coverUrl);
  manifest.coverAssetPath = manifest.coverUrl?.startsWith('./assets/') ? manifest.coverUrl : undefined;
  for (const usage of validation.stats.sharedMediaAssets) usage.assetPath = paths.get(usage.assetPath) ?? '';
  return {
    manifest, json: portableJson(sanitizeStoryForPublicExport(manifest), external), validation, files, inline, external,
    referencedAssetCount, dedupedAssetCount: hashes.size,
  };
}

function buildInteractiveZip(prepared: PreparedInteractiveExport, html: string): JSZip {
  const zip = new JSZip();
  for (const [relativePath, bytes] of prepared.files) zip.file(relativePath, bytes, { createFolders: false });
  zip.file('index.html', html);
  zip.file('story.json', prepared.json);
  zip.file('README.txt', copy.readme
    + (prepared.external.size ? copy.online : copy.offline) + copy.saves);
  return zip;
}

function makeExportSummary(
  prepared: PreparedInteractiveExport,
  format: InteractiveExportOptions['format'],
  sizeBytes: number,
): InteractiveExportSummary {
  return {
    format, filename: `${prepared.manifest.id}-${randomUUID().slice(0, 8)}.${format}`,
    sizeBytes, referencedAssetCount: prepared.referencedAssetCount,
    dedupedAssetCount: prepared.dedupedAssetCount, nodeCount: prepared.manifest.nodes.length,
    endingCount: prepared.validation.stats.endingCount, validation: JSON.parse(portableJson(prepared.validation)),
  };
}

export async function streamInteractiveStoryExport(
  store: ProjectStore,
  story: InteractiveStoryDocument,
  opts: InteractiveExportOptions,
  onProgress: (percent: number) => void = () => undefined,
): Promise<{ stream: NodeJS.ReadableStream; contentType: string; summary: InteractiveExportSummary }> {
  const prepared = await prepareInteractiveExport(store, story, {
    allowPlaceholders: opts.allowPlaceholders, inlineAssets: opts.format === 'html',
  });
  const html = renderInteractivePlayerHtml(prepared.json, prepared.inline, prepared.external.size > 0);
  if (opts.format === 'zip') {
    const zip = buildInteractiveZip(prepared, html);
    let approxBytes = Buffer.byteLength(html) + Buffer.byteLength(prepared.json) + Buffer.byteLength(copy.readme);
    for (const bytes of prepared.files.values()) approxBytes += bytes.length;
    // Wrap JSZip's legacy readable-stream in a native PassThrough so callers can use
    // pipeline(), for-await, or Readable.toWeb() safely.
    const zipStream = compressedStream(zip, onProgress);
    const out = new PassThrough();
    zipStream.on('error', (err) => out.destroy(err));
    out.once('close', () => {
      if (!out.writableEnded) (zipStream as { destroy?: () => void }).destroy?.();
    });
    zipStream.pipe(out);
    return {
      stream: out,
      contentType: 'application/zip',
      summary: makeExportSummary(prepared, 'zip', approxBytes),
    };
  }
  const htmlBytes = Buffer.from(html);
  return {
    stream: Readable.from([htmlBytes]),
    contentType: 'text/html; charset=utf-8',
    summary: makeExportSummary(prepared, 'html', htmlBytes.length),
  };
}

export async function exportInteractiveStoryToFile(
  store: ProjectStore,
  story: InteractiveStoryDocument,
  opts: InteractiveExportOptions,
  outputPath: string,
  signal?: AbortSignal,
): Promise<{ contentType: string; summary: InteractiveExportSummary }> {
  const exported = await streamInteractiveStoryExport(store, story, opts);
  await pipeline(exported.stream, createWriteStream(outputPath, { flags: 'wx', mode: 0o600 }), { signal });
  const { size } = await stat(outputPath);
  return { contentType: exported.contentType, summary: { ...exported.summary, sizeBytes: size } };
}

export async function exportInteractiveStory(store: ProjectStore, story: InteractiveStoryDocument, opts: InteractiveExportOptions):
Promise<{ buffer: Buffer; contentType: string; summary: InteractiveExportSummary }> {
  if (opts.format === 'zip') {
    const dir = await mkdtemp(path.join(tmpdir(), 'opentv-interactive-export-'));
    const zipPath = path.join(dir, 'bundle.zip');
    try {
      const { contentType, summary } = await exportInteractiveStoryToFile(store, story, opts, zipPath);
      const buffer = await readFile(zipPath);
      return { buffer, contentType, summary };
    } finally {
      // fail-open: best-effort cleanup of temp export directory.
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }
  const prepared = await prepareInteractiveExport(store, story, {
    allowPlaceholders: opts.allowPlaceholders, inlineAssets: true,
  });
  const buffer = Buffer.from(renderInteractivePlayerHtml(prepared.json, prepared.inline, prepared.external.size > 0));
  return {
    buffer,
    contentType: 'text/html; charset=utf-8',
    summary: makeExportSummary(prepared, 'html', buffer.length),
  };
}

function engineSource() {
  const functions = [
    clamp, unlock, evaluateCondition, applyEffects, buildInitialVariables, getVisibleChoices, getStoryEdges,
    createPlaySession, stepPlaySession, getSpoilerSafeTree, resolveBranchInteraction, serializeSave, restoreSave,
  ];
  // Serialized engine functions lose their module scope in the offline player.
  return `const engineCopy = ${portableJson(interactiveCopy.engine)};
    const INTERACTIVE_SCHEMA_VERSION = ${INTERACTIVE_SCHEMA_VERSION};
    const structuredClone = value => JSON.parse(JSON.stringify(value));
    if (!Array.prototype.findLast) Object.defineProperty(Array.prototype, 'findLast', {
      value(predicate) {
        for (let index = this.length - 1; index >= 0; index--) if (predicate(this[index])) return this[index];
      }
    });
    ${functions.map(fn => fn.toString()).join('\n')}
    return {
      create: ${createPlaySession.name}, step: ${stepPlaySession.name}, tree: ${getSpoilerSafeTree.name},
      choices: ${getVisibleChoices.name}, branch: ${resolveBranchInteraction.name},
      save: ${serializeSave.name}, restore: ${restoreSave.name}
    };`;
}

export interface SharePlayerTemplateHooks {
  titleHtml?: string;
  headMetaHtml?: string;
  runtimeScript?: string;
  footerHtml?: string;
}

export function renderInteractivePlayerHtml(
  json: string,
  inline: Record<string, string>,
  hasExternal: boolean,
  share?: SharePlayerTemplateHooks,
) {
  const sources = `'self' data: blob: file:${hasExternal ? ' https:' : ''}`;
  const connect = share ? "connect-src 'self'; " : '';
  const script = renderInteractivePlayerScript({
    engineSource: engineSource(),
    labels: copy.player,
    inline,
    runtimeScript: share?.runtimeScript,
  });
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${connect}img-src ${sources}; media-src ${sources}; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
${share?.headMetaHtml ?? ''}<title>${share?.titleHtml ?? copy.player.title}</title><style>${EXPORTER_PLAYER_STYLES}</style></head><body><main${share ? ' data-shared="true"' : ''}>
<header><div class="head-bar"><strong id="title"></strong><button id="unmute" hidden>${copy.player.unmute}</button><button id="openTree">${copy.player.tree}</button></div><span id="hud"></span></header>
<section id="stage"><img id="image" alt=""><video id="video" playsinline webkit-playsinline x5-playsinline="true" x5-video-player-type="h5" preload="auto"></video><audio id="audio" preload="auto"></audio>
<div id="loading" hidden aria-hidden="true">${copy.player.loading}</div>
<button id="unmuteFab" hidden>${copy.player.tapUnmute}</button>
<div id="feedback"></div><div id="subtitle"></div><div id="spots"></div><div id="countdown" hidden><div class="cd-track"><div id="cdFill"></div></div><span id="cdText"></span></div><div id="prompt"></div>
<button id="play" hidden>${copy.player.play}</button>
<progress id="progress" max="1" value="0"></progress></section>
<section id="deck"></section>
<div id="tree" hidden></div>
<footer><div id="quick"></div><button id="back">${copy.player.back}</button><button id="pause">${copy.player.pause}</button><button id="restart">${copy.player.restart}</button><span id="time"></span>${share?.footerHtml ?? ''}</footer>
</main><script type="application/json" id="story">${json}</script>
<script>
${script}
</script></body></html>`;
}
