import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import { canConnectPorts } from '../shared/canvas-ports.ts';
import type { CloudSession } from '../web/src/api/cloud.ts';

function withCloudDom(enabled: boolean, fn: () => Promise<void> | void) {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  return (async () => {
    try {
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          dataset: enabled ? { opentvCloud: '1' } : {},
          setAttribute() {},
          style: {},
        },
      };
      (globalThis as { window?: unknown }).window = {
        location: { pathname: '/', search: '', assign() {} },
        matchMedia: () => ({ matches: false }),
      };
      await fn();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
    }
  })();
}

function makeMemoryPrefs(locale = 'en-US') {
  const map = new Map<string, string>([['locale', locale]]);
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function makeCloudSession(
  role: 'owner' | 'admin' | 'editor' | 'viewer',
  extra: Partial<Extract<CloudSession, { cloudMode: true }>> = {},
): Extract<CloudSession, { cloudMode: true }> {
  return {
    cloudMode: true,
    user: { id: 'u1', email: 'u@example.com', displayName: 'User', role },
    workspace: { id: 'ws1', name: 'Workspace', kind: 'team' },
    csrfToken: 'csrf-token',
    capabilities: { remake: true, interactive: true, director3d: false },
    quota: { balanceMicro: '1000000', reservedMicro: '0', dailyRemainingMicro: '1000000', currency: 'CNY' },
    ...extra,
  };
}

test('cloudCapabilities distinguishes desktop, owner/admin/editor/viewer, and agent capability', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const caps = await vite.ssrLoadModule('/src/utils/cloudCapabilities.ts');

  await withCloudDom(false, () => {
    assert.equal(caps.isCloudViewer(makeCloudSession('viewer')), false);
    assert.equal(caps.isCloudAgentDisabled(makeCloudSession('owner')), false);
    assert.equal(caps.isCloudAgentEnabled(makeCloudSession('owner')), true);
  });

  await withCloudDom(true, () => {
    assert.equal(caps.isCloudViewer(makeCloudSession('owner')), false);
    assert.equal(caps.isCloudViewer(makeCloudSession('admin')), false);
    assert.equal(caps.isCloudViewer(makeCloudSession('editor')), false);
    assert.equal(caps.isCloudViewer(makeCloudSession('viewer')), true);
    assert.equal(caps.isCloudViewer({ cloudMode: false }), false);
    assert.equal(caps.isCloudViewer(null), false);

    assert.equal(caps.isCloudAgentDisabled(makeCloudSession('owner')), true);
    assert.equal(
      caps.isCloudAgentDisabled(
        makeCloudSession('owner', {
          capabilities: { remake: true, interactive: true, director3d: false, agent: true } as Extract<
            CloudSession,
            { cloudMode: true }
          >['capabilities'],
        }),
      ),
      false,
    );
    assert.equal(caps.safeCloudSupportUrl('https://support.example.com/help'), 'https://support.example.com/help');
    assert.equal(caps.safeCloudSupportUrl('javascript:alert(1)'), undefined);
  });
});

test('UsagePage renders cloud workspace shell and safe supportUrl in Cloud mode, UsageView locally', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { UsagePage } = await vite.ssrLoadModule('/src/pages/UsagePage.tsx');
  const { UsageView } = await vite.ssrLoadModule('/src/components/home/UsageView.tsx');
  const { initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useCloudSession.getState().setSession(makeCloudSession('owner', { supportUrl: 'https://pay.example.com/topup' }));
      const cloudHtml = renderToStaticMarkup(React.createElement(UsagePage));
      assert.match(cloudHtml, /data-testid="usage-cloud-page"/);
      assert.doesNotMatch(cloudHtml, /usage-view/);
      useCloudSession.getState().clearSession();

      const usageSource = readFileSync('web/src/pages/UsagePage.tsx', 'utf8');
      assert.match(usageSource, /safeCloudSupportUrl\(useCloudSession/);
      assert.match(usageSource, /data-testid="usage-cloud-support-cta"/);
      assert.match(usageSource, /rel="noopener noreferrer"/);
      assert.match(usageSource, /t\.cloud\.supportTopUpCta/);
      assert.match(usageSource, /const CloudWorkspaceSection = lazy\(\(\) => import\('\.\.\/components\/settings\/CloudWorkspaceSection'\)\)/);
    } finally {
      mount.dispose();
    }
  });

  await withCloudDom(false, () => {
    const localEl = UsagePage();
    assert.equal(localEl.type, UsageView);
  });
});

test('NodeFrame cloud error CTA strips OpenDesign/Aiapbot links and opens usage settings', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { NodeFrame } = await vite.ssrLoadModule('/src/components/canvas/nodes/NodeFrame.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');

  const errorCodes = [
    'insufficient_balance',
    'tier_limit_exceeded',
    'auth_expired',
    'byok_insufficient_balance',
    'provider_billing_open',
  ] as const;

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US' });
      for (const errorCode of errorCodes) {
        const html = renderToStaticMarkup(
          React.createElement(
            ReactFlowProvider,
            null,
            React.createElement(
              NodeFrame,
              {
                id: `n-${errorCode}`,
                nodeType: 'video',
                data: {
                  label: 'Shot 1',
                  nodeType: 'video',
                  status: 'error',
                  errorCode,
                  errorMessage: 'quota exceeded',
                  providerId: 'aiapbot',
                  model: 'lf/test-model',
                },
              },
              React.createElement('div', null, 'body'),
            ),
          ),
        );
        assert.match(html, /data-testid="node-error-cloud-quota-btn"/);
        assert.ok(html.includes(en.cloud.quotaCta));
        if (errorCode === 'auth_expired') {
          assert.ok(html.includes(en.cloud.authExpiredSummary));
          assert.notEqual(en.cloud.authExpiredSummary, en.cloud.quotaCta);
        }
        assert.doesNotMatch(html, /open-design\.ai/i);
        assert.doesNotMatch(html, /maas\.aiapbot\.com/i);
        assert.doesNotMatch(html, /Configure Key/);
        assert.doesNotMatch(html, /Upgrade to Plus/);
        assert.doesNotMatch(html, /Sign in again/);
      }
    } finally {
      mount.dispose();
    }
  });

  const nodeFrameSource = readFileSync('web/src/components/canvas/nodes/NodeFrame.tsx', 'utf8');
  assert.match(nodeFrameSource, /openModal\('settings', 'usage'\)/);
});

test('CloudWorkspacePill targets usage settings, and USD cost badges hide in Cloud mode', async () => {
  const pillSource = readFileSync('web/src/components/chrome/CloudWorkspacePill.tsx', 'utf8');
  assert.match(pillSource, /data-testid="cloud-settings-btn"[\s\S]*?openModal\('settings', 'usage'\)/);
  assert.doesNotMatch(pillSource, /openModal\('settings', 'providers'\)/);

  const projectsSource = readFileSync('web/src/components/home/ProjectsView.tsx', 'utf8');
  assert.match(projectsSource, /!isCloudDomMarker\(\) && p\.totalCostUsd > 0/);

  const dockSource = readFileSync('web/src/components/canvas/DockSpecControls.tsx', 'utf8');
  const costMatches = dockSource.match(/!isCloudDomMarker\(\) && cost != null && cost > 0/g) ?? [];
  assert.equal(costMatches.length, 2);
});

test('i18n cloud dictionaries match and all modified web views import cleanly', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');
  const { zh } = await vite.ssrLoadModule('/src/i18n/zh.ts');

  assert.deepEqual(Object.keys(en.cloud).sort(), Object.keys(zh.cloud).sort());
  for (const [k, v] of Object.entries(en.cloud)) {
    assert.equal(typeof v, 'string');
    assert.doesNotMatch(String(v), /[\u4e00-\u9fff]/, `Unexpected CJK in en.cloud.${k}`);
  }

  const modules = [
    '/src/components/home/HomeView.tsx',
    '/src/components/home/FeaturedTemplateWall.tsx',
    '/src/components/home/SkillsView.tsx',
    '/src/components/home/ProjectsView.tsx',
    '/src/components/chrome/CanvasSubBar.tsx',
    '/src/components/chrome/CloudWorkspacePill.tsx',
    '/src/components/canvas/CanvasWorkspace.tsx',
    '/src/components/canvas/DockSpecControls.tsx',
  ];
  for (const mod of modules) {
    const loaded = await vite.ssrLoadModule(mod);
    assert.ok(loaded && typeof loaded === 'object', `Failed to load ${mod}`);
  }
});

test('NodeFrame keeps local error CTA unchanged and DockSpecControls hides USD cost in Cloud mode', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { NodeFrame } = await vite.ssrLoadModule('/src/components/canvas/nodes/NodeFrame.tsx');
  const { VideoSpecPopoverContent, ImageSpecPopoverContent } = await vite.ssrLoadModule(
    '/src/components/canvas/DockSpecControls.tsx',
  );
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');

  await withCloudDom(false, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US' });
      const localNodeHtml = renderToStaticMarkup(
        React.createElement(
          ReactFlowProvider,
          null,
          React.createElement(
            NodeFrame,
            {
              id: 'n-local',
              nodeType: 'video',
              data: { label: 'Shot 1', nodeType: 'video', status: 'error', errorCode: 'insufficient_balance' },
            },
            React.createElement('div', null, 'body'),
          ),
        ),
      );
      assert.doesNotMatch(localNodeHtml, /node-error-cloud-quota-btn/);
      assert.match(localNodeHtml, /Configure Key/);
    } finally {
      mount.dispose();
    }
  });

  const videoNode = { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { label: 'v', nodeType: 'video', status: 'idle' } };
  const imageNode = { id: 'i1', type: 'image', position: { x: 0, y: 0 }, data: { label: 'i', nodeType: 'image', status: 'idle' } };
  const noop = () => {};
  const sharedSpecProps = {
    effectiveModel: undefined,
    aspectLock: null,
    isZh: false,
    takes: [],
    currentTake: 0,
    isRunning: false,
    allowedAspectRatios: ['16:9', '9:16'],
    allowedResolutions: ['720p', '1080p'],
    invalidUpscale: false,
    cost: 0.1234,
    onSelectTake: noop,
    onSelectAspectRatio: noop,
    onUpdateNode: noop,
  };

  await withCloudDom(false, () => {
    const vLocal = renderToStaticMarkup(
      React.createElement(VideoSpecPopoverContent, {
        ...sharedSpecProps,
        node: videoNode,
        allowedDurations: [5, 10],
      }),
    );
    assert.match(vLocal, /\$0\.1234/);
    const iLocal = renderToStaticMarkup(
      React.createElement(ImageSpecPopoverContent, {
        ...sharedSpecProps,
        node: imageNode,
        cost: 0.0567,
      }),
    );
    assert.match(iLocal, /\$0\.0567/);
  });

  await withCloudDom(true, () => {
    const vCloud = renderToStaticMarkup(
      React.createElement(VideoSpecPopoverContent, {
        ...sharedSpecProps,
        node: videoNode,
        allowedDurations: [5, 10],
      }),
    );
    assert.doesNotMatch(vCloud, /\$0\.1234/);
    assert.doesNotMatch(vCloud, /¥0\.1234/);
    const iCloud = renderToStaticMarkup(
      React.createElement(ImageSpecPopoverContent, {
        ...sharedSpecProps,
        node: imageNode,
        cost: 0.0567,
      }),
    );
    assert.doesNotMatch(iCloud, /\$0\.0567/);
    assert.doesNotMatch(iCloud, /¥0\.0567/);
  });
});

test('Cloud starter DAG creation builds valid Text->Director->Image->Video->Editor graph without /agent', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');

  const fetchedUrls: string[] = [];
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  await withCloudDom(true, async () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useCloudSession.getState().setSession(makeCloudSession('owner'));
      const now = new Date().toISOString();
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetchedUrls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/projects') && init?.method === 'POST' && !url.includes('/canvases')) {
          return new Response(
            JSON.stringify({
              project: {
                id: 'p-starter',
                name: 'Starter',
                kind: 'short-drama',
                aspectRatio: '9:16',
                rootDir: '',
                createdAt: now,
                updatedAt: now,
                activeCanvasId: 'c-1',
                canvases: [{ id: 'c-1', name: 'Canvas 1', nodeCount: 0, updatedAt: now }],
                totalCostUsd: 0,
              },
              canvas: {
                id: 'c-1',
                projectId: 'p-starter',
                name: 'Canvas 1',
                nodes: [],
                edges: [],
                updatedAt: now,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/canvases/') && init?.method === 'PUT' && typeof init.body === 'string') {
          const parsed = JSON.parse(init.body);
          return new Response(JSON.stringify({ ...parsed, updatedAt: now }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true, updatedAt: now }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      await useAppStore.getState().createProject({
        name: 'Starter',
        kind: 'short-drama',
        aspectRatio: '9:16',
        starterDagPrompt: 'Rainy rooftop chase',
        launchAgent: false,
      });

      const canvas = useAppStore.getState().canvases['p-starter:c-1'];
      assert.ok(canvas, 'expected starter canvas to be populated');
      assert.deepEqual(
        canvas.nodes.map((n: { type: string }) => n.type),
        ['text', 'director', 'image', 'video', 'editor'],
      );
      assert.equal(canvas.nodes[0].data.prompt, 'Rainy rooftop chase');
      assert.equal(canvas.nodes[0].data.outputText, 'Rainy rooftop chase');
      assert.equal(canvas.nodes[1].data.prompt, 'Rainy rooftop chase');
      assert.equal(canvas.edges.length, 4);
      for (const edge of canvas.edges) {
        const src = canvas.nodes.find((n: { id: string }) => n.id === edge.source)!;
        const tgt = canvas.nodes.find((n: { id: string }) => n.id === edge.target)!;
        assert.equal(
          canConnectPorts(src.type, edge.sourceHandle, tgt.type, edge.targetHandle, tgt.data.mode).valid,
          true,
        );
      }
      assert.equal(
        fetchedUrls.some((u) => u.includes('/agent')),
        false,
        `Unexpected /agent call: ${fetchedUrls.join(', ')}`,
      );
    } finally {
      mount.dispose();
    }
  });
});

test('R1 guards: NodeActions, CanvasBottomBar, TemplateDetailModal, CanvasSubBar, HomeView, and openCanvas', () => {
  const nodeActionsSrc = readFileSync('web/src/components/canvas/nodes/NodeActions.tsx', 'utf8');
  assert.match(nodeActionsSrc, /useIsCloudViewer/);
  assert.match(nodeActionsSrc, /disabled:\s*isViewer \|\| busy \|\| queued/);
  assert.match(nodeActionsSrc, /if \(!isViewer\) return run\(id\)/);
  assert.match(nodeActionsSrc, /if \(!isViewer\) branch\(id\)/);
  assert.match(nodeActionsSrc, /if \(!isViewer\) duplicate\(id\)/);
  assert.match(nodeActionsSrc, /if \(!isViewer\) remove\(id\)/);
  assert.match(nodeActionsSrc, /onPreview \? \[\{ label: zh \? '放大预览' : 'Expand preview', icon: RiZoomInLine, click: onPreview \}\]/);

  const bottomBarSrc = readFileSync('web/src/components/canvas/CanvasBottomBar.tsx', 'utf8');
  assert.match(bottomBarSrc, /useIsCloudViewer/);
  assert.match(bottomBarSrc, /const handleRun = \(scope: WorkflowScope\) => \{\s*if \(isViewer\) return;/);
  assert.match(bottomBarSrc, /data-testid="canvas-auto-layout-btn"[\s\S]*?if \(isViewer\) return;/);
  assert.match(bottomBarSrc, /disabled=\{isViewer\}/);
  assert.match(bottomBarSrc, /disabled=\{isViewer \|\| isWorkflowRunning \|\| Boolean\(workflowDisabledReason\)\}/);
  assert.match(bottomBarSrc, /data-testid="director-run-all"\s*disabled=\{isViewer \|\| isWorkflowRunning \|\| Boolean\(allDisabledReason\)\}/);

  const modalSrc = readFileSync('web/src/components/home/TemplateDetailModal.tsx', 'utf8');
  assert.match(modalSrc, /!isCloudDomMarker\(\) && \(\s*<div className="otv-tpl-metric">[\s\S]*?Est\. Cost/);

  const subBarSrc = readFileSync('web/src/components/chrome/CanvasSubBar.tsx', 'utf8');
  assert.match(subBarSrc, /!isCloudDomMarker\(\) && j\.videoTask\.actualCostUsd !== undefined/);

  const homeSrc = readFileSync('web/src/components/home/HomeView.tsx', 'utf8');
  assert.match(homeSrc, /const stageComposerFiles = [^{]+\{\s*if \(isViewer\) return;/);
  assert.match(homeSrc, /if \(!isViewer\) void handleImportFiles/);
  assert.match(homeSrc, /if \(!isViewer\) void collectDroppedFiles/);
  assert.match(homeSrc, /otv-mode-status-chip/);
  assert.match(homeSrc, /disabled=\{isViewer\}[\s\S]*?otv-chip-remove-btn/);

  const storeSrc = readFileSync('web/src/store/useAppStore.ts', 'utf8');
  assert.match(storeSrc, /if \(!isCloudViewer\(\)\) void api\.updateProject\(projectId, \{ activeCanvasId: canvasId \}\)/);
  assert.match(storeSrc, /if \(!isCloudAgentDisabled\(\)\) void get\(\)\.loadSessions\(projectId, canvasId\)/);
});
