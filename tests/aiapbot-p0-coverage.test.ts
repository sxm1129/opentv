import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { AgentRuntime } from '../server/agents/runtime.ts';
import { selectAgentModel } from '../server/agents/pi-models.ts';
import { currentTextTarget } from '../server/agents/text-target.ts';
import { resolveTurnDecisions } from '../server/agents/turn-decisions.ts';
import { listAvailableVisionModels, pickDefaultVisionModelSpec } from '../server/freefall-engine.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { voiceCompanionRoutes } from '../server/voice-companion.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { agentProviderModelId } from '../shared/agent-model-id.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_DEFAULT_AUDIO_MODEL,
  AIAPBOT_DEFAULT_TEXT_MODEL,
  defaultAiapbotTextModel,
  pickUnpinnedAiapbotModel,
} from '../shared/aiapbot-models.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../shared/model-defaults.ts';
import { isModelAvailable, modelMatchesMediaMode, speechVoicePatch } from '../shared/model-capabilities.ts';
import { speechVoiceState } from '../shared/speech-voices.ts';
import type { ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import { modelDefaults, selectTextModels } from '../web/src/platform/models.ts';

const KEY = 'test-aiapbot-p0-key';
const ALT_TEXT = 'lf/qwen-3.5-plus';

function mkAiapbotModel(id: string, modality: ModelDescriptor['modality'], overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id,
    name: id.replace(/^lf\//, ''),
    displayName: id.replace(/^lf\//, ''),
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    modality,
    categories: modality === 'audio' ? ['TEXT-TO-SPEECH'] : [],
    costTier: 'standard',
    supportedModes: modality === 'audio' ? ['text-to-speech'] : [],
    available: true,
    ...overrides,
  };
}

async function setupPureAiapbot(
  t: TestContext,
  catalogRows: Array<Record<string, unknown>>,
  handlers?: {
    onChat?: (body: { model?: string; stream?: boolean; messages?: unknown[] }, headers: Headers) => Response;
    onSpeech?: (body: { model?: string; input?: string; voice?: string }) => Response;
  },
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-p0-'));
  const baseEnv: Record<string, string | undefined> = {
    HOME: dir,
    USERPROFILE: dir,
    AMR_HOME: path.join(dir, '.amr'),
    OPENTV_HOME: path.join(dir, '.opentv'),
    OPENTV_TELEMETRY: '0',
  };
  t.mock.property(process, 'env', baseEnv);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = new ProviderService(path.join(dir, 'config.json'));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: catalogRows });
    }
    if (url.startsWith(`${AIAPBOT_BASE_URL}/models/`)) {
      return Response.json({ data: { capabilities: {} } });
    }
    if (url === `${AIAPBOT_BASE_URL}/chat/completions`) {
      const raw = typeof init?.body === 'string'
        ? init.body
        : input instanceof Request ? await input.clone().text() : '{}';
      const body = JSON.parse(raw) as { model?: string; stream?: boolean; messages?: unknown[] };
      if (handlers?.onChat) return handlers.onChat(body, headers);
      if (body.stream) {
        const chunk = JSON.stringify({
          id: 'chat-1',
          model: body.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: `aiapbot:${body.model}` }, finish_reason: 'stop' }],
        });
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return Response.json({
        choices: [{ message: { content: `aiapbot:${body.model}` }, finish_reason: 'stop' }],
      });
    }
    if (url === `${AIAPBOT_BASE_URL}/audio/speech`) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; input?: string; voice?: string };
      if (handlers?.onSpeech) return handlers.onSpeech(body);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  const store = new ProjectStore(path.join(dir, 'projects'));
  return { dir, baseEnv, providers, store };
}

test('P0-1: built-in Pi embedded agent, legacy native agent, textOnly and key rotation work with pure Aiapbot', { timeout: 30_000 }, async (t) => {
  const seenModels: string[] = [];
  const seenAuth: Array<string | null> = [];
  const { baseEnv, providers, store } = await setupPureAiapbot(
    t,
    [
      { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
      { id: ALT_TEXT, output_modality: 'text', input_modality: 'text,image' },
    ],
    {
      onChat: (body, headers) => {
        seenModels.push(String(body.model ?? ''));
        seenAuth.push(headers.get('authorization'));
        const chunk = JSON.stringify({
          id: 'chat-pi',
          model: body.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: `ok:${body.model}` }, finish_reason: 'stop' }],
        });
        return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    },
  );

  // currentTextTarget supports Aiapbot and hides the raw key
  const target = await currentTextTarget(providers, 'aiapbot');
  assert.ok(target);
  assert.equal(target.providerId, 'aiapbot');
  assert.doesNotMatch(JSON.stringify(target), new RegExp(KEY));

  // selectAgentModel resolves automatic, default preset, explicit byok:aiapbot:, and bare lf/ IDs
  const autoPick = await selectAgentModel(providers, '', AbortSignal.timeout(5000));
  assert.equal(autoPick.source.providerId, 'aiapbot');
  assert.equal(autoPick.model.id, AIAPBOT_DEFAULT_TEXT_MODEL);

  const presetPick = await selectAgentModel(providers, DEFAULT_MODEL_BY_MODALITY.text, AbortSignal.timeout(5000));
  assert.equal(presetPick.source.providerId, 'aiapbot');
  assert.equal(presetPick.model.id, AIAPBOT_DEFAULT_TEXT_MODEL);

  const explicitPick = await selectAgentModel(
    providers,
    agentProviderModelId('aiapbot', ALT_TEXT),
    AbortSignal.timeout(5000),
  );
  assert.equal(explicitPick.source.providerId, 'aiapbot');
  assert.equal(explicitPick.model.id, ALT_TEXT);

  const barePick = await selectAgentModel(providers, ALT_TEXT, AbortSignal.timeout(5000));
  assert.equal(barePick.source.providerId, 'aiapbot');
  assert.equal(barePick.model.id, ALT_TEXT);

  // R1 P2-3: automatic Pi turn resolves Aiapbot without probing a failing OpenDesign profile
  t.mock.method(providers, 'getAgentLinkProfile', async () => {
    throw new Error('keychain locked');
  });
  const fastPick = await selectAgentModel(providers, '', AbortSignal.timeout(5000));
  assert.equal(fastPick.source.providerId, 'aiapbot');
  assert.equal(fastPick.model.id, AIAPBOT_DEFAULT_TEXT_MODEL);

  await assert.rejects(
    selectAgentModel(providers, agentProviderModelId('aiapbot', 'lf/missing-text'), AbortSignal.timeout(5000)),
    /Select an available model/,
  );

  const { project } = await store.createProject({ name: 'AiapbotAgent' });
  const runtime = new AgentRuntime({ projectStore: store, providers });

  // 1) Default Pi embedded agent turn with byok:aiapbot: modelId
  const wrappedId = agentProviderModelId('aiapbot', AIAPBOT_DEFAULT_TEXT_MODEL);
  const piSession = await runtime.createSession(project.id, { modelId: wrappedId });
  assert.deepEqual(piSession.textTarget, target);
  const afterPi1 = await runtime.sendMessage(project.id, piSession.id, { content: 'hello pi' });
  assert.equal(afterPi1.messages.at(-1)?.content, `ok:${AIAPBOT_DEFAULT_TEXT_MODEL}`);
  assert.equal(afterPi1.messages.at(-1)?.modelId, wrappedId);

  // Second turn on the same Pi session succeeds and keeps the same target
  const afterPi2 = await runtime.sendMessage(project.id, piSession.id, { content: 'second turn' });
  assert.equal(afterPi2.messages.at(-1)?.content, `ok:${AIAPBOT_DEFAULT_TEXT_MODEL}`);

  // 2) Automatic (empty/default) session routes to Aiapbot via Pi
  const autoSession = await runtime.createSession(project.id, { modelId: 'default' });
  const afterAuto = await runtime.sendMessage(project.id, autoSession.id, { content: 'hello auto' });
  assert.equal(afterAuto.messages.at(-1)?.content, `ok:${AIAPBOT_DEFAULT_TEXT_MODEL}`);
  assert.equal(afterAuto.textTarget?.providerId, 'aiapbot');

  // 3) textOnly session bound to Aiapbot textTarget works via ProviderService.generateText
  const textOnly = await runtime.createSession(project.id, {
    modelId: agentProviderModelId('aiapbot', ALT_TEXT),
    textOnlyTarget: target.id,
  });
  assert.equal(textOnly.textOnly, true);
  const afterTextOnly = await runtime.sendMessage(project.id, textOnly.id, { content: 'hello textOnly' });
  assert.equal(afterTextOnly.messages.at(-1)?.content, `ok:${ALT_TEXT}`);

  // 4) Legacy native agent (OPENTV_PI_AGENT=0) works with Aiapbot
  baseEnv.OPENTV_PI_AGENT = '0';
  const legacySession = await runtime.createSession(project.id, { modelId: wrappedId });
  const afterLegacy = await runtime.sendMessage(project.id, legacySession.id, { content: 'hello legacy' });
  assert.equal(afterLegacy.messages.at(-1)?.content, `ok:${AIAPBOT_DEFAULT_TEXT_MODEL}`);
  delete baseEnv.OPENTV_PI_AGENT;

  // R1 P1-1: installed bare lf/* sessions and defaultModels.text remain usable without provider mismatch
  const legacyBareSession = await runtime.createSession(project.id, { modelId: AIAPBOT_DEFAULT_TEXT_MODEL });
  assert.deepEqual(legacyBareSession.textTarget, target);
  const upgradedTurn = await runtime.sendMessage(project.id, legacyBareSession.id, {
    content: 'bare to wrapped',
    modelId: wrappedId,
  });
  assert.equal(upgradedTurn.messages.at(-1)?.content, `ok:${AIAPBOT_DEFAULT_TEXT_MODEL}`);

  await providers.updateUserSettings({ defaultModels: { text: ALT_TEXT } });
  const fromDefault = await runtime.createSession(project.id);
  assert.equal(fromDefault.modelId, agentProviderModelId('aiapbot', ALT_TEXT));
  assert.deepEqual(fromDefault.textTarget, target);

  // 5) Rotating Aiapbot API key invalidates old session textTarget to prevent cross-account history leak
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: 'rotated-other-account-key' });
  await assert.rejects(
    runtime.sendMessage(project.id, piSession.id, { content: 'should not leak' }),
    /Select the new model/,
  );

  assert.ok(seenModels.includes(AIAPBOT_DEFAULT_TEXT_MODEL));
  assert.ok(seenModels.includes(ALT_TEXT));
  assert.ok(seenAuth.every((header) => header === `Bearer ${KEY}`));
});

test('P0-2: default Aiapbot text selection falls back to live lf/* text models and wraps agentSession IDs', async (t) => {
  const ready: ProviderConfig[] = [
    { id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL },
  ];
  const fallbackOnly: ModelDescriptor[] = [
    mkAiapbotModel(ALT_TEXT, 'text'),
    {
      id: 'opendesign:director', name: 'Director', displayName: 'Director',
      providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'text',
      categories: [], costTier: 'standard', available: true, isDefault: true,
    },
  ];
  assert.equal(defaultAiapbotTextModel(fallbackOnly, isModelAvailable)?.id, ALT_TEXT);
  assert.equal(
    pickUnpinnedAiapbotModel(fallbackOnly, ready, 'text', undefined, isModelAvailable, modelMatchesMediaMode)?.id,
    ALT_TEXT,
  );
  assert.equal(modelDefaults(fallbackOnly, {}, ready).text, `aiapbot:${ALT_TEXT}`);
  assert.equal(selectTextModels(fallbackOnly, ready, true).selectedModelId, ALT_TEXT);

  // agentSession wraps Aiapbot text models with byok:aiapbot: and keeps saved sessions selectable
  const sessionSelection = selectTextModels(fallbackOnly, ready, false, undefined, undefined, undefined, {
    agentSession: true,
  });
  const wrappedAlt = agentProviderModelId('aiapbot', ALT_TEXT);
  assert.equal(sessionSelection.selectedModelId, wrappedAlt);
  const resumed = selectTextModels(fallbackOnly, ready, false, undefined, wrappedAlt, undefined, {
    agentSession: true,
  });
  assert.equal(resumed.unavailable, false);
  assert.equal(resumed.selectedModelId, wrappedAlt);

  // R1 P1-1: installed bare lf/* selected ID stays selectable under agentSession: true
  const bareResumed = selectTextModels(fallbackOnly, ready, false, undefined, ALT_TEXT, undefined, {
    agentSession: true,
  });
  assert.equal(bareResumed.unavailable, false);
  assert.equal(bareResumed.selectedModelId, wrappedAlt);

  // Server selectAgentModel also falls back to live lf/* text model when default ID is absent
  const { providers } = await setupPureAiapbot(t, [
    { id: ALT_TEXT, output_modality: 'text', input_modality: 'text' },
  ]);
  const picked = await selectAgentModel(providers, '', AbortSignal.timeout(5000));
  assert.equal(picked.source.providerId, 'aiapbot');
  assert.equal(picked.model.id, ALT_TEXT);
});

test('P0-3: Aiapbot TTS allows both built-in default voice and explicit voiceId while blocking inherited foreign voices', async (t) => {
  const sentVoices: Array<string | undefined> = [];
  const { providers, store } = await setupPureAiapbot(
    t,
    [{ id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text' }],
    {
      onSpeech: (body) => {
        sentVoices.push(body.voice);
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    },
  );
  const audioModel = mkAiapbotModel(AIAPBOT_DEFAULT_AUDIO_MODEL, 'audio');

  // Empty voice -> built-in allowed, acceptsVoiceId true for custom input
  const emptyState = speechVoiceState(audioModel, {});
  assert.equal(emptyState.blocked, false);
  assert.equal(emptyState.canUseBuiltIn, true);
  assert.equal(emptyState.acceptsVoiceId, true);

  // Explicit voiceId -> allowed and returned
  const explicitState = speechVoiceState(audioModel, { voiceId: 'longxiaochun' });
  assert.equal(explicitState.blocked, false);
  assert.equal(explicitState.voice, 'longxiaochun');

  // Inherited voice after switching from foreign model -> still blocked until confirmed
  const old = { model: 'google/gemini-2.5-flash-tts', providerId: 'atlascloud', voiceId: 'Fenrir', speakerVoice: 'Fenrir' };
  const switchTo = { model: audioModel.id, providerId: 'aiapbot' };
  const carried = { ...old, ...switchTo, ...speechVoicePatch(old, switchTo, audioModel) };
  assert.equal(speechVoiceState(audioModel, carried).blocked, true);

  // End-to-end WorkflowExecutor audio runs: built-in default and explicit voiceId
  const { project, canvas } = await store.createProject({ name: 'AiapbotSpeech' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'audio',
    data: { model: AIAPBOT_DEFAULT_AUDIO_MODEL, providerId: 'aiapbot', mode: 'text-to-speech', prompt: '你好世界' },
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(providers));
  await executor.runNode(project.id, canvas.id, node.id);
  await store.updateNode(project.id, canvas.id, node.id, {
    data: { voiceId: 'longxiaochun', speakerVoice: 'longxiaochun', prompt: '第二句台词' },
  });
  await executor.runNode(project.id, canvas.id, node.id);
  assert.deepEqual(sentVoices, [undefined, 'longxiaochun']);

  // R1 P2-1: defaultVoice without voices enum still accepts explicit non-default voiceId
  const defaultOnlyModel = mkAiapbotModel(AIAPBOT_DEFAULT_AUDIO_MODEL, 'audio', {
    capabilities: { defaultVoice: 'longxiaochun' },
  });
  const customVoiceState = speechVoiceState(defaultOnlyModel, { voiceId: 'longwan', speakerVoice: 'longwan' });
  assert.equal(customVoiceState.blocked, false);
  assert.equal(customVoiceState.voice, 'longwan');
  assert.equal(customVoiceState.acceptsVoiceId, true);
});

test('R1 P1-2 & P1-6: Aiapbot TTS with inline voice enum/default persists voiceId across Take 2, and unpinned video-extend fails open', async (t) => {
  const sentVoices: Array<string | undefined> = [];
  const { providers, store } = await setupPureAiapbot(
    t,
    [
      {
        id: AIAPBOT_DEFAULT_AUDIO_MODEL,
        output_modality: 'audio',
        input_modality: 'text',
        parameters: { voice: { enum: ['longxiaochun', 'longwan'], default: 'longxiaochun' } },
      },
      { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
      { id: 'lf/happywan', output_modality: 'video', input_modality: 'text,image,video,audio' },
    ],
    {
      onSpeech: (body) => {
        sentVoices.push(body.voice);
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      },
    },
  );
  const { project, canvas } = await store.createProject({ name: 'InlineVoiceTake2' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'audio',
    data: { model: AIAPBOT_DEFAULT_AUDIO_MODEL, providerId: 'aiapbot', mode: 'text-to-speech', prompt: '第一句' },
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(providers));
  await executor.runNode(project.id, canvas.id, node.id);
  const afterTake1 = (await store.getCanvas(project.id, canvas.id)).nodes[0]!.data;
  assert.equal(afterTake1.voiceId, 'longxiaochun');
  await store.updateNode(project.id, canvas.id, node.id, { data: { prompt: '第二句' } });
  await executor.runNode(project.id, canvas.id, node.id);
  assert.deepEqual(sentVoices, ['longxiaochun', 'longxiaochun']);

  // Direct generateAudio rejects unlisted enum voice
  await assert.rejects(
    providers.generateAudio({ model: AIAPBOT_DEFAULT_AUDIO_MODEL, providerId: 'aiapbot', prompt: 'bad', voice: 'not-in-enum' }),
    /Invalid TTS voice/,
  );

  // R1 P1-6: unpinned video-extend falls through to AtlasCloud instead of hard-failing in selectAiapbot
  await providers.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'atlas-test-key' });
  const ext = await providers.resolveModel('', 'video', undefined, undefined, { mode: 'video-extend' });
  assert.equal(ext.provider.id, 'atlascloud');
});

test('P0-4: Freefall vision catalog, Voice Companion planner, and turn-decisions recognize Aiapbot', async (t) => {
  const plannerModels: string[] = [];
  const { providers } = await setupPureAiapbot(
    t,
    [
      { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text,image' },
      { id: ALT_TEXT, output_modality: 'text', input_modality: 'text' },
    ],
    {
      onChat: (body) => {
        plannerModels.push(String(body.model ?? ''));
        return Response.json({
          choices: [{
            message: { content: JSON.stringify({ intent: 'chat', reply: '已收到', actions: [] }) },
            finish_reason: 'stop',
          }],
        });
      },
    },
  );

  // Freefall lists Aiapbot in BYOK group and picks it as default when OpenDesign is signed out
  const visionModels = await listAvailableVisionModels(false, providers, 'zh-CN');
  const aiapbotOptions = visionModels.filter((m) => m.providerId === 'aiapbot' && m.available);
  assert.ok(aiapbotOptions.length >= 1);
  assert.equal(pickDefaultVisionModelSpec(visionModels), aiapbotOptions[0]!.spec);

  // Voice Companion cloud planner routes to Aiapbot default text model
  const routes = voiceCompanionRoutes(providers);
  const res = await routes.request('/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      transcript: '帮我构思一个赛博雨夜侦探悬疑短剧的三幕节奏',
      isFinalPause: true,
      context: { view: 'canvas', nodeCount: 0, selectedCount: 0 },
      history: [],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { reply?: string; source?: string };
  assert.ok(plannerModels.includes(AIAPBOT_DEFAULT_TEXT_MODEL), `expected planner to call ${AIAPBOT_DEFAULT_TEXT_MODEL}, got ${JSON.stringify(plannerModels)} (body=${JSON.stringify(body)})`);

  // turn-decisions recognizes "aiapbot" provider pins
  const decisions = resolveTurnDecisions(
    [],
    { id: 'm1', role: 'user', content: '视频只用 Aiapbot。', createdAt: '2026-12-25T00:00:00.000Z' },
    { agentId: 'opentv-native', modelId: 'default', mode: 'auto' },
    [],
  );
  assert.equal(decisions.requiredProviderIds.video, 'aiapbot');
});
