import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import { aiapbotModeLocked } from '../web/src/components/canvas/aiapbot-mode.ts';
import type { ModelDescriptor } from '../shared/types.ts';

function model(overrides: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    id: 'lf/minimax-h3',
    name: 'MiniMax H3',
    displayName: 'MiniMax H3',
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    modality: 'video',
    categories: ['VIDEO'],
    costTier: 'standard',
    supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'],
    available: true,
    ...overrides,
  };
}

test('A-3 / C-P0-1: aiapbotModeLocked allows cross-model mode switching and unlocks Video Upscale exit while blocking video-extend', () => {
  const h3 = model({ id: 'lf/minimax-h3', supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'] });
  const happywan = model({ id: 'lf/happywan', supportedModes: ['text-to-video', 'image-to-video', 'reference-to-video', 'video-to-video', 'lipsync'] });
  const vUpscale = model({ id: 'lf/volcengine-enhance-video-standard', supportedModes: ['upscale'] });
  const tts = model({ id: 'lf/cosyvoice-v3.5-flash', modality: 'audio', supportedModes: ['text-to-speech'] });
  const seedAudio = model({ id: 'lf/doubao-seed-audio-1.5', modality: 'audio', supportedModes: ['text-to-music', 'text-to-sfx'] });
  const catalog = [h3, happywan, vUpscale, tts, seedAudio];

  // Cross-model switch from H3 to HappyWan / Upscale modes is unlocked
  assert.equal(aiapbotModeLocked(h3, 'video', 'reference-to-video', true, catalog), false);
  assert.equal(aiapbotModeLocked(h3, 'video', 'lipsync', true, catalog), false);
  assert.equal(aiapbotModeLocked(h3, 'video', 'upscale', true, catalog), false);
  // Exiting Video Upscale back to text-to-video is unlocked (no UI deadlock!)
  assert.equal(aiapbotModeLocked(vUpscale, 'video', 'text-to-video', true, catalog), false);
  // MaaS-unsupported video-extend remains locked
  assert.equal(aiapbotModeLocked(happywan, 'video', 'video-extend', true, catalog), true);
  // Audio TTS -> BGM / SFX cross-model switch is unlocked
  assert.equal(aiapbotModeLocked(tts, 'audio', 'text-to-music', true, catalog), false);
  assert.equal(aiapbotModeLocked(tts, 'audio', 'text-to-sfx', true, catalog), false);
  // Non-Aiapbot multi-provider nodes and maasOnly with only local-video ready must never be locked
  const odHappywan = model({ id: 'opendesign:happywan', providerId: 'opendesign-account', providerKind: 'opendesign-account', supportedModes: ['text-to-video', 'image-to-video'] });
  assert.equal(aiapbotModeLocked(odHappywan, 'video', 'upscale', false, [odHappywan]), false);
  const localH3 = model({ id: 'local/minimax-h3', providerId: 'local-h3', providerKind: 'local-video', supportedModes: ['text-to-video', 'image-to-video'] });
  assert.equal(aiapbotModeLocked(h3, 'video', 'lipsync', true, [localH3]), false);
});

test('C-P0-2 / C-P1-1 / D-9: DockModelPickerContent and AgentFeedback respect maasOnly and lock modality tabs', async (t) => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: {
        dataset: {
          runtimeConfig: JSON.stringify({
            version: 1,
            notices: [],
            featureFlags: { maasOnly: true, pricingPageEnabled: false, communityContentReady: false, hostedSkillsCatalogEnabled: true },
          }),
        },
        setAttribute: () => {},
        style: {},
      },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  });
  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = initializeStore({ get: (k: string) => (k === 'locale' ? 'zh-CN' : k === 'theme' ? 'dark' : null), set() {} });
  t.after(() => mounted.dispose());
  useAppStore.setState((s: any) => ({
    runtimeConfig: { ...s.runtimeConfig, featureFlags: { ...s.runtimeConfig.featureFlags, maasOnly: true, pricingPageEnabled: false } },
  }));
  const { DockModelPickerContent } = await vite.ssrLoadModule(
    '/src/components/canvas/DockModelPickerContent.tsx',
  );
  const html = renderToStaticMarkup(
    React.createElement(DockModelPickerContent, {
      isZh: true,
      modelTab: 'image',
      lockedModality: 'image',
      onModelTabChange: () => {},
      modelSearch: '',
      onModelSearchChange: () => {},
      filteredModels: [],
      canLogin: false,
      maasOnly: true,
      locale: 'zh-CN',
      onOpenProviders: () => {},
      providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: false }],
      accountStatus: { mode: 'byok', signedIn: false, connectorInstalled: false, checkedAt: new Date().toISOString() },
      pricing: false,
      upgradeEntryId: 'e1',
      onUpgradeEntryIdRotated: () => {},
      onSignIn: () => {},
      onOpenLocalH3Settings: () => {},
      onSelectModel: () => {},
    }),
  );
  assert.doesNotMatch(html, /model-picker-signin-banner|登录 OpenDesign/);
  assert.match(html, /model-picker-maas-banner/);
  assert.match(html, /配置 Aiapbot 密钥/);
  assert.equal((html.match(/otv-seg-tab/g) ?? []).length, 2);

  const { AgentErrorNotice } = await vite.ssrLoadModule(
    '/src/components/agent/AgentFeedback.tsx',
  );
  const authHtml = renderToStaticMarkup(
    React.createElement(AgentErrorNotice, { error: { code: 'not_signed_in', message: 'auth' } }),
  );
  assert.match(authHtml, /配置 Aiapbot 密钥/);
  assert.doesNotMatch(authHtml, /OpenDesign/);

  const billingHtml = renderToStaticMarkup(
    React.createElement(AgentErrorNotice, { error: { code: 'insufficient_balance', message: '402' } }),
  );
  assert.match(billingHtml, /maas\.aiapbot\.com/);
  assert.doesNotMatch(billingHtml, /open-design\.ai/);
});

test('D-1 / D-4 / D-8 / D-9 / D-3: AgentPanel hooks order, FilePreviewModal dialog, and VoiceCompanion drawer selector', async () => {
  const [agentSrc, previewSrc, voiceSrc, voiceCss, dockSrc, frameSrc] = await Promise.all([
    readFile('web/src/components/agent/AgentPanel.tsx', 'utf8'),
    readFile('web/src/components/agent/FilePreviewModal.tsx', 'utf8'),
    readFile('web/src/components/voice/VoiceCompanion.tsx', 'utf8'),
    readFile('web/src/components/voice/voice-companion.css', 'utf8'),
    readFile('web/src/components/canvas/NodeParamDock.tsx', 'utf8'),
    readFile('web/src/components/canvas/nodes/NodeFrame.tsx', 'utf8'),
  ]);
  const hookIdx = agentSrc.indexOf('const starterPrompts = useMemo(');
  const earlyReturnIdx = agentSrc.indexOf('if (!activeProjectId) return null;');
  assert.ok(hookIdx > 0 && earlyReturnIdx > hookIdx, 'starterPrompts useMemo must precede early return');
  assert.match(previewSrc, /<ModalDialog/);
  assert.doesNotMatch(voiceSrc, /\.otv-sk-popover/);
  assert.doesNotMatch(voiceCss, /\.otv-sk-popover/);
  assert.match(voiceSrc, /\.otv-sk-drawer/);
  assert.doesNotMatch(dockSrc, /value="text-to-music"[^>]*disabled=\{maasOnly\}/);
  assert.doesNotMatch(dockSrc, /value="text-to-sfx"[^>]*disabled=\{maasOnly\}/);
  assert.match(frameSrc, /isByokError \|\|\s*isBillingOpen/);
});
