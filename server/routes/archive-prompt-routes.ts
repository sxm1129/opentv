import type { Hono, Context } from 'hono';
import type { Readable } from 'node:stream';
import type { AspectRatio, ImportedBlockedNode, NodeType, ProjectExportOptions } from '../../shared/types.ts';
import type { CloudUploadLimiter } from '../cloud-contracts.ts';
import { MAX_ARCHIVE_BYTES } from '../../shared/project-archive.ts';
import { ArchiveTooLarge } from '../projects/archive-errors.ts';
import type { ProjectStore } from '../projects/store.ts';
import { loadGraphModels } from '../projects/account-models.ts';
import { createWorkflowProviderAdapter, type ProviderService } from '../providers/store.ts';
import { emitEvent } from '../events.ts';
import { extractRequestTrackingContext, type OpenTvTracker } from '../tracking.ts';
import { archiveDisposition, type HttpJobs } from '../workflows/http-jobs.ts';

export interface ArchivePromptRouteDeps {
  store: ProjectStore;
  providers: ProviderService;
  jobs: HttpJobs;
  tracker: OpenTvTracker;
  enableWatcher: boolean;
  watchProject: (project: Awaited<ReturnType<ProjectStore['getProject']>>) => void;
  allowed: (c: Context, projectId: string) => boolean;
  uploadLimiter?: CloudUploadLimiter;
  getUploadScopeKey?: (request: Request) => string;
  messages: {
    importingProject: string;
    extractingArchive: string;
    savingProject: string;
    registeringProject: string;
    packingProject: string;
    compressingProject: string;
  };
}

export function registerArchiveRoutes(api: Hono, deps: ArchivePromptRouteDeps): void {
  const { store, providers, jobs, tracker, enableWatcher, watchProject, allowed, uploadLimiter, getUploadScopeKey, messages } = deps;

  api.post('/projects/import', async (c) => {
    let releaseLimit: (() => void) | undefined;
    if (uploadLimiter) {
      try {
        releaseLimit = await uploadLimiter.acquire(getUploadScopeKey?.(c.req.raw) ?? 'global', MAX_ARCHIVE_BYTES, c.req.raw.signal);
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: number }).status : undefined;
        if (status === 429) return c.json({ error: error instanceof Error ? error.message : 'Too many concurrent uploads', code: 'upload_capacity_reached' }, 429, { 'Retry-After': '2' });
        throw error;
      }
    }
    let upload;
    try {
      const { receiveArchive } = await import('../projects/archive-upload.ts');
      const incoming = (c.env as { incoming?: Readable } | undefined)?.incoming;
      upload = await receiveArchive(c.req.raw, MAX_ARCHIVE_BYTES, incoming);
    } catch (error) {
      releaseLimit?.();
      if (error instanceof ArchiveTooLarge) return c.json({ error: error.message }, 413);
      return c.json({ error: 'Failed to receive ZIP file' }, 400);
    }
    const disposeAll = async () => {
      try { await upload.dispose(); } finally { releaseLimit?.(); releaseLimit = undefined; }
    };
    const ctx = extractRequestTrackingContext(c.req.raw);
    try {
      return await jobs.run(c, { kind: 'import', message: messages.importingProject, dispose: disposeAll }, async ({ progress, signal }) => {
      const result = await store.withProjectCreation(async () => {
        const imported = await (await import('../projects/archive.ts')).importProjectZip(store, upload.file, {
          name: upload.name, signal,
          onProgress: percent => progress(percent, percent < 70 ? messages.extractingArchive : messages.savingProject),
        });
        await store.commitProjectCreation(imported.project);
        return imported;
      });
      progress(90, messages.registeringProject);
      if (enableWatcher) {
        watchProject(result.project);
      }
      emitEvent({
        type: 'project:updated',
        projectId: result.project.id,
        payload: { project: result.project },
      });
      tracker.trackWorkCreated({
        workId: result.project.id,
        source: 'import_zip',
        kind: result.project.kind,
        aspectRatio: result.project.aspectRatio,
        caller: 'ui',
        ctx,
      });
      let blockedNodes: ImportedBlockedNode[] | undefined;
      try {
        const graphModels = await loadGraphModels(providers, result.canvas.nodes.map((n) => n.data));
        const report = graphModels?.report(result.canvas.nodes);
        if (report?.blockedNodes?.length) {
          blockedNodes = report.blockedNodes;
        }
      } catch {
        // fail-open: import must still succeed if provider catalog check fails
      }
      return { ...result, ...(blockedNodes ? { blockedNodes } : {}) };
      }, 201);
    } catch (error) {
      releaseLimit?.();
      releaseLimit = undefined;
      throw error;
    }
  });

  api.on(['POST', 'GET'], '/projects/:id/export', async (c) => {
    if (c.req.method !== 'POST' && c.req.query('wait') !== '1') {
      return c.json({ error: 'Submit exports with POST' }, 405, { Allow: 'POST' });
    }
    const projectId = c.req.param('id');
    const body = c.req.method === 'POST'
      // fail-open: malformed or empty export body falls back to default options.
      ? ((await c.req.json().catch(() => ({}))) as { mode?: unknown; includeSessions?: unknown })
      : {};
    const rawMode = body.mode ?? c.req.query('mode');
    const rawIncludeSessions = body.includeSessions ?? c.req.query('includeSessions');
    const exportOpts: ProjectExportOptions = {};
    if (rawMode === 'lightweight' || rawMode === 'full') {
      exportOpts.mode = rawMode;
    }
    if (typeof rawIncludeSessions === 'boolean') {
      exportOpts.includeSessions = rawIncludeSessions;
    } else if (rawIncludeSessions === '0' || rawIncludeSessions === 'false') {
      exportOpts.includeSessions = false;
    } else if (rawIncludeSessions === '1' || rawIncludeSessions === 'true') {
      exportOpts.includeSessions = true;
    }
    const canAccessProject = (id: string) => allowed(c, id);
    const ctx = extractRequestTrackingContext(c.req.raw);
    return jobs.run(c, { kind: 'export', projectId, exportOptions: exportOpts, cancellable: true, message: messages.packingProject }, async ({ jobId, progress, signal }) => {
      const finishExport = tracker.startExport({ workId: projectId, exportKind: 'project_zip', ctx });
      try {
        let result;
        if (jobId) {
          const { filename, stream } = await (await import('../projects/archive.ts')).streamProjectZip(store, projectId, percent => progress(percent, messages.compressingProject), exportOpts, canAccessProject, signal);
          result = await jobs.archive(jobId, projectId, filename, stream, signal);
        } else {
          const { buffer, filename } = await (await import('../projects/archive.ts')).exportProjectZip(store, projectId, exportOpts, canAccessProject);
          result = new Response(new Uint8Array(buffer), {
            headers: {
              'Content-Type': 'application/zip',
              'Content-Disposition': archiveDisposition(filename, projectId),
              'Content-Length': String(buffer.length),
            },
          });
        }
        finishExport({ outcome: 'success' });
        return result;
      } catch (error) {
        finishExport({ outcome: signal.aborted ? 'cancelled' : 'failure', error });
        throw error;
      }
    });
  });
}

export function registerPromptRoutes(api: Hono, providers: ProviderService): void {
  api.post('/prompt/optimize', async (c) => {
    // fail-open: malformed JSON body yields 400 Prompt is required.
    const body = (await c.req.json().catch(() => ({}))) as {
      prompt?: string;
      nodeType?: NodeType;
      mode?: string;
      aspectRatio?: AspectRatio;
      locale?: string;
      styleHints?: string[];
    };
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      return c.json({ error: 'Prompt is required' }, 400);
    }
    const validNodeTypes: NodeType[] = [
      'text', 'script', 'image', 'video', 'director', 'editor', 'audio', 'stage3d',
    ];
    const nodeType: NodeType = validNodeTypes.includes(body.nodeType as NodeType)
      ? (body.nodeType as NodeType)
      : 'text';
    const result = await (await import('../prompt-optimizer.ts')).optimizeNodePrompt(
      createWorkflowProviderAdapter(providers),
      {
        prompt,
        nodeType,
        mode: typeof body.mode === 'string' ? body.mode : undefined,
        aspectRatio: body.aspectRatio,
        locale: typeof body.locale === 'string' ? body.locale : undefined,
        styleHints: Array.isArray(body.styleHints)
          ? body.styleHints.filter((h): h is string => typeof h === 'string' && h.trim().length > 0).slice(0, 6)
          : undefined,
      },
      c.req.raw.signal,
    );
    return c.json(result);
  });

  api.post('/prompt/translate', async (c) => {
    // fail-open: malformed JSON body yields 400 Prompt is required.
    const body = (await c.req.json().catch(() => ({}))) as {
      prompt?: string;
      nodeType?: NodeType;
      targetLang?: 'zh' | 'en';
    };
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      return c.json({ error: 'Prompt is required' }, 400);
    }
    const result = await (await import('../prompt-optimizer.ts')).translateNodePrompt(
      createWorkflowProviderAdapter(providers),
      {
        prompt,
        nodeType: body.nodeType,
        targetLang: body.targetLang === 'zh' || body.targetLang === 'en' ? body.targetLang : undefined,
      },
      c.req.raw.signal,
    );
    return c.json(result);
  });
}
