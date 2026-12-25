import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../child-processes.ts';
import { agentInvocation } from './invocation.ts';
import { AgentTurnError } from './turn-error.ts';
import { dshFailure } from './dsh-errors.ts';

export function missingDshProvider() {
  return dshFailure('missing_provider', 'DSH is missing agent-default-model.provider. Select provider/model.');
}

export async function writeDshModelPatch(
  args: string[], projectDir: string, patch: string, modelId: string,
  bin: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
) {
  const [prefix, ...rest] = modelId.split('/');
  const id = 'agent-default-model';
  const flag = args.indexOf('--patch');
  try {
    // A configured Cordis overlay can also contain plugin registrations.
    // Preserve its operations and never modify the user's original file.
    const source = flag < 0 ? '[]' : await readFile(path.resolve(projectDir, args[flag + 1]), 'utf8');
    const { parseDocument } = await import('yaml');
    const document = parseDocument(source, { logLevel: 'silent' });
    if (document.errors.length) throw new Error();
    const entries: unknown = document.toJS();
    if (!Array.isArray(entries)) throw new Error();
    const existing = entries.findLast(entry => entry?.id === id);
    let provider: unknown = rest.length ? prefix : existing?.config?.provider;
    if (!rest.length && provider == null) {
      // Cordis replaces the whole config. Ask DSH to compose bundle, profile
      // and home layers without booting the agent or passing the user prompt.
      const command = await agentInvocation(bin, ['--profile', args[1], '--dump-config']);
      const { stdout } = await runCommand(command.bin, command.args, {
        cwd: projectDir, env: { ...env, ...command.spawnOptions?.env }, signal, timeout: 10_000, windowsHide: true,
      });
      const profile = parseDocument(stdout, { logLevel: 'silent' });
      if (profile.errors.length) throw new Error();
      const rows = profile.toJS();
      if (!Array.isArray(rows)) throw new Error();
      provider = rows.findLast(row => row?.id === id)?.config?.provider;
    }
    if (typeof provider !== 'string' || !provider.trim()) throw missingDshProvider();
    const config = { provider, model: rest.length ? rest.join('/') : modelId };
    if (existing) existing.config = { ...existing.config, ...config };
    else entries.push({ id, config });
    await writeFile(patch, JSON.stringify(entries), { mode: 0o600 });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AgentTurnError) throw error;
    // A config dump or YAML diagnostic may contain private settings.
    throw dshFailure('config_error', 'Check the DSH installation, profile, OPENTV_DSH_PATCH and temporary directory.');
  }
  if (flag < 0) args.splice(-1, 0, '--patch', patch);
  else args[flag + 1] = patch;
}
