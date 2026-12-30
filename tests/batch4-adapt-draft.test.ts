import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const ADAPT_STUDIO_PATH = 'web/src/components/remake/AdaptStudio.tsx';

type FakeDraft = {
  analysisId: string;
  runId: string;
  adaptedTitle: string;
  suggestionId: string;
  visualStyle: string;
  aspectRatio: '9:16' | '16:9';
  recommendedVideoModel: string;
  videoModelMode: 'auto' | 'fixed';
  characters: Array<{ id: string }>;
  shots: Array<{ index: number }>;
};

function makeDraft(overrides: Partial<FakeDraft> = {}): FakeDraft {
  return {
    analysisId: 'analysis-a',
    runId: 'run-1',
    adaptedTitle: 'Title v1',
    suggestionId: 'sug-1',
    visualStyle: 'cinematic',
    aspectRatio: '9:16',
    recommendedVideoModel: 'model-a',
    videoModelMode: 'auto',
    characters: [{ id: 'c1' }],
    shots: [{ index: 1 }],
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractFunctionSource(sourceFile: ts.SourceFile, name: string): string {
  let found: string | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === name
      && node.initializer
    ) {
      found = node.initializer.getText(sourceFile);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(found, `Could not find ${name} in ${ADAPT_STUDIO_PATH}`);
  return found;
}

function compileExtracted<T>(exprTs: string, env: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(`const __fn = ${exprTs}; __fn;`, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  const keys = Object.keys(env);
  const values = Object.values(env);
  return new Function(...keys, `return (${outputText.replace(/;\s*$/, '').replace(/^const __fn = /, '').replace(/;\s*__fn$/, '')})`)(
    ...values,
  ) as T;
}

function compileBindings(sourceFile: ts.SourceFile, names: string[], env: Record<string, unknown>) {
  const snippet = `${names.map((n) => `const ${n} = ${extractFunctionSource(sourceFile, n)};`).join('\n')}\nreturn { ${names.join(', ')} };`;
  const { outputText } = ts.transpileModule(snippet, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  return new Function(...Object.keys(env), outputText)(...Object.values(env)) as Record<
    string,
    (...args: unknown[]) => Promise<unknown> | unknown
  >;
}

async function loadAdaptStudioAst() {
  const source = await readFile(ADAPT_STUDIO_PATH, 'utf8');
  const sourceFile = ts.createSourceFile(ADAPT_STUDIO_PATH, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  return { source, sourceFile };
}

function makeSaveHarness(
  sourceFile: ts.SourceFile,
  saveAdaptDraft: (analysisId: string, draft: FakeDraft) => Promise<FakeDraft>,
  initialDraft: FakeDraft | null = makeDraft(),
) {
  const refs = {
    pendingSaveRef: { current: null as string | null },
    latestDraftRef: { current: initialDraft },
    cleanDraftRef: { current: null as string | null },
    saveSeqRef: { current: { next: 0, resolved: 0 } },
    portraitLock: { current: null as { abort: () => void } | null },
  };
  const toasts: Array<{ msg: string; kind: string }> = [];
  let refreshHistoryCalls = 0;
  let adoptedDrafts: Array<FakeDraft | null> = [];

  const env = {
    ...refs,
    remakeApi: { saveAdaptDraft },
    remakeErrorMessage: (err: unknown, fallback: string) =>
      err instanceof Error && err.message ? err.message : fallback,
    editorSave: { failed: 'Save failed' },
    pushToast: (msg: string, kind: string) => {
      toasts.push({ msg, kind });
    },
    refreshHistory: () => {
      refreshHistoryCalls += 1;
    },
    setPortraitErrors: () => {},
    setDraft: (next: FakeDraft | null) => {
      adoptedDrafts.push(next);
      refs.latestDraftRef.current = next;
    },
  };

  const fns = compileBindings(sourceFile, ['adoptDraft', 'flushPendingSave'], env);
  return {
    refs,
    toasts,
    get refreshHistoryCalls() { return refreshHistoryCalls; },
    adoptedDrafts,
    adoptDraft: fns.adoptDraft as (next: FakeDraft | null) => void,
    flushPendingSave: fns.flushPendingSave as (refresh?: boolean) => Promise<boolean>,
  };
}

test('AdaptStudio.tsx stays within 2908L and debounced save delegates to flushPendingSave without swallowed catch', async () => {
  const { source, sourceFile } = await loadAdaptStudioAst();
  const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  assert.ok(lines <= 2908, `Expected <= 2908 lines, got ${lines}`);

  let saveEffectText = '';
  let hasSwallowedSaveCatch = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'useEffect'
      && node.arguments.length === 2
      && node.arguments[1].getText(sourceFile) === '[draft]'
    ) {
      saveEffectText = node.getText(sourceFile);
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'catch'
      && node.expression.expression.getText(sourceFile).includes('saveAdaptDraft')
    ) {
      hasSwallowedSaveCatch = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  assert.equal(hasSwallowedSaveCatch, false, 'saveAdaptDraft must not have a silent .catch(...)');
  assert.match(saveEffectText, /flushPendingSave\(true\)/);
  assert.doesNotMatch(saveEffectText, /saveAdaptDraft\(/);
});

test('flushPendingSave keeps pendingSaveRef dirty and shows error toast when saveAdaptDraft rejects, then clears on retry', async () => {
  const { sourceFile } = await loadAdaptStudioAst();
  const draft1 = makeDraft({ adaptedTitle: 'Unsaved Edit' });
  const key1 = JSON.stringify(draft1);
  let attempt = 0;
  const h = makeSaveHarness(sourceFile, async (_id, d) => {
    attempt += 1;
    if (attempt === 1) throw new Error('');
    return d;
  }, draft1);

  h.refs.cleanDraftRef.current = JSON.stringify(makeDraft({ adaptedTitle: 'Original' }));
  h.refs.pendingSaveRef.current = key1;

  const first = await h.flushPendingSave(true);
  assert.equal(first, false);
  assert.equal(h.refs.pendingSaveRef.current, key1);
  assert.equal(h.refs.cleanDraftRef.current, JSON.stringify(makeDraft({ adaptedTitle: 'Original' })));
  assert.equal(h.refreshHistoryCalls, 0);
  assert.deepEqual(h.toasts, [{ msg: 'Save failed', kind: 'error' }]);

  const retry = await h.flushPendingSave(true);
  assert.equal(retry, true);
  assert.equal(h.refs.pendingSaveRef.current, null);
  assert.equal(h.refs.cleanDraftRef.current, key1);
  assert.equal(h.refreshHistoryCalls, 1);
});

test('flushPendingSave clears only when unchanged, keeps newer mid-flight edits dirty, and ignores stale/cross-session resolves', async () => {
  const { sourceFile } = await loadAdaptStudioAst();
  const draft1 = makeDraft({ adaptedTitle: 'Edit 1' });
  const draft2 = makeDraft({ adaptedTitle: 'Edit 2' });
  const draftB = makeDraft({ analysisId: 'analysis-b', adaptedTitle: 'Session B' });
  const key1 = JSON.stringify(draft1);
  const key2 = JSON.stringify(draft2);
  const keyB = JSON.stringify(draftB);

  const pendingCalls: Array<{ d: FakeDraft; deferred: ReturnType<typeof createDeferred<FakeDraft>> }> = [];
  const h = makeSaveHarness(sourceFile, async (_id, d) => {
    const deferred = createDeferred<FakeDraft>();
    pendingCalls.push({ d, deferred });
    return deferred.promise;
  }, draft1);

  h.refs.cleanDraftRef.current = JSON.stringify(makeDraft({ adaptedTitle: 'Base' }));
  h.refs.pendingSaveRef.current = key1;

  // Mid-flight: neither pendingSaveRef nor cleanDraftRef may advance before resolve.
  const save1Promise = h.flushPendingSave(false);
  assert.equal(h.refs.pendingSaveRef.current, key1);
  assert.equal(h.refs.cleanDraftRef.current, JSON.stringify(makeDraft({ adaptedTitle: 'Base' })));

  // User edits again while save1 is still in flight.
  h.refs.latestDraftRef.current = draft2;
  h.refs.pendingSaveRef.current = key2;
  pendingCalls[0].deferred.resolve(draft1);
  assert.equal(await save1Promise, true);
  assert.equal(h.refs.cleanDraftRef.current, key1);
  assert.equal(h.refs.pendingSaveRef.current, key2);

  // Out-of-order resolves: save2 starts & finishes before stale save1b.
  const save1b = h.flushPendingSave(false);
  h.refs.latestDraftRef.current = draft2;
  h.refs.pendingSaveRef.current = key2;
  const save2 = h.flushPendingSave(false);
  pendingCalls[2].deferred.resolve(draft2);
  assert.equal(await save2, true);
  assert.equal(h.refs.cleanDraftRef.current, key2);
  assert.equal(h.refs.pendingSaveRef.current, null);

  pendingCalls[1].deferred.resolve(draft2);
  assert.equal(await save1b, true);
  assert.equal(h.refs.cleanDraftRef.current, key2);

  // Cross-session switch while save is in flight must not corrupt Session B's cleanDraftRef.
  h.refs.latestDraftRef.current = draft1;
  h.refs.pendingSaveRef.current = key1;
  const crossSessionSave = h.flushPendingSave(false);
  h.adoptDraft(draftB);
  assert.equal(h.refs.cleanDraftRef.current, keyB);
  pendingCalls[3].deferred.resolve(draft1);
  assert.equal(await crossSessionSave, true);
  assert.equal(h.refs.cleanDraftRef.current, keyB);

  // No-op when nothing is pending.
  h.refs.pendingSaveRef.current = null;
  assert.equal(await h.flushPendingSave(true), false);
  assert.equal(pendingCalls.length, 4);
});

test('handleDraftScript ignores stale continuation and rejection after session switch', async () => {
  const { sourceFile } = await loadAdaptStudioAst();
  const expr = extractFunctionSource(sourceFile, 'handleDraftScript');

  const runCase = async (mode: 'after-flush' | 'after-draft' | 'reject-after-draft') => {
    const flushDeferred = createDeferred<boolean>();
    const draftDeferred = createDeferred<FakeDraft>();
    const sessionRequestRef = { current: 1 };
    const analysisIdRef = { current: 'analysis-a' as string | null };
    let draftApiCalls = 0;
    const calls: string[] = [];
    const draftingStates: boolean[] = [];

    const fn = compileExtracted<() => Promise<void>>(expr, {
      analysis: { id: 'analysis-a' },
      drafting: false,
      scriptVideo: { id: 'vid-1' },
      useCustomOnly: false,
      customDirection: '',
      scriptModelId: undefined,
      selectedSug: { id: 'sug-1', visualStyle: 'cinematic' },
      liveAction: false,
      LIVE_ACTION_STYLE: 'live',
      shotCount: 'auto',
      aspectRatio: '9:16',
      catalog: {},
      runs: [],
      sessionRequestRef,
      analysisIdRef,
      trackUiClick: () => {},
      flushPendingSave: () => flushDeferred.promise,
      remakeApi: {
        draftAdaptScript: () => {
          draftApiCalls += 1;
          return draftDeferred.promise;
        },
      },
      productionDefaults: () => ({}),
      adoptDraft: () => calls.push('adoptDraft'),
      setActiveRunId: () => calls.push('setActiveRunId'),
      setWorkflow: () => calls.push('setWorkflow'),
      setPreferences: () => calls.push('setPreferences'),
      setActiveShotIdx: () => calls.push('setActiveShotIdx'),
      setActiveStep: () => calls.push('setActiveStep'),
      refreshLibrary: () => calls.push('refreshLibrary'),
      refreshRuns: () => calls.push('refreshRuns'),
      pushToast: () => calls.push('pushToast'),
      setDraftError: (msg: string | null) => { if (msg !== null) calls.push(`setDraftError:${msg}`); },
      setBuildError: () => {},
      setDrafting: (v: boolean) => draftingStates.push(v),
      remakeErrorMessage: () => 'err',
    });

    const p = fn();
    if (mode === 'after-flush') {
      sessionRequestRef.current = 2;
      analysisIdRef.current = 'analysis-b';
      flushDeferred.resolve(true);
      await p;
      assert.equal(draftApiCalls, 0);
    } else if (mode === 'after-draft') {
      flushDeferred.resolve(true);
      await Promise.resolve();
      sessionRequestRef.current = 2;
      analysisIdRef.current = 'analysis-b';
      draftDeferred.resolve(makeDraft({ analysisId: 'analysis-a', runId: 'stale-run' }));
      await p;
      assert.equal(draftApiCalls, 1);
    } else {
      flushDeferred.resolve(true);
      await Promise.resolve();
      sessionRequestRef.current = 2;
      analysisIdRef.current = 'analysis-b';
      draftDeferred.reject(new Error('late failure'));
      await p;
      assert.equal(draftApiCalls, 1);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(draftingStates, [true, false]);
  };

  await runCase('after-flush');
  await runCase('after-draft');
  await runCase('reject-after-draft');
});

test('handleBuildWorkflow ignores stale continuation and rejection after session switch', async () => {
  const { sourceFile } = await loadAdaptStudioAst();
  const expr = extractFunctionSource(sourceFile, 'handleBuildWorkflow');

  const runCase = async (reject: boolean) => {
    const buildDeferred = createDeferred<{
      nodeCount: number;
      lockedCastCount: number;
      characters: Array<{ id: string }>;
    }>();
    const sessionRequestRef = { current: 5 };
    const analysisIdRef = { current: 'analysis-a' as string | null };
    const calls: string[] = [];
    const buildingStates: boolean[] = [];

    const fn = compileExtracted<() => Promise<void>>(expr, {
      analysis: { id: 'analysis-a' },
      draft: makeDraft({ analysisId: 'analysis-a' }),
      building: false,
      customDirection: '',
      production: {
        directVideo: false,
        autoFilmReview: false,
        autoRetake: false,
        audioSyncMode: 'tts',
        burnSubtitles: false,
        imageModel: '',
        audioModel: '',
        videoModel: '',
        videoModelMode: 'auto',
      },
      t: { editedPortraitAuto: 'portrait warning' },
      sessionRequestRef,
      analysisIdRef,
      trackUiClick: () => {},
      remakeApi: { buildAdaptWorkflow: () => buildDeferred.promise },
      setWorkflow: () => calls.push('setWorkflow'),
      setActiveStep: () => calls.push('setActiveStep'),
      refreshProjects: () => { calls.push('refreshProjects'); return Promise.resolve(); },
      refreshRuns: () => calls.push('refreshRuns'),
      pushToast: () => calls.push('pushToast'),
      setBuildError: (msg: string | null) => { if (msg !== null) calls.push(`setBuildError:${msg}`); },
      setBuilding: (v: boolean) => buildingStates.push(v),
      remakeErrorMessage: () => 'err',
    });

    const p = fn();
    sessionRequestRef.current = 6;
    analysisIdRef.current = 'analysis-b';
    if (reject) buildDeferred.reject(new Error('late build failure'));
    else buildDeferred.resolve({ nodeCount: 4, lockedCastCount: 1, characters: [{ id: 'c1' }] });
    await p;

    assert.deepEqual(calls, []);
    assert.deepEqual(buildingStates, [true, false]);
  };

  await runCase(false);
  await runCase(true);
});
