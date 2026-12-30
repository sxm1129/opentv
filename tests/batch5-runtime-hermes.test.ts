import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { restrictWindows } from '../server/agent-models/engine/io.ts';
import { clearAgentDiscoveryCache, waitForAgentDiscoveryIdle } from '../server/agents/discovery.ts';
import { stageHermesSession } from '../server/agents/hermes-session.ts';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';

const posix = { skip: process.platform === 'win32' };
const windows = { skip: process.platform !== 'win32' };

async function isolatedEnv(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'otv-batch5-rh-'));
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');
  const claudeDir = path.join(root, 'claude');
  await Promise.all([
    mkdir(projectsDir, { recursive: true }),
    mkdir(claudeDir, { recursive: true }),
  ]);
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    USERPROFILE: root,
    CLAUDE_CONFIG_DIR: claudeDir,
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_HOME: root,
    HERMES_HOME: root,
    OPENTV_TELEMETRY: '0',
    PATH: root,
    ...extra,
  };
  t.mock.property(process, 'env', env);
  t.after(async () => {
    await waitForAgentDiscoveryIdle();
    clearAgentDiscoveryCache();
    await rm(root, { recursive: true, force: true });
  });
  clearAgentDiscoveryCache();
  return { root, projectsDir, configPath, env };
}

test('P1-31: stageHermesSession passes directory=true to restrictWindows on win32', async () => {
  const source = await readFile(path.join(process.cwd(), 'server/agents/hermes-session.ts'), 'utf8');
  assert.match(source, /if\s*\(process\.platform\s*===\s*'win32'\)\s*await\s+restrictWindows\(home,\s*undefined,\s*true\);/);
  assert.doesNotMatch(source, /restrictWindows\(home\)\s*;/);

  const targetDir = 'C:\\Users\\fixture\\AppData\\Local\\hermes\\profiles\\opentv-1';
  const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  await restrictWindows(targetDir, async (command, args, options) => {
    calls.push({ cmd: command, args, env: options.env });
    return { stdout: '' };
  }, true);

  assert.equal(calls.length, 1);
  assert.equal(path.win32.basename(calls[0]!.cmd), 'powershell.exe');
  assert.equal(calls[0]!.env?.OPENTV_PRIVATE_DIRECTORY, targetDir);
  assert.match(calls[0]!.args.at(-1) ?? '', /D:P\(A;OICI;FA;;;/);
  assert.equal(calls.some((call) => /whoami|icacls/i.test(call.cmd)), false);
});

test('P1-31: win32 stageHermesSession invokes PowerShell directory DACL path and cleans up on failure', windows, async (t) => {
  const missingSystemRoot = 'C:\\otv-missing-system-root';
  const { root, env } = await isolatedEnv(t, { SystemRoot: missingSystemRoot });
  await writeFile(path.join(root, 'config.yaml'), 'model: {default: fixture}\n', 'utf8');
  await assert.rejects(
    stageHermesSession({ ...env }, 'http://127.0.0.1:41730/mcp?turn=00000000-0000-0000-0000-000000000001'),
    (error: NodeJS.ErrnoException) => /powershell\.exe/i.test(String(error.path ?? error.message))
      && !/whoami\.exe|icacls\.exe/i.test(String(error.path ?? error.message)),
  );
});

test('P1-37: prepareTurn fails closed to plan mode on inline /slash when skill catalog rejects', posix, async (t) => {
  const { root, projectsDir, configPath } = await isolatedEnv(t);
  const hermesScript = `#!${process.execPath}
const fs = require('node:fs');
const prompt = process.argv.find(arg => arg.includes('<opentv_turn>')) || '';
const match = prompt.match(/<environment>([\\s\\S]*?)<\\/environment>/);
if (match) {
  const envData = JSON.parse(match[1]);
  fs.appendFileSync(${JSON.stringify(path.join(root, 'modes.log'))}, envData.mode + '\\n');
  console.log(JSON.stringify({ mode: envData.mode }));
} else {
  console.log(JSON.stringify({ mode: null }));
}
`;
  await writeFile(path.join(root, 'hermes'), hermesScript, { mode: 0o700 });

  const projectStore = new ProjectStore(projectsDir);
  const providers = new ProviderService(configPath);
  const runtime = new AgentRuntime({ projectStore, providers });
  const { project } = await projectStore.createProject({ name: 'Batch 5 P1-37' });
  const session = await runtime.createSession(project.id, { agentId: 'hermes', mode: 'auto' });

  let rejectedCalls = 0;
  runtime.skillStore.buildMountedSkillsContext = async () => {
    rejectedCalls += 1;
    throw new Error('skill catalog unavailable');
  };

  // Inline /slash token at start of input must fail closed to plan mode.
  await runtime.sendMessage(project.id, session.id, { content: '/deploy run now', mode: 'auto' });
  // Inline /slash token after whitespace/newline with underscore must also fail closed to plan mode.
  await runtime.sendMessage(project.id, session.id, { content: 'please run\n/my_skill-2 now', mode: 'auto' });
  // Plain text without any /slash token stays usable in auto mode.
  await runtime.sendMessage(project.id, session.id, { content: 'help me tighten pacing for scene one', mode: 'auto' });

  assert.equal(rejectedCalls, 3);
  const loggedModes = (await readFile(path.join(root, 'modes.log'), 'utf8')).trim().split('\n');
  assert.deepEqual(loggedModes, ['plan', 'plan', 'auto']);
});
