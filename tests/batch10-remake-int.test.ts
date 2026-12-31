import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { prepareInteractiveExport } from '../server/interactive/exporter.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { validatePreviewDuration } from '../server/remake/link-preview.ts';
import { checkSize, parseContentLength, RemakeError, upstreamBudget } from '../server/remake/url-ingest.ts';
import { INTERACTIVE_SCHEMA_VERSION, type InteractiveStoryDocument, type ValidationReport } from '../shared/interactive-types.ts';

function isRemakeError(error: unknown, status: number, code: string) {
  return error instanceof RemakeError && error.status === status && error.code === code;
}

function makeStory(projectId: string, assets: string[]): InteractiveStoryDocument {
  const nodes = assets.map((assetPath, index) => ({
    id: `node-${index + 1}`,
    code: `N${index + 1}`,
    title: `Scene ${index + 1}`,
    role: index === assets.length - 1 ? 'ending' as const : 'main' as const,
    position: { x: index * 240, y: 0 },
    media: { kind: 'image' as const, assetPath, durationMs: 3000 },
    nextNodeId: index < assets.length - 1 ? `node-${index + 2}` : null,
    choices: [],
    events: [],
    ...(index === assets.length - 1 ? { ending: { id: 'end-1', title: 'End', kind: 'neutral' as const } } : {}),
  }));
  return {
    schemaVersion: INTERACTIVE_SCHEMA_VERSION,
    storyVersion: 1,
    id: 'story-budget-1',
    projectId,
    title: 'Budget Guard Story',
    aspectRatio: '16:9',
    startNodeId: nodes[0].id,
    variables: [],
    nodes,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

test('validatePreviewDuration rejects non-finite and out-of-range durations before > 14400', async () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 0.99]) {
    assert.throws(() => validatePreviewDuration(bad), (err) => isRemakeError(err, 422, 'INVALID_MEDIA'));
  }
  assert.throws(() => validatePreviewDuration(14401), (err) => isRemakeError(err, 422, 'VIDEO_TOO_LONG'));
  for (const ok of [1, 42.5, 14400]) {
    assert.doesNotThrow(() => validatePreviewDuration(ok));
  }
  const source = await readFile(path.resolve('server/remake/link-preview.ts'), 'utf8');
  assert.match(source, /validatePreviewDuration\(probe\.durationSec\)/);
});

test('upstreamBudget passes error to done(err), stops retries, and handles listener-less callers', async () => {
  // Stream with explicit error listener receives RemakeError via done(err) and blocks follow-up chunks.
  const controller = new AbortController();
  let progressCalls = 0;
  const meter = upstreamBudget(controller, () => progressCalls++, 5);
  const first = meter();
  const received: unknown[] = [];
  first.on('error', (err) => received.push(err));
  first.write('abc');
  first.write('def');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(received.length, 1);
  assert.ok(isRemakeError(received[0], 413, 'MEDIA_TOO_LARGE'));
  assert.ok(isRemakeError(controller.signal.reason, 413, 'MEDIA_TOO_LARGE'));
  assert.equal(progressCalls, 1);

  const followUp = meter();
  const followUpErrors: unknown[] = [];
  followUp.on('error', (err) => followUpErrors.push(err));
  followUp.write(Buffer.alloc(0));
  followUp.write('a');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(followUpErrors.length, 1);
  assert.equal(progressCalls, 1);

  // stream.promises pipeline rejects cleanly with MEDIA_TOO_LARGE.
  const pipeController = new AbortController();
  const pipeMeter = upstreamBudget(pipeController, () => {}, 4);
  const sink = new Writable({ write(_chunk, _enc, done) { done(); } });
  await assert.rejects(
    pipeline(Readable.from([Buffer.from('ab'), Buffer.from('cde')]), pipeMeter(), sink),
    (err) => isRemakeError(err, 413, 'MEDIA_TOO_LARGE'),
  );
  assert.ok(isRemakeError(pipeController.signal.reason, 413, 'MEDIA_TOO_LARGE'));

  // Listener-less caller still aborts cleanly and emits no unhandled error.
  const compatController = new AbortController();
  let compatCalls = 0;
  const compatMeter = upstreamBudget(compatController, () => compatCalls++, 3);
  const stream = compatMeter();
  stream.end('abcd');
  assert.equal(stream.read(), null);
  assert.ok(isRemakeError(compatController.signal.reason, 413, 'MEDIA_TOO_LARGE'));
  assert.equal(compatCalls, 0);
  compatMeter().end('a');
  assert.equal(compatCalls, 0);
});

test('parseContentLength rejects NaN, negative, and non-digit values without bypassing limits', async () => {
  for (const invalid of [undefined, '', '   ', '-1', '-500', 'abc', '1.5', '1e9', '0x10', '123abc']) {
    assert.equal(parseContentLength(invalid), undefined, `expected undefined for ${String(invalid)}`);
  }
  assert.equal(parseContentLength('0'), 0);
  assert.equal(parseContentLength('12345'), 12345);
  assert.equal(parseContentLength('  678  '), 678);
  const huge = parseContentLength('9'.repeat(400));
  assert.equal(huge, Number.POSITIVE_INFINITY);
  assert.throws(() => checkSize(huge!), (err) => isRemakeError(err, 413, 'MEDIA_TOO_LARGE'));

  const source = await readFile(path.resolve('server/remake/url-ingest.ts'), 'utf8');
  assert.match(source, /const declaredLength = parseContentLength\(response\.headers\['content-length'\]\);/);
});

test('prepareInteractiveExport guards inline and file byte budgets before base64 encoding', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch10-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project } = await store.createProject({ name: 'Exporter Budget' });
  const bufA = Buffer.alloc(60, 0x41);
  const bufB = Buffer.alloc(60, 0x42);
  await mkdir(path.join(project.rootDir, 'assets'), { recursive: true });
  await writeFile(path.join(project.rootDir, 'assets', 'a.png'), bufA);
  await writeFile(path.join(project.rootDir, 'assets', 'a-copy.png'), bufA);
  await writeFile(path.join(project.rootDir, 'assets', 'b.png'), bufB);

  const isBudgetBlocked = (err: unknown) => {
    const detail = err as { status?: number; code?: string; validation?: ValidationReport };
    return detail.status === 422 && detail.code === 'EXPORT_BLOCKED'
      && detail.validation?.budgetExceeded === true && detail.validation.issues.length === 0;
  };

  // Single inline asset exceeding base64-adjusted maxInlineBytes fails before calling toString('base64').
  let base64Calls = 0;
  const origToString = Buffer.prototype.toString;
  const spy = t.mock.method(Buffer.prototype, 'toString', function (this: Buffer, encoding?: BufferEncoding, start?: number, end?: number) {
    if (encoding === 'base64' && (this.equals(bufA) || this.equals(bufB))) base64Calls++;
    return origToString.call(this, encoding, start, end);
  });

  // 60 raw bytes -> ceil(60/3)*4 + "image/png".length (9) + 13 = 102 bytes encoded.
  await assert.rejects(
    prepareInteractiveExport(store, makeStory(project.id, ['assets/a.png']), {
      inlineAssets: true,
      maxInlineBytes: 101,
    }),
    isBudgetBlocked,
  );
  assert.equal(base64Calls, 0);

  // Cumulative inline budget rejects the second distinct asset before encoding it.
  await assert.rejects(
    prepareInteractiveExport(store, makeStory(project.id, ['assets/a.png', 'assets/b.png']), {
      inlineAssets: true,
      maxInlineBytes: 150,
    }),
    isBudgetBlocked,
  );
  assert.equal(base64Calls, 1);

  // Identical content in separate files is deduplicated and encoded only once within budget.
  base64Calls = 0;
  const deduped = await prepareInteractiveExport(store, makeStory(project.id, ['assets/a.png', 'assets/a-copy.png']), {
    inlineAssets: true,
    maxInlineBytes: 150,
  });
  assert.equal(base64Calls, 1);
  assert.equal(deduped.dedupedAssetCount, 1);
  assert.equal(Object.keys(deduped.inline).length, 1);

  // Non-inline file exports also reject cumulative overflow cleanly.
  await assert.rejects(
    prepareInteractiveExport(store, makeStory(project.id, ['assets/a.png', 'assets/b.png']), {
      inlineAssets: false,
      maxTotalBytes: 100,
    }),
    isBudgetBlocked,
  );
  spy.mock.restore();
});

test('InteractiveShareModal validates http/https before window.open and studio extends blob revoke delay', async () => {
  const modal = await readFile(path.resolve('web/src/components/interactive/InteractiveShareModal.tsx'), 'utf8');
  const openUrlBlock = modal.match(/function openUrl\(\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.ok(openUrlBlock.includes('parsed = new URL(active.url);'), 'openUrl must parse active.url');
  assert.ok(
    openUrlBlock.includes("parsed.protocol !== 'https:' && parsed.protocol !== 'http:'"),
    'openUrl must restrict protocol to http/https',
  );
  assert.ok(
    openUrlBlock.includes("window.open(parsed.href, '_blank', 'noopener,noreferrer')"),
    'openUrl must pass validated parsed.href to window.open',
  );

  const studio = await readFile(path.resolve('web/src/components/interactive/InteractiveStudioView.tsx'), 'utf8');
  assert.ok(
    studio.includes('window.setTimeout(() => URL.revokeObjectURL(url), 30_000)'),
    'export download should defer URL.revokeObjectURL for 30_000 ms',
  );
});
