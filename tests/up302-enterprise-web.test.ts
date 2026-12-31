import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasDocument } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function mockDom(cloudMode: boolean, pathname = '/usage') {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const storageMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search: '', hash: '', origin: 'https://studio.opentv.test' },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: {
        dataset: cloudMode ? { opentvCloud: '1' } : {},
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

function assertDeepKeyParityAndNoCjkInEn(
  enObj: Record<string, unknown>,
  zhObj: Record<string, unknown>,
  prefix = '',
): void {
  const enKeys = Object.keys(enObj).sort();
  const zhKeys = Object.keys(zhObj).sort();
  assert.deepEqual(zhKeys, enKeys, `key mismatch at ${prefix || '<root>'}`);
  for (const key of enKeys) {
    const enVal = enObj[key];
    const zhVal = zhObj[key];
    const cur = prefix ? `${prefix}.${key}` : key;
    if (typeof enVal === 'string') {
      assert.ok(enVal.trim().length > 0, `empty en string at ${cur}`);
      assert.equal(CJK_RE.test(enVal), false, `unexpected CJK in en-US at ${cur}: ${enVal}`);
      assert.ok(typeof zhVal === 'string' && zhVal.trim().length > 0, `empty zh string at ${cur}`);
    } else if (typeof enVal === 'function') {
      assert.equal(typeof zhVal, 'function', `expected function at ${cur}`);
    } else if (typeof enVal === 'object' && enVal !== null) {
      assert.ok(typeof zhVal === 'object' && zhVal !== null, `expected object at ${cur}`);
      assertDeepKeyParityAndNoCjkInEn(
        enVal as Record<string, unknown>,
        zhVal as Record<string, unknown>,
        cur,
      );
    }
  }
}

function makeCanvas(): CanvasDocument {
  return {
    id: 'canvas-nle-1',
    projectId: 'proj-nle-1',
    name: 'Ep 1',
    edges: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    nodes: [
      {
        id: 'n-script',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'script',
          status: 'completed',
          label: 'Opening',
          outputText: 'Rain falls across the neon bridge.\nTime to move.',
        },
      },
      {
        id: 'n-video',
        type: 'video',
        position: { x: 200, y: 0 },
        data: {
          nodeType: 'video',
          status: 'completed',
          label: 'Shot 1',
          durationSec: 4,
          outputAssets: [
            {
              id: 'asset-v1',
              relativePath: 'assets/videos/shot-1.mp4',
              kind: 'video',
              name: 'shot-1.mp4',
              durationSec: 4,
              createdAt: '2026-12-31T00:00:00.000Z',
            },
          ],
        },
      },
      {
        id: 'n-audio',
        type: 'audio',
        position: { x: 400, y: 0 },
        data: {
          nodeType: 'audio',
          status: 'completed',
          label: 'Voiceover',
          durationSec: 3,
          outputAssets: [
            {
              id: 'asset-a1',
              relativePath: 'assets/audio/vo-1.wav',
              kind: 'audio',
              name: 'vo-1.wav',
              durationSec: 3,
              createdAt: '2026-12-31T00:00:00.000Z',
            },
          ],
        },
      },
    ],
  };
}

test('damHelpers guard __proto__, constructor, and prototype against pollution', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const dam = await vite.ssrLoadModule('/src/components/home/damHelpers.ts');
  const buckets = new Map<string, string>();
  const storage = {
    getItem: (k: string) => buckets.get(k) ?? null,
    setItem: (k: string, v: string) => { buckets.set(k, v); },
  };

  buckets.set(
    dam.damStorageKey('ws-proto'),
    '{"__proto__":{"polluted":true,"favorite":true,"tags":["evil"]},"constructor":{"favorite":true,"tags":["bad"]},"prototype":{"favorite":true,"tags":["nope"]},"p1:assets/a.png":{"favorite":true,"tags":["Hero"]}}',
  );
  const loaded = dam.loadWorkspaceDamMeta('ws-proto', storage);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.hasOwn(loaded, '__proto__'), false);
  assert.equal(Object.hasOwn(loaded, 'constructor'), false);
  assert.equal(Object.hasOwn(loaded, 'prototype'), false);
  assert.deepEqual(loaded, { 'p1:assets/a.png': { favorite: true, tags: ['Hero'] } });

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(dam.toggleAssetFavorite(loaded, key), loaded);
    assert.equal(dam.setAssetsFavorite(loaded, [key], true), loaded);
    assert.equal(dam.addAssetTag(loaded, key, 'bad'), loaded);
    assert.equal(dam.removeAssetTag(loaded, key, 'Hero'), loaded);
  }
});

test('enterprise i18n maintains exact en-US/zh-CN parity with zero CJK in en-US', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getEnterpriseCopy } = await vite.ssrLoadModule('/src/i18n/enterprise.ts');
  const en = getEnterpriseCopy('en-US');
  const zh = getEnterpriseCopy('zh-CN');
  assertDeepKeyParityAndNoCjkInEn(en, zh);
  assert.equal(CJK_RE.test(en.members.roleSelectAria('Alice')), false);
  assert.equal(CJK_RE.test(en.members.roleUpdated('Alice', 'Admin')), false);
  assert.equal(CJK_RE.test(en.members.removedNotice('Alice')), false);
  assert.equal(CJK_RE.test(en.members.inviteExpiresLabel('2027-01-07 00:00:00')), false);
  assert.equal(CJK_RE.test(en.members.inviteRoleBadge('Editor')), false);
  assert.equal(CJK_RE.test(en.members.transferSuccess('Bob')), false);
  assert.equal(CJK_RE.test(en.nle.exportSuccess('demo.fcpxml')), false);
  assert.equal(CJK_RE.test(en.nle.statsLabel(2, 1, 3)), false);
  assert.match(zh.members.transferSuccess('Bob'), /Bob/);
});

test('cloud-members API helpers call expected endpoints with CSRF and idempotency headers', async (t) => {
  const restoreDom = mockDom(true, '/usage');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  transport.setCloudCsrfToken('csrf-test-token');
  t.after(() => transport.resetCloudAuthRedirectForTest());

  const membersApi = await vite.ssrLoadModule('/src/api/cloud-members.ts');
  const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ url, method, headers, body: typeof init?.body === 'string' ? init.body : undefined });

    if (url.endsWith('/members') && method === 'GET') {
      return new Response(
        JSON.stringify({
          members: [
            { userId: 'u1', email: 'owner@example.com', displayName: 'Owner', role: 'owner', joinedAt: '2026-12-01T00:00:00Z' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/members/') && method === 'PATCH') {
      return new Response(JSON.stringify({ userId: 'u2', role: 'admin' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/members/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/transfer-owner') && method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith('/invites') && method === 'POST') {
      return new Response(
        JSON.stringify({ code: 'OTV-T-ABC123', expiresAt: '2027-01-07T00:00:00.000Z', role: 'viewer' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'Not found', code: 'route_not_found' }), { status: 404 });
  });

  const listed = await membersApi.listWorkspaceMembers('ws 1');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].role, 'owner');
  assert.match(calls[0].url, /\/cloud\/workspaces\/ws%201\/members$/);

  const patched = await membersApi.updateWorkspaceMemberRole('ws 1', 'u/2', 'admin');
  assert.deepEqual(patched, { userId: 'u2', role: 'admin' });
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].headers.get('X-CSRF-Token'), 'csrf-test-token');
  assert.deepEqual(JSON.parse(calls[1].body ?? '{}'), { role: 'admin' });
  assert.match(calls[1].url, /\/members\/u%2F2$/);

  assert.deepEqual(await membersApi.removeWorkspaceMember('ws 1', 'u2'), { ok: true });
  assert.equal(calls[2].method, 'DELETE');
  assert.equal(calls[2].headers.get('X-CSRF-Token'), 'csrf-test-token');

  assert.deepEqual(await membersApi.transferWorkspaceOwner('ws 1', 'u2'), { ok: true, newOwnerUserId: 'u2' });
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[3].headers.get('X-CSRF-Token'), 'csrf-test-token');
  assert.ok(calls[3].headers.get('Idempotency-Key'));
  assert.deepEqual(JSON.parse(calls[3].body ?? '{}'), { newOwnerUserId: 'u2' });

  const invite = await membersApi.createWorkspaceInviteWithRole('ws 1', 'viewer');
  assert.deepEqual(invite, { code: 'OTV-T-ABC123', expiresAt: '2027-01-07T00:00:00.000Z', role: 'viewer' });
  assert.equal(calls[4].method, 'POST');
  assert.equal(calls[4].headers.get('X-CSRF-Token'), 'csrf-test-token');
  assert.ok(calls[4].headers.get('Idempotency-Key'));
  assert.deepEqual(JSON.parse(calls[4].body ?? '{}'), { role: 'viewer' });
});

test('CloudMembersPanel enforces owner, admin, viewer, and personal workspace gates in SSR', async (t) => {
  const restoreDom = mockDom(true, '/usage');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const { CloudMembersPanel } = await vite.ssrLoadModule('/src/components/settings/CloudMembersPanel.tsx');
  const sampleMembers = [
    { userId: 'u-owner', email: 'owner@example.com', displayName: 'Alice Owner', role: 'owner', joinedAt: '2026-12-01T00:00:00Z' },
    { userId: 'u-admin', email: 'admin@example.com', displayName: 'Bob Admin', role: 'admin', joinedAt: '2026-12-02T00:00:00Z' },
    { userId: 'u-editor', email: 'editor@example.com', displayName: 'Cara Editor', role: 'editor', joinedAt: '2026-12-03T00:00:00Z' },
  ];

  const ownerHtml = renderToStaticMarkup(
    React.createElement(CloudMembersPanel, {
      initialMembers: sampleMembers,
      workspaceIdOverride: 'ws-team-1',
      roleOverride: 'owner',
      workspaceKindOverride: 'team',
    }),
  );
  assert.match(ownerHtml, /data-testid="cloud-members-panel"/);
  assert.match(ownerHtml, /data-testid="cloud-member-role-badge-u-owner"/);
  assert.match(ownerHtml, /data-testid="cloud-member-role-select-u-admin"/);
  assert.match(ownerHtml, /data-testid="cloud-member-role-select-u-editor"/);
  assert.match(ownerHtml, /data-testid="cloud-member-remove-u-editor"/);
  assert.match(ownerHtml, /data-testid="cloud-members-transfer-card"/);
  assert.match(ownerHtml, /data-testid="cloud-transfer-start-btn"/);
  const ownerInviteSelect = /<select[^>]*data-testid="cloud-invite-role-select"[^>]*>([\s\S]*?)<\/select>/.exec(ownerHtml)?.[1] ?? '';
  assert.match(ownerInviteSelect, /value="admin"/);
  assert.match(ownerInviteSelect, /value="editor"/);
  assert.match(ownerInviteSelect, /value="viewer"/);

  const adminHtml = renderToStaticMarkup(
    React.createElement(CloudMembersPanel, {
      initialMembers: sampleMembers,
      workspaceIdOverride: 'ws-team-1',
      roleOverride: 'admin',
      workspaceKindOverride: 'team',
    }),
  );
  assert.doesNotMatch(adminHtml, /data-testid="cloud-member-role-select-u-admin"/);
  assert.match(adminHtml, /data-testid="cloud-member-role-select-u-editor"/);
  assert.doesNotMatch(adminHtml, /data-testid="cloud-members-transfer-card"/);
  const adminInviteSelect = /<select[^>]*data-testid="cloud-invite-role-select"[^>]*>([\s\S]*?)<\/select>/.exec(adminHtml)?.[1] ?? '';
  assert.doesNotMatch(adminInviteSelect, /value="admin"/);
  assert.match(adminInviteSelect, /value="editor"/);
  assert.match(adminInviteSelect, /value="viewer"/);

  const viewerHtml = renderToStaticMarkup(
    React.createElement(CloudMembersPanel, {
      initialMembers: sampleMembers,
      workspaceIdOverride: 'ws-team-1',
      roleOverride: 'viewer',
      workspaceKindOverride: 'team',
    }),
  );
  assert.match(viewerHtml, /data-testid="cloud-members-readonly-notice"/);
  assert.doesNotMatch(viewerHtml, /data-testid="cloud-member-role-select-/);
  assert.doesNotMatch(viewerHtml, /data-testid="cloud-member-remove-/);
  assert.doesNotMatch(viewerHtml, /data-testid="cloud-members-transfer-card"/);
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="cloud-invite-generate-btn"|data-testid="cloud-invite-generate-btn"[^>]*disabled=""/);

  const personalHtml = renderToStaticMarkup(
    React.createElement(CloudMembersPanel, {
      initialMembers: [sampleMembers[0]],
      workspaceIdOverride: 'ws-personal-1',
      roleOverride: 'owner',
      workspaceKindOverride: 'personal',
    }),
  );
  assert.match(personalHtml, /data-testid="cloud-members-personal-notice"/);
  assert.doesNotMatch(personalHtml, /data-testid="cloud-members-transfer-card"/);
  assert.match(personalHtml, /disabled=""[^>]*data-testid="cloud-invite-generate-btn"|data-testid="cloud-invite-generate-btn"[^>]*disabled=""/);
});

test('CloudWorkspaceSection adds lazy members tab and enterprise files obey repo hygiene rules', async (t) => {
  const restoreDom = mockDom(true, '/usage');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const { CloudWorkspaceSection } = await vite.ssrLoadModule('/src/components/settings/CloudWorkspaceSection.tsx');
  const html = renderToStaticMarkup(React.createElement(CloudWorkspaceSection));
  assert.match(html, /cloud-workspace-section/);
  assert.match(html, /cloud-settings-balance/);
  assert.match(html, /cloud-tab-overview/);
  assert.match(html, /cloud-tab-members/);
  assert.match(html, /cloud-tab-billing/);
  assert.match(html, /cloud-tab-pats/);

  const sectionSrc = readFileSync('web/src/components/settings/CloudWorkspaceSection.tsx', 'utf8');
  assert.match(sectionSrc, /lazy\(\(\) => import\('\.\/CloudMembersPanel'\)\)/);

  const viteCfg = readFileSync('web/vite.config.ts', 'utf8');
  assert.match(viteCfg, /!normalized\.endsWith\('\/web\/src\/api\/cloud-members\.ts'\)/);

  for (const file of [
    'web/src/components/home/damHelpers.ts',
    'web/src/api/cloud-members.ts',
    'web/src/components/settings/CloudMembersPanel.tsx',
    'web/src/components/settings/CloudWorkspaceSection.tsx',
    'web/src/components/modals/LocalizationExportModal.tsx',
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, CJK_RE, `Unexpected CJK literal in ${file}`);
    assert.doesNotMatch(src, /locale\s*===?\s*['"]zh/, `Unexpected locale branch in ${file}`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `Unexpected raw fetch in ${file}`);
    assert.doesNotMatch(src, /\blocalStorage\b/, `Unexpected raw localStorage in ${file}`);
  }
});

test('LocalizationExportModal exposes viewer-friendly NLE interchange export buttons', async (t) => {
  const restoreDom = mockDom(true, '/projects/proj-nle-1/canvas/canvas-nle-1');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const { LocalizationExportModal } = await vite.ssrLoadModule('/src/components/modals/LocalizationExportModal.tsx');
  const viewerHtml = renderToStaticMarkup(
    React.createElement(LocalizationExportModal, {
      onClose: () => {},
      initialSelectedLocales: ['en-US'],
      canvasOverride: makeCanvas(),
      projectNameOverride: 'Neon Alley',
      roleOverride: 'viewer',
    }),
  );

  assert.match(viewerHtml, /data-testid="loc-nle-export-section"/);
  assert.match(viewerHtml, /1 video, 1 audio, 2 subtitle cue\(s\)/);
  assert.match(viewerHtml, /data-testid="loc-export-fcpxml"/);
  assert.match(viewerHtml, /data-testid="loc-export-premiere"/);
  assert.match(viewerHtml, /data-testid="loc-export-jianying"/);
  assert.doesNotMatch(viewerHtml, /disabled=""[^>]*data-testid="loc-export-fcpxml"|data-testid="loc-export-fcpxml"[^>]*disabled=""/);
  assert.doesNotMatch(viewerHtml, /disabled=""[^>]*data-testid="loc-export-premiere"|data-testid="loc-export-premiere"[^>]*disabled=""/);
  assert.doesNotMatch(viewerHtml, /disabled=""[^>]*data-testid="loc-export-jianying"|data-testid="loc-export-jianying"[^>]*disabled=""/);
});
