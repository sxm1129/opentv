import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { windowAction, windowTool } from './window.mjs';

// Process state and the newest desktop log lines, for a Close that did not finish.
export function quitDiagnostics(pid, logs) {
  const lines = [];
  try {
    const table = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,etime=,pcpu=,comm='], { encoding: 'utf8', timeout: 5000 });
    const tree = new Set([String(pid)]);
    const rows = table.trim().split('\n').map(row => row.trim().split(/\s+/));
    for (let grew = true; grew;) {
      grew = false;
      for (const [child, parent] of rows) {
        if (tree.has(parent) && !tree.has(child)) {
          tree.add(child);
          grew = true;
        }
      }
    }
    lines.push('PID PPID STAT ELAPSED %CPU COMMAND', ...rows.filter(([child]) => tree.has(child)).map(row => row.join(' ')));
  } catch (error) {
    lines.push('ps failed: ' + error.message);
  }
  for (const dir of logs && existsSync(logs) ? readdirSync(logs).map(name => join(logs, name)) : []) {
    for (const stream of ['main', 'updater', 'sidecar']) {
      const file = join(dir, stream + '.log');
      if (existsSync(file)) lines.push('--- ' + file, ...readFileSync(file, 'utf8').trimEnd().split('\n').slice(-30));
    }
  }
  return lines.join('\n');
}

export async function closePackagedApp(app, page, timeout = 8000, executablePath,
  { platform = process.platform, logs, log = console.log, ...tool } = {}) {
  if (!app?.pid || app.exitCode !== null || app.signalCode) return;
  const exited = once(app, 'exit');
  const mac = platform === 'darwin' && executablePath;
  const report = message => log('closePackagedApp ' + app.pid + ': ' + message);
  if (mac) {
    // Compile before the quit deadline starts. A compiler failure still kills the app.
    const started = Date.now();
    try {
      await windowTool(tool);
    } catch (error) {
      app.kill('SIGKILL');
      await exited;
      throw error;
    }
    report('window helper ready in ' + (Date.now() - started) + ' ms');
    if (app.exitCode !== null || app.signalCode) return;
  }
  const requested = Date.now();
  let killed = false;
  const kill = setTimeout(() => {
    killed = true;
    report('still running ' + timeout + ' ms after Close, killing it\n' + quitDiagnostics(app.pid, logs));
    app.kill('SIGKILL');
  }, timeout);
  // Let before-quit stop the sidecar before removing the isolated home.
  if (mac) {
    // Closing the last window leaves a running macOS app. Ask the OS to quit it.
    try {
      await windowAction(app.pid, executablePath, 'Close', timeout, tool);
      report('quit request delivered in ' + (Date.now() - requested) + ' ms');
    } catch (error) {
      clearTimeout(kill);
      report('quit request failed after ' + (Date.now() - requested) + ' ms: ' + error.message
        + '\nhelper stderr: ' + (error.stderr || '').trim() + '\n' + quitDiagnostics(app.pid, logs));
      app.kill('SIGKILL');
      await exited;
      throw error;
    }
  } else if (page && !page.isClosed()) {
    void page.evaluate(() => { void window.__OPENTV_DESKTOP__.windowClose(); }).catch(() => {}); // fail-open: page may close mid-evaluate before kill timer fires
  } else {
    app.kill();
  }
  await exited.finally(() => clearTimeout(kill));
  if (mac && !killed) report('exited ' + (Date.now() - requested) + ' ms after Close');
}
