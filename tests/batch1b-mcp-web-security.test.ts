import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveSafeExportTargetPath } from '../server/mcp/export-path.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';
import {
  callOpenTvMcpTool,
  createDefaultMcpDeps,
  OPENTV_MCP_TOOL_MAP,
} from '../server/mcp/tools.ts';

async function setupIsolatedExportFixture(t: TestContext) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch1b-mcp-'));
  const fakeHome = path.join(base, 'home');
  const projectsDir = path.join(base, 'projects');
  const outsideDir = path.join(base, 'outside');
  const configPath = path.join(fakeHome, '.opentv', 'config.json');
  await mkdir(fakeHome, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  t.mock.property(process, 'env', {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_DIR: path.join(fakeHome, '.claude'),
    OPENTV_HOME: path.join(fakeHome, '.opentv'),
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0',
    OPENTV_PI_AGENT: '0',
  });
  const deps = createDefaultMcpDeps({ projectsRoot: projectsDir, configPath });
  const { project } = await deps.projectStore.createProject({ name: 'Export Security Test' });
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, fakeHome, projectsDir, outsideDir, deps, project };
}

test('opentv_export_project is marked non-read-only', () => {
  assert.equal(OPENTV_MCP_TOOL_MAP.get('opentv_export_project')?.readOnlyHint, false);
});

test('opentv_export_project rejects unsafe output paths and preserves existing files', async (t) => {
  const { fakeHome, outsideDir, deps, project } = await setupIsolatedExportFixture(t);

  const outsideTarget = path.join(outsideDir, 'outside.zip');
  const parentNormalized = path.join(project.rootDir, '..', 'outside.zip');
  const parentRaw = `${project.rootDir}/../outside.zip`;
  const hiddenTarget = path.join(project.rootDir, '.hidden.zip');
  const hiddenDirTarget = path.join(project.rootDir, '.hidden-dir', 'out.zip');
  const txtTarget = path.join(project.rootDir, 'note.txt');
  const liveOutsideFile = path.join(outsideDir, 'sentinel.zip');
  const liveSymlinkTarget = path.join(project.rootDir, 'live-link.zip');
  const danglingOutsideFile = path.join(outsideDir, 'dangling-target.zip');
  const danglingSymlinkTarget = path.join(project.rootDir, 'dangling-link.zip');
  const symlinkedParent = path.join(project.rootDir, 'linked-exports');
  const throughLinkedParent = path.join(symlinkedParent, 'escape.zip');
  const existingTarget = path.join(project.rootDir, 'exports', 'existing.zip');

  await writeFile(liveOutsideFile, 'KEEP_SENTINEL', 'utf8');
  await symlink(liveOutsideFile, liveSymlinkTarget);
  await symlink(danglingOutsideFile, danglingSymlinkTarget);
  await symlink(outsideDir, symlinkedParent);
  await mkdir(path.dirname(existingTarget), { recursive: true });
  await writeFile(existingTarget, 'ORIGINAL_EXPORT', 'utf8');

  const rejectedPaths = [
    '~/.zshrc',
    '/tmp/outside.zip',
    outsideTarget,
    parentNormalized,
    parentRaw,
    hiddenTarget,
    hiddenDirTarget,
    txtTarget,
    liveSymlinkTarget,
    danglingSymlinkTarget,
    throughLinkedParent,
    existingTarget,
    `${project.rootDir}/exports/bad\0name.zip`,
    `${project.rootDir}/exports/bad\nname.zip`,
  ];

  for (const outputPath of rejectedPaths) {
    const result = await callOpenTvMcpTool(
      'opentv_export_project',
      { projectId: project.id, outputPath },
      deps,
    );
    assert.equal(result.isError, true, `expected rejection for ${JSON.stringify(outputPath)}`);
  }

  assert.equal(await readFile(liveOutsideFile, 'utf8'), 'KEEP_SENTINEL');
  assert.equal(await readFile(existingTarget, 'utf8'), 'ORIGINAL_EXPORT');
  await assert.rejects(stat(danglingOutsideFile), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(fakeHome, '.zshrc')), { code: 'ENOENT' });
  await assert.rejects(stat(outsideTarget), { code: 'ENOENT' });
  await assert.rejects(stat(parentNormalized), { code: 'ENOENT' });
  await assert.rejects(stat(hiddenTarget), { code: 'ENOENT' });
  await assert.rejects(stat(txtTarget), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(outsideDir, 'escape.zip')), { code: 'ENOENT' });
});

test('opentv_export_project allows omitted outputPath and valid nested CJK/spaced zip paths without clobbering', async (t) => {
  const { deps, project } = await setupIsolatedExportFixture(t);

  const defaultExport = await callOpenTvMcpTool(
    'opentv_export_project',
    { projectId: project.id },
    deps,
  );
  assert.notEqual(defaultExport.isError, true);
  const defaultPath = String(defaultExport.structuredContent?.outputPath);
  assert.equal(path.dirname(defaultPath), project.rootDir);
  assert.ok((await stat(defaultPath)).size > 0);
  const defaultBytes = await readFile(defaultPath);

  const repeatDefault = await callOpenTvMcpTool(
    'opentv_export_project',
    { projectId: project.id },
    deps,
  );
  assert.equal(repeatDefault.isError, true, 'repeat default export must not overwrite existing archive');
  assert.deepEqual(await readFile(defaultPath), defaultBytes);

  const validPaths = [
    path.join(project.rootDir, 'exports', 'out.zip'),
    path.join(project.rootDir, 'exports', '我的 项目 导出.zip'),
    path.join(project.rootDir, 'exports', 'FINAL.ZIP'),
  ];
  for (const outputPath of validPaths) {
    const result = await callOpenTvMcpTool(
      'opentv_export_project',
      { projectId: project.id, outputPath },
      deps,
    );
    assert.notEqual(result.isError, true, `expected success for ${outputPath}`);
    assert.equal(result.structuredContent?.outputPath, outputPath);
    assert.ok((await stat(outputPath)).size > 0);
  }
});

test('resolveSafeExportTargetPath handles blank defaults, symlink targets, and type checks', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'opentv-export-path-'));
  const root = path.join(base, 'proj');
  const outside = path.join(base, 'outside.zip');
  await mkdir(root, { recursive: true });
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const resolvedDefault = await resolveSafeExportTargetPath('   ', [root], root, 'demo.opendesign-tv.zip');
  assert.equal(resolvedDefault, path.join(root, 'demo.opendesign-tv.zip'));

  const symlinkDefault = path.join(root, 'linked.opendesign-tv.zip');
  await symlink(outside, symlinkDefault);
  await assert.rejects(
    resolveSafeExportTargetPath(undefined, [root], root, 'linked.opendesign-tv.zip'),
    /symbolic links/i,
  );
  await assert.rejects(
    resolveSafeExportTargetPath(123, [root], root, 'demo.opendesign-tv.zip'),
    /must be a string/i,
  );
  await assert.rejects(
    resolveSafeExportTargetPath(undefined, [root], root, '../escape.zip'),
    /Invalid export filename/i,
  );
});

test('useAppStore pushToast logs classifyTrackingError(sanitizedMessage) without leaking secrets or paths', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'web/src/store/useAppStore.ts'),
    'utf8',
  );
  const start = source.indexOf('pushToast: (message, kind = \'info\', billing) => {');
  assert.ok(start > -1, 'pushToast definition not found');
  const snippet = source.slice(start, start + 600);
  assert.ok(
    snippet.includes("console.warn('[OpenTV error]', classifyTrackingError(sanitizedMessage));"),
    'pushToast must log classifyTrackingError(sanitizedMessage)',
  );
  assert.equal(
    snippet.includes("console.warn('[OpenTV error]', message);"),
    false,
    'pushToast must not log raw message',
  );
  assert.equal(
    snippet.includes("console.warn('[OpenTV error]', sanitizedMessage);"),
    false,
    'pushToast must not log unsanitized passthrough message',
  );

  const leakyMessage =
    "ENOENT: open '/Users/alice/.opentv/config.json' with sk-proj-SECRET123 and Bearer eyJhbGciOiJIUzI1NiJ9";
  const category = classifyTrackingError(leakyMessage);
  assert.equal(category, 'not_found');
  assert.equal(category.includes('sk-proj-SECRET123'), false);
  assert.equal(category.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(category.includes('/Users/alice/.opentv/config.json'), false);
});
