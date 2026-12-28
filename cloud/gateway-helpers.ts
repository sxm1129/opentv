import type { CloudUploadLimiter } from '../server/cloud-contracts.ts';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import type { ModelModality } from '../shared/types.ts';
import { quoteOperation } from './billing/quote.ts';

const API = standaloneApiPrefix;
const MAX_PROJECT_CREATE_JSON_BYTES = 64 * 1024;
const SESSION_SSE_RE = /^\/projects\/[^/]+\/agent\/sessions\/[^/]+\/events$/;
const STATIC_EXT_RE = /\.(?:js|mjs|css|map|png|jpg|jpeg|webp|gif|svg|ico|woff|woff2|ttf|json|txt|webmanifest|xml|mp4|webm)$/i;
const API_LOWER = API.toLowerCase();

export function isApiOrControlPath(pathname: string): boolean {
  return (
    pathname === API || pathname.startsWith(`${API}/`) ||
    pathname === '/auth' || pathname.startsWith('/auth/') ||
    pathname === '/mcp' || pathname.startsWith('/mcp/')
  );
}

export function isHtmlNavigation(req: Request, pathname: string): boolean {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (isApiOrControlPath(pathname)) return false;
  return !pathname.startsWith('/assets/') && !STATIC_EXT_RE.test(pathname);
}

export function needsProjectOwnershipSync(pathname: string): boolean {
  return (
    pathname === `${API}/projects` || pathname.startsWith(`${API}/projects/`) ||
    pathname === `${API}/assets` || pathname.startsWith(`${API}/assets/`) ||
    pathname === `${API}/events` || pathname === `${API}/jobs` || pathname.startsWith(`${API}/jobs/`) ||
    pathname.startsWith(`${API}/remake`) || pathname.startsWith(`${API}/interactive`) ||
    pathname === '/' || pathname.startsWith('/projects/')
  );
}

export function needsCredentialPrefetch(pathname: string): boolean {
  return (
    pathname.startsWith(`${API}/models`) || pathname.startsWith(`${API}/providers`) ||
    pathname.startsWith(`${API}/projects`) || pathname.startsWith(`${API}/remake`) ||
    pathname.startsWith(`${API}/interactive`)
  );
}

export function trackAbortController(
  bySession: Map<string, Set<AbortController>>,
  byUser: Map<string, Set<AbortController>>,
  sessionId: string,
  userId: string,
  ctrl: AbortController,
): () => void {
  let sSet = bySession.get(sessionId);
  if (!sSet) { sSet = new Set(); bySession.set(sessionId, sSet); }
  sSet.add(ctrl);
  let uSet = byUser.get(userId);
  if (!uSet) { uSet = new Set(); byUser.set(userId, uSet); }
  uSet.add(ctrl);
  return () => {
    const s = bySession.get(sessionId);
    if (s) { s.delete(ctrl); if (s.size === 0) bySession.delete(sessionId); }
    const u = byUser.get(userId);
    if (u) { u.delete(ctrl); if (u.size === 0) byUser.delete(userId); }
  };
}

export function normalizeGatewayPathname(rawPathname: string): { path: string; encodedControl: boolean } | undefined {
  let decodedUri: string;
  let decodedAll: string;
  try {
    decodedUri = decodeURI(rawPathname);
    decodedAll = decodeURIComponent(rawPathname);
  } catch {
    // fail-open: reject malformed percent-encoding as non-existent route.
    return undefined;
  }
  if (decodedAll.includes('\0') || decodedAll.includes('\\') || decodedAll.includes('//')) return undefined;
  if (decodedAll.split('/').some((seg) => seg === '.' || seg === '..')) return undefined;
  const trimmed = decodedAll.length > 1 && decodedAll.endsWith('/') ? decodedAll.slice(0, -1) : decodedAll;
  const lower = trimmed.toLowerCase();
  const isControl =
    lower === API_LOWER || lower.startsWith(`${API_LOWER}/`) ||
    lower === '/auth' || lower.startsWith('/auth/') ||
    lower === '/mcp' || lower.startsWith('/mcp/');
  const encodedControl =
    isControl && (
      decodedUri !== rawPathname ||
      decodedAll !== rawPathname ||
      (!trimmed.startsWith(API) && !trimmed.startsWith('/auth') && !trimmed.startsWith('/mcp'))
    );
  return { path: trimmed, encodedControl };
}

export function isSsePath(pathname: string): boolean {
  if (pathname === `${API}/events`) return true;
  return pathname.startsWith(`${API}/`) && SESSION_SSE_RE.test(pathname.slice(API.length));
}

export async function readBoundedProjectCreateJson(
  req: Request,
): Promise<{ tooLarge: true } | { tooLarge: false; body: unknown }> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > MAX_PROJECT_CREATE_JSON_BYTES) return { tooLarge: true };
  }
  const cloned = req.clone();
  if (!cloned.body) return { tooLarge: false, body: undefined };
  const reader = cloned.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PROJECT_CREATE_JSON_BYTES) {
        // fail-open: abort oversized clone stream immediately to cap heap.
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return { tooLarge: false, body: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) };
  } catch {
    // fail-open: let core handler reject malformed JSON syntax.
    return { tooLarge: false, body: undefined };
  }
}

export class BoundedUploadLimiter implements CloudUploadLimiter {
  private globalActive = 0;
  private readonly scopeActive = new Map<string, number>();
  private readonly maxGlobal: number;
  private readonly maxPerScope: number;

  constructor(maxGlobal = 8, maxPerScope = 2) {
    this.maxGlobal = maxGlobal;
    this.maxPerScope = maxPerScope;
  }

  async acquire(scopeKey: string, _maxBytes: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const curScope = this.scopeActive.get(scopeKey) ?? 0;
    if (this.globalActive >= this.maxGlobal || curScope >= this.maxPerScope) {
      throw Object.assign(new Error('Too many concurrent uploads'), { status: 429, code: 'upload_capacity_reached' });
    }
    this.globalActive += 1;
    this.scopeActive.set(scopeKey, curScope + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.globalActive = Math.max(0, this.globalActive - 1);
      const next = (this.scopeActive.get(scopeKey) ?? 1) - 1;
      if (next <= 0) this.scopeActive.delete(scopeKey);
      else this.scopeActive.set(scopeKey, next);
    };
  }
}

export function resolveCloudBillingResolution(modelId: string, resolution: string | undefined): string | undefined {
  const id = modelId.trim();
  const normalized = resolution?.trim().toUpperCase();
  if (id === 'lf/minimax-h3-image-pro') return normalized === '4K' ? '4K' : '2K';
  if (normalized) return resolution!.trim();
  if (id === 'lf/volcengine-enhance-video-standard') return '1080P';
  return undefined;
}

export function computeTextActualMicroFromUsage(
  modelId: string,
  modality: ModelModality,
  metadata: Record<string, unknown> | undefined,
): bigint | undefined {
  if (modality !== 'text' || !metadata?.usage || typeof metadata.usage !== 'object') return undefined;
  const usage = metadata.usage as { promptTokens?: unknown; completionTokens?: unknown };
  const inTok = typeof usage.promptTokens === 'number' && Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0 ? usage.promptTokens : undefined;
  const outTok = typeof usage.completionTokens === 'number' && Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0 ? usage.completionTokens : undefined;
  if (inTok === undefined && outTok === undefined) return undefined;
  try {
    return quoteOperation({ modelId, modality: 'text', maxInputTokens: inTok ?? 0, maxOutputTokens: outTok ?? 0 }).estimateMicro;
  } catch {
    // fail-open: fall back to estimate_micro if usage cannot be quoted cleanly.
    return undefined;
  }
}
