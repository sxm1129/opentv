import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { app } from 'electron';

import type { updateProtocolFor } from './updateActivation.ts';

type UpdateProtocol = ReturnType<typeof updateProtocolFor>;

async function readMergedCommand(protocol: UpdateProtocol) {
  // Electron 43's isDefaultProtocolClient only reads HKCU. Check the merged
  // classes view for machine installs, preserving Unicode paths on any code page.
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Microsoft.Win32.Registry]::GetValue('HKEY_CLASSES_ROOT\\${protocol}\\shell\\open\\command', '', '')`,
  ], { windowsHide: true, timeout: 3000, maxBuffer: 8192 });
  return stdout.replace(/\r?\n$/, '');
}

export async function ownsUpdateProtocol(
  client: Pick<typeof app, 'getApplicationInfoForProtocol' | 'isDefaultProtocolClient'>,
  executable: string,
  updateProtocol: UpdateProtocol,
  mergedCommand = readMergedCommand,
) {
  try {
    const handler = await client.getApplicationInfoForProtocol(updateProtocol + '://restart/');
    if (handler.path.toLowerCase() !== executable.toLowerCase()) return false;
    if (client.isDefaultProtocolClient(updateProtocol, executable, ['--'])) return true;
    return (await mergedCommand(updateProtocol)).toLowerCase() === `"${executable}" -- "%1"`.toLowerCase();
  } catch { // fail-open: protocol lookup failure returns false (unverified)
    return false;
  }
}
