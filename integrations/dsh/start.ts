import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlugin } from './build.ts';
import { integrationConfig, integrationPatch } from './config.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function resolveDshBinary(): string | null {
  const probeCmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(probeCmd, ['dsh'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch { // fail-open: missing dsh binary on PATH returns null
    return null;
  }
}

function detectPreconfiguredModules(dshBin: string): string[] {
  const modules = new Set<string>();
  try {
    const yaml = execFileSync(dshBin, ['--profile', 'web', '--dump-default-config'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 8000,
    });
    for (const line of yaml.split(/\r?\n/)) {
      const idMatch = /^\s*-?\s*id:\s*['"]?([A-Za-z0-9_@/-]+)['"]?/.exec(line);
      if (idMatch?.[1]) modules.add(idMatch[1]);
      const nameMatch = /^\s*name:\s*['"]?([A-Za-z0-9_@/-]+)['"]?/.exec(line);
      if (nameMatch?.[1]) modules.add(nameMatch[1]);
    }
  } catch {
    // fail-open: ignore dump failure; default patch still works
  }

  // If the installed DSH package does not ship optional action-cards packages, mark them
  // skipped so `dsh --profile web --patch ...` boots cleanly without missing-module errors.
  try {
    const realDshDir = path.dirname(path.dirname(path.resolve(dshBin)));
    const candidateDirs = [
      path.join(realDshDir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
      path.join(realDshDir, 'node_modules', '@deepseek-ai'),
    ];
    for (const dir of candidateDirs) {
      if (existsSync(dir)) {
        if (!existsSync(path.join(dir, 'dsh-action-cards'))) {
          modules.add('action-cards');
        }
        if (!existsSync(path.join(dir, 'dsh-client-ui-action-cards'))) {
          modules.add('client-ui-action-cards');
        }
        break;
      }
    }
  } catch {
    // fail-open: ignore optional action-cards directory inspection error
  }

  return Array.from(modules);
}

async function main(): Promise<void> {
  const forceRebuild = process.argv.includes('--rebuild');
  const config = integrationConfig(REPO_ROOT, process.env);

  const serverBundle = path.join(config.plugin, 'lib', 'index.js');
  const clientBundle = path.join(config.plugin, 'lib', 'client.js');
  if (forceRebuild || !existsSync(serverBundle) || !existsSync(clientBundle)) {
    console.log('[opentv-dsh] Building Cordis plugin bundle...');
    await buildPlugin({ root: config.root, outDir: config.plugin });
  }

  const dshBin = resolveDshBinary();
  if (!dshBin) {
    console.error(
      '[opentv-dsh] `dsh` CLI not found on PATH.\n' +
        '  请先安装 DeepSeek Harness CLI (`@deepseek-ai/dsh`) 并确保 `dsh` 在 PATH 中可用。\n' +
        '  Install `@deepseek-ai/dsh` first and ensure `dsh` is available on PATH.',
    );
    process.exit(1);
  }

  const dshHome = process.env.DSH_HOME?.trim() || path.join(config.home, 'dsh');
  const webNodeModules = path.join(dshHome, 'profiles', 'web', 'node_modules');
  const linkedPkgDir = path.join(webNodeModules, 'opentv-dsh');
  await mkdir(webNodeModules, { recursive: true });
  try {
    await lstat(linkedPkgDir);
    await rm(linkedPkgDir, { recursive: true, force: true });
  } catch {
    // fail-open: link does not exist yet before symlink creation
  }
  await symlink(config.plugin, linkedPkgDir, process.platform === 'win32' ? 'junction' : 'dir');

  const existingModules = detectPreconfiguredModules(dshBin);
  const patchYaml = integrationPatch(config, process.execPath, existingModules, 'opentv-dsh');

  await mkdir(config.home, { recursive: true });
  await writeFile(config.patch, patchYaml, 'utf8');

  const dshArgs = ['--profile', 'web', '--patch', config.patch, '--port', String(config.dshPort)];
  console.log(`[opentv-dsh] Linked plugin package: ${linkedPkgDir} -> ${config.plugin}`);
  console.log(`[opentv-dsh] Patch written: ${config.patch}`);
  console.log(`[opentv-dsh] DSH_HOME: ${dshHome}`);
  console.log(`[opentv-dsh] Launching: ${dshBin} ${dshArgs.join(' ')}`);

  const child = spawn(dshBin, dshArgs, {
    cwd: config.root,
    stdio: 'inherit',
    env: {
      ...process.env,
      DSH_HOME: dshHome,
    },
  });

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill(signal);
      } catch {
        // Ignore signal forwarding race.
      }
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[opentv-dsh] Failed to launch DSH:', err);
  process.exit(1);
});
