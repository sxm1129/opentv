import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import type { ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { enByokErrors, zhByokErrors } from '../web/src/i18n/byok-errors.ts';
import { enMaasCopy, zhMaasCopy } from '../web/src/i18n/maas.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { selectUsageProjects } from '../web/src/utils/usageProjectList.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

function setDocumentRuntimeConfig(maasOnly: boolean) {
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
            schemaVersion: 1,
            channel: 'stable',
            fetchedAt: '2026-01-01T00:00:00.000Z',
            source: 'fallback',
            verified: false,
            featureFlags: {
              pricingPageEnabled: !maasOnly,
              communityContentReady: false,
              hostedSkillsCatalogEnabled: false,
              maasOnly,
            },
            notices: [],
          }),
        },
        setAttribute: () => {},
        style: {},
      },
    },
  });
  return () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  };
}

test('Batch 5: maas.ts & byok-errors.ts purge engineering jargon and unify Settings → Model Providers', () => {
  const allStrings = [
    ...Object.values(enMaasCopy),
    ...Object.values(zhMaasCopy),
    ...Object.values(enByokErrors),
    ...Object.values(zhByokErrors),
  ].filter((v): v is string => typeof v === 'string');

  for (const text of allStrings) {
    assert.doesNotMatch(text, /当前上线版|MaaS-only|回环地址|设置\s*→\s*模型服务/, `unexpected jargon in "${text}"`);
  }

  // A-1 UX: actionable video upscale public URL guidance in ZH and EN instead of generic failure.
  const rawUpscaleErr = 'lf/volcengine-enhance-video-standard upscale requires a public http:// or https:// video_url (local files and base64 data URLs are not supported).';
  const zhUpscale = formatUserError(rawUpscaleErr, 'zh-CN');
  assert.match(zhUpscale, /视频超分.*http\(s\):\/\//);
  assert.doesNotMatch(zhUpscale, /请求失败/);
  const enUpscale = formatUserError(rawUpscaleErr, 'en-US');
  assert.match(enUpscale, /public http\(s\):\/\/ video URL/i);

  // Unified Chinese settings label for auth errors.
  const zhAuth = formatUserError('Aiapbot HTTP 401 unauthorized', 'zh-CN');
  assert.match(zhAuth, /设置 → 模型供应商/);
  assert.doesNotMatch(zhAuth, /模型服务/);
});

test('Batch 5 (C-P1-3): nodeModelAvailability returns localized MaaS reason and Aiapbot suggestedModel', () => {
  const providers: ProviderConfig[] = [
    { id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL },
  ];
  const models: ModelDescriptor[] = [
    {
      id: 'opendesign:happywan',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'video',
      name: 'OpenDesign HappyWan',
      displayName: 'OpenDesign HappyWan',
      categories: ['video'],
      costTier: 'standard',
      available: true,
      supportedModes: ['image-to-video'],
    },
    {
      id: 'lf/minimax-h3',
      providerId: 'aiapbot',
      providerKind: 'aiapbot',
      modality: 'video',
      name: 'MiniMax H3',
      displayName: 'MiniMax H3',
      categories: ['video'],
      costTier: 'standard',
      available: true,
      supportedModes: ['image-to-video'],
    },
  ];
  const node = {
    id: 'v-legacy',
    type: 'video' as const,
    position: { x: 0, y: 0 },
    data: {
      label: 'Legacy Video',
      nodeType: 'video' as const,
      status: 'idle' as const,
      mode: 'image-to-video',
      model: 'opendesign:happywan',
      providerId: 'opendesign-account',
    },
  };

  const zhAvail = evaluateCanvasNodeAvailability({
    node, models, providers, accountStatus: null, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: true, maasOnly: true,
  });
  assert.equal(zhAvail.ready, false);
  assert.equal(zhAvail.reason, zhMaasCopy.externalCloudBlocked);
  assert.equal(zhAvail.suggestedModel?.id, 'lf/minimax-h3');

  const enAvail = evaluateCanvasNodeAvailability({
    node, models, providers, accountStatus: null, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false, maasOnly: true,
  });
  assert.equal(enAvail.ready, false);
  assert.equal(enAvail.reason, enMaasCopy.externalCloudBlocked);
  assert.equal(enAvail.suggestedModel?.id, 'lf/minimax-h3');

  // R2 guard: incompatible mode (lipsync) or MaaS-unsupported mode (video-extend) must NOT suggest an incompatible model.
  const lipsyncAvail = evaluateCanvasNodeAvailability({
    node: { ...node, data: { ...node.data, mode: 'lipsync' } },
    models, providers, accountStatus: null, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false, maasOnly: true,
  });
  assert.equal(lipsyncAvail.ready, false);
  assert.equal(lipsyncAvail.suggestedModel, undefined);

  const extendAvail = evaluateCanvasNodeAvailability({
    node: { ...node, data: { ...node.data, mode: 'video-extend' } },
    models, providers, accountStatus: null, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false, maasOnly: true,
  });
  assert.equal(extendAvail.ready, false);
  assert.equal(extendAvail.suggestedModel, undefined);
});

test('Batch 5 (C-UX-3): selectUsageProjects ranks and filters by generation runs when byRuns=true', () => {
  const rows = [
    { projectId: 'p1', projectName: 'Zero Runs', costUsd: 0, generations: 0 },
    { projectId: 'p2', projectName: 'Low Runs', costUsd: 0, generations: 2 },
    { projectId: 'p3', projectName: 'Top Runs', costUsd: 0, generations: 9 },
  ];
  const res = selectUsageProjects(rows, { hideZero: true, byRuns: true });
  assert.deepEqual(res.rows.map((r) => r.projectId), ['p3', 'p2']);
  assert.equal(res.maxGenerations, 9);
  assert.equal(res.onlyZeroCost, false);
  const zeroOnly = selectUsageProjects([rows[0]!], { hideZero: true, byRuns: true });
  assert.equal(zeroOnly.onlyZeroCost, true);
});

test('Batch 5 (C-UX-3 & Onboarding): UsageView, HomeShell, SettingsNavRail, and ProviderSetupModal render clean MaaS UX', async (t) => {
  const restoreDoc = setDocumentRuntimeConfig(true);
  t.after(restoreDoc);

  const vite = await createTestViteModuleLoader(t);
  const req = createRequire(import.meta.url);
  const { MemoryRouter } = req(path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'));
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = initializeStore({
    get(key: string) {
      if (key === 'locale' || key === 'opentv.locale') return 'zh-CN';
      if (key === 'theme') return 'dark';
      return null;
    },
    set() {},
  });
  t.after(() => mounted.dispose());
  // React 19 SSR useSyncExternalStore reads getServerSnapshot (= getInitialState); read live getSnapshot so state updates render in SSR.
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot());

  const { UsageView } = await vite.ssrLoadModule('/src/components/home/UsageView.tsx');
  const { HomeShell } = await vite.ssrLoadModule('/src/components/home/HomeShell.tsx');
  const { SettingsNavRail } = await vite.ssrLoadModule('/src/components/settings/SettingsNavRail.tsx');
  const { ProviderSetupModal } = await vite.ssrLoadModule('/src/components/modals/ProviderSetupModal.tsx');

  useAppStore.setState({
    locale: 'zh-CN',
    providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: false, baseUrl: AIAPBOT_BASE_URL }],
    usageAnalytics: {
      totalCostUsd: 0,
      totalGenerations: 7,
      estimatedSeedanceBaselineUsd: 0,
      totalSavingsUsd: 0,
      savingsPercent: 0,
      byProject: [
        { projectId: 'p1', projectName: 'Cyber Short', costUsd: 0, generations: 5 },
        { projectId: 'p2', projectName: 'Trailer Cut', costUsd: 0, generations: 2 },
      ],
      byModality: {
        image: { count: 4, costUsd: 0 },
        video: { count: 3, costUsd: 0 },
      },
      byModel: [
        { modelId: 'lf/minimax-h3', count: 3, costUsd: 0 },
        { modelId: 'lf/minimax-h3-image-pro', count: 4, costUsd: 0 },
      ],
    },
  });

  // 1) UsageView in maasOnly shows local runs + Aiapbot Portal card and hides USD / Savings Pass.
  const usageHtml = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/usage'] }, React.createElement(UsageView, {})),
  );
  assert.match(usageHtml, /data-testid="usage-maas-kpi-strip"/);
  assert.match(usageHtml, /data-testid="usage-maas-total-runs"[^>]*>7</);
  assert.match(usageHtml, /data-testid="usage-maas-portal-card"/);
  assert.match(usageHtml, /data-testid="aiapbot-portal-link"/);
  assert.match(usageHtml, /data-testid="usage-maas-configure-key-btn"/);
  assert.match(usageHtml, /按模态统计/);
  assert.match(usageHtml, /按项目统计/);
  assert.match(usageHtml, /按模型统计/);
  assert.doesNotMatch(usageHtml, /预估成本|usage-local-spend|otv-savings-pass|\$0\.0000|开源本地版|Local Studio/);

  // 2) SettingsNavRail uses MaaS labels in maasOnly.
  const navHtml = renderToStaticMarkup(
    React.createElement(SettingsNavRail, {
      windowsUpdates: false,
      section: 'usage',
      onSelectSection: () => {},
      onClose: () => {},
    }),
  );
  assert.match(navHtml, /Aiapbot 平台/);
  assert.match(navHtml, /用量统计/);
  assert.doesNotMatch(navHtml, /订阅与用量/);

  // 3) HomeShell shows API key readiness status instead of generic SidebarUsage.
  const shellMissingHtml = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(HomeShell, {})),
  );
  assert.match(shellMissingHtml, /data-testid="sidebar-maas-status"[^>]*data-ready="false"/);
  assert.match(shellMissingHtml, /待配置 API Key/);
  assert.doesNotMatch(shellMissingHtml, /data-testid="account-usage"/);

  // 4) ProviderSetupModal in maasOnly shows inline key form + Local H3 shortcut on video nodes.
  const setupHtml = renderToStaticMarkup(
    React.createElement(ProviderSetupModal, {
      pendingAction: { kind: 'run-node', projectId: 'p1', canvasId: 'c1', nodeId: 'n1', nodeType: 'video', nodeTitle: 'Shot 1' },
    }),
  );
  assert.match(setupHtml, /data-testid="provider-setup-inline-key-form"/);
  assert.match(setupHtml, /data-testid="provider-setup-aiapbot-key-input"/);
  assert.match(setupHtml, /data-testid="provider-setup-save-key-btn"/);
  assert.match(setupHtml, /data-testid="provider-setup-local-h3-btn"/);
  assert.doesNotMatch(setupHtml, /provider-setup-opendesign-card|自带 API Key（BYOK）/);

  // 5) Once Aiapbot key is configured, HomeShell reports ready and ProviderSetupModal enters ready state (unless forceSetup).
  useAppStore.setState({
    providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL }],
  });
  const shellReadyHtml = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(HomeShell, {})),
  );
  assert.match(shellReadyHtml, /data-testid="sidebar-maas-status"[^>]*data-ready="true"/);
  assert.match(shellReadyHtml, /Aiapbot 已就绪/);

  const setupReadyHtml = renderToStaticMarkup(
    React.createElement(ProviderSetupModal, {
      pendingAction: { kind: 'run-node', projectId: 'p1', canvasId: 'c1', nodeId: 'n1', nodeType: 'video', providerName: 'Aiapbot' },
    }),
  );
  assert.match(setupReadyHtml, /data-testid="provider-setup-ready"/);
  assert.match(setupReadyHtml, /data-testid="provider-setup-continue-btn"/);
  assert.doesNotMatch(setupReadyHtml, /请配置Aiapbot API Key/);

  const setupForceHtml = renderToStaticMarkup(
    React.createElement(ProviderSetupModal, {
      pendingAction: { kind: 'run-node', projectId: 'p1', canvasId: 'c1', nodeId: 'n1', nodeType: 'video', forceSetup: true },
    }),
  );
  assert.match(setupForceHtml, /data-testid="provider-setup-inline-key-form"/);
});
