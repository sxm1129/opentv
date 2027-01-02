import { apiFetch, apiUrl } from './transport.ts';

export type CollabSyncStatus = 'connected' | 'syncing' | 'offline';
export type CollabCollection = 'nodes' | 'edges' | 'meta';
export type CollabMemberRole = 'owner' | 'editor' | 'viewer';

export interface CollabCursor {
  x: number;
  y: number;
}

export interface CollabPresencePeer {
  actorId: string;
  displayName: string;
  role?: CollabMemberRole;
  color: string;
  cursor?: CollabCursor | null;
  selectedNodeIds?: string[];
  updatedAt?: number | string;
  activeTool?: string;
}

export interface CollabCrdtOp {
  opId: string;
  actorId: string;
  clock: number;
  collection: CollabCollection;
  key: string;
  value?: unknown;
  deleted?: boolean;
  ts?: number;
}

export interface CollabStateResponse {
  projectId: string;
  canvasId: string;
  serverSeq: number;
  stateVector: Record<string, number>;
  doc?: Record<string, unknown>;
  canvas?: Record<string, unknown>;
  presence: CollabPresencePeer[];
  lastCompactedSeq?: number;
  opsReplayed?: number;
}

export interface CollabOpsResult {
  accepted: number;
  duplicated?: number;
  acceptedOpIds?: string[];
  serverSeq: number;
  stateVector: Record<string, number>;
  presence?: CollabPresencePeer[];
  lastCompactedSeq?: number;
  opsReplayed?: number;
}

export interface CollabCompactResult {
  projectId: string;
  canvasId: string;
  compacted: boolean;
  lastSeq: number;
  opsReplayed: number;
}

export interface CollabPresenceInput {
  actorId?: string;
  displayName?: string;
  color?: string;
  cursor?: CollabCursor | null;
  selectedNodeIds?: string[];
}

export interface CollabEventStreamHandlers {
  sinceSeq?: number;
  signal?: AbortSignal;
  onOps?: (payload: { serverSeq?: number; ops: CollabCrdtOp[] }) => void;
  onPresence?: (presence: CollabPresencePeer[]) => void;
  onOpen?: () => void;
  onError?: (err: Event | Error) => void;
  createEventSource?: (url: string, init?: EventSourceInit) => EventSourceLike;
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent | Event) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent | Event) => void): void;
  close(): void;
}

export class CollabApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'CollabApiError';
    this.status = status;
    this.code = code;
  }
}

const MAX_COORD = 100_000;
const MAX_DISPLAY_NAME = 40;
const MAX_SELECTED_IDS = 50;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const ABS_PATH_RE = /(?:\/Users\/|\/home\/|\/var\/|[A-Za-z]:\\)\S+/g;

function clampCoord(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.max(-MAX_COORD, Math.min(MAX_COORD, Math.round(raw * 10) / 10));
}

function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Peer';
  const cleaned = raw
    .replaceAll(EMAIL_RE, '')
    .replaceAll(ABS_PATH_RE, '')
    .replaceAll(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, MAX_DISPLAY_NAME);
  return cleaned || 'Peer';
}

function sanitizeColor(raw: unknown): string {
  if (typeof raw === 'string' && HEX_COLOR_RE.test(raw.trim())) {
    return raw.trim();
  }
  return 'var(--otv-accent)';
}

function sanitizeRole(raw: unknown): CollabMemberRole {
  return raw === 'owner' || raw === 'editor' ? raw : 'viewer';
}

export function sanitizeClientPresencePeer(raw: unknown): CollabPresencePeer | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const actorId = typeof item.actorId === 'string' ? item.actorId.trim().slice(0, 128) : '';
  if (!actorId) return null;

  let cursor: CollabCursor | null = null;
  if (item.cursor && typeof item.cursor === 'object') {
    const c = item.cursor as Record<string, unknown>;
    const x = clampCoord(c.x);
    const y = clampCoord(c.y);
    if (x !== null && y !== null) cursor = { x, y };
  }

  const selectedNodeIds = Array.isArray(item.selectedNodeIds)
    ? item.selectedNodeIds
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 128)
        .slice(0, MAX_SELECTED_IDS)
    : undefined;

  const role = item.role === 'owner' || item.role === 'editor' || item.role === 'viewer'
    ? sanitizeRole(item.role)
    : undefined;
  return {
    actorId,
    displayName: sanitizeDisplayName(item.displayName),
    ...(role ? { role } : {}),
    color: sanitizeColor(item.color),
    cursor,
    ...(selectedNodeIds ? { selectedNodeIds } : {}),
    ...(typeof item.updatedAt === 'number' || typeof item.updatedAt === 'string'
      ? { updatedAt: item.updatedAt }
      : {}),
    ...(typeof item.activeTool === 'string' ? { activeTool: item.activeTool.slice(0, 32) } : {}),
  };
}

export function buildCollabPath(
  projectId: string,
  canvasId: string,
  suffix: 'state' | 'ops' | 'presence' | 'events' | 'compact',
): string {
  return `/cloud/collab/${encodeURIComponent(projectId)}/${encodeURIComponent(canvasId)}/${suffix}`;
}

export function buildCollabEventsUrl(
  projectId: string,
  canvasId: string,
  sinceSeq?: number,
): string {
  const base = apiUrl(buildCollabPath(projectId, canvasId, 'events'));
  if (sinceSeq !== undefined && Number.isFinite(sinceSeq) && sinceSeq >= 0) {
    return `${base}?sinceSeq=${encodeURIComponent(String(Math.floor(sinceSeq)))}`;
  }
  return base;
}

async function readCollabError(res: Response, fallback: string): Promise<CollabApiError> {
  const data = (await res.clone().json().catch(() => null)) as { // fail-open: treat non-JSON error bodies as plain HTTP status errors.
    code?: unknown;
    error?: unknown;
    message?: unknown;
  } | null;
  const nested =
    data && typeof data.error === 'object' && data.error !== null
      ? (data.error as { code?: unknown; message?: unknown })
      : undefined;
  const rawCode = data?.code ?? nested?.code;
  const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : undefined;
  const rawMsg =
    typeof data?.message === 'string'
      ? data.message
      : typeof data?.error === 'string'
        ? data.error
        : typeof nested?.message === 'string'
          ? nested.message
          : undefined;
  return new CollabApiError(rawMsg?.trim() || `${fallback} (${res.status})`, res.status, code);
}

function normalizePresenceList(raw: unknown): CollabPresencePeer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(sanitizeClientPresencePeer)
    .filter((entry): entry is CollabPresencePeer => entry !== null);
}

export async function getCollabState(
  projectId: string,
  canvasId: string,
  signal?: AbortSignal,
): Promise<CollabStateResponse> {
  const res = await apiFetch(buildCollabPath(projectId, canvasId, 'state'), {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw await readCollabError(res, 'Failed to load collab state');
  const data = (await res.json()) as Record<string, unknown>;
  const serverSeq = typeof data.serverSeq === 'number' && Number.isFinite(data.serverSeq) ? data.serverSeq : 0;
  const stateVector =
    data.stateVector && typeof data.stateVector === 'object' && !Array.isArray(data.stateVector)
      ? (data.stateVector as Record<string, number>)
      : {};
  return {
    projectId: typeof data.projectId === 'string' ? data.projectId : projectId,
    canvasId: typeof data.canvasId === 'string' ? data.canvasId : canvasId,
    serverSeq,
    stateVector,
    ...(data.doc && typeof data.doc === 'object' ? { doc: data.doc as Record<string, unknown> } : {}),
    ...(data.canvas && typeof data.canvas === 'object' ? { canvas: data.canvas as Record<string, unknown> } : {}),
    presence: normalizePresenceList(data.presence),
    ...(typeof data.lastCompactedSeq === 'number' && Number.isFinite(data.lastCompactedSeq)
      ? { lastCompactedSeq: data.lastCompactedSeq }
      : {}),
    ...(typeof data.opsReplayed === 'number' && Number.isFinite(data.opsReplayed)
      ? { opsReplayed: data.opsReplayed }
      : {}),
  };
}

export async function postCollabOps(
  projectId: string,
  canvasId: string,
  ops: readonly CollabCrdtOp[],
  signal?: AbortSignal,
): Promise<CollabOpsResult> {
  const res = await apiFetch(buildCollabPath(projectId, canvasId, 'ops'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ops }),
    signal,
  });
  if (!res.ok) throw await readCollabError(res, 'Failed to submit collab ops');
  const data = (await res.json()) as Record<string, unknown>;
  return {
    accepted: typeof data.accepted === 'number' && Number.isFinite(data.accepted) ? data.accepted : ops.length,
    ...(typeof data.duplicated === 'number' && Number.isFinite(data.duplicated) ? { duplicated: data.duplicated } : {}),
    ...(Array.isArray(data.acceptedOpIds)
      ? { acceptedOpIds: data.acceptedOpIds.filter((id): id is string => typeof id === 'string') }
      : {}),
    serverSeq: typeof data.serverSeq === 'number' && Number.isFinite(data.serverSeq) ? data.serverSeq : 0,
    stateVector:
      data.stateVector && typeof data.stateVector === 'object' && !Array.isArray(data.stateVector)
        ? (data.stateVector as Record<string, number>)
        : {},
    ...(Array.isArray(data.presence) ? { presence: normalizePresenceList(data.presence) } : {}),
    ...(typeof data.lastCompactedSeq === 'number' && Number.isFinite(data.lastCompactedSeq)
      ? { lastCompactedSeq: data.lastCompactedSeq }
      : {}),
    ...(typeof data.opsReplayed === 'number' && Number.isFinite(data.opsReplayed)
      ? { opsReplayed: data.opsReplayed }
      : {}),
  };
}

export async function compactCollabCanvas(
  projectId: string,
  canvasId: string,
  signal?: AbortSignal,
): Promise<CollabCompactResult> {
  const res = await apiFetch(buildCollabPath(projectId, canvasId, 'compact'), {
    method: 'POST',
    signal,
  });
  if (!res.ok) throw await readCollabError(res, 'Failed to compact collab canvas');
  const data = (await res.json()) as Record<string, unknown>;
  return {
    projectId: typeof data.projectId === 'string' ? data.projectId : projectId,
    canvasId: typeof data.canvasId === 'string' ? data.canvasId : canvasId,
    compacted: data.compacted === true,
    lastSeq: typeof data.lastSeq === 'number' && Number.isFinite(data.lastSeq) ? data.lastSeq : 0,
    opsReplayed: typeof data.opsReplayed === 'number' && Number.isFinite(data.opsReplayed) ? data.opsReplayed : 0,
  };
}

export async function upsertCollabPresence(
  projectId: string,
  canvasId: string,
  input: CollabPresenceInput,
  signal?: AbortSignal,
): Promise<CollabPresencePeer[]> {
  const payload = {
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.displayName !== undefined ? { displayName: sanitizeDisplayName(input.displayName) } : {}),
    ...(input.color ? { color: input.color } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.selectedNodeIds ? { selectedNodeIds: input.selectedNodeIds.slice(0, MAX_SELECTED_IDS) } : {}),
  };
  const res = await apiFetch(buildCollabPath(projectId, canvasId, 'presence'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw await readCollabError(res, 'Failed to update collab presence');
  const data = (await res.json()) as { presence?: unknown };
  return normalizePresenceList(data.presence);
}

export async function deleteCollabPresence(
  projectId: string,
  canvasId: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetch(buildCollabPath(projectId, canvasId, 'presence'), {
    method: 'DELETE',
    signal,
  });
  if (!res.ok) throw await readCollabError(res, 'Failed to remove collab presence');
}

function safeParseJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch { // fail-open: ignore malformed SSE frames so the stream stays alive.
    return null;
  }
}

export function openCollabEventStream(
  projectId: string,
  canvasId: string,
  handlers: CollabEventStreamHandlers,
): () => void {
  if (handlers.signal?.aborted) return () => {};
  const factory =
    handlers.createEventSource ??
    (typeof EventSource === 'function'
      ? (url: string, init?: EventSourceInit) => new EventSource(url, init)
      : null);
  if (!factory) {
    handlers.onError?.(new Error('EventSource unavailable'));
    return () => {};
  }

  const url = buildCollabEventsUrl(projectId, canvasId, handlers.sinceSeq);
  const es = factory(url, { withCredentials: true });
  let closed = false;

  const handleOpen = () => {
    if (!closed) handlers.onOpen?.();
  };
  const handleOps = (ev: MessageEvent | Event) => {
    if (closed) return;
    const data = safeParseJson((ev as MessageEvent).data);
    if (!data) return;
    const ops = Array.isArray(data.ops) ? (data.ops as CollabCrdtOp[]) : [];
    const serverSeq = typeof data.serverSeq === 'number' && Number.isFinite(data.serverSeq) ? data.serverSeq : undefined;
    handlers.onOps?.({ serverSeq, ops });
  };
  const handlePresence = (ev: MessageEvent | Event) => {
    if (closed) return;
    const data = safeParseJson((ev as MessageEvent).data);
    if (!data) return;
    handlers.onPresence?.(normalizePresenceList(data.presence));
  };
  const handleError = (ev: MessageEvent | Event) => {
    if (!closed) handlers.onError?.(ev);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    es.removeEventListener('open', handleOpen);
    es.removeEventListener('ops', handleOps);
    es.removeEventListener('presence', handlePresence);
    es.removeEventListener('error', handleError);
    handlers.signal?.removeEventListener('abort', close);
    es.close();
  };

  es.addEventListener('open', handleOpen);
  es.addEventListener('ops', handleOps);
  es.addEventListener('presence', handlePresence);
  es.addEventListener('error', handleError);
  handlers.signal?.addEventListener('abort', close, { once: true });

  return close;
}
