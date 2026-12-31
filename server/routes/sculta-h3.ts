import type { Context, Hono } from 'hono';
import { GenerationTrace } from '../generation-tracking.ts';
import type { ProjectStore } from '../projects/store.ts';
import { connectLocalH3Provider, type ConnectLocalH3Input } from '../providers/h3-connect.ts';
import {
  cancelLocalH3,
  getLocalH3LaunchStatus,
  startLocalH3,
  stopLocalH3,
} from '../providers/h3-install.ts';
import { runLocalH3Doctor } from '../providers/local-video.ts';
import type { ProviderService } from '../providers/store.ts';
import { extractRequestTrackingContext, type OpenTvTracker } from '../tracking.ts';
import type { HttpJobs } from '../workflows/http-jobs.ts';

export interface ScultaH3RouteDeps {
  repoRoot: string;
  store: ProjectStore;
  providers: ProviderService;
  jobs: HttpJobs;
  tracker: OpenTvTracker;
  getInitialPolicy: () => Promise<void> | undefined;
  h3Enabled: () => boolean;
  unavailable: (c: Context) => Response;
  messages: {
    processing3dModel: string;
    savingAsset: string;
  };
}

export function registerScultaAndH3Routes(api: Hono, deps: ScultaH3RouteDeps): void {
  const {
    repoRoot,
    store,
    providers,
    jobs,
    tracker,
    getInitialPolicy,
    h3Enabled,
    unavailable,
    messages,
  } = deps;

  // ==================== SCULTA 3D ENGINE ====================

  api.get('/3d/sculta/status', async (c) => {
    const { getScultaStatus } = await import('../media/sculta.ts');
    const status = await getScultaStatus();
    return c.json(status);
  });

  api.get('/3d/sculta/presets', async (c) => {
    const { SCULTA_PRESETS } = await import('../media/sculta.ts');
    return c.json({ presets: SCULTA_PRESETS });
  });

  api.post('/projects/:id/3d/sculta/build', async (c) => {
    const projectId = c.req.param('id');
    const body = (await c.req.json()) as {
      name?: string;
      code: string;
      unit?: 'm' | 'mm';
      views?: 'quad' | 'front' | 'back' | 'right' | 'left' | 'top' | 'iso';
      strict?: boolean;
      drawBlueprint?: boolean;
      canvasId?: string;
    };
    if (!body?.code?.trim()) {
      return c.json({ error: 'Sculta-Pipe code is required.' }, 400);
    }
    const ctx = extractRequestTrackingContext(c.req.raw);
    return jobs.run(c, { kind: 'sculta-build', projectId, canvasId: body.canvasId, cancellable: true, message: messages.processing3dModel }, async ({ signal, progress }) => {
      const trace = new GenerationTrace(tracker, {
        workId: projectId,
        nodeType: 'stage3d',
        ctx,
        caller: 'ui',
        runScope: 'single_node',
      });
      try {
        const { buildScultaAsset } = await import('../media/sculta.ts');
        const result = await buildScultaAsset(store, projectId, {
          signal,
          onPersist: () => { trace.move('save'); progress(90, messages.savingAsset, false); },
          name: body.name,
          code: body.code,
          unit: body.unit,
          views: body.views,
          strict: body.strict,
          drawBlueprint: body.drawBlueprint,
          canvasId: body.canvasId,
        });
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: 'success',
          estimatedCostUsd: 0,
        });
        return result;
      } catch (error) {
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: signal.aborted ? 'cancelled' : 'failure',
          error,
          estimatedCostUsd: 0,
        });
        throw error;
      }
    }, 201);
  });

  api.post('/projects/:id/3d/sculta/render', async (c) => {
    const projectId = c.req.param('id');
    const body = (await c.req.json()) as {
      glbRelativePath: string;
      views?: 'quad' | 'front' | 'back' | 'right' | 'left' | 'top' | 'iso';
      outputName?: string;
      canvasId?: string;
    };
    if (!body?.glbRelativePath?.trim()) {
      return c.json({ error: 'glbRelativePath is required.' }, 400);
    }
    const ctx = extractRequestTrackingContext(c.req.raw);
    return jobs.run(c, { kind: 'sculta-render', projectId, canvasId: body.canvasId, cancellable: true, message: messages.processing3dModel }, async ({ signal, progress }) => {
      const trace = new GenerationTrace(tracker, {
        workId: projectId,
        nodeType: 'stage3d',
        ctx,
        caller: 'ui',
        runScope: 'single_node',
      });
      try {
        const { renderScultaGlbView } = await import('../media/sculta.ts');
        const result = await renderScultaGlbView(store, projectId, {
          signal,
          onPersist: () => { trace.move('save'); progress(90, messages.savingAsset, false); },
          glbRelativePath: body.glbRelativePath,
          views: body.views,
          outputName: body.outputName,
          canvasId: body.canvasId,
        });
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: 'success',
          estimatedCostUsd: 0,
        });
        return result;
      } catch (error) {
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: signal.aborted ? 'cancelled' : 'failure',
          error,
          estimatedCostUsd: 0,
        });
        throw error;
      }
    });
  });

  // ==================== LOCAL MINIMAX H3 ====================

  api.get('/local-h3/status', async (c) => {
    const refresh = c.req.query('refresh') === 'true';
    const report = await runLocalH3Doctor(repoRoot, { refresh });
    return c.json(report);
  });

  api.post('/local-h3/connect', async (c) => {
    await getInitialPolicy();
    if (!h3Enabled()) return unavailable(c);
    // fail-open: empty or malformed body falls back to default connection options
    const body = (await c.req.json().catch(() => ({}))) as ConnectLocalH3Input;
    const outcome = await connectLocalH3Provider(providers, repoRoot, body, h3Enabled);
    if (!outcome.ok) return outcome.unavailable ? unavailable(c) : c.json({ error: outcome.error }, outcome.status);
    return c.json({ provider: outcome.provider, report: outcome.report });
  });

  api.post('/local-h3/start', async (c) => {
    await getInitialPolicy();
    if (!h3Enabled()) return unavailable(c);
    try {
      const raw = await c.req.text();
      return c.json(startLocalH3(providers, raw.trim() ? JSON.parse(raw) : {}));
    } catch {
      return c.json({ error: 'Cannot start H3 setup. Check installation options and directory access.' }, 400);
    }
  });

  api.post('/local-h3/stop', async (c) => c.json({ stopped: await stopLocalH3(providers) }));
  api.post('/local-h3/cancel', (c) => c.json({ cancelled: cancelLocalH3(providers) }));

  api.get('/local-h3/logs', async (c) => {
    const status = getLocalH3LaunchStatus(providers);
    return c.json(status);
  });
}
