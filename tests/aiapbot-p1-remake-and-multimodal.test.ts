import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { selectAgentModel } from '../server/agents/pi-models.ts';
import { listAvailableVisionModels } from '../server/freefall-engine.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { resolveAdaptLlmCandidates } from '../server/remake/adapt-models.ts';
import { RemakeService } from '../server/remake/service.ts';
import { configureProduction, preferredAdaptImageModel } from '../shared/adapt-production.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_DEFAULT_AUDIO_MODEL,
  AIAPBOT_DEFAULT_IMAGE_MODEL,
  AIAPBOT_DEFAULT_TEXT_MODEL,
  defaultAiapbotVisionTextModel,
  modelsFromCatalogRows,
} from '../shared/aiapbot-models.ts';
import { isModelAvailable } from '../shared/model-capabilities.ts';
import { speechVoiceState } from '../shared/speech-voices.ts';
import type { CanvasDocument, ModelDescriptor } from '../shared/types.ts';

const KEY = 'test-aiapbot-p1-key';

async function setupRemakeAiapbot(
  t: TestContext,
  catalogRows: Array<Record<string, unknown>>,
  onChat: (body: { model?: string; messages?: unknown[] }) => Response,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-p1-'));
  t.mock.property(process, 'env', {
    HOME: dir,
    USERPROFILE: dir,
    AMR_HOME: path.join(dir, '.amr'),
    OPENTV_HOME: path.join(dir, '.opentv'),
    OPENTV_TELEMETRY: '0',
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = new ProviderService(path.join(dir, 'config.json'));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: catalogRows });
    if (url.startsWith(`${AIAPBOT_BASE_URL}/models/`)) return Response.json({ data: { capabilities: {} } });
    if (url === `${AIAPBOT_BASE_URL}/chat/completions`) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; messages?: unknown[] };
      return onChat(body);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  const store = new ProjectStore(path.join(dir, 'projects'));
  const remake = new RemakeService(store, providers);
  const adapt = new AdaptService(store, providers, remake);
  return { dir, providers, store, remake, adapt };
}

test('P1-1: catalog parses multimodal text input modalities and inline audio voices without extra fetches', async (t) => {
  const rows = [
    { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
    { id: 'lf/multimodal-reader', output_modality: 'text', input_modality: 'text,image,video' },
    {
      id: AIAPBOT_DEFAULT_AUDIO_MODEL,
      output_modality: 'audio',
      input_modality: 'text',
      parameters: { voice: { enum: ['longxiaochun', 'longwan'], default: 'longxiaochun' } },
    },
  ];
  const models = modelsFromCatalogRows(rows);
  const textOnly = models.find((m) => m.id === AIAPBOT_DEFAULT_TEXT_MODEL)!;
  const reader = models.find((m) => m.id === 'lf/multimodal-reader')!;
  const audio = models.find((m) => m.id === AIAPBOT_DEFAULT_AUDIO_MODEL)!;

  assert.equal(textOnly.categories.includes('VISION'), false);
  assert.ok(reader.categories.includes('VISION'));
  assert.ok(reader.categories.includes('VIDEO'));
  assert.equal(defaultAiapbotVisionTextModel(models, isModelAvailable)?.id, 'lf/multimodal-reader');
  assert.deepEqual(audio.capabilities?.voices, ['longxiaochun', 'longwan']);
  assert.equal(audio.capabilities?.defaultVoice, 'longxiaochun');

  // Pi embedded agent & Freefall recognize VISION category on Aiapbot models without matching name regex
  const { providers } = await setupRemakeAiapbot(t, rows, () => Response.json({ choices: [{ message: { content: '{}' } }] }));
  const picked = await selectAgentModel(providers, 'byok:aiapbot:lf/multimodal-reader', AbortSignal.timeout(5000));
  assert.deepEqual(picked.model.input, ['text', 'image']);

  const freefallModels = await listAvailableVisionModels(false, providers, 'zh-CN');
  const aiapbotFreefall = freefallModels.filter((m) => m.providerId === 'aiapbot');
  assert.deepEqual(aiapbotFreefall.map((m) => m.model), ['lf/multimodal-reader']);
});

test('P1-2: Remake & Adaptation full pipeline works end-to-end in pure Aiapbot mode', async (t) => {
  const chatCalls: Array<{ model: string; hasImage: boolean }> = [];
  const catalogRows = [
    { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
    { id: 'lf/vision-pro', output_modality: 'text', input_modality: 'text,image' },
    { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' },
    { id: 'lf/gpt-image-2', output_modality: 'image', input_modality: 'text' },
    { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
    { id: 'lf/happywan', output_modality: 'video', input_modality: 'text,image,video,audio' },
    { id: 'lf/doubao-seedance-2.5', output_modality: 'video', input_modality: 'text,image' },
    { id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text' },
  ];
  const { providers, store, remake, adapt } = await setupRemakeAiapbot(t, catalogRows, (body) => {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const hasImage = msgs.some((m) => {
      const content = (m as { content?: unknown }).content;
      return Array.isArray(content) && content.some((p) => (p as { type?: string }).type === 'image_url');
    });
    chatCalls.push({ model: String(body.model ?? ''), hasImage });
    const promptText = JSON.stringify(msgs);
    let payload: Record<string, unknown>;
    if (promptText.includes('avoidPreviousSuggestions')) {
      payload = {
        suggestions: [
          { title: '赛博反转一', genreTag: '悬疑', hookPitch: '反转', characterShifts: ['主角黑化'], keptStructure: '三幕', visualStyle: '实拍', recommendedKind: 'short-drama' },
          { title: '国风漫剧二', genreTag: '国风', hookPitch: '国风', characterShifts: ['穿越'], keptStructure: '三幕', visualStyle: '漫剧', recommendedKind: 'comic-drama' },
          { title: '都市甜宠三', genreTag: '都市', hookPitch: '甜宠', characterShifts: ['契约'], keptStructure: '三幕', visualStyle: '实拍', recommendedKind: 'short-drama' },
        ],
      };
    } else if (promptText.includes('adaptedTitle') || promptText.includes('selectedSuggestion')) {
      payload = {
        adaptedTitle: '雨夜回声',
        logline: '侦探在雨夜接到未来自己的电话。',
        genreTag: '赛博悬疑',
        visualStyle: '电影级短剧',
        recommendedKind: 'short-drama',
        characters: [{ id: 'c1', name: '林深', role: '主角', description: '雨夜侦探', visualPrompt: '穿黑色风衣的冷峻侦探' }],
        scenes: [{ id: 'sc1', name: '天台', description: '暴雨霓虹天台', visualPrompt: '霓虹雨夜城市天台' }],
        shots: [
          { index: 1, title: '接起电话', sceneId: 'sc1', characterIds: ['c1'], camera: '特写', visualPrompt: '雨中手机屏幕亮起', motionPrompt: '侦探举起手机贴近耳边', dialogue: '喂，你是谁？', durationSec: 5 },
          { index: 2, title: '惊愕回头', sceneId: 'sc1', characterIds: ['c1'], camera: '中景', visualPrompt: '霓虹倒映在雨水中', motionPrompt: '侦探猛然转身望向天台边缘', dialogue: '十年前的我自己？', durationSec: 5 },
        ],
      };
    } else {
      payload = {
        sourceTitle: '原片：雨夜来电',
        logline: '雨夜天台接到神秘电话',
        viralFormula: { openingHook: '三秒悬念电话', coreConflict: '时空悖论', turningPoint: '来电者是自己', pacingNote: '快节奏' },
        characters: [{ id: 'c1', name: '林深', archetype: '侦探', traits: ['敏锐'], motivation: '追查真相', appearance: '黑风衣' }],
        relationships: [{ from: 'c1', to: 'c1', label: '时空对峙', tension: '自我怀疑' }],
        beats: [{ index: 1, stage: 'hook', summary: '雨夜接电话', camera: '特写', emotion: '紧张', keyLine: '别回头' }],
        suggestions: [
          { id: 'sug_1', title: '实拍悬疑版', genreTag: '悬疑', hookPitch: '强钩子', characterShifts: ['身份对调'], keptStructure: '双线', visualStyle: '实拍', recommendedKind: 'short-drama' },
          { id: 'sug_2', title: '国风漫剧版', genreTag: '漫剧', hookPitch: '国风', characterShifts: ['古装'], keptStructure: '双线', visualStyle: '漫剧', recommendedKind: 'comic-drama' },
        ],
      };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: 'stop' }] });
  });

  // 1) capabilities picks Aiapbot defaults across image, video, audio, and text
  const caps = await remake.capabilities();
  assert.equal(caps.imageModel, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(caps.videoModel, 'lf/minimax-h3');
  assert.equal(caps.audioModel, AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(caps.ttsAvailable, true);
  assert.equal(caps.textRewriteAvailable, true);

  // 2) multimodal adaptation text prefers vision-capable Aiapbot text model
  const visionRes = await providers.generateAdaptationText({
    model: 'deepseek-v4.1-flash-1214',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'describe frame' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
      ],
    }],
  });
  assert.equal(visionRes.modelId, 'lf/vision-pro');
  assert.equal(chatCalls.at(-1)?.model, 'lf/vision-pro');
  assert.equal(chatCalls.at(-1)?.hasImage, true);

  // 3) analyze -> regenerateSuggestions -> draftScript -> buildWorkflow all use Aiapbot without OpenDesign
  const beforeAnalyze = chatCalls.length;
  const { analysis } = await adapt.analyzeReference({ storyText: '暴雨夜，侦探林深在天台接到十年前自己的电话。', title: '雨夜来电' });
  assert.equal(chatCalls.length, beforeAnalyze + 1);
  assert.equal(analysis.modelUsed, AIAPBOT_DEFAULT_TEXT_MODEL);
  assert.equal(analysis.suggestions[0]?.recommendedVideoModel, 'lf/minimax-h3');
  assert.equal(analysis.suggestions[1]?.recommendedVideoModel, 'lf/doubao-seedance-2.5');

  const regen = await adapt.regenerateSuggestions(analysis.id);
  assert.equal(regen.modelUsed, AIAPBOT_DEFAULT_TEXT_MODEL);
  assert.equal(regen.suggestions[0]?.recommendedVideoModel, 'lf/minimax-h3');
  assert.equal(regen.suggestions[1]?.recommendedVideoModel, 'lf/doubao-seedance-2.5');

  const draft = await adapt.draftScript({ analysisId: analysis.id, suggestionId: 'sug_1', aspectRatio: '9:16' });
  assert.equal(draft.modelUsed, AIAPBOT_DEFAULT_TEXT_MODEL);

  const workflow = await adapt.buildWorkflow({ analysisId: analysis.id, runId: draft.runId });
  assert.equal(workflow.imageModel, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(workflow.videoModel, 'lf/minimax-h3');
  assert.equal(workflow.audioModel, AIAPBOT_DEFAULT_AUDIO_MODEL);

  const canvas: CanvasDocument = await store.getCanvas(workflow.projectId, workflow.canvasId);
  const videoNode = canvas.nodes.find((n) => n.id === 'adapt-shot-1-vid')!;
  const imageNode = canvas.nodes.find((n) => n.id === 'adapt-shot-1-img')!;
  const audioNode = canvas.nodes.find((n) => n.id === 'adapt-shot-1-tts')!;
  const scriptNode = canvas.nodes.find((n) => n.id === 'adapt-script')!;
  assert.equal(videoNode.data.providerId, 'aiapbot');
  assert.equal(videoNode.data.model, 'lf/minimax-h3');
  assert.equal(videoNode.data.resolution, '768P');
  assert.equal(imageNode.data.providerId, 'aiapbot');
  assert.equal(imageNode.data.model, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(audioNode.data.providerId, 'aiapbot');
  assert.equal(audioNode.data.model, AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(scriptNode.data.providerId, 'aiapbot');

  // 4) configureProduction switching between Aiapbot models preserves providerId: 'aiapbot' and reconciles stale resolution
  configureProduction(
    canvas,
    { characters: draft.characters, shots: draft.shots, scenes: draft.scenes },
    { imageModel: 'lf/gpt-image-2', videoModel: 'lf/happywan', audioModel: AIAPBOT_DEFAULT_AUDIO_MODEL, audioSyncMode: 'tts', burnSubtitles: true },
    { id: 'lf/happywan', name: 'HappyWan', displayName: 'HappyWan', providerId: 'aiapbot', providerKind: 'aiapbot', modality: 'video', categories: [], costTier: 'standard', supportedModes: ['text-to-video', 'image-to-video'], capabilities: { resolutions: ['480P', '720P', '1080P'], defaultResolution: '480P', durations: [3, 4, 5] }, available: true },
  );
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-vid')?.data.providerId, 'aiapbot');
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-vid')?.data.model, 'lf/happywan');
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-vid')?.data.resolution, '480P');
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-img')?.data.providerId, 'aiapbot');

  // R1 P1-5: auto-only Aiapbot image models snap 3:4 / 9:16 to 'auto' in buildWorkflow
  const autoWorkflow = await adapt.buildWorkflow({
    analysisId: analysis.id, runId: draft.runId, imageModel: 'lf/gpt-image-2',
  });
  const autoCanvas = await store.getCanvas(autoWorkflow.projectId, autoWorkflow.canvasId);
  assert.equal(autoCanvas.nodes.find((n) => n.id === 'adapt-char-1')?.data.aspectRatio, 'auto');
  assert.equal(autoCanvas.nodes.find((n) => n.id === 'adapt-shot-1-img')?.data.aspectRatio, 'auto');

  // R1 P1-3: READER / data:video/ payloads are NEVER diverted to Aiapbot even when OpenDesign is disabled
  const beforeReader = chatCalls.length;
  await assert.rejects(
    providers.generateAdaptationText({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:video/mp4;base64,AAAA' } }] }],
    }),
    /Enable OpenDesign/,
  );
  assert.equal(chatCalls.length, beforeReader);

  // 5) preferredAdaptImageModel preserves OpenDesign order when no Aiapbot models exist
  assert.equal(
    preferredAdaptImageModel([
      { id: 'opendesign:gpt-image-2', name: 'G', displayName: 'G', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'image', categories: [], costTier: 'standard', available: true },
      { id: 'opendesign:nano-banana-3', name: 'N', displayName: 'N', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'image', categories: [], costTier: 'standard', available: true },
    ]),
    'opendesign:nano-banana-3',
  );

  // 6) When neither OpenDesign nor Aiapbot is configured, generateAdaptationText still fails clearly
  await providers.upsertProvider({ id: 'aiapbot', enabled: false });
  await assert.rejects(
    providers.generateAdaptationText({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    /Enable OpenDesign or configure an Aiapbot API key/,
  );
  // Keyless/disabled Aiapbot is excluded from remake capabilities
  const emptyCaps = await remake.capabilities();
  assert.equal(emptyCaps.videoModel, '');
  assert.equal(emptyCaps.audioModel, '');
});

test('P1-3: inline-voice Aiapbot audio buildWorkflow & configureProduction model switches avoid stale speakerVoice conflicts', async (t) => {
  const catalogRows = [
    { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
    { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' },
    { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
    {
      id: AIAPBOT_DEFAULT_AUDIO_MODEL,
      output_modality: 'audio',
      input_modality: 'text',
      parameters: { voice: { enum: ['longxiaochun', 'longwan'], default: 'longxiaochun' } },
    },
    {
      id: 'lf/qwen-tts',
      output_modality: 'audio',
      input_modality: 'text',
      parameters: { voice: { enum: ['cherry', 'ethan'], default: 'cherry' } },
    },
  ];
  const { store, adapt } = await setupRemakeAiapbot(t, catalogRows, () =>
    Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            sourceTitle: '测试剧',
            logline: '测试梗概',
            viralFormula: { openingHook: '钩子', coreConflict: '冲突', turningPoint: '转折', pacingNote: '快' },
            characters: [{ id: 'c1', name: '林深', archetype: '主角', traits: ['冷静'], motivation: '破案', appearance: '黑风衣' }],
            relationships: [],
            beats: [{ index: 1, stage: 'hook', summary: '开场', camera: '特写', emotion: '紧张', keyLine: '开始' }],
            suggestions: [{ id: 'sug_1', title: '改编版', genreTag: '悬疑', hookPitch: '强钩子', characterShifts: [], keptStructure: '三幕', visualStyle: '实拍', recommendedKind: 'short-drama' }],
          }),
        },
        finish_reason: 'stop',
      }],
    }),
  );

  const { analysis } = await adapt.analyzeReference({ storyText: '雨夜悬疑故事', title: '测试剧' });
  const draft = {
    analysisId: analysis.id,
    adaptedTitle: '雨夜回声',
    logline: '侦探接起电话',
    genreTag: '悬疑',
    visualStyle: '电影级短剧',
    recommendedKind: 'short-drama' as const,
    recommendedVideoModel: 'lf/minimax-h3',
    aspectRatio: '9:16' as const,
    modelUsed: AIAPBOT_DEFAULT_TEXT_MODEL,
    characters: [{ id: 'c1', name: '林深', role: '主角', description: '侦探', visualPrompt: '黑风衣侦探', voiceStyle: '沉稳女声' }],
    scenes: [{ id: 'sc1', name: '天台', description: '雨夜天台', visualPrompt: '雨夜天台' }],
    shots: [
      { index: 1, title: '接电话', sceneId: 'sc1', characterIds: ['c1'], camera: '特写', visualPrompt: '手机亮屏', motionPrompt: '接起电话', dialogue: '喂，你是谁？', durationSec: 5 },
    ],
  };

  const wf = await adapt.buildWorkflow({ analysisId: analysis.id, draft });
  const canvas = await store.getCanvas(wf.projectId, wf.canvasId);
  const tts = canvas.nodes.find((n) => n.id === 'adapt-shot-1-tts')!;
  assert.equal(tts.data.providerId, 'aiapbot');
  assert.equal(tts.data.voiceId, 'longxiaochun');
  assert.equal(tts.data.speakerVoice, 'longxiaochun');

  // 1) Switch from inline-voice Aiapbot TTS to OpenDesign TTS: clears speakerVoice so speechVoiceState has no conflict
  const odElevenLabs: ModelDescriptor = {
    id: 'opendesign:elevenlabs-v3', name: 'ElevenLabs', displayName: 'ElevenLabs',
    providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'audio',
    categories: [], costTier: 'standard', supportedModes: ['text-to-speech'],
    capabilities: { voices: ['21m00Tcm4TlvDq8ikWAM', 'pFZP5JQG7iQjIQuC4Bku'], defaultVoice: '21m00Tcm4TlvDq8ikWAM' },
    available: true,
  };
  configureProduction(canvas, { characters: draft.characters, shots: draft.shots, scenes: draft.scenes }, {
    imageModel: wf.imageModel!, videoModel: wf.videoModel!, audioModel: odElevenLabs.id, audioSyncMode: 'tts', burnSubtitles: true,
  });
  assert.equal(tts.data.providerId, undefined);
  assert.equal(tts.data.speakerVoice, undefined);
  assert.equal(tts.data.voiceSource, undefined);
  const odState = speechVoiceState(odElevenLabs, tts.data);
  assert.equal(odState.blocked, false);
  assert.equal(odState.needsConfirmation, false);
  assert.equal(odState.voice, tts.data.voiceId);
  assert.notEqual(odState.voice, 'longxiaochun');

  // 2) Switch back to a different inline-voice Aiapbot TTS model: deletes old voiceId/speakerVoice so new model's default applies
  tts.data.speakerVoice = 'stale-user-voice';
  tts.data.voiceSource = 'selected';
  const qwenTts: ModelDescriptor = {
    id: 'lf/qwen-tts', name: 'Qwen TTS', displayName: 'Qwen TTS',
    providerId: 'aiapbot', providerKind: 'aiapbot', modality: 'audio',
    categories: [], costTier: 'standard', supportedModes: ['text-to-speech'],
    capabilities: { voices: ['cherry', 'ethan'], defaultVoice: 'cherry' },
    available: true,
  };
  configureProduction(canvas, { characters: draft.characters, shots: draft.shots, scenes: draft.scenes }, {
    imageModel: wf.imageModel!, videoModel: wf.videoModel!, audioModel: qwenTts.id, audioSyncMode: 'tts', burnSubtitles: true,
  });
  assert.equal(tts.data.providerId, 'aiapbot');
  assert.equal(tts.data.voiceId, undefined);
  assert.equal(tts.data.speakerVoice, undefined);
  assert.equal(tts.data.voiceSource, undefined);
  const qwenState = speechVoiceState(qwenTts, tts.data);
  assert.equal(qwenState.blocked, false);
  assert.equal(qwenState.voice, 'cherry');

  // 3) Switch native -> tts recreates audio node with providerId: 'aiapbot'
  configureProduction(canvas, { characters: draft.characters, shots: draft.shots, scenes: draft.scenes }, {
    imageModel: wf.imageModel!, videoModel: wf.videoModel!, audioModel: qwenTts.id, audioSyncMode: 'native', burnSubtitles: true,
  });
  assert.equal(canvas.nodes.some((n) => n.id === 'adapt-shot-1-tts'), false);
  configureProduction(canvas, { characters: draft.characters, shots: draft.shots, scenes: draft.scenes }, {
    imageModel: wf.imageModel!, videoModel: wf.videoModel!, audioModel: AIAPBOT_DEFAULT_AUDIO_MODEL, audioSyncMode: 'tts', burnSubtitles: true,
  });
  const recreated = canvas.nodes.find((n) => n.id === 'adapt-shot-1-tts')!;
  assert.equal(recreated.data.model, AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(recreated.data.providerId, 'aiapbot');
});

test('P1-4: t2v-only video skip, secondary VISION fallback, and OpenDesign account-error guard', async (t) => {
  const catalogRows = [
    { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
    { id: 'lf/vision-a', output_modality: 'text', input_modality: 'text,image' },
    { id: 'lf/vision-b', output_modality: 'text', input_modality: 'text,image' },
    { id: 'lf/text-only-video', output_modality: 'video', input_modality: 'text' },
    { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
  ];
  const { providers, remake } = await setupRemakeAiapbot(t, catalogRows, () =>
    Response.json({ choices: [{ message: { content: '{}' } }] }),
  );

  // 1) RemakeService.capabilities() skips t2v-only Aiapbot video model and selects i2v-capable model
  const caps = await remake.capabilities();
  assert.equal(caps.videoModel, 'lf/minimax-h3');

  // 2) resolveAdaptLlmCandidates keeps secondary VISION model for image_url payloads instead of dropping to text-only
  const visionCandidates = await resolveAdaptLlmCandidates(providers, ['deepseek-v4.1-flash-1214'], [{
    role: 'user',
    content: [
      { type: 'text', text: 'inspect frame' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
    ],
  }]);
  assert.deepEqual(visionCandidates, ['lf/vision-a', 'lf/vision-b']);

  // 3) When OpenDesign is enabled and account probe returns an error, stay on OpenDesign (never divert to Aiapbot)
  await providers.upsertProvider({ id: 'opendesign-account', enabled: true });
  t.mock.method(providers, 'getAccountStatus', async () => ({
    signedIn: false,
    configured: true,
    error: 'network timeout',
    account: null,
  }) as unknown as Awaited<ReturnType<ProviderService['getAccountStatus']>>);
  const odCandidates = await resolveAdaptLlmCandidates(providers, ['deepseek-v4.1-flash-1214'], [
    { role: 'user', content: 'analyze script' },
  ]);
  assert.deepEqual(odCandidates, ['deepseek-v4.1-flash-1214']);
});

test('staged Aiapbot draft defaults audioSyncMode to native in buildWorkflow instead of failing SCENE_DURATION', async (t) => {
  const catalogRows = [
    { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
    { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' },
    { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
    { id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text' },
  ];
  const { store, adapt } = await setupRemakeAiapbot(t, catalogRows, () =>
    Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            sourceTitle: '实拍测试', logline: '双人对白',
            viralFormula: { openingHook: '钩子', coreConflict: '冲突', turningPoint: '转折', pacingNote: '快' },
            characters: [{ id: 'c1', name: '林深', archetype: '主角', traits: ['冷静'], motivation: '破案', appearance: '黑风衣' }],
            relationships: [],
            beats: [{ index: 1, stage: 'hook', summary: '开场', camera: '近景', emotion: '紧张', keyLine: '开始' }],
            suggestions: [{ id: 'sug_1', title: '改编版', genreTag: '悬疑', hookPitch: '强钩子', characterShifts: [], keptStructure: '三幕', visualStyle: '实拍', recommendedKind: 'short-drama' }],
          }),
        },
        finish_reason: 'stop',
      }],
    }),
  );
  const { analysis } = await adapt.analyzeReference({ storyText: '雨夜悬疑故事', title: '实拍测试' });
  const wf = await adapt.buildWorkflow({
    analysisId: analysis.id,
    draft: {
      analysisId: analysis.id, adaptedTitle: '雨夜对白', logline: '接电话', genreTag: '悬疑', visualStyle: '电影级短剧',
      recommendedKind: 'short-drama', recommendedVideoModel: 'lf/minimax-h3', aspectRatio: '9:16', modelUsed: AIAPBOT_DEFAULT_TEXT_MODEL,
      characters: [{ id: 'c1', name: '林深', role: '主角', description: '侦探', visualPrompt: '黑风衣侦探', voiceStyle: '沉稳女声' }],
      scenes: [{ id: 'sc1', name: '天台', description: '雨夜天台', visualPrompt: '雨夜天台' }],
      shots: [{ index: 1, title: '接电话', sceneId: 'sc1', characterIds: ['c1'], camera: '近景', visualPrompt: '雨夜天台', motionPrompt: '接起电话', dialogue: '林深：喂，你是谁？', durationSec: 5, lines: [{ speakerName: '林深', text: '喂，你是谁？', startSec: 0.5, endSec: 2.5 }] }],
    },
  });
  const canvas = await store.getCanvas(wf.projectId, wf.canvasId);
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-vid')?.data.providerId, 'aiapbot');
  assert.equal(canvas.nodes.find((n) => n.id === 'adapt-shot-1-tts'), undefined);
});
