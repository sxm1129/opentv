import { BRAND } from '../../../../shared/brand.ts';
import React, { useEffect, useState } from 'react';
import { DEFAULT_STUDIO_ORIGIN, type StudioDeepLink } from './editing.tsx';
import briefCyberImg from './assets/brief-cyber.jpg';
import briefGuofengImg from './assets/brief-guofeng.jpg';
import briefNoirImg from './assets/brief-noir.jpg';
import briefStage3dImg from './assets/brief-stage3d.jpg';

export interface DshToolBlockLike {
  callId?: string;
  kind?: string;
  isError?: boolean;
  error?: { name?: string; code?: string; message?: string };
  argsRaw?: string;
  call?: { argsRaw?: string; toolName?: string };
  content?: Array<{ type?: string; text?: string }>;
}

export interface DshToolViewProps {
  callId?: string;
  toolName?: string;
  block?: DshToolBlockLike;
  inspect?: () => void;
  studioOrigin?: string;
  onOpenStudio?: (deepLink?: StudioDeepLink | null) => void;
}

export type ToolRunState = 'running' | 'ok' | 'error' | 'stopped';

export interface ParsedToolCall {
  callId: string;
  done: boolean;
  state: ToolRunState;
  args: Record<string, any>;
  result: Record<string, any> | null;
  rawText: string;
  errorText: string | null;
}

function tryParseJsonObject(raw: string): Record<string, any> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, any>;
    }
  } catch {
    // Try extracting the last balanced JSON object block if text wraps JSON.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(trimmed.slice(start, end + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, any>;
        }
      } catch { // fail-open: malformed JSON slice returns null so caller keeps raw text
        return null;
      }
    }
  }
  return null;
}

export function parseToolBlock(callId?: string, block?: DshToolBlockLike): ParsedToolCall {
  const safeBlock = block ?? {};
  const done = 'kind' in safeBlock;
  const state: ToolRunState = !done
    ? 'running'
    : safeBlock.error?.code === 'interrupted'
      ? 'stopped'
      : safeBlock.isError
        ? 'error'
        : 'ok';
  const argsRaw = (done ? safeBlock.call?.argsRaw : safeBlock.argsRaw) ?? '';
  const args = tryParseJsonObject(argsRaw) ?? {};

  const parts: string[] = [];
  if (done && Array.isArray(safeBlock.content)) {
    for (const item of safeBlock.content) {
      if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
  }
  const rawText = parts.join('\n').trim();
  const result = done ? tryParseJsonObject(rawText) : null;
  const errorText =
    state === 'error'
      ? (result?.error as string) ||
        safeBlock.error?.message ||
        rawText.split('\n')[0] ||
        '工具执行失败'
      : null;

  return {
    callId: callId || safeBlock.callId || '',
    done,
    state,
    args,
    result,
    rawText,
    errorText,
  };
}

export function resolveMediaUrl(
  rawUrl: string | undefined,
  studioOrigin: string,
  projectId?: string,
  relativePath?: string,
): string | undefined {
  const origin = (studioOrigin || DEFAULT_STUDIO_ORIGIN).replace(/\/+$/, '');
  if (rawUrl && typeof rawUrl === 'string') {
    const trimmed = rawUrl.trim();
    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('data:')) {
      return trimmed;
    }
    if (trimmed.startsWith('/')) {
      return `${origin}${trimmed}`;
    }
  }
  if (projectId && relativePath) {
    return `${origin}/api/projects/${encodeURIComponent(projectId)}/assets/file?path=${encodeURIComponent(relativePath)}`;
  }
  return undefined;
}

function formatCost(cost: unknown): string | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return null;
  if (cost <= 0) return '$0';
  return `$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`;
}

async function submitInteractiveCard(
  callId: string,
  toolName: string,
  payload: Record<string, unknown>,
  cancelled = false,
): Promise<boolean> {
  try {
    const res = await fetch('/opentv-dsh/card-submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId, toolName, payload, cancelled }),
    });
    return res.ok;
  } catch { // fail-open: submit failure returns false so card UI stays retryable
    return false;
  }
}

interface LiveProgressSnapshot {
  jobs?: { jobs?: Array<{ id?: string; status?: string; progress?: number; nodeId?: string; label?: string }> };
  h3Launch?: { running?: boolean; progressPercent?: number; progressDetail?: string };
}

function useLiveProgress(active: boolean): LiveProgressSnapshot | null {
  const [snap, setSnap] = useState<LiveProgressSnapshot | null>(null);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch('/opentv-dsh/live-progress', { cache: 'no-store' });
        if (!res.ok || !alive) return;
        const data = (await res.json()) as LiveProgressSnapshot;
        if (alive) setSnap(data);
      } catch {
        // fail-open: ignore transient network errors while polling
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2400);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active]);
  return snap;
}

const BRIEF_STYLES = [
  {
    id: 'cyber',
    label: '赛博霓虹',
    sub: '雨夜霓虹 · 高反差',
    image: briefCyberImg,
    gradient: 'linear-gradient(135deg, #0ea5e9 0%, #312e81 60%, #09090b 100%)',
  },
  {
    id: 'guofeng',
    label: '国风漫剧',
    sub: '国潮光影 · 东方美学',
    image: briefGuofengImg,
    gradient: 'linear-gradient(135deg, #10b981 0%, #134e4a 58%, #0f172a 100%)',
  },
  {
    id: 'noir',
    label: '都市悬疑',
    sub: '暗调雨巷 · 电影质感',
    image: briefNoirImg,
    gradient: 'linear-gradient(135deg, #f59e0b 0%, #451a03 55%, #09090b 100%)',
  },
  {
    id: 'stage3d',
    label: '3D 实拍预演',
    sub: '片场机位 · 运镜重绘',
    image: briefStage3dImg,
    gradient: 'linear-gradient(135deg, #a855f7 0%, #3b0764 58%, #09090b 100%)',
  },
] as const;

const BRIEF_ROUTES = [
  { id: 'local-h3', label: '本地 MiniMax H3', badge: '$0', desc: '本机 Metal 免费推理' },
  { id: 'cloud-fast', label: '云端极速省钱', badge: '~$0.15', desc: 'Seedance / H3 云端' },
  { id: 'cloud-pro', label: '云端影视级', badge: '~$0.60', desc: '高画质电影成片' },
] as const;

const SHOT_GRADIENTS = [
  'radial-gradient(circle at 72% 24%, #38bdf8 0%, #1e1b4b 56%, #09090b 100%)',
  'radial-gradient(circle at 30% 34%, #f59e0b 0%, #312e81 58%, #09090b 100%)',
  'radial-gradient(circle at 60% 25%, #f43f5e 0%, #1e1b4b 58%, #09090b 100%)',
  'radial-gradient(circle at 50% 30%, #10b981 0%, #134e4a 58%, #09090b 100%)',
];

/* ============================================================================
 * Card 1 (+ Card 5 running): Inline Video / Image / Audio Result Player Card
 * Bound to: mcp__opentv__opentv_run_node, mcp__opentv__opentv_stitch_video
 * ========================================================================== */
export function OpenTvMediaResultCard({
  callId,
  toolName,
  block,
  inspect,
  studioOrigin = DEFAULT_STUDIO_ORIGIN,
  onOpenStudio,
}: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const isStitch = toolName?.includes('stitch') ?? false;
  const live = useLiveProgress(parsed.state === 'running');

  const projectId: string | undefined =
    parsed.result?.projectId || parsed.result?.node?.projectId || parsed.args?.projectId;
  const canvasId: string | undefined = parsed.result?.canvasId || parsed.args?.canvasId;

  if (parsed.state === 'running') {
    const activeJob = live?.jobs?.jobs?.find((j) => j.status === 'running' || j.status === 'queued');
    const pct = typeof activeJob?.progress === 'number' ? Math.max(8, Math.min(98, Math.round(activeJob.progress))) : 38;
    return (
      <section className="otv-chat-card" data-otv-chat-card="media-running">
        <div className="otv-chat-head">
          <div className="otv-chat-title-wrap">
            <span className="otv-chat-dot otv-chat-dot-pulse" />
            <span className="otv-chat-title">
              {isStitch ? '正在合成视频与音轨' : '节点渲染生成中'}
            </span>
            {parsed.args?.nodeId ? <span className="otv-chat-mono-tag">{parsed.args.nodeId}</span> : null}
          </div>
          <span className="otv-chat-meta-mono">{activeJob?.progress ? `${pct}%` : '云端 / 本地推理中…'}</span>
        </div>
        <div className="otv-chat-body otv-chat-stack-sm">
          <div className="otv-chat-progress-track">
            <div className="otv-chat-progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="otv-chat-foot-inline">
            <span className="otv-chat-muted">
              {activeJob?.label || (isStitch ? '正在对齐音视频轨道与字幕…' : '生成完成后视频将直接内嵌播放')}
            </span>
            {projectId && onOpenStudio ? (
              <button
                type="button"
                className="otv-chat-link-btn"
                onClick={() => onOpenStudio({ projectId, canvasId })}
              >
                右屏观看画布
              </button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  if (parsed.state === 'error' || parsed.state === 'stopped') {
    return (
      <section className="otv-chat-card otv-chat-card-error" data-otv-chat-card="media-error">
        <div className="otv-chat-head">
          <div className="otv-chat-title-wrap">
            <span className="otv-chat-dot otv-chat-dot-error" />
            <span className="otv-chat-title">{isStitch ? '成片合成未完成' : '节点生成失败'}</span>
          </div>
          {inspect ? (
            <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
              查看详情
            </button>
          ) : null}
        </div>
        {parsed.errorText ? <div className="otv-chat-body otv-chat-muted">{parsed.errorText}</div> : null}
      </section>
    );
  }

  const res = parsed.result ?? {};
  const nodeData = res.node?.data ?? {};
  const firstOutput =
    (Array.isArray(nodeData.outputAssets) ? nodeData.outputAssets[0] : undefined) ??
    (Array.isArray(res.outputAssets) ? res.outputAssets[0] : undefined) ??
    (Array.isArray(res.job?.outputAssets) ? res.job.outputAssets[0] : undefined);
  const asset = firstOutput ?? res.asset ?? res.finalAsset ?? {};
  const relativePath: string | undefined =
    asset.relativePath || nodeData.outputAssetPath || res.outputAssetPath || res.finalVideoPath;
  const mediaUrl = resolveMediaUrl(
    asset.url || nodeData.outputUrl || res.outputUrl || res.finalVideoUrl,
    studioOrigin,
    projectId,
    relativePath,
  );
  const coverUrl = resolveMediaUrl(
    nodeData.thumbnailUrl || res.posterUrl,
    studioOrigin,
    projectId,
    res.coverAssetPath,
  );
  const mediaKind: 'video' | 'image' | 'audio' | 'text' =
    isStitch || asset.kind === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(mediaUrl || relativePath || '')
      ? 'video'
      : asset.kind === 'image' || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(mediaUrl || relativePath || '')
        ? 'image'
        : asset.kind === 'audio' || /\.(mp3|wav|m4a|ogg)(\?|$)/i.test(mediaUrl || relativePath || '')
          ? 'audio'
          : 'text';

  const label = nodeData.label || res.label || (isStitch ? '合成成片 MP4' : '生成结果');
  const model = nodeData.model || res.model || asset.model || res.job?.model;
  const durationSec = res.durationSec ?? asset.durationSec ?? nodeData.durationSec;
  const width = res.width ?? asset.width;
  const height = res.height ?? asset.height;
  const resolution = width && height ? `${width}×${height}` : null;
  const costLabel = formatCost(res.job?.costUsd ?? res.costUsd ?? nodeData.costUsd ?? res.estimatedCostUsd);
  const promptText = nodeData.prompt || res.prompt || '';
  const takeCount = Array.isArray(nodeData.takeHistory) ? nodeData.takeHistory.length : 0;

  return (
    <section className="otv-chat-card" data-otv-chat-card="media-result">
      <div className={`otv-chat-media-grid ${mediaKind === 'text' || !mediaUrl ? 'is-compact' : ''}`}>
        {mediaUrl && mediaKind === 'video' ? (
          <div className="otv-chat-video-stage">
            <video
              className="otv-chat-video-el"
              src={mediaUrl}
              poster={coverUrl}
              controls
              playsInline
              preload="metadata"
            />
            {resolution || durationSec ? (
              <div className="otv-chat-media-overlay-badges">
                {takeCount > 0 ? <span className="otv-chat-overlay-pill">Take #{takeCount}</span> : null}
                {resolution ? <span className="otv-chat-overlay-pill is-accent">{resolution}</span> : null}
                {durationSec ? <span className="otv-chat-overlay-pill">{Number(durationSec).toFixed(1)}s</span> : null}
              </div>
            ) : null}
          </div>
        ) : mediaUrl && mediaKind === 'image' ? (
          <div className="otv-chat-video-stage">
            <img className="otv-chat-img-el" src={mediaUrl} alt={label} loading="lazy" />
            {resolution ? (
              <div className="otv-chat-media-overlay-badges">
                <span className="otv-chat-overlay-pill">{resolution}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="otv-chat-media-info">
          <div className="otv-chat-media-top">
            <div className="otv-chat-head-inline">
              <span className="otv-chat-dot otv-chat-dot-ok" />
              <span className="otv-chat-title">{label}</span>
              {costLabel ? <span className="otv-chat-cost-pill">{costLabel}</span> : null}
            </div>
            {promptText ? <p className="otv-chat-desc">{promptText}</p> : null}
            {mediaUrl && mediaKind === 'audio' ? (
              <audio className="otv-chat-audio-el" src={mediaUrl} controls preload="metadata" />
            ) : null}
            {mediaKind === 'text' && (nodeData.outputText || res.outputText) ? (
              <p className="otv-chat-desc">{String(nodeData.outputText || res.outputText).slice(0, 260)}</p>
            ) : null}
            <div className="otv-chat-tags">
              {model ? <span className="otv-chat-tag">{model}</span> : null}
              {durationSec ? <span className="otv-chat-tag">{Number(durationSec).toFixed(1)}s</span> : null}
              {resolution ? <span className="otv-chat-tag">{resolution}</span> : null}
            </div>
          </div>

          <div className="otv-chat-actions">
            {projectId && onOpenStudio ? (
              <button
                type="button"
                className="otv-chat-btn-primary"
                onClick={() => onOpenStudio({ projectId, canvasId })}
              >
                在右屏聚焦画布
              </button>
            ) : null}
            {mediaUrl ? (
              <a
                className="otv-chat-btn-secondary"
                href={mediaUrl}
                download
                target="_blank"
                rel="noopener noreferrer"
              >
                {mediaKind === 'video' ? '下载 MP4' : mediaKind === 'image' ? '查看原图' : '下载素材'}
              </a>
            ) : null}
            {inspect ? (
              <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
                详情
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Card 2: Storyboard 35mm Contact Sheet Approval Card
 * Bound to: opentv_dsh_storyboard_review
 * ========================================================================== */
interface StoryboardShotItem {
  id: string;
  title: string;
  dialogue?: string;
  camera?: string;
  durationSec?: number;
  estimatedCostUsd?: number;
  thumbnailUrl?: string;
}

export function OpenTvStoryboardReviewCard({
  callId,
  block,
  studioOrigin = DEFAULT_STUDIO_ORIGIN,
  onOpenStudio,
}: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const shots: StoryboardShotItem[] = Array.isArray(parsed.args?.shots)
    ? parsed.args.shots.filter((s: any) => s && typeof s.id === 'string')
    : [];
  const title = parsed.args?.title || '分镜脚本审批';
  const aspectRatio = parsed.args?.aspectRatio || '9:16';
  const projectId = parsed.args?.projectId;
  const canvasId = parsed.args?.canvasId;

  const [selectedIds, setSelectedIds] = useState<string[]>(() => shots.map((s) => s.id));
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (selectedIds.length === 0 && shots.length > 0) {
      setSelectedIds(shots.map((s) => s.id));
    }
  }, [shots.length]);

  if (parsed.done) {
    const res = parsed.result ?? {};
    const count = Array.isArray(res.selectedShotIds) ? res.selectedShotIds.length : shots.length;
    const dur = res.totalDurationSec ?? 0;
    const cost = formatCost(res.estimatedCostUsd);
    return (
      <section className="otv-chat-receipt" data-otv-chat-card="storyboard-receipt">
        <div className="otv-chat-title-wrap">
          <span className={`otv-chat-dot ${res.approved ? 'otv-chat-dot-ok' : 'otv-chat-dot-muted'}`} />
          <span className="otv-chat-receipt-text">
            {res.approved
              ? `已批准分镜 · ${title}（${count}/${shots.length || count} 镜 · ${dur}s${cost ? ` · 约 ${cost}` : ''}）`
              : `分镜审批已取消 · ${title}`}
          </span>
        </div>
        {projectId && onOpenStudio ? (
          <button
            type="button"
            className="otv-chat-link-btn"
            onClick={() => onOpenStudio({ projectId, canvasId })}
          >
            右屏查看
          </button>
        ) : null}
      </section>
    );
  }

  const selectedSet = new Set(selectedIds);
  const activeShots = shots.filter((s) => selectedSet.has(s.id));
  const totalDur = activeShots.reduce((sum, s) => sum + (Number(s.durationSec) || 5), 0);
  const totalCost = activeShots.reduce((sum, s) => sum + (Number(s.estimatedCostUsd) || 0), 0);

  const toggleShot = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((x) => x !== id) : prev;
      }
      return [...prev, id];
    });
  };

  const handleSubmit = async (approved: boolean, openCanvas = false) => {
    setSubmitting(true);
    await submitInteractiveCard(
      parsed.callId,
      'opentv_dsh_storyboard_review',
      {
        approved,
        selectedShotIds: selectedIds,
        note: note.trim() || undefined,
        openCanvas,
      },
      !approved,
    );
    setSubmitting(false);
  };

  return (
    <section className="otv-chat-card" data-otv-chat-card="storyboard-review">
      <div className="otv-chat-head">
        <div className="otv-chat-title-wrap">
          <span className="otv-chat-dot otv-chat-dot-accent" />
          <span className="otv-chat-title">分镜审批 · {title}</span>
          <span className="otv-chat-mono-tag">{aspectRatio}</span>
        </div>
        <span className="otv-chat-meta-mono">
          已选 {activeShots.length}/{shots.length} 镜 · {totalDur}s{totalCost > 0 ? ` · 约 $${totalCost.toFixed(2)}` : ''}
        </span>
      </div>

      <div className="otv-film-sprockets" aria-hidden="true" />

      <div className="otv-shot-grid">
        {shots.map((shot, idx) => {
          const on = selectedSet.has(shot.id);
          const thumb = resolveMediaUrl(shot.thumbnailUrl, studioOrigin, projectId);
          return (
            <button
              key={shot.id}
              type="button"
              className={`otv-shot-card ${on ? 'is-selected' : 'is-dim'}`}
              onClick={() => toggleShot(shot.id)}
              disabled={submitting}
            >
              <div
                className="otv-shot-thumb"
                style={{ background: SHOT_GRADIENTS[idx % SHOT_GRADIENTS.length] }}
              >
                {thumb ? <img src={thumb} alt={shot.title} loading="lazy" /> : null}
                <span className="otv-shot-num">
                  S{String(idx + 1).padStart(2, '0')} · {shot.durationSec ?? 5}s
                </span>
                <span className={`otv-shot-check ${on ? 'is-on' : ''}`}>{on ? '✓' : ''}</span>
                {shot.camera ? <span className="otv-shot-cam">{shot.camera}</span> : null}
              </div>
              <div className="otv-shot-copy">
                <div className="otv-shot-title">{shot.title}</div>
                {shot.dialogue ? <div className="otv-shot-line">{shot.dialogue}</div> : null}
              </div>
            </button>
          );
        })}
      </div>

      <div className="otv-film-sprockets" aria-hidden="true" />

      <div className="otv-chat-footer">
        <input
          type="text"
          className="otv-chat-note-input"
          placeholder="可选：补充导演微调意见（点击上方镜头可勾选/跳过）"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={submitting}
        />
        <div className="otv-chat-actions">
          {projectId && onOpenStudio ? (
            <button
              type="button"
              className="otv-chat-btn-secondary"
              disabled={submitting}
              onClick={() => onOpenStudio({ projectId, canvasId })}
            >
              在右屏画布细调
            </button>
          ) : null}
          <button
            type="button"
            className="otv-chat-btn-primary"
            disabled={submitting || activeShots.length === 0}
            onClick={() => void handleSubmit(true, Boolean(projectId))}
          >
            {submitting ? '提交中…' : '批准并全线出片 →'}
          </button>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Card 3: 10-Second Quick Brief Setup Form Card
 * Bound to: opentv_dsh_quick_brief
 * ========================================================================== */
export function OpenTvQuickBriefCard({ callId, block }: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const title = parsed.args?.title || '开拍设定 · 3 步锁定风格与算力';
  const [aspectRatio, setAspectRatio] = useState<'9:16' | '16:9'>(
    parsed.args?.defaultAspectRatio === '16:9' ? '16:9' : '9:16',
  );
  const [style, setStyle] = useState<string>(parsed.args?.defaultStyle || 'cyber');
  const [computeRoute, setComputeRoute] = useState<string>(parsed.args?.defaultRoute || 'local-h3');
  const [submitting, setSubmitting] = useState(false);

  if (parsed.done) {
    const res = parsed.result ?? {};
    const routeObj = BRIEF_ROUTES.find((r) => r.id === res.computeRoute);
    return (
      <section className="otv-chat-receipt" data-otv-chat-card="brief-receipt">
        <div className="otv-chat-title-wrap">
          <span className={`otv-chat-dot ${res.ok ? 'otv-chat-dot-ok' : 'otv-chat-dot-muted'}`} />
          <span className="otv-chat-receipt-text">
            {res.ok
              ? `已锁定开拍设定 · ${res.aspectRatio || aspectRatio} · ${res.styleLabel || res.style} · ${routeObj ? `${routeObj.label} (${routeObj.badge})` : res.computeRoute}`
              : '已跳过快速开拍设定'}
          </span>
        </div>
      </section>
    );
  }

  const activeStyle = BRIEF_STYLES.find((s) => s.id === style) ?? BRIEF_STYLES[0];
  const activeRoute = BRIEF_ROUTES.find((r) => r.id === computeRoute) ?? BRIEF_ROUTES[0];

  const handleConfirm = async (cancelled = false) => {
    setSubmitting(true);
    await submitInteractiveCard(
      parsed.callId,
      'opentv_dsh_quick_brief',
      {
        aspectRatio,
        style: activeStyle.id,
        styleLabel: activeStyle.label,
        computeRoute: activeRoute.id,
        openPanel: !cancelled,
      },
      cancelled,
    );
    setSubmitting(false);
  };

  return (
    <section className="otv-chat-card" data-otv-chat-card="quick-brief">
      <div className="otv-chat-head">
        <div className="otv-chat-title-wrap">
          <span className="otv-chat-dot otv-chat-dot-accent" />
          <span className="otv-chat-title">{title}</span>
        </div>
        <span className="otv-chat-muted">点选即可，无需打字</span>
      </div>

      <div className="otv-chat-body otv-chat-stack">
        <div className="otv-brief-row-two">
          <div className="otv-brief-group">
            <div className="otv-brief-label">画幅比例</div>
            <div className="otv-brief-ratio-grid">
              <button
                type="button"
                className={`otv-brief-option ${aspectRatio === '9:16' ? 'is-selected' : ''}`}
                onClick={() => setAspectRatio('9:16')}
                disabled={submitting}
              >
                <span className="otv-ratio-wire otv-ratio-wire-v" />
                <span>
                  <span className="otv-opt-main">9:16 竖屏</span>
                  <span className="otv-opt-sub">短剧 / 抖音</span>
                </span>
              </button>
              <button
                type="button"
                className={`otv-brief-option ${aspectRatio === '16:9' ? 'is-selected' : ''}`}
                onClick={() => setAspectRatio('16:9')}
                disabled={submitting}
              >
                <span className="otv-ratio-wire otv-ratio-wire-h" />
                <span>
                  <span className="otv-opt-main">16:9 宽屏</span>
                  <span className="otv-opt-sub">电影 / 预告</span>
                </span>
              </button>
            </div>
          </div>

          <div className="otv-brief-group">
            <div className="otv-brief-label">视频算力路线</div>
            <div className="otv-brief-route-grid">
              {BRIEF_ROUTES.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={`otv-brief-route ${computeRoute === r.id ? 'is-selected' : ''}`}
                  onClick={() => setComputeRoute(r.id)}
                  disabled={submitting}
                >
                  <span className="otv-brief-route-head">
                    <span className="otv-opt-main">{r.label}</span>
                    <span className={`otv-opt-price ${r.id === 'local-h3' ? 'is-free' : ''}`}>{r.badge}</span>
                  </span>
                  <span className="otv-opt-sub">{r.desc}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="otv-brief-group">
          <div className="otv-brief-label">视觉基调</div>
          <div className="otv-brief-style-grid">
            {BRIEF_STYLES.map((s) => {
              const isSelected = style === s.id;
              const customImg =
                parsed.args?.styleImages && typeof parsed.args.styleImages[s.id] === 'string'
                  ? parsed.args.styleImages[s.id]
                  : null;
              const previewSrc = customImg || s.image;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`otv-style-tile ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => setStyle(s.id)}
                  disabled={submitting}
                >
                  <div className="otv-style-swatch" style={{ background: s.gradient }}>
                    {previewSrc ? (
                      <img className="otv-style-img" src={previewSrc} alt={s.label} loading="lazy" />
                    ) : null}
                    <span className="otv-style-scrim" aria-hidden="true" />
                    {isSelected ? (
                      <span className="otv-style-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </div>
                  <div className="otv-style-meta">
                    <div className="otv-style-name">{s.label}</div>
                    <div className="otv-style-sub">{s.sub}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="otv-chat-footer">
        <span className="otv-chat-meta-mono">
          {aspectRatio} · {activeStyle.label} · {activeRoute.label} ({activeRoute.badge})
        </span>
        <div className="otv-chat-actions">
          <button
            type="button"
            className="otv-chat-btn-ghost"
            disabled={submitting}
            onClick={() => void handleConfirm(true)}
          >
            跳过
          </button>
          <button
            type="button"
            className="otv-chat-btn-primary"
            disabled={submitting}
            onClick={() => void handleConfirm(false)}
          >
            {submitting ? '提交中…' : '确认开拍并打开右屏 →'}
          </button>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Card 4A: 2x2 Take / Cast / 3D Camera Picker Card
 * Bound to: opentv_dsh_pick_take
 * ========================================================================== */
interface PickOptionItem {
  id: string;
  label: string;
  badge?: string;
  subtitle?: string;
  previewUrl?: string;
}

export function OpenTvPickTakeCard({
  callId,
  block,
  studioOrigin = DEFAULT_STUDIO_ORIGIN,
}: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const options: PickOptionItem[] = Array.isArray(parsed.args?.options)
    ? parsed.args.options.filter((o: any) => o && typeof o.id === 'string')
    : [];
  const title = parsed.args?.title || '多机位 / Take 对比挑选';
  const projectId = parsed.args?.projectId;
  const [selectedId, setSelectedId] = useState<string>(() => options[0]?.id || '');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!selectedId && options[0]?.id) {
      setSelectedId(options[0].id);
    }
  }, [options.length]);

  if (parsed.done) {
    const res = parsed.result ?? {};
    return (
      <section className="otv-chat-receipt" data-otv-chat-card="pick-receipt">
        <div className="otv-chat-title-wrap">
          <span className={`otv-chat-dot ${res.ok ? 'otv-chat-dot-ok' : 'otv-chat-dot-muted'}`} />
          <span className="otv-chat-receipt-text">
            {res.ok ? `已锁定：${res.selectedLabel || res.selectedId}` : `已跳过挑选 · ${title}`}
          </span>
        </div>
      </section>
    );
  }

  const active = options.find((o) => o.id === selectedId) ?? options[0];

  const handleLock = async (cancelled = false) => {
    setSubmitting(true);
    await submitInteractiveCard(
      parsed.callId,
      'opentv_dsh_pick_take',
      { selectedId: active?.id || selectedId },
      cancelled,
    );
    setSubmitting(false);
  };

  return (
    <section className="otv-chat-card" data-otv-chat-card="pick-take">
      <div className="otv-chat-head">
        <div className="otv-chat-title-wrap">
          <span className="otv-chat-dot otv-chat-dot-accent" />
          <span className="otv-chat-title">{title}</span>
        </div>
        {active ? <span className="otv-chat-meta-mono">当前：{active.label}</span> : null}
      </div>

      <div className="otv-pick-grid">
        {options.map((opt, idx) => {
          const on = opt.id === (active?.id ?? selectedId);
          const preview = resolveMediaUrl(opt.previewUrl, studioOrigin, projectId);
          return (
            <button
              key={opt.id}
              type="button"
              className={`otv-pick-tile ${on ? 'is-selected' : ''}`}
              onClick={() => setSelectedId(opt.id)}
              disabled={submitting}
            >
              <div
                className="otv-pick-thumb"
                style={{ background: SHOT_GRADIENTS[idx % SHOT_GRADIENTS.length] }}
              >
                {preview ? <img src={preview} alt={opt.label} loading="lazy" /> : null}
                {opt.badge ? <span className="otv-shot-num">{opt.badge}</span> : null}
                {on ? <span className="otv-pick-badge">已选</span> : null}
              </div>
              <div className="otv-shot-copy">
                <div className="otv-shot-title">{opt.label}</div>
                {opt.subtitle ? <div className="otv-shot-line">{opt.subtitle}</div> : null}
              </div>
            </button>
          );
        })}
      </div>

      <div className="otv-chat-footer">
        <span className="otv-chat-muted">点击卡片即时切换选中项</span>
        <div className="otv-chat-actions">
          <button
            type="button"
            className="otv-chat-btn-ghost"
            disabled={submitting}
            onClick={() => void handleLock(true)}
          >
            跳过
          </button>
          <button
            type="button"
            className="otv-chat-btn-primary"
            disabled={submitting || !active}
            onClick={() => void handleLock(false)}
          >
            {submitting ? '锁定中…' : '锁定并继续 →'}
          </button>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Card 4B: Sculta 3D Build & Multi-View Render Result Card
 * Bound to: mcp__opentv__opentv_build_3d_sculta, mcp__opentv__opentv_render_3d_views
 * ========================================================================== */
export function OpenTv3DResultCard({
  callId,
  toolName,
  block,
  inspect,
  studioOrigin = DEFAULT_STUDIO_ORIGIN,
  onOpenStudio,
}: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const isBuild = toolName?.includes('build_3d') ?? false;
  const projectId = parsed.result?.projectId || parsed.args?.projectId;
  const canvasId = parsed.result?.canvasId || parsed.args?.canvasId;

  if (parsed.state === 'running') {
    return (
      <section className="otv-chat-card" data-otv-chat-card="3d-running">
        <div className="otv-chat-head">
          <div className="otv-chat-title-wrap">
            <span className="otv-chat-dot otv-chat-dot-pulse" />
            <span className="otv-chat-title">{isBuild ? '正在生成 3D 模型' : '3D 多机位视角渲染中'}</span>
          </div>
          <span className="otv-chat-meta-mono">{parsed.args?.views || 'quad'}</span>
        </div>
        <div className="otv-chat-body">
          <div className="otv-chat-progress-track">
            <div className="otv-chat-progress-fill" style={{ width: '58%' }} />
          </div>
        </div>
      </section>
    );
  }

  if (parsed.state === 'error') {
    return (
      <section className="otv-chat-card otv-chat-card-error" data-otv-chat-card="3d-error">
        <div className="otv-chat-head">
          <div className="otv-chat-title-wrap">
            <span className="otv-chat-dot otv-chat-dot-error" />
            <span className="otv-chat-title">3D 建模 / 渲染失败</span>
          </div>
          {inspect ? (
            <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
              查看详情
            </button>
          ) : null}
        </div>
        {parsed.errorText ? <div className="otv-chat-body otv-chat-muted">{parsed.errorText}</div> : null}
      </section>
    );
  }

  const res = parsed.result ?? {};
  const previewAsset = res.previewAsset ?? {};
  const glbAsset = res.glbAsset ?? {};
  const previewUrl = resolveMediaUrl(previewAsset.url, studioOrigin, projectId, previewAsset.relativePath);
  const glbUrl = resolveMediaUrl(glbAsset.url, studioOrigin, projectId, glbAsset.relativePath);
  const modelName = parsed.args?.name || glbAsset.name || previewAsset.name || '3D 模型';

  return (
    <section className="otv-chat-card" data-otv-chat-card="3d-result">
      <div className={`otv-chat-media-grid ${!previewUrl ? 'is-compact' : ''}`}>
        {previewUrl ? (
          <div className="otv-chat-video-stage is-light-3d">
            <img className="otv-chat-img-el" src={previewUrl} alt={modelName} loading="lazy" />
            <div className="otv-chat-media-overlay-badges">
              <span className="otv-chat-overlay-pill">3D 模型</span>
              {parsed.args?.views ? <span className="otv-chat-overlay-pill is-accent">{parsed.args.views}</span> : null}
            </div>
          </div>
        ) : null}
        <div className="otv-chat-media-info">
          <div className="otv-chat-media-top">
            <div className="otv-chat-head-inline">
              <span className="otv-chat-dot otv-chat-dot-ok" />
              <span className="otv-chat-title">{modelName}</span>
              <span className="otv-chat-cost-pill">$0 本地</span>
            </div>
            <div className="otv-chat-tags">
              {glbAsset.relativePath ? <span className="otv-chat-tag">GLB 已生成</span> : null}
              {res.blueprintAsset?.relativePath ? <span className="otv-chat-tag">工程蓝图 SVG</span> : null}
              {typeof res.elapsedMs === 'number' ? <span className="otv-chat-tag">{(res.elapsedMs / 1000).toFixed(1)}s</span> : null}
            </div>
          </div>
          <div className="otv-chat-actions">
            {projectId && onOpenStudio ? (
              <button
                type="button"
                className="otv-chat-btn-primary"
                onClick={() => onOpenStudio({ projectId, canvasId })}
              >
                在右屏 3D 画布查看
              </button>
            ) : null}
            {glbUrl ? (
              <a className="otv-chat-btn-secondary" href={glbUrl} download>
                下载 GLB
              </a>
            ) : null}
            {inspect ? (
              <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
                详情
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Card 5: Live Workflow & Local MiniMax H3 Progress Capsule
 * Bound to: mcp__opentv__opentv_run_workflow, mcp__opentv__opentv_local_h3_status
 * ========================================================================== */
export function OpenTvProgressCapsuleCard({
  callId,
  toolName,
  block,
  inspect,
  onOpenStudio,
}: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const isH3 = toolName?.includes('local_h3') ?? false;
  const live = useLiveProgress(parsed.state === 'running');
  const res = parsed.result ?? {};
  const projectId = res.projectId || parsed.args?.projectId;
  const canvasId = res.canvasId || parsed.args?.canvasId;

  if (isH3) {
    const launch = res.launch ?? live?.h3Launch ?? {};
    const runningDownload = Boolean(launch.running);
    const pct = typeof launch.progressPercent === 'number' ? launch.progressPercent : runningDownload ? 15 : 100;
    const activeService = Array.isArray(res.report?.services)
      ? res.report.services.find((s: any) => s.running)
      : null;
    const hw = res.report?.hardware;
    const chipLabel = hw?.gpuName || (hw?.appleSilicon ? 'Apple Silicon' : null);

    return (
      <section className="otv-chat-card" data-otv-chat-card="local-h3-status">
        <div className="otv-chat-head">
          <div className="otv-chat-title-wrap">
            <span
              className={`otv-chat-dot ${
                runningDownload
                  ? 'otv-chat-dot-pulse'
                  : activeService
                    ? 'otv-chat-dot-ok'
                    : 'otv-chat-dot-accent'
              }`}
            />
            <span className="otv-chat-title">本地 MiniMax H3 算力状态</span>
            <span className="otv-chat-cost-pill is-free">$0 本地免费</span>
          </div>
          <span className="otv-chat-meta-mono">
            {runningDownload
              ? `下载中 · ${pct}%`
              : activeService
                ? `运行中 · ${activeService.engine}`
                : parsed.state === 'running'
                  ? '检测中…'
                  : '待就绪'}
          </span>
        </div>

        <div className="otv-chat-body otv-chat-stack-sm">
          {runningDownload || parsed.state === 'running' ? (
            <div className="otv-chat-progress-track">
              <div className="otv-chat-progress-fill" style={{ width: `${Math.max(6, Math.min(100, pct))}%` }} />
            </div>
          ) : null}
          <div className="otv-chat-foot-inline">
            <span className="otv-chat-muted">
              {launch.progressDetail ||
                (chipLabel ? `${chipLabel}${hw?.totalRamGb ? ` · ${hw.totalRamGb} GB` : ''}` : res.report?.summary || '本机算力体检完成')}
            </span>
            <div className="otv-chat-actions">
              {onOpenStudio ? (
                <button
                  type="button"
                  className="otv-chat-link-btn"
                  onClick={() => onOpenStudio({ page: 'settings' })}
                >
                  打开本地 H3 设置
                </button>
              ) : null}
              {inspect ? (
                <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
                  详情
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </section>
    );
  }

  // Workflow execution capsule
  const completedCount = Number(res.completedNodes?.length ?? res.completed ?? 0);
  const failedCount = Number(res.failedNodes?.length ?? res.failed ?? 0);
  const totalCount = Number(res.totalNodes ?? completedCount + failedCount);
  const pct =
    parsed.state === 'running'
      ? 52
      : totalCount > 0
        ? Math.round((completedCount / totalCount) * 100)
        : 100;

  return (
    <section className="otv-chat-card" data-otv-chat-card="workflow-progress">
      <div className="otv-chat-head">
        <div className="otv-chat-title-wrap">
          <span
            className={`otv-chat-dot ${
              parsed.state === 'running'
                ? 'otv-chat-dot-pulse'
                : parsed.state === 'error'
                  ? 'otv-chat-dot-error'
                  : 'otv-chat-dot-ok'
            }`}
          />
          <span className="otv-chat-title">
            {parsed.state === 'running' ? '全流程画布出片中' : '全流程工作流已完成'}
          </span>
        </div>
        <span className="otv-chat-meta-mono">
          {parsed.state === 'running' ? '实时执行中…' : `${completedCount}/${totalCount || completedCount} 节点完成`}
        </span>
      </div>

      <div className="otv-chat-body otv-chat-stack-sm">
        <div className="otv-wf-steps">
          <div className="otv-wf-step is-done">1. 分镜脚本</div>
          <div className={`otv-wf-step ${parsed.done ? 'is-done' : 'is-active'}`}>2. 关键帧</div>
          <div className={`otv-wf-step ${parsed.done ? 'is-done' : 'is-active'}`}>3. 视频生成</div>
          <div className={`otv-wf-step ${parsed.done ? 'is-done' : ''}`}>4. 混音成片</div>
        </div>
        <div className="otv-chat-progress-track">
          <div className="otv-chat-progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="otv-chat-foot-inline">
          <span className="otv-chat-muted">
            {failedCount > 0 ? `${failedCount} 个节点待重试` : '所有节点状态已同步至右侧画布'}
          </span>
          <div className="otv-chat-actions">
            {projectId && onOpenStudio ? (
              <button
                type="button"
                className="otv-chat-link-btn"
                onClick={() => onOpenStudio({ projectId, canvasId })}
              >
                右屏观看画布
              </button>
            ) : null}
            {inspect ? (
              <button type="button" className="otv-chat-btn-ghost" onClick={inspect}>
                详情
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================================
 * Compact Studio Navigation Pill
 * Bound to: opentv_dsh_open_panel
 * ========================================================================== */
export function OpenTvPanelPill({ callId, block, onOpenStudio }: DshToolViewProps): React.ReactElement {
  const parsed = parseToolBlock(callId, block);
  const action = parsed.args?.action === 'close' ? 'close' : 'open';
  const projectId = parsed.args?.projectId;
  const canvasId = parsed.args?.canvasId;
  const view = parsed.args?.view || 'canvas';

  return (
    <section className="otv-chat-receipt" data-otv-chat-card="open-panel-pill">
      <div className="otv-chat-title-wrap">
        <span className={`otv-chat-dot ${action === 'close' ? 'otv-chat-dot-muted' : 'otv-chat-dot-ok'}`} />
        <span className="otv-chat-receipt-text">
          {action === 'close'
            ? `已收起右侧 ${BRAND.displayName} 画布`
            : projectId
              ? `已在右屏打开 ${BRAND.displayName} 项目 · ${projectId}`
              : `已在右屏打开 ${BRAND.displayName} · ${view}`}
        </span>
      </div>
      {action === 'open' && onOpenStudio ? (
        <button
          type="button"
          className="otv-chat-link-btn"
          onClick={() => onOpenStudio({ projectId, canvasId, page: view })}
        >
          再次聚焦
        </button>
      ) : null}
    </section>
  );
}
