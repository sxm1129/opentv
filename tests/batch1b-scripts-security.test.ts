import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import h3NcnnManifest from '../scripts/local-h3/h3-ncnn.json' with { type: 'json' };
import { parsePublishArgs } from '../scripts/publish-skills-r2.ts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SETUP_H3_SCRIPT = path.join(REPO_ROOT, 'scripts', 'local-h3', 'setup-h3.sh');
const PUBLISH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'publish-skills-r2.ts');
const BASE_PATH = [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('Batch 1b scripts security regressions', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('P1-59 publish-skills-r2 parsePublishArgs', () => {
    it('accepts --channel=value, --channel value, boolean flags, and env fallback', () => {
      assert.deepEqual(parsePublishArgs(['--channel=test']), {
        dryRun: false,
        noPromote: false,
        channel: 'test',
      });
      assert.deepEqual(parsePublishArgs(['--channel', 'test']), {
        dryRun: false,
        noPromote: false,
        channel: 'test',
      });
      assert.deepEqual(parsePublishArgs(['--channel=main']), {
        dryRun: false,
        noPromote: false,
        channel: 'main',
      });
      assert.deepEqual(parsePublishArgs(['--channel', 'main', '--dry-run', '--no-promote']), {
        dryRun: true,
        noPromote: true,
        channel: 'main',
      });
      assert.deepEqual(parsePublishArgs([], { OPENTV_SKILLS_CHANNEL: 'test' }), {
        dryRun: false,
        noPromote: false,
        channel: 'test',
      });
      assert.deepEqual(parsePublishArgs([], {}), {
        dryRun: false,
        noPromote: false,
        channel: 'main',
      });
      assert.deepEqual(parsePublishArgs(['--channel=main'], { OPENTV_SKILLS_CHANNEL: 'test' }), {
        dryRun: false,
        noPromote: false,
        channel: 'main',
      });
    });

    it('rejects unknown flags, empty/missing/invalid channels, and stray positionals', () => {
      const badCases: Array<[readonly string[], NodeJS.ProcessEnv?]> = [
        [['--chanel=test']],
        [['--foo']],
        [['--channel=']],
        [['--channel=', '--dry-run'], { OPENTV_SKILLS_CHANNEL: 'test' }],
        [['--channel']],
        [['--channel', '']],
        [['--channel', '   ']],
        [['--channel=prod']],
        [['--channel=MAIN']],
        [['--channel', '--dry-run']],
        [['main']],
        [['--channel=test', 'extra']],
        [[], { OPENTV_SKILLS_CHANNEL: 'prod' }],
        [[], { OPENTV_SKILLS_CHANNEL: '   ' }],
      ];
      for (const [argv, env] of badCases) {
        assert.throws(
          () => parsePublishArgs(argv, env ?? {}),
          `Expected parsePublishArgs(${JSON.stringify(argv)}, ${JSON.stringify(env ?? {})}) to throw`,
        );
      }
    });

    it('honors --channel=test and rejects bad flags via CLI entrypoint', async () => {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', PUBLISH_SCRIPT, '--channel=test', '--dry-run'],
        {
          cwd: REPO_ROOT,
          timeout: 15_000,
          env: {
            PATH: BASE_PATH,
            GITHUB_SHA: 'a'.repeat(40),
            OPENTV_SKILLS_CHANNEL: 'main',
          },
        },
      );
      const parsed = JSON.parse(stdout) as { ok: boolean; dryRun: boolean; channel: string; pointerUrl: string };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.channel, 'test');
      assert.match(parsed.pointerUrl, /\/test\/catalog\.json$/);

      for (const badArg of ['--chanel=test', '--channel=', '--channel=prod']) {
        await assert.rejects(
          execFileAsync(
            process.execPath,
            ['--experimental-strip-types', PUBLISH_SCRIPT, badArg, '--dry-run'],
            {
              cwd: REPO_ROOT,
              timeout: 15_000,
              env: {
                PATH: BASE_PATH,
                GITHUB_SHA: 'a'.repeat(40),
                OPENTV_SKILLS_CHANNEL: 'main',
              },
            },
          ),
        );
      }
    });
  });

  describe('P1-58 setup-h3.sh h3-ncnn archive integrity', () => {
    it('passes bash -n and pins valid release metadata in h3-ncnn.json', async () => {
      const { stderr } = await execFileAsync('bash', ['-n', SETUP_H3_SCRIPT], { cwd: REPO_ROOT });
      assert.equal(stderr, '');

      assert.equal(typeof h3NcnnManifest.release.version, 'string');
      assert.ok(h3NcnnManifest.release.version.length > 0);
      for (const platformKey of ['darwin', 'linux'] as const) {
        const entry = h3NcnnManifest.release[platformKey];
        assert.ok(entry.url.startsWith('https://'));
        assert.equal(new URL(entry.url).protocol, 'https:');
        assert.ok(Number.isSafeInteger(entry.size) && entry.size > 0);
        assert.match(entry.sha256, /^[0-9a-f]{64}$/);
        assert.ok(entry.binary.length > 0 && !path.posix.isAbsolute(entry.binary));
        assert.ok(entry.binary.split('/').every((seg) => seg && seg !== '.' && seg !== '..'));
      }
    });

    it('fails closed before unzip/chmod when curl returns a tampered archive and cleans staging dir', {
      skip: process.platform === 'win32',
    }, async () => {
      const root = await makeTempDir('h3-ncnn-tampered-');
      const binDir = path.join(root, 'bin');
      const home = path.join(root, 'home');
      const stageTmp = path.join(root, 'tmp');
      const installDir = path.join(root, 'install');
      const offlineDir = path.join(root, 'offline-weights');
      const callLog = path.join(root, 'calls.log');
      const curlArgsLog = path.join(root, 'curl-args.log');
      await mkdir(binDir, { recursive: true });
      await mkdir(home, { recursive: true });
      await mkdir(stageTmp, { recursive: true });
      await mkdir(path.join(offlineDir, 'transformer', 'fl2va'), { recursive: true });
      await writeFile(path.join(offlineDir, 'transformer', 'fl2va', 'transformer-core.ncnn.bin'), 'stub');

      for (const [name, body] of Object.entries({
        uname: 'if [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi',
        git: 'echo "unexpected git $*" >&2; exit 99',
        make: 'echo "unexpected make $*" >&2; exit 99',
        hf: 'echo "unexpected hf $*" >&2; exit 99',
        'huggingface-cli': 'echo "unexpected hf-cli $*" >&2; exit 99',
        modelscope: 'echo "unexpected modelscope $*" >&2; exit 99',
        curl: [
          `printf '%s\\n' "$@" > "${curlArgsLog}"`,
          'out=""',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
          'done',
          'printf "tampered-zip-payload" > "$out"',
        ].join('\n'),
        unzip: `echo "unzip $*" >> "${callLog}"; exit 99`,
        chmod: `echo "chmod $*" >> "${callLog}"; exit 99`,
      })) {
        await writeFile(path.join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }

      const preload = path.join(root, 'offline.mjs');
      await writeFile(preload, 'globalThis.fetch = async () => ({ ok: false });\n');

      await assert.rejects(
        execFileAsync(
          'bash',
          [SETUP_H3_SCRIPT, '--engine', 'h3-ncnn', '--offline-dir', offlineDir, '--install-dir', installDir],
          {
            cwd: REPO_ROOT,
            timeout: 15_000,
            env: {
              HOME: home,
              TMPDIR: stageTmp,
              OPENTV_CONFIG_PATH: path.join(home, 'config.json'),
              PATH: `${binDir}${path.delimiter}${BASE_PATH}`,
              NODE_OPTIONS: `--import="${preload}"`,
            },
          },
        ),
        (err: unknown) => {
          const execErr = err as { code?: number; stdout?: string; stderr?: string };
          assert.equal(execErr.code, 23);
          assert.match(execErr.stdout ?? '', /Integrity check failed/);
          assert.match(execErr.stderr ?? '', /size mismatch/i);
          return true;
        },
      );

      const curlArgs = (await readFile(curlArgsLog, 'utf8')).trim().split('\n');
      assert.ok(curlArgs.includes('-fL'));
      assert.ok(curlArgs.includes('--proto'));
      assert.ok(curlArgs.includes('--proto-redir'));
      assert.equal(curlArgs.filter((arg) => arg === '=https').length, 2);
      assert.ok(curlArgs.includes(h3NcnnManifest.release.linux.url));

      await assert.rejects(readFile(callLog), { code: 'ENOENT' });
      await assert.rejects(stat(path.join(installDir, 'h3-ncnn', 'h3-ncnn-vulkan')), { code: 'ENOENT' });
      assert.deepEqual(await readdir(path.join(installDir, 'h3-ncnn')), []);
      assert.deepEqual(await readdir(stageTmp), []);
    });

    it('verifies same-size hash mismatch, bad manifest/arch, symlink escape, and valid atomic install', {
      skip: process.platform === 'win32',
    }, async () => {
      const root = await makeTempDir('h3-ncnn-fixture-');
      const fixtureScripts = path.join(root, 'repo', 'scripts', 'local-h3');
      await mkdir(fixtureScripts, { recursive: true });
      await cp(path.join(REPO_ROOT, 'scripts', 'local-h3'), fixtureScripts, { recursive: true });
      await symlink(path.join(REPO_ROOT, 'shared'), path.join(root, 'repo', 'shared'));
      await symlink(path.join(REPO_ROOT, 'server'), path.join(root, 'repo', 'server'));
      const fixtureSetup = path.join(fixtureScripts, 'setup-h3.sh');
      const fixtureManifest = path.join(fixtureScripts, 'h3-ncnn.json');
      const preload = path.join(root, 'offline.mjs');
      await writeFile(preload, 'globalThis.fetch = async () => ({ ok: false });\n');

      const goodPayload = Buffer.from('FAKE_ZIP_BYTES_0123456789');
      const goodBinary = Buffer.from('#!/bin/sh\necho h3-ncnn-ok\n');
      const goodBinaryPath = path.join(root, 'expected-bin');
      await writeFile(goodBinaryPath, goodBinary);
      const expectedRelBin = 'pkg/h3-ncnn-vulkan';
      const validManifest = {
        release: {
          version: '20261210',
          darwin: {
            url: 'https://example.invalid/h3-ncnn-macos.zip',
            size: goodPayload.length,
            sha256: sha256Hex(goodPayload),
            binary: expectedRelBin,
          },
          linux: {
            url: 'https://example.invalid/h3-ncnn-linux.zip',
            size: goodPayload.length,
            sha256: sha256Hex(goodPayload),
            binary: expectedRelBin,
          },
        },
      };

      const runFixture = async (opts: {
        name: string;
        manifest: unknown;
        platform: string;
        arch: string;
        curlPayload: Buffer;
        unzipBody: string;
      }) => {
        const caseDir = path.join(root, opts.name);
        const binDir = path.join(caseDir, 'bin');
        const home = path.join(caseDir, 'home');
        const stageTmp = path.join(caseDir, 'tmp');
        const installDir = path.join(caseDir, 'install');
        const offlineDir = path.join(caseDir, 'offline-weights');
        const payloadPath = path.join(caseDir, 'payload.zip');
        const callLog = path.join(caseDir, 'calls.log');
        await mkdir(binDir, { recursive: true });
        await mkdir(home, { recursive: true });
        await mkdir(stageTmp, { recursive: true });
        await mkdir(path.join(offlineDir, 'transformer', 'fl2va'), { recursive: true });
        await writeFile(path.join(offlineDir, 'transformer', 'fl2va', 'transformer-core.ncnn.bin'), 'stub');
        await writeFile(payloadPath, opts.curlPayload);
        await writeFile(fixtureManifest, JSON.stringify(opts.manifest));

        for (const [cmd, body] of Object.entries({
          uname: `if [ "$1" = "-s" ]; then echo "${opts.platform}"; else echo "${opts.arch}"; fi`,
          git: 'echo "unexpected git $*" >&2; exit 99',
          make: 'echo "unexpected make $*" >&2; exit 99',
          hf: 'echo "unexpected hf $*" >&2; exit 99',
          'huggingface-cli': 'echo "unexpected hf-cli $*" >&2; exit 99',
          modelscope: 'echo "unexpected modelscope $*" >&2; exit 99',
          curl: [
            `echo "curl" >> "${callLog}"`,
            'out=""',
            'while [ $# -gt 0 ]; do',
            '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
            'done',
            `cp "${payloadPath}" "$out"`,
          ].join('\n'),
          unzip: `echo "unzip" >> "${callLog}"\n${opts.unzipBody}`,
        })) {
          await writeFile(path.join(binDir, cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        }

        let err: { code?: number; stdout?: string; stderr?: string } | undefined;
        try {
          await execFileAsync(
            'bash',
            [fixtureSetup, '--engine', 'h3-ncnn', '--offline-dir', offlineDir, '--install-dir', installDir],
            {
              cwd: REPO_ROOT,
              timeout: 15_000,
              env: {
                HOME: home,
                TMPDIR: stageTmp,
                OPENTV_CONFIG_PATH: path.join(home, 'config.json'),
                PATH: `${binDir}${path.delimiter}${BASE_PATH}`,
                NODE_OPTIONS: `--import="${preload}"`,
              },
            },
          );
        } catch (caught) {
          err = caught as { code?: number; stdout?: string; stderr?: string };
        }
        const calls = await readFile(callLog, 'utf8').catch((readErr: unknown) => {
          if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
          throw readErr;
        });
        return { err, calls, installDir, stageTmp };
      };

      const extractRegular = [
        'dest=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-d" ]; then dest="$2"; shift 2; else shift; fi',
        'done',
        'mkdir -p "$dest/pkg"',
        `cp "${goodBinaryPath}" "$dest/${expectedRelBin}"`,
      ].join('\n');

      // 1. Same byte size, different SHA-256 -> rejected before unzip
      const sameSizeWrongHash = await runFixture({
        name: 'same-size-bad-sha',
        manifest: validManifest,
        platform: 'Darwin',
        arch: 'arm64',
        curlPayload: Buffer.from('FAKE_ZIP_BYTES_0123456780'),
        unzipBody: extractRegular,
      });
      assert.equal(sameSizeWrongHash.err?.code, 23);
      assert.match(sameSizeWrongHash.err?.stderr ?? '', /SHA-256 mismatch/);
      assert.equal(sameSizeWrongHash.calls.trim(), 'curl');
      assert.deepEqual(await readdir(sameSizeWrongHash.stageTmp), []);
      assert.deepEqual(await readdir(path.join(sameSizeWrongHash.installDir, 'h3-ncnn')), []);

      // 2. Unsupported arch (Linux aarch64) -> rejected before curl
      const badArch = await runFixture({
        name: 'bad-arch',
        manifest: validManifest,
        platform: 'Linux',
        arch: 'aarch64',
        curlPayload: goodPayload,
        unzipBody: extractRegular,
      });
      assert.equal(badArch.err?.code, 23);
      assert.equal(badArch.calls, '');
      assert.deepEqual(await readdir(badArch.stageTmp), []);

      // 3. Malformed manifest entries -> rejected before curl
      for (const [label, patch] of [
        ['http-url', { url: 'http://example.invalid/h3.zip' }],
        ['upper-sha', { sha256: validManifest.release.linux.sha256.toUpperCase() }],
        ['escape-binary', { binary: '../escape/h3-ncnn-vulkan' }],
        ['bad-size', { size: 0 }],
      ] as const) {
        const res = await runFixture({
          name: `bad-manifest-${label}`,
          manifest: {
            release: {
              ...validManifest.release,
              linux: { ...validManifest.release.linux, ...patch },
            },
          },
          platform: 'Linux',
          arch: 'x86_64',
          curlPayload: goodPayload,
          unzipBody: extractRegular,
        });
        assert.equal(res.err?.code, 23, `Expected exit 23 for ${label}`);
        assert.equal(res.calls, '', `Expected curl not to run for ${label}`);
      }

      // 4. Symlinked binary in extracted directory -> rejected, not installed
      const symlinkOutside = path.join(root, 'outside-bin');
      await writeFile(symlinkOutside, '#!/bin/sh\necho pwned\n', { mode: 0o755 });
      const symlinkExtract = await runFixture({
        name: 'symlink-bin',
        manifest: validManifest,
        platform: 'Linux',
        arch: 'x86_64',
        curlPayload: goodPayload,
        unzipBody: [
          'dest=""',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "-d" ]; then dest="$2"; shift 2; else shift; fi',
          'done',
          'mkdir -p "$dest/pkg"',
          `ln -s "${symlinkOutside}" "$dest/${expectedRelBin}"`,
        ].join('\n'),
      });
      assert.equal(symlinkExtract.err?.code, 23);
      assert.deepEqual(await readdir(path.join(symlinkExtract.installDir, 'h3-ncnn')), []);
      assert.deepEqual(await readdir(symlinkExtract.stageTmp), []);

      // 5. Symlinked parent directory inside unpack dir -> rejected, not installed
      const symlinkParentTarget = path.join(root, 'outside-dir');
      await mkdir(symlinkParentTarget, { recursive: true });
      await writeFile(path.join(symlinkParentTarget, 'h3-ncnn-vulkan'), '#!/bin/sh\necho pwned\n');
      const symlinkDirExtract = await runFixture({
        name: 'symlink-parent',
        manifest: validManifest,
        platform: 'Linux',
        arch: 'x86_64',
        curlPayload: goodPayload,
        unzipBody: [
          'dest=""',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "-d" ]; then dest="$2"; shift 2; else shift; fi',
          'done',
          `ln -s "${symlinkParentTarget}" "$dest/pkg"`,
        ].join('\n'),
      });
      assert.equal(symlinkDirExtract.err?.code, 23);
      assert.deepEqual(await readdir(path.join(symlinkDirExtract.installDir, 'h3-ncnn')), []);
      assert.deepEqual(await readdir(symlinkDirExtract.stageTmp), []);

      // 6. Valid verified download -> atomically installed as executable, staging dir cleaned
      const happy = await runFixture({
        name: 'happy',
        manifest: validManifest,
        platform: 'Linux',
        arch: 'x86_64',
        curlPayload: goodPayload,
        unzipBody: extractRegular,
      });
      assert.equal(happy.err, undefined, `Unexpected error: ${happy.err?.stderr ?? ''} ${happy.err?.stdout ?? ''}`);
      const h3Dir = path.join(happy.installDir, 'h3-ncnn');
      const installedBin = path.join(h3Dir, 'h3-ncnn-vulkan');
      assert.deepEqual(await readdir(h3Dir), ['h3-ncnn-vulkan']);
      const st = await lstat(installedBin);
      assert.equal(st.isFile(), true);
      assert.equal(st.isSymbolicLink(), false);
      assert.ok((st.mode & 0o111) !== 0, 'Expected installed binary to be executable');
      assert.deepEqual(await readFile(installedBin), goodBinary);
      assert.deepEqual(await readdir(happy.stageTmp), []);
    });
  });
});
