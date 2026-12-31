import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CLI_EXIT, CliError, parseArgv } from '../cli/args.ts';
import type { CliClient } from '../cli/client.ts';
import { dispatchCommand, type CommandRuntime } from '../cli/commands.ts';

interface CallRecord {
  name: string;
  args: Record<string, unknown>;
}

function makeRuntime(
  cwd: string,
  handler: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
): { rt: CommandRuntime; calls: CallRecord[] } {
  const calls: CallRecord[] = [];
  const fakeClient = {
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return await handler(name, args);
    },
  } as unknown as CliClient;
  const rt: CommandRuntime = {
    cwd,
    env: { HOME: cwd, USERPROFILE: cwd, OPENTV_TELEMETRY: '0' },
    client: fakeClient,
    writeStderr: async () => undefined,
  };
  return { rt, calls };
}

describe('CLI project export relocation (batch6)', () => {
  it('relocates export outside project dir without sending outputPath to MCP', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const projectDir = path.join(tmp, 'project');
    const outsideDir = path.join(tmp, 'outside', 'nested');
    const srcZip = path.join(projectDir, 'sample.opentv.zip');
    const destZip = path.join(outsideDir, 'exported.opentv.zip');
    await mkdir(projectDir, { recursive: true });

    const payload = Buffer.from('PK\x03\x04opentv-test-archive');
    const { rt, calls } = makeRuntime(tmp, async (name) => {
      assert.equal(name, 'opentv_export_project');
      await writeFile(srcZip, payload);
      return { projectId: 'proj-1', filename: 'sample.opentv.zip', outputPath: srcZip, sizeBytes: payload.length };
    });

    const result = await dispatchCommand(
      parseArgv(['project', 'export', 'proj-1', '--output', destZip]),
      rt,
    );

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.args, { projectId: 'proj-1' });
    assert.equal('outputPath' in calls[0]!.args, false);
    assert.equal(result.outputPath, path.resolve(destZip));
    assert.equal(result.sizeBytes, payload.length);
    assert.deepEqual(await readFile(destZip), payload);
    assert.equal(existsSync(srcZip), false);
  });

  it('calls MCP without outputPath and leaves server export intact when --output is omitted', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-default-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const srcZip = path.join(tmp, 'project', 'sample.opentv.zip');
    await mkdir(path.dirname(srcZip), { recursive: true });
    await writeFile(srcZip, 'archive-bytes');

    const { rt, calls } = makeRuntime(tmp, async () => ({
      projectId: 'proj-1',
      filename: 'sample.opentv.zip',
      outputPath: srcZip,
      sizeBytes: 13,
    }));

    const result = await dispatchCommand(parseArgv(['project', 'export', 'proj-1']), rt);
    assert.deepEqual(calls, [{ name: 'opentv_export_project', args: { projectId: 'proj-1' } }]);
    assert.equal(result.outputPath, srcZip);
    assert.equal(existsSync(srcZip), true);
  });

  it('rejects empty, non-.zip, and control-character --output values without calling MCP', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-bad-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const { rt, calls } = makeRuntime(tmp, async () => {
      throw new Error('MCP should not be called');
    });

    for (const bad of ['', '   ', 'archive.tar', 'archive.zip.bak', 'bad\0.zip', 'bad\n.zip', 'dir/']) {
      await assert.rejects(
        () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', bad]), rt),
        (err: unknown) => err instanceof CliError && err.code === 'USAGE_ERROR' && err.exitCode === CLI_EXIT.USAGE,
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses to overwrite an existing file without calling MCP', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-exists-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const existing = path.join(tmp, 'existing.opentv.zip');
    await writeFile(existing, 'keep-me');

    const { rt, calls } = makeRuntime(tmp, async () => {
      throw new Error('MCP should not be called');
    });

    await assert.rejects(
      () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', existing]), rt),
      (err: unknown) => err instanceof CliError && err.code === 'FILE_EXISTS' && err.exitCode === CLI_EXIT.CONFLICT,
    );
    assert.equal(calls.length, 0);
    assert.equal(await readFile(existing, 'utf8'), 'keep-me');
  });

  it('refuses live and dangling symlink destinations without calling MCP', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-sym-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const realTarget = path.join(tmp, 'target.opentv.zip');
    const liveLink = path.join(tmp, 'live.opentv.zip');
    const danglingLink = path.join(tmp, 'dangling.opentv.zip');
    const missingTarget = path.join(tmp, 'missing.opentv.zip');
    await writeFile(realTarget, 'precious-target');
    await symlink(realTarget, liveLink);
    await symlink(missingTarget, danglingLink);

    const { rt, calls } = makeRuntime(tmp, async () => {
      throw new Error('MCP should not be called');
    });

    for (const sym of [liveLink, danglingLink]) {
      await assert.rejects(
        () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', sym]), rt),
        (err: unknown) => err instanceof CliError && err.code === 'FILE_EXISTS' && err.exitCode === CLI_EXIT.CONFLICT,
      );
    }
    assert.equal(calls.length, 0);
    assert.equal((await lstat(liveLink)).isSymbolicLink(), true);
    assert.equal(await readFile(realTarget, 'utf8'), 'precious-target');
    assert.equal((await lstat(danglingLink)).isSymbolicLink(), true);
    assert.equal(await readlink(danglingLink), missingTarget);
    assert.equal(existsSync(missingTarget), false);
  });

  it('refuses race-created destination without overwriting it or deleting server export', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-race-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const srcZip = path.join(tmp, 'project', 'sample.opentv.zip');
    const destZip = path.join(tmp, 'dest', 'race.opentv.zip');
    await mkdir(path.dirname(srcZip), { recursive: true });

    const { rt } = makeRuntime(tmp, async () => {
      await writeFile(srcZip, 'server-archive');
      await mkdir(path.dirname(destZip), { recursive: true });
      await writeFile(destZip, 'concurrent-winner');
      return { projectId: 'proj-1', filename: 'sample.opentv.zip', outputPath: srcZip, sizeBytes: 14 };
    });

    await assert.rejects(
      () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', destZip]), rt),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'FILE_EXISTS');
        assert.equal(err.exitCode, CLI_EXIT.CONFLICT);
        assert.match(err.message, new RegExp(srcZip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
    assert.equal(await readFile(destZip, 'utf8'), 'concurrent-winner');
    assert.equal(await readFile(srcZip, 'utf8'), 'server-archive');
  });

  it('reports unavailable remote/hosted/symlink server export paths without creating dest parent dir', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-b6-export-remote-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const remotePath = path.join(tmp, 'remote-only', 'proj.opentv.zip');
    const destParent = path.join(tmp, 'should-not-exist');
    const destZip = path.join(destParent, 'out.opentv.zip');

    // Missing locally (e.g. remote server)
    const remote = makeRuntime(tmp, async () => ({
      projectId: 'proj-1',
      filename: 'proj.opentv.zip',
      outputPath: remotePath,
      sizeBytes: 42,
    }));
    await assert.rejects(
      () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', destZip]), remote.rt),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'EXPORT_UNAVAILABLE');
        assert.match(err.message, new RegExp(remotePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
    assert.equal(existsSync(destParent), false);

    // No outputPath returned (e.g. hosted/projectScope)
    const hosted = makeRuntime(tmp, async () => ({
      projectId: 'proj-1',
      filename: 'proj.opentv.zip',
      relativePath: 'exports/proj.opentv.zip',
      sizeBytes: 42,
    }));
    await assert.rejects(
      () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', destZip]), hosted.rt),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'EXPORT_UNAVAILABLE');
        assert.match(err.message, /exports\/proj\.opentv\.zip/);
        return true;
      },
    );
    assert.equal(existsSync(destParent), false);

    // Server returned a symlink instead of a regular file
    const realFile = path.join(tmp, 'real.opentv.zip');
    const symSrc = path.join(tmp, 'sym-src.opentv.zip');
    await writeFile(realFile, 'secret');
    await symlink(realFile, symSrc);
    const symlinked = makeRuntime(tmp, async () => ({
      projectId: 'proj-1',
      filename: 'sym-src.opentv.zip',
      outputPath: symSrc,
      sizeBytes: 6,
    }));
    await assert.rejects(
      () => dispatchCommand(parseArgv(['project', 'export', 'proj-1', '--output', destZip]), symlinked.rt),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'EXPORT_UNAVAILABLE');
        assert.match(err.message, new RegExp(symSrc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
    assert.equal(existsSync(symSrc), true);
    assert.equal(await readFile(realFile, 'utf8'), 'secret');
    assert.equal(existsSync(destParent), false);
  });
});
