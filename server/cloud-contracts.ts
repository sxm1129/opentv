import type {
  AssetItem,
  ModelDescriptor,
  ModelModality,
  ProjectMetadata,
  ProviderKind,
  UserSettingsConfig,
  WorkflowJob,
} from '../shared/types.ts';
import type { RuntimeConfig } from '../shared/runtime-config.ts';
import type {
  BootstrappedUiPreferences,
  UiPreferenceWriteSource,
} from '../shared/ui-preferences.ts';

/**
 * Internal server-only media payload.
 * The `file` path must never escape into client DTOs or persisted job results.
 */
export type MediaOutput =
  | { buffer: Buffer; mimeType: string; file?: never }
  | { file: string; mimeType: string; sizeBytes: number; dispose(): Promise<void>; buffer?: never };

export interface JobScope {
  tenantWorkspaceId: string;
  userId: string;
  projectId: string;
}

export interface JobSnapshot {
  job: WorkflowJob;
  result?: unknown;
}

export interface JobLeaseHandle {
  epoch: string;
  signal: AbortSignal;
  releaseCompleted(resultJson?: unknown): Promise<void>;
  /** Release the concurrency slot immediately when polling moves to waiting/unknown. */
  releaseDetached(): Promise<void>;
  releaseFailed(errorCode: string | undefined, safeMessage: string): Promise<void>;
}

export interface JobSchedulerAdapter {
  hasQueueCapacity(scope: JobScope): Promise<boolean>;
  accept(
    scope: JobScope,
    job: WorkflowJob,
    submissionKey: string,
    requestDigest: string,
    spec: unknown,
  ): Promise<{ snapshot: JobSnapshot; created: boolean }>;
  enqueueAndAcquire(input: {
    scope: JobScope;
    job: WorkflowJob;
    unitId: string;
    resourceClass: 'remote' | 'ffmpeg';
    signal: AbortSignal;
    onQueuePosition: (aheadCount: number) => void;
  }): Promise<JobLeaseHandle>;
  finish(scope: JobScope, runEpoch: string, snapshot: JobSnapshot): Promise<boolean>;
  /** Finalize an accepted job that completed or failed without holding a work-unit lease (e.g. parent workflow). */
  finishAccepted?(scope: JobScope, jobId: string, snapshot: JobSnapshot): Promise<boolean>;
  /** Finalize an accepted job that failed before acquiring a work-unit lease. */
  failAccepted?(scope: JobScope, jobId: string, snapshot: JobSnapshot): Promise<boolean>;
  /** Register an AbortController to abort promptly when a parent workflow is cancelled. */
  registerWorkflowCancel?(jobId: string, controller: AbortController): () => void;
  checkWorkflowCancelled?(scope: JobScope, jobId: string, controller: AbortController): Promise<boolean>;
  /** Sync global resource_limits capacities with runtime configuration. */
  syncResourceLimits?(limits: { ffmpeg: number; remote: number }): Promise<void>;
  /** Wake local queued lease waiters after a slot is freed (e.g. from PG LISTEN/NOTIFY). */
  wakeWaiters?(resourceClass?: 'remote' | 'ffmpeg'): void;
  lookupPersistedJob(scope: JobScope, jobId: string): Promise<JobSnapshot | undefined>;
  cancel(scope: JobScope, jobId: string): Promise<{ ok: boolean; job: WorkflowJob }>;
}

export interface CloudLiveAssetEntry {
  rel: string;
  sizeBytes: number;
  mtimeIso: string;
  item: AssetItem;
  versionId: string;
}

export interface CloudAssetHeadResult {
  exists: boolean;
  sizeBytes?: number;
  contentType?: string;
  etag?: string;
  unavailable?: boolean;
}

export interface CloudAssetStorageAdapter {
  listLiveAssets(projectId: string): Promise<CloudLiveAssetEntry[] | undefined>;
  getAssetVersion?(projectId: string, rel: string): Promise<{
    versionId: string;
    sizeBytes: number;
    sha256: string;
    item: AssetItem;
  } | undefined>;
  putAssetFile(input: {
    projectId: string;
    rel: string;
    sourcePath: string;
    item: AssetItem;
    signal?: AbortSignal;
  }): Promise<{
    versionId: string;
    sizeBytes: number;
    sha256: string;
    item: AssetItem;
  }>;
  updateAssetMetadata(input: {
    projectId: string;
    rel: string;
    sha256: string;
    item: AssetItem;
  }): Promise<boolean>;
  materializeAsset(input: {
    projectId: string;
    rel: string;
    destAbsPath: string;
    signal?: AbortSignal;
  }): Promise<boolean>;
  deleteAsset(input: { projectId: string; rel: string }): Promise<void>;
  headAsset(input: {
    projectId: string;
    rel: string;
    signal?: AbortSignal;
  }): Promise<CloudAssetHeadResult>;
  getReadRedirectUrl?(input: {
    projectId: string;
    rel: string;
    range?: string;
    sizeBytes?: number;
    contentType?: string;
  }): Promise<string | null>;
}

export interface CloudProjectHooks {
  managedProjectsRoot?: (tenantWorkspaceId: string) => string;
  listReadyProjectIds?: () => Promise<ReadonlySet<string> | undefined>;
  onProjectReserved?: (projectId: string, rootDir: string) => Promise<void>;
  commitCreation?: (projectId: string, project: ProjectMetadata) => Promise<void>;
  abortCreation?: (projectId: string, rootDir: string) => Promise<void>;
  onProjectDeleted?: (projectId: string) => Promise<void>;
  assetStorage?: CloudAssetStorageAdapter;
  isEvictionEnabled?: () => boolean;
}

export interface CloudTenantSettingsAdapter {
  getUserSettings(): Promise<UserSettingsConfig | undefined>;
  getBootstrappedUiPreferences(): Promise<BootstrappedUiPreferences | undefined>;
  updateUserSettings(
    patch: Partial<UserSettingsConfig> & { usageOnly?: boolean },
    options?: { uiPreferenceSource?: UiPreferenceWriteSource },
  ): Promise<UserSettingsConfig>;
}

export interface CloudTenantCredential {
  apiKey?: string;
  keyId?: string;
  keyVersion?: number;
  keyFingerprint?: string;
  enabled?: boolean;
  baseUrl?: string;
}

export interface CloudBillingReserveInput {
  opId: string;
  jobId?: string;
  projectId?: string;
  nodeId?: string;
  batchIdx?: number;
  callIdx: number;
  modality: ModelModality;
  modelId: string;
  providerId: string;
  keyId?: string;
  resolution?: string;
  aspectRatio?: string;
  durationSec?: number;
  quantity?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  charCount?: number;
  upstreamPreflightCny?: string;
  requestDigest?: string;
  metadata?: Record<string, unknown>;
}

export interface CloudBillingReservation {
  opId: string;
  upstreamIdempotencyKey?: string;
  estimateMicro: string;
  created?: boolean;
  state?: string;
}

export interface CloudBillingSettleInput {
  opId: string;
  taskId?: string;
  actualMicro?: string;
  metadata?: Record<string, unknown>;
}

export interface CloudBillingReleaseInput {
  opId: string;
  reason?: string;
}

export interface CloudBillingPendingInput {
  opId: string;
  taskId?: string;
  state: 'pending' | 'unknown';
}

export interface CloudProviderHooks {
  tenantSettings?: CloudTenantSettingsAdapter;
  tenantCredentialHook?: (
    providerId: string,
    kind: ProviderKind,
  ) => Promise<CloudTenantCredential | undefined>;
  recoveryCredentialHook?: (accountHash: string) => Promise<CloudTenantCredential | undefined>;
  catalogPartitionKey?: () => string | undefined;
  isModelAllowed?: (model: ModelDescriptor) => boolean;
  /** Reserved for M2 quota ledger wiring in ProviderService / WorkflowExecutor. */
  billingHook?: {
    reserve?: (input: CloudBillingReserveInput) => Promise<CloudBillingReservation>;
    markDispatching?: (input: { opId: string }) => Promise<void>;
    settle?: (input: CloudBillingSettleInput) => Promise<void>;
    release?: (input: CloudBillingReleaseInput) => Promise<void>;
    markPendingOrUnknown?: (input: CloudBillingPendingInput) => Promise<void>;
    lookupOpByTaskId?: (taskId: string) => Promise<string | undefined>;
  };
}

export interface CloudUploadLimiter {
  acquire(
    scopeKey: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<() => void>;
}

export interface CloudServerOptions {
  /** Authoritative runtime snapshot honored even when `canAccessProject` is set. */
  runtimeSnapshot?: RuntimeConfig;
  /** Additional HTTPS origins appended to CSP `connect-src` (e.g. S3/CDN origin). */
  extraConnectSrc?: readonly string[];
  /** Emit `data-opentv-cloud="1"` on served HTML so SPA bootstraps cloud session mode. */
  cloudModeMarker?: boolean;
  /** Force built-in `opentv-native` agent and disallow external CLI agents. */
  lockNativeAgentOnly?: boolean;
  /** Optional whitelist restricting built-in + extra tools exposed to pi-embedded. */
  allowedNativeTools?: ReadonlySet<string>;
  /** Optional per-tool-call charge hook for in-process pi-embedded turns. */
  onAgentTurnCharge?: (input: { sessionId: string; turnId: string; toolCallId: string }) => Promise<void>;
  projectHooks?: CloudProjectHooks;
  providerHooks?: CloudProviderHooks;
  scheduler?: JobSchedulerAdapter;
  uploadLimiter?: CloudUploadLimiter;
  /** Optional safe health check fields (never include local paths). */
  healthDetails?: () => Record<string, unknown>;
  /** Optional periodic check to close active SSE streams after session revocation. */
  verifyActiveSession?: (req: Request) => Promise<boolean>;
}
