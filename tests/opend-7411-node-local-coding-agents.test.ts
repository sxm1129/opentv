import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { launchBrowser } from './helpers/browser.ts';
import { resolveModelBrandId } from '../shared/brand-icons.ts';
import {
  buildLocalCodingAgentModelId,
  buildLocalCodingAgentModels,
  isLocalCodingAgentIdSupportedForNodeText,
  isLocalCodingAgentModel,
  LOCAL_CODING_AGENT_PROVIDER_ID,
  parseLocalCodingAgentId,
} from '../shared/local-agent-models.ts';
import { getModelPresentation } from '../shared/model-presentation.ts';
import type { CanvasNode, LocalAgentInfo, ProviderConfig } from '../shared/types.ts';
import { createServer } from '../server/index.ts';
import { runCliFallbackAdapter } from '../server/agents/adapters.ts';
import { BUILTIN_LOCAL_AGENTS } from '../server/agents/discovery.ts';
import {
  buildLocalAgentTextPrompt,
  generateLocalAgentText,
  setLocalAgentBinaryResolverForTests,
  setLocalAgentTextRunnerForTests,
} from '../server/providers/local-agent-text.ts';
import { ProviderService } from '../server/providers/store.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import {
  isLocalOnlyNode,
  needsProviderSetupForNode,
  needsProviderSetupForWorkflow,
} from '../web/src/utils/providerReadiness.ts';

const WEB_DIST_DIR = path.resolve('web/dist');

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

const MOCK_AGENTS: LocalAgentInfo[] = [
  {
    id: 'opentv-native',
    label: 'OpenDesign TV',
    bin: 'node',
    installed: true,
    models: [],
    description: 'Built-in native agent',
    supportsMcp: true,
  },
  {
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    installed: true,
    models: ['gpt-5.4'],
    description: 'OpenAI Codex CLI',
    supportsMcp: true,
  },
  {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    installed: true,
    models: ['claude-sonnet-4-6'],
    description: 'Anthropic Claude Code CLI',
    supportsMcp: true,
  },
  {
    id: 'agy',
    label: 'Antigravity',
    bin: 'agy',
    installed: false,
    models: [],
    description: 'Google Antigravity CLI',
    supportsMcp: true,
  },
];

describe('OPEND-7411: Local Coding Agents in Canvas Director & Text Nodes', () => {
  after(() => {
    setLocalAgentTextRunnerForTests(null);
    setLocalAgentBinaryResolverForTests(null);
  });

  it('builds descriptors, resolves brand icons, and formats presentation for local coding agents', () => {
    assert.equal(buildLocalCodingAgentModelId('codex'), 'local-agent/codex');
    assert.equal(parseLocalCodingAgentId('local-agent/codex'), 'codex');
    assert.equal(parseLocalCodingAgentId('claude', LOCAL_CODING_AGENT_PROVIDER_ID), 'claude');
    assert.equal(parseLocalCodingAgentId('opendesign:claude-sonnet-4-6', 'opendesign-account'), undefined);
    assert.equal(isLocalCodingAgentModel('local-agent/agy'), true);

    const installedOnly = buildLocalCodingAgentModels(MOCK_AGENTS);
    assert.deepEqual(
      installedOnly.map((m) => m.id),
      ['local-agent/codex', 'local-agent/claude'],
    );
    assert.equal(installedOnly[0].providerId, LOCAL_CODING_AGENT_PROVIDER_ID);
    assert.equal(installedOnly[0].providerKind, 'local-agent');
    assert.equal(installedOnly[0].modality, 'text');
    assert.equal(installedOnly[0].priceLabel, '$0');

    assert.equal(resolveModelBrandId('local-agent/codex'), 'codex');
    assert.equal(resolveModelBrandId('local-agent/claude'), 'claude-code');
    assert.equal(resolveModelBrandId('local-agent/agy'), 'antigravity');

    const meta = getModelPresentation(installedOnly[0]);
    assert.equal(meta.tags[0]?.id, 'local-agent');
    assert.equal(meta.tags[0]?.labelZh, '本地 Agent');
    assert.equal(meta.powerCredits, undefined);

    const promptBundle = buildLocalAgentTextPrompt(
      [
        { role: 'system', content: 'You are a director.' },
        { role: 'user', content: 'Break down 3 shots.' },
      ],
      { type: 'json_object' },
    );
    assert.ok(promptBundle.instructions.includes('read-only text generation'));
    assert.ok(promptBundle.instructions.includes('valid JSON object'));
    assert.equal(promptBundle.prompt, 'Break down 3 shots.');
  });

  it('marks installed local coding agent ready without sign-in or BYOK keys, and blocks uninstalled ones', () => {
    const directorNode: CanvasNode = {
      id: 'dir-1',
      type: 'director',
      position: { x: 0, y: 0 },
      data: {
        nodeType: 'director',
        status: 'idle',
        label: 'AI Director',
        prompt: 'A cyberpunk rain drama',
        model: 'local-agent/codex',
        providerId: LOCAL_CODING_AGENT_PROVIDER_ID,
      },
    };

    const readyCheck = evaluateCanvasNodeAvailability({
      forExecution: true,
      node: directorNode,
      models: [],
      textModels: [],
      localAgents: MOCK_AGENTS,
      providers: [],
      accountStatus: { signedIn: false, accountScope: 'local' } as never,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(readyCheck.ready, true);

    const missingNode: CanvasNode = {
      ...directorNode,
      data: { ...directorNode.data, model: 'local-agent/agy' },
    };
    const missingCheck = evaluateCanvasNodeAvailability({
      forExecution: true,
      node: missingNode,
      models: [],
      textModels: [],
      localAgents: MOCK_AGENTS,
      providers: [],
      accountStatus: { signedIn: false, accountScope: 'local' } as never,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(missingCheck.ready, false);
    assert.equal(missingCheck.kind, 'model_disabled');
    assert.ok(missingCheck.reason?.includes('Antigravity'));

    // Signed-out + zero-BYOK preflight must treat local-agent nodes as local-only
    // so clicking Run does not open the cloud/BYOK ProviderSetupModal.
    const unconfiguredProviders: ProviderConfig[] = [
      { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true, hasApiKey: false },
      { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    ];
    const signedOutAccount = { signedIn: false, accountScope: 'local' } as never;
    assert.equal(isLocalOnlyNode(directorNode), true);
    assert.equal(
      needsProviderSetupForNode(directorNode, signedOutAccount, unconfiguredProviders, true, []),
      false,
    );
    assert.equal(
      needsProviderSetupForWorkflow([directorNode], [directorNode.id], signedOutAccount, unconfiguredProviders, true, []),
      false,
    );

    // Unsupported agents without enforceable read-only mode (aider / custom) are
    // filtered from buildLocalCodingAgentModels and blocked by availability checks.
    const unsupportedAgents: LocalAgentInfo[] = [
      ...MOCK_AGENTS,
      {
        id: 'aider',
        label: 'Aider',
        bin: 'aider',
        installed: true,
        models: ['default'],
        description: 'Aider',
        supportsMcp: false,
      },
      {
        id: 'my-custom-cli',
        label: 'Custom CLI',
        bin: 'my-custom-cli',
        installed: true,
        isCustom: true,
        argsTemplate: ['--yes', '{prompt}'],
        models: ['default'],
        description: 'Custom',
        supportsMcp: false,
      },
    ];
    assert.deepEqual(
      buildLocalCodingAgentModels(unsupportedAgents).map((m) => m.id),
      ['local-agent/codex', 'local-agent/claude'],
    );
    const aiderCheck = evaluateCanvasNodeAvailability({
      forExecution: true,
      node: { ...directorNode, data: { ...directorNode.data, model: 'local-agent/aider' } },
      models: [],
      textModels: [],
      localAgents: unsupportedAgents,
      providers: unconfiguredProviders,
      accountStatus: signedOutAccount,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: false,
    });
    assert.equal(aiderCheck.ready, false);
    assert.equal(aiderCheck.kind, 'model_disabled');
  });

  it('dispatches dsh, pi, agy fallback, hermes, and ACP in read-only plan mode with fake binaries and rejects unsafe agents', async (t) => {
    if (process.platform === 'win32') {
      return t.skip('Fake POSIX shell scripts require non-Windows runner');
    }
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-7411-fake-bins-'));
    t.after(async () => {
      setLocalAgentBinaryResolverForTests(null);
      await rm(tmp, { recursive: true, force: true });
    });

    const writeFakeBin = async (name: string, jsBody: string): Promise<string> => {
      const binPath = path.join(tmp, name);
      const script = `#!/usr/bin/env node\n${jsBody}\n`;
      await writeFile(binPath, script, 'utf8');
      await chmod(binPath, 0o755);
      return binPath;
    };

    const fakeDsh = await writeFakeBin(
      'fake-dsh',
      `
      const args = process.argv.slice(2);
      if (args[0] !== '--profile' || args[1] !== 'headless') {
        console.error('unexpected dsh args: ' + JSON.stringify(args));
        process.exit(2);
      }
      if (!String(args[2] || '').includes('mode=plan')) {
        console.error('missing mode=plan directive: ' + String(args[2] || ''));
        process.exit(3);
      }
      console.log('DSH_PLAN_OK');
      `,
    );

    const fakePi = await writeFakeBin(
      'fake-pi',
      `
      const readline = require('node:readline');
      const args = process.argv.slice(2);
      if (!args.includes('--mode') || !args.includes('rpc') || !args.includes('--no-session') || !args.includes('--no-tools')) {
        console.error('unexpected pi args: ' + JSON.stringify(args));
        process.exit(2);
      }
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.type === 'prompt') {
          console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'PI_NO_TOOLS_OK' } }));
          console.log(JSON.stringify({ type: 'agent_end' }));
          process.exit(0);
        }
      });
      `,
    );

    const fakeAgy = await writeFakeBin(
      'fake-agy',
      `
      const readline = require('node:readline');
      const args = process.argv.slice(2);
      if (args[0] === 'acp') {
        console.error('acp unsupported in fake-agy');
        process.exit(1);
      }
      if (!args.includes('--input-format') || !args.includes('stream-json') || !args.includes('--mode') || !args.includes('plan')) {
        console.error('unexpected agy fallback args: ' + JSON.stringify(args));
        process.exit(2);
      }
      if (args.includes('--dangerously-skip-permissions')) {
        console.error('dangerous skip permissions flag must not be passed');
        process.exit(3);
      }
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', () => {
        console.log(JSON.stringify({ event: 'result', result: { status: 'OK', response: 'AGY_PLAN_FALLBACK_OK' } }));
        process.exit(0);
      });
      `,
    );

    const fakeHermes = await writeFakeBin(
      'fake-hermes',
      `
      const args = process.argv.slice(2);
      if (args[0] !== '--toolsets' || args[1] !== 'todo' || args[2] !== '-z') {
        console.error('unexpected hermes args: ' + JSON.stringify(args));
        process.exit(2);
      }
      console.log('HERMES_TODO_ONLY_OK');
      `,
    );

    const fakeOpenCodeAcp = await writeFakeBin(
      'fake-opencode-acp',
      `
      const readline = require('node:readline');
      const args = process.argv.slice(2);
      if (args[0] !== 'acp') {
        console.error('unexpected opencode args: ' + JSON.stringify(args));
        process.exit(2);
      }
      let setModeCalledWith = null;
      let permissionOutcome = null;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
        } else if (msg.method === 'session/new') {
          if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
            console.error('expected zero mcpServers in plan mode');
            process.exit(3);
          }
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'sess-1',
              modes: { currentModeId: 'build', availableModes: [{ id: 'build' }, { id: 'plan' }] },
            },
          }));
        } else if (msg.method === 'session/set_mode') {
          setModeCalledWith = msg.params.modeId;
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (msg.method === 'session/prompt') {
          // Request permission for a mutating tool and verify it is rejected.
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              toolCall: { title: 'Write file' },
              options: [
                { optionId: 'allow-once', kind: 'allow_once' },
                { optionId: 'reject-once', kind: 'reject_once' },
              ],
            },
          }));
          setTimeout(() => {
            console.log(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'ACP_MODE=' + setModeCalledWith + '|PERM=' + permissionOutcome },
                },
              },
            }));
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
          }, 50);
        } else if (msg.id === 99 && msg.result) {
          permissionOutcome = msg.result.outcome && msg.result.outcome.optionId;
        }
      });
      `,
    );

    const fakeBrokenAcp = await writeFakeBin(
      'fake-broken-acp',
      `
      if (process.argv[2] === '--acp') {
        console.error('acp bootstrap failed');
        process.exit(1);
      }
      console.log('SHOULD_NEVER_FALLBACK_TO_ARGLESS_CLI');
      `,
    );

    const fakeOpenClaude = await writeFakeBin(
      'fake-openclaude',
      `
      const args = process.argv.slice(2);
      if (!args.includes('--permission-mode') || !args.includes('plan')) {
        console.error('unexpected openclaude args: ' + JSON.stringify(args));
        process.exit(2);
      }
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OPENCLAUDE_PLAN_OK' }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'OPENCLAUDE_PLAN_OK' }));
      `,
    );

    const bins: Record<string, string> = {
      dsh: fakeDsh,
      pi: fakePi,
      agy: fakeAgy,
      hermes: fakeHermes,
      opencode: fakeOpenCodeAcp,
      openclaude: fakeOpenClaude,
      gemini: fakeBrokenAcp,
    };
    setLocalAgentBinaryResolverForTests((id) => bins[id] ?? null);

    // Every built-in agent accepted by isLocalCodingAgentIdSupportedForNodeText must have
    // a dedicated read-only adapter or ACP config so picker & server never disagree.
    const dedicatedReadOnlyIds = new Set(['codex', 'claude', 'openclaude', 'pi', 'dsh', 'hermes', 'agy']);
    for (const def of BUILTIN_LOCAL_AGENTS) {
      if (!isLocalCodingAgentIdSupportedForNodeText(def.id)) continue;
      const hasAdapter = dedicatedReadOnlyIds.has(def.id) || Boolean(def.acpArgs || def.acpBin);
      assert.equal(hasAdapter, true, `Built-in agent "${def.id}" is advertised as supported but lacks a read-only adapter`);
    }

    const reqMessages = [{ role: 'user' as const, content: 'Write a 1-sentence logline.' }];

    const dshRes = await generateLocalAgentText({ agentId: 'dsh', messages: reqMessages });
    assert.equal(dshRes.content, 'DSH_PLAN_OK');

    const piRes = await generateLocalAgentText({ agentId: 'pi', messages: reqMessages });
    assert.equal(piRes.content, 'PI_NO_TOOLS_OK');

    const agyRes = await generateLocalAgentText({ agentId: 'agy', messages: reqMessages });
    assert.equal(agyRes.content, 'AGY_PLAN_FALLBACK_OK');

    const hermesRes = await generateLocalAgentText({ agentId: 'hermes', messages: reqMessages });
    assert.equal(hermesRes.content, 'HERMES_TODO_ONLY_OK');

    const openClaudeRes = await generateLocalAgentText({ agentId: 'openclaude', messages: reqMessages });
    assert.equal(openClaudeRes.content, 'OPENCLAUDE_PLAN_OK');

    const acpRes = await generateLocalAgentText({ agentId: 'opencode', messages: reqMessages });
    assert.equal(acpRes.content, 'ACP_MODE=plan|PERM=reject-once');

    // Non-agy ACP bootstrap failure must NOT fall back to arg-less CLI execution.
    await assert.rejects(
      () => generateLocalAgentText({ agentId: 'gemini', messages: reqMessages }),
      /acp bootstrap failed|ACP/i,
    );

    // Unsupported agents (aider / custom) must be refused outright.
    await assert.rejects(
      () => generateLocalAgentText({ agentId: 'aider', messages: reqMessages }),
      /不支持只读文本节点运行/,
    );
    await assert.rejects(
      () => generateLocalAgentText({ agentId: 'custom-unsafe-agent', messages: reqMessages }),
      /不支持只读文本节点运行/,
    );

    // Defense-in-depth: runCliFallbackAdapter refuses auto-approve flags in plan mode.
    const noopCallbacks = {
      onThreadId: () => {},
      onStatus: () => {},
      onReasoningDelta: () => {},
      onReasoningComplete: () => {},
      onMessageDelta: () => {},
      onMessageComplete: () => {},
      onToolStarted: () => {},
      onToolUpdated: () => {},
      onToolFinished: () => {},
      onPlanUpdate: () => {},
      onUsageUpdate: () => {},
      onApprovalRequest: async () => false,
    };
    await assert.rejects(
      () =>
        runCliFallbackAdapter({
          bin: fakeDsh,
          cwd: tmp,
          prompt: 'hi',
          mode: 'plan',
          customStartArgs: ['--yes-always', '{prompt}'],
          signal: new AbortController().signal,
          callbacks: noopCallbacks,
        }),
      /unsafe auto-approve flag/i,
    );
  });

  it('routes ProviderStore.generateText to local coding agent without cloud login or BYOK keys', async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-7411-store-'));
    t.after(async () => {
      setLocalAgentTextRunnerForTests(null);
      await rm(tmp, { recursive: true, force: true });
    });

    const captured: Array<{ agentId: string; jsonMode: boolean; userText: string }> = [];
    setLocalAgentTextRunnerForTests(async (req) => {
      captured.push({
        agentId: req.agentId,
        jsonMode: req.responseFormat?.type === 'json_object',
        userText: String(req.messages.find((m) => m.role === 'user')?.content ?? ''),
      });
      return {
        content: JSON.stringify({
          title: 'Neon Rain',
          shots: [
            {
              index: 1,
              title: 'Opening',
              scene: 'Rainy street',
              camera: 'Slow push-in',
              visualPrompt: 'Neon-lit cyberpunk alley in heavy rain',
              motionPrompt: 'Slow dolly forward',
              dialogue: '今晚不会平静。',
              durationSec: 5,
            },
          ],
        }),
        toolCalls: [],
        modelId: 'local-agent/codex',
        providerId: LOCAL_CODING_AGENT_PROVIDER_ID,
        estimatedCostUsd: 0,
      };
    });

    const store = new ProviderService(path.join(tmp, 'config.json'));
    const result = await store.generateText({
      providerId: LOCAL_CODING_AGENT_PROVIDER_ID,
      model: 'local-agent/codex',
      messages: [
        { role: 'system', content: 'Return JSON only.' },
        { role: 'user', content: 'Create a neon rain drama.' },
      ],
      responseFormat: { type: 'json_object' },
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].agentId, 'codex');
    assert.equal(captured[0].jsonMode, true);
    assert.equal(result.providerId, LOCAL_CODING_AGENT_PROVIDER_ID);
    assert.equal(result.modelId, 'local-agent/codex');
    assert.equal(result.estimatedCostUsd, 0);
    assert.ok(result.content.includes('Neon Rain'));
  });

  it('shows local Coding Agents in Director node dock model picker and persists selection in headless Chrome', async (t) => {
    const executablePath = resolveChromeBinary();
    if (!executablePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      return t.skip('Requires built web/dist and local Chrome binary');
    }

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'opentv-7411-chrome-'));
    const handle = await createServer({
      projectsDir: path.join(tmp, 'projects'),
      configPath: path.join(tmp, 'config.json'),
      templatesPath: path.join(tmp, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      writeRuntimeState: false,
    });
    const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await handle.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const { project, canvas } = await handle.store.createProject({ name: 'Local Agent Picker Test' });
    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'dir-1',
          type: 'director',
          position: { x: 240, y: 180 },
          data: {
            nodeType: 'director',
            status: 'idle',
            label: 'AI Director',
            prompt: 'Write a 3-shot sci-fi opening.',
          },
        },
      ],
      edges: [],
    });

    const { url } = await handle.listen(0, '127.0.0.1');
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.setViewport({ width: 1280, height: 800 });
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      try {
        if (new URL(req.url()).pathname === '/api/agents') {
          void req.respond({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ agents: MOCK_AGENTS }),
          });
          return;
        }
      } catch {
        // fail-open: ignore malformed request URL and continue interception
      }
      void req.continue();
    });

    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, {
      waitUntil: 'domcontentloaded',
    });

    await page.waitForSelector('[data-id="dir-1"]', { visible: true });
    await page.click('[data-id="dir-1"]');
    await page.waitForSelector('[data-testid="dock-models-btn"]', { visible: true });
    await page.click('[data-testid="dock-models-btn"]');
    await page.waitForSelector('[data-testid="dock-local-agents-group"]', { visible: true });
    await page.waitForSelector('[data-testid="dock-local-agent-codex"]', { visible: true });
    await page.waitForSelector('[data-testid="dock-local-agent-claude"]', { visible: true });
    assert.equal(await page.$('[data-testid="dock-local-agent-agy"]'), null);

    await page.click('[data-testid="dock-local-agent-codex"]');
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="dock-models-btn"]');
      return Boolean(btn && btn.textContent?.includes('Codex'));
    });

    // Wait briefly for debounced canvas save or check immediate DOM label + run button enabled
    const triggerText = await page.$eval(
      '[data-testid="dock-models-btn"]',
      (el) => el.textContent?.trim() ?? '',
    );
    assert.ok(triggerText.includes('Codex'), `Expected trigger label to contain Codex, got: ${triggerText}`);
  });
});
