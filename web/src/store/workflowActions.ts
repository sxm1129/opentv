import { findDownstreamNodeIds, getDirectorBranches, getStaleNodeIds } from '@shared/canvas-graph';
import { getTranslations } from '../i18n';
import type { StoreApi } from 'zustand';
import { isWorkflowSource } from '@shared/node-validation';
import { mediaLimitMessage } from '@shared/media-limit';
import type { RunConfirmation } from '@shared/run-review';
import type { CanvasDocument, CanvasNodeData, ModelDescriptor, WorkflowJob } from '@shared/types';
import type { ExpectedVideoSpecs, WorkflowScope } from '@shared/workflow-scope';
import { api, ApiError, JobCancelledError } from '../api/client';
import { selectTextModels } from '../platform/models';
import { trackUiClick } from '../tracking/tracert';
import type { WorkflowErrors } from './runPreflight';
import { canvasKey, linkBilling, type AppState } from './useAppStore';

export interface WorkflowActionContext {
  store: StoreApi<AppState>;
  signal: AbortSignal;
  stillOnCanvas: (doc?: CanvasDocument) => boolean;
  prepareCanvas: (projectId: string, canvasId: string, action?: 'send' | 'run' | 'take') => Promise<string | undefined>;
  applyRemoteCanvas: (projectId: string, canvasId: string, canvas: CanvasDocument) => void;
  refreshRemoteCanvas: (projectId: string, canvasId: string, discard?: boolean) => void;
  hasUnsavedChanges: (key?: string) => boolean;
  flushBeforeMutation: (projectId: string, canvasId: string, saveCurrent?: boolean) => Promise<boolean>;
  updateJob: (job: WorkflowJob, expired?: boolean) => void;
  workspaceFailure: (code: string | undefined, message: string) => string | undefined;
}

function byokErrorMessage(code: string | undefined, locale: Parameters<typeof getTranslations>[0]): string | undefined {
  if (code === 'byok_auth_failed') return getTranslations(locale).settings.byokAuthFailed;
  if (code === 'byok_insufficient_balance') return getTranslations(locale).settings.byokInsufficientBalance;
  if (code === 'byok_forbidden') return getTranslations(locale).settings.byokForbidden;
  if (code === 'provider_billing_open') return getTranslations(locale).settings.providerBillingOpen;
  return undefined;
}

const activeNodeRuns = new Set<string>();
const activeWorkflowRuns = new Set<string>();

export async function runNode(
  ctx: WorkflowActionContext,
  nodeId: string,
  overrides?: Record<string, unknown>,
  /** The user chose one new order while this unconfirmed order still exists. */
  supersedeOrderId?: string,
): Promise<void> {
  const {
    store,
    signal,
    stillOnCanvas,
    prepareCanvas,
    applyRemoteCanvas,
    refreshRemoteCanvas,
    hasUnsavedChanges,
    updateJob,
    workspaceFailure,
  } = ctx;
  const get = store.getState;
  const set = store.setState;

  const { activeProjectId, activeCanvasId, canvases, locale, accountStatus, providers, models, bootstrapped } = get();
  if (!activeProjectId || !activeCanvasId) return;
  const nodeRunKey = `${activeProjectId}:${activeCanvasId}:${nodeId}`;
  if (activeNodeRuns.has(nodeRunKey)) return;
  activeNodeRuns.add(nodeRunKey);
  try {
  const currentCanvas = canvases[canvasKey(activeProjectId, activeCanvasId)];
  const {
    applyNodeOverrides, validateCanvasNodeInputs, needsProviderSetupForNode, setupProvider, reviewRow, reviewBeforeRun,
    confirmVideoSettings, evaluateNodesForRun,
    classifyNodeError, unchangedOutput, videoOrderChecks,
  } = await import('./runPreflight');
  const { handlePendingVideo, regenerationWarning, confirmVideoRegeneration, confirmNewOrder } = videoOrderChecks(store, refreshRemoteCanvas);
  if (!stillOnCanvas(currentCanvas)) return;
  const targetNode = currentCanvas?.nodes.find((n) => n.id === nodeId);

  // An accepted task can be retrieved even if the current draft or catalog
  // no longer passes the preflight for a new paid generation.
  const activeProject = get().getActiveProject();
  // A superseded order no longer gates runs. It stays recoverable from Jobs.
  const latestOrder = targetNode?.type === 'video' ? activeProject?.videoOrders?.findLast(
    o => o.canvasId === activeCanvasId && o.nodeId === nodeId) : undefined;
  const lastOrder = latestOrder?.supersededBy ? undefined : latestOrder;
  // Changed model or video settings: the server checks the original order first
  // and submits nothing new unless it failed or the user confirmed one new order.
  const { videoOrderInputsChanged } = await import('@shared/video-order-inputs');
  const changed = Boolean(lastOrder && targetNode && activeProject && currentCanvas &&
    videoOrderInputsChanged(lastOrder, activeProject, currentCanvas, applyNodeOverrides(targetNode, overrides)));
  // If the order or settings changed since the choice, this is an ordinary run.
  const supersede = Boolean(supersedeOrderId && changed && lastOrder?.id === supersedeOrderId &&
    lastOrder.status === 'pending' && !lastOrder.supersededBy);
  // Without that choice the server only checks an unconfirmed order and places nothing.
  const checkOnly = changed && lastOrder?.status === 'pending' && !supersede;
  if (!changed && ((lastOrder?.status === 'pending' && lastOrder.waitTimedOut) || lastOrder?.status === 'succeeded')) {
    return await get().recoverVideoOrder(lastOrder.id);
  }

  // Validate required inputs by nodeType + mode BEFORE provider setup modal,
  // saving canvas, optimistic running state, or creating any job.
  const activeEntities = get().getActiveProject()?.entities;
  const mediaHealth = get().canvasMediaHealth[canvasKey(activeProjectId, activeCanvasId)];
  const needsReview = Boolean(currentCanvas && targetNode && !Object.keys(overrides ?? {}).length &&
    reviewRow(currentCanvas, targetNode, models, new Set([nodeId])).state === 'blocked');
  if (targetNode) {
    const validationIssue = validateCanvasNodeInputs(currentCanvas, targetNode, {
      overrides,
      locale,
      entities: activeEntities,
      models,
      mediaHealth,
    });
    if (validationIssue && !(needsReview && validationIssue.code === 'image_reference_model_conflict')) {
      trackUiClick('canvas_run', 'run_blocked', {
        option_value: validationIssue.code || 'validation',
        trigger: 'run_node',
        work_id: activeProjectId,
      });
      get().pushToast(validationIssue.message, 'warning');
      return;
    }
  }

  const requestedNode = targetNode ? applyNodeOverrides(targetNode, overrides) : targetNode;
  const promptForProvider = (revision?: string, forceSetup = false, providerId?: string) => {
    set({
      modal: {
        kind: 'provider-setup',
        pendingAction: {
          kind: 'run-node',
          projectId: activeProjectId, canvasId: activeCanvasId, revision, forceSetup,
          nodeId,
          overrides,
          providerName: providerId === 'volcengine-ark' ? 'Volcengine Ark' : providerId === 'aiapbot' ? 'Aiapbot' : setupProvider(requestedNode, providers),
          nodeType: targetNode?.type,
          nodeTitle:
            typeof targetNode?.data.title === 'string' && targetNode.data.title.trim()
              ? targetNode.data.title
              : targetNode?.data.label,
        },
      },
    });
  };
  if (needsProviderSetupForNode(requestedNode, accountStatus, providers, bootstrapped, models)) {
    promptForProvider(currentCanvas?.revision);
    return;
  }

  const expectedVideoSpecs: ExpectedVideoSpecs = Object.create(null);
  let isOpenDesignVideo = false;
  if (requestedNode) {
    if (requestedNode.type === 'video') {
      const { nodeUsesOpenDesignAccount } = await import('../components/canvas/nodeModelAvailability');
      const explicitNonOpenDesignProvider = Boolean(
        requestedNode.data.providerId && requestedNode.data.providerId !== 'opendesign-account',
      );
      const explicitLocalOrByokPrefix = Boolean(
        requestedNode.data.model &&
          /^(?:fal:|wavespeed:|ark:|lf\/|local\/|local-|minimax-h3-local)/i.test(requestedNode.data.model.trim()),
      );
      isOpenDesignVideo =
        !explicitNonOpenDesignProvider &&
        !explicitLocalOrByokPrefix &&
        (requestedNode.data.providerId === 'opendesign-account' ||
          Boolean(requestedNode.data.model?.startsWith('opendesign:')) ||
          nodeUsesOpenDesignAccount(requestedNode, accountStatus, providers, get().runtimeConfig.featureFlags.maasOnly === true));
    }
    const [{ availability }] = await evaluateNodesForRun(store, currentCanvas, [requestedNode], selectTextModels);
    if (!stillOnCanvas(currentCanvas)) return;
    if (!availability.ready) {
      trackUiClick('canvas_run', 'run_blocked', {
        option_value: 'model_unavailable',
        trigger: 'run_node',
        work_id: activeProjectId,
      });
      get().pushToast(availability.reason, 'warning');
      return;
    }
    if (availability.videoSpec) {
      expectedVideoSpecs[nodeId] = availability.videoSpec;
      if (!needsReview && !await confirmVideoSettings([requestedNode], expectedVideoSpecs, locale === 'zh-CN', get().requestConfirmation)) return;
    }
  }

  const prevStatus = targetNode?.data.status ?? 'idle';
  const prevErrorMessage = targetNode?.data.errorMessage;
  const prevErrorCode = targetNode?.data.errorCode;
  const prevStale = targetNode?.data.stale;
  const prevStaleReason = targetNode?.data.staleReason;
  const prevStaleSince = targetNode?.data.staleSince;

  if (!stillOnCanvas(currentCanvas)) return;
  // Flush pending canvas edits BEFORE setting optimistic running status so debounced PUT cannot clobber terminal state
  const revision = await prepareCanvas(activeProjectId, activeCanvasId, 'run');
  if (!revision || (!needsReview && !supersede && !checkOnly && targetNode && !await confirmVideoRegeneration(activeCanvasId, [targetNode]))) return;
  const confirmation = needsReview && currentCanvas
    ? await reviewBeforeRun(
        { reviewRun: api.reviewRun, store, signal, stillOnCanvas, regenerationWarning },
        expectedVideoSpecs, currentCanvas, { nodeIds: [nodeId] }, revision) : undefined;
  if (needsReview && !confirmation) return;
  const confirmations: [RunConfirmation?, string?] = confirmation ? [confirmation] : [];
  if (supersede) {
    // Ask only once the new request passed every check. The order may settle meanwhile.
    const { videoOrders } = await import('../i18n/video-orders');
    if (!await get().requestConfirmation(videoOrders[locale].confirmNewOnceWarning(lastOrder!.taskId))) return;
    try {
      await get().refreshProjects();
    } catch (err) {
      // fail-open: abort supersede rather than placing a blind duplicate order if refresh fails.
      get().pushToast(err instanceof Error ? err.message : videoOrders[locale].orderChanged, 'warning');
      return;
    }
    const latest = get().getActiveProject()?.videoOrders?.findLast(o => o.canvasId === activeCanvasId && o.nodeId === nodeId);
    if (latest?.id !== lastOrder!.id || latest.status !== 'pending' || latest.supersededBy) {
      get().pushToast(videoOrders[locale].orderChanged, 'warning');
      return;
    }
    confirmations[1] = lastOrder!.id;
  } else if (lastOrder?.waitTimedOut && !(changed && lastOrder.status !== 'saved')) {
    // With changed settings the server first checks an open order and places
    // none while it is unconfirmed. A failed order is final and needs no reorder
    // confirmation.
    if (!await confirmNewOrder(lastOrder.taskId, lastOrder.status === 'saved')) return;
    confirmations[1] = lastOrder.id;
  }
  if (!stillOnCanvas(currentCanvas)) return;
  const onTarget = () => get().activeProjectId === activeProjectId && get().activeCanvasId === activeCanvasId;
  const hasOtherActiveVideo =
    requestedNode?.type === 'video' &&
    (Object.values(get().canvases).some((doc) =>
      doc.nodes.some(
        (n) =>
          n.id !== nodeId &&
          n.type === 'video' &&
          (n.data.status === 'running' || n.data.status === 'queued'),
      ),
    ) ||
      get().jobs.some(
        (j) =>
          j.nodeId &&
          j.nodeId !== nodeId &&
          (j.status === 'running' || j.status === 'queued') &&
          Boolean(j.queueReason === 'video_slot' || j.videoDispatch || j.videoTask),
      ));
  const optimisticStatus =
    requestedNode?.type === 'video' && (isOpenDesignVideo || hasOtherActiveVideo)
      ? 'queued'
      : 'running';
  if (onTarget()) get().updateNode(
    nodeId,
    {
      status: optimisticStatus,
      errorMessage: undefined,
      errorCode: undefined,
      stale: false,
      staleReason: undefined,
      staleSince: undefined,
    },
    false,
  );
  try {
    const res = await api.runNode(activeProjectId, activeCanvasId, nodeId, overrides, revision, accountStatus?.accountScope, expectedVideoSpecs, ...confirmations);
    if (res.canvas) {
      applyRemoteCanvas(activeProjectId, activeCanvasId, res.canvas);
      const result = res.canvas.nodes.find(node => node.id === nodeId);
      if (onTarget() && targetNode && result && res.job?.status === 'completed' &&
          unchangedOutput(targetNode.data, result.data)) {
        get().pushToast(locale === 'zh-CN' ? '已重新生成，内容无变化' : 'Regenerated. The content is unchanged.', 'info');
      }
    }
    if (res.job) updateJob(res.job);
    void get().refreshProjectAssets(activeProjectId);
    void get().refreshProjects();
  } catch (err) {
    const targetKey = canvasKey(activeProjectId, activeCanvasId);
    const canUpdate = onTarget() && !hasUnsavedChanges(targetKey);
    const clearOptimisticStatus = (nextStatus: CanvasNodeData['status']) => {
      if (!onTarget()) return;
      const cur = get().canvases[targetKey]?.nodes.find((n) => n.id === nodeId);
      if (!cur || (cur.data.status !== 'running' && cur.data.status !== 'queued')) return;
      get().updateNode(nodeId, { status: nextStatus }, false);
    };
    const latestNode = get().canvases[targetKey]?.nodes.find((n) => n.id === nodeId) ?? targetNode;
    const restoredStatus: CanvasNodeData['status'] =
      (latestNode?.data.outputAssets?.length || latestNode?.data.outputText?.trim()) ? 'completed' : 'idle';
    const fallbackStatus: CanvasNodeData['status'] =
      prevStatus === 'running' || prevStatus === 'queued' ? restoredStatus : prevStatus;
    if (handlePendingVideo(err, activeProjectId, activeCanvasId)) {
      clearOptimisticStatus(fallbackStatus);
      return;
    }
    const errorCode = classifyNodeError(err);
    const limitCode = errorCode ?? (err instanceof ApiError && err.status === 409 ? 'CANVAS_REVISION_CONFLICT' : undefined);
    const limit = limitCode ? mediaLimitMessage(limitCode, locale === 'zh-CN') ?? byokErrorMessage(limitCode, locale) : undefined;
    if (err instanceof JobCancelledError) {
      if (canUpdate) get().updateNode(nodeId, { status: restoredStatus, errorMessage: undefined, errorCode: undefined }, false);
      else clearOptimisticStatus(restoredStatus);
      return;
    }
    const detail =
      err instanceof ApiError && typeof err.body === 'object' && err.body !== null
        ? (err.body as {
            code?: string;
            reason?: string;
            modality?: ModelDescriptor['modality'];
            providerId?: string;
            providerName?: string;
            providerDisabled?: boolean;
          })
        : undefined;
    const missing = detail?.code === 'no_account_model_for_modality' && detail.modality;
    const isModelUnavailable =
      detail?.code === 'model_unavailable' || detail?.code === 'no_account_model_for_modality';
    if (isModelUnavailable) void get().refreshModels({ refresh: true });
    if (detail?.code === 'node_validation_error' && detail.reason?.startsWith('media_input_')) {
      void get().refreshCanvasMediaHealth(activeProjectId, activeCanvasId);
    }
    const msg = missing
      ? (await import('@shared/account-models')).missingAccountModelMessage(
          missing,
          locale === 'zh-CN',
          detail?.providerName ? { name: detail.providerName, disabled: detail.providerDisabled } : undefined,
        )
      : limit ?? (err instanceof Error ? err.message : 'Node execution failed');
    const workspaceError = workspaceFailure(detail?.code, msg);
    const isValidationError = detail?.code === 'node_validation_error' || workspaceError || isModelUnavailable;
    if (isValidationError || detail?.code === 'missing_provider_credentials') {
      if (canUpdate) get().updateNode(
        nodeId,
        { status: fallbackStatus, errorMessage: prevErrorMessage, errorCode: prevErrorCode, stale: prevStale, staleReason: prevStaleReason, staleSince: prevStaleSince },
        false,
      );
      else clearOptimisticStatus(fallbackStatus);
      if (detail?.code === 'missing_provider_credentials' && onTarget()) {
        promptForProvider(revision, true, detail.providerId);
      }
      get().pushToast(workspaceError ?? msg, 'warning');
      return;
    }
    if (detail?.code === 'provider_billing_open' || errorCode === 'provider_billing_open') {
      const billingMsg = getTranslations(locale).settings.providerBillingOpen;
      if (canUpdate) get().updateNode(nodeId, { status: 'error', errorMessage: billingMsg, errorCode: 'provider_billing_open' }, false);
      else clearOptimisticStatus('error');
      get().pushToast(billingMsg, 'warning');
      return;
    }
    if (err instanceof ApiError && err.status === 409) {
      clearOptimisticStatus(fallbackStatus);
      refreshRemoteCanvas(activeProjectId, activeCanvasId, true);
      get().pushToast(msg, 'warning');
      return;
    }
    if (canUpdate) get().updateNode(nodeId, { status: 'error', errorMessage: msg, errorCode }, false);
    else clearOptimisticStatus('error');
    if (errorCode === 'auth_expired' && get().accountStatus?.signedIn) {
      set({ sessionExpired: true });
    }
    get().pushToast(msg, 'error', linkBilling(err));
  }
  } finally {
    activeNodeRuns.delete(nodeRunKey);
  }
}

export async function runWorkflow(
  ctx: WorkflowActionContext,
  target: WorkflowScope,
): Promise<void> {
  const {
    store,
    signal,
    stillOnCanvas,
    prepareCanvas,
    applyRemoteCanvas,
    refreshRemoteCanvas,
    hasUnsavedChanges,
    updateJob,
    workspaceFailure,
  } = ctx;
  const get = store.getState;
  const set = store.setState;

  const { activeProjectId, activeCanvasId, locale, accountStatus, providers, models, bootstrapped } = get();
  if (!activeProjectId || !activeCanvasId) return;
  const workflowRunKey = `${activeProjectId}:${activeCanvasId}`;
  if (activeWorkflowRuns.has(workflowRunKey)) return;
  activeWorkflowRuns.add(workflowRunKey);
  try {
  get().dismissWorkflowErrors();
  const canvas = get().getActiveCanvas();
  const {
    parseWorkflowScope, workflowInputIssues, showWorkflowErrors, needsProviderSetupForWorkflow, setupProvider, reviewRow, reviewBeforeRun,
    confirmVideoSettings, evaluateNodesForRun,
    classifyNodeError, unchangedOutput, videoOrderChecks,
  } = await import('./runPreflight');
  const { handlePendingVideo, regenerationWarning, confirmVideoRegeneration } = videoOrderChecks(store, refreshRemoteCanvas);
  if (!canvas || !stillOnCanvas(canvas)) return;
  let scope: WorkflowScope;
  try {
    scope = parseWorkflowScope(target);
  } catch {
    get().pushToast(get().locale === 'zh-CN' ? '请先选择要运行的节点。' : 'Select nodes to run.', 'warning');
    return;
  }
  const activeNodes = canvas.nodes.filter(node => !isWorkflowSource(canvas, node));
  const nodeIds = 'nodeIds' in scope ? scope.nodeIds : undefined;
  const activeEntities = get().getActiveProject()?.entities;
  const mediaHealth = get().canvasMediaHealth[canvasKey(activeProjectId, activeCanvasId)];
  const requestedIds = new Set(nodeIds ?? activeNodes.map(n => n.id));
  const needsReview = canvas && activeNodes.some(n =>
    requestedIds.has(n.id) && reviewRow(canvas, n, models, requestedIds).state === 'blocked');
  const issues: WorkflowErrors['issues'] = [];
  const reportBlockedWorkflow = (reason: string) => {
    trackUiClick('canvas_run', 'run_blocked', {
      option_value: reason,
      trigger: 'run_workflow',
      work_id: activeProjectId,
    });
    return showWorkflowErrors(store, canvas, issues);
  };
  let firstValidationCode: string | undefined;
  for (const { issue } of workflowInputIssues(canvas, nodeIds, locale, activeEntities, models, mediaHealth)) {
    if (needsReview && issue.code === 'image_reference_model_conflict') continue;
    if (!issues.length) firstValidationCode = issue.code;
    issues.push(issue);
  }
  if (issues.length) return reportBlockedWorkflow(firstValidationCode || 'validation');
  const promptForProvider = (revision?: string, forceSetup = false, providerName?: string) => {
    set({
      modal: {
        kind: 'provider-setup',
        pendingAction: {
          kind: 'run-workflow',
          projectId: activeProjectId, canvasId: activeCanvasId, revision, forceSetup,
          scope, providerName,
        },
      },
    });
  };
  let providerName: string | undefined;
  if (needsProviderSetupForWorkflow(activeNodes, nodeIds, accountStatus, providers, bootstrapped, models,
    node => { providerName = setupProvider(node, providers); })) {
    promptForProvider(canvas?.revision, false, providerName);
    return;
  }
  const targetNodes = nodeIds?.length
    ? activeNodes.filter((node) => nodeIds.includes(node.id))
    : activeNodes;
  const expectedVideoSpecs: ExpectedVideoSpecs = Object.create(null);
  if (targetNodes.length > 0) {
    const plannedNodeIds = new Set(targetNodes.map(node => node.id));
    const results = await evaluateNodesForRun(store, canvas, targetNodes, selectTextModels, plannedNodeIds);
    if (!stillOnCanvas(canvas)) return;
    for (const { node: targetNode, availability } of results) {
      if (!availability.ready) {
        issues.push({ nodeId: targetNode.id, message: availability.reason });
        continue;
      }
      if (availability.videoSpec) expectedVideoSpecs[targetNode.id] = availability.videoSpec;
    }
    if (issues.length) return reportBlockedWorkflow('model_unavailable');
  }
  if (!stillOnCanvas(canvas) || (!needsReview && !await confirmVideoSettings(targetNodes, expectedVideoSpecs, locale === 'zh-CN', get().requestConfirmation))) return;
  const revision = await prepareCanvas(activeProjectId, activeCanvasId, 'run');
  if (!revision || (!needsReview && !await confirmVideoRegeneration(activeCanvasId, targetNodes))) return;
  if (!stillOnCanvas(canvas)) return;
  const confirmation = needsReview
    ? await reviewBeforeRun(
        { reviewRun: api.reviewRun, store, signal, stillOnCanvas, regenerationWarning },
        expectedVideoSpecs, canvas, scope, revision) : undefined;
  if (needsReview && !confirmation) return;
  const onTarget = () => get().activeProjectId === activeProjectId && get().activeCanvasId === activeCanvasId;
  const targetKey = canvasKey(activeProjectId, activeCanvasId);
  const clearedErrorSnapshots = new Map<
    string,
    {
      status: CanvasNodeData['status'];
      errorMessage?: string;
      errorCode?: CanvasNodeData['errorCode'];
    }
  >();
  if (onTarget() && targetNodes.length > 0) {
    const currentDoc = get().canvases[targetKey];
    if (currentDoc) {
      const targetIdSet = new Set(targetNodes.map((n) => n.id));
      let changed = false;
      const nextNodes = currentDoc.nodes.map((n) => {
        if (!targetIdSet.has(n.id)) return n;
        if (n.data.status !== 'error' && n.data.errorMessage === undefined && n.data.errorCode === undefined) {
          return n;
        }
        changed = true;
        clearedErrorSnapshots.set(n.id, {
          status: n.data.status,
          errorMessage: n.data.errorMessage,
          errorCode: n.data.errorCode,
        });
        const restoredStatus =
          n.data.status === 'error'
            ? (n.data.outputAssets?.length || n.data.outputText?.trim())
              ? 'completed'
              : 'idle'
            : n.data.status;
        return {
          ...n,
          data: {
            ...n.data,
            status: restoredStatus,
            errorMessage: undefined,
            errorCode: undefined,
          },
        };
      });
      if (changed) {
        set((state) => {
          const latest = state.canvases[targetKey];
          if (!latest || latest !== currentDoc) return state;
          return {
            canvases: {
              ...state.canvases,
              [targetKey]: { ...latest, nodes: nextNodes },
            },
          };
        });
      }
    }
  }
  const rollbackClearedErrors = () => {
    if (clearedErrorSnapshots.size === 0 || !onTarget()) return;
    const onlyStatus = hasUnsavedChanges(targetKey);
    set((state) => {
      const latest = state.canvases[targetKey];
      if (!latest) return state;
      let restored = false;
      const nextNodes = latest.nodes.map((n) => {
        const snap = clearedErrorSnapshots.get(n.id);
        if (!snap) return n;
        restored = true;
        return {
          ...n,
          data: onlyStatus
            ? { ...n.data, status: snap.status }
            : { ...n.data, status: snap.status, errorMessage: snap.errorMessage, errorCode: snap.errorCode },
        };
      });
      if (!restored) return state;
      return {
        canvases: {
          ...state.canvases,
          [targetKey]: { ...latest, nodes: nextNodes },
        },
      };
    });
  };
  try {
    const res = await api.runWorkflow(activeProjectId, activeCanvasId, scope, revision, accountStatus?.accountScope, expectedVideoSpecs, ...(confirmation ? [confirmation] : []));
    if (res.canvas) {
      applyRemoteCanvas(activeProjectId, activeCanvasId, res.canvas);
      if (res.job?.status === 'completed' && get().activeProjectId === activeProjectId &&
          get().activeCanvasId === activeCanvasId) {
        const results = new Map(res.canvas.nodes.map(node => [node.id, node.data]));
        const count = targetNodes.filter(node => {
          const result = results.get(node.id);
          return result && result.lastJobId !== node.data.lastJobId && unchangedOutput(node.data, result);
        }).length;
        if (count) get().pushToast(locale === 'zh-CN'
          ? `重新生成后，${count} 个节点的内容无变化`
          : `Regenerated. Content unchanged for ${count} ${count === 1 ? 'node' : 'nodes'}.`, 'info');
      }
    }
    if (res.job) updateJob(res.job);
    if (res.job?.status === 'error' && res.job.error) {
      const jobErrorCode = res.job.errorCode ?? classifyNodeError(res.job.error);
      const friendly = jobErrorCode
        ? mediaLimitMessage(jobErrorCode, locale === 'zh-CN') ?? byokErrorMessage(jobErrorCode, locale)
        : undefined;
      get().pushToast(friendly ?? res.job.error, jobErrorCode === 'provider_billing_open' ? 'warning' : 'error');
    }
    void get().refreshProjectAssets(activeProjectId);
    void get().refreshProjects();
  } catch (err) {
    if (err instanceof JobCancelledError) return;
    if (handlePendingVideo(err, activeProjectId, activeCanvasId)) return;
    const errorCode = classifyNodeError(err);
    const limitCode = errorCode ?? (err instanceof ApiError && err.status === 409 ? 'CANVAS_REVISION_CONFLICT' : undefined);
    const limit = limitCode ? mediaLimitMessage(limitCode, locale === 'zh-CN') ?? byokErrorMessage(limitCode, locale) : undefined;
    const msg = limit ?? (err instanceof Error ? err.message : 'Workflow failed');
    const detail =
      err instanceof ApiError && typeof err.body === 'object' && err.body !== null
        ? (err.body as {
            code?: string;
            reason?: string;
            modality?: ModelDescriptor['modality'];
            providerId?: string;
            providerName?: string;
            providerDisabled?: boolean;
          })
        : undefined;
    const workspaceError = workspaceFailure(detail?.code, msg);
    if (workspaceError) {
      rollbackClearedErrors();
      return get().pushToast(workspaceError, 'warning');
    }
    if (detail?.code === 'provider_billing_open' || errorCode === 'provider_billing_open') {
      rollbackClearedErrors();
      get().pushToast(getTranslations(locale).settings.providerBillingOpen, 'warning');
      return;
    }
    if (err instanceof ApiError && err.status === 409) {
      rollbackClearedErrors();
      refreshRemoteCanvas(activeProjectId, activeCanvasId, true);
      get().pushToast(msg, 'warning');
      return;
    }
    if (detail?.code === 'node_validation_error') {
      rollbackClearedErrors();
      if (typeof detail.reason === 'string' && detail.reason.startsWith('media_input_')) {
        void get().refreshCanvasMediaHealth(activeProjectId, activeCanvasId);
      }
      get().pushToast(msg, 'warning');
      return;
    }
    if (detail?.code === 'model_unavailable' || detail?.code === 'no_account_model_for_modality') {
      rollbackClearedErrors();
      void get().refreshModels({ refresh: true });
      const workflowMsg =
        detail.code === 'no_account_model_for_modality' && detail.modality
          ? (await import('@shared/account-models')).missingAccountModelMessage(
              detail.modality,
              locale === 'zh-CN',
              detail.providerName ? { name: detail.providerName, disabled: detail.providerDisabled } : undefined,
            )
          : msg;
      get().pushToast(workflowMsg, 'warning');
      return;
    }
    if (detail?.code === 'missing_provider_credentials') {
      rollbackClearedErrors();
      if (get().activeProjectId === activeProjectId && get().activeCanvasId === activeCanvasId) {
        promptForProvider(revision, true, detail.providerId === 'volcengine-ark' ? 'Volcengine Ark' : undefined);
      }
      get().pushToast(msg, 'warning');
      return;
    }
    get().pushToast(msg, 'error', linkBilling(err));
  }
  } finally {
    activeWorkflowRuns.delete(workflowRunKey);
  }
}

export async function recoverVideoOrder(
  ctx: WorkflowActionContext,
  orderId: string,
): Promise<void> {
  const { store, applyRemoteCanvas, flushBeforeMutation } = ctx;
  const get = store.getState;
  const project = get().getActiveProject();
  const order = project?.videoOrders?.find(o => o.id === orderId);
  if (!project || !order || !await flushBeforeMutation(project.id, order.canvasId)) return;
  const copy = (await import('../i18n/video-orders')).videoOrders[get().locale];
  try {
    const result = await api.recoverVideoOrder(project.id, orderId);
    if (result.canvas) {
      applyRemoteCanvas(project.id, order.canvasId, result.canvas);
      void get().refreshProjectAssets(project.id);
    }
    if (result.status === 'pending') {
      get().pushToast(result.waitTimedOut === 'needs_reconciliation' ? copy.reconciling : copy.processing, 'info');
    } else if (result.status === 'failed') {
      get().pushToast(copy.failed, 'warning');
    } else if (result.status === 'saved') {
      get().pushToast(copy.recovered, 'success');
    } else {
      get().pushToast(copy.recoveryError, 'warning');
    }
  } catch (err) {
    get().pushToast(err instanceof Error ? err.message : copy.recoveryError, 'error');
  } finally {
    void get().refreshProjects();
  }
}

export async function recoverImageOrder(ctx: WorkflowActionContext, orderId: string): Promise<void> {
  const { store, applyRemoteCanvas, flushBeforeMutation } = ctx;
  const get = store.getState;
  const project = get().getActiveProject();
  const order = project?.imageOrders?.find(o => o.id === orderId);
  if (!project || !order || !await flushBeforeMutation(project.id, order.canvasId)) return;
  const copy = getTranslations(get().locale).settings;
  try {
    const result = await api.recoverImageOrder(project.id, orderId);
    if (result.canvas) { applyRemoteCanvas(project.id, order.canvasId, result.canvas); void get().refreshProjectAssets(project.id); }
    if (result.status === 'pending') get().pushToast(copy.imageProcessing, 'info');
    else if (result.status === 'failed') get().pushToast(copy.imageFailed, 'warning');
    else if (result.status === 'saved') get().pushToast(copy.imageRecovered, 'success');
    else get().pushToast(copy.imageRecoveryError, 'warning');
  } catch (err) {
    get().pushToast(err instanceof Error ? err.message : copy.imageRecoveryError, 'error');
  } finally {
    void get().refreshProjects();
  }
}

export async function cancelJob(
  ctx: WorkflowActionContext,
  jobId: string,
): Promise<void> {
  const { store } = ctx;
  const get = store.getState;
  const set = store.setState;
  try {
    const job = get().jobs.find(j => j.id === jobId);
    if (!job) return;
    const wasQueued = job.status === 'queued';
    const res = await api.cancelJob(jobId, job.projectId);
    if (res.job) {
      set((state) => ({
        jobs: state.jobs.map((j) => {
          if (j.id !== jobId) return j;
          if (typeof res.job!.seq === 'number' && typeof j.seq === 'number' && res.job!.seq < j.seq) {
            return j;
          }
          return res.job!;
        }),
      }));
    }
    if (!res.ok) return;
    const copy = (await import('../i18n/video-orders')).videoOrders[get().locale];
    const cancelledJob = res.job ?? job;
    if (cancelledJob.kind === 'workflow') {
      const summary = res.job?.cancelledSummary;
      if (summary) {
        const { cancelledQueued, stoppedDispatched } = summary;
        if (stoppedDispatched === 0) {
          get().pushToast(
            cancelledQueued > 0
              ? copy.workflowCancelledQueuedToast
              : copy.workflowCancelledNoChargeToast,
            'info',
          );
        } else if (cancelledQueued > 0) {
          get().pushToast(copy.workflowCancelledMixedToast(cancelledQueued, stoppedDispatched), 'warning');
          void get().refreshProjects();
        } else {
          get().pushToast(copy.workflowCancelledDispatchedToast(stoppedDispatched), 'warning');
          void get().refreshProjects();
        }
        return;
      }
    }
    const task = res.job?.videoTask;
    if (wasQueued && !res.job?.videoDispatch && !task) {
      get().pushToast(copy.queuedCancelledToast, 'info');
    } else if (res.job?.videoDispatch?.status === 'stopped') {
      get().pushToast(copy.stoppedDuringSubmit(res.job.videoDispatch.workspaceId || copy.original), 'warning');
    } else if (task) {
      get().pushToast(copy.stoppedToast(task.workspaceId || copy.original), 'warning');
      void get().refreshProjects();
    } else {
      get().pushToast(get().locale === 'zh-CN' ? '已取消任务' : 'Job cancelled', 'info');
    }
  } catch (err) {
    get().pushToast(err instanceof Error ? err.message : 'Failed to cancel job', 'error');
  }
}

// Refresh and Run From Here expand a selection implicitly. Keep deliberate
// node selections exact, but flag additional branches before these shortcuts.
function confirmOtherBranches(state: AppState, canvas: CanvasDocument, ids: string[]) {
  const branches = getDirectorBranches(canvas.nodes, canvas.edges);
  if (!branches) return true;
  const count = ids.filter(id => branches.other.has(id)).length;
  return !count || state.requestConfirmation(getTranslations(state.locale).app.runOtherBranches(count));
}

export async function runExpandedWorkflow(ctx: WorkflowActionContext, canvas: CanvasDocument, nodeId?: string) {
  const state = ctx.store.getState();
  const ids = nodeId === undefined ? getStaleNodeIds(canvas.nodes) : findDownstreamNodeIds(canvas.edges, [nodeId]);
  if (nodeId === undefined && !ids.length) {
    state.pushToast(getTranslations(state.locale).app.noStaleNodes, 'info');
    return;
  }
  if (await confirmOtherBranches(state, canvas, ids) && ctx.stillOnCanvas(canvas)) {
    await ctx.store.getState().runWorkflow({ nodeIds: nodeId === undefined ? ids : [nodeId, ...ids] });
  }
}
