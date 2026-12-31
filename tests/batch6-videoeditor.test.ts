import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { EditorTimelineClip, EditorTimelineState } from '../shared/types.ts';
import {
  buildExportTimeline,
  rippleCompactTimeline,
  rippleCompactVideoTrack,
  splitClipAtTime,
} from '../web/src/components/workbenches/videoeditor/timelineUtils.ts';

function clip(overrides: Partial<EditorTimelineClip> & Pick<EditorTimelineClip, 'id' | 'track' | 'startSec' | 'durationSec'>): EditorTimelineClip {
  return {
    label: overrides.id,
    assetPath: `assets/${overrides.id}.mp4`,
    kind: overrides.track === 'video' ? 'video' : 'audio',
    ...overrides,
  };
}

describe('Batch 6 Video Editor fixes', () => {
  it('assigns unique deterministic IDs when splitClipAtTime collides within 10ms buckets', () => {
    const base = clip({ id: 'c1', track: 'video', startSec: 0, durationSec: 5 });

    // First split at 1.001 creates c1-s100.
    const first = splitClipAtTime([base], 'c1', 1.001);
    assert.equal(first.length, 2);
    assert.equal(first[1].id, 'c1-s100');

    // Colliding splits within the same 10ms bucket (1.004, 1.003) must stay unique across all tracks.
    const existingOther = clip({ id: 'c1-s100', track: 'audio-vo', startSec: 2, durationSec: 2 });
    const second = splitClipAtTime([base, existingOther], 'c1', 1.004);
    assert.deepEqual(second.map((c) => c.id), ['c1', 'c1-s100-2', 'c1-s100']);

    const third = splitClipAtTime([base, existingOther, second[1]], 'c1', 1.003);
    const ids = third.map((c) => c.id);
    assert.equal(ids.length, 4);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(third[1].id, 'c1-s100-3');
  });

  it('keeps rippleCompactVideoTrack video-only while rippleCompactTimeline syncs audio and subtitles', () => {
    const timeline: EditorTimelineState = {
      aspectRatio: '16:9',
      resolution: '1080p',
      fps: 24,
      burnSubtitles: true,
      clips: [
        clip({ id: 'v1', track: 'video', startSec: 2, durationSec: 4 }), // gap [0, 2)
        clip({ id: 'v2', track: 'video', startSec: 9, durationSec: 3 }), // gap [6, 9)
        clip({ id: 'a-before', track: 'audio-bgm', startSec: 0, durationSec: 12 }),
        clip({ id: 'a-during-v1', track: 'audio-vo', startSec: 3.5, durationSec: 1.5 }),
        clip({ id: 'a-in-gap', track: 'audio-sfx', startSec: 7.5, durationSec: 1 }),
        clip({ id: 'a-after', track: 'audio-vo', startSec: 10, durationSec: 2 }),
        clip({ id: 'a-neg', track: 'audio-sfx', startSec: -1, durationSec: 1 }),
      ],
      subtitles: [
        { id: 's-span-lead', startSec: 1, endSec: 3.5, text: 'Spanning lead gap' },
        { id: 's-span-mid', startSec: 5, endSec: 10, text: 'Spanning middle gap' },
        { id: 's-inside-gap', startSec: 6.5, endSec: 8.5, text: 'Inside removed gap' },
        { id: 's-after', startSec: 9.5, endSec: 11, text: 'After both gaps' },
        { id: 's-neg', startSec: -0.5, endSec: 3, text: 'Negative start' },
      ],
    };

    // Legacy video-only helper remains unchanged for existing callers/tests.
    const videoOnly = rippleCompactVideoTrack(timeline.clips);
    assert.equal(videoOnly.find((c) => c.id === 'a-after')?.startSec, 10);

    // Synced timeline compaction shifts audio clips and subtitle cues across removed gaps.
    const compacted = rippleCompactTimeline(timeline);
    const byId = new Map(compacted.clips.map((c) => [c.id, c]));
    assert.equal(byId.get('v1')?.startSec, 0);
    assert.equal(byId.get('v2')?.startSec, 4);
    assert.equal(byId.get('a-before')?.startSec, 0);
    assert.equal(byId.get('a-during-v1')?.startSec, 1.5);
    assert.equal(byId.get('a-in-gap')?.startSec, 4);
    assert.equal(byId.get('a-after')?.startSec, 5);
    assert.equal(byId.get('a-neg')?.startSec, 0);
    assert.ok(compacted.clips.every((c) => c.startSec >= 0));

    assert.deepEqual(compacted.subtitles, [
      { id: 's-span-lead', startSec: 0, endSec: 1.5, text: 'Spanning lead gap' },
      { id: 's-span-mid', startSec: 3, endSec: 5, text: 'Spanning middle gap' },
      { id: 's-after', startSec: 4.5, endSec: 6, text: 'After both gaps' },
      { id: 's-neg', startSec: 0, endSec: 1, text: 'Negative start' },
    ]);

    // buildExportTimeline compacts A/V/subtitles and clears burnSubtitles if no cues survive.
    const exported = buildExportTimeline(timeline);
    assert.deepEqual(exported.clips, compacted.clips);
    assert.deepEqual(exported.subtitles, compacted.subtitles);
    assert.equal(exported.burnSubtitles, true);

    const onlyGapCue = buildExportTimeline({
      ...timeline,
      subtitles: [{ id: 'gone', startSec: 6.5, endSec: 8.5, text: 'Dropped' }],
    });
    assert.deepEqual(onlyGapCue.subtitles, []);
    assert.equal(onlyGapCue.burnSubtitles, false);

    // Gapless timelines remain intact.
    const gapless: EditorTimelineState = {
      ...timeline,
      clips: [
        clip({ id: 'g1', track: 'video', startSec: 0, durationSec: 3 }),
        clip({ id: 'ga', track: 'audio-vo', startSec: 1, durationSec: 2 }),
      ],
      subtitles: [{ id: 'gs', startSec: 0.5, endSec: 2.5, text: 'Keep' }],
    };
    assert.deepEqual(rippleCompactTimeline(gapless), gapless);
  });

  it('guards VideoEditorWorkbench async/stale closures and cleans up pointercancel + unmount listeners', () => {
    const workbench = readFileSync(
      'web/src/components/workbenches/videoeditor/VideoEditorWorkbench.tsx',
      'utf8',
    );
    const editorTimeline = readFileSync(
      'web/src/components/workbenches/videoeditor/EditorTimeline.tsx',
      'utf8',
    );

    // checkSources aborts before updating state.
    const checkBlock = workbench.slice(
      workbench.indexOf('const checkSources ='),
      workbench.indexOf('// Check unique files'),
    );
    assert.match(checkBlock, /if \(controller\.signal\.aborted\) return \[\];[\s\S]*setMissingSources\(missing\);/);

    // Delete key reads timelineRef.current and omits timeline from effect deps.
    const deleteIdx = workbench.indexOf("if (e.key === 'Delete' || e.key === 'Backspace')");
    const deleteBlock = workbench.slice(deleteIdx, deleteIdx + 550);
    assert.match(deleteBlock, /const current = timelineRef\.current;/);
    assert.doesNotMatch(deleteBlock, /\.\.\.timeline,/);
    const keyDeps = workbench.slice(deleteIdx, workbench.indexOf('// Collect canvas media sources'));
    assert.doesNotMatch(keyDeps, /\[[^\]]*\btimeline\b[^\]]*\]/);

    // handleAddSubtitle reads timelineRef.current.
    const addSubBlock = workbench.slice(
      workbench.indexOf('const handleAddSubtitle ='),
      workbench.indexOf('const handleImportScriptSubtitles ='),
    );
    assert.match(addSubBlock, /const current = timelineRef\.current;/);
    assert.doesNotMatch(addSubBlock, /\.\.\.timeline,/);

    // handleStartTimelineResize handles pointercancel and cleans up on unmount.
    assert.match(workbench, /useEffect\(\(\) => \(\) => resizeCleanupRef\.current\?\.\(\), \[\]\);/);
    const resizeBlock = workbench.slice(
      workbench.indexOf('const handleStartTimelineResize ='),
      workbench.indexOf('// Keyboard shortcuts'),
    );
    assert.match(resizeBlock, /window\.addEventListener\('pointercancel', onUp\);/);
    assert.match(resizeBlock, /window\.removeEventListener\('pointercancel', onUp\);/);
    assert.match(resizeBlock, /resizeCleanupRef\.current = onUp;/);

    // EditorTimeline centralizes all window pointer drags with pointercancel + unmount teardown.
    assert.match(editorTimeline, /useEffect\(\(\) => \(\) => dragCleanupRef\.current\?\.\(\), \[\]\);/);
    assert.equal(editorTimeline.match(/window\.addEventListener\('pointermove'/g)?.length, 1);
    assert.equal(editorTimeline.match(/window\.addEventListener\('pointerup'/g)?.length, 1);
    assert.equal(editorTimeline.match(/window\.addEventListener\('pointercancel'/g)?.length, 1);
    assert.equal(editorTimeline.match(/window\.removeEventListener\('pointercancel'/g)?.length, 1);
    assert.match(editorTimeline, /onChangeTimeline\(rippleCompactTimeline\(timelineRef\.current\), true\);/);
  });
});
