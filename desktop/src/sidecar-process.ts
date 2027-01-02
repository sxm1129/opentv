import { execFileSync, type ChildProcess } from 'node:child_process';

// Media tools and launchers run in separate groups so individual jobs can
// be cancelled. Keep an independent record for a hung or crashed sidecar.
export function watchSidecarGroups(child: ChildProcess) {
  if (process.platform === 'win32') return;
  const groups = new Set<number>();
  child.on('message', message => {
    if (typeof message !== 'object' || message === null || !('type' in message) ||
        message.type !== 'opentv:process-group' || !('pid' in message) || !('active' in message)) return;
    const { pid, active } = message;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
    if (active === true) groups.add(pid);
    else groups.delete(pid);
  });
  child.once('exit', () => {
    if (child.pid) groups.add(child.pid);
    for (const pid of groups) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
  });
}

export function killSidecarTree(child: ChildProcess) {
  if (child.pid && child.pid > 1) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore', timeout: 2000,
        });
      } else {
        return process.kill(-child.pid, 'SIGKILL');
      }
      return true;
    } catch { /* fail-open: fall back to the child handle. */ }
  }
  return child.kill('SIGKILL');
}
