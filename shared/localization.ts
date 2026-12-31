export type LocalizationLocale =
  | 'zh-CN'
  | 'en-US'
  | 'ja-JP'
  | 'ko-KR'
  | 'es-ES'
  | 'fr-FR'
  | 'de-DE'
  | 'pt-BR';

export interface LocalizationLocaleMeta {
  locale: LocalizationLocale;
  iso639_2: string;
  label: string;
  nativeLabel: string;
}

function resolveNativeLabel(displayTag: string, locale: LocalizationLocale, fallback: string): string {
  if (typeof Intl === 'undefined' || typeof Intl.DisplayNames !== 'function') {
    return fallback;
  }
  return new Intl.DisplayNames([locale], { type: 'language' }).of(displayTag) ?? fallback;
}

export const LOCALIZATION_LOCALES: readonly LocalizationLocaleMeta[] = [
  { locale: 'zh-CN', iso639_2: 'zho', label: 'Chinese (Simplified)', nativeLabel: resolveNativeLabel('zh-Hans', 'zh-CN', 'Chinese (Simplified)') },
  { locale: 'en-US', iso639_2: 'eng', label: 'English', nativeLabel: 'English' },
  { locale: 'ja-JP', iso639_2: 'jpn', label: 'Japanese', nativeLabel: resolveNativeLabel('ja', 'ja-JP', 'Japanese') },
  { locale: 'ko-KR', iso639_2: 'kor', label: 'Korean', nativeLabel: resolveNativeLabel('ko', 'ko-KR', 'Korean') },
  { locale: 'es-ES', iso639_2: 'spa', label: 'Spanish', nativeLabel: 'Español' },
  { locale: 'fr-FR', iso639_2: 'fra', label: 'French', nativeLabel: 'Français' },
  { locale: 'de-DE', iso639_2: 'deu', label: 'German', nativeLabel: 'Deutsch' },
  { locale: 'pt-BR', iso639_2: 'por', label: 'Portuguese (Brazil)', nativeLabel: 'Português (Brasil)' },
] as const;

const DEFAULT_SUBTITLE_LANG = 'zho';
const DEFAULT_CUE_DURATION_MS = 3000;

const LOCALE_META_MAP: ReadonlyMap<LocalizationLocale, LocalizationLocaleMeta> = new Map(
  LOCALIZATION_LOCALES.map((meta) => [meta.locale, meta]),
);

const LOCALE_TO_ISO_LOWER: ReadonlyMap<string, string> = new Map(
  LOCALIZATION_LOCALES.map((meta) => [meta.locale.toLowerCase(), meta.iso639_2]),
);

const SHORT_TAG_TO_ISO: ReadonlyMap<string, string> = new Map([
  ['zh', 'zho'],
  ['en', 'eng'],
  ['ja', 'jpn'],
  ['ko', 'kor'],
  ['es', 'spa'],
  ['fr', 'fra'],
  ['de', 'deu'],
  ['pt', 'por'],
]);

const LOCALE_TAG_PATTERN = /^[a-z]{2}(?:[-_][a-z]{2,4})?$/i;
const ISO_639_2_PATTERN = /^[a-z]{3}$/i;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/;
const SRT_TIMING_PATTERN = /^(\d{1,3}:\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,3}:\d{2}:\d{2}[.,]\d{1,3})(?:\s+.*)?$/;
const VTT_TIMING_PATTERN = /^((?:\d{1,3}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,3}:)?\d{2}:\d{2}[.,]\d{1,3})(?:\s+.*)?$/;

export function normalizeSubtitleLanguageCode(raw?: string): string {
  if (typeof raw !== 'string' || CONTROL_CHAR_PATTERN.test(raw)) {
    return DEFAULT_SUBTITLE_LANG;
  }
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_SUBTITLE_LANG;

  const lower = trimmed.toLowerCase();
  if (ISO_639_2_PATTERN.test(lower)) {
    return lower;
  }

  if (!LOCALE_TAG_PATTERN.test(lower)) {
    return DEFAULT_SUBTITLE_LANG;
  }

  const hyphenated = lower.replace('_', '-');
  const exact = LOCALE_TO_ISO_LOWER.get(hyphenated);
  if (exact) return exact;

  const base = hyphenated.split('-')[0];
  return SHORT_TAG_TO_ISO.get(base) ?? DEFAULT_SUBTITLE_LANG;
}

export interface SubtitleCueItem {
  index?: number;
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
}

export function formatSrtTimestamp(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const millis = safe % 1000;
  const totalSec = Math.floor(safe / 1000);
  const seconds = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const minutes = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

function formatVttTimestamp(ms: number): string {
  return formatSrtTimestamp(ms).replace(',', '.');
}

function parseTimestampToMs(raw: string): number | null {
  const normalized = raw.trim().replace(',', '.');
  const dotIndex = normalized.indexOf('.');
  if (dotIndex < 0) return null;

  const timePart = normalized.slice(0, dotIndex);
  const fracPart = normalized.slice(dotIndex + 1);
  if (!/^\d{1,3}$/.test(fracPart)) return null;

  const segments = timePart.split(':');
  if (segments.length !== 2 && segments.length !== 3) return null;

  const hours = segments.length === 3 ? Number(segments[0]) : 0;
  const minutes = Number(segments[segments.length - 2]);
  const seconds = Number(segments[segments.length - 1]);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    hours < 0 ||
    minutes < 0 ||
    minutes >= 60 ||
    seconds < 0 ||
    seconds >= 60
  ) {
    return null;
  }

  const millis = Number(fracPart.padEnd(3, '0'));
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + millis;
}

function normalizeSubtitleText(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function parseSrtCues(srt: string): SubtitleCueItem[] {
  if (typeof srt !== 'string') return [];
  const normalized = normalizeSubtitleText(srt).trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n[ \t]*\n+/);
  const cues: SubtitleCueItem[] = [];

  for (const block of blocks) {
    const lines = block.split('\n');
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length < 2) continue;

    let index: number | undefined;
    let timingLineIndex = 0;
    if (/^\d+$/.test(lines[0].trim())) {
      index = Number(lines[0].trim());
      timingLineIndex = 1;
    }
    if (timingLineIndex >= lines.length - 1) continue;

    const match = SRT_TIMING_PATTERN.exec(lines[timingLineIndex].trim());
    if (!match) continue;

    const startMs = parseTimestampToMs(match[1]);
    const endMs = parseTimestampToMs(match[2]);
    if (startMs === null || endMs === null || endMs < startMs) continue;

    const text = lines
      .slice(timingLineIndex + 1)
      .join('\n')
      .trimEnd();
    if (!text.trim()) continue;

    cues.push({
      ...(index !== undefined ? { index } : {}),
      startMs,
      endMs,
      text,
    });
  }

  return cues;
}

export function buildSrtFromCues(cues: readonly SubtitleCueItem[]): string {
  if (!Array.isArray(cues) || cues.length === 0) return '';

  const blocks: string[] = [];
  for (const cue of cues) {
    if (!cue || typeof cue.text !== 'string') continue;
    const text = normalizeSubtitleText(cue.text).trim();
    if (!text) continue;

    const startMs = Number.isFinite(cue.startMs) ? Math.max(0, Math.round(cue.startMs)) : 0;
    const rawEndMs = Number.isFinite(cue.endMs) ? Math.max(0, Math.round(cue.endMs)) : startMs;
    const endMs = Math.max(startMs, rawEndMs);

    blocks.push(
      `${blocks.length + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${text}`,
    );
  }

  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

export function srtToVtt(srt: string): string {
  const cues = parseSrtCues(srt);
  if (cues.length === 0) return 'WEBVTT\n\n';

  const blocks = cues.map((cue) => {
    const startMs = Math.max(0, Math.round(cue.startMs));
    const endMs = Math.max(startMs, Math.round(cue.endMs));
    return `${formatVttTimestamp(startMs)} --> ${formatVttTimestamp(endMs)}\n${cue.text}`;
  });
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

export function vttToSrt(vtt: string): string {
  if (typeof vtt !== 'string') return '';
  const normalized = normalizeSubtitleText(vtt).trim();
  if (!normalized) return '';

  const blocks = normalized.split(/\n[ \t]*\n+/);
  const cues: SubtitleCueItem[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split('\n');
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length === 0) continue;

    const first = lines[0].trim();
    if (i === 0 && /^WEBVTT(?:[ \t].*)?$/.test(first)) continue;
    if (/^(?:NOTE|STYLE|REGION)(?:[ \t].*)?$/.test(first)) continue;

    let timingLineIndex = -1;
    if (VTT_TIMING_PATTERN.test(first)) {
      timingLineIndex = 0;
    } else if (lines.length >= 2 && VTT_TIMING_PATTERN.test(lines[1].trim())) {
      timingLineIndex = 1;
    }
    if (timingLineIndex < 0 || timingLineIndex >= lines.length - 1) continue;

    const match = VTT_TIMING_PATTERN.exec(lines[timingLineIndex].trim());
    if (!match) continue;

    const startMs = parseTimestampToMs(match[1]);
    const endMs = parseTimestampToMs(match[2]);
    if (startMs === null || endMs === null || endMs < startMs) continue;

    const text = lines
      .slice(timingLineIndex + 1)
      .join('\n')
      .trimEnd();
    if (!text.trim()) continue;

    cues.push({ startMs, endMs, text });
  }

  return buildSrtFromCues(cues);
}

export type LocalizationTaskAction =
  | 'translate_script'
  | 'dub_tts'
  | 'lip_sync'
  | 'burn_subtitles';

export interface LocalizationNodeTask {
  nodeId: string;
  nodeType: string;
  sourceText: string;
  targetLocale: LocalizationLocale;
  iso639_2: string;
  action: LocalizationTaskAction;
}

export interface LocalizationLocalePlan {
  locale: LocalizationLocale;
  iso639_2: string;
  subtitleFileName: string;
  vttFileName: string;
  tasks: LocalizationNodeTask[];
  sourceCueCount: number;
}

export interface LocalizationCanvasLike {
  nodes?: ReadonlyArray<{
    id?: string;
    type?: string;
    data?: Record<string, unknown>;
  }>;
}

const ACTION_BY_NODE_TYPE: ReadonlyMap<string, LocalizationTaskAction> = new Map([
  ['script', 'translate_script'],
  ['text', 'translate_script'],
  ['audio', 'dub_tts'],
  ['video', 'lip_sync'],
  ['editor', 'burn_subtitles'],
]);

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resolveNodeType(node: { type?: string; data?: Record<string, unknown> }): string {
  const topLevel = readNonEmptyString(node.type);
  if (topLevel) return topLevel;
  return readNonEmptyString(node.data?.nodeType) ?? '';
}

function extractShotCues(
  rawShots: unknown,
  startCursorMs: number,
): { cues: SubtitleCueItem[]; nextCursorMs: number } {
  if (!Array.isArray(rawShots)) return { cues: [], nextCursorMs: startCursorMs };

  const cues: SubtitleCueItem[] = [];
  let cursorMs = startCursorMs;

  for (const item of rawShots) {
    const shot = asRecord(item);
    if (!shot) continue;

    const explicitStartMs =
      typeof shot.startMs === 'number' && Number.isFinite(shot.startMs)
        ? Math.max(0, Math.round(shot.startMs))
        : typeof shot.startSec === 'number' && Number.isFinite(shot.startSec)
          ? Math.max(0, Math.round(shot.startSec * 1000))
          : null;
    const explicitEndMs =
      typeof shot.endMs === 'number' && Number.isFinite(shot.endMs)
        ? Math.max(0, Math.round(shot.endMs))
        : typeof shot.endSec === 'number' && Number.isFinite(shot.endSec)
          ? Math.max(0, Math.round(shot.endSec * 1000))
          : null;
    const durationMs =
      typeof shot.durationSec === 'number' && Number.isFinite(shot.durationSec) && shot.durationSec > 0
        ? Math.round(shot.durationSec * 1000)
        : DEFAULT_CUE_DURATION_MS;

    const lines = Array.isArray(shot.lines) ? shot.lines : [];
    const lineEntries: Array<{ text: string; speaker?: string }> = [];
    for (const rawLine of lines) {
      const line = asRecord(rawLine);
      if (!line) continue;
      const lineText = readNonEmptyString(line.text);
      if (!lineText) continue;
      const speaker = readNonEmptyString(line.speaker) ?? undefined;
      lineEntries.push({ text: lineText, ...(speaker ? { speaker } : {}) });
    }

    if (lineEntries.length > 0) {
      const segmentStart = explicitStartMs ?? cursorMs;
      const totalSpan =
        explicitEndMs !== null && explicitEndMs >= segmentStart
          ? explicitEndMs - segmentStart
          : durationMs;
      const perLineMs = Math.max(500, Math.round(totalSpan / lineEntries.length));
      let lineCursor = segmentStart;
      for (let idx = 0; idx < lineEntries.length; idx++) {
        const end =
          idx === lineEntries.length - 1 && explicitEndMs !== null && explicitEndMs >= lineCursor
            ? explicitEndMs
            : lineCursor + perLineMs;
        cues.push({
          startMs: lineCursor,
          endMs: Math.max(lineCursor, end),
          text: lineEntries[idx].text,
          ...(lineEntries[idx].speaker ? { speaker: lineEntries[idx].speaker } : {}),
        });
        lineCursor = Math.max(lineCursor, end);
      }
      cursorMs = Math.max(cursorMs, lineCursor);
      continue;
    }

    const fallbackText =
      readNonEmptyString(shot.dialogue) ??
      readNonEmptyString(shot.title) ??
      readNonEmptyString(shot.scene);
    if (!fallbackText) continue;

    const startMs = explicitStartMs ?? cursorMs;
    const endMs =
      explicitEndMs !== null && explicitEndMs >= startMs ? explicitEndMs : startMs + durationMs;
    cues.push({ startMs, endMs, text: fallbackText });
    cursorMs = Math.max(cursorMs, endMs);
  }

  return { cues, nextCursorMs: cursorMs };
}

function appendLineCues(
  target: SubtitleCueItem[],
  text: string,
  startCursorMs: number,
): number {
  const lines = normalizeSubtitleText(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let cursorMs = startCursorMs;
  for (const line of lines) {
    const startMs = cursorMs;
    const endMs = startMs + DEFAULT_CUE_DURATION_MS;
    target.push({ startMs, endMs, text: line });
    cursorMs = endMs;
  }
  return cursorMs;
}

function extractShotSummaryText(rawShots: unknown): string | null {
  const { cues } = extractShotCues(rawShots, 0);
  if (cues.length === 0) return null;
  return cues.map((cue) => cue.text).join('\n');
}

function extractNodeSourceText(nodeType: string, data: Record<string, unknown>): string | null {
  const orderedCandidates: Array<string | null> =
    nodeType === 'editor'
      ? [
          readNonEmptyString(data.subtitleText),
          readNonEmptyString(data.outputText),
          readNonEmptyString(data.dialogue),
          readNonEmptyString(data.dialogueText),
          readNonEmptyString(data.prompt),
          extractShotSummaryText(data.scriptShots),
        ]
      : nodeType === 'audio' || nodeType === 'video'
        ? [
            readNonEmptyString(data.dialogue),
            readNonEmptyString(data.dialogueText),
            readNonEmptyString(data.subtitleText),
            readNonEmptyString(data.outputText),
            readNonEmptyString(data.prompt),
            extractShotSummaryText(data.scriptShots),
          ]
        : [
            readNonEmptyString(data.outputText),
            extractShotSummaryText(data.scriptShots),
            readNonEmptyString(data.dialogue),
            readNonEmptyString(data.dialogueText),
            readNonEmptyString(data.subtitleText),
            readNonEmptyString(data.prompt),
          ];

  for (const candidate of orderedCandidates) {
    if (candidate) return candidate;
  }
  return null;
}

export function extractSubtitleCuesFromCanvas(
  canvas: LocalizationCanvasLike | null | undefined,
): SubtitleCueItem[] {
  if (!canvas || !Array.isArray(canvas.nodes)) return [];

  const primaryCues: SubtitleCueItem[] = [];
  let cursorMs = 0;

  for (const node of canvas.nodes) {
    const data = asRecord(node?.data);
    if (!data) continue;

    const subtitleText = readNonEmptyString(data.subtitleText);
    if (subtitleText) {
      const parsed = parseSrtCues(subtitleText);
      if (parsed.length > 0) {
        for (const cue of parsed) {
          primaryCues.push({ startMs: cue.startMs, endMs: cue.endMs, text: cue.text });
          cursorMs = Math.max(cursorMs, cue.endMs);
        }
      } else {
        cursorMs = appendLineCues(primaryCues, subtitleText, cursorMs);
      }
      continue;
    }

    const shotResult = extractShotCues(data.scriptShots, cursorMs);
    if (shotResult.cues.length > 0) {
      primaryCues.push(...shotResult.cues);
      cursorMs = shotResult.nextCursorMs;
      continue;
    }

    const dialogue = readNonEmptyString(data.dialogue) ?? readNonEmptyString(data.dialogueText);
    if (dialogue) {
      cursorMs = appendLineCues(primaryCues, dialogue, cursorMs);
      continue;
    }

    const outputText = readNonEmptyString(data.outputText);
    if (outputText) {
      const parsed = parseSrtCues(outputText);
      if (parsed.length > 0) {
        for (const cue of parsed) {
          primaryCues.push({ startMs: cue.startMs, endMs: cue.endMs, text: cue.text });
          cursorMs = Math.max(cursorMs, cue.endMs);
        }
      } else {
        cursorMs = appendLineCues(primaryCues, outputText, cursorMs);
      }
    }
  }

  if (primaryCues.length > 0) {
    return primaryCues.map((cue, idx) => ({ ...cue, index: idx + 1 }));
  }

  const fallbackCues: SubtitleCueItem[] = [];
  let fallbackCursorMs = 0;
  for (const node of canvas.nodes) {
    const data = asRecord(node?.data);
    if (!data) continue;
    const prompt = readNonEmptyString(data.prompt);
    if (!prompt) continue;
    fallbackCursorMs = appendLineCues(fallbackCues, prompt, fallbackCursorMs);
  }
  return fallbackCues.map((cue, idx) => ({ ...cue, index: idx + 1 }));
}

export function buildLocalizationPlan(
  canvas: LocalizationCanvasLike | null | undefined,
  targetLocales: readonly LocalizationLocale[],
): LocalizationLocalePlan[] {
  if (!Array.isArray(targetLocales) || targetLocales.length === 0) return [];

  const uniqueMetas: LocalizationLocaleMeta[] = [];
  const seen = new Set<LocalizationLocale>();
  for (const locale of targetLocales) {
    const meta = LOCALE_META_MAP.get(locale);
    if (!meta || seen.has(meta.locale)) continue;
    seen.add(meta.locale);
    uniqueMetas.push(meta);
  }
  if (uniqueMetas.length === 0) return [];

  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
  const sourceEntries: Array<{
    nodeId: string;
    nodeType: string;
    sourceText: string;
    action: LocalizationTaskAction;
  }> = [];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    const nodeType = resolveNodeType(node);
    const action = ACTION_BY_NODE_TYPE.get(nodeType);
    if (!action) continue;
    const data = asRecord(node.data);
    if (!data) continue;
    const sourceText = extractNodeSourceText(nodeType, data);
    if (!sourceText) continue;
    const nodeId = readNonEmptyString(node.id) ?? `node-${i}`;
    sourceEntries.push({ nodeId, nodeType, sourceText, action });
  }

  const sourceCueCount = extractSubtitleCuesFromCanvas(canvas).length;

  return uniqueMetas.map((meta) => ({
    locale: meta.locale,
    iso639_2: meta.iso639_2,
    subtitleFileName: `subtitles-${meta.locale}.srt`,
    vttFileName: `subtitles-${meta.locale}.vtt`,
    sourceCueCount,
    tasks: sourceEntries.map((entry) => ({
      nodeId: entry.nodeId,
      nodeType: entry.nodeType,
      sourceText: entry.sourceText,
      targetLocale: meta.locale,
      iso639_2: meta.iso639_2,
      action: entry.action,
    })),
  }));
}
