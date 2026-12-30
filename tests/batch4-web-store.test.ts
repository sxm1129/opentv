import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNode, ModelDescriptor, WorkflowJob } from '../shared/types.ts';
import { canvasFixture, loadUi, sessionFixture } from './helpers/agent-context-fixture.ts';

function withFakeTimers() {
  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    scheduled.delete(id as unknown as number);
  }) as typeof clearTimeout;
  return {
    scheduled,
    runAll() {
      const entries = [...scheduled.values()];
      scheduled.clear();
      for (const entry of entries) entry.fn();
    },
    restore() {
      globalThis.setTimeout = prevSet;
      globalThis.clearTimeout = prevClear;
    },
  };
}

test('P1-54: updateNode treats voiceSource as stale trigger and runs speechVoicePatch for voiceSource and audioTrackKind', async (t) => {
  const { store, api } = await loadUi(t);
  api.saveCanvas = async (_p: string, doc: unknown) => doc;
  const builtInModel: ModelDescriptor = {
    id: 'tts-openai',
    name: 'tts-openai',
    displayName: 'TTS',
    modality: 'audio',
    providerId: 'p1',
    providerKind: 'openai-compatible',
    categories: ['audio'],
    costTier: 'standard',
    supportedModes: ['text-to-speech', 'text-to-music'],
  };
  const canvas: CanvasDocument = {
    ...canvasFixture('a', 'r1'),
    nodes: [
      {
        id: 'audio-voice',
        type: 'audio',
        position: { x: 0, y: 0 },
        data: {
          label: 'VO 1',
          nodeType: 'audio',
          status: 'completed',
          model: 'tts-openai',
          providerId: 'p1',
          mode: 'text-to-speech',
          voiceId: 'alloy-custom',
          speakerVoice: 'alloy-custom',
          voiceSource: 'selected',
          audioTrackKind: 'voiceover',
        },
      },
      {
        id: 'audio-kind',
        type: 'audio',
        position: { x: 100, y: 0 },
        data: {
          label: 'VO 2',
          nodeType: 'audio',
          status: 'completed',
          model: 'tts-openai',
          providerId: 'p1',
          mode: 'text-to-speech',
          voiceId: 'nova',
          speakerVoice: 'nova',
          voiceSource: 'selected',
          audioTrackKind: 'voiceover',
        },
      },
    ],
  };
  store.setState({
    activeProjectId: 'p',
    activeCanvasId: 'a',
    models: [builtInModel],
    canvases: { 'p:a': canvas },
    pushToast: () => {},
  });

  store.getState().updateNode('audio-voice', { voiceSource: 'built-in' }, true);
  const updatedVoice = store.getState().canvases['p:a'].nodes.find((n: CanvasNode) => n.id === 'audio-voice')!;
  assert.equal(updatedVoice.data.stale, true);
  assert.equal(updatedVoice.data.voiceSource, 'built-in');
  assert.equal(updatedVoice.data.voiceId, undefined);
  assert.equal(updatedVoice.data.speakerVoice, undefined);

  store.getState().updateNode('audio-kind', { audioTrackKind: 'bgm' }, true);
  const updatedKind = store.getState().canvases['p:a'].nodes.find((n: CanvasNode) => n.id === 'audio-kind')!;
  assert.equal(updatedKind.data.stale, true);
  assert.equal(updatedKind.data.voiceId, undefined);
  assert.equal(updatedKind.data.speakerVoice, undefined);
  assert.equal(updatedKind.data.previousVoice?.voiceId, 'nova');
});

test('P1-56: handleAppEvent refreshes cloud balance on terminal/cancelled jobs and managed/unmanaged agent:done', async (t) => {
  const { store, api } = await loadUi(t);
  const timers = withFakeTimers();
  t.after(() => timers.restore());

  let refreshAccountCalls = 0;
  let refreshAccountArgs: unknown[] = [];
  let refreshAssetsCalls = 0;
  let getCanvasCalls = 0;
  api.getCanvas = async (_p: string, id: string) => {
    getCanvasCalls += 1;
    return canvasFixture(id, 'r2');
  };
  store.setState({
    activeProjectId: 'p',
    activeCanvasId: 'a',
    canvases: { 'p:a': canvasFixture('a', 'r1') },
    accountStatus: { mode: 'hybrid', checkedAt: '2026-01-01T00:00:00Z', signedIn: true, connectorInstalled: false },
    sessions: {
      p: [
        { ...sessionFixture('s-unmanaged', 'a'), messages: [{ id: 'm1', role: 'assistant', content: '', createdAt: '2026-01-01T00:00:00Z', streaming: true }] },
        { ...sessionFixture('s-managed', 'a'), state: 'idle', messages: [] },
      ],
    },
    refreshAccount: async (...args: unknown[]) => {
      refreshAccountCalls += 1;
      refreshAccountArgs = args;
    },
    refreshProjectAssets: async () => { refreshAssetsCalls += 1; },
    loadSessions: async () => {},
  });

  const makeJob = (status: WorkflowJob['status']): WorkflowJob => ({
    id: `j-${status}`,
    kind: 'node',
    status,
    progress: 100,
    message: '',
    projectId: 'p',
    canvasId: 'a',
    startedAt: '2026-01-01T00:00:00Z',
    ...(status === 'running' || status === 'queued' ? {} : { finishedAt: '2026-01-01T00:00:01Z' }),
    seq: 1,
  });

  store.getState().handleAppEvent({ type: 'job:progress', projectId: 'p', canvasId: 'a', payload: { job: makeJob('running') } });
  assert.equal(timers.scheduled.size, 0);

  for (const status of ['completed', 'error', 'waiting', 'cancelled'] as const) {
    refreshAccountCalls = 0;
    refreshAssetsCalls = 0;
    getCanvasCalls = 0;
    store.getState().handleAppEvent({ type: 'job:progress', projectId: 'p', canvasId: 'a', payload: { job: makeJob(status) } });
    assert.equal(timers.scheduled.size, 1, `expected balance refresh timer for ${status}`);
    timers.runAll();
    assert.equal(refreshAccountCalls, 1, `expected refreshAccount for ${status}`);
    assert.deepEqual(refreshAccountArgs, [true, { skipModels: true }]);
    if (status === 'cancelled') {
      assert.equal(refreshAssetsCalls, 0);
      assert.equal(getCanvasCalls, 0);
    } else {
      assert.equal(refreshAssetsCalls, 1);
    }
  }

  for (const sessionId of ['s-unmanaged', 's-managed']) {
    refreshAccountCalls = 0;
    store.getState().handleAppEvent({ type: 'agent:done', projectId: 'p', canvasId: 'a', sessionId, payload: {} });
    assert.equal(timers.scheduled.size, 1, `expected balance refresh timer for ${sessionId}`);
    timers.runAll();
    assert.equal(refreshAccountCalls, 1, `expected refreshAccount for ${sessionId}`);
    assert.deepEqual(refreshAccountArgs, [true, { skipModels: true }]);
  }

  store.setState({ accountStatus: { mode: 'hybrid', checkedAt: '2026-01-01T00:00:00Z', signedIn: false, connectorInstalled: false } });
  store.getState().handleAppEvent({ type: 'agent:done', projectId: 'p', canvasId: 'a', sessionId: 's-managed', payload: {} });
  assert.equal(timers.scheduled.size, 0);
});

test('P1-55: workflowActions locks double-submit, releases in finally, catches refreshProjects, and clears optimistic running with unsaved edits', async (t) => {
  const { store, api, ApiError, vite } = await loadUi(t);
  const { runNode, runWorkflow } = await vite.ssrLoadModule('/src/store/workflowActions.ts');
  const controller = new AbortController();
  t.after(() => controller.abort());

  const canvas: CanvasDocument = {
    ...canvasFixture('a', 'r1'),
    nodes: [
      {
        id: 'n1',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: 'Text', nodeType: 'text', prompt: 'original', model: 'gpt-test', providerId: 'byok', status: 'idle' },
      },
    ],
  };
  const toasts: Array<{ message: string; kind: string }> = [];
  store.setState({
    bootstrapped: true,
    activeProjectId: 'p',
    activeCanvasId: 'a',
    projects: [{ id: 'p', name: 'P', kind: 'drama', aspectRatio: '16:9', activeCanvasId: 'a', canvases: [{ id: 'a', name: 'A' }], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }],
    providers: [{ id: 'byok', name: 'BYOK', kind: 'openai-compatible', enabled: true, hasApiKey: true, baseUrl: 'https://example.invalid', models: [] }],
    models: [{ id: 'gpt-test', label: 'GPT', modality: 'text', providerId: 'byok', providerKind: 'openai-compatible' }],
    canvases: { 'p:a': canvas },
    pushToast: (message: string, kind = 'info') => { toasts.push({ message, kind }); },
    refreshProjectAssets: async () => {},
    refreshProjects: async () => {},
  });

  // 1) runNode double-submit lock + release in finally + clear optimistic running with unsaved edit
  const gate = Promise.withResolvers<string | undefined>();
  let prepareCalls = 0;
  let dirty = false;
  const ctx = {
    store,
    signal: controller.signal,
    stillOnCanvas: () => true,
    prepareCanvas: async () => {
      prepareCalls += 1;
      return gate.promise;
    },
    applyRemoteCanvas: () => {},
    refreshRemoteCanvas: () => {},
    hasUnsavedChanges: () => dirty,
    flushBeforeMutation: async () => true,
    updateJob: () => {},
    workspaceFailure: () => undefined,
  };
  api.runNode = async () => {
    dirty = true;
    store.getState().updateNode('n1', { prompt: 'unsaved-user-edit' }, false);
    throw new ApiError('Server boom', 500, { code: 'internal_error' });
  };

  const firstRun = runNode(ctx, 'n1');
  const dupRun = runNode(ctx, 'n1');
  for (let i = 0; i < 50 && prepareCalls === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(prepareCalls, 1, `duplicate runNode before prepareCanvas resolves must be ignored (toasts=${JSON.stringify(toasts)})`);
  gate.resolve('r1');
  await Promise.all([firstRun, dupRun]);
  const nodeAfter = store.getState().canvases['p:a'].nodes[0];
  assert.equal(nodeAfter.data.status, 'error', 'optimistic running must be cleared even with unsaved edits');
  assert.equal(nodeAfter.data.prompt, 'unsaved-user-edit', 'unsaved user edit must be preserved');

  // Lock must be released in finally so a subsequent call runs again.
  ctx.prepareCanvas = async () => { prepareCalls += 1; return undefined; };
  await runNode(ctx, 'n1');
  assert.equal(prepareCalls, 2);

  // 2) runWorkflow double-submit lock + release in finally
  const wfGate = Promise.withResolvers<string | undefined>();
  let wfPrepareCalls = 0;
  const wfCtx = {
    ...ctx,
    prepareCanvas: async () => {
      wfPrepareCalls += 1;
      return wfGate.promise;
    },
  };
  api.runWorkflow = async () => { throw new Error('wf boom'); };
  const wf1 = runWorkflow(wfCtx, { nodeIds: ['n1'] });
  const wf2 = runWorkflow(wfCtx, { nodeIds: ['n1'] });
  for (let i = 0; i < 50 && wfPrepareCalls === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(wfPrepareCalls, 1, `duplicate runWorkflow before prepareCanvas resolves must be ignored (toasts=${JSON.stringify(toasts)})`);
  wfGate.resolve('r1');
  await Promise.all([wf1, wf2]);
  wfCtx.prepareCanvas = async () => { wfPrepareCalls += 1; return undefined; };
  await runWorkflow(wfCtx, { nodeIds: ['n1'] });
  assert.equal(wfPrepareCalls, 2);

  // 3) refreshProjects throw inside supersede path is caught cleanly (no unhandled rejection)
  let runNodeApiCalls = 0;
  api.runNode = async () => { runNodeApiCalls += 1; return {}; };
  const videoCanvas: CanvasDocument = {
    ...canvasFixture('a', 'r1'),
    nodes: [{
      id: 'v1',
      type: 'video',
      position: { x: 0, y: 0 },
      data: { label: 'Vid', nodeType: 'video', prompt: 'hello', mode: 'text-to-video', model: 'vid-m', providerId: 'byok', durationSec: 5, status: 'idle' },
    }],
  };
  store.setState({
    models: [{ id: 'vid-m', label: 'Vid', modality: 'video', providerId: 'byok', providerKind: 'openai-compatible', capabilities: { modes: ['text-to-video'], durations: [5] } }],
    canvases: { 'p:a': videoCanvas },
    projects: [{
      id: 'p',
      name: 'P',
      kind: 'drama',
      aspectRatio: '16:9',
      activeCanvasId: 'a',
      canvases: [{ id: 'a', name: 'A' }],
      videoOrders: [{
        id: 'ord-1',
        taskId: 'task-1',
        canvasId: 'a',
        nodeId: 'v1',
        model: 'vid-m',
        providerId: 'byok',
        status: 'pending',
        inputs: { mode: 'text-to-video', prompt: 'old', durationSec: 5 },
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      }],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }],
    requestConfirmation: async () => true,
    refreshProjects: async () => { throw new Error('refresh offline'); },
  });
  toasts.length = 0;
  ctx.prepareCanvas = async () => 'r1';
  await runNode(ctx, 'v1', undefined, 'ord-1');
  assert.equal(runNodeApiCalls, 0);
  assert.deepEqual(toasts.map((item) => item.kind), ['warning']);
  // Lock released after caught refreshProjects failure.
  ctx.prepareCanvas = async () => { prepareCalls += 1; return undefined; };
  const beforeRetry = prepareCalls;
  await runNode(ctx, 'v1');
  assert.equal(prepareCalls, beforeRetry + 1);
});

test('P1-57: agentSend resets pending.sending on early return and clears streaming on billing error', async (t) => {
  const { store, api, ApiError, vite } = await loadUi(t);
  const { resolveAgentSend, sendMessage } = await vite.ssrLoadModule('/src/store/agentSend.ts');

  const session = {
    ...sessionFixture('s1', 'a', 'gpt-test'),
    agentId: 'opentv-native',
    modelId: 'gpt-test',
    messages: [],
  };
  store.setState({
    accountStatus: { mode: 'hybrid', checkedAt: '2026-01-01T00:00:00Z', signedIn: true, connectorInstalled: false },
  });
  store.setState({
    route: 'workspace',
    bootstrapped: true,
    agentDock: 'sidebar',
    activeProjectId: 'p',
    activeCanvasId: 'a',
    activeSessionId: { 'p:a': 's1' },
    providers: [],
    models: [{ id: 'gpt-test', label: 'GPT', modality: 'text', providerId: 'opendesign-account', providerKind: 'opendesign-account' }],
    modelsLoaded: true,
    modelsStatus: 'ready',
    canvases: { 'p:a': canvasFixture('a', 'r1') },
    sessions: { p: [session] },
    pushToast: () => {},
  });

  // 1) pending.sending resets on early return (prepareCanvas -> undefined)
  const pending = {
    sessionId: 's1',
    target: { agentId: 'opentv-native', modelId: 'gpt-test' },
    result: Promise.resolve(session),
    sending: false,
  };
  const { currentAgentContext } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const agentContext = currentAgentContext();
  const origPrepare = agentContext.prepareCanvas;
  agentContext.pendingSelections.set('p:a', pending);
  agentContext.prepareCanvas = async () => undefined;
  try {
    const resolved = await resolveAgentSend('p', 'a', session, { canvasId: 'a', content: 'hi' });
    assert.equal(resolved, undefined);
    assert.equal(pending.sending, false, 'pending.sending must reset on early return');
  } finally {
    agentContext.pendingSelections.delete('p:a');
    agentContext.prepareCanvas = origPrepare;
  }

  // 2) billing error early return clears tempAssistantId streaming even when loadSessions fails
  const sendToasts: unknown[] = [];
  store.setState({ pushToast: (...args: unknown[]) => { sendToasts.push(args); } });
  let sendCalls = 0;
  api.sendAgentMessage = async () => {
    sendCalls += 1;
    throw new ApiError('Insufficient balance', 402, {
      code: 'insufficient_balance',
      billing: { code: 'insufficient_balance', url: 'https://open-design.ai/billing' },
    });
  };
  store.setState({
    loadSessions: async () => { throw new Error('sessions reload failed'); },
  });
  const ok = await sendMessage(
    agentContext,
    'p',
    'a',
    session,
    undefined,
    { canvasId: 'a', content: 'test billing' },
    'message',
    {},
    Promise.resolve('r1'),
  );
  assert.equal(ok, false);
  assert.equal(sendCalls, 1, `expected api.sendAgentMessage call (modal=${JSON.stringify(store.getState().modal)}, toasts=${JSON.stringify(sendToasts)})`);
  const messages = store.getState().sessions.p[0].messages;
  const assistant = messages.find((m: { role: string }) => m.role === 'assistant');
  assert.ok(assistant, 'optimistic assistant message present');
  assert.equal(assistant.streaming, false, 'billing error must clear optimistic streaming even if loadSessions fails');
});

test('P1-53: CloudWorkspacePill gates workspace switch on unsaved changes and clears all tenant memory', async (t) => {
  const { store, vite } = await loadUi(t);
  const { clearTenantMemory, confirmCloudWorkspaceLeave } = await vite.ssrLoadModule('/src/components/chrome/CloudWorkspacePill.tsx');
  // Also populate module-level singleton store used by CloudWorkspacePill.
  const { useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  assert.equal(store, useAppStore);

  let confirmCalls = 0;
  useAppStore.setState({
    canvasSaves: {
      ...useAppStore.getState().canvasSaves,
      hasUnsavedChanges: () => true,
    },
    confirmCanvasLeave: async () => {
      confirmCalls += 1;
      return false;
    },
  });
  assert.equal(await confirmCloudWorkspaceLeave(), false);
  assert.equal(confirmCalls, 1);

  let reviewFinished = 0;
  let confirmationResult: boolean | undefined;
  let dismissedIds: string[] = [];
  const origDismiss = useAppStore.getState().dismissToast;
  useAppStore.setState({
    projects: [{ id: 'p', name: 'P', kind: 'drama', aspectRatio: '16:9', activeCanvasId: 'a', canvases: [], createdAt: '', updatedAt: '' }],
    openProjectIds: ['p'],
    projectsLoaded: true,
    canvases: { 'p:a': canvasFixture('a', 'r1') },
    selectedNodeId: 'n1',
    selectedNodeIds: ['n1'],
    selectedEdgeIds: ['e1'],
    focusNodeId: 'n1',
    workflowErrors: { canvas: canvasFixture('a', 'r1'), issues: [{ nodeId: 'n1', message: 'err' }], index: 0 },
    runReview: { review: { nodes: [] } as never, notices: [], finish: () => { reviewFinished += 1; } },
    confirmation: { message: 'leave?', trigger: null, finish: (confirmed: boolean) => { confirmationResult = confirmed; } },
    toasts: [{ id: 't1', kind: 'info', message: 'hello' }],
    dismissToast: (id: string) => { dismissedIds.push(id); origDismiss(id); },
    billing: { available: true } as never,
    canUndo: true,
    canRedo: true,
    sessionExpired: true,
    modelsStatus: 'ready',
    modelWarnings: [{ code: 'media_catalog_failed', message: 'warn' }] as never,
    modelDefaults: { text: 'm1' },
    customAgents: [{ id: 'c1' }] as never,
    mcpConfig: { servers: [] } as never,
    loginPolling: true,
    loginNotice: 'pending',
    loginIncomplete: true,
    syncState: 'error',
    activeProjectId: 'p',
    activeCanvasId: 'a',
  });

  clearTenantMemory();
  const after = useAppStore.getState();
  assert.equal(reviewFinished, 1);
  assert.equal(confirmationResult, false);
  assert.deepEqual(dismissedIds, ['t1']);
  assert.deepEqual(after.projects, []);
  assert.equal(after.projectsLoaded, false);
  assert.equal(after.selectedNodeId, null);
  assert.deepEqual(after.selectedNodeIds, []);
  assert.deepEqual(after.selectedEdgeIds, []);
  assert.equal(after.focusNodeId, null);
  assert.equal(after.workflowErrors, undefined);
  assert.equal(after.runReview, undefined);
  assert.equal(after.confirmation, undefined);
  assert.deepEqual(after.toasts, []);
  assert.deepEqual(after.billing, { available: false });
  assert.equal(after.canUndo, false);
  assert.equal(after.canRedo, false);
  assert.equal(after.sessionExpired, false);
  assert.equal(after.modelsStatus, 'idle');
  assert.deepEqual(after.modelWarnings, []);
  assert.deepEqual(after.modelDefaults, {});
  assert.deepEqual(after.customAgents, []);
  assert.equal(after.mcpConfig, null);
  assert.equal(after.loginPolling, false);
  assert.equal(after.loginNotice, undefined);
  assert.equal(after.loginIncomplete, false);
  assert.equal(after.syncState, 'synced');
  assert.equal(after.activeProjectId, null);
  assert.equal(after.activeCanvasId, null);
});
