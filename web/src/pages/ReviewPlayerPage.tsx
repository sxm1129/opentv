import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router';
import RiAlertLine from 'open-design-ui/icons/alert-line';
import RiChat3Line from 'open-design-ui/icons/chat-3-line';
import RiCheckboxCircleLine from 'open-design-ui/icons/checkbox-circle-line';
import RiDownloadLine from 'open-design-ui/icons/download-line';
import RiErrorWarningLine from 'open-design-ui/icons/error-warning-line';
import RiLockPasswordLine from 'open-design-ui/icons/lock-password-line';
import RiPlayLine from 'open-design-ui/icons/play-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiSparkling2Line from 'open-design-ui/icons/sparkling-2-line';
import RiTimeLine from 'open-design-ui/icons/time-line';
import { Alert } from 'open-design-ui/alert';
import { Button, buttonClasses, buttonSizes } from 'open-design-ui/button';
import {
  CloudStudioApiError,
  addPublicReviewComment,
  formatReviewTimecode,
  getPublicReview,
  safeReviewMediaUrl,
  updatePublicReviewStatus,
  type PublicReviewDetail,
  type PublicReviewStatusUpdate,
  type ReviewComment,
} from '../api/cloud-studio';
import { LazyStyle } from '../components/common/LazyStyle';
import { getCollabStudioCopy } from '../i18n/collab-studio';
import { getReviewStudioCopy } from '../i18n/review-studio';
import { useAppStore } from '../store/useAppStore';

const REVIEW_PLAYER_CSS = `
.otv-review-page {
  min-height: 100vh; display: flex; flex-direction: column;
  background: var(--otv-surface-0, #0c0d10); color: var(--otv-text-1, #f5f7fa);
}
.otv-review-header {
  display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-12);
  padding: var(--od-space-12) var(--od-space-20); border-bottom: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-1); flex-wrap: wrap;
}
.otv-review-brand { display: inline-flex; align-items: center; gap: var(--od-space-8); font-size: var(--od-text-sm); font-weight: var(--od-weight-semibold); color: var(--otv-text-2); }
.otv-review-title { margin: 0; font-size: var(--od-text-lg); font-weight: var(--od-weight-semibold); color: var(--otv-text-1); }
.otv-review-pill {
  display: inline-flex; align-items: center; gap: var(--od-space-4); padding: 3px var(--od-space-10);
  border-radius: var(--otv-radius-pill); border: 1px solid var(--otv-border-subtle);
  background: var(--otv-surface-2); font-size: var(--od-text-xs); color: var(--otv-text-2);
}
.otv-review-pill.is-approved { border-color: var(--od-success, #22c55e); color: var(--od-success, #22c55e); }
.otv-review-pill.is-changes { border-color: var(--otv-danger, #ef4444); color: var(--otv-danger, #ef4444); }
.otv-review-main {
  flex: 1 1 auto; display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: var(--od-space-16);
  padding: var(--od-space-16) var(--od-space-20); max-width: 1440px; width: 100%; margin: 0 auto; box-sizing: border-box;
}
.otv-review-stage { display: flex; flex-direction: column; gap: var(--od-space-12); min-width: 0; }
.otv-review-video-wrap {
  background: #000; border-radius: var(--otv-radius-md); overflow: hidden;
  border: 1px solid var(--otv-border-subtle); aspect-ratio: 16 / 9; display: flex; align-items: center; justify-content: center;
}
.otv-review-video { width: 100%; height: 100%; display: block; object-fit: contain; }
.otv-review-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-10); flex-wrap: wrap; }
.otv-review-actions { display: flex; align-items: center; gap: var(--od-space-8); flex-wrap: wrap; }
.otv-review-sidebar {
  display: flex; flex-direction: column; gap: var(--od-space-12); padding: var(--od-space-14);
  border-radius: var(--otv-radius-md); background: var(--otv-surface-1); border: 1px solid var(--otv-border-subtle);
  max-height: calc(100vh - 104px); min-width: 0;
}
.otv-review-comments { flex: 1 1 auto; overflow-y: auto; display: flex; flex-direction: column; gap: var(--od-space-8); }
.otv-review-comment {
  display: flex; flex-direction: column; gap: var(--od-space-6); padding: var(--od-space-10);
  border-radius: var(--otv-radius-sm); background: var(--otv-surface-2); border: 1px solid var(--otv-border-subtle);
}
.otv-review-comment-head { display: flex; align-items: center; justify-content: space-between; gap: var(--od-space-8); }
.otv-review-comment-body { margin: 0; font-size: var(--od-text-xs); color: var(--otv-text-1); line-height: var(--od-leading-body); overflow-wrap: anywhere; }
.otv-review-form { display: flex; flex-direction: column; gap: var(--od-space-8); border-top: 1px solid var(--otv-border-subtle); padding-top: var(--od-space-10); }
.otv-review-field { display: flex; flex-direction: column; gap: var(--od-space-4); }
.otv-review-label { font-size: var(--od-text-xs); font-weight: var(--od-weight-medium); color: var(--otv-text-2); }
.otv-review-gate {
  flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: var(--od-space-24);
}
.otv-review-gate-card {
  width: min(420px, 100%); display: flex; flex-direction: column; gap: var(--od-space-12);
  padding: var(--od-space-24); border-radius: var(--otv-radius-md); background: var(--otv-surface-1);
  border: 1px solid var(--otv-border-subtle); text-align: left;
}
@media (max-width: 960px) {
  .otv-review-main { grid-template-columns: 1fr; }
  .otv-review-sidebar { max-height: none; }
}
.otv-review-companion-tabs {
  display: none; gap: var(--od-space-6); padding: var(--od-space-8) var(--od-space-16) 0;
  border-bottom: 1px solid var(--otv-border-subtle); background: var(--otv-surface-1);
}
.otv-review-companion-tab {
  flex: 1 1 0; justify-content: center; border-bottom: 2px solid transparent;
  border-radius: var(--otv-radius-xs) var(--otv-radius-xs) 0 0;
}
.otv-review-companion-tab.is-active { border-bottom-color: var(--otv-accent); color: var(--otv-text-1); }
.otv-review-details-card, .otv-review-storyboard-strip {
  display: flex; flex-direction: column; gap: var(--od-space-10); padding: var(--od-space-14);
  border-radius: var(--otv-radius-md); background: var(--otv-surface-1); border: 1px solid var(--otv-border-subtle);
}
.otv-review-storyboard-strip { gap: var(--od-space-6); padding: var(--od-space-10) var(--od-space-12); }
.otv-review-details-meta, .otv-review-details-actions, .otv-review-storyboard-chips {
  display: flex; flex-wrap: wrap; gap: var(--od-space-8);
}
.otv-review-storyboard-chips { gap: var(--od-space-6); }
@media (max-width: 1024px) {
  .otv-review-companion-tabs { display: flex; }
  .otv-review-page .otv-review-main { grid-template-columns: minmax(0, 1fr); padding: var(--od-space-12) var(--od-space-16); }
  .otv-review-page .otv-review-sidebar { max-height: none; }
  .otv-review-page[data-active-tab='playback'] .otv-review-sidebar,
  .otv-review-page[data-active-tab='playback'] .otv-review-details-card,
  .otv-review-page[data-active-tab='annotations'] .otv-review-stage,
  .otv-review-page[data-active-tab='details'] .otv-review-sidebar,
  .otv-review-page[data-active-tab='details'] .otv-review-video-wrap,
  .otv-review-page[data-active-tab='details'] .otv-review-bar,
  .otv-review-page[data-active-tab='details'] .otv-review-storyboard-strip { display: none; }
}
@media (max-width: 768px) {
  .otv-review-page .otv-review-header { padding: var(--od-space-10) var(--od-space-12); gap: var(--od-space-8); }
  .otv-review-companion-tabs { padding: var(--od-space-6) var(--od-space-12) 0; }
  .otv-review-page .otv-review-main { padding: var(--od-space-10) var(--od-space-12); gap: var(--od-space-12); }
}
`;

export type ReviewCompanionTab = 'playback' | 'annotations' | 'details';

export interface ReviewPlayerViewProps {
  token: string;
  initialDetail?: PublicReviewDetail | null;
  initialPasswordRequired?: boolean;
  initialNotFound?: boolean;
  initialTimecodeMs?: number;
  initialTab?: ReviewCompanionTab;
}

export function ReviewPlayerView({
  token,
  initialDetail = null,
  initialPasswordRequired = false,
  initialNotFound = false,
  initialTimecodeMs = 0,
  initialTab = 'playback',
}: ReviewPlayerViewProps) {
  const locale = useAppStore((s) => s.locale);
  const copy = getReviewStudioCopy(locale).reviewPlayer;
  const companion = getCollabStudioCopy(locale).reviewCompanion;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [activeTab, setActiveTab] = useState<ReviewCompanionTab>(initialTab);

  const [detail, setDetail] = useState<PublicReviewDetail | null>(initialDetail);
  const [loading, setLoading] = useState(!initialDetail && !initialPasswordRequired && !initialNotFound);
  const [passwordRequired, setPasswordRequired] = useState(initialPasswordRequired);
  const [notFound, setNotFound] = useState(initialNotFound);
  const [passwordInput, setPasswordInput] = useState('');
  const [activePassword, setActivePassword] = useState<string | undefined>(undefined);
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [playheadMs, setPlayheadMs] = useState(initialTimecodeMs);
  const [authorName, setAuthorName] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [postingComment, setPostingComment] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);

  const fetchReview = useCallback(async (pw?: string, signal?: AbortSignal) => {
    setError(null);
    if (pw !== undefined) setUnlocking(true);
    else setLoading(true);
    try {
      const data = await getPublicReview(token, { password: pw, signal });
      if (signal?.aborted) return;
      setDetail(data);
      setPasswordRequired(false);
      setNotFound(false);
      setActivePassword(pw);
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof CloudStudioApiError && err.status === 401 && err.code === 'REVIEW_PASSWORD_REQUIRED') {
        setPasswordRequired(true);
        if (pw !== undefined) setError(copy.wrongPassword);
      } else if (err instanceof CloudStudioApiError && err.status === 404) {
        setNotFound(true);
      } else {
        setError(copy.loadFailed);
      }
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
        setUnlocking(false);
      }
    }
  }, [token, copy.wrongPassword, copy.loadFailed]);

  useEffect(() => {
    if (initialDetail || initialPasswordRequired || initialNotFound || !token) return;
    const ctrl = new AbortController();
    void fetchReview(undefined, ctrl.signal);
    return () => ctrl.abort();
  }, [initialDetail, initialPasswordRequired, initialNotFound, token, fetchReview]);

  const handleSeek = (comment: ReviewComment) => {
    const safeMs = Math.max(0, comment.timecodeMs);
    setPlayheadMs(safeMs);
    if (videoRef.current) {
      videoRef.current.currentTime = safeMs / 1000;
    }
  };

  const handleUnlock = async () => {
    if (!passwordInput.trim() || unlocking) return;
    await fetchReview(passwordInput.trim());
  };

  const handleAddComment = async () => {
    if (postingComment) return;
    const body = commentBody.trim();
    if (!body) {
      setError(copy.commentRequired);
      return;
    }
    setPostingComment(true);
    setError(null);
    setNotice(null);
    try {
      const created = await addPublicReviewComment(token, {
        authorName: authorName.trim() || copy.authorDefault,
        timecodeMs: playheadMs,
        body,
        password: activePassword,
      });
      setDetail((prev) => (prev ? { ...prev, comments: [...prev.comments, created] } : prev));
      setCommentBody('');
      setNotice(copy.commentAdded);
    } catch {
      setError(copy.commentFailed);
    } finally {
      setPostingComment(false);
    }
  };

  const handleStatusUpdate = async (status: PublicReviewStatusUpdate) => {
    if (updatingStatus || !detail) return;
    setUpdatingStatus(true);
    setError(null);
    setNotice(null);
    try {
      const nextStatus = await updatePublicReviewStatus(token, status, activePassword);
      setDetail((prev) => (prev ? { ...prev, review: { ...prev.review, status: nextStatus } } : prev));
      setNotice(copy.statusUpdated);
    } catch {
      setError(copy.statusFailed);
    } finally {
      setUpdatingStatus(false);
    }
  };

  const videoUrl = safeReviewMediaUrl(detail?.videoUrl ?? detail?.review.videoUrl);
  const downloadUrl = videoUrl
    ? `${videoUrl}${videoUrl.includes('?') ? '&' : '?'}download=1`
    : undefined;
  const currentTimecode = formatReviewTimecode(playheadMs);
  const statusClass =
    detail?.review.status === 'approved'
      ? 'otv-review-pill is-approved'
      : detail?.review.status === 'changes_requested'
        ? 'otv-review-pill is-changes'
        : 'otv-review-pill';

  return (
    <main className="otv-review-page" data-testid="review-player-page" data-active-tab={activeTab}>
      <LazyStyle id="review-player-page" css={REVIEW_PLAYER_CSS} />
      <header className="otv-review-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-12)', flexWrap: 'wrap' }}>
          <span className="otv-review-brand">
            <RiPlayLine size={16} aria-hidden="true" />
            <span>{copy.brandLabel}</span>
          </span>
          {detail && <h1 className="otv-review-title">{detail.review.title}</h1>}
        </div>
        {detail && (
          <div className="otv-review-actions">
            <span className={statusClass} data-testid="review-player-status-badge">
              {copy.statusLabels[detail.review.status]}
            </span>
            {detail.review.expiresAt && (
              <span className="otv-review-pill">
                <RiTimeLine size={12} aria-hidden="true" />
                <span>{copy.expiresPrefix}: {detail.review.expiresAt.slice(0, 10)}</span>
              </span>
            )}
          </div>
        )}
      </header>

      {loading && (
        <div className="otv-review-gate" data-testid="review-player-loading">
          <p>{copy.loading}</p>
        </div>
      )}

      {!loading && notFound && (
        <div className="otv-review-gate" data-testid="review-player-not-found">
          <div className="otv-review-gate-card">
            <RiErrorWarningLine size={28} aria-hidden="true" />
            <h1 className="otv-review-title">{copy.notFoundTitle}</h1>
            <p className="otv-review-comment-body">{copy.notFoundDesc}</p>
          </div>
        </div>
      )}

      {!loading && !notFound && passwordRequired && (
        <div className="otv-review-gate" data-testid="review-password-gate">
          <div className="otv-review-gate-card">
            <RiLockPasswordLine size={28} aria-hidden="true" />
            <h1 className="otv-review-title">{copy.passwordTitle}</h1>
            <p className="otv-review-comment-body">{copy.passwordDesc}</p>
            {error && <Alert variant="error" compact>{error}</Alert>}
            <label className="otv-review-field">
              <span className="otv-review-label">{copy.passwordLabel}</span>
              <input
                className="otv-input"
                type="password"
                value={passwordInput}
                disabled={unlocking}
                placeholder={copy.passwordPlaceholder}
                data-testid="review-password-input"
                onChange={(e) => setPasswordInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleUnlock();
                }}
              />
            </label>
            <Button
              type="button"
              variant="primary"
              loading={unlocking}
              disabled={!passwordInput.trim() || unlocking}
              data-testid="review-password-submit-btn"
              onClick={() => void handleUnlock()}
            >
              {unlocking ? copy.unlocking : copy.unlockBtn}
            </Button>
          </div>
        </div>
      )}

      {!loading && !notFound && !passwordRequired && !detail && (
        <div className="otv-review-gate" data-testid="review-player-error">
          <div className="otv-review-gate-card">
            <Alert variant="error" compact>{error ?? copy.loadFailed}</Alert>
            <Button
              type="button"
              variant="secondary"
              icon={<RiRefreshLine size={14} aria-hidden="true" />}
              onClick={() => void fetchReview(activePassword)}
            >
              {copy.retry}
            </Button>
          </div>
        </div>
      )}

      {!loading && !notFound && !passwordRequired && detail && (
        <>
          <nav
            className="otv-review-companion-tabs"
            role="tablist"
            aria-label={companion.tabsAriaLabel}
            data-testid="review-companion-tabs"
          >
            <Button
              type="button"
              role="tab"
              size="sm"
              variant="ghost"
              aria-selected={activeTab === 'playback'}
              className={`otv-review-companion-tab ${activeTab === 'playback' ? 'is-active' : ''}`}
              icon={<RiPlayLine size={14} aria-hidden="true" />}
              data-testid="review-tab-playback"
              onClick={() => setActiveTab('playback')}
            >
              {companion.playbackTab}
            </Button>
            <Button
              type="button"
              role="tab"
              size="sm"
              variant="ghost"
              aria-selected={activeTab === 'annotations'}
              className={`otv-review-companion-tab ${activeTab === 'annotations' ? 'is-active' : ''}`}
              icon={<RiChat3Line size={14} aria-hidden="true" />}
              data-testid="review-tab-annotations"
              onClick={() => setActiveTab('annotations')}
            >
              {companion.annotationsTab} ({detail.comments.length})
            </Button>
            <Button
              type="button"
              role="tab"
              size="sm"
              variant="ghost"
              aria-selected={activeTab === 'details'}
              className={`otv-review-companion-tab ${activeTab === 'details' ? 'is-active' : ''}`}
              icon={<RiSparkling2Line size={14} aria-hidden="true" />}
              data-testid="review-tab-details"
              onClick={() => setActiveTab('details')}
            >
              {companion.detailsTab}
            </Button>
          </nav>

          <div className="otv-review-main">
          <section className="otv-review-stage">
            {error && <Alert variant="error" compact>{error}</Alert>}
            {notice && <Alert variant="success" compact>{notice}</Alert>}

            <div className="otv-review-video-wrap">
              {videoUrl ? (
                <video
                  ref={videoRef}
                  className="otv-review-video"
                  src={videoUrl}
                  controls
                  playsInline
                  preload="metadata"
                  data-testid="review-player-video"
                  onTimeUpdate={(e) => setPlayheadMs(Math.round(e.currentTarget.currentTime * 1000))}
                  onSeeked={(e) => setPlayheadMs(Math.round(e.currentTarget.currentTime * 1000))}
                />
              ) : (
                <p className="otv-review-comment-body" data-testid="review-player-no-video">
                  {copy.noVideoSource}
                </p>
              )}
            </div>

            <div className="otv-review-bar">
              <div className="otv-review-actions" aria-label={copy.statusTitle}>
                <Button
                  type="button"
                  size="sm"
                  variant={detail.review.status === 'approved' ? 'primary' : 'secondary'}
                  disabled={updatingStatus}
                  loading={updatingStatus}
                  icon={<RiCheckboxCircleLine size={14} aria-hidden="true" />}
                  data-testid="review-approve-btn"
                  onClick={() => void handleStatusUpdate('approved')}
                >
                  {copy.approveBtn}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={detail.review.status === 'changes_requested' ? 'danger' : 'secondary'}
                  disabled={updatingStatus}
                  icon={<RiAlertLine size={14} aria-hidden="true" />}
                  data-testid="review-request-changes-btn"
                  onClick={() => void handleStatusUpdate('changes_requested')}
                >
                  {copy.requestChangesBtn}
                </Button>
                {detail.review.status !== 'in_review' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={updatingStatus}
                    data-testid="review-reopen-btn"
                    onClick={() => void handleStatusUpdate('in_review')}
                  >
                    {copy.reopenBtn}
                  </Button>
                )}
              </div>

              <div className="otv-review-actions">
                <span className="otv-review-pill" data-testid="review-playhead-badge">
                  <RiTimeLine size={12} aria-hidden="true" />
                  <span>{copy.playheadLabel}: {currentTimecode}</span>
                </span>
                {detail.review.allowDownload && downloadUrl ? (
                  <a
                    href={downloadUrl}
                    download
                    className={buttonClasses('secondary', buttonSizes.sm)}
                    data-testid="review-download-btn"
                  >
                    <RiDownloadLine size={14} aria-hidden="true" />
                    <span>{copy.downloadBtn}</span>
                  </a>
                ) : (
                  <span className="otv-review-pill" data-testid="review-download-disabled">
                    <RiDownloadLine size={12} aria-hidden="true" />
                    <span>{copy.downloadLockedHint}</span>
                  </span>
                )}
              </div>
            </div>

            <section className="otv-review-storyboard-strip" data-testid="review-storyboard-strip" aria-label={companion.storyboardHeading}>
              <div className="otv-review-comment-head">
                <span className="otv-review-label" style={{ color: 'var(--otv-text-1)' }}>{companion.storyboardHeading}</span>
                <span className="otv-review-label">{companion.timelineSummary}: {currentTimecode}</span>
              </div>
              {detail.comments.length === 0 ? (
                <p className="otv-review-comment-body">{companion.storyboardHint}</p>
              ) : (
                <div className="otv-review-storyboard-chips">
                  {detail.comments.map((comment) => {
                    const tc = formatReviewTimecode(comment.timecodeMs);
                    return (
                      <Button
                        key={`marker-${String(comment.id)}`}
                        type="button"
                        size="xs"
                        variant="secondary"
                        aria-label={copy.seekLabel(tc)}
                        onClick={() => handleSeek(comment)}
                      >
                        {tc}
                      </Button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="otv-review-details-card" data-testid="review-details-card" aria-label={companion.remixHeading}>
              <div className="otv-review-comment-head">
                <span className="otv-review-label" style={{ color: 'var(--otv-text-1)' }}>
                  {companion.remixHeading}
                </span>
                <span className="otv-review-pill">
                  {companion.commentsCountLabel(detail.comments.length)}
                </span>
              </div>
              <p className="otv-review-comment-body">{companion.remixDescription}</p>
              <div className="otv-review-details-meta">
                <span className="otv-review-pill">
                  {companion.statusSummaryLabel}: {copy.statusLabels[detail.review.status]}
                </span>
                <span className="otv-review-pill">
                  {detail.review.allowDownload ? companion.downloadReadyLabel : companion.downloadDisabledLabel}
                </span>
                <span className="otv-review-pill">
                  {companion.expiresLabel}: {detail.review.expiresAt ? detail.review.expiresAt.slice(0, 10) : companion.noExpiryLabel}
                </span>
              </div>
              <div className="otv-review-details-actions">
                <a
                  href="/apps"
                  className={buttonClasses('primary', buttonSizes.sm)}
                  data-testid="review-remix-apps-link"
                >
                  <RiSparkling2Line size={14} aria-hidden="true" />
                  <span>{companion.remixCta}</span>
                </a>
                <a
                  href="/"
                  className={buttonClasses('secondary', buttonSizes.sm)}
                  data-testid="review-open-studio-link"
                >
                  <span>{companion.openStudioCta}</span>
                </a>
              </div>
            </section>
          </section>

          <aside className="otv-review-sidebar" aria-label={copy.commentsTitle}>
            <div className="otv-review-comment-head">
              <span className="otv-review-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)', color: 'var(--otv-text-1)' }}>
                <RiChat3Line size={14} aria-hidden="true" />
                <span>{copy.commentsTitle} ({detail.comments.length})</span>
              </span>
            </div>

            <div className="otv-review-comments" data-testid="review-comments-list">
              {detail.comments.length === 0 ? (
                <p className="otv-review-comment-body" data-testid="review-comments-empty">
                  {copy.emptyComments}
                </p>
              ) : (
                detail.comments.map((comment) => {
                  const tc = formatReviewTimecode(comment.timecodeMs);
                  return (
                    <article key={String(comment.id)} className="otv-review-comment" data-testid={`review-comment-${comment.id}`}>
                      <div className="otv-review-comment-head">
                        <span className="otv-review-label" style={{ color: 'var(--otv-text-1)' }}>
                          {comment.authorName}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-label={copy.seekLabel(tc)}
                          data-testid={`review-comment-seek-${comment.id}`}
                          onClick={() => handleSeek(comment)}
                        >
                          {tc}
                        </Button>
                      </div>
                      <p className="otv-review-comment-body">{comment.body}</p>
                    </article>
                  );
                })
              )}
            </div>

            <div className="otv-review-form">
              <label className="otv-review-field">
                <span className="otv-review-label">{copy.authorLabel}</span>
                <input
                  className="otv-input"
                  value={authorName}
                  disabled={postingComment}
                  placeholder={copy.authorPlaceholder}
                  data-testid="review-comment-author-input"
                  onChange={(e) => setAuthorName(e.target.value)}
                />
              </label>
              <label className="otv-review-field">
                <span className="otv-review-label">{copy.commentLabel}</span>
                <textarea
                  className="otv-input"
                  rows={3}
                  value={commentBody}
                  disabled={postingComment}
                  placeholder={copy.commentPlaceholder}
                  data-testid="review-comment-body-input"
                  onChange={(e) => setCommentBody(e.target.value)}
                />
              </label>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={postingComment}
                disabled={postingComment}
                data-testid="review-comment-submit-btn"
                onClick={() => void handleAddComment()}
              >
                {postingComment ? copy.addingComment : copy.addCommentAt(currentTimecode)}
              </Button>
            </div>
          </aside>
        </div>
        </>
      )}
    </main>
  );
}

export default function ReviewPlayerPage() {
  const { token = '' } = useParams<{ token: string }>();
  return <ReviewPlayerView token={token} />;
}
