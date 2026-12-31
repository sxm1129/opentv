import { parseSrtCues } from './localization.ts';

export interface NleClipItem {
  id: string;
  name: string;
  kind: 'video' | 'image' | 'audio';
  mediaRef: string;
  startMs: number;
  durationMs: number;
  trackIndex: number;
}

export interface NleSubtitleItem {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface NleProjectModel {
  name: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  videoClips: NleClipItem[];
  audioClips: NleClipItem[];
  subtitles: NleSubtitleItem[];
}

export interface NleCanvasLike {
  nodes?: ReadonlyArray<{ id?: string; type?: string; data?: Record<string, unknown> }>;
}

export interface NleBuildOptions {
  width?: number;
  height?: number;
  fps?: number;
}

const DEFAULT_WIDTH = 1080;
const DEFAULT_HEIGHT = 1920;
const DEFAULT_FPS = 30;
const MAX_DIMENSION = 16384;
const SUPPORTED_FPS = [24, 25, 30, 60] as const;
const DEFAULT_CLIP_DURATION_MS = 5000;
const DEFAULT_SUBTITLE_DURATION_MS = 3000;
const MIN_SUBTITLE_LINE_DURATION_MS = 500;
const DEFAULT_PROJECT_NAME = 'Untitled Project';
const FCPXML_BASIC_TITLE_UID =
  '.../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti';

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:\//;
const FILE_SCHEME_PATTERN = /^file:\/\/(?:localhost)?/i;
const REMOTE_SCHEME_PATTERN = /^(?:https?|ftp|s3|gs):\/\//i;
const UNSAFE_SCHEME_PATTERN = /^(?:data|blob|javascript|vbscript|about):/i;
const ENCODED_TRAVERSAL_PATTERN = /(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/i;

function stripIllegalXmlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i] + raw[i + 1];
        i += 1;
      }
      continue;
    }
    if (
      code === 0x09 || code === 0x0a || code === 0x0d ||
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0x80 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += raw[i];
    }
  }
  return out;
}

export function escapeXml(raw: string): string {
  return stripIllegalXmlChars(typeof raw === 'string' ? raw : String(raw ?? ''))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function stripQueryAndHash(raw: string): string {
  const q = raw.indexOf('?');
  const h = raw.indexOf('#');
  const cut = q >= 0 && h >= 0 ? Math.min(q, h) : q >= 0 ? q : h >= 0 ? h : raw.length;
  return raw.slice(0, cut);
}

function safeDecodePath(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replaceAll(/%(?![0-9a-fA-F]{2})/g, '');
  }
}

function basenameOf(normalized: string): string {
  const trimmed = normalized.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function sanitizeSegment(segment: string): string {
  const cleaned = stripIllegalXmlChars(segment).trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || /^[a-zA-Z]:$/.test(cleaned)) return '';
  return cleaned;
}

export function sanitizeNleMediaRef(raw: string): string {
  if (typeof raw !== 'string') return '';
  let candidate = stripIllegalXmlChars(raw).trim();
  if (!candidate || UNSAFE_SCHEME_PATTERN.test(candidate)) return '';

  let forceBasename = false;
  if (FILE_SCHEME_PATTERN.test(candidate)) {
    candidate = candidate.replace(FILE_SCHEME_PATTERN, '');
    forceBasename = true;
  } else if (REMOTE_SCHEME_PATTERN.test(candidate)) {
    candidate = stripQueryAndHash(candidate);
    if (URL.canParse(candidate)) {
      candidate = new URL(candidate).pathname;
    } else {
      const rest = candidate.replace(REMOTE_SCHEME_PATTERN, '');
      const slash = rest.indexOf('/');
      candidate = slash >= 0 ? rest.slice(slash) : '';
    }
    forceBasename = true;
  }

  candidate = stripQueryAndHash(candidate);
  const hadEncodedTraversal = ENCODED_TRAVERSAL_PATTERN.test(candidate);
  candidate = stripQueryAndHash(stripIllegalXmlChars(safeDecodePath(candidate))).replaceAll('\\', '/');

  if (
    hadEncodedTraversal ||
    candidate.startsWith('/') ||
    candidate.startsWith('~/') ||
    WINDOWS_DRIVE_PATTERN.test(candidate)
  ) {
    forceBasename = true;
  }

  const rawSegments = candidate.split('/').filter(Boolean);
  if (rawSegments.length === 0) return '';
  if (rawSegments.some((seg) => seg === '..')) forceBasename = true;

  if (forceBasename) {
    return candidate.endsWith('/') ? '' : sanitizeSegment(basenameOf(candidate));
  }
  return rawSegments.map(sanitizeSegment).filter(Boolean).join('/');
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(MAX_DIMENSION, Math.max(1, Math.round(value)));
}

function normalizeFps(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_FPS;
  let best: number = SUPPORTED_FPS[0];
  let bestDiff = Math.abs(value - best);
  for (let i = 1; i < SUPPORTED_FPS.length; i++) {
    const candidate = SUPPORTED_FPS[i];
    const diff = Math.abs(value - candidate);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best;
}

function readStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = stripIllegalXmlChars(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resolveDurationMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.round(value * 1000))
    : null;
}

function resolveTimeFieldMs(msVal: unknown, secVal: unknown): number | null {
  if (typeof msVal === 'number' && Number.isFinite(msVal)) return Math.max(0, Math.round(msVal));
  if (typeof secVal === 'number' && Number.isFinite(secVal)) return Math.max(0, Math.round(secVal * 1000));
  return null;
}

function resolveAssetKind(rawKind: unknown, nodeType: string): 'video' | 'image' | 'audio' | null {
  if (rawKind === 'video' || rawKind === 'image' || rawKind === 'audio') return rawKind;
  if (nodeType === 'video' || nodeType === 'image' || nodeType === 'audio') return nodeType;
  return null;
}

function fallbackExtForKind(kind: 'video' | 'image' | 'audio'): string {
  return kind === 'video' ? 'mp4' : kind === 'image' ? 'png' : 'mp3';
}

function resolveAudioTrackIndex(data: Record<string, unknown>): number {
  const kind = readStr(data.audioTrackKind);
  return kind === 'bgm' ? 1 : kind === 'sfx' ? 2 : 0;
}

function pushLineSubtitles(target: NleSubtitleItem[], text: string, startMs: number): number {
  const lines = stripIllegalXmlChars(text).replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  let cursor = startMs;
  for (const line of lines) {
    target.push({ id: `sub-${target.length + 1}`, startMs: cursor, endMs: cursor + DEFAULT_SUBTITLE_DURATION_MS, text: line });
    cursor += DEFAULT_SUBTITLE_DURATION_MS;
  }
  return cursor;
}

function pushShotSubtitles(target: NleSubtitleItem[], rawShots: unknown, startCursorMs: number): number {
  if (!Array.isArray(rawShots)) return startCursorMs;
  let cursor = startCursorMs;
  for (const rawShot of rawShots) {
    const shot = asRecord(rawShot);
    if (!shot) continue;
    const expStart = resolveTimeFieldMs(shot.startMs, shot.startSec);
    const expEnd = resolveTimeFieldMs(shot.endMs, shot.endSec);
    const durMs = resolveDurationMs(shot.durationSec) ?? DEFAULT_SUBTITLE_DURATION_MS;

    const lineTexts: string[] = [];
    for (const rawLine of Array.isArray(shot.lines) ? shot.lines : []) {
      const line = asRecord(rawLine);
      const lineText = readStr(line?.text);
      if (!lineText) continue;
      const speaker = readStr(line?.speaker);
      lineTexts.push(speaker ? `${speaker}: ${lineText}` : lineText);
    }

    if (lineTexts.length > 0) {
      const segStart = expStart ?? cursor;
      const span = expEnd !== null && expEnd >= segStart ? expEnd - segStart : durMs;
      const perLine = Math.max(MIN_SUBTITLE_LINE_DURATION_MS, Math.round(span / lineTexts.length));
      let lc = segStart;
      for (let i = 0; i < lineTexts.length; i++) {
        const end = i === lineTexts.length - 1 && expEnd !== null && expEnd >= lc ? expEnd : lc + perLine;
        const safeEnd = Math.max(lc, end);
        target.push({ id: `sub-${target.length + 1}`, startMs: lc, endMs: safeEnd, text: lineTexts[i] });
        lc = safeEnd;
      }
      cursor = Math.max(cursor, lc);
      continue;
    }

    const fallback = readStr(shot.dialogue) ?? readStr(shot.title) ?? readStr(shot.scene);
    if (!fallback) continue;
    const s = expStart ?? cursor;
    const e = expEnd !== null && expEnd >= s ? expEnd : s + durMs;
    target.push({ id: `sub-${target.length + 1}`, startMs: s, endMs: e, text: fallback });
    cursor = Math.max(cursor, e);
  }
  return cursor;
}

function pushParsedOrLineSubtitles(target: NleSubtitleItem[], text: string, startMs: number): number {
  const parsed = parseSrtCues(text);
  if (parsed.length === 0) return pushLineSubtitles(target, text, startMs);
  let cursor = startMs;
  for (const cue of parsed) {
    const clean = stripIllegalXmlChars(cue.text).trim();
    if (!clean) continue;
    const s = Math.max(0, Math.round(cue.startMs));
    const e = Math.max(s, Math.round(cue.endMs));
    target.push({ id: `sub-${target.length + 1}`, startMs: s, endMs: e, text: clean });
    cursor = Math.max(cursor, e);
  }
  return cursor;
}

export function buildNleProjectModel(
  projectName: string,
  canvas: NleCanvasLike | null | undefined,
  options?: NleBuildOptions,
): NleProjectModel {
  const name = readStr(projectName) ?? DEFAULT_PROJECT_NAME;
  const width = clampDimension(options?.width, DEFAULT_WIDTH);
  const height = clampDimension(options?.height, DEFAULT_HEIGHT);
  const fps = normalizeFps(options?.fps);

  const videoClips: NleClipItem[] = [];
  const audioClips: NleClipItem[] = [];
  const subtitles: NleSubtitleItem[] = [];
  const audioCursorByTrack = new Map<number, number>();
  let videoCursorMs = 0;
  let subCursorMs = 0;

  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
  for (let nodeIdx = 0; nodeIdx < nodes.length; nodeIdx++) {
    const node = nodes[nodeIdx];
    const data = asRecord(node?.data);
    if (!data) continue;

    const nodeId = readStr(node?.id) ?? `node-${nodeIdx + 1}`;
    const nodeType = readStr(node?.type) ?? readStr(data.nodeType) ?? '';
    const nodeLabel = readStr(data.label) ?? nodeId;
    const nodeDurMs = resolveDurationMs(data.durationSec);

    const rawAssets = Array.isArray(data.outputAssets) ? data.outputAssets : [];
    for (let assetIdx = 0; assetIdx < rawAssets.length; assetIdx++) {
      const asset = asRecord(rawAssets[assetIdx]);
      if (!asset) continue;
      const kind = resolveAssetKind(asset.kind, nodeType);
      if (!kind) continue;

      const durationMs = resolveDurationMs(asset.durationSec) ?? nodeDurMs ?? DEFAULT_CLIP_DURATION_MS;
      const rawRef = readStr(asset.relativePath) ?? readStr(asset.url) ?? readStr(asset.name) ?? '';
      const mediaRef =
        sanitizeNleMediaRef(rawRef) ||
        sanitizeNleMediaRef(readStr(asset.name) ?? '') ||
        `${sanitizeNleMediaRef(nodeId) || `clip-${nodeIdx + 1}`}.${fallbackExtForKind(kind)}`;
      const itemBase = {
        id: readStr(asset.id) ?? `${nodeId}-${assetIdx + 1}`,
        name: readStr(asset.name) ?? nodeLabel,
        kind,
        mediaRef,
        durationMs,
      };

      if (kind === 'audio') {
        const trackIndex = resolveAudioTrackIndex(data);
        const startMs = audioCursorByTrack.get(trackIndex) ?? 0;
        audioClips.push({ ...itemBase, startMs, trackIndex });
        audioCursorByTrack.set(trackIndex, startMs + durationMs);
      } else {
        videoClips.push({ ...itemBase, startMs: videoCursorMs, trackIndex: 0 });
        videoCursorMs += durationMs;
      }
    }

    const subtitleText = readStr(data.subtitleText);
    if (subtitleText) {
      subCursorMs = pushParsedOrLineSubtitles(subtitles, subtitleText, subCursorMs);
      continue;
    }
    const prevSubCount = subtitles.length;
    subCursorMs = pushShotSubtitles(subtitles, data.scriptShots, subCursorMs);
    if (subtitles.length > prevSubCount) continue;

    const dialogue = readStr(data.dialogue) ?? readStr(data.dialogueText);
    if (dialogue) {
      subCursorMs = pushLineSubtitles(subtitles, dialogue, subCursorMs);
      continue;
    }
    const outputText = readStr(data.outputText);
    if (outputText) {
      subCursorMs = pushParsedOrLineSubtitles(subtitles, outputText, subCursorMs);
    }
  }

  let durationMs = 0;
  for (const clip of [...videoClips, ...audioClips]) {
    durationMs = Math.max(durationMs, clip.startMs + clip.durationMs);
  }
  for (const sub of subtitles) {
    durationMs = Math.max(durationMs, sub.endMs);
  }

  return { name, width, height, fps, durationMs, videoClips, audioClips, subtitles };
}

function msToFrames(ms: number, fps: number, minPositive = false): number {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safe === 0) return 0;
  const frames = Math.round((safe * fps) / 1000);
  return minPositive ? Math.max(1, frames) : frames;
}

function msToRationalFrames(ms: number, fps: number, minPositive = false): string {
  return `${msToFrames(ms, fps, minPositive)}/${fps}s`;
}

function msToUs(ms: number): number {
  return Math.round((Number.isFinite(ms) ? Math.max(0, ms) : 0) * 1000);
}

function normalizeModel(model: NleProjectModel) {
  const width = clampDimension(model.width, DEFAULT_WIDTH);
  const height = clampDimension(model.height, DEFAULT_HEIGHT);
  const fps = normalizeFps(model.fps);
  const videoClips = Array.isArray(model.videoClips) ? model.videoClips : [];
  const audioClips = Array.isArray(model.audioClips) ? model.audioClips : [];
  const subtitles = Array.isArray(model.subtitles) ? model.subtitles : [];
  let durationMs = typeof model.durationMs === 'number' && Number.isFinite(model.durationMs)
    ? Math.max(0, Math.round(model.durationMs))
    : 0;
  for (const clip of [...videoClips, ...audioClips]) {
    const end = Math.max(0, clip.startMs) + Math.max(0, clip.durationMs);
    if (Number.isFinite(end)) durationMs = Math.max(durationMs, Math.round(end));
  }
  for (const sub of subtitles) {
    if (Number.isFinite(sub.endMs)) durationMs = Math.max(durationMs, Math.round(sub.endMs));
  }
  return { name: readStr(model.name) ?? DEFAULT_PROJECT_NAME, width, height, fps, durationMs, videoClips, audioClips, subtitles };
}

function safeClipRef(clip: NleClipItem, index: number): string {
  return sanitizeNleMediaRef(clip.mediaRef) || `${sanitizeNleMediaRef(clip.id) || `clip-${index + 1}`}.${fallbackExtForKind(clip.kind)}`;
}

function computeAspectRatioLabel(width: number, height: number): string {
  let x = width;
  let y = height;
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  const d = x || 1;
  return `${width / d}:${height / d}`;
}

function groupByTrack(clips: readonly NleClipItem[]) {
  const byTrack = new Map<number, Array<{ clip: NleClipItem; index: number }>>();
  for (let i = 0; i < clips.length; i++) {
    const trackIndex = Math.max(0, Math.round(clips[i].trackIndex));
    const list = byTrack.get(trackIndex);
    if (list) list.push({ clip: clips[i], index: i });
    else byTrack.set(trackIndex, [{ clip: clips[i], index: i }]);
  }
  return Array.from(byTrack.keys())
    .sort((a, b) => a - b)
    .map((trackIndex) => ({ trackIndex, clips: byTrack.get(trackIndex) ?? [] }));
}

export function exportFcpxml(model: NleProjectModel): string {
  const { name, width, height, fps, durationMs, videoClips, audioClips, subtitles } = normalizeModel(model);
  const resources: string[] = [
    `    <format id="r1" name="FFVideoFormatRateUndefined" frameDuration="1/${fps}s" width="${width}" height="${height}"/>`,
  ];
  let nextResId = 2;

  const videoResIds = videoClips.map((clip, i) => {
    const id = `r${nextResId++}`;
    const hasAudio = clip.kind === 'video' ? '1' : '0';
    resources.push(
      `    <asset id="${id}" name="${escapeXml(clip.name)}" start="0s" duration="${msToRationalFrames(clip.durationMs, fps, true)}" hasVideo="1" hasAudio="${hasAudio}" format="r1">`,
      `      <media-rep kind="original-media" src="${escapeXml(safeClipRef(clip, i))}"/>`,
      '    </asset>',
    );
    return id;
  });

  const audioResIds = audioClips.map((clip, i) => {
    const id = `r${nextResId++}`;
    resources.push(
      `    <asset id="${id}" name="${escapeXml(clip.name)}" start="0s" duration="${msToRationalFrames(clip.durationMs, fps, true)}" hasVideo="0" hasAudio="1">`,
      `      <media-rep kind="original-media" src="${escapeXml(safeClipRef(clip, i))}"/>`,
      '    </asset>',
    );
    return id;
  });

  const titleEffectId = subtitles.length > 0 ? `r${nextResId++}` : '';
  if (titleEffectId) {
    resources.push(`    <effect id="${titleEffectId}" name="Basic Title" uid="${escapeXml(FCPXML_BASIC_TITLE_UID)}"/>`);
  }

  const attached: string[] = [
    ...audioClips.map((clip, i) => {
      const lane = -1 - Math.max(0, Math.round(clip.trackIndex));
      return `              <audio ref="${audioResIds[i]}" lane="${lane}" offset="${msToRationalFrames(clip.startMs, fps)}" name="${escapeXml(clip.name)}" start="0s" duration="${msToRationalFrames(clip.durationMs, fps, true)}"/>`;
    }),
    ...subtitles.flatMap((sub, i) => {
      const styleId = `ts${i + 1}`;
      const dur = msToRationalFrames(Math.max(1, sub.endMs - sub.startMs), fps, true);
      return [
        `              <title ref="${titleEffectId}" lane="1" offset="${msToRationalFrames(sub.startMs, fps)}" name="${escapeXml(sub.id || `Subtitle ${i + 1}`)}" duration="${dur}">`,
        `                <text><text-style ref="${styleId}">${escapeXml(sub.text)}</text-style></text>`,
        `                <text-style-def id="${styleId}"><text-style font="Helvetica" fontSize="48" fontColor="1 1 1 1" alignment="center"/></text-style-def>`,
        '              </title>',
      ];
    }),
  ];

  const spine: string[] = [];
  if (videoClips.length === 0) {
    const gapDur = msToRationalFrames(durationMs, fps, durationMs > 0);
    spine.push(
      ...(attached.length > 0
        ? [`            <gap name="Gap" offset="0s" duration="${gapDur}">`, ...attached, '            </gap>']
        : [`            <gap name="Gap" offset="0s" duration="${gapDur}"/>`]),
    );
  } else {
    let cursorMs = 0;
    for (let i = 0; i < videoClips.length; i++) {
      const clip = videoClips[i];
      const startMs = Math.max(0, clip.startMs);
      if (startMs > cursorMs) {
        spine.push(`            <gap name="Gap" offset="${msToRationalFrames(cursorMs, fps)}" duration="${msToRationalFrames(startMs - cursorMs, fps, true)}"/>`);
      }
      const tag = clip.kind === 'image' ? 'video' : 'asset-clip';
      const attrs = `ref="${videoResIds[i]}" offset="${msToRationalFrames(startMs, fps)}" name="${escapeXml(clip.name)}" start="0s" duration="${msToRationalFrames(clip.durationMs, fps, true)}" format="r1"`;
      spine.push(
        ...(i === 0 && attached.length > 0
          ? [`            <${tag} ${attrs}>`, ...attached, `            </${tag}>`]
          : [`            <${tag} ${attrs}/>`]),
      );
      cursorMs = Math.max(cursorMs, startMs + Math.max(0, clip.durationMs));
    }
  }

  const escapedName = escapeXml(name);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '  <resources>',
    ...resources,
    '  </resources>',
    '  <library>',
    `    <event name="${escapedName}">`,
    `      <project name="${escapedName}">`,
    `        <sequence format="r1" duration="${msToRationalFrames(durationMs, fps, durationMs > 0)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    '          <spine>',
    ...spine,
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
  ].join('\n');
}

function renderPremiereRate(fps: number, indent: string): string {
  return `${indent}<rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`;
}

function renderPremiereTracks(
  clips: readonly NleClipItem[],
  prefix: 'v' | 'a',
  width: number,
  height: number,
  fps: number,
): string[] {
  const groups = groupByTrack(clips);
  if (groups.length === 0) return ['        <track/>'];
  return groups.flatMap((group) => [
    '        <track>',
    ...group.clips.flatMap(({ clip, index }) => {
      const startFrame = msToFrames(clip.startMs, fps);
      const durFrames = msToFrames(clip.durationMs, fps, true);
      const mediaRef = safeClipRef(clip, index);
      const fileName = basenameOf(mediaRef) || mediaRef;
      const sampleXml = clip.kind === 'audio'
        ? '<audio><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></audio>'
        : `<video><samplecharacteristics><width>${width}</width><height>${height}</height></samplecharacteristics></video>`;
      return [
        `          <clipitem id="clipitem-${prefix}-${index + 1}">`,
        `            <name>${escapeXml(clip.name)}</name>`,
        `            <duration>${durFrames}</duration>`,
        renderPremiereRate(fps, '            '),
        `            <start>${startFrame}</start>`,
        `            <end>${startFrame + durFrames}</end>`,
        '            <in>0</in>',
        `            <out>${durFrames}</out>`,
        `            <file id="file-${prefix}-${index + 1}">`,
        `              <name>${escapeXml(fileName)}</name>`,
        `              <pathurl>${escapeXml(mediaRef)}</pathurl>`,
        renderPremiereRate(fps, '              '),
        `              <duration>${durFrames}</duration>`,
        `              <media>${sampleXml}</media>`,
        '            </file>',
        '          </clipitem>',
      ];
    }),
    '        </track>',
  ]);
}

export function exportPremiereXml(model: NleProjectModel): string {
  const { name, width, height, fps, durationMs, videoClips, audioClips, subtitles } = normalizeModel(model);
  const seqFrames = msToFrames(durationMs, fps, durationMs > 0);
  const markers = subtitles.flatMap((sub, i) => {
    const inFrame = msToFrames(sub.startMs, fps);
    const outFrame = Math.max(inFrame, msToFrames(sub.endMs, fps));
    return [
      '    <marker>',
      `      <name>${escapeXml(sub.id || `Subtitle ${i + 1}`)}</name>`,
      `      <comment>${escapeXml(sub.text)}</comment>`,
      `      <in>${inFrame}</in>`,
      `      <out>${outFrame}</out>`,
      '    </marker>',
    ];
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE xmeml>',
    '<xmeml version="4">',
    '  <sequence id="sequence-1">',
    `    <name>${escapeXml(name)}</name>`,
    `    <duration>${seqFrames}</duration>`,
    renderPremiereRate(fps, '    '),
    '    <timecode>',
    renderPremiereRate(fps, '      '),
    '      <string>00:00:00:00</string>',
    '      <frame>0</frame>',
    '      <displayformat>NDF</displayformat>',
    '    </timecode>',
    '    <media>',
    '      <video>',
    '        <format><samplecharacteristics>',
    renderPremiereRate(fps, '          '),
    `          <width>${width}</width><height>${height}</height><pixelaspectratio>square</pixelaspectratio>`,
    '        </samplecharacteristics></format>',
    ...renderPremiereTracks(videoClips, 'v', width, height, fps),
    '      </video>',
    '      <audio>',
    '        <format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>',
    ...renderPremiereTracks(audioClips, 'a', width, height, fps),
    '      </audio>',
    '    </media>',
    ...markers,
    '  </sequence>',
    '</xmeml>',
  ].join('\n');
}

function buildJianyingClipTracks(clips: readonly NleClipItem[], kind: 'video' | 'audio', prefix: 'v' | 'a') {
  return groupByTrack(clips).map((group) => ({
    id: `track-${kind}-${group.trackIndex}`,
    type: kind,
    segments: group.clips.map(({ clip, index }) => {
      const durUs = msToUs(clip.durationMs);
      return {
        id: `seg-${prefix}-${index + 1}`,
        material_id: `mat-${prefix}-${index + 1}`,
        source_timerange: { start: 0, duration: durUs },
        target_timerange: { start: msToUs(clip.startMs), duration: durUs },
      };
    }),
  }));
}

export function exportJianyingDraftJson(model: NleProjectModel): string {
  const { name, width, height, fps, durationMs, videoClips, audioClips, subtitles } = normalizeModel(model);
  const tracks = [
    ...buildJianyingClipTracks(videoClips, 'video', 'v'),
    ...buildJianyingClipTracks(audioClips, 'audio', 'a'),
    ...(subtitles.length > 0
      ? [{
          id: 'track-text-0',
          type: 'text' as const,
          segments: subtitles.map((sub, i) => ({
            id: `seg-t-${i + 1}`,
            material_id: `mat-t-${i + 1}`,
            source_timerange: { start: 0, duration: Math.max(0, msToUs(sub.endMs) - msToUs(sub.startMs)) },
            target_timerange: { start: msToUs(sub.startMs), duration: Math.max(0, msToUs(sub.endMs) - msToUs(sub.startMs)) },
          })),
        }]
      : []),
  ];

  return JSON.stringify(
    {
      id: 'opentv-draft-1',
      name,
      version: 360000,
      new_version: '110.0.0',
      fps,
      duration: msToUs(durationMs),
      canvas_config: { width, height, ratio: computeAspectRatioLabel(width, height) },
      materials: {
        videos: videoClips.map((clip, i) => ({
          id: `mat-v-${i + 1}`,
          type: clip.kind === 'image' ? 'photo' : 'video',
          material_name: stripIllegalXmlChars(clip.name),
          path: safeClipRef(clip, i),
          duration: msToUs(clip.durationMs),
          width,
          height,
        })),
        audios: audioClips.map((clip, i) => ({
          id: `mat-a-${i + 1}`,
          type: 'extract_music',
          name: stripIllegalXmlChars(clip.name),
          path: safeClipRef(clip, i),
          duration: msToUs(clip.durationMs),
        })),
        texts: subtitles.map((sub, i) => {
          const text = stripIllegalXmlChars(sub.text);
          return { id: `mat-t-${i + 1}`, type: 'subtitle', text, content: JSON.stringify({ text }) };
        }),
      },
      tracks,
    },
    null,
    2,
  );
}
