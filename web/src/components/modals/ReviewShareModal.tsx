import { useCallback, useEffect, useState } from 'react';
import RiCheckLine from 'open-design-ui/icons/check-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiDownloadLine from 'open-design-ui/icons/download-line';
import RiExternalLinkLine from 'open-design-ui/icons/external-link-line';
import RiFileCopyLine from 'open-design-ui/icons/file-copy-line';
import RiLockLine from 'open-design-ui/icons/lock-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiShareForwardLine from 'open-design-ui/icons/share-forward-line';
import { Alert } from 'open-design-ui/alert';
import { Button } from 'open-design-ui/button';
import { Divider } from 'open-design-ui/divider';
import { IconButton } from 'open-design-ui/icon-button';
import {
  createProjectReview,
  listProjectReviews,
  revokeProjectReview,
  type CreateReviewLinkResult,
  type ReviewLinkSummary,
} from '../../api/cloud-studio';
import { getReviewStudioCopy } from '../../i18n/review-studio';
import { useAppStore } from '../../store/useAppStore';
import { useIsCloudViewer } from '../../utils/cloudCapabilities';
import { LazyStyle } from '../common/LazyStyle';
import { ModalDialog, ModalTitle } from './ModalDialog';

const REVIEW_SHARE_CSS = `
.otv-review-share-modal { width: min(580px, calc(100vw - 32px)); max-height: calc(100vh - 48px); display: flex; flex-direction: column; overflow: hidden; }
.otv-review-share-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--od-space-10); padding: var(--od-space-16); border-bottom: 1px solid var(--otv-border-subtle); }
.otv-review-share-body { flex: 1 1 auto; overflow-y: auto; padding: var(--od-space-16); display: flex; flex-direction: column; gap: var(--od-space-14); }
.otv-review-share-title { margin: 0; font-size: var(--od-text-lg); font-weight: var(--od-weight-semibold); display: flex; align-items: center; gap: var(--od-space-8); color: var(--otv-text-1); }
.otv-review-share-sub { margin: var(--od-space-4) 0 0; font-size: var(--od-text-xs); color: var(--otv-text-3); line-height: var(--od-leading-body); }
.otv-review-share-card { display: flex; flex-direction: column; gap: var(--od-space-10); padding: var(--od-space-12); border-radius: var(--otv-radius-md); background: var(--otv-surface-2); border: 1px solid var(--otv-border-subtle); }
.otv-review-share-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--od-space-10); }
.otv-review-share-field { display: flex; flex-direction: column; gap: var(--od-space-4); }
.otv-review-share-label { font-size: var(--od-text-xs); font-weight: var(--od-weight-medium); color: var(--otv-text-2); }
.otv-review-share-row { display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-8); flex-wrap: wrap; }
.otv-review-share-inline { display: flex; align-items: center; gap: var(--od-space-6); flex-wrap: wrap; }
.otv-review-share-mono { font-family: var(--otv-font-mono); font-size: var(--od-text-xs); overflow-wrap: anywhere; flex: 1 1 auto; min-width: 0; }
.otv-review-share-pill { display: inline-flex; align-items: center; gap: var(--od-space-4); padding: 2px var(--od-space-8); border-radius: var(--otv-radius-pill); border: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1); color: var(--otv-text-2); font-size: var(--od-text-xs); }
.otv-review-share-check { display: inline-flex; align-items: center; gap: var(--od-space-6); font-size: var(--od-text-xs); color: var(--otv-text-2); cursor: pointer; }
@media (max-width: 560px) { .otv-review-share-grid { grid-template-columns: 1fr; } }
`;

export interface ReviewShareModalProps {
  projectId: string;
  defaultAssetRel?: string;
  defaultTitle?: string;
  onClose: () => void;
  initialReviews?: ReviewLinkSummary[];
  initialCreated?: CreateReviewLinkResult | null;
}

function buildAbsoluteShareUrl(rawUrl: string, token: string): string {
  if (rawUrl && URL.canParse(rawUrl)) {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  }
  const path = rawUrl.startsWith('/') && !rawUrl.startsWith('//')
    ? rawUrl
    : `/review/${encodeURIComponent(token)}`;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${path}`;
  }
  return path;
}

function formatExpiry(raw: string | null, noExpiry: string): string {
  if (!raw) return noExpiry;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw : date.toLocaleDateString();
}

export function ReviewShareModal({
  projectId,
  defaultAssetRel = '',
  defaultTitle = '',
  onClose,
  initialReviews,
  initialCreated = null,
}: ReviewShareModalProps) {
  const locale = useAppStore((s) => s.locale);
  const isViewer = useIsCloudViewer();
  const copy = getReviewStudioCopy(locale).reviewShare;

  const [reviews, setReviews] = useState<ReviewLinkSummary[]>(initialReviews ?? []);
  const [loading, setLoading] = useState(initialReviews === undefined);
  const [title, setTitle] = useState(defaultTitle);
  const [assetRel, setAssetRel] = useState(defaultAssetRel);
  const [password, setPassword] = useState('');
  const [expiryDays, setExpiryDays] = useState('7');
  const [allowDownload, setAllowDownload] = useState(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreateReviewLinkResult | null>(initialCreated);
  const [copiedField, setCopiedField] = useState<'token' | 'link' | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadReviews = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const items = await listProjectReviews(projectId, signal);
      setReviews(items.filter((item) => !item.revokedAt));
    } catch {
      if (!signal?.aborted) setError(copy.loadFailed);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [projectId, copy.loadFailed]);

  useEffect(() => {
    if (initialReviews !== undefined) return;
    const ctrl = new AbortController();
    void loadReviews(ctrl.signal);
    return () => ctrl.abort();
  }, [initialReviews, loadReviews]);

  const handleCopy = async (kind: 'token' | 'link', value: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(kind);
    } catch {
      // fail-open: clipboard access may be blocked in headless or non-HTTPS contexts.
      setCopiedField(null);
    }
  };

  const handleCreate = async () => {
    if (isViewer || creating) return;
    const cleanTitle = title.trim();
    const cleanAssetRel = assetRel.trim();
    if (!cleanTitle || !cleanAssetRel) {
      setError(copy.requiredError);
      return;
    }
    const parsedDays = Number.parseInt(expiryDays, 10);
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const result = await createProjectReview(projectId, {
        title: cleanTitle,
        assetRel: cleanAssetRel,
        ...(password.trim() ? { password: password.trim() } : {}),
        ...(Number.isFinite(parsedDays) && parsedDays > 0 ? { expiryDays: parsedDays } : {}),
        allowDownload,
      });
      setCreated(result);
      setReviews((prev) => [result.review, ...prev.filter((item) => item.id !== result.review.id)]);
      setPassword('');
    } catch {
      setError(copy.createFailed);
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (reviewId: string) => {
    if (isViewer || revokingId) return;
    setRevokingId(reviewId);
    setError(null);
    setNotice(null);
    try {
      await revokeProjectReview(projectId, reviewId);
      setReviews((prev) => prev.filter((item) => item.id !== reviewId));
      if (created?.review.id === reviewId) setCreated(null);
      setConfirmRevokeId(null);
      setNotice(copy.revokedLabel);
    } catch {
      setError(copy.revokeFailed);
    } finally {
      setRevokingId(null);
    }
  };

  const shareUrl = created ? buildAbsoluteShareUrl(created.shareUrl, created.token) : '';

  return (
    <ModalDialog
      onDismiss={onClose}
      testId="review-share-modal"
      className="otv-modal otv-review-share-modal"
      busy={creating || Boolean(revokingId)}
    >
      <LazyStyle id="review-share-modal" css={REVIEW_SHARE_CSS} />
      <div className="otv-review-share-head">
        <div>
          <ModalTitle className="otv-review-share-title">
            <RiShareForwardLine size={16} aria-hidden="true" />
            <span>{copy.title}</span>
          </ModalTitle>
          <p className="otv-review-share-sub">{copy.subtitle}</p>
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          aria-label={copy.close}
          data-testid="review-share-close-btn"
          icon={<RiCloseLine size={16} aria-hidden="true" />}
          onClick={onClose}
        />
      </div>

      <div className="otv-review-share-body">
        {isViewer && (
          <Alert variant="warning" compact data-testid="review-share-viewer-hint">
            {copy.viewerHint}
          </Alert>
        )}
        {error && <Alert variant="error" compact>{error}</Alert>}
        {notice && <Alert variant="success" compact>{notice}</Alert>}

        {created && (
          <section className="otv-review-share-card" data-testid="review-share-one-time">
            <Alert variant="warning" compact title={copy.oneTimeTitle}>
              {copy.oneTimeWarning}
            </Alert>
            <div className="otv-review-share-field">
              <span className="otv-review-share-label">{copy.tokenLabel}</span>
              <div className="otv-review-share-row">
                <code className="otv-review-share-mono" data-testid="review-share-token-value">
                  {created.token}
                </code>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  icon={copiedField === 'token' ? <RiCheckLine size={12} aria-hidden="true" /> : <RiFileCopyLine size={12} aria-hidden="true" />}
                  data-testid="review-share-copy-token-btn"
                  onClick={() => void handleCopy('token', created.token)}
                >
                  {copiedField === 'token' ? copy.copied : copy.copyToken}
                </Button>
              </div>
            </div>
            <div className="otv-review-share-field">
              <span className="otv-review-share-label">{copy.shareUrlLabel}</span>
              <div className="otv-review-share-row">
                <code className="otv-review-share-mono" data-testid="review-share-url-value">
                  {shareUrl}
                </code>
                <div className="otv-review-share-inline">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    icon={copiedField === 'link' ? <RiCheckLine size={12} aria-hidden="true" /> : <RiFileCopyLine size={12} aria-hidden="true" />}
                    data-testid="review-share-copy-link-btn"
                    onClick={() => void handleCopy('link', shareUrl)}
                  >
                    {copiedField === 'link' ? copy.copied : copy.copyLink}
                  </Button>
                  <a
                    className="otv-review-share-pill"
                    href={shareUrl}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="review-share-open-link"
                  >
                    <RiExternalLinkLine size={12} aria-hidden="true" />
                    <span>{copy.openLink}</span>
                  </a>
                </div>
              </div>
            </div>
          </section>
        )}

        <section className="otv-review-share-card" aria-label={copy.createSectionTitle}>
          <span className="otv-review-share-label">{copy.createSectionTitle}</span>
          <label className="otv-review-share-field">
            <span className="otv-review-share-label">{copy.titleLabel}</span>
            <input
              className="otv-input"
              value={title}
              disabled={isViewer || creating}
              placeholder={copy.titlePlaceholder}
              data-testid="review-share-title-input"
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="otv-review-share-field">
            <span className="otv-review-share-label">{copy.assetRelLabel}</span>
            <input
              className="otv-input"
              value={assetRel}
              disabled={isViewer || creating}
              placeholder={copy.assetRelPlaceholder}
              data-testid="review-share-asset-input"
              onChange={(e) => setAssetRel(e.target.value)}
            />
          </label>
          <div className="otv-review-share-grid">
            <label className="otv-review-share-field">
              <span className="otv-review-share-label">{copy.passwordLabel}</span>
              <input
                className="otv-input"
                type="password"
                autoComplete="new-password"
                minLength={4}
                maxLength={256}
                value={password}
                disabled={isViewer || creating}
                placeholder={copy.passwordPlaceholder}
                data-testid="review-share-password-input"
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <label className="otv-review-share-field">
              <span className="otv-review-share-label">{copy.expiryDaysLabel}</span>
              <input
                className="otv-input"
                type="number"
                min={1}
                max={365}
                value={expiryDays}
                disabled={isViewer || creating}
                data-testid="review-share-expiry-input"
                onChange={(e) => setExpiryDays(e.target.value)}
              />
            </label>
          </div>
          <label className="otv-review-share-check">
            <input
              type="checkbox"
              checked={allowDownload}
              disabled={isViewer || creating}
              data-testid="review-share-download-checkbox"
              onChange={(e) => setAllowDownload(e.target.checked)}
            />
            <span>{copy.allowDownloadLabel}</span>
          </label>
          <div className="otv-review-share-row">
            <span />
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={isViewer || creating}
              loading={creating}
              icon={<RiShareForwardLine size={14} aria-hidden="true" />}
              data-testid="review-share-create-btn"
              onClick={() => void handleCreate()}
            >
              {creating ? copy.creating : copy.createBtn}
            </Button>
          </div>
        </section>

        <Divider hairline="subtle" />

        <section className="otv-review-share-field" aria-label={copy.activeLinksTitle}>
          <div className="otv-review-share-row">
            <span className="otv-review-share-label">{copy.activeLinksTitle}</span>
            <IconButton
              type="button"
              size="xs"
              variant="ghost"
              aria-label={copy.refresh}
              title={copy.refresh}
              disabled={loading || Boolean(revokingId)}
              data-testid="review-share-refresh-btn"
              icon={<RiRefreshLine size={13} aria-hidden="true" />}
              onClick={() => void loadReviews()}
            />
          </div>

          {reviews.length === 0 ? (
            <p className="otv-review-share-sub" data-testid="review-share-empty">{copy.emptyLinks}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-8)' }} data-testid="review-share-list">
              {reviews.map((item) => {
                const isProtected = Boolean(item.passwordProtected ?? item.hasPassword);
                const confirming = confirmRevokeId === item.id;
                return (
                  <article key={item.id} className="otv-review-share-card" data-testid={`review-share-item-${item.id}`}>
                    <div className="otv-review-share-row">
                      <span className="otv-review-share-label" style={{ color: 'var(--otv-text-1)' }}>
                        {item.title}
                      </span>
                      <span className="otv-review-share-pill">
                        {copy.statusLabels[item.status]}
                      </span>
                    </div>
                    <code className="otv-review-share-mono">{item.assetRel}</code>
                    <div className="otv-review-share-row">
                      <div className="otv-review-share-inline">
                        <span className="otv-review-share-pill">
                          {copy.expiresPrefix}: {formatExpiry(item.expiresAt, copy.noExpiry)}
                        </span>
                        {isProtected && (
                          <span className="otv-review-share-pill">
                            <RiLockLine size={11} aria-hidden="true" />
                            <span>{copy.passwordProtected}</span>
                          </span>
                        )}
                        <span className="otv-review-share-pill">
                          <RiDownloadLine size={11} aria-hidden="true" />
                          <span>{item.allowDownload ? copy.downloadAllowed : copy.downloadDisabled}</span>
                        </span>
                      </div>
                      <div className="otv-review-share-inline">
                        {confirming ? (
                          <>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={Boolean(revokingId)}
                              onClick={() => setConfirmRevokeId(null)}
                            >
                              {copy.cancel}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={isViewer || Boolean(revokingId)}
                              loading={revokingId === item.id}
                              data-testid={`review-share-confirm-revoke-${item.id}`}
                              onClick={() => void handleRevoke(item.id)}
                            >
                              {revokingId === item.id ? copy.revoking : copy.confirmRevoke}
                            </Button>
                          </>
                        ) : (
                          <IconButton
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={isViewer || Boolean(revokingId)}
                            aria-label={copy.revoke}
                            title={copy.revoke}
                            data-testid={`review-share-revoke-${item.id}`}
                            icon={<RiDeleteBinLine size={13} aria-hidden="true" />}
                            onClick={() => setConfirmRevokeId(item.id)}
                          />
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </ModalDialog>
  );
}

export default ReviewShareModal;
