import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { isModelAvailable, NODE_RESOLUTIONS } from '../../shared/model-capabilities.ts';
import { normalizeTrackingHostId } from '../../shared/tracking-config.ts';
import type {
  AspectRatio,
  AssetCategory,
  AssetItem,
  AssetKind,
  AssetRef,
  AssetRole,
  CanvasDocument,
  CanvasNode,
  ModelDescriptor,
  NodeType,
} from '../../shared/types.ts';
import { emitEvent } from '../events.ts';
import { ffmpegMedia } from '../media/ffmpeg.ts';
import {
  CANVAS_REVISION_PATTERN,
  CanvasRevisionConflictError,
  ProjectStore,
  sanitizeFilename,
} from '../projects/store.ts';
import { INTERACTIVE_MCP_TOOL_CATEGORIES } from './interactive-tools.ts';
import { resolveOpenTvHome } from './runtime-state.ts';

export function mcpClientApp(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) return 'none';
  switch (name.trim().toLowerCase()) {
    case 'codex-mcp-client': return 'codex';
    case 'claude-ai': return 'claude';
    case 'visual studio code': return 'vscode';
    default: return normalizeTrackingHostId(name);
  }
}

export const NODE_TYPE_ENUM = z.enum([
  'text',
  'script',
  'image',
  'video',
  'director',
  'editor',
  'audio',
  'stage3d',
]);

export const ASPECT_RATIO_ENUM = z.enum(['auto', '9:16', '16:9', '1:1', '4:3', '3:4']);
export const RESOLUTION_ENUM = z.enum(NODE_RESOLUTIONS);
// Codex skips tools with tuple-style JSON Schema items. Keep a single numeric schema and exact arity.
export const STAGE_VECTOR = z.array(z.number()).length(3);

export const EXPECTED_REVISION_SCHEMA = z
  .string()
  .regex(CANVAS_REVISION_PATTERN, 'expectedRevision must be a 64-character lowercase SHA-256 hex digest from opentv_get_canvas')
  .optional()
  .describe('Optional 64-char SHA-256 canvasRevision from opentv_get_canvas for optimistic concurrency control.');

const TARGET_HANDLE_ALIASES = new Map([
  ['first-frame', 'first_frame'], ['start_frame', 'first_frame'],
  ['last-frame', 'last_frame'], ['end_frame', 'last_frame'],
  ['ref-image', 'ref_image'], ['reference', 'ref_image'],
]);
export const TARGET_HANDLE_SCHEMA = z.enum([
  'in', 'prompt', 'first_frame', 'last_frame', 'ref_image', 'video', 'audio',
  ...TARGET_HANDLE_ALIASES.keys(),
]).nullable().optional().describe(
  'Use first_frame or last_frame for video frames, ref_image for references only, prompt, video or audio for other inputs. Omit or use in for legacy routing.',
);

export function normalizeTargetHandle(handle: string | null | undefined) {
  const parsed = TARGET_HANDLE_SCHEMA.parse(handle);
  return parsed == null ? parsed : TARGET_HANDLE_ALIASES.get(parsed) ?? parsed;
}

export function resolveDefaultDimensions(aspectRatio: AspectRatio | undefined): {
  width: number;
  height: number;
} {
  switch (aspectRatio) {
    case '16:9':
      return { width: 1280, height: 720 };
    case '1:1':
      return { width: 1024, height: 1024 };
    case '4:3':
      return { width: 1024, height: 768 };
    case '3:4':
      return { width: 768, height: 1024 };
    case '9:16':
    default:
      return { width: 720, height: 1280 };
  }
}

export const MAX_IMPORT_ASSET_BYTES = 500 * 1024 * 1024;
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac']);
const SCRIPT_EXTENSIONS = new Set(['.txt', '.md', '.json', '.srt', '.vtt']);
export const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);
export const ALLOWED_IMPORT_EXTENSIONS = new Set([
  ...ALLOWED_MEDIA_EXTENSIONS,
  ...SCRIPT_EXTENSIONS,
]);

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedDir = path.resolve(dirPath);
  if (process.platform === 'win32') {
    const t = normalizedTarget.toLowerCase();
    const d = normalizedDir.toLowerCase();
    return t === d || t.startsWith(d + path.sep);
  }
  return normalizedTarget === normalizedDir || normalizedTarget.startsWith(normalizedDir + path.sep);
}

async function resolveExistingRealDirs(candidates: Array<string | undefined>): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (!existsSync(resolved)) continue;
    try {
      const real = await realpath(resolved);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(real);
      }
    } catch { // fail-open: ignore unreadable candidate directories
    }
  }
  return out;
}

export async function validateExternalMediaPathWithDirs(
  rawPath: string,
  options: {
    allowedExtensions: Set<string>;
    maxBytes?: number;
    projectRootDir?: string;
    projectsRoot?: string;
    extraAllowedDirs?: string[];
  },
): Promise<{ realPath: string; sizeBytes: number; ext: string }> {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`External file path must be absolute: ${rawPath}`);
  }

  const absPath = path.resolve(rawPath);
  let linkInfo;
  try {
    linkInfo = await lstat(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(`File not found: ${absPath}`);
    }
    throw error;
  }
  if (linkInfo.isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed for external file access: ${absPath}`);
  }
  if (!linkInfo.isFile()) {
    throw new Error(`Path is not a regular file: ${absPath}`);
  }

  const realFile = await realpath(absPath);
  const homeDir = os.homedir();
  const deniedDirs = await resolveExistingRealDirs([
    resolveOpenTvHome(),
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    '/etc',
    '/private/etc',
    '/proc',
    '/dev',
    '/sys',
  ]);
  for (const denied of deniedDirs) {
    if (isPathInsideDir(realFile, denied)) {
      throw new Error(`Access denied for protected directory: ${absPath}`);
    }
  }

  const envExtraDirs = (options.extraAllowedDirs ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  const allowedRoots = await resolveExistingRealDirs([
    options.projectRootDir,
    options.projectsRoot,
    os.tmpdir(),
    '/tmp',
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Movies'),
    path.join(homeDir, 'Pictures'),
    ...envExtraDirs,
  ]);

  const matchedRoot = allowedRoots.find((root) => isPathInsideDir(realFile, root));
  if (!matchedRoot) {
    throw new Error(
      `External file path is outside allowed media roots (project folder, tmp, Desktop/Downloads/Documents/Movies/Pictures, or OPENTV_IMPORT_ALLOWED_DIRS): ${absPath}`,
    );
  }

  const relFromRoot = path.relative(matchedRoot, realFile);
  const relSegments = relFromRoot.split(path.sep).filter(Boolean);
  if (relSegments.some((segment) => segment.startsWith('.'))) {
    throw new Error(`Hidden dotfiles and dot-directories are not allowed: ${absPath}`);
  }

  const ext = path.extname(realFile).toLowerCase();
  if (!ext || !options.allowedExtensions.has(ext)) {
    throw new Error(
      `Unsupported file extension "${ext || '(none)'}" for ${path.basename(realFile)}`,
    );
  }

  if (options.maxBytes !== undefined && linkInfo.size > options.maxBytes) {
    throw new Error(
      `File exceeds max import size (${Math.round(options.maxBytes / (1024 * 1024))} MB): ${absPath}`,
    );
  }

  return { realPath: realFile, sizeBytes: linkInfo.size, ext };
}

export const ASSET_CATEGORY_ENUM = z.enum([
  'character',
  'scene',
  'item',
  'image',
  'video',
  'final',
  'audio',
  'script',
  'other',
]);

export const ASSET_ROLE_ENUM = z.enum([
  'first_frame',
  'end_frame',
  'reference',
  'character',
  'scene',
  'clip',
  'final',
  'voiceover',
  'bgm',
  'sfx',
  'output',
]);

export type McpToolCategory = 'project' | 'canvas' | 'asset' | 'execution' | 'export';

export interface McpToolCatalogEntry {
  name: string;
  title: string;
  description: string;
  category: McpToolCategory;
  readOnly: boolean;
  destructive: boolean;
  params: string[];
}

export interface McpResourceCatalogEntry {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

export const TOOL_CATEGORY_BY_NAME: Record<string, McpToolCategory> = {
  opentv_doctor: 'project',
  opentv_account_login: 'project',
  opentv_account_status: 'project',
  opentv_list_projects: 'project',
  opentv_create_project: 'project',
  opentv_open_project: 'project',
  opentv_list_canvases: 'project',
  opentv_create_canvas: 'project',
  opentv_open_preview: 'project',
  opentv_adapt_analyze: 'asset',
  opentv_adapt_list_sources: 'project',
  opentv_adapt_get_source: 'project',
  opentv_adapt_draft_script: 'canvas',
  opentv_adapt_build_workflow: 'project',
  opentv_get_canvas: 'canvas',
  opentv_get_node: 'canvas',
  opentv_add_node: 'canvas',
  opentv_update_node: 'canvas',
  opentv_delete_node: 'canvas',
  opentv_connect_nodes: 'canvas',
  opentv_disconnect_nodes: 'canvas',
  opentv_batch_build_workflow: 'canvas',
  opentv_stage_update: 'canvas',
  opentv_list_assets: 'asset',
  opentv_import_asset: 'asset',
  opentv_extract_entities: 'asset',
  opentv_analyze_reference: 'asset',
  opentv_inspect_media: 'asset',
  opentv_build_3d_sculta: 'asset',
  opentv_render_3d_views: 'asset',
  opentv_run_node: 'execution',
  opentv_run_workflow: 'execution',
  opentv_get_job: 'execution',
  opentv_list_jobs: 'execution',
  opentv_cancel_job: 'execution',
  opentv_list_models: 'execution',
  opentv_local_h3_status: 'execution',
  opentv_stitch_video: 'export',
  opentv_export_project: 'export',
  opentv_list_templates: 'export',
  opentv_instantiate_template: 'export',
  ...INTERACTIVE_MCP_TOOL_CATEGORIES,
};

export function toModelInputContract(model: ModelDescriptor): Record<string, unknown> {
  const available = isModelAvailable(model);
  const unavailableReason = !available
    ? (model.unavailableReason ?? model.disabledReason ?? 'Provider credentials missing or model unavailable')
    : undefined;
  return {
    model: model.id,
    modality: model.modality,
    providerId: model.providerId,
    available,
    ...(unavailableReason ? { disabledReason: unavailableReason, unavailableReason } : {}),
    supportedModes: model.supportedModes ?? [],
    supportsFirstLastFrame: Boolean(model.supportsFirstLastFrame),
    supportsReferenceImages: Boolean(model.supportsReferenceImages),
    supportsAudioOutput: Boolean(model.supportsAudioOutput),
    defaultParams: model.defaultParams ?? {},
    paramSpecs: model.paramSpecs ?? [],
    ...(model.capabilities ? { capabilities: model.capabilities } : {}),
  };
}

function assetItemToRef(item: AssetItem, overrideRole?: AssetRole): AssetRef {
  return {
    id: item.id,
    relativePath: item.relativePath,
    url: item.url,
    kind: item.kind,
    category: item.category,
    role: overrideRole ?? item.role,
    mimeType: item.mimeType,
    name: item.name,
    width: item.width,
    height: item.height,
    durationSec: item.durationSec,
    sizeBytes: item.sizeBytes,
    createdAt: item.createdAt,
  };
}

function nodeTypeForAssetKind(kind: AssetKind): NodeType {
  if (kind === 'image') return 'image';
  if (kind === 'video') return 'video';
  if (kind === 'audio') return 'audio';
  return 'text';
}

export async function inspectLocalMediaFile(
  absPath: string,
  relativePath?: string,
): Promise<Record<string, unknown>> {
  const ext = path.extname(absPath).toLowerCase();
  const isImage = IMAGE_EXTENSIONS.has(ext);
  let info;
  try {
    const linkInfo = await lstat(absPath);
    if (linkInfo.isSymbolicLink()) {
      return {
        ok: false,
        filePath: absPath,
        ...(relativePath ? { relativePath } : {}),
        sizeBytes: 0,
        probe: null,
        probeError: 'Symbolic links are not permitted for media inspection',
        checks: {
          exists: true,
          nonEmpty: false,
          playable: false,
          isImage,
          hasVideo: false,
          hasAudio: false,
          durationSec: 0,
          width: 0,
          height: 0,
          fps: 0,
        },
      };
    }
    info = linkInfo;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        filePath: absPath,
        ...(relativePath ? { relativePath } : {}),
        sizeBytes: 0,
        probe: null,
        probeError: `File not found: ${relativePath ?? absPath}`,
        checks: {
          exists: false,
          nonEmpty: false,
          playable: false,
          isImage,
          hasVideo: false,
          hasAudio: false,
          durationSec: 0,
          width: 0,
          height: 0,
          fps: 0,
        },
      };
    }
    throw error;
  }

  if (!info.isFile()) {
    return {
      ok: false,
      filePath: absPath,
      ...(relativePath ? { relativePath } : {}),
      sizeBytes: 0,
      probe: null,
      probeError: `Target path is not a regular file: ${relativePath ?? absPath}`,
      checks: {
        exists: true,
        nonEmpty: false,
        playable: false,
        isImage,
        hasVideo: false,
        hasAudio: false,
        durationSec: 0,
        width: 0,
        height: 0,
        fps: 0,
      },
    };
  }

  let probe: Awaited<ReturnType<typeof ffmpegMedia.probeMedia>> | null = null;
  let probeError: string | null = null;
  try {
    probe = await ffmpegMedia.probeMedia(absPath);
  } catch (error) {
    probeError = error instanceof Error ? error.message : String(error);
  }
  const hasVideo = Boolean(probe?.hasVideo);
  const hasAudio = Boolean(probe?.hasAudio);
  const hasDimensions = (probe?.width ?? 0) > 0 && (probe?.height ?? 0) > 0;
  const playable =
    info.size > 0 &&
    probeError === null &&
    (isImage
      ? hasDimensions
      : (hasVideo && hasDimensions) ||
        (hasAudio && ((probe?.durationSec ?? 0) > 0 || Boolean(probe?.audioCodec))));
  return {
    ok: playable,
    filePath: absPath,
    ...(relativePath ? { relativePath } : {}),
    sizeBytes: info.size,
    probe,
    ...(probeError ? { probeError } : {}),
    checks: {
      exists: true,
      nonEmpty: info.size > 0,
      playable,
      isImage,
      hasVideo,
      hasAudio,
      durationSec: probe?.durationSec ?? 0,
      width: probe?.width ?? 0,
      height: probe?.height ?? 0,
      fps: probe?.fps ?? 0,
      videoCodec: probe?.videoCodec,
      audioCodec: probe?.audioCodec,
    },
  };
}

export interface ImportProjectAssetInput {
  signal?: AbortSignal;
  projectStore: ProjectStore;
  projectId: string;
  sourcePath?: string;
  assetRelativePath?: string;
  filename?: string;
  category?: AssetCategory;
  role?: AssetRole;
  canvasId?: string;
  attachToNodeId?: string;
  attachTarget?: 'input' | 'output';
  createNode?: boolean;
  nodeLabel?: string;
  position?: { x: number; y: number };
  expectedRevision?: string;
}

export interface ImportProjectAssetResult {
  ok: true;
  projectId: string;
  asset: AssetItem;
  canvas?: CanvasDocument;
  node?: CanvasNode;
}

export async function importProjectAssetAndAttach(
  input: ImportProjectAssetInput,
): Promise<ImportProjectAssetResult> {
  const { projectStore, projectId } = input;
  const sourcePath = input.sourcePath?.trim() || '';
  const assetRelativePath = input.assetRelativePath?.trim() || '';
  const attachToNodeId = input.attachToNodeId?.trim() || '';
  const createNode = input.createNode === true;

  if (!sourcePath && !assetRelativePath) {
    throw new Error(
      'Provide either sourcePath (local file to import) or assetRelativePath (existing project asset).',
    );
  }
  if (sourcePath && assetRelativePath) {
    throw new Error('Provide only one of sourcePath or assetRelativePath, not both.');
  }
  if (attachToNodeId && createNode) {
    throw new Error('Specify either attachToNodeId or createNode=true, not both.');
  }

  const project = await projectStore.getProject(projectId);

  // Pre-validate canvas target and optimistic revision before copying any file to disk.
  if (attachToNodeId || createNode) {
    const preCanvas = await projectStore.getCanvas(projectId, input.canvasId);
    if (input.expectedRevision && preCanvas.revision !== input.expectedRevision) {
      throw new CanvasRevisionConflictError(input.expectedRevision, preCanvas.revision ?? '');
    }
    if (attachToNodeId && !preCanvas.nodes.some((n) => n.id === attachToNodeId)) {
      throw new Error(`Node not found: ${attachToNodeId}`);
    }
  }

  let asset: AssetItem;
  let createdNewAsset = false;
  let publishCover: (() => Promise<void>) | undefined;

  if (sourcePath) {
    const validated = await validateExternalMediaPathWithDirs(sourcePath, {
      allowedExtensions: ALLOWED_IMPORT_EXTENSIONS,
      maxBytes: MAX_IMPORT_ASSET_BYTES,
      projectRootDir: project.rootDir,
      projectsRoot: projectStore.projectsRoot,
    });
    const targetFilename = input.filename?.trim()
      ? sanitizeFilename(input.filename.trim())
      : path.basename(validated.realPath);
    const targetExt = path.extname(targetFilename).toLowerCase();
    if (!targetExt || !ALLOWED_IMPORT_EXTENSIONS.has(targetExt)) {
      throw new Error(
        `Unsupported target filename extension "${targetExt || '(none)'}" for ${targetFilename}`,
      );
    }

    let width: number | undefined;
    let height: number | undefined;
    let durationSec: number | undefined;
    try {
      const probed = await ffmpegMedia.probeMedia(validated.realPath);
      if (probed.width > 0) width = probed.width;
      if (probed.height > 0) height = probed.height;
      if (probed.durationSec > 0) durationSec = probed.durationSec;
    } catch { // fail-open: best-effort probe; non-media scripts or missing ffprobe still import
    }

    input.signal?.throwIfAborted();
    asset = await projectStore.importAssetFile(projectId, validated.realPath, {
      deferCover: attachToNodeId || createNode ? publish => { publishCover = publish; } : undefined,
      filename: targetFilename,
      category: input.category,
      role: input.role,
      canvasId: input.canvasId,
      nodeId: attachToNodeId || undefined,
      width,
      height,
      durationSec,
      source: 'uploaded',
    });
    createdNewAsset = true;
  } else {
    const absExisting = await projectStore.resolveAssetAbsolutePath(projectId, assetRelativePath);
    const info = await stat(absExisting);
    if (!info.isFile()) {
      throw new Error(`Asset path must point to a regular file: ${assetRelativePath}`);
    }
    const normalizedRel = path.relative(project.rootDir, absExisting).split(path.sep).join('/');
    const existingList = await projectStore.listProjectAssets(projectId);
    const found = existingList.find((a) => a.relativePath === normalizedRel);
    input.signal?.throwIfAborted();
    asset =
      found ??
      (await projectStore.registerExistingAsset(projectId, normalizedRel, {
        category: input.category,
        role: input.role,
        source: 'local',
      }));
  }

  const ref = assetItemToRef(asset, input.role);
  let touchedCanvas: CanvasDocument | undefined;
  let touchedNode: CanvasNode | undefined;

  if (attachToNodeId || createNode) {
    try {
      const mutated = await projectStore.mutateCanvas<CanvasNode>(
        projectId,
        input.canvasId,
        (current) => {
          input.signal?.throwIfAborted();
          if (attachToNodeId) {
            const idx = current.nodes.findIndex((n) => n.id === attachToNodeId);
            if (idx < 0) {
              throw new Error(`Node not found: ${attachToNodeId}`);
            }
            const existing = current.nodes[idx]!;
            const bucket = input.attachTarget === 'output' ? 'outputAssets' : 'inputAssets';
            const prevList = existing.data[bucket] ?? [];
            const nextList = [
              ...prevList.filter((item) => item.relativePath !== ref.relativePath),
              ref,
            ];
            const nextNode: CanvasNode = {
              ...existing,
              data: {
                ...existing.data,
                [bucket]: nextList,
                ...(bucket === 'outputAssets' ? { status: 'completed' as const } : {}),
              },
            };
            const nextNodes = [...current.nodes];
            nextNodes[idx] = nextNode;
            return { patch: { nodes: nextNodes }, meta: nextNode };
          }

          const newNodeType = nodeTypeForAssetKind(asset.kind);
          const newNode: CanvasNode = {
            id: `node-${randomUUID().slice(0, 8)}`,
            type: newNodeType,
            position: input.position ?? { x: 120 + current.nodes.length * 40, y: 120 },
            data: {
              label: input.nodeLabel ?? asset.name,
              nodeType: newNodeType,
              status: 'completed',
              outputAssets: [ref],
            },
          };
          return { patch: { nodes: [...current.nodes, newNode] }, meta: newNode };
        },
        input.expectedRevision ? { expectedRevision: input.expectedRevision } : undefined,
      );
      touchedCanvas = mutated.canvas;
      touchedNode = mutated.meta;
    } catch (error) {
      if (createdNewAsset) {
        await projectStore.deleteAsset(projectId, asset.relativePath).catch(() => undefined); // fail-open: rollback cleanup must not mask original error
      }
      throw error;
    }

    emitEvent({
      type: 'node:updated',
      projectId: touchedCanvas.projectId,
      canvasId: touchedCanvas.id,
      nodeId: touchedNode.id,
      payload: { node: touchedNode },
    });
    emitEvent({
      type: 'canvas:updated',
      projectId: touchedCanvas.projectId,
      canvasId: touchedCanvas.id,
      payload: { canvas: touchedCanvas },
    });
    // Publish the committed revision before cover generation can let later edits overtake it.
    await publishCover?.();
  }

  emitEvent({
    type: 'assets:updated',
    projectId,
    canvasId: touchedCanvas?.id ?? input.canvasId,
    payload: { asset },
  });

  return {
    ok: true,
    projectId,
    asset,
    ...(touchedCanvas ? { canvas: touchedCanvas, node: touchedNode } : {}),
  };
}
