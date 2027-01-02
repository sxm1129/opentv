import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

export async function readableExtraCa(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const value = env.OPENTV_EXTRA_CA_CERTS || env.NODE_EXTRA_CA_CERTS;
    if (!value) return;
    // The sidecar changes cwd to app-server. Preserve absolute paths verbatim.
    const file = path.isAbsolute(value) ? value : path.resolve(value);
    if (!(await stat(file)).isFile()) return;
    await access(file, constants.R_OK);
    return file;
  } catch {
    // fail-open: a missing, inaccessible or stale PEM must not prevent offline startup.
    return;
  }
}
