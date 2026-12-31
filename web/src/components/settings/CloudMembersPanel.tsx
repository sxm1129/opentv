import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiExchangeLine from 'open-design-ui/icons/exchange-line';
import RiFileCopyLine from 'open-design-ui/icons/file-copy-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiTeamLine from 'open-design-ui/icons/team-line';
import RiUserAddLine from 'open-design-ui/icons/user-add-line';
import {
  createWorkspaceInviteWithRole,
  listWorkspaceMembers,
  removeWorkspaceMember,
  transferWorkspaceOwner,
  updateWorkspaceMemberRole,
  type InvitableWorkspaceRole,
  type WorkspaceInviteWithRoleResult,
  type WorkspaceMemberRole,
  type WorkspaceMemberSummary,
} from '../../api/cloud-members';
import { getEnterpriseCopy } from '../../i18n/enterprise';
import { useCloudSession } from '../../store/cloudSession';
import { useAppStore } from '../../store/useAppStore';

const OWNER_INVITABLE_ROLES: readonly InvitableWorkspaceRole[] = ['admin', 'editor', 'viewer'];
const ADMIN_INVITABLE_ROLES: readonly InvitableWorkspaceRole[] = ['editor', 'viewer'];

function formatJoinedAt(raw: string): string {
  return raw ? raw.slice(0, 19).replace('T', ' ') : '—';
}

function roleBadgeClass(role: WorkspaceMemberRole): string {
  if (role === 'owner') return 'otv-sc-pill otv-sc-pill--success';
  if (role === 'admin') return 'otv-sc-pill otv-sc-pill--warning';
  return 'otv-sc-pill';
}

export interface CloudMembersPanelProps {
  initialMembers?: WorkspaceMemberSummary[] | null;
  workspaceIdOverride?: string;
  roleOverride?: WorkspaceMemberRole;
  workspaceKindOverride?: 'personal' | 'team';
}

export function CloudMembersPanel({
  initialMembers,
  workspaceIdOverride,
  roleOverride,
  workspaceKindOverride,
}: CloudMembersPanelProps) {
  const locale = useAppStore((s) => s.locale);
  const storeSession = useCloudSession((s) => s.session);
  const mt = getEnterpriseCopy(locale).members;

  const workspaceId = workspaceIdOverride ?? storeSession?.workspace.id ?? '';
  const workspaceKind = workspaceKindOverride ?? storeSession?.workspace.kind ?? 'team';
  const actorRole = roleOverride ?? storeSession?.user.role ?? 'viewer';
  const actorUserId = storeSession?.user.id ?? '';

  const isOwner = actorRole === 'owner';
  const isAdmin = actorRole === 'admin';
  const isTeam = workspaceKind === 'team';
  const canManage = isOwner || isAdmin;
  const assignableRoles = isOwner ? OWNER_INVITABLE_ROLES : ADMIN_INVITABLE_ROLES;

  const [members, setMembers] = useState<WorkspaceMemberSummary[]>(initialMembers ?? []);
  const [loading, setLoading] = useState(initialMembers === undefined && Boolean(workspaceId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removingUserId, setRemovingUserId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);

  const [inviteRole, setInviteRole] = useState<InvitableWorkspaceRole>('editor');
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [inviteResult, setInviteResult] = useState<WorkspaceInviteWithRoleResult | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const transferCandidates = useMemo(
    () => members.filter((member) => member.role !== 'owner' && member.userId !== actorUserId),
    [members, actorUserId],
  );
  const [transferTargetId, setTransferTargetId] = useState<string>('');
  const [confirmTransfer, setConfirmTransfer] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOwner && inviteRole === 'admin') {
      setInviteRole('editor');
    }
  }, [isOwner, inviteRole]);

  useEffect(() => {
    if (transferCandidates.length === 0) {
      setTransferTargetId('');
      setConfirmTransfer(false);
      return;
    }
    if (!transferCandidates.some((candidate) => candidate.userId === transferTargetId)) {
      setTransferTargetId(transferCandidates[0].userId);
    }
  }, [transferCandidates, transferTargetId]);

  const load = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setLoadError(null);
    try {
      setMembers(await listWorkspaceMembers(workspaceId));
    } catch {
      // fail-open: preserve previously loaded member rows while surfacing localized retry alert.
      setLoadError(mt.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [workspaceId, mt.loadFailed]);

  useEffect(() => {
    if (initialMembers !== undefined || !workspaceId) return;
    void load();
  }, [initialMembers, workspaceId, load]);

  const canEditMemberRole = (member: WorkspaceMemberSummary): boolean => {
    if (!canManage || member.role === 'owner') return false;
    if (isOwner) return true;
    return member.role !== 'admin';
  };

  const canRemoveMember = (member: WorkspaceMemberSummary): boolean => {
    if (member.role === 'owner') return false;
    if (isOwner) return true;
    if (isAdmin) return member.role !== 'admin';
    return Boolean(actorUserId && member.userId === actorUserId);
  };

  const handleRoleChange = async (member: WorkspaceMemberSummary, nextRole: InvitableWorkspaceRole) => {
    if (!workspaceId || !canEditMemberRole(member) || nextRole === member.role) return;
    if (!isOwner && nextRole === 'admin') return;
    setUpdatingUserId(member.userId);
    setMemberError(null);
    setNotice(null);
    try {
      const updated = await updateWorkspaceMemberRole(workspaceId, member.userId, nextRole);
      setMembers((prev) =>
        prev.map((row) => (row.userId === member.userId ? { ...row, role: updated.role } : row)),
      );
      setNotice(mt.roleUpdated(member.displayName || member.email, mt.roleLabels[updated.role]));
    } catch {
      // fail-open: keep existing role in state and show localized failure alert.
      setMemberError(mt.roleUpdateFailed);
    } finally {
      setUpdatingUserId(null);
    }
  };

  const handleRemove = async (member: WorkspaceMemberSummary) => {
    if (!workspaceId || !canRemoveMember(member) || removingUserId) return;
    setRemovingUserId(member.userId);
    setMemberError(null);
    setNotice(null);
    try {
      await removeWorkspaceMember(workspaceId, member.userId);
      setConfirmRemoveId(null);
      setMembers((prev) => prev.filter((row) => row.userId !== member.userId));
      setNotice(mt.removedNotice(member.displayName || member.email));
    } catch {
      // fail-open: leave member row intact on API failure.
      setMemberError(mt.removeFailed);
    } finally {
      setRemovingUserId(null);
    }
  };

  const handleGenerateInvite = async () => {
    if (!workspaceId || !isTeam || !canManage || creatingInvite) return;
    const effectiveRole: InvitableWorkspaceRole = isOwner ? inviteRole : inviteRole === 'admin' ? 'editor' : inviteRole;
    setCreatingInvite(true);
    setInviteError(null);
    setInviteCopied(false);
    try {
      const result = await createWorkspaceInviteWithRole(workspaceId, effectiveRole);
      setInviteResult(result);
    } catch {
      // fail-open: keep form interactive and display localized error.
      setInviteError(mt.inviteFailed);
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!inviteResult?.code || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(inviteResult.code);
      setInviteCopied(true);
    } catch {
      // fail-open: leave invite code visible so user can copy manually.
      setInviteCopied(false);
    }
  };

  const handleTransferOwnership = async () => {
    if (!workspaceId || !isTeam || !isOwner || !transferTargetId || transferring) return;
    const target = transferCandidates.find((candidate) => candidate.userId === transferTargetId);
    if (!target) return;
    setTransferring(true);
    setTransferError(null);
    setNotice(null);
    try {
      await transferWorkspaceOwner(workspaceId, target.userId);
      setConfirmTransfer(false);
      setNotice(mt.transferSuccess(target.displayName || target.email));
      setMembers((prev) =>
        prev.map((row) => {
          if (row.userId === target.userId) return { ...row, role: 'owner' };
          if (row.role === 'owner') return { ...row, role: 'admin' };
          return row;
        }),
      );
    } catch {
      // fail-open: preserve current ownership display on error.
      setTransferError(mt.transferFailed);
    } finally {
      setTransferring(false);
    }
  };

  if (!workspaceId) {
    return (
      <div className="otv-sc-card" data-testid="cloud-members-panel">
        <div className="otv-sc-row">
          <span className="otv-sc-row-desc">{mt.noWorkspace}</span>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-16)' }} data-testid="cloud-members-panel">
      {notice && <Alert variant="success" compact description={notice} data-testid="cloud-members-notice" />}
      {!isTeam && (
        <Alert variant="neutral" compact description={mt.personalWorkspaceNotice} data-testid="cloud-members-personal-notice" />
      )}
      {!canManage && (
        <Alert variant="neutral" compact description={mt.readOnlyNotice} data-testid="cloud-members-readonly-notice" />
      )}

      <div className="otv-sc-card" data-testid="cloud-members-list-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiTeamLine size={16} aria-hidden="true" />
            <div>
              <h2 className="otv-sc-card-title">{mt.title}</h2>
              <p className="otv-sc-card-sub">{mt.desc}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading}
            icon={<RiRefreshLine size={14} aria-hidden="true" />}
            onClick={() => void load()}
          >
            {mt.refresh}
          </Button>
        </div>

        {loadError && (
          <div style={{ padding: 'var(--od-space-12) var(--od-space-18) 0' }}>
            <Alert variant="error" description={loadError} />
          </div>
        )}
        {memberError && (
          <div style={{ padding: 'var(--od-space-12) var(--od-space-18) 0' }}>
            <Alert variant="error" description={memberError} />
          </div>
        )}

        {members.length === 0 ? (
          <div className="otv-sc-row">
            <span className="otv-sc-row-desc">{mt.listEmpty}</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--od-text-sm)' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{mt.colMember}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{mt.colRole}</th>
                  <th style={{ textAlign: 'left', padding: 'var(--od-space-8) var(--od-space-12)' }}>{mt.colJoined}</th>
                  <th style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)' }}>{mt.colActions}</th>
                </tr>
              </thead>
              <tbody>
                {members.map((member) => {
                  const isSelf = Boolean(actorUserId && member.userId === actorUserId);
                  const editable = canEditMemberRole(member);
                  const removable = canRemoveMember(member);
                  const confirming = confirmRemoveId === member.userId;
                  const display = member.displayName || member.email;
                  return (
                    <tr key={member.userId} data-testid={`cloud-member-row-${member.userId}`}>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-2)' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)', color: 'var(--otv-text-1)' }}>
                            <strong>{display}</strong>
                            {isSelf && <span className="otv-sc-pill">{mt.youBadge}</span>}
                          </span>
                          <span className="otv-sc-row-desc">{member.email}</span>
                        </div>
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {editable ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-8)' }}>
                            <select
                              className="otv-sc-input"
                              aria-label={mt.roleSelectAria(display)}
                              value={member.role}
                              disabled={updatingUserId === member.userId}
                              data-testid={`cloud-member-role-select-${member.userId}`}
                              onChange={(event) =>
                                void handleRoleChange(member, event.target.value as InvitableWorkspaceRole)
                              }
                            >
                              {assignableRoles.map((role) => (
                                <option key={role} value={role}>{mt.roleLabels[role]}</option>
                              ))}
                            </select>
                            <span className={roleBadgeClass(member.role)}>{mt.roleLabels[member.role]}</span>
                          </div>
                        ) : (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)' }}>
                            <span className={roleBadgeClass(member.role)} data-testid={`cloud-member-role-badge-${member.userId}`}>
                              {mt.roleLabels[member.role]}
                            </span>
                            {member.role === 'owner' && canManage && (
                              <span className="otv-sc-row-desc">{mt.ownerProtectedHint}</span>
                            )}
                            {member.role === 'admin' && isAdmin && (
                              <span className="otv-sc-row-desc">{mt.adminLockedHint}</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {formatJoinedAt(member.joinedAt)}
                      </td>
                      <td style={{ textAlign: 'right', padding: 'var(--od-space-8) var(--od-space-12)', whiteSpace: 'nowrap' }}>
                        {!removable ? (
                          <RiLockLine size={14} aria-hidden="true" />
                        ) : confirming ? (
                          <div style={{ display: 'inline-flex', gap: 'var(--od-space-6)' }}>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              disabled={removingUserId === member.userId}
                              loading={removingUserId === member.userId}
                              data-testid={`cloud-member-remove-confirm-${member.userId}`}
                              onClick={() => void handleRemove(member)}
                            >
                              {removingUserId === member.userId
                                ? mt.removingBtn
                                : isSelf
                                  ? mt.confirmLeaveBtn
                                  : mt.confirmRemoveBtn}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={removingUserId === member.userId}
                              onClick={() => setConfirmRemoveId(null)}
                            >
                              {mt.cancelBtn}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="danger"
                            size="xs"
                            icon={<RiDeleteBinLine size={12} aria-hidden="true" />}
                            data-testid={`cloud-member-remove-${member.userId}`}
                            onClick={() => setConfirmRemoveId(member.userId)}
                          >
                            {isSelf ? mt.leaveBtn : mt.removeBtn}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="otv-sc-card" data-testid="cloud-members-invite-card">
        <div className="otv-sc-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
            <RiUserAddLine size={16} aria-hidden="true" />
            <div>
              <h2 className="otv-sc-card-title">{mt.inviteTitle}</h2>
              <p className="otv-sc-card-sub">{mt.inviteDesc}</p>
            </div>
          </div>
          {(!canManage || !isTeam) && <RiLockLine size={14} aria-hidden="true" />}
        </div>

        <div className="otv-sc-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-12)' }}>
          {inviteError && <Alert variant="error" description={inviteError} />}
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--od-space-12)', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)', minWidth: '180px' }}>
              <span className="otv-sc-row-label">{mt.inviteRoleLabel}</span>
              <select
                className="otv-sc-input"
                value={inviteRole}
                disabled={!canManage || !isTeam || creatingInvite}
                data-testid="cloud-invite-role-select"
                onChange={(event) => setInviteRole(event.target.value as InvitableWorkspaceRole)}
              >
                {assignableRoles.map((role) => (
                  <option key={role} value={role}>{mt.roleLabels[role]}</option>
                ))}
              </select>
            </label>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!canManage || !isTeam || creatingInvite}
              loading={creatingInvite}
              icon={<RiUserAddLine size={14} aria-hidden="true" />}
              data-testid="cloud-invite-generate-btn"
              onClick={() => void handleGenerateInvite()}
            >
              {creatingInvite ? mt.inviteGeneratingBtn : mt.inviteGenerateBtn}
            </Button>
          </div>

          {inviteResult && (
            <Alert
              variant="success"
              title={mt.inviteGeneratedTitle}
              data-testid="cloud-invite-result-banner"
              description={(
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-8)', marginTop: 'var(--od-space-4)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', flexWrap: 'wrap' }}>
                    <span className="otv-sc-pill">{mt.inviteRoleBadge(mt.roleLabels[inviteResult.role])}</span>
                    {inviteResult.expiresAt && (
                      <span className="otv-sc-row-desc">{mt.inviteExpiresLabel(formatJoinedAt(inviteResult.expiresAt))}</span>
                    )}
                  </div>
                  <code
                    data-testid="cloud-invite-code"
                    style={{
                      display: 'block',
                      padding: 'var(--od-space-8) var(--od-space-10)',
                      borderRadius: 'var(--od-radius-sm)',
                      border: '1px solid var(--otv-border)',
                      background: 'var(--otv-surface-1)',
                      fontFamily: 'var(--otv-font-mono)',
                      fontSize: 'var(--od-text-sm)',
                    }}
                  >
                    {inviteResult.code}
                  </code>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', flexWrap: 'wrap' }}>
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      icon={inviteCopied ? <RiCheckLine size={12} aria-hidden="true" /> : <RiFileCopyLine size={12} aria-hidden="true" />}
                      onClick={() => void handleCopyInvite()}
                    >
                      {inviteCopied ? mt.copiedBtn : mt.copyCodeBtn}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        setInviteResult(null);
                        setInviteCopied(false);
                      }}
                    >
                      {mt.dismissBtn}
                    </Button>
                  </div>
                </div>
              )}
            />
          )}
        </div>
      </div>

      {isOwner && isTeam && (
        <div className="otv-sc-card" data-testid="cloud-members-transfer-card">
          <div className="otv-sc-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
              <RiExchangeLine size={16} aria-hidden="true" />
              <div>
                <h2 className="otv-sc-card-title">{mt.transferTitle}</h2>
                <p className="otv-sc-card-sub">{mt.transferDesc}</p>
              </div>
            </div>
          </div>

          <div className="otv-sc-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-12)' }}>
            {transferError && <Alert variant="error" description={transferError} />}
            {transferCandidates.length === 0 ? (
              <span className="otv-sc-row-desc">{mt.transferNoCandidates}</span>
            ) : (
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--od-space-12)', flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)', minWidth: '220px' }}>
                  <span className="otv-sc-row-label">{mt.transferTargetLabel}</span>
                  <select
                    className="otv-sc-input"
                    value={transferTargetId}
                    disabled={transferring}
                    data-testid="cloud-transfer-target-select"
                    onChange={(event) => {
                      setTransferTargetId(event.target.value);
                      setConfirmTransfer(false);
                    }}
                  >
                    {transferCandidates.map((candidate) => (
                      <option key={candidate.userId} value={candidate.userId}>
                        {candidate.displayName || candidate.email} ({mt.roleLabels[candidate.role]})
                      </option>
                    ))}
                  </select>
                </label>

                {confirmTransfer ? (
                  <div style={{ display: 'inline-flex', gap: 'var(--od-space-8)' }}>
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={transferring || !transferTargetId}
                      loading={transferring}
                      data-testid="cloud-transfer-confirm-btn"
                      onClick={() => void handleTransferOwnership()}
                    >
                      {transferring ? mt.transferringBtn : mt.transferConfirmBtn}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={transferring}
                      onClick={() => setConfirmTransfer(false)}
                    >
                      {mt.cancelBtn}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    disabled={!transferTargetId}
                    icon={<RiExchangeLine size={14} aria-hidden="true" />}
                    data-testid="cloud-transfer-start-btn"
                    onClick={() => setConfirmTransfer(true)}
                  >
                    {mt.transferBtn}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default CloudMembersPanel;
