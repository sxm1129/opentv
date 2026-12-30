import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { installManagedCliShim } from '../server/mcp/cli-shim.ts';
import { OPENTV_INSTALLER_OWNER, setupMcpHost, uninstallMcpHost } from '../server/mcp/hosts.ts';
import { SkillStore } from '../server/skills/store.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

async function makeIsolatedEnv(t: TestContext, prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const opentvHome = path.join(home, '.opentv');
  const projectsDir = path.join(root, 'projects');
  const claudeDir = path.join(home, '.claude');
  const configPath = path.join(opentvHome, 'config.json');
  await mkdir(opentvHome, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: path.join(home, '.codex'),
    OPENTV_HOME: opentvHome,
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0',
    PATH: '',
  };
  return { root, home, opentvHome, projectsDir, claudeDir, configPath, env };
}

async function linkIdentity(file: string): Promise<string> {
  const st = await lstat(file, { bigint: true });
  assert.equal(st.isSymbolicLink(), true);
  return JSON.stringify([await realpath(path.dirname(file)), String(st.dev), String(st.ino), String(st.ctimeNs)]);
}

describe('Batch 5: skills store, cli-shim, and mcp hosts safety', () => {
  it('importCustomSkill rolls back without losing v1 or leaving stage/backup debris on mid-write and swap errors', async (t) => {
    const ctx = await makeIsolatedEnv(t, 'opentv-b5-skill-');
    const sourceV1 = path.join(ctx.root, 'src-v1');
    const sourceV2 = path.join(ctx.root, 'src-v2');
    await mkdir(path.join(sourceV1, 'references'), { recursive: true });
    await mkdir(path.join(sourceV2, 'references'), { recursive: true });
    await writeFile(path.join(sourceV1, 'SKILL.md'), '---\nname: my-custom\ndescription: v1 skill\n---\n# My Custom V1\n');
    await writeFile(path.join(sourceV1, 'references', 'guide.md'), 'guide-v1\n');
    await writeFile(path.join(sourceV2, 'SKILL.md'), '---\nname: my-custom\ndescription: v2 skill\n---\n# My Custom V2\n');
    await writeFile(path.join(sourceV2, 'references', 'guide.md'), 'guide-v2\n');

    const store = new SkillStore({ homeDir: ctx.opentvHome, env: ctx.env, sourceMode: 'repository' });
    await store.importCustomSkill({ sourceDir: sourceV1, id: 'my-custom' });

    const storeUrl = pathToFileURL(path.join(REPO_ROOT, 'server', 'skills', 'store.ts')).href;
    const childScript = `
      import assert from 'node:assert/strict';
      import { mock } from 'node:test';
      import * as realFsp from 'node:fs/promises';
      import path from 'node:path';

      let mode = 'write2';
      let stageWrites = 0;
      const wrapped = {
        ...realFsp,
        async writeFile(filePath, data, opts) {
          const text = String(filePath);
          if (mode === 'write2' && text.includes('.opentv-stage-my-custom-')) {
            stageWrites += 1;
            if (stageWrites === 2) {
              const err = new Error('EIO: injected file #2 failure');
              err.code = 'EIO';
              throw err;
            }
          }
          return realFsp.writeFile(filePath, data, opts);
        },
        async rename(oldPath, newPath) {
          if (mode === 'swap' && String(oldPath).includes('.opentv-stage-my-custom-') && path.basename(String(newPath)) === 'my-custom') {
            const err = new Error('EIO: injected swap failure');
            err.code = 'EIO';
            throw err;
          }
          return realFsp.rename(oldPath, newPath);
        },
      };
      mock.module('node:fs/promises', { namedExports: wrapped, defaultExport: wrapped });

      const { SkillStore } = await import(${JSON.stringify(storeUrl)});
      const s = new SkillStore({
        homeDir: ${JSON.stringify(ctx.opentvHome)},
        env: ${JSON.stringify(ctx.env)},
        sourceMode: 'repository',
      });

      await assert.rejects(
        s.importCustomSkill({ sourceDir: ${JSON.stringify(sourceV2)}, id: 'my-custom', force: true }),
        /injected file #2 failure/,
      );

      mode = 'swap';
      await assert.rejects(
        s.importCustomSkill({ sourceDir: ${JSON.stringify(sourceV2)}, id: 'my-custom', force: true }),
        /injected swap failure/,
      );
    `;

    await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--experimental-test-module-mocks', '--input-type=module', '-e', childScript],
      { env: ctx.env, timeout: 30_000 },
    );

    const destDir = path.join(store.customSkillsDir, 'my-custom');
    assert.match(await readFile(path.join(destDir, 'SKILL.md'), 'utf8'), /My Custom V1/);
    assert.equal(await readFile(path.join(destDir, 'references', 'guide.md'), 'utf8'), 'guide-v1\n');
    const customEntries = await readdir(store.customSkillsDir);
    assert.deepEqual(
      customEntries.filter((name) => name.startsWith('.opentv-stage-') || name.startsWith('.opentv-backup-')),
      [],
    );

    // Confirm valid force overwrite still succeeds and leaves no debris.
    await store.importCustomSkill({ sourceDir: sourceV2, id: 'my-custom', force: true });
    assert.match(await readFile(path.join(destDir, 'SKILL.md'), 'utf8'), /My Custom V2/);
    assert.equal(await readFile(path.join(destDir, 'references', 'guide.md'), 'utf8'), 'guide-v2\n');
    assert.deepEqual(
      (await readdir(store.customSkillsDir)).filter(
        (name) => name.startsWith('.opentv-stage-') || name.startsWith('.opentv-backup-'),
      ),
      [],
    );
  });

  it('installManagedCliShim protects live foreign symlinks, refreshes owned symlinks, and replaces dangling links', {
    skip: process.platform === 'win32',
  }, async (t) => {
    const ctx = await makeIsolatedEnv(t, 'opentv-b5-shim-');
    const foreignBin = path.join(ctx.root, 'foreign-bin');
    const foreignTarget = path.join(foreignBin, 'other-opentv');
    const localBinForeign = path.join(ctx.root, 'bin-foreign');
    const localBinOwned = path.join(ctx.root, 'bin-owned');
    const localBinDangling = path.join(ctx.root, 'bin-dangling');
    await mkdir(foreignBin, { recursive: true });
    await mkdir(localBinForeign, { recursive: true });
    await mkdir(localBinOwned, { recursive: true });
    await mkdir(localBinDangling, { recursive: true });
    await writeFile(foreignTarget, '#!/bin/sh\necho foreign\n');

    // 1. Live foreign symlink must NOT be clobbered.
    const foreignLink = path.join(localBinForeign, 'opentv');
    await symlink(foreignTarget, foreignLink);
    const foreignRes = await installManagedCliShim({
      home: ctx.opentvHome,
      projectsDir: ctx.projectsDir,
      linkToBinDir: localBinForeign,
      nodeBinary: process.execPath,
      env: ctx.env,
    });
    assert.equal(foreignRes.linkedPath, undefined);
    assert.equal(await readlink(foreignLink), foreignTarget);
    assert.equal(await readFile(foreignTarget, 'utf8'), '#!/bin/sh\necho foreign\n');

    // 2. Owned symlink recorded in cli-state.json with matching identity refreshes cleanly.
    const oldTarget = path.join(ctx.root, 'old-opentv-launcher');
    await writeFile(oldTarget, '#!/bin/sh\necho old\n');
    const ownedLink = path.join(localBinOwned, 'opentv');
    await symlink(oldTarget, ownedLink);
    const ownedIdentity = await linkIdentity(ownedLink);
    const statePath = path.join(ctx.opentvHome, 'cli-state.json');
    const prevState = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
    await writeFile(
      statePath,
      JSON.stringify({
        ...prevState,
        managedBy: OPENTV_INSTALLER_OWNER,
        linkedPaths: [{ file: ownedLink, identity: ownedIdentity }],
      }, null, 2) + '\n',
    );
    const ownedRes = await installManagedCliShim({
      home: ctx.opentvHome,
      projectsDir: ctx.projectsDir,
      linkToBinDir: localBinOwned,
      nodeBinary: process.execPath,
      env: ctx.env,
    });
    assert.equal(ownedRes.linkedPath, ownedLink);
    assert.equal(await readlink(ownedLink), ownedRes.shimPath);

    // 2b. If a user later replaces a previously recorded path with a live foreign symlink, refuse to clobber it.
    await rm(ownedLink);
    await symlink(foreignTarget, ownedLink);
    const replacedRes = await installManagedCliShim({
      home: ctx.opentvHome,
      projectsDir: ctx.projectsDir,
      linkToBinDir: localBinOwned,
      nodeBinary: process.execPath,
      env: ctx.env,
    });
    assert.equal(replacedRes.linkedPath, undefined);
    assert.equal(await readlink(ownedLink), foreignTarget);

    // 3. Dangling symlink (ENOENT target) is still replaced safely for moved/deleted installs.
    const danglingLink = path.join(localBinDangling, 'opentv');
    await symlink(path.join(ctx.root, 'does-not-exist'), danglingLink);
    const danglingRes = await installManagedCliShim({
      home: ctx.opentvHome,
      projectsDir: ctx.projectsDir,
      linkToBinDir: localBinDangling,
      nodeBinary: process.execPath,
      env: ctx.env,
    });
    assert.equal(danglingRes.linkedPath, danglingLink);
    assert.equal(await readlink(danglingLink), danglingRes.shimPath);
  });

  it('uninstallMcpHost skips symlinked skill directories, symlinked markers, and inner symlinks without aborting', {
    skip: process.platform === 'win32',
  }, async (t) => {
    const ctx = await makeIsolatedEnv(t, 'opentv-b5-host-');
    const skillsDir = path.join(ctx.claudeDir, 'skills');
    const configFile = path.join(ctx.claudeDir, '.claude.json');
    await mkdir(ctx.claudeDir, { recursive: true });
    await writeFile(configFile, JSON.stringify({ mcpServers: {} }, null, 2) + '\n');

    await setupMcpHost({
      host: 'claude',
      home: ctx.opentvHome,
      projectsDir: ctx.projectsDir,
      configFile,
      skillsDirectory: skillsDir,
      installSkills: true,
      nodeBinary: process.execPath,
      env: ctx.env,
    });

    const installedEntries = await readdir(skillsDir, { withFileTypes: true });
    const ownedSkill = installedEntries.find((e) => e.isDirectory())?.name;
    assert.ok(ownedSkill, 'expected at least one installed skill directory');
    const ownedSkillDir = path.join(skillsDir, ownedSkill);
    const ownedMarkerText = await readFile(path.join(ownedSkillDir, 'opentv-install.json'), 'utf8');

    const outsideSkillDir = path.join(ctx.root, 'outside-skill');
    const outsideSecretFile = path.join(ctx.root, 'outside-secret.md');
    await mkdir(outsideSkillDir, { recursive: true });
    await writeFile(path.join(outsideSkillDir, 'opentv-install.json'), ownedMarkerText);
    await writeFile(path.join(outsideSkillDir, 'SKILL.md'), 'keep-outside-dir\n');
    await writeFile(outsideSecretFile, 'keep-outside-file\n');

    // Symlinked top-level skill directory pointing outside skillsDir.
    const symlinkedTopSkill = path.join(skillsDir, 'linked-outside-skill');
    await symlink(outsideSkillDir, symlinkedTopSkill);

    // Real skill directory whose opentv-install.json marker is a symlink.
    const symlinkedMarkerDir = path.join(skillsDir, 'linked-marker-skill');
    await mkdir(symlinkedMarkerDir, { recursive: true });
    await writeFile(path.join(symlinkedMarkerDir, 'SKILL.md'), 'keep-linked-marker\n');
    await symlink(path.join(outsideSkillDir, 'opentv-install.json'), path.join(symlinkedMarkerDir, 'opentv-install.json'));

    // Real owned skill directory containing an inner symlink file and symlink subdir.
    const innerRefsDir = path.join(ownedSkillDir, 'references');
    await mkdir(innerRefsDir, { recursive: true });
    const innerFileLink = path.join(innerRefsDir, 'escape.md');
    const innerDirLink = path.join(innerRefsDir, 'escape-dir');
    await symlink(outsideSecretFile, innerFileLink);
    await symlink(outsideSkillDir, innerDirLink);

    const uninstallRes = await uninstallMcpHost({
      host: 'claude',
      home: ctx.opentvHome,
      configFile,
      removeSkills: true,
      env: ctx.env,
    });
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.removedSkills.includes(ownedSkill), true);
    assert.equal(uninstallRes.removedSkills.includes('linked-outside-skill'), false);
    assert.equal(uninstallRes.removedSkills.includes('linked-marker-skill'), false);

    // External targets and symlinks stay intact; regular owned files inside ownedSkillDir are removed.
    assert.equal(await readFile(path.join(outsideSkillDir, 'SKILL.md'), 'utf8'), 'keep-outside-dir\n');
    assert.equal(await readFile(path.join(outsideSkillDir, 'opentv-install.json'), 'utf8'), ownedMarkerText);
    assert.equal(await readFile(outsideSecretFile, 'utf8'), 'keep-outside-file\n');
    assert.equal((await lstat(symlinkedTopSkill)).isSymbolicLink(), true);
    assert.equal((await lstat(innerFileLink)).isSymbolicLink(), true);
    assert.equal((await lstat(innerDirLink)).isSymbolicLink(), true);
    assert.equal(await readFile(path.join(symlinkedMarkerDir, 'SKILL.md'), 'utf8'), 'keep-linked-marker\n');
    assert.equal(existsSync(path.join(ownedSkillDir, 'opentv-install.json')), false);
  });
});
