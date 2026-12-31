import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { agentInvocation, clearAgentDiscoveryCache, discoverLocalAgents, inspectLocalAgent, waitForAgentDiscoveryIdle } from '../../server/agents/discovery.ts';
import { sanitizeUserErrorMessage } from '../../shared/media-limit.ts';
import { AgentRuntime } from '../../server/agents/runtime.ts';
import { ProjectStore } from '../../server/projects/store.ts';
import { getProviderService, ProviderService } from '../../server/providers/store.ts';

const model = 'gemini-4-neon-high';

async function writeDshShim(dir: string, script: string) {
  const bin = path.join(dir, 'dsh.cmd');
  const target = path.join(dir, 'dsh.cjs');
  await writeFile(bin, '@echo off\r\nnode "%~dp0\\dsh.cjs" %*\r\n');
  await writeFile(target, script);
  return { bin, target };
}

const currentEnv = () => process.env;

async function fixture(t: TestContext, agentId: 'agy' | 'dsh', script: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-launch-'));
  const original = currentEnv();
  t.after(async () => {
    await waitForAgentDiscoveryIdle();
    process.env = original;
    clearAgentDiscoveryCache();
    await rm(dir, { recursive: true, force: true });
  });
  const config = path.join(dir, 'config.json');
  process.env = { HOME: dir, PATH: dir, OPENTV_CONFIG_PATH: config, OPENTV_TELEMETRY: '0' };
  // Discovery reads the singleton, which otherwise retains the first fixture's deleted config.
  t.mock.property(getProviderService(), 'configPath', config);
  await writeFile(config, JSON.stringify({ settings: { customAgentModels: { dsh: ['other/deepseek-v4.1-flash'] } } }));
  const source = `const args = process.argv.slice(2);\n${script}`;
  if (process.platform === 'win32' && agentId === 'dsh') {
    Object.assign(currentEnv(), { SystemRoot: original.SystemRoot, USERPROFILE: dir, TEMP: dir, TMP: dir });
    await writeDshShim(dir, source);
  } else {
    await writeFile(path.join(dir, agentId), `#!${process.execPath}\n${source}`, { mode: 0o700 });
  }
  clearAgentDiscoveryCache();
  const projectStore = new ProjectStore(dir);
  const { project } = await projectStore.createProject({ name: 'Fixture' });
  const runtime = new AgentRuntime({ projectStore, providers: new ProviderService(config) });
  const send = async (modelId: string, permissionMode: 'auto' | 'on-request' = 'auto', mode: 'auto' | 'plan' | 'canvas-only' = 'auto') => {
    const session = await runtime.createSession(project.id, { agentId, modelId, mode, permissionMode });
    const result = await runtime.sendMessage(project.id, session.id, { content: 'Create two nodes' });
    return result.messages.at(-1)?.content;
  };
  return { send, runtime, projectId: project.id, dir, scenario: (name: string) => writeFile(path.join(dir, 'scenario'), name) };
}

test('DSH cmd shim resolves to Node with literal config and prompt arguments', async t => {
  const env = currentEnv();
  const originalElectron = env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RUN_AS_NODE;
  t.after(() => {
    if (originalElectron === undefined) delete env.ELECTRON_RUN_AS_NODE;
    else env.ELECTRON_RUN_AS_NODE = originalElectron;
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv dsh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bin, target } = await writeDshShim(dir, '');
  for (const args of [
    ['--profile', 'headless', '--dump-config'],
    ['--profile', 'headless', '--patch', path.join(dir, 'model.patch.yml'), 'line one\n"two" & %PATH% | ^!'],
  ]) {
    assert.deepEqual(await agentInvocation(bin, args), { bin: process.execPath, args: [target, ...args] });
  }
});

const launcher = process.platform === 'win32' ? 'a cmd-only PATH' : 'a POSIX executable';
for (const modelId of ['deepseek-v4.1-flash', 'default']) {
  test(`DSH sends a message through ${launcher} with ${modelId}`, async t => {
    const { send } = await fixture(t, 'dsh', `
if (args.includes('--dump-config')) {
  console.log('- id: agent-default-model\\n  config: {provider: opencode-go}');
} else if (args.includes('--profile') && args.at(-1).includes('Create two nodes')) {
  const patch = args.indexOf('--patch');
  if (patch === -1) console.log('default');
  else {
    const [entry] = JSON.parse(require('node:fs').readFileSync(args[patch + 1], 'utf8'));
    console.log(entry.config.provider + '/' + entry.config.model);
  }
}
`);
    assert.equal(await send(modelId), modelId === 'default' ? 'default' : 'opencode-go/deepseek-v4.1-flash');
  });
}

test('DSH preserves the profile provider, accepts explicit routes and leaves Default alone', async t => {
  const { send } = await fixture(t, 'dsh', `
if (args.includes('--dump-config')) {
  console.log('- id: agent-default-model\\n  config: ' + (process.env.PROFILE_CONFIG || '{provider: opencode-go}'));
} else if (args.includes('--patch')) {
  const entries = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));
  const {provider, model} = entries.find(row => row.id === 'agent-default-model').config;
  console.log(provider + '/' + model);
} else if (process.env.MISSING_PROVIDER) {
  console.error('$.provider missing required value');
  process.exitCode = 1;
} else console.log('unpatched');
`);
  assert.equal(await send('deepseek-v4.1-flash'), 'opencode-go/deepseek-v4.1-flash');
  currentEnv().PROFILE_CONFIG = '{model: old, private: never-display}';
  await assert.rejects(send('deepseek-v4.1-flash'), (error: Error) => {
    assert.equal((error as Error & { code: string }).code, 'dsh_missing_provider');
    assert.match(error.message, /agent-default-model\.provider/);
    assert.doesNotMatch(error.message, /never-display/);
    return true;
  });
  assert.equal(await send('other/deepseek-v4.1-flash'), 'other/deepseek-v4.1-flash');
  assert.equal(await send('default'), 'unpatched');
  currentEnv().MISSING_PROVIDER = '1';
  await assert.rejects(send('default'), /agent-default-model\.provider/);
});

test('agy negotiates explicit models over ACP and preserves fallback permissions', {
  skip: process.platform === 'win32',
}, async t => {
  const { send, scenario } = await fixture(t, 'agy', `
const fs = require('node:fs');
const scenario = fs.existsSync(__dirname + '/scenario') ? fs.readFileSync(__dirname + '/scenario', 'utf8') : '';
if (args[0] === 'acp') {
  if (args.length !== 1) process.exit(2);
  let selected = 'unchanged';
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    let result = {};
    if (method === 'session/new') {
      result.sessionId = 'fixture';
      if (scenario === 'config') result.configOptions = [{ id: 'route', category: 'model', currentValue: 'old' }];
      else result.models = { currentModelId: scenario === 'current' ? '${model}' : 'old' };
    }
    if (method === 'session/set_model') {
      if (['fallback', 'error', 'auth'].includes(scenario)) {
        console.log(JSON.stringify({ id, error: { code: -32601, message: 'unsupported' } }));
        return;
      }
      selected = params.modelId;
    }
    if (method === 'session/set_config_option') selected = params.configId + '=' + params.value;
    if (method === 'session/prompt') console.log(JSON.stringify({
      method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: selected } } },
    }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
} else if (args[0] === '--input-format') {
  fs.readFileSync(0, 'utf8');
  if (scenario === 'error') {
    console.error('flags provided but not defined: -bad\\nUsage of agy:\\nremote-control\\nupdate\\nusage');
    process.exitCode = 2;
  } else if (scenario === 'auth') {
    console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication failed' } }));
  } else console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: args.join(' ') } }));
}
`);
  assert.equal(await send('default'), 'unchanged');
  assert.equal(await send(model), model);
  await scenario('current');
  assert.equal(await send(model), 'unchanged');
  await scenario('config');
  assert.equal(await send(model), 'route=' + model);
  await scenario('fallback');
  const stream = '--input-format stream-json --output-format stream-json';
  const flags = stream + ' --model ' + model;
  assert.equal(await send(model), flags + ' --dangerously-skip-permissions');
  assert.equal(await send(model, 'on-request'), flags);
  assert.equal(await send(model, 'auto', 'canvas-only'), flags);
  assert.equal(await send(model, 'auto', 'plan'), stream + ' --mode plan --model ' + model);
  await scenario('error');
  await assert.rejects(send(model), /flags provided but not defined: -bad/);
  await scenario('auth');
  await assert.rejects(send(model), /authentication failed/);
});

test('launch fixture keeps HOME available until on-demand inspection finishes without spawning on passive discovery', {
  skip: process.platform === 'win32',
}, async t => {
  const output = await mkdtemp(path.join(tmpdir(), 'opentv-probe-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const marker = path.join(output, 'probed');
  let home = '';
  await t.test('passive discovery does not spawn agy; explicit inspect waits for HOME cleanup', async child => {
    await fixture(child, 'agy', `
if (args.includes('--help')) require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.HOME);
`);
    home = currentEnv().HOME!;
    await discoverLocalAgents();
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    // Start explicit single-agent inspection without awaiting; child teardown waits via waitForAgentDiscoveryIdle().
    void inspectLocalAgent('agy');
  });
  assert.equal(await readFile(marker, 'utf8'), home);
  await assert.rejects(stat(home), { code: 'ENOENT' });
});

const dshScript = `
if (!args.includes('--profile') || args.includes('--help')) process.exit();
const fs = require('node:fs');
const mode = args.at(-1).split('CASE:').at(-1).split('<')[0].trim();
fs.appendFileSync(__dirname + '/calls', mode + '\\n');
const emit = event => console.log(JSON.stringify(event));
if (mode === 'empty') process.exit();
if (mode === 'example') { console.log('Log sample'); console.log('Error: file unavailable'); console.log('~~~json'); console.log('{"error":"example"}'); console.log('~~~'); console.log('Check path'); process.exit(); }
if (mode === 'blank') console.log('');
else if (mode === 'tool') emit({type:'tool_result', callId:'x', status:'completed', result:'PRIVATE'});
else if (mode === 'failedTool') emit({type:'tool_result', status:'error', result:'PRIVATE'});
else if (mode === 'done') emit({type:'final',reason:{kind:'completed'},text:''});
else if (mode === 'ok') console.log('recovered');
else {
  if (mode === 'abort') {
    const pids = [process.pid];
    if (process.platform === 'win32') {
      const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' });
      pids.push(worker.pid);
    }
    fs.writeFileSync(__dirname + '/abort.pids', JSON.stringify(pids));
    process.on('SIGTERM', () => {});
  }
  emit({type:'assistant.delta',delta:'draft'});
  if (mode === 'abort') { emit({type:'fatal'}); setTimeout(()=>process.exit(1), 3000); }
  else if (mode === 'bare') emit({error:{message:'PRIVATE'}});
  else if (mode === 'exit') { console.error('HTTP 401 PRIVATE DEEPSEEK_API_KEY'); process.exitCode=2; }
  else if (mode === 'credential') { console.error('dsh: MISSING_CREDENTIAL: PRIVATE'); process.exitCode=1; }
  else if (mode === 'final') emit({type:'final',reason:{kind:'error',error:{message:'PRIVATE'}},text:'draft'});
  else {
    emit({type:mode === 'recover' ? 'error' : mode,message:'PRIVATE'});
    if (mode === 'recover' || mode === 'fatal') emit({type:'turn.completed'});
  }
}
`;

test('DSH preserves incomplete answers, requires completion evidence and retries only on request', async t => {
  const { runtime, projectId, dir } = await fixture(t, 'dsh', dshScript);
  const session = await runtime.createSession(projectId, { agentId: 'dsh' });
  const calls: string[] = [];
  const send = (mode: string, id = session.id, signal?: AbortSignal) => {
    calls.push(mode);
    return runtime.sendMessage(projectId, id, { content: 'CASE:' + mode, signal });
  };
  for (const [mode, reason] of Object.entries({
    'turn.failed': 'terminal_error', 'run.failed': 'terminal_error', fatal: 'terminal_error',
    final: 'terminal_error', error: 'reported_error', exit: 'nonzero_exit', credential: 'missing_credential',
    empty: 'empty_output', failedTool: 'empty_output',
  })) {
    await assert.rejects(send(mode), { code: 'dsh_' + reason });
    const saved = await runtime.getSession(projectId, session.id);
    assert.equal(saved?.state, 'failed');
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE/);
    if (reason !== 'empty_output') {
      assert.match(saved?.error ?? '', /incomplete/);
      assert.partialDeepStrictEqual(saved?.messages.at(-1), { content: 'draft', phase: 'partial_answer', streaming: false });
    }
    const retry = await send('ok');
    assert.equal(retry.messages.at(-1)?.content, 'recovered');
    assert.equal(retry.turnError, undefined);
  }
  for (const mode of ['tool', 'done', 'blank', 'recover']) assert.equal((await send(mode)).state, 'idle');
  const other = await runtime.createSession(projectId, { agentId: 'dsh' });
  await Promise.all([assert.rejects(send('fatal')), send('ok', other.id)]);
  assert.equal((await runtime.getSession(projectId, other.id))?.state, 'idle');
  assert.deepEqual((await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n').sort(), calls.sort());
});

test('DSH cancellation wins over errors and permits an explicit retry', { timeout: 15_000 }, async t => {
  const { runtime, projectId, dir } = await fixture(t, 'dsh', dshScript);
  const { id } = await runtime.createSession(projectId, { agentId: 'dsh' });
  const controller = new AbortController();
  const outcomes: string[] = [];
  const unsubscribe = runtime.subscribeSession(projectId, id, session => {
    if (session.messages.some(message => message.content === 'draft')) controller.abort();
  });
  t.after(unsubscribe);
  await assert.rejects(runtime.sendMessage(projectId, id, {
    content: 'CASE:abort', signal: controller.signal,
    onTurnFinished: result => outcomes.push(result.outcome),
  }));
  const pids: number[] = JSON.parse(await readFile(path.join(dir, 'abort.pids'), 'utf8'));
  for (const pid of pids) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `DSH pid ${pid} still alive after cancellation`);
  }
  assert.deepEqual(outcomes, ['cancelled']);
  assert.equal((await runtime.getSession(projectId, id))?.state, 'cancelled');
  assert.equal((await runtime.sendMessage(projectId, id, { content: 'CASE:ok' })).state, 'idle');
});

test('DSH discovery and launch failures remain distinct without exposing the executable path', async t => {
  const { runtime, projectId, dir } = await fixture(t, 'dsh', `
if (args.includes('--help')) console.log('help mentions MISSING_CREDENTIAL and DEEPSEEK_API_KEY');
`);
  assert.equal((await inspectLocalAgent('dsh')).auth, 'unknown');
  const { id } = await runtime.createSession(projectId, { agentId: 'dsh' });
  const bin = path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  await writeFile(bin, process.platform === 'win32' ? '@echo off\r\n' : '#!/missing/dsh-interpreter\n');
  const send = () => runtime.sendMessage(projectId, id, { content: 'fixture' });
  await assert.rejects(send(), { code: 'dsh_launch_error' });
  assert.equal((await runtime.getSession(projectId, id))?.error?.includes(dir), false);
  await rm(bin);
  clearAgentDiscoveryCache();
  await assert.rejects(send(), { code: 'dsh_cli_unavailable' });
});

test('DSH preserves plain multiline answers containing example diagnostics', async t => {
  const { runtime, projectId } = await fixture(t, 'dsh', dshScript);
  const { id } = await runtime.createSession(projectId, { agentId: 'dsh' });
  const result = await runtime.sendMessage(projectId, id, { content: 'CASE:example' });
  assert.equal(result.messages.at(-1)?.content, 'Log sample\nError: file unavailable\n~~~json\n{"error":"example"}\n~~~\nCheck path');
});

for (const [mode, code] of [
  ['empty', 'dsh_empty_output'],
  ['turn.failed', 'dsh_terminal_error'],
  ['bare', 'dsh_reported_error'],
]) {
  test(`DSH text nodes reject ${mode} with localized regeneration guidance`, async t => {
    const run = await textNodeRunner(t);
    const message = mode === 'empty'
      ? 'DSH returned no text. Try generating again.'
      : 'DSH failed partway through text generation. Try generating again.';
    await assert.rejects(run(mode), { code, message });
    assert.equal(sanitizeUserErrorMessage(message, false), message);
    assert.equal(sanitizeUserErrorMessage(message, true), mode === 'empty'
      ? 'DSH 未返回文本，请重新生成。'
      : 'DSH 文本生成中途失败，请重新生成。');
  });
}

async function textNodeRunner(t: TestContext) {
  const { dir } = await fixture(t, 'dsh', dshScript);
  const { generateLocalAgentText, setLocalAgentBinaryResolverForTests } = await import('../../server/providers/local-agent-text.ts');
  setLocalAgentBinaryResolverForTests(() => path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh'));
  t.after(() => setLocalAgentBinaryResolverForTests(null));
  return (mode: string) => generateLocalAgentText({
    agentId: 'dsh', messages: [{ role: 'user', content: 'CASE:' + mode }],
  });
}

test('DSH text nodes accept plain log examples', async t => {
  const run = await textNodeRunner(t);
  assert.equal((await run('example')).content, 'Log sample\nError: file unavailable\n~~~json\n{"error":"example"}\n~~~\nCheck path');
});

test('DSH counts successful bound MCP tools with silent stdout only in their own turn', async t => {
  const { runtime, projectId, dir } = await fixture(t, 'dsh', `
if (args.at(-1).includes('CASE:bound')) {
  require('node:http').get(process.env.OPENTV_MCP_URL, response => response.resume());
}
`);
  const { createServer } = await import('node:http');
  const { callOpenTvMcpTool, createDefaultMcpDeps } = await import('../../server/mcp/tools.ts');
  const deps = createDefaultMcpDeps({ projectsRoot: dir, configPath: path.join(dir, 'config.json') });
  const results: boolean[] = [];
  const server = createServer(async (request, response) => {
    const key = new URL(request.url!, 'http://localhost').searchParams.get('turn')!;
    const turn = runtime.getMcpTurn(key);
    const name = results.length ? 'opentv_unknown' : 'opentv_get_canvas';
    const result = await callOpenTvMcpTool(name, { projectId }, { ...deps, turn });
    results.push(Boolean(turn && !result.isError));
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  runtime.setMcpUrl('http://127.0.0.1:' + address.port + '/mcp');
  const { id } = await runtime.createSession(projectId, { agentId: 'dsh' });
  const send = () => runtime.sendMessage(projectId, id, { content: 'CASE:bound' });
  assert.equal((await send()).state, 'idle');
  await assert.rejects(send(), { code: 'dsh_empty_output' });
  assert.deepEqual(results, [true, false]);
});
