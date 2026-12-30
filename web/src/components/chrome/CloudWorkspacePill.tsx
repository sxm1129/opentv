import { use, useEffect, useRef, useState } from 'react';
import RiChat3Line from 'open-design-ui/icons/chat-3-line';
import RiCloudLine from 'open-design-ui/icons/cloud-line';
import RiKeyboardBoxLine from 'open-design-ui/icons/keyboard-box-line';
import RiLogoutBoxRLine from 'open-design-ui/icons/logout-box-r-line';
import RiPaletteLine from 'open-design-ui/icons/palette-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiSettings3Line from 'open-design-ui/icons/settings-3-line';
import RiTranslate2 from 'open-design-ui/icons/translate-2';
import { Avatar } from 'open-design-ui/avatar';
import { Button } from 'open-design-ui/button';
import { DarkMode } from 'open-design-ui/dark-mode';
import { Divider } from 'open-design-ui/divider';
import { IconButton } from 'open-design-ui/icon-button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from 'open-design-ui/popover';
import { getCloudSession, listCloudWorkspaces, switchCloudWorkspace, type CloudWorkspaceSummary } from '../../api/cloud';
import { abortJobRequests } from '../../api/job-poll';
import { closeAllApiEvents } from '../../api/sse';
import { registerCloudAuthCleanup, setCloudCsrfToken } from '../../api/transport';
import { cloudCopy } from '../../i18n/cloud';
import { PortalContainer } from '../../productRoot';
import { clearCloudLocalDrafts, cloudSessionToAccountStatus, formatMicroCnyDisplay, performCloudLogout, useCloudSession } from '../../store/cloudSession';
import { cancelAllCanvasSaves } from '../../store/canvasSaves';
import { useAppStore } from '../../store/useAppStore';
import { clearLastAgentSelection } from '../../store/preferences';

export async function confirmCloudWorkspaceLeave(): Promise<boolean> {
  const state = useAppStore.getState();
  if (!state.canvasSaves?.hasUnsavedChanges?.()) return true;
  return state.confirmCanvasLeave();
}

export function clearTenantMemory() {
  cancelAllCanvasSaves?.();
  closeAllApiEvents();
  clearLastAgentSelection();
  const state = useAppStore.getState();
  state.runReview?.finish?.();
  state.confirmation?.finish?.(false);
  for (const toast of state.toasts) state.dismissToast(toast.id);
  useAppStore.setState({
    projects: [],
    openProjectIds: [],
    projectsLoaded: false,
    canvases: {},
    sessions: {},
    activeSessionId: {},
    agentTasks: [],
    rejectedTurns: {},
    pendingAgentMention: null,
    jobs: [],
    models: [],
    modelsLoaded: false,
    modelsStatus: 'idle',
    modelWarnings: [],
    modelDefaults: {},
    providers: [],
    localAgents: [],
    allLocalAgents: [],
    customAgents: [],
    lastAgentSelection: null,
    projectAssets: {},
    allAssets: [],
    canvasMediaHealth: {},
    usageAnalytics: null,
    historyPast: {},
    historyFuture: {},
    canUndo: false,
    canRedo: false,
    clipboard: null,
    selectedNodeId: null,
    selectedNodeIds: [],
    selectedEdgeIds: [],
    focusNodeId: null,
    workflowErrors: undefined,
    runReview: undefined,
    confirmation: undefined,
    modal: null,
    toasts: [],
    sessionExpired: false,
    syncState: 'synced',
    filePreview: null,
    mcpConfig: null,
    templates: [],
    billing: { available: false },
    accountStatus: null,
    loginPolling: false,
    loginNotice: undefined,
    loginIncomplete: false,
    activeProjectId: null,
    activeCanvasId: null,
  });
}

export function CloudWorkspacePill({ compact = false }: { compact?: boolean }) {
  const portalContainer = use(PortalContainer);
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const openModal = useAppStore((s) => s.openModal);
  const ct = cloudCopy(locale);
  const session = useCloudSession((s) => s.session);
  const setSession = useCloudSession((s) => s.setSession);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [workspaces, setWorkspaces] = useState<CloudWorkspaceSummary[]>([]);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const switchingRef = useRef(false);
  const loggingOutRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    const unregister = registerCloudAuthCleanup(() => {
      refreshSeqRef.current += 1;
      clearCloudLocalDrafts(useAppStore.getState().preferences);
      clearTenantMemory();
    });
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
      unregister();
    };
  }, []);

  const handleRefresh = async () => {
    if (switchingRef.current || loggingOutRef.current) return;
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    try {
      const [sessResult, wsResult] = await Promise.allSettled([getCloudSession(), listCloudWorkspaces()]);
      if (!mountedRef.current || seq !== refreshSeqRef.current || switchingRef.current || loggingOutRef.current) return;
      if (sessResult.status === 'fulfilled') {
        const next = sessResult.value;
        setSession(next);
        if (next.cloudMode) {
          useAppStore.setState({ accountStatus: cloudSessionToAccountStatus(next) });
        }
      }
      if (wsResult.status === 'fulfilled') {
        setWorkspaces(wsResult.value);
      }
    } finally {
      if (mountedRef.current && seq === refreshSeqRef.current) setRefreshing(false);
    }
  };

  if (!session) {
    return (
      <Button
        type="button"
        variant="plain"
        size="sm"
        className={compact ? 'otv-nav-item otv-sidebar-user' : 'otv-row1-account-pill'}
        disabled={refreshing}
        data-testid="cloud-workspace-retry"
        onClick={() => void handleRefresh()}
      >
        <RiCloudLine size={14} aria-hidden="true" />
        <span>{ct.retryLabel}</span>
      </Button>
    );
  }

  const balance = formatMicroCnyDisplay(session.quota.balanceMicro);
  const reserved = formatMicroCnyDisplay(session.quota.reservedMicro);
  const dailyRemaining = formatMicroCnyDisplay(session.quota.dailyRemainingMicro);
  const initial = (session.user.displayName || session.user.email || 'C').slice(0, 1).toUpperCase();

  const handleLogout = async () => {
    if (loggingOutRef.current || switchingRef.current) return;
    loggingOutRef.current = true;
    refreshSeqRef.current += 1;
    setLoggingOut(true);
    try {
      await performCloudLogout(useAppStore.getState().preferences, clearTenantMemory, () => {
        cancelAllCanvasSaves?.();
        closeAllApiEvents();
      });
    } finally {
      loggingOutRef.current = false;
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  const handleSwitchWorkspace = async (workspaceId: string) => {
    if (switchingRef.current || loggingOutRef.current || !session || workspaceId === session.workspace.id) return;
    switchingRef.current = true;
    setSwitching(true);
    let canLeave = false;
    try {
      canLeave = await confirmCloudWorkspaceLeave();
    } finally {
      if (!canLeave) {
        switchingRef.current = false;
        if (mountedRef.current) setSwitching(false);
      }
    }
    if (!canLeave) return;
    refreshSeqRef.current += 1;
    try {
      await switchCloudWorkspace(workspaceId);
      abortJobRequests();
      setCloudCsrfToken(undefined);
      clearCloudLocalDrafts(useAppStore.getState().preferences);
      clearTenantMemory();
      window.location.assign('/');
    } catch {
      // fail-open: resync session in case the server committed before the response dropped.
      useAppStore.getState().pushToast(ct.switchWorkspaceFailed, 'error');
      const resynced = await getCloudSession().catch(() => {
        // fail-open: stay interactive if session resync also fails (transport handles 401 redirect).
        return null;
      });
      if (resynced?.cloudMode && (resynced.workspace.id !== session.workspace.id || resynced.csrfToken !== session.csrfToken)) {
        abortJobRequests();
        setCloudCsrfToken(undefined);
        clearCloudLocalDrafts(useAppStore.getState().preferences);
        clearTenantMemory();
        window.location.assign('/');
        return;
      }
      switchingRef.current = false;
      if (mountedRef.current) setSwitching(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) void handleRefresh();
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="plain"
            className={compact ? 'otv-nav-item otv-sidebar-user' : 'otv-row1-account-pill'}
            data-testid="cloud-workspace-pill"
            aria-label={`${ct.workspaceLabel} · ${session.workspace.name} · ${balance}`}
          >
            <Avatar className={compact ? 'otv-sidebar-avatar' : undefined} size={compact ? 28 : 22} variant="accent" fallback={initial} alt="" />
            {compact ? (
              <span className="otv-sidebar-identity">
                <span className="otv-sidebar-name">{session.user.displayName || session.user.email}</span>
                <span className="otv-sidebar-usage" data-testid="cloud-pill-balance">{balance}</span>
              </span>
            ) : (
              <span data-testid="cloud-pill-balance">{balance}</span>
            )}
          </Button>
        }
      />
      <PopoverContent
        container={portalContainer}
        placement={compact ? 'top-start' : 'bottom-end'}
        arrow={false}
        sideOffset={6}
        positionerClassName="otv-od-positioner"
        className="otv-user-popover"
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--od-space-8)' }}>
          <PopoverTitle style={{ fontSize: 'var(--od-text-md)', fontWeight: 600 }}>
            <RiCloudLine size={14} aria-hidden="true" /> {session.workspace.name}
          </PopoverTitle>
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            disabled={refreshing || switching}
            title={ct.refreshLabel}
            aria-label={ct.refreshLabel}
            data-testid="cloud-pill-refresh"
            icon={<RiRefreshLine size={13} aria-hidden="true" />}
            onClick={() => void handleRefresh()}
          />
        </div>
        <div style={{ fontSize: 'var(--od-text-sm)', opacity: 0.72 }}>{session.user.email}</div>
        <Divider hairline="subtle" />
        <dl className="otv-user-balances" style={{ margin: 0 }}>
          <dt>{ct.balanceLabel}</dt>
          <dd data-testid="cloud-balance-value">{balance}</dd>
          <dt>{ct.reservedLabel}</dt>
          <dd>{reserved}</dd>
          <dt>{ct.dailyRemainingLabel}</dt>
          <dd>{dailyRemaining}</dd>
        </dl>
        {workspaces.length > 1 && (
          <>
            <Divider hairline="subtle" />
            <div style={{ fontSize: 'var(--od-text-xs)', opacity: 0.72, padding: '0 var(--od-space-4)' }}>{ct.switchWorkspaceLabel}</div>
            {workspaces.map((ws) => (
              <Button
                key={ws.id}
                type="button"
                variant="plain"
                className="otv-nav-item"
                disabled={ws.active || refreshing || switching || loggingOut}
                data-testid={`cloud-ws-option-${ws.id}`}
                onClick={() => void handleSwitchWorkspace(ws.id)}
              >
                <span>{ws.name}</span>
                {ws.kind === 'team' && <span style={{ marginInlineStart: 'auto', fontSize: 'var(--od-text-xs)', opacity: 0.72 }}>{ct.teamBadge}</span>}
              </Button>
            ))}
          </>
        )}
        <Divider hairline="subtle" />
        <div className="otv-user-pref-row">
          <span className="otv-user-pref-title">
            <RiPaletteLine size={14} aria-hidden="true" />
            <span>{ct.themeLabel}</span>
          </span>
          <DarkMode size="sm" value={theme} onValueChange={(mode) => setTheme(mode)} aria-label={ct.themeLabel} />
        </div>
        <div className="otv-user-pref-row">
          <span className="otv-user-pref-title">
            <RiTranslate2 size={14} aria-hidden="true" />
            <span>{ct.languageLabel}</span>
          </span>
          <div className="otv-locale-segment" role="group" aria-label={ct.languageLabel}>
            <Button type="button" variant="plain" className={`otv-locale-segment-btn ${ct.isZh ? 'active' : ''}`} onClick={() => setLocale('zh-CN')}>
              ZH
            </Button>
            <Button type="button" variant="plain" className={`otv-locale-segment-btn ${ct.isZh ? '' : 'active'}`} onClick={() => setLocale('en-US')}>
              EN
            </Button>
          </div>
        </div>
        <Divider hairline="subtle" />
        <Button type="button" variant="plain" className="otv-nav-item" data-testid="cloud-settings-btn" onClick={() => { setOpen(false); openModal('settings', 'providers'); }}>
          <RiSettings3Line size={14} aria-hidden="true" />
          <span>{ct.settingsLabel}</span>
        </Button>
        {compact && (
          <>
            <Button type="button" variant="plain" className="otv-nav-item" onClick={() => { setOpen(false); openModal('shortcuts'); }}>
              <RiKeyboardBoxLine size={14} aria-hidden="true" />
              <span>{ct.shortcutsLabel}</span>
            </Button>
            <Button type="button" variant="plain" className="otv-nav-item" onClick={() => { setOpen(false); openModal('settings', 'feedback'); }}>
              <RiChat3Line size={14} aria-hidden="true" />
              <span>{ct.feedbackLabel}</span>
            </Button>
          </>
        )}
        <Divider hairline="subtle" />
        <Button type="button" variant="plain" className="otv-nav-item" disabled={loggingOut || switching} data-testid="cloud-logout-btn" onClick={() => void handleLogout()}>
          <RiLogoutBoxRLine size={14} aria-hidden="true" />
          <span>{ct.signOut}</span>
        </Button>
      </PopoverContent>
    </Popover>
  );
}
export default CloudWorkspacePill;
