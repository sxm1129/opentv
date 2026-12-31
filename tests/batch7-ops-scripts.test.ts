import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const LOCAL_SIGN_SCRIPT = join(REPO_ROOT, 'desktop', 'scripts', 'local-sign.sh');
const VERIFY_ALL_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-all.ts');

function parseSecurityCalls(log: string): string[][] {
  const calls: string[][] = [];
  for (const block of log.split('<<CALL>>\n')) {
    if (!block) continue;
    const args = block
      .split('\n')
      .filter((line) => line.startsWith('ARG:'))
      .map((line) => line.slice('ARG:'.length));
    calls.push(args);
  }
  return calls;
}

function runLocalSignFixture(keychainListOutput: string) {
  const root = mkdtempSync(join(tmpdir(), 'opentv-batch7-ops-'));
  try {
    const home = join(root, 'home');
    const binDir = join(root, 'bin');
    const logPath = join(root, 'security.log');
    const listOutputPath = join(root, 'list-keychains.txt');
    const keychain = join(home, 'Library', 'Keychains', 'opentv-local-signing.keychain-db');
    const passfile = join(home, 'Library', 'Application Support', 'OpenTV', 'local-signing.pass');
    const appPath = join(root, 'OpenTV.app');
    const entitlementsPath = join(root, 'entitlements.plist');

    for (const dir of [binDir, dirname(keychain), dirname(passfile), appPath]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(keychain, 'fixture-keychain');
    writeFileSync(passfile, 'fixture-pass');
    writeFileSync(entitlementsPath, '<plist/>');
    writeFileSync(listOutputPath, keychainListOutput);
    writeFileSync(logPath, '');

    const fakeSecurity = join(binDir, 'security');
    writeFileSync(
      fakeSecurity,
      `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  unlock-keychain)
    exit 0
    ;;
  find-certificate)
    echo "SHA-1 hash: DEADBEEF0123456789"
    ;;
  list-keychains)
    if [[ " $* " == *" -s "* ]]; then
      printf '<<CALL>>\\n' >> "$SECURITY_LOG"
      for arg in "$@"; do
        printf 'ARG:%s\\n' "$arg" >> "$SECURITY_LOG"
      done
    else
      cat "$KEYCHAIN_LIST_FIXTURE"
    fi
    ;;
  *)
    echo "unexpected security subcommand: $*" >&2
    exit 42
    ;;
esac
`,
    );
    chmodSync(fakeSecurity, 0o755);

    const fakeCodesign = join(binDir, 'codesign');
    writeFileSync(fakeCodesign, '#!/usr/bin/env bash\necho "codesign ok"\n');
    chmodSync(fakeCodesign, 0o755);

    const result = spawnSync('bash', [LOCAL_SIGN_SCRIPT, appPath, entitlementsPath], {
      encoding: 'utf8',
      env: {
        HOME: home,
        TMPDIR: root,
        PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
        SECURITY_LOG: logPath,
        KEYCHAIN_LIST_FIXTURE: listOutputPath,
      },
    });
    const calls = parseSecurityCalls(readFileSync(logPath, 'utf8'));
    return { result, calls, keychain };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('desktop/scripts/local-sign.sh passes bash -n and drops stale SC2086/tr parsing', {
  skip: process.platform === 'win32',
}, () => {
  const syntax = spawnSync('bash', ['-n', LOCAL_SIGN_SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const source = readFileSync(LOCAL_SIGN_SCRIPT, 'utf8');
  assert.doesNotMatch(source, /tr -d ' "'/);
  assert.doesNotMatch(source, /shellcheck disable=SC2086/);
  assert.match(source, /OLD_KCS=\(\)/);
  assert.match(source, /\$\{OLD_KCS\[@\]\+"?\$\{OLD_KCS\[@\]\}"?\}/);
});

test('desktop/scripts/local-sign.sh preserves spaces in keychain paths across add and restore', {
  skip: process.platform === 'win32',
}, () => {
  const spacedPath = '/tmp/My Keychains/test login.keychain-db';
  const systemPath = '/Library/Keychains/System.keychain';
  const unquotedSpacedPath = '/tmp/Team Keychains/work space.keychain-db';
  const listOutput = [
    `    "${spacedPath}"`,
    `    "${systemPath}"`,
    '',
    '   ',
    `  ${unquotedSpacedPath}  `,
    '""',
    '',
  ].join('\n');

  const { result, calls, keychain } = runLocalSignFixture(listOutput);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [
    ['list-keychains', '-d', 'user', '-s', spacedPath, systemPath, unquotedSpacedPath, keychain],
    ['list-keychains', '-d', 'user', '-s', spacedPath, systemPath, unquotedSpacedPath],
  ]);
});

test('desktop/scripts/local-sign.sh handles an empty existing keychain list under set -u', {
  skip: process.platform === 'win32',
}, () => {
  const { result, calls, keychain } = runLocalSignFixture('   \n""\n');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [['list-keychains', '-d', 'user', '-s', keychain]]);
});

test('scripts/verify-all.ts defaults to offline tests, gates live behind --live, and runs CI gates', () => {
  const source = readFileSync(VERIFY_ALL_SCRIPT, 'utf8');
  assert.doesNotMatch(source, /\.\/node_modules\/\.bin\/tsc/);
  assert.match(source, /process\.argv\.includes\('--live'\)/);
  assert.match(source, /if \(live\) \{[\s\S]*runNpm\(\['test'\][\s\S]*\} else \{[\s\S]*runNpm\(\['run', 'test:offline'\]/);
  assert.match(source, /runNpm\(\['run', 'verify'\]/);
  assert.match(source, /runNpm\(\['run', 'lint:icons'\]/);
  assert.match(source, /runNpm\(\['run', 'templates:check'\]/);
  assert.match(source, /runNpm\(\['run', 'skills:check'\]/);
  assert.match(source, /runNpm\(\['--prefix', 'desktop', 'run', 'typecheck'\]/);
  assert.match(source, /runNpm\(\['--prefix', 'cloud', 'run', 'typecheck'\]/);
  assert.match(source, /npm-cli\.js/);
  assert.match(source, /npm\.cmd/);
  assert.equal((source.match(/code === 'ENOENT'/g) ?? []).length, 2);
});
