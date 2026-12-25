import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const precommitSrc = join(import.meta.dirname, '../scripts/precommit.mjs');

function makeRepo(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'opentv-precommit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'scripts'), { recursive: true });
  mkdirSync(join(cwd, 'src/dir'), { recursive: true });
  copyFileSync(precommitSrc, join(cwd, 'scripts/precommit.mjs'));
  writeFileSync(join(cwd, '.gitignore'), 'dist/\n');
  writeFileSync(join(cwd, 'index.ts'), 'export const rootEntry = 1;\n');
  writeFileSync(join(cwd, 'src/errors.ts'), 'export class BaseError extends Error {}\nfunction internalRatio(v: string) { return v; }\n');
  writeFileSync(join(cwd, 'src/barrel.ts'), "export * from './errors.ts';\n");
  writeFileSync(join(cwd, 'src/old.ts'), 'export const legacy = 1;\n');
  writeFileSync(join(cwd, 'src/dir/index.ts'), 'export const dirVal = 1;\n');
  writeFileSync(join(cwd, 'src/dir/other.ts'), 'export const other = 2;\n');
  writeFileSync(join(cwd, 'src/app.ts'), "import { BaseError } from './errors.ts';\nexport const ok = BaseError;\n");
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-verify', '-qm', 'init', '--no-gpg-sign');

  const runPrecommit = () => {
    const res = spawnSync(process.execPath, ['scripts/precommit.mjs'], { cwd, encoding: 'utf8' });
    assert.ifError(res.error);
    return { status: res.status, log: `${res.stdout}\n${res.stderr}` };
  };

  return { cwd, git, runPrecommit };
}

test('precommit blocks staged JS/TS file importing an untracked working-tree module', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  writeFileSync(join(cwd, 'src/helper.ts'), 'export const helper = 42;\n');
  writeFileSync(
    join(cwd, 'src/app.ts'),
    "import { helper } from './helper.ts';\nexport const value = helper;\n",
  );
  git('add', 'src/app.ts');

  const blocked = runPrecommit();
  assert.equal(blocked.status, 1, blocked.log);
  assert.match(blocked.log, /src\/helper\.ts.*not staged/);

  git('add', 'src/helper.ts');
  const passed = runPrecommit();
  assert.equal(passed.status, 0, passed.log);
});

test('precommit blocks unstaged new exports, promoted internal helpers, and $-identifiers without false-positiving on export * barrels', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  writeFileSync(
    join(cwd, 'src/errors.ts'),
    [
      'export class BaseError extends Error {}',
      'export function internalRatio(v: string) { return v; }',
      'export class AspectError extends Error {}',
      'export const $count = 1;',
      '',
    ].join('\n'),
  );
  writeFileSync(join(cwd, 'src/barrel.ts'), "export * from './errors.ts';\n// TODO: deprecate BaseError\n");
  writeFileSync(
    join(cwd, 'src/app.ts'),
    [
      "import { BaseError } from './barrel.ts';",
      "import { internalRatio, AspectError, $count } from './errors.ts';",
      'export const out = [BaseError, internalRatio, AspectError, $count];',
      '',
    ].join('\n'),
  );
  git('add', 'src/app.ts');

  const blocked = runPrecommit();
  assert.equal(blocked.status, 1, blocked.log);
  assert.match(blocked.log, /imports 'internalRatio' from 'src\/errors\.ts'/);
  assert.match(blocked.log, /imports 'AspectError' from 'src\/errors\.ts'/);
  assert.match(blocked.log, /imports '\$count' from 'src\/errors\.ts'/);
  assert.doesNotMatch(blocked.log, /src\/barrel\.ts/);

  git('add', 'src/errors.ts');
  const passed = runPrecommit();
  assert.equal(passed.status, 0, passed.log);
});

test('precommit blocks staged file importing a module or directory index staged for deletion', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  writeFileSync(
    join(cwd, 'src/app.ts'),
    "import { legacy } from './old.ts';\nimport { dirVal } from './dir';\nexport const x = [legacy, dirVal];\n",
  );
  git('add', 'src/app.ts');
  git('rm', '-q', 'src/old.ts', 'src/dir/index.ts');

  const blocked = runPrecommit();
  assert.equal(blocked.status, 1, blocked.log);
  assert.match(blocked.log, /src\/old\.ts.*staged for deletion/);
  assert.match(blocked.log, /src\/dir\/index\.ts.*staged for deletion/);
});

test('precommit allows gitignored build outputs, trailing-slash directories, and root index imports', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  mkdirSync(join(cwd, 'dist'), { recursive: true });
  writeFileSync(join(cwd, 'dist/main.mjs'), 'export const built = true;\n');
  writeFileSync(
    join(cwd, 'src/app.ts'),
    [
      "import { dirVal } from './dir/';",
      "import { rootEntry } from '..';",
      "export async function run() { return [dirVal, rootEntry, await import('../dist/main.mjs')]; }",
      '',
    ].join('\n'),
  );
  git('add', 'src/app.ts');

  const passed = runPrecommit();
  assert.equal(passed.status, 0, passed.log);
});

test('precommit handles quoted strings, regex literals, and template interpolations without false positives or bypasses', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  writeFileSync(join(cwd, 'src/untracked.ts'), 'export const hidden = true;\n');
  writeFileSync(
    join(cwd, 'src/app.ts'),
    [
      "// import { hidden } from './untracked.ts';",
      "/* import { hidden } from './untracked.ts'; */",
      'const strDyn = "const dyn = () => import(\'./untracked.ts\');";',
      'const clean = (x: string) => x.replace(/`/g, "").replace(/[/*]/g, "");',
      'const tpl = `head ${clean("`")}\nimport { hidden } from \'./untracked.ts\';\n`;',
      "const dyn = () => import('./nonexistent-mock.mjs');",
      'export { strDyn, clean, tpl, dyn };',
      '',
    ].join('\n'),
  );
  git('add', 'src/app.ts');

  const passed = runPrecommit();
  assert.equal(passed.status, 0, passed.log);

  // Real import placed AFTER regex literals & template interpolation must still be caught!
  writeFileSync(
    join(cwd, 'src/app.ts'),
    [
      'const clean = (x: string) => x.replace(/`/g, "").replace(/[/*]/g, "");',
      'const tpl = `head ${clean("`")}`;',
      "export async function load() { return [tpl, await import('./untracked.ts')]; }",
      '',
    ].join('\n'),
  );
  git('add', 'src/app.ts');
  const caught = runPrecommit();
  assert.equal(caught.status, 1, caught.log);
  assert.match(caught.log, /src\/untracked\.ts.*not staged/);
});

test('precommit reports unmerged imported dependency cleanly without crashing git show', t => {
  const { cwd, git, runPrecommit } = makeRepo(t);
  git('checkout', '-qb', 'side');
  writeFileSync(join(cwd, 'src/errors.ts'), 'export class BaseError extends Error { side = true; }\n');
  git('add', 'src/errors.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-verify', '-qm', 'side', '--no-gpg-sign');

  git('checkout', '-q', 'main');
  writeFileSync(join(cwd, 'src/errors.ts'), 'export class BaseError extends Error { main = true; }\n');
  git('add', 'src/errors.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-verify', '-qm', 'main', '--no-gpg-sign');

  const mergeRes = spawnSync('git', ['merge', 'side'], { cwd, encoding: 'utf8' });
  assert.notEqual(mergeRes.status, 0);
  writeFileSync(join(cwd, 'src/app.ts'), "import { BaseError } from './errors.ts';\nexport const merged = BaseError;\n");
  git('add', 'src/app.ts');

  const res = runPrecommit();
  assert.equal(res.status, 1, res.log);
  assert.match(res.log, /src\/errors\.ts.*unresolved merge conflicts/);
  assert.doesNotMatch(res.log, /git show :src\/errors\.ts failed/);
});
