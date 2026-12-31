import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function run(cmd: string, args: string[], label: string, shell = false) {
  console.log(`\n▶ ${label}: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: process.cwd(), shell });
  if (res.error) {
    throw new Error(`${label} failed to start: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

function runNpm(args: string[], label: string) {
  if (process.platform === 'win32') {
    // Prefer npm-cli.js via node so Windows avoids EINVAL on .cmd without shell: true.
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCli)) {
      run(process.execPath, [npmCli, ...args], label);
      return;
    }
    // Fallback for custom Node installs; args are static literals inside this script.
    run('npm.cmd', args, label, true);
    return;
  }
  run('npm', args, label);
}

function getNonIgnoredFiles(): string[] {
  const raw = execFileSync('git', ['ls-files', '-co', '-z', '--exclude-standard'], { encoding: 'utf8' });
  return raw.split('\0').filter(Boolean);
}

function scanTrackedSecrets(files: string[]) {
  console.log('\n▶ Secret-leak scan on git non-ignored files');
  const configured = process.env.ATLASCLOUD_API_KEY?.trim();
  const legacyDigest = '494e776f0fb88f2a6cf01e5901b9a048f2433427dbdb42331e871a4bb3a82f24';
  const prefix = 'apikey-';
  const length = prefix.length + 32;

  for (const file of files) {
    let content: Buffer;
    try {
      content = readFileSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (configured && configured.length > 10 && content.includes(configured)) {
      throw new Error(`Secret leak detected in ${file}`);
    }
    // Hash fixed-size byte windows so embedded values and binary files are covered.
    let start = content.indexOf(prefix);
    while (start !== -1 && start + length <= content.length) {
      const candidate = content.subarray(start, start + length);
      if (createHash('sha256').update(candidate).digest('hex') === legacyDigest) {
        throw new Error(`Secret leak detected in ${file}`);
      }
      start = content.indexOf(prefix, start + 1);
    }
  }
  console.log(`Checked ${files.length} non-ignored files — 0 secret leaks.`);
}

function scanPersonalPaths(files: string[]) {
  console.log('\n▶ Personal-path (/Users/) hygiene scan');
  const textExts = ['.ts', '.tsx', '.js', '.mjs', '.json', '.md', '.css', '.html', '.yml', '.yaml'];
  const matches: string[] = [];

  for (const file of files) {
    if (!textExts.some((ext) => file.endsWith(ext))) continue;
    if (file === 'scripts/verify-all.ts') continue;
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (line.includes('/Users/') && !line.includes('/Users/you/')) {
        matches.push(`${file}:${idx + 1}: ${line.trim().slice(0, 120)}`);
      }
    });
  }

  if (matches.length > 0) {
    throw new Error(`Personal /Users/ paths detected:\n${matches.join('\n')}`);
  }
  console.log('Personal-path scan passed — 0 personal /Users/ paths.');
}

async function main() {
  const live = process.argv.includes('--live');

  runNpm(['run', 'typecheck'], 'TypeScript typecheck (server + web)');
  runNpm(['--prefix', 'desktop', 'run', 'typecheck'], 'TypeScript typecheck (desktop)');
  runNpm(['--prefix', 'cloud', 'run', 'typecheck'], 'TypeScript typecheck (cloud)');
  runNpm(['run', 'verify'], 'Harness lint, size and suppression checks');
  runNpm(['run', 'lint:ui'], 'Open Design UI compliance lint (diff-only)');
  runNpm(['run', 'lint:icons'], 'Icon import compliance check');
  runNpm(['run', 'templates:check'], 'Template catalog index check');
  runNpm(['run', 'skills:check'], 'Skills catalog check');
  runNpm(['run', 'build'], 'Production web build');
  if (live) {
    runNpm(['test'], 'Root and agent tests including live provider and reference scenarios');
  } else {
    runNpm(['run', 'test:offline'], 'Offline root and browser tests');
  }
  runNpm(['--prefix', 'desktop', 'run', 'test:updates'], 'Desktop update tests');
  runNpm(['--prefix', 'desktop', 'run', 'test:tools'], 'Desktop packaging and lifecycle tests');
  run(process.execPath, ['--experimental-strip-types', '--test', 'desktop/scripts/startup.test.mjs'], 'Desktop startup tests');
  runNpm(['run', 'test:e2e'], 'Headless Chrome E2E UI verification');

  const files = getNonIgnoredFiles();
  scanPersonalPaths(files);
  scanTrackedSecrets(files);
  console.log('\n✅ ALL OPENTV V2 RELEASE GATES PASSED.');
}

main().catch((err) => {
  console.error('\n❌ Verification failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
