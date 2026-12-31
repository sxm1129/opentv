import { apiFetch, isCloudDomMarker } from './transport.ts';

export type StoryEntityKind = 'character' | 'scene' | 'prop';

export interface SeriesDamEntity {
  id: string;
  kind: StoryEntityKind;
  name: string;
  description: string;
  promptAnchor: string;
  voiceId?: string;
  referenceAssets: string[];
  updatedBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertSeriesDamEntityInput {
  id?: string;
  kind: StoryEntityKind;
  name: string;
  description?: string;
  promptAnchor?: string;
  voiceId?: string;
  referenceAssets?: string[];
}

export type ReviewStatus = 'draft' | 'in_review' | 'approved' | 'changes_requested';
export type PublicReviewStatusUpdate = 'approved' | 'changes_requested' | 'in_review';

export interface ReviewLinkSummary {
  id: string;
  projectId: string;
  title: string;
  assetRel: string;
  allowDownload: boolean;
  passwordProtected?: boolean;
  hasPassword?: boolean;
  status: ReviewStatus;
  expiresAt: string | null;
  revokedAt?: string | null;
  createdAt: string;
  commentCount?: number;
}

export interface CreateReviewLinkInput {
  title: string;
  assetRel: string;
  password?: string;
  expiryDays?: number;
  allowDownload: boolean;
}

export interface CreateReviewLinkResult {
  review: ReviewLinkSummary;
  token: string;
  shareUrl: string;
}

export interface ReviewComment {
  id: string | number;
  authorName: string;
  authorUserId?: string | null;
  timecodeMs: number;
  body: string;
  resolved?: boolean;
  createdAt: string;
}

export interface PublicReviewDetail {
  review: {
    id: string;
    title: string;
    allowDownload: boolean;
    status: ReviewStatus;
    expiresAt: string | null;
    videoUrl?: string;
    createdAt?: string;
  };
  comments: ReviewComment[];
  videoUrl?: string;
}

export interface AddPublicReviewCommentInput {
  authorName: string;
  timecodeMs: number;
  body: string;
  password?: string;
}

export class CloudStudioApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'CloudStudioApiError';
    this.status = status;
    this.code = code;
  }
}

async function readApiError(res: Response, fallback: string): Promise<CloudStudioApiError> {
  // fail-open: treat non-JSON error bodies as plain HTTP status failures.
  const data = (await res.clone().json().catch(() => null)) as {
    code?: unknown;
    error?: unknown;
    message?: unknown;
  } | null;
  const nestedError =
    data && typeof data.error === 'object' && data.error !== null
      ? (data.error as { code?: unknown; message?: unknown })
      : undefined;
  const rawCode = data?.code ?? nestedError?.code;
  const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : undefined;
  const rawMessage =
    typeof data?.message === 'string'
      ? data.message
      : typeof data?.error === 'string'
        ? data.error
        : typeof nestedError?.message === 'string'
          ? nestedError.message
          : undefined;
  return new CloudStudioApiError(rawMessage?.trim() || `${fallback} (${res.status})`, res.status, code);
}

function normalizeSeriesEntity(raw: unknown): SeriesDamEntity | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!id || !name) return null;
  const kind: StoryEntityKind =
    item.kind === 'scene' || item.kind === 'prop' ? item.kind : 'character';
  const refRaw = item.referenceAssets ?? item.reference_assets_json;
  const referenceAssets = Array.isArray(refRaw)
    ? refRaw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const promptAnchor =
    typeof item.promptAnchor === 'string'
      ? item.promptAnchor
      : typeof item.prompt_anchor === 'string'
        ? item.prompt_anchor
        : typeof item.visualPrompt === 'string'
          ? item.visualPrompt
          : '';
  const voiceRaw = item.voiceId ?? item.voice_id;
  return {
    id,
    kind,
    name,
    description: typeof item.description === 'string' ? item.description : '',
    promptAnchor,
    ...(typeof voiceRaw === 'string' && voiceRaw.trim() ? { voiceId: voiceRaw.trim() } : {}),
    referenceAssets,
    updatedBy:
      typeof item.updatedBy === 'string'
        ? item.updatedBy
        : typeof item.updated_by === 'string'
          ? item.updated_by
          : null,
    createdAt:
      typeof item.createdAt === 'string'
        ? item.createdAt
        : typeof item.created_at === 'string'
          ? item.created_at
          : undefined,
    updatedAt:
      typeof item.updatedAt === 'string'
        ? item.updatedAt
        : typeof item.updated_at === 'string'
          ? item.updated_at
          : undefined,
  };
}

export function safeReviewMediaUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (!URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
}

export function formatReviewTimecode(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export async function listSeriesDamEntities(signal?: AbortSignal): Promise<SeriesDamEntity[]> {
  if (!isCloudDomMarker()) return [];
  const res = await apiFetch('/cloud/series-entities', { cache: 'no-store', signal });
  if (!res.ok) throw await readApiError(res, 'Failed to load series entities');
  const data = (await res.json()) as { entities?: unknown[] };
  return Array.isArray(data.entities)
    ? data.entities.map(normalizeSeriesEntity).filter((item): item is SeriesDamEntity => item !== null)
    : [];
}

export async function createSeriesDamEntity(
  input: UpsertSeriesDamEntityInput,
): Promise<SeriesDamEntity> {
  const res = await apiFetch('/cloud/series-entities', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await readApiError(res, 'Failed to save series entity');
  const data = (await res.json()) as { entity?: unknown };
  const entity = normalizeSeriesEntity(data.entity);
  if (!entity) throw new CloudStudioApiError('Invalid series entity response', 502);
  return entity;
}

export async function updateSeriesDamEntity(
  id: string,
  input: Partial<UpsertSeriesDamEntityInput>,
): Promise<SeriesDamEntity> {
  const res = await apiFetch(`/cloud/series-entities/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await readApiError(res, 'Failed to update series entity');
  const data = (await res.json()) as { entity?: unknown };
  const entity = normalizeSeriesEntity(data.entity);
  if (!entity) throw new CloudStudioApiError('Invalid series entity response', 502);
  return entity;
}

export async function deleteSeriesDamEntity(id: string): Promise<void> {
  const res = await apiFetch(`/cloud/series-entities/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw await readApiError(res, 'Failed to delete series entity');
}

export async function listProjectReviews(
  projectId: string,
  signal?: AbortSignal,
): Promise<ReviewLinkSummary[]> {
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/reviews`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw await readApiError(res, 'Failed to load review links');
  const data = (await res.json()) as { reviews?: ReviewLinkSummary[] };
  return Array.isArray(data.reviews) ? data.reviews : [];
}

export async function createProjectReview(
  projectId: string,
  input: CreateReviewLinkInput,
): Promise<CreateReviewLinkResult> {
  const payload = {
    title: input.title,
    assetRel: input.assetRel,
    allowDownload: input.allowDownload,
    ...(input.password ? { password: input.password } : {}),
    ...(input.expiryDays !== undefined && Number.isFinite(input.expiryDays) && input.expiryDays > 0
      ? { expiresInHours: Math.min(24 * 365, Math.round(input.expiryDays * 24)) }
      : {}),
  };
  const res = await apiFetch(`/cloud/projects/${encodeURIComponent(projectId)}/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await readApiError(res, 'Failed to create review link');
  const data = (await res.json()) as {
    review: ReviewLinkSummary & { token?: string };
    token?: string;
    shareUrl?: string;
  };
  const token = data.token ?? data.review?.token ?? '';
  const shareUrl = data.shareUrl ?? (token ? `/review/${encodeURIComponent(token)}` : '');
  const { token: _omittedToken, ...review } = data.review;
  return { review, token, shareUrl };
}

export async function revokeProjectReview(projectId: string, reviewId: string): Promise<void> {
  const res = await apiFetch(
    `/cloud/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(reviewId)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw await readApiError(res, 'Failed to revoke review link');
}

function publicReviewHeaders(password?: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (password) headers['X-Review-Password'] = password;
  return headers;
}

export async function getPublicReview(
  token: string,
  options?: { password?: string; signal?: AbortSignal },
): Promise<PublicReviewDetail> {
  const res = await apiFetch(`/cloud/public/reviews/${encodeURIComponent(token)}`, {
    cache: 'no-store',
    headers: publicReviewHeaders(options?.password),
    signal: options?.signal,
  });
  if (!res.ok) throw await readApiError(res, 'Failed to load review');
  const data = (await res.json()) as PublicReviewDetail;
  const resolvedVideo = safeReviewMediaUrl(data.videoUrl ?? data.review?.videoUrl);
  return {
    review: {
      ...data.review,
      ...(resolvedVideo ? { videoUrl: resolvedVideo } : {}),
    },
    comments: Array.isArray(data.comments) ? data.comments : [],
    ...(resolvedVideo ? { videoUrl: resolvedVideo } : {}),
  };
}

export async function addPublicReviewComment(
  token: string,
  input: AddPublicReviewCommentInput,
): Promise<ReviewComment> {
  const res = await apiFetch(`/cloud/public/reviews/${encodeURIComponent(token)}/comments`, {
    method: 'POST',
    headers: publicReviewHeaders(input.password, 'application/json'),
    body: JSON.stringify({
      authorName: input.authorName,
      timecodeMs: Math.max(0, Math.round(input.timecodeMs)),
      body: input.body,
    }),
  });
  if (!res.ok) throw await readApiError(res, 'Failed to post review comment');
  const data = (await res.json()) as { comment?: ReviewComment } & Partial<ReviewComment>;
  if (data.comment) return data.comment;
  return {
    id: data.id ?? `${Date.now()}`,
    authorName: data.authorName ?? input.authorName,
    timecodeMs: data.timecodeMs ?? Math.max(0, Math.round(input.timecodeMs)),
    body: data.body ?? input.body,
    createdAt: data.createdAt ?? new Date().toISOString(),
  };
}

export async function updatePublicReviewStatus(
  token: string,
  status: PublicReviewStatusUpdate,
  password?: string,
): Promise<ReviewStatus> {
  const res = await apiFetch(`/cloud/public/reviews/${encodeURIComponent(token)}/status`, {
    method: 'PATCH',
    headers: publicReviewHeaders(password, 'application/json'),
    body: JSON.stringify({ status }),
  });
  if (!res.ok) throw await readApiError(res, 'Failed to update review status');
  const data = (await res.json()) as { status?: ReviewStatus; review?: { status?: ReviewStatus } };
  return data.status ?? data.review?.status ?? status;
}
