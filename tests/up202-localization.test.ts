import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries, stitchClips, videoEncoderArgs } from '../server/media/ffmpeg.ts';
import {
  LOCALIZATION_LOCALES,
  buildLocalizationPlan,
  buildSrtFromCues,
  extractSubtitleCuesFromCanvas,
  formatSrtTimestamp,
  normalizeSubtitleLanguageCode,
  parseSrtCues,
  srtToVtt,
  vttToSrt,
  type LocalizationLocale,
} from '../shared/localization.ts';

const exec = promisify(execFile);

test('LOCALIZATION_LOCALES declares the eight supported locales and exact ISO-639-2 codes', () => {
  assert.deepEqual(
    LOCALIZATION_LOCALES.map((m) => [m.locale, m.iso639_2]),
    [
      ['zh-CN', 'zho'],
      ['en-US', 'eng'],
      ['ja-JP', 'jpn'],
      ['ko-KR', 'kor'],
      ['es-ES', 'spa'],
      ['fr-FR', 'fra'],
      ['de-DE', 'deu'],
      ['pt-BR', 'por'],
    ],
  );
  for (const meta of LOCALIZATION_LOCALES) {
    assert.ok(meta.label.length > 0);
    assert.ok(meta.nativeLabel.length > 0);
  }
});

test('shared/localization.ts contains no literal CJK characters', async () => {
  const source = await readFile(new URL('../shared/localization.ts', import.meta.url), 'utf8');
  assert.equal(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(source), false);
});

test('normalizeSubtitleLanguageCode resolves locales, short tags, ISO-639-2 and rejects injection', () => {
  assert.equal(normalizeSubtitleLanguageCode(undefined), 'zho');
  assert.equal(normalizeSubtitleLanguageCode(''), 'zho');
  assert.equal(normalizeSubtitleLanguageCode('   '), 'zho');
  assert.equal(normalizeSubtitleLanguageCode('zh-CN'), 'zho');
  assert.equal(normalizeSubtitleLanguageCode('en-US'), 'eng');
  assert.equal(normalizeSubtitleLanguageCode('en_us'), 'eng');
  assert.equal(normalizeSubtitleLanguageCode('ja-JP'), 'jpn');
  assert.equal(normalizeSubtitleLanguageCode('ko-KR'), 'kor');
  assert.equal(normalizeSubtitleLanguageCode('es-ES'), 'spa');
  assert.equal(normalizeSubtitleLanguageCode('fr-FR'), 'fra');
  assert.equal(normalizeSubtitleLanguageCode('de-DE'), 'deu');
  assert.equal(normalizeSubtitleLanguageCode('pt-BR'), 'por');
  assert.equal(normalizeSubtitleLanguageCode('en'), 'eng');
  assert.equal(normalizeSubtitleLanguageCode('JA'), 'jpn');
  assert.equal(normalizeSubtitleLanguageCode('zh'), 'zho');
  assert.equal(normalizeSubtitleLanguageCode('ko'), 'kor');
  assert.equal(normalizeSubtitleLanguageCode('es'), 'spa');
  assert.equal(normalizeSubtitleLanguageCode('fr'), 'fra');
  assert.equal(normalizeSubtitleLanguageCode('de'), 'deu');
  assert.equal(normalizeSubtitleLanguageCode('pt'), 'por');
  assert.equal(normalizeSubtitleLanguageCode('en-GB'), 'eng');
  assert.equal(normalizeSubtitleLanguageCode('ENG'), 'eng');
  assert.equal(normalizeSubtitleLanguageCode('jpn'), 'jpn');
  assert.equal(normalizeSubtitleLanguageCode(' zho '), 'zho');
  assert.equal(normalizeSubtitleLanguageCode('ita'), 'ita');

  // Malformed or injection strings must safely fall back to 'zho'
  for (const bad of [
    'eng;rm -rf /',
    'eng\n-y',
    'en-US\r\n',
    'eng\0bad',
    'language=eng',
    'en/us',
    'abcd',
    'xx',
    '123',
    'e$',
    '-filter',
  ]) {
    assert.equal(normalizeSubtitleLanguageCode(bad), 'zho', `expected fallback for ${JSON.stringify(bad)}`);
  }
});

test('formatSrtTimestamp clamps negatives and formats HH:MM:SS,mmm', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(-500), '00:00:00,000');
  assert.equal(formatSrtTimestamp(Number.NaN), '00:00:00,000');
  assert.equal(formatSrtTimestamp(1234), '00:00:01,234');
  assert.equal(formatSrtTimestamp(3_661_045), '01:01:01,045');
  assert.equal(formatSrtTimestamp(36_000_000), '10:00:00,000');
});

test('parseSrtCues handles BOM, CRLF, multi-line text, optional indices and skips malformed blocks', () => {
  const raw = [
    '\uFEFF1',
    '00:00:00,500 --> 00:00:02,000',
    'First line',
    'Second line',
    '',
    'not-a-cue',
    'garbage',
    '',
    '2',
    '00:00:05,000 --> 00:00:04,000',
    'Backwards timing',
    '',
    '3',
    '00:99:00,000 --> 00:99:02,000',
    'Invalid minutes',
    '',
    '00:00:03,250 --> 00:00:05,750',
    'Indexless cue',
  ].join('\r\n');

  const cues = parseSrtCues(raw);
  assert.deepEqual(cues, [
    { index: 1, startMs: 500, endMs: 2000, text: 'First line\nSecond line' },
    { startMs: 3250, endMs: 5750, text: 'Indexless cue' },
  ]);
  assert.deepEqual(parseSrtCues(''), []);
});

test('buildSrtFromCues outputs 1-indexed SRT and clamps endMs >= startMs', () => {
  const srt = buildSrtFromCues([
    { index: 99, startMs: 5000, endMs: 3000, text: 'Clamped cue' },
    { startMs: -100, endMs: 1200, text: '  ' },
    { startMs: 5000, endMs: 7500, text: 'Line A\r\nLine B' },
  ]);
  assert.equal(
    srt,
    [
      '1',
      '00:00:05,000 --> 00:00:05,000',
      'Clamped cue',
      '',
      '2',
      '00:00:05,000 --> 00:00:07,500',
      'Line A',
      'Line B',
    ].join('\n') + '\n',
  );
  assert.equal(buildSrtFromCues([]), '');
});

test('srtToVtt and vttToSrt round-trip cleanly and ignore NOTE/STYLE blocks', () => {
  const srt = buildSrtFromCues([
    { startMs: 0, endMs: 2500, text: 'Hello world' },
    { startMs: 3000, endMs: 6125, text: 'Two lines\nSecond line' },
  ]);
  const vtt = srtToVtt(srt);
  assert.equal(
    vtt,
    'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nHello world\n\n00:00:03.000 --> 00:00:06.125\nTwo lines\nSecond line\n',
  );
  assert.equal(srtToVtt(''), 'WEBVTT\n\n');

  const annotatedVtt = [
    '\uFEFFWEBVTT - Demo Track',
    '',
    'NOTE comment block',
    'ignore me',
    '',
    'STYLE',
    '::cue { color: white; }',
    '',
    'intro-1',
    '00:00.000 --> 00:02.500 align:start',
    'Hello world',
    '',
    '00:00:03.000 --> 00:00:06.125',
    'Two lines',
    'Second line',
  ].join('\r\n');
  assert.equal(vttToSrt(annotatedVtt), srt);
});

test('extractSubtitleCuesFromCanvas extracts scriptShots, dialogue, SRT text and falls back to prompt', () => {
  const fromShots = extractSubtitleCuesFromCanvas({
    nodes: [
      {
        id: 'script-1',
        type: 'script',
        data: {
          scriptShots: [
            { id: 's1', index: 1, title: 'Open', scene: 'Street', dialogue: 'Let us go.', durationSec: 2 },
            {
              id: 's2',
              index: 2,
              title: 'Reply',
              scene: 'Alley',
              lines: [
                { speaker: 'A', text: 'Wait.' },
                { speaker: 'B', text: 'Do you hear that?' },
              ],
              durationSec: 4,
            },
          ],
          outputText: 'Should not duplicate',
        },
      },
      { id: 'video-1', type: 'video', data: { prompt: 'Rainy street wide shot' } },
    ],
  });
  assert.deepEqual(fromShots, [
    { index: 1, startMs: 0, endMs: 2000, text: 'Let us go.' },
    { index: 2, startMs: 2000, endMs: 4000, text: 'Wait.', speaker: 'A' },
    { index: 3, startMs: 4000, endMs: 6000, text: 'Do you hear that?', speaker: 'B' },
  ]);

  const fromOutput = extractSubtitleCuesFromCanvas({
    nodes: [{ id: 'text-1', type: 'text', data: { outputText: 'Line one\nLine two' } }],
  });
  assert.deepEqual(fromOutput, [
    { index: 1, startMs: 0, endMs: 3000, text: 'Line one' },
    { index: 2, startMs: 3000, endMs: 6000, text: 'Line two' },
  ]);

  const fromPrompt = extractSubtitleCuesFromCanvas({
    nodes: [{ id: 'video-1', type: 'video', data: { prompt: 'Fallback narration' } }],
  });
  assert.deepEqual(fromPrompt, [
    { index: 1, startMs: 0, endMs: 3000, text: 'Fallback narration' },
  ]);

  const fromExistingSrt = extractSubtitleCuesFromCanvas({
    nodes: [
      {
        id: 'editor-1',
        type: 'editor',
        data: { subtitleText: '1\n00:00:01,000 --> 00:00:02,500\nExisting cue\n' },
      },
    ],
  });
  assert.deepEqual(fromExistingSrt, [
    { index: 1, startMs: 1000, endMs: 2500, text: 'Existing cue' },
  ]);

  assert.deepEqual(extractSubtitleCuesFromCanvas(null), []);
  assert.deepEqual(extractSubtitleCuesFromCanvas({}), []);
});

test('buildLocalizationPlan deduplicates locales, filters invalid entries and maps node actions', () => {
  const canvas = {
    nodes: [
      { id: 'n-script', type: 'script', data: { outputText: 'Opening monologue' } },
      { id: 'n-text', type: 'text', data: { prompt: 'Tagline copy' } },
      { id: 'n-audio', type: 'audio', data: { dialogue: 'Spoken line' } },
      { id: 'n-video', type: 'video', data: { prompt: 'Hero close-up' } },
      { id: 'n-editor', type: 'editor', data: { subtitleText: 'Final caption' } },
      { id: 'n-image', type: 'image', data: { prompt: 'Ignored image node' } },
      { id: 'n-empty', type: 'text', data: { outputText: '   ' } },
    ],
  };

  const plans = buildLocalizationPlan(canvas, [
    'en-US',
    'ja-JP',
    'en-US',
    'invalid-XX' as LocalizationLocale,
  ]);
  assert.equal(plans.length, 2);

  assert.equal(plans[0].locale, 'en-US');
  assert.equal(plans[0].iso639_2, 'eng');
  assert.equal(plans[0].subtitleFileName, 'subtitles-en-US.srt');
  assert.equal(plans[0].vttFileName, 'subtitles-en-US.vtt');
  assert.equal(plans[0].sourceCueCount, 3);
  assert.deepEqual(
    plans[0].tasks.map((t) => [t.nodeId, t.nodeType, t.action, t.iso639_2]),
    [
      ['n-script', 'script', 'translate_script', 'eng'],
      ['n-text', 'text', 'translate_script', 'eng'],
      ['n-audio', 'audio', 'dub_tts', 'eng'],
      ['n-video', 'video', 'lip_sync', 'eng'],
      ['n-editor', 'editor', 'burn_subtitles', 'eng'],
    ],
  );

  assert.equal(plans[1].locale, 'ja-JP');
  assert.equal(plans[1].iso639_2, 'jpn');
  assert.equal(plans[1].subtitleFileName, 'subtitles-ja-JP.srt');
  assert.equal(plans[1].vttFileName, 'subtitles-ja-JP.vtt');
  assert.equal(plans[1].tasks.length, 5);
  assert.deepEqual(buildLocalizationPlan(canvas, []), []);
});

test('stitchClips applies normalized subtitleLanguage metadata and defaults to zho', async (t) => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) {
    t.skip('ffmpeg or ffprobe not available');
    return;
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-up202-sublang-'));
  try {
    const clip = path.join(dir, 'base.mp4');
    await exec(ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=10:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      ...await videoEncoderArgs(ffmpeg, 160, 120, 10),
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip,
    ]);

    const probeSubLang = async (outPath: string) => {
      const { stdout } = await exec(ffprobe, [
        '-v', 'error', '-select_streams', 's:0',
        '-show_entries', 'stream_tags=language', '-of', 'default=noprint_wrappers=1:nokey=1',
        outPath,
      ]);
      return stdout.trim();
    };

    const cues = [{ startSec: 0, endSec: 0.8, text: 'Hello subtitle' }];

    const outDefault = path.join(dir, 'default.mp4');
    await stitchClips({ clips: [{ path: clip }], width: 160, height: 120, fps: 10, subtitles: cues, outputPath: outDefault });
    assert.equal(await probeSubLang(outDefault), 'zho');

    const outEn = path.join(dir, 'en.mp4');
    await stitchClips({
      clips: [{ path: clip }], width: 160, height: 120, fps: 10,
      subtitles: cues, subtitleLanguage: 'en-US', outputPath: outEn,
    });
    assert.equal(await probeSubLang(outEn), 'eng');

    const outBad = path.join(dir, 'bad.mp4');
    await stitchClips({
      clips: [{ path: clip }], width: 160, height: 120, fps: 10,
      subtitles: cues, subtitleLanguage: 'eng;bad=1', outputPath: outBad,
    });
    assert.equal(await probeSubLang(outBad), 'zho');
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
