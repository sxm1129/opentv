import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import {
  InvalidStitchOutputNameError,
  resolveStitchOutputName,
  resolveStitchOutputPaths,
} from '../server/media/stitch-output.ts';
import { ProjectStore } from '../server/projects/store.ts';

async function isolatedTemp(t: TestContext, prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');
  const claudeDir = path.join(home, '.claude');
  await mkdir(home, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  t.mock.property(process, 'env', {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    OPENTV_HOME: path.join(home, '.opentv'),
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0',
    OPENTV_PI_AGENT: '0',
  });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, home, projectsDir, configPath };
}

const BAD_OUTPUT_NAMES: unknown[] = [
  '../../../../tmp/pwn.mp4',
  '../pwn',
  'sub/pwn.mp4',
  'sub\\pwn.mp4',
  'C:pwn.mp4',
  '..',
  '.',
  '.mp4',
  '.MP4',
  ' .mp4',
  '..mp4',
  'bad\0name.mp4',
  'bad\nname.mp4',
  'a..b.mp4',
  '/abs/pwn.mp4',
  123,
];

test('resolveStitchOutputName accepts valid names and generates safe defaults', () => {
  assert.equal(resolveStitchOutputName('final-stage-c.mp4'), 'final-stage-c.mp4');
  assert.equal(resolveStitchOutputName('final-stage-c'), 'final-stage-c.mp4');
  assert.equal(resolveStitchOutputName('my video.mp4'), 'my video.mp4');
  assert.equal(resolveStitchOutputName('中文输出.mp4'), '中文输出.mp4');
  assert.equal(resolveStitchOutputName('中文输出'), '中文输出.mp4');
  assert.equal(resolveStitchOutputName('Final.MP4'), 'Final.MP4');
  for (const blank of [undefined, null, '', '   ']) {
    assert.match(resolveStitchOutputName(blank), /^final-\d+-[0-9a-f-]{36}\.mp4$/);
  }
});

test('resolveStitchOutputName rejects traversal, separators, control chars, and drive prefixes', () => {
  for (const bad of BAD_OUTPUT_NAMES) {
    assert.throws(
      () => resolveStitchOutputName(bad),
      (err: unknown) => err instanceof InvalidStitchOutputNameError && err.code === 'invalid_output_name',
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
});

test('resolveStitchOutputPaths rejects live and dangling symlinks for output, sidecar, and parent dirs', async (t) => {
  const { root } = await isolatedTemp(t, 'opentv-stitch-paths-');
  const projectRoot = path.join(root, 'proj');
  const videosDir = path.join(projectRoot, 'assets', 'videos');
  const outsideDir = path.join(root, 'outside');
  await mkdir(videosDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const outsideLiveFile = path.join(outsideDir, 'live.mp4');
  await writeFile(outsideLiveFile, 'live');
  const outsideMissingFile = path.join(outsideDir, 'missing.mp4');
  const outsideMissingSrt = path.join(outsideDir, 'missing.srt');

  await symlink(outsideLiveFile, path.join(videosDir, 'live-link.mp4'));
  await symlink(outsideMissingFile, path.join(videosDir, 'dangling-link.mp4'));
  await symlink(outsideMissingSrt, path.join(videosDir, 'srt-link.srt'));

  for (const name of ['live-link.mp4', 'dangling-link.mp4', 'srt-link.mp4'.replace(/\.srt$/, '.mp4')]) {
    await assert.rejects(
      () => resolveStitchOutputPaths(projectRoot, name),
      (err: unknown) => err instanceof InvalidStitchOutputNameError && err.code === 'invalid_output_name',
      `expected symlink rejection for ${name}`,
    );
  }

  const safeExistingPath = path.join(videosDir, 'existing.mp4');
  await writeFile(safeExistingPath, 'ok');
  const existing = await resolveStitchOutputPaths(projectRoot, 'existing.mp4');
  assert.equal(existing.newVideo, false);
  assert.equal(existing.newSidecar, true);

  const safeUnicode = await resolveStitchOutputPaths(projectRoot, '中文 输出.mp4');
  assert.equal(safeUnicode.relativePath, 'assets/videos/中文 输出.mp4');
  assert.equal(safeUnicode.newVideo, true);

  const symProjectRoot = path.join(root, 'sym-videos-proj');
  await mkdir(path.join(symProjectRoot, 'assets'), { recursive: true });
  await symlink(path.join(outsideDir, 'no-such-videos'), path.join(symProjectRoot, 'assets', 'videos'));
  await assert.rejects(
    () => resolveStitchOutputPaths(symProjectRoot, 'ok.mp4'),
    (err: unknown) => err instanceof InvalidStitchOutputNameError && err.code === 'invalid_output_name',
  );

  const symAssetsRoot = path.join(root, 'sym-assets-proj');
  await mkdir(symAssetsRoot, { recursive: true });
  await symlink(outsideDir, path.join(symAssetsRoot, 'assets'));
  await assert.rejects(
    () => resolveStitchOutputPaths(symAssetsRoot, 'ok.mp4'),
    (err: unknown) => err instanceof InvalidStitchOutputNameError && err.code === 'invalid_output_name',
  );
});

test('POST stitch rejects invalid outputName with HTTP 400 and creates no outside files', async (t) => {
  const { root, projectsDir, configPath } = await isolatedTemp(t, 'opentv-stitch-http-');
  const server = await createServer({
    projectsDir,
    configPath,
    enableWatcher: false,
    writeRuntimeState: false,
    templatesPath: path.join(root, 'templates.json'),
  });
  await server.listen(0, '127.0.0.1');
  t.after(() => server.close());

  const { project } = await server.store.createProject({ name: 'Stitch Guard' });
  const origin = `http://127.0.0.1:${server.port}`;
  const endpoint = `${origin}/api/projects/${project.id}/canvases/${project.activeCanvasId}/stitch`;
  const outsideBefore = await readdir(root);
  const projectBefore = await readdir(project.rootDir);

  for (const bad of BAD_OUTPUT_NAMES) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(server.apiToken ? { 'x-opentv-token': server.apiToken } : {}),
      },
      body: JSON.stringify({ outputName: bad, clipPaths: [] }),
    });
    assert.equal(res.status, 400, `expected HTTP 400 for ${JSON.stringify(bad)}`);
    const payload = (await res.json()) as { error?: string; code?: string };
    assert.equal(payload.code, 'invalid_output_name', `expected invalid_output_name for ${JSON.stringify(bad)}`);
    assert.equal(typeof payload.error, 'string');
  }

  assert.deepEqual(await readdir(root), outsideBefore);
  assert.deepEqual(await readdir(project.rootDir), projectBefore);
  assert.equal(existsSync(path.join(project.rootDir, 'assets', 'videos', 'sub')), false);
});

test('ProjectStore.resolveAssetAbsolutePath blocks live and dangling symlinks while allowing unicode paths', async (t) => {
  const { root, projectsDir } = await isolatedTemp(t, 'opentv-store-symlink-');
  const outsideDir = path.join(root, 'outside');
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'secret.mp4');
  await writeFile(outsideFile, 'secret');
  const outsideMissing = path.join(outsideDir, 'does-not-exist.mp4');
  const outsideMissingDir = path.join(outsideDir, 'missing-dir');

  const store = new ProjectStore(projectsDir);
  const { project } = await store.createProject({ name: 'Symlink Test' });
  const assetsDir = path.join(project.rootDir, 'assets');
  const videosDir = path.join(assetsDir, 'videos');
  await mkdir(videosDir, { recursive: true });

  await symlink(outsideFile, path.join(videosDir, 'live-file.mp4'));
  await symlink(outsideMissing, path.join(videosDir, 'dangling-file.mp4'));
  await symlink(outsideDir, path.join(assetsDir, 'live-dir'));
  await symlink(outsideMissingDir, path.join(assetsDir, 'dangling-dir'));

  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/videos/live-file.mp4'),
    /Symbolic links are not permitted in project assets/,
  );
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/videos/dangling-file.mp4'),
    /Symbolic links are not permitted in project assets/,
  );
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/live-dir/secret.mp4'),
    /escapes project assets directory via symlink|Symbolic links are not permitted in project assets/,
  );
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/live-dir/nested/new.mp4'),
    /escapes project assets directory via symlink|Symbolic links are not permitted in project assets/,
  );
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/dangling-dir/clip.mp4'),
    /Symbolic links are not permitted in project assets/,
  );
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(project.id, 'assets/dangling-dir/deep/nested/clip.mp4'),
    /Symbolic links are not permitted in project assets/,
  );

  // Dangling symlink at assets/ itself must also be rejected.
  const { project: danglingAssetsProject } = await store.createProject({ name: 'Dangling Assets' });
  await rm(path.join(danglingAssetsProject.rootDir, 'assets'), { recursive: true, force: true });
  await symlink(outsideMissingDir, path.join(danglingAssetsProject.rootDir, 'assets'));
  await assert.rejects(
    () => store.resolveAssetAbsolutePath(danglingAssetsProject.id, 'assets/videos/clip.mp4'),
    /Symbolic links are not permitted in project assets/,
  );

  // Valid nested paths with spaces and Chinese characters continue to resolve cleanly.
  const validRel = 'assets/videos/第二集 片段/final cut 中文.mp4';
  const expectedAbs = path.join(project.rootDir, validRel);
  assert.equal(await store.resolveAssetAbsolutePath(project.id, validRel), expectedAbs);
  await mkdir(path.dirname(expectedAbs), { recursive: true });
  await writeFile(expectedAbs, 'video');
  assert.equal(await store.resolveAssetAbsolutePath(project.id, validRel), expectedAbs);
});
