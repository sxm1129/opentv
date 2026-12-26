import { AiapbotPortalLink } from '../common/AiapbotPortalLink';
import { ModalDialog, ModalTitle } from './ModalDialog';
import { useEffect, useState } from 'react';
import RiCloseLine from 'open-design-ui/icons/close-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type {
  AgentExecutionMode,
  AgentPermissionMode,
  AspectRatio,
  MentionItem,
  NodeType,
} from '@shared/types';
import { aiapbotProviderReady } from '@shared/aiapbot-models';
import type { WorkflowScope } from '@shared/workflow-scope';
import { navigateApp } from '../../router/navigation';
import { buildWorkspacePath } from '../../router/paths';
import { resolveAgentSend, setupModelId, setupSession, watchHomeSetup, type SetupDraft, type SetupLocation } from '../../store/agentSend';
import type { AgentTurnInput } from '../../api/client';
import { maasCopy } from '../../i18n/maas';
import { isMaasOnly, useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { formatUserError } from '../../utils/errorDisplay';
import { isOpenDesignAccountEnabled, needsProviderSetupForAgent } from '../../utils/providerReadiness';
import { createTrackingEntryId, trackUiClick } from '../../tracking/tracert';
import { useElementViewed } from '../../tracking/useElementViewed';

export type ProviderSetupPendingAction = ({ projectId: string; canvasId: string; revision?: string } & (
  | {
      kind: 'run-node';
      nodeId: string;
      overrides?: Record<string, unknown>;
      nodeType?: NodeType;
      nodeTitle?: string;
      providerName?: string;
      forceSetup?: boolean;
    }
  | {
      kind: 'run-workflow';
      scope: WorkflowScope;
      providerName?: string;
      forceSetup?: boolean;
    }))
  | {
      kind: 'home-launch';
      draftId?: string;
      draft: SetupDraft;
      files?: File[];
      agentId: string;
      modelId?: string;
      reasoning?: string;
      mode?: AgentExecutionMode;
      permissionMode?: AgentPermissionMode;
      aspectRatio?: AspectRatio;
      mentions?: MentionItem[];
      onAccepted?: () => void;
    }
  | {
      kind: 'agent-message';
      projectId: string;
      canvasId: string;
      revision?: string;
      delivery?: 'turn' | 'message';
      sessionId?: string;
      originSessionId?: string;
      originScope: string;
      rememberSession: (sessionId: string) => void;
      draft: SetupDraft;
      agentId: string;
      onAccepted?: () => void;
      modelId?: string;
    };

interface ProviderSetupModalProps {
  pendingAction?: ProviderSetupPendingAction;
}

export function ProviderSetupModal({ pendingAction }: ProviderSetupModalProps) {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const mc = maasCopy(locale);
  const maasOnly = useAppStore(isMaasOnly);
  const isZh = locale === 'zh-CN';
  const accountStatus = useAppStore((s) => s.accountStatus);
  const waitingOAuth = useAppStore(s => s.loginPolling);
  const canLogin = useAppStore(s => s.canLogin);
  const providers = useAppStore((s) => s.providers);
  const models = useAppStore((s) => s.models);
  const loginOpenDesign = useAppStore((s) => s.loginOpenDesign);
  const saveProvider = useAppStore((s) => s.saveProvider);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeModal = useAppStore((s) => s.closeModal);
  const runNode = useAppStore((s) => s.runNode);
  const runWorkflow = useAppStore((s) => s.runWorkflow);
  const createProject = useAppStore((s) => s.createProject);
  const startAgentTurn = useAppStore((s) => s.startAgentTurn);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const pushToast = useAppStore((s) => s.pushToast);
  const activeProjectId = useAppStore((s) => s.activeProjectId);

  const [entryId] = useState<string>(() => createTrackingEntryId());
  const setupTrigger =
    pendingAction?.kind === 'home-launch'
      ? 'home_launch'
      : pendingAction?.kind === 'agent-message'
        ? 'agent_message'
        : pendingAction?.kind === 'run-node'
          ? 'run_node'
          : pendingAction?.kind === 'run-workflow'
            ? 'run_workflow'
            : 'manual';
  const setupWorkId =
    pendingAction && 'projectId' in pendingAction ? pendingAction.projectId : activeProjectId ?? undefined;
  const [viewKey] = useState<string>(() => `provider_setup:${setupTrigger}:${entryId}`);

  useElementViewed(true, viewKey, 'provider_setup', 'modal', {
    trigger: setupTrigger,
    hook_id: 'provider_setup_gate',
    entry_id: entryId,
    ...(setupWorkId ? { work_id: setupWorkId } : {}),
  });

  const dismissWithTracking = () => {
    if (resuming || savingKey) return;
    trackUiClick('provider_setup', 'dismiss', {
      trigger: setupTrigger,
      hook_id: 'provider_setup_gate',
      entry_id: entryId,
      ...(setupWorkId ? { work_id: setupWorkId } : {}),
    });
    closeModal();
  };

  const [signingIn, setSigningIn] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [aiapbotKeyInput, setAiapbotKeyInput] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [aiapbotKeySaved, setAiapbotKeySaved] = useState(false);
  // Keep a created project/session for an explicit retry after a rejected turn.
  const [homeRetry, setHomeRetry] = useState<SetupLocation & { submission?: AgentTurnInput }>();
  const replay = pendingAction?.kind === 'agent-message' || pendingAction?.kind === 'home-launch' ? pendingAction : undefined;
  const modelsStatus = useAppStore(s => s.modelsStatus);
  const location = replay?.kind === 'agent-message' ? replay : homeRetry;
  const modelId = useAppStore(s => replay && setupModelId(s, replay, location));
  const changed = modelId === null;
  const failedModels = !!replay && modelsStatus === 'error';
  const loadingModels = !!replay && (modelsStatus === 'loading' || modelsStatus === 'idle');
  const blocked = !!replay && !modelId;
  const [wasSignedInOnOpen] = useState(() => isOpenDesignAccountEnabled(accountStatus, providers));
  const [initialCheckedAt] = useState(() => accountStatus?.checkedAt);
  const [signInInitiated, setSignInInitiated] = useState(false);

  // Keep global shortcuts (Escape, Cmd/Ctrl+,) from dismissing or replacing
  // the modal while a replay is in flight, and route normal Escape through handleDismiss
  // so keyboard dismissals record the same dismiss event as clicking Close/backdrop.
  useEffect(() => {
    const guard = (e: KeyboardEvent) => {
      const isMod = e.metaKey || e.ctrlKey;
      if (resuming || savingKey) {
        if (e.key === 'Escape' || (isMod && e.key === ',')) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        trackUiClick('provider_setup', 'dismiss', {
          trigger: setupTrigger,
          hook_id: 'provider_setup_gate',
          entry_id: entryId,
          ...(setupWorkId ? { work_id: setupWorkId } : {}),
        });
        closeModal();
      }
    };
    window.addEventListener('keydown', guard, true);
    return () => window.removeEventListener('keydown', guard, true);
  }, [closeModal, entryId, resuming, savingKey, setupTrigger, setupWorkId]);

  const forceSetup =
    pendingAction && 'forceSetup' in pendingAction && Boolean(pendingAction.forceSetup);
  const openDesignReady = isOpenDesignAccountEnabled(accountStatus, providers);
  const reauthenticated =
    openDesignReady &&
    (!wasSignedInOnOpen ||
      (signInInitiated && !signingIn && accountStatus?.checkedAt !== initialCheckedAt));
  const providerName = pendingAction && 'providerName' in pendingAction ? pendingAction.providerName : undefined;
  const ark = providerName === 'Volcengine Ark';
  const keyOnlyProvider = maasOnly || ark || providerName === 'Aiapbot';
  const isSignedIn = !keyOnlyProvider && (!forceSetup || reauthenticated) && openDesignReady;
  const aiapbotReady = providers.some(aiapbotProviderReady);
  const maasLoadingModels = maasOnly && (modelsStatus === 'loading' || modelsStatus === 'idle');
  const aiapbotCatalogPending = !!replay && aiapbotReady && (loadingModels || failedModels);
  const byokReady = (pendingAction?.kind === 'agent-message' || pendingAction?.kind === 'home-launch') &&
    providers.length > 0 && !!accountStatus &&
    (aiapbotCatalogPending || !needsProviderSetupForAgent(pendingAction.agentId, accountStatus, providers, true, models));
  const maasReady = maasOnly && aiapbotReady && (!forceSetup || aiapbotKeySaved) && (!replay || !blocked || loadingModels || failedModels);
  const ready = isSignedIn || byokReady || maasReady;
  const showLocalH3Shortcut =
    !pendingAction ||
    pendingAction.kind === 'run-workflow' ||
    (pendingAction.kind === 'run-node' && pendingAction.nodeType === 'video');

  const handleSaveInlineAiapbotKey = async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingKey || resuming) return;
    const trimmed = aiapbotKeyInput.trim();
    if (!trimmed) {
      setKeyError(mc.keyEmptyError);
      return;
    }
    setKeyError(null);
    setSavingKey(true);
    try {
      const check = await useAppStore.getState().testProvider('aiapbot', { apiKey: trimmed });
      if (!check.ok) {
        setKeyError(formatUserError(check.message || mc.keyEmptyError, locale));
        return;
      }
      await saveProvider({ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, apiKey: trimmed });
      await useAppStore.getState().refreshModels({ refresh: true, manual: true });
      setAiapbotKeyInput('');
      setAiapbotKeySaved(true);
      pushToast(mc.keySavedReady, 'success');
    } catch (err) {
      setKeyError(formatUserError(err, locale));
    } finally {
      setSavingKey(false);
    }
  };

  const handleOpenDesignSignIn = async () => {
    setSignInInitiated(true);
    setSigningIn(true);
    try {
      await loginOpenDesign({ hookId: 'provider_setup_gate', entryId });
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : isZh ? '启动登录失败' : 'Failed to start sign-in',
        'error',
      );
    } finally {
      setSigningIn(false);
    }
  };

  const handleContinueGenerate = async () => {
    if (resuming || blocked || maasLoadingModels) return;
    trackUiClick('provider_setup', 'continue_after_ready', {
      trigger: setupTrigger,
      hook_id: 'provider_setup_gate',
      entry_id: entryId,
      ...(setupWorkId ? { work_id: setupWorkId } : {}),
    });
    if (!pendingAction) {
      closeModal();
      return;
    }

    try {
      const current = useAppStore.getState();
      if (pendingAction.kind !== 'home-launch' && (current.activeProjectId !== pendingAction.projectId || current.activeCanvasId !== pendingAction.canvasId ||
          current.getActiveCanvas()?.revision !== pendingAction.revision)) {
        closeModal();
        pushToast(isZh ? '画布已改变，请确认后重新运行。' : 'Canvas changed. Check your target before running again.', 'warning');
        return;
      }
      if (pendingAction.kind === 'run-node') {
        closeModal();
        await runNode(pendingAction.nodeId, pendingAction.overrides);
        return;
      }
      if (pendingAction.kind === 'run-workflow') {
        closeModal();
        await runWorkflow(pendingAction.scope);
        return;
      }
      if (!modelId) return;
      setResuming(true);
      const home = pendingAction.kind === 'home-launch';
      let destination = location;
      if (!destination) {
        const prompt = pendingAction.draft.content;
        const project = await createProject({
          name: prompt.replace(/\s+/g, ' ').slice(0, 18) || t.app.newProject,
          kind: 'short-drama',
          aspectRatio: (pendingAction.kind === 'home-launch' ? pendingAction.aspectRatio : undefined) ?? useAppStore.getState().defaultAspectRatio,
          description: prompt,
          initialPrompt: prompt,
          draftId: home ? pendingAction.draftId : undefined,
        });
        destination = { projectId: project.id, canvasId: project.activeCanvasId };
        setHomeRetry(destination);
      }
      const { projectId, canvasId } = destination;
      const state = useAppStore.getState();
      if (setupModelId(state, pendingAction, destination) !== modelId) {
        pushToast(t.agentFeedback.sendFailed, 'warning');
        return;
      }
      const expected = setupSession(state, destination);
      const explicitSettings = pendingAction.draft.explicitSettings;
      const sanitizedDraft = home && explicitSettings?.modelId && explicitSettings.modelId !== modelId
        ? { ...pendingAction.draft, explicitSettings: { ...explicitSettings, modelId: undefined } }
        : pendingAction.draft;
      const draft = { ...sanitizedDraft, canvasId, modelId, agentId: pendingAction.agentId };
      const target = await resolveAgentSend(projectId, canvasId, expected, draft, {
        implicitModelId: modelId, launchAgentId: home ? pendingAction.agentId : undefined,
        resumeRevision: home ? undefined : pendingAction.revision,
      });
      if (!target) {
        pushToast(t.agentFeedback.sendFailed, 'warning');
        return;
      }
      if (home) setHomeRetry({ projectId, canvasId, sessionId: target.session.id, submission: draft });
      else pendingAction.rememberSession(target.session.id);
      const accepted = !home && pendingAction.delivery === 'message'
        ? await sendAgentMessage(projectId, target.session.id, draft, pendingAction.onAccepted, target.revision)
        : await startAgentTurn(projectId, target.session.id, draft, { resumeRevision: target.revision, retryOf: homeRetry?.submission });
      if (!accepted) return;
      pendingAction.onAccepted?.();
      closeModal();
      if (home) {
        state.setAgentDock('sidebar');
        navigateApp(buildWorkspacePath(projectId, 'canvas', canvasId));
      }
    } catch (err) {
      pushToast(
        err instanceof Error
          ? err.message
          : isZh
            ? '继续执行失败，请重试'
            : 'Failed to continue. Please try again.',
        'error',
      );
    } finally {
      setResuming(false);
    }
  };

  const modalTitle = ready && !isSignedIn ? t.agentFeedback.providerReady : isSignedIn
    ? isZh
      ? '已登录 OpenDesign'
      : 'Signed in to OpenDesign'
    : pendingAction?.kind === 'home-launch'
      ? isZh
        ? '登录后开始创作'
        : 'Sign in to start creating'
      : pendingAction?.kind === 'agent-message'
        ? isZh
          ? '登录后继续对话'
          : 'Sign in to continue'
        : pendingAction?.kind === 'run-workflow'
          ? isZh
            ? '登录后运行工作流'
            : 'Sign in to run workflow'
          : pendingAction?.kind === 'run-node'
            ? isZh
              ? '登录后运行当前节点'
              : 'Sign in to run this node'
            : isZh
              ? '连接模型以开始创作'
              : 'Connect models to start creating';

  const targetSummary =
    pendingAction?.kind === 'run-workflow'
      ? 'nodeIds' in pendingAction.scope
        ? isZh ? `指定的 ${pendingAction.scope.nodeIds.length} 个节点` : `${pendingAction.scope.nodeIds.length} specified nodes`
        : isZh ? '当前整集工作流' : 'Current workflow'
      : pendingAction?.kind === 'home-launch'
        ? isZh
          ? '你的创作指令'
          : 'your prompt'
        : pendingAction?.kind === 'agent-message'
          ? isZh
            ? '你的对话指令'
            : 'your message'
          : pendingAction?.nodeTitle
            ? isZh
              ? `节点「${pendingAction.nodeTitle}」`
              : `"${pendingAction.nodeTitle}"`
            : isZh
              ? '当前节点'
              : 'the current node';

  const secondaryDismissLabel =
    !pendingAction || pendingAction.kind === 'home-launch'
      ? isZh
        ? '返回首页'
        : 'Back to Home'
      : isZh
        ? '先回画布看看'
        : 'Back to Canvas';

  const modalSubtitle = ready
    ? pendingAction
      ? isZh
        ? `${targetSummary}已保留，确认后将立即继续。`
        : `We kept ${targetSummary}. Confirm below to continue right away.`
      : isZh
        ? '账号已连接，现在可以随时调用多模态模型。'
        : 'Your account is connected. You can run multimodal models anytime.'
    : pendingAction
      ? isZh
        ? `完成登录后将保留${targetSummary}，可直接继续运行。`
        : `Sign in to keep ${targetSummary} and continue right away.`
      : isZh
        ? '登录账号即可直接调用创作模型，无需手动配置密钥。'
        : 'Sign in to run creative models right away without managing keys.';

  return (
    <ModalDialog
      onDismiss={dismissWithTracking}
      onSettingsShortcut={() => {
        if (pendingAction?.kind === 'home-launch') watchHomeSetup(useAppStore.getState().modal);
        openSettings();
      }}
      className="otv-modal otv-setup-modal"
      testId="provider-setup-modal"
      busy={resuming || savingKey}
    >
        <div className="otv-modal-header otv-setup-header">
          <div className="otv-setup-header-text">
            <ModalTitle id="provider-setup-title" className="otv-modal-title otv-setup-title">
              {maasOnly && !ready
                ? mc.setupTitle
                : providerName && !ready
                ? isZh ? `请配置${ark ? '火山方舟（Volcengine Ark）' : providerName} API Key` : `Set up your ${providerName} API key`
                : modalTitle}
            </ModalTitle>
            <p className="otv-setup-subtitle">{maasOnly && !ready
              ? mc.setupSubtitle
              : providerName && !ready
              ? isZh ? `${targetSummary}的参数已保留。请在模型供应商设置中启用该渠道并填写密钥，再运行原节点。`
                : `Your settings for ${targetSummary} are saved. Enable the provider and add its key, then retry.`
              : ready && blocked
                ? changed ? t.agentFeedback.destinationChanged
                  : failedModels ? t.agentFeedback.modelsFailed
                  : loadingModels ? t.app.loading : t.app.modelSelectionUnavailable
                : modalSubtitle}</p>
            {(maasOnly || providerName === 'Aiapbot') && !isSignedIn && <AiapbotPortalLink />}
          </div>
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={resuming || savingKey}
            aria-label={t.app.close}
            icon={<RiCloseLine size={16} aria-hidden="true" />}
            onClick={dismissWithTracking}
          />
        </div>

        <div className="otv-modal-body otv-setup-body">
          {ready ? (
            <div className="otv-setup-ready" data-testid="provider-setup-ready">
              <div className="otv-setup-ready-account">
                <span className="otv-badge otv-badge-success">
                  {isSignedIn ? t.app.signedIn : maasOnly ? mc.accountReadyBadge : t.app.localKeys}
                </span>
                <strong className="otv-setup-ready-name">
                  {isSignedIn && (accountStatus?.displayName || accountStatus?.email || 'OpenDesign Cloud')}
                </strong>
              </div>
              <div className="otv-setup-ready-actions">
                {failedModels && !changed && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    disabled={resuming}
                    onClick={() => void useAppStore.getState().refreshModels({ refresh: true, manual: true })}
                    data-testid="provider-setup-reload-btn"
                  >
                    {t.agentFeedback.reloadModels}
                  </Button>
                )}
                {maasOnly && blocked && !loadingModels && !changed && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    disabled={resuming}
                    onClick={() => {
                      if (pendingAction?.kind === 'home-launch') watchHomeSetup(useAppStore.getState().modal);
                      else if (pendingAction?.kind !== 'agent-message') closeModal();
                      openSettings('providers');
                    }}
                    data-testid="provider-setup-reconfigure-key-btn"
                  >
                    <span>{mc.configureKey}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  loading={resuming || loadingModels || maasLoadingModels}
                  aria-busy={resuming || loadingModels || maasLoadingModels}
                  disabled={blocked || resuming || maasLoadingModels}
                  onClick={() => void handleContinueGenerate()}
                  data-testid="provider-setup-continue-btn"
                >
                  <span>
                    {pendingAction
                      ? isZh
                        ? '确认并继续'
                        : 'Confirm & Continue'
                      : isZh
                        ? '开始使用'
                        : 'Done'}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={resuming}
                  onClick={dismissWithTracking}
                >
                  <span>{secondaryDismissLabel}</span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              {maasOnly && (
                <form
                  className="otv-setup-primary"
                  data-testid="provider-setup-inline-key-form"
                  onSubmit={(e) => void handleSaveInlineAiapbotKey(e)}
                >
                  <div className="otv-setup-primary-actions">
                    <input
                      type="password"
                      className="otv-input"
                      autoComplete="off"
                      aria-label={mc.inlineKeyLabel}
                      placeholder={mc.inlineKeyPlaceholder}
                      value={aiapbotKeyInput}
                      disabled={savingKey}
                      onChange={(e) => {
                        setAiapbotKeyInput(e.target.value);
                        if (keyError) setKeyError(null);
                      }}
                      data-testid="provider-setup-aiapbot-key-input"
                    />
                    {keyError && (
                      <p className="otv-setup-alt-sub" role="alert" style={{ color: 'var(--otv-danger)' }}>
                        {keyError}
                      </p>
                    )}
                    <Button
                      type="submit"
                      variant="primary"
                      size="md"
                      className="w-full"
                      loading={savingKey}
                      disabled={savingKey}
                      data-testid="provider-setup-save-key-btn"
                    >
                      <span>{savingKey ? mc.savingKey : mc.saveAndContinue}</span>
                    </Button>
                    <p className="otv-setup-primary-hint">{mc.setupHint}</p>
                  </div>
                </form>
              )}

              {/* Primary Path: OpenDesign Account (flat on modal surface, no nested box) */}
              {!keyOnlyProvider && <div
                className="otv-setup-primary"
                data-testid="provider-setup-opendesign-card"
              >
                <div className="otv-setup-primary-actions">
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    className="w-full"
                    disabled={!canLogin}
                    title={canLogin ? undefined : t.app.hostSignInUnavailable}
                    loading={signingIn}
                    onClick={() => void handleOpenDesignSignIn()}
                    data-testid="provider-setup-signin-btn"
                  >
                    <span>
                      {waitingOAuth
                        ? isZh
                          ? '等待浏览器完成登录…'
                          : 'Waiting for browser sign-in…'
                        : isZh
                          ? '一键登录 OpenDesign'
                          : 'Sign in with OpenDesign'}
                    </span>
                  </Button>

                  <p className="otv-setup-primary-hint">
                    {isZh
                      ? '免配 Key，1 个账号调用全模态模型，可随时与自有 Key 混用'
                      : 'Zero-key access to all modalities; mix with your own keys anytime.'}
                  </p>
                </div>
              </div>}

              {/* Secondary Paths */}
              {!keyOnlyProvider && <div className="otv-setup-divider" role="separator">
                <span>{isZh ? '或其他方法' : 'Or use another option'}</span>
              </div>}

              <div className="otv-setup-alt-list">
                <div className="otv-setup-alt-row" data-testid="provider-setup-byok-card">
                  <div className="otv-setup-alt-info">
                    <span className="otv-setup-alt-title">
                      {maasOnly ? mc.openAdvancedProviders : isZh ? '自带 API Key（BYOK）' : 'Bring Your Own Key (BYOK)'}
                    </span>
                    <p className="otv-setup-alt-sub">
                      {maasOnly
                        ? mc.openAdvancedProvidersSub
                        : isZh
                          ? '密钥仅存本机，按所选模型商原价直连计费'
                          : 'Keys stay on your machine; billed directly by your model provider'}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={savingKey}
                    onClick={() => {
                      trackUiClick('provider_setup', 'open_byok', {
                        trigger: setupTrigger,
                        hook_id: 'provider_setup_gate',
                        entry_id: entryId,
                        ...(setupWorkId ? { work_id: setupWorkId } : {}),
                      });
                      if (pendingAction?.kind === 'home-launch') watchHomeSetup(useAppStore.getState().modal);
                      else if (pendingAction?.kind !== 'agent-message') closeModal();
                      openSettings('providers');
                    }}
                    data-testid="provider-setup-byok-btn"
                  >
                    <span>{isZh ? '去配置' : 'Configure'}</span>
                  </Button>
                </div>

                {(!keyOnlyProvider || maasOnly) && showLocalH3Shortcut && (
                  <div className="otv-setup-alt-row">
                    <div className="otv-setup-alt-info">
                      <span className="otv-setup-alt-title">
                        {isZh ? '本机运行视频模型' : 'Run video model locally'}
                      </span>
                      <p className="otv-setup-alt-sub">
                        {isZh
                          ? '需独立显卡或 Apple Silicon，本地推理免云端费用'
                          : 'Requires a local GPU or Apple Silicon; no cloud API fee'}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={savingKey}
                      onClick={() => {
                        trackUiClick('provider_setup', 'open_local_h3', {
                          trigger: setupTrigger,
                          hook_id: 'provider_setup_gate',
                          entry_id: entryId,
                          ...(setupWorkId ? { work_id: setupWorkId } : {}),
                        });
                        closeModal();
                        openSettings('local-h3');
                      }}
                      data-testid="provider-setup-local-h3-btn"
                    >
                      <span>{isZh ? '去启用' : 'Set up'}</span>
                    </Button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
    </ModalDialog>
  );
}
