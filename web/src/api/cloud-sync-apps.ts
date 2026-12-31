import { apiFetch, isCloudDomMarker, withCloudIdempotency } from './transport.ts';
import type {
  AssetManifestEntry,
  PublishedTemplateDetail,
  PublishedTemplateSummary,
  SyncDiffResult,
  TemplateAppRun,
  TemplateInputField,
  TemplateVisibility,
} from '../../../shared/sync-and-apps.ts';

export interface ProjectSyncManifest {
  projectId: string;
  syncRevision: number;
  canvasSha256: string | null;
  lastSyncedAt?: string | null;
  assets: AssetManifestEntry[];
}

export interface ProjectSyncDiffResponse extends SyncDiffResult {
  projectId: string;
  syncRevision: number;
}

export interface DedupAssetInput {
  rel: string;
  sha256: string;
}

export interface DedupAssetResponse {
  deduped: boolean;
  rel: string;
  sha256: string;
  sizeBytes: number;
  versionId: string;
}

export interface AckProjectSyncInput {
  expectedRevision?: number;
  canvasSha256?: string | null;
  clientId?: string;
}

export interface AckProjectSyncResponse {
  projectId: string;
  syncRevision: number;
  canvasSha256: string | null;
  lastSyncedAt: string;
}

export interface ListTemplatesParams {
  appMode?: boolean;
  category?: string;
  scope?: 'workspace' | 'all';
}

export interface PublishCloudTemplateInput {
  title: string;
  summary?: string;
  category: string;
  visibility: TemplateVisibility;
  appMode: boolean;
  revenueShareBps: number;
  inputSchema: TemplateInputField[];
  coverAssetRel?: string | null;
  canvas: Record<string, unknown>;
}

export interface PublishCloudTemplateResponse {
  template: PublishedTemplateSummary;
  strippedCount: number;
}

export interface RunTemplateAppResponse {
  run: TemplateAppRun;
  materializedCanvas: Record<string, unknown>;
  createdProjectId?: string;
  canvasId?: string;
}

export class CloudSyncAppsApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'CloudSyncAppsApiError';
    this.status = status;
    this.code = code;
  }
}

async function readApiError(res: Response, fallback: string): Promise<CloudSyncAppsApiError> {
  // fail-open: fall back to HTTP status text when error body is not JSON.
  const body = (await res.clone().json().catch(() => null)) as {
    code?: unknown;
    error?: unknown;
    message?: unknown;
  } | null;
  const nested =
    body && typeof body.error === 'object' && body.error !== null
      ? (body.error as { code?: unknown; message?: unknown })
      : undefined;
  const rawCode = body?.code ?? nested?.code;
  const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : undefined;
  const rawMsg =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
        ? body.error
        : typeof nested?.message === 'string'
          ? nested.message
          : undefined;
  return new CloudSyncAppsApiError(rawMsg?.trim() || `${fallback} (${res.status})`, res.status, code);
}

export function formatShareBpsPercent(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0%';
  const pct = bps / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`;
}

export function formatMicroCnyCompact(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!/^-?\d+$/.test(trimmed)) return '0.00';
  const micro = BigInt(trimmed);
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const whole = abs / 1_000_000n;
  const frac = ((abs % 1_000_000n) / 10_000n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

export async function getProjectSyncManifest(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectSyncManifest> {
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/sync/manifest`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw await readApiError(res, 'Failed to load sync manifest');
  const data = (await res.json()) as Partial<ProjectSyncManifest>;
  return {
    projectId: typeof data.projectId === 'string' ? data.projectId : projectId,
    syncRevision: typeof data.syncRevision === 'number' ? data.syncRevision : 0,
    canvasSha256: typeof data.canvasSha256 === 'string' ? data.canvasSha256 : null,
    lastSyncedAt: typeof data.lastSyncedAt === 'string' ? data.lastSyncedAt : null,
    assets: Array.isArray(data.assets) ? data.assets : [],
  };
}

export async function diffProjectSync(
  projectId: string,
  assets: readonly AssetManifestEntry[],
  signal?: AbortSignal,
): Promise<ProjectSyncDiffResponse> {
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/sync/diff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      assets: assets.map(({ rel, sha256, sizeBytes }) => ({ rel, sha256, sizeBytes })),
    }),
    signal,
  });
  if (!res.ok) throw await readApiError(res, 'Failed to compute sync diff');
  const data = (await res.json()) as Partial<ProjectSyncDiffResponse>;
  return {
    projectId: typeof data.projectId === 'string' ? data.projectId : projectId,
    syncRevision: typeof data.syncRevision === 'number' ? data.syncRevision : 0,
    missingOnCloud: Array.isArray(data.missingOnCloud) ? data.missingOnCloud : [],
    missingOnLocal: Array.isArray(data.missingOnLocal) ? data.missingOnLocal : [],
    unchanged: Array.isArray(data.unchanged) ? data.unchanged : [],
    reusableBySha256: Array.isArray(data.reusableBySha256) ? data.reusableBySha256 : [],
  };
}

export async function dedupProjectAsset(
  projectId: string,
  input: DedupAssetInput,
): Promise<DedupAssetResponse> {
  const init = withCloudIdempotency({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/sync/dedup`, init);
  if (!res.ok) throw await readApiError(res, 'Failed to reuse asset by SHA-256');
  return (await res.json()) as DedupAssetResponse;
}

export async function ackProjectSync(
  projectId: string,
  input: AckProjectSyncInput,
): Promise<AckProjectSyncResponse> {
  const init = withCloudIdempotency({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(typeof input.expectedRevision === 'number' ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.canvasSha256 ? { canvasSha256: input.canvasSha256 } : {}),
      ...(input.clientId ? { clientId: input.clientId } : {}),
    }),
  });
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/sync/ack`, init);
  if (!res.ok) throw await readApiError(res, 'Failed to acknowledge sync revision');
  return (await res.json()) as AckProjectSyncResponse;
}

export async function listCloudTemplates(
  params?: ListTemplatesParams,
  signal?: AbortSignal,
): Promise<PublishedTemplateSummary[]> {
  if (!isCloudDomMarker()) return [];
  const query = new URLSearchParams();
  if (params?.appMode) query.set('appMode', '1');
  if (params?.category && params.category.trim()) query.set('category', params.category.trim());
  if (params?.scope === 'workspace') query.set('scope', 'workspace');
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const res = await apiFetch(`/cloud/templates${suffix}`, { cache: 'no-store', signal });
  if (!res.ok) throw await readApiError(res, 'Failed to load templates');
  const data = (await res.json()) as { templates?: PublishedTemplateSummary[] };
  return Array.isArray(data.templates) ? data.templates : [];
}

export async function getCloudTemplate(
  id: string,
  signal?: AbortSignal,
): Promise<PublishedTemplateDetail> {
  const res = await apiFetch(`/cloud/templates/${encodeURIComponent(id)}`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw await readApiError(res, 'Failed to load template');
  const data = (await res.json()) as { template?: PublishedTemplateDetail };
  if (!data.template) throw new CloudSyncAppsApiError('Invalid template response', 502);
  return data.template;
}

export async function publishCloudTemplate(
  input: PublishCloudTemplateInput,
): Promise<PublishCloudTemplateResponse> {
  const init = withCloudIdempotency({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const res = await apiFetch('/cloud/templates', init);
  if (!res.ok) throw await readApiError(res, 'Failed to publish template');
  return (await res.json()) as PublishCloudTemplateResponse;
}

export async function deleteCloudTemplate(id: string): Promise<void> {
  const res = await apiFetch(`/cloud/templates/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw await readApiError(res, 'Failed to delete template');
}

export async function runCloudTemplateApp(
  id: string,
  inputs: Record<string, string | number>,
  options?: { createProject?: boolean },
): Promise<RunTemplateAppResponse> {
  const payload: { inputs: Record<string, string | number>; createProject?: boolean } = { inputs };
  if (typeof options?.createProject === 'boolean') {
    payload.createProject = options.createProject;
  }
  const init = withCloudIdempotency({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const res = await apiFetch(`/cloud/templates/${encodeURIComponent(id)}/run`, init);
  if (!res.ok) throw await readApiError(res, 'Failed to run AI App');
  return (await res.json()) as RunTemplateAppResponse;
}
