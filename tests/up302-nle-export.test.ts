import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  buildNleProjectModel,
  escapeXml,
  exportFcpxml,
  exportJianyingDraftJson,
  exportPremiereXml,
  sanitizeNleMediaRef,
  type NleProjectModel,
} from '../shared/nle-export.ts';

function assertWellFormedXmlSubset(xml: string): void {
  const withoutProlog = xml
    .replace(/^<\?xml[^?]*\?>\s*/, '')
    .replace(/^<!DOCTYPE[^>]*>\s*/, '');

  const stack: string[] = [];
  const tokenPattern =
    /<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*="(?:[^"<>&]|&(?:amp|lt|gt|quot|apos);)*")*)\s*(\/?)>|([^<>]+)/g;
  let lastIndex = 0;

  for (const match of withoutProlog.matchAll(tokenPattern)) {
    assert.equal(match.index, lastIndex, `unexpected XML syntax near ${withoutProlog.slice(lastIndex, lastIndex + 40)}`);
    lastIndex += match[0].length;
    const [, closeTag, openTag, , selfClose, text] = match;
    if (closeTag) {
      const top = stack.pop();
      assert.equal(top, closeTag, `mismatched closing tag </${closeTag}>, expected </${top}>`);
    } else if (openTag) {
      if (!selfClose) {
        stack.push(openTag);
      }
    } else if (text) {
      assert.equal(text.includes('<'), false);
      assert.equal(text.includes('>'), false);
    }
  }

  assert.equal(lastIndex, withoutProlog.length, `unparsed XML tail: ${withoutProlog.slice(lastIndex)}`);
  assert.deepEqual(stack, [], 'unclosed XML tags remain');
}

test('shared/nle-export.ts has zero Node imports and zero literal CJK characters', async () => {
  const source = await readFile(new URL('../shared/nle-export.ts', import.meta.url), 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(source), false);
});

test('escapeXml escapes XML entities and strips illegal XML 1.0 control characters', () => {
  assert.equal(
    escapeXml(`A & B <tag> "quoted" 'single'\u0000\u0007\u000B\u000C\u001F\u007F\uFFFE\uFFFF`),
    'A &amp; B &lt;tag&gt; &quot;quoted&quot; &apos;single&apos;',
  );
  // Preserves tab, LF, CR and valid surrogate pairs (emoji)
  assert.equal(escapeXml('line1\tok\nline2\r\n\u{1F3AC}'), 'line1\tok\nline2\r\n\u{1F3AC}');
  // Strips lone high/low surrogates
  assert.equal(escapeXml('a\uD800b\uDC00c'), 'abc');
});

test('sanitizeNleMediaRef strips local absolute paths, file://, traversal, unsafe schemes and secrets', () => {
  assert.equal(sanitizeNleMediaRef('assets/video/shot-01.mp4'), 'assets/video/shot-01.mp4');
  assert.equal(sanitizeNleMediaRef('./assets/audio/vo.wav?token=secret#t=2'), 'assets/audio/vo.wav');
  assert.equal(sanitizeNleMediaRef('/Users/alice/projects/secret/shot-01.mp4'), 'shot-01.mp4');
  assert.equal(sanitizeNleMediaRef('/Users/alice/my%20clip.mp4?apiKey=123'), 'my clip.mp4');
  assert.equal(sanitizeNleMediaRef('C:\\Users\\alice\\Videos\\intro.mp4'), 'intro.mp4');
  assert.equal(sanitizeNleMediaRef('D:/work/private/out.wav'), 'out.wav');
  assert.equal(sanitizeNleMediaRef('\\\\server\\share\\dir\\clip.mp4'), 'clip.mp4');
  assert.equal(sanitizeNleMediaRef('file:///Users/alice/Desktop/final.mp4?sig=abc#frag'), 'final.mp4');
  assert.equal(sanitizeNleMediaRef('file://localhost/C:/temp/take.mp4'), 'take.mp4');
  assert.equal(sanitizeNleMediaRef('../../../etc/passwd'), 'passwd');
  assert.equal(sanitizeNleMediaRef('assets/../../secret/clip.mp4'), 'clip.mp4');
  assert.equal(sanitizeNleMediaRef('assets/%2e%2e/secret/clip.mp4'), 'clip.mp4');
  assert.equal(sanitizeNleMediaRef('~/Downloads/take.mov'), 'take.mov');
  assert.equal(sanitizeNleMediaRef('https://user:pass@cdn.example.com/media/hero.mp4?Signature=secret'), 'hero.mp4');
  assert.equal(sanitizeNleMediaRef('data:image/png;base64,iVBORw0KGgo='), '');
  assert.equal(sanitizeNleMediaRef('blob:https://app.example.com/1234'), '');
  assert.equal(sanitizeNleMediaRef('javascript:alert(1)'), '');
  assert.equal(sanitizeNleMediaRef(''), '');
  assert.equal(sanitizeNleMediaRef('..'), '');
  assert.equal(sanitizeNleMediaRef('/'), '');
  assert.equal(sanitizeNleMediaRef('C:\\Users\\alice\\'), '');
});

test('buildNleProjectModel applies defaults, clamps options and extracts clips and subtitles', () => {
  const empty = buildNleProjectModel('', null, { width: -10, height: Number.NaN, fps: 120 });
  assert.equal(empty.name, 'Untitled Project');
  assert.equal(empty.width, 1080);
  assert.equal(empty.height, 1920);
  assert.equal(empty.fps, 60);
  assert.equal(empty.durationMs, 0);
  assert.deepEqual(empty.videoClips, []);
  assert.deepEqual(empty.audioClips, []);
  assert.deepEqual(empty.subtitles, []);

  assert.equal(buildNleProjectModel('Test', {}, { fps: 10 }).fps, 24);
  assert.equal(buildNleProjectModel('Test', {}, { fps: 25 }).fps, 25);
  assert.equal(buildNleProjectModel('Test', {}, { fps: 29.97 }).fps, 30);
  assert.equal(buildNleProjectModel('Test', {}, { fps: 0 }).fps, 30);

  const model = buildNleProjectModel('Episode & "1"', {
    nodes: [
      {
        id: 'n-script',
        type: 'script',
        data: {
          label: 'Script',
          scriptShots: [
            { durationSec: 2, lines: [{ speaker: 'Alice', text: 'Watch <out>!' }] },
            { durationSec: 3, dialogue: "It's live" },
          ],
          outputAssets: [{ id: 'a-script', kind: 'script', relativePath: 'scripts/ep1.md', name: 'ep1.md' }],
        },
      },
      {
        id: 'n-img',
        type: 'image',
        data: {
          label: 'Opening Frame',
          outputAssets: [
            {
              id: 'a-img',
              kind: 'image',
              relativePath: '/Users/alice/secret/open.png?token=xyz',
              name: 'open.png',
            },
          ],
        },
      },
      {
        id: 'n-vid',
        type: 'video',
        data: {
          label: 'Action Shot',
          durationSec: 4,
          prompt: 'Wide camera dolly through rain',
          outputAssets: [
            {
              id: 'a-vid',
              kind: 'video',
              relativePath: 'assets/video/shot-1.mp4',
              name: 'Shot <1> & "Go"',
            },
          ],
        },
      },
      {
        id: 'n-vo',
        type: 'audio',
        data: {
          label: 'VO Track',
          audioTrackKind: 'voiceover',
          outputAssets: [
            {
              id: 'a-vo',
              kind: 'audio',
              relativePath: 'C:\\Users\\alice\\vo.wav',
              durationSec: 3.5,
              name: 'VO 1',
            },
          ],
        },
      },
      {
        id: 'n-bgm',
        type: 'audio',
        data: {
          label: 'BGM Track',
          audioTrackKind: 'bgm',
          outputAssets: [
            {
              id: 'a-bgm',
              kind: 'audio',
              relativePath: 'assets/audio/bgm.mp3',
              durationSec: 9,
              name: 'BGM',
            },
          ],
        },
      },
      {
        id: 'n-text',
        type: 'text',
        data: {
          outputText: 'Final line',
        },
      },
    ],
  });

  assert.equal(model.width, 1080);
  assert.equal(model.height, 1920);
  assert.equal(model.fps, 30);
  assert.equal(model.durationMs, 9000);
  assert.equal(model.videoClips.length, 2);
  assert.deepEqual(
    model.videoClips.map((c) => [c.id, c.kind, c.mediaRef, c.startMs, c.durationMs, c.trackIndex]),
    [
      ['a-img', 'image', 'open.png', 0, 5000, 0],
      ['a-vid', 'video', 'assets/video/shot-1.mp4', 5000, 4000, 0],
    ],
  );
  assert.equal(model.audioClips.length, 2);
  assert.deepEqual(
    model.audioClips.map((c) => [c.id, c.mediaRef, c.startMs, c.durationMs, c.trackIndex]),
    [
      ['a-vo', 'vo.wav', 0, 3500, 0],
      ['a-bgm', 'assets/audio/bgm.mp3', 0, 9000, 1],
    ],
  );
  assert.deepEqual(model.subtitles, [
    { id: 'sub-1', startMs: 0, endMs: 2000, text: 'Alice: Watch <out>!' },
    { id: 'sub-2', startMs: 2000, endMs: 5000, text: "It's live" },
    { id: 'sub-3', startMs: 5000, endMs: 8000, text: 'Final line' },
  ]);
});

test('buildNleProjectModel parses SRT cues in outputText and ignores visual prompts', () => {
  const model = buildNleProjectModel('SRT Test', {
    nodes: [
      {
        id: 'n-vid',
        type: 'video',
        data: { prompt: 'A dramatic close-up prompt that is not a subtitle' },
      },
      {
        id: 'n-sub',
        type: 'text',
        data: {
          outputText: '1\n00:00:01,000 --> 00:00:02,500\nHello SRT\n',
        },
      },
    ],
  });
  assert.deepEqual(model.subtitles, [
    { id: 'sub-1', startMs: 1000, endMs: 2500, text: 'Hello SRT' },
  ]);
  assert.equal(model.durationMs, 2500);
});

test('exportFcpxml emits valid FCPXML 1.10 with rational durations, escaped XML and sanitized paths', () => {
  const model: NleProjectModel = {
    name: 'Drama & <Pilot> "1"\u0000',
    width: 1080,
    height: 1920,
    fps: 30,
    durationMs: 5000,
    videoClips: [
      {
        id: 'v1',
        name: `Shot '1' & <Intro>\u0008`,
        kind: 'video',
        mediaRef: 'file:///Users/alice/secret/shot-1.mp4?token=leak',
        startMs: 0,
        durationMs: 5000,
        trackIndex: 0,
      },
    ],
    audioClips: [
      {
        id: 'a1',
        name: 'VO <Main>',
        kind: 'audio',
        mediaRef: 'C:\\Users\\alice\\vo.wav',
        startMs: 0,
        durationMs: 3000,
        trackIndex: 0,
      },
    ],
    subtitles: [
      { id: 'sub-1', startMs: 500, endMs: 2500, text: `Hello & "world" <1>\u0007` },
    ],
  };

  const xml = exportFcpxml(model);
  assertWellFormedXmlSubset(xml);
  assert.match(xml, /<fcpxml version="1\.10">/);
  assert.match(xml, /<resources>/);
  assert.match(xml, /<format id="r1"[^>]*frameDuration="1\/30s" width="1080" height="1920"\/>/);
  assert.match(xml, /<asset id="r2"[^>]*duration="150\/30s"/);
  assert.match(xml, /<spine>/);
  assert.match(xml, /<audio ref="r3"[^>]*duration="90\/30s"\/>/);
  assert.match(xml, /<effect id="r4" name="Basic Title"/);
  assert.equal(xml.includes('/Users/alice'), false);
  assert.equal(xml.includes('C:\\Users'), false);
  assert.equal(xml.includes('token=leak'), false);
  assert.equal(xml.includes('file://'), false);
  assert.equal(xml.includes('\u0000'), false);
  assert.equal(xml.includes('Drama &amp; &lt;Pilot&gt; &quot;1&quot;'), true);
  assert.equal(xml.includes('Hello &amp; &quot;world&quot; &lt;1&gt;'), true);
});

test('exportPremiereXml emits valid xmeml v4 with sequence, rate, tracks and sanitized refs', () => {
  const model: NleProjectModel = {
    name: 'Reel <A> & "B"',
    width: 1920,
    height: 1080,
    fps: 24,
    durationMs: 5000,
    videoClips: [
      {
        id: 'v1',
        name: "Clip '1'",
        kind: 'image',
        mediaRef: '/Users/secret/frame.png?sig=123',
        startMs: 0,
        durationMs: 5000,
        trackIndex: 0,
      },
    ],
    audioClips: [
      {
        id: 'a1',
        name: 'SFX & Boom',
        kind: 'audio',
        mediaRef: 'assets/audio/boom.wav',
        startMs: 1000,
        durationMs: 2000,
        trackIndex: 2,
      },
    ],
    subtitles: [
      { id: 'sub-1', startMs: 0, endMs: 2000, text: '<Line> & "Quote"' },
    ],
  };

  const xml = exportPremiereXml(model);
  assertWellFormedXmlSubset(xml);
  assert.match(xml, /<xmeml version="4">/);
  assert.match(xml, /<sequence id="sequence-1">/);
  assert.match(xml, /<timebase>24<\/timebase>/);
  assert.match(xml, /<duration>120<\/duration>/);
  assert.match(xml, /<video>[\s\S]*<track>[\s\S]*<clipitem id="clipitem-v-1">/);
  assert.match(xml, /<audio>[\s\S]*<track>[\s\S]*<clipitem id="clipitem-a-1">/);
  assert.match(xml, /<pathurl>frame\.png<\/pathurl>/);
  assert.match(xml, /<pathurl>assets\/audio\/boom\.wav<\/pathurl>/);
  assert.match(xml, /<comment>&lt;Line&gt; &amp; &quot;Quote&quot;<\/comment>/);
  assert.equal(xml.includes('/Users/secret'), false);
  assert.equal(xml.includes('sig=123'), false);
});

test('exportJianyingDraftJson emits valid JSON with microsecond integer timing', () => {
  const model: NleProjectModel = {
    name: 'Draft 1',
    width: 1080,
    height: 1920,
    fps: 30,
    durationMs: 5000,
    videoClips: [
      {
        id: 'v1',
        name: 'Clip 1',
        kind: 'video',
        mediaRef: '/Users/alice/clip.mp4?token=abc',
        startMs: 0,
        durationMs: 3250,
        trackIndex: 0,
      },
      {
        id: 'v2',
        name: 'Still 2',
        kind: 'image',
        mediaRef: 'assets/frame.png',
        startMs: 3250,
        durationMs: 1750,
        trackIndex: 0,
      },
    ],
    audioClips: [
      {
        id: 'a1',
        name: 'VO',
        kind: 'audio',
        mediaRef: 'C:\\secret\\vo.mp3',
        startMs: 500,
        durationMs: 2500,
        trackIndex: 0,
      },
    ],
    subtitles: [
      { id: 'sub-1', startMs: 100, endMs: 1600, text: 'Hello Jianying' },
    ],
  };

  const raw = exportJianyingDraftJson(model);
  assert.equal(raw.includes('/Users/alice'), false);
  assert.equal(raw.includes('C:\\secret'), false);
  assert.equal(raw.includes('token=abc'), false);

  const draft = JSON.parse(raw) as {
    fps: number;
    duration: number;
    canvas_config: { width: number; height: number; ratio: string };
    materials: {
      videos: Array<{ type: string; path: string; duration: number }>;
      audios: Array<{ path: string; duration: number }>;
      texts: Array<{ type: string; text: string; content: string }>;
    };
    tracks: Array<{
      type: string;
      segments: Array<{
        source_timerange: { start: number; duration: number };
        target_timerange: { start: number; duration: number };
      }>;
    }>;
  };

  assert.equal(draft.fps, 30);
  assert.equal(draft.duration, 5_000_000);
  assert.deepEqual(draft.canvas_config, { width: 1080, height: 1920, ratio: '9:16' });
  assert.equal(draft.materials.videos[0].path, 'clip.mp4');
  assert.equal(draft.materials.videos[0].duration, 3_250_000);
  assert.equal(draft.materials.videos[1].type, 'photo');
  assert.equal(draft.materials.audios[0].path, 'vo.mp3');
  assert.equal(draft.materials.audios[0].duration, 2_500_000);
  assert.equal(draft.tracks.length, 3);
  assert.deepEqual(draft.tracks[0].segments[1].target_timerange, {
    start: 3_250_000,
    duration: 1_750_000,
  });
  assert.deepEqual(draft.tracks[1].segments[0].target_timerange, {
    start: 500_000,
    duration: 2_500_000,
  });
  assert.deepEqual(draft.tracks[2].segments[0].target_timerange, {
    start: 100_000,
    duration: 1_500_000,
  });
  assert.deepEqual(JSON.parse(draft.materials.texts[0].content), { text: 'Hello Jianying' });
  assert.equal(Number.isInteger(draft.duration), true);
  for (const track of draft.tracks) {
    for (const seg of track.segments) {
      assert.equal(Number.isInteger(seg.source_timerange.start), true);
      assert.equal(Number.isInteger(seg.source_timerange.duration), true);
      assert.equal(Number.isInteger(seg.target_timerange.start), true);
      assert.equal(Number.isInteger(seg.target_timerange.duration), true);
    }
  }
});

test('exporters handle empty models cleanly', () => {
  const empty = buildNleProjectModel('Empty', undefined);
  assertWellFormedXmlSubset(exportFcpxml(empty));
  assertWellFormedXmlSubset(exportPremiereXml(empty));
  const draft = JSON.parse(exportJianyingDraftJson(empty)) as { duration: number; tracks: unknown[] };
  assert.equal(draft.duration, 0);
  assert.deepEqual(draft.tracks, []);
});
