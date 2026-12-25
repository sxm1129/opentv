import { validationMessage } from '../../shared/node-validation.ts';
import { ModelUnavailableError } from '../providers/store.ts';
import { CANVAS_REVISION_PATTERN, CanvasRevisionConflictError } from '../projects/store.ts';
import { NodeValidationError } from '../workflows/executor.ts';
import type { McpToolResultPayload } from './tools.ts';
import type { McpRetryAction } from '../tracking-inputs.ts';
import { AiapbotImageAspectError, MissingProviderCredentialsError, ProviderRequestError } from '../providers/errors.ts';

const checkJob = 'Check the job and provider status before submitting again. Do not retry automatically.';
const cancelled = 'Stopped locally. Charges may still apply. ' + checkJob;

const failedJob = 'The operation failed. ' + checkJob;

function missingWeights(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'H3_WEIGHTS_MISSING';
}

export function mutationMessage(error: unknown, action: McpRetryAction, importing: boolean): string {
  if (action === 'cancelled') return importing ? 'Import stopped. Check project assets before importing again.' : cancelled;
  if (action === 'fix_input') return 'Invalid arguments. Check the tool input schema.';
  if (action === 'refresh_canvas') return 'Canvas revision conflict. Refresh the canvas before making changes.';
  if (action === 'retry_later') return 'Project busy. No operation started. Try again later.';
  const raw = error instanceof Error ? error.message : '';
  if (error instanceof MissingProviderCredentialsError) {
    const provider = /^(fal|AtlasCloud|WaveSpeed) API key is missing\b/.exec(raw)?.[1];
    return (provider ? provider + ' API key is missing.' : 'Provider credentials are missing.') + ' Check Model Providers.';
  }
  if (error instanceof ProviderRequestError && error.code) {
    if (error.code === 'provider_billing_open') {
      return `Provider task ${error.taskId ? `${error.taskId} ` : ''}may still be billing. ${checkJob}`;
    }
    const reason = error.code === 'byok_auth_failed'
      ? 'authentication failed'
      : error.code === 'byok_insufficient_balance'
        ? 'balance is insufficient'
        : 'access was denied';
    return `Provider ${error.providerId} ${reason} (HTTP ${error.status}). Check Model Providers.`;
  }
  if (error instanceof ModelUnavailableError) {
    const modelId = error.modelId?.trim() || '';
    if (modelId === 'aiapbot' || modelId.toLowerCase().startsWith('lf/')) {
      return `Aiapbot model ${modelId} is not available. Choose an available Aiapbot model.`;
    }
    const models = ['opendesign:happywan-lite', 'opendesign:nano-banana-3-lite', 'opendesign:nano-banana-2-lite']
      .filter(id => error.alternatives.includes(id));
    return 'Select an available model or switch workspaces.' + (models.length ? ' Available: ' + models.join(', ') : '');
  }
  if (error instanceof NodeValidationError && error.code) {
    return validationMessage(error.code, 'zh-CN') + ' ' + validationMessage(error.code, 'en-US');
  }
  if (error instanceof NodeValidationError) return 'Invalid node configuration. Check the node inputs and model settings.';
  if (importing) return 'Import failed. Check project assets, file access, format and attachment target before importing again.';
  if (missingWeights(error)) return 'Local H3 weights are missing. Install or repair the weights in Model Providers. ' + checkJob;
  if (error instanceof Error && error.name === 'TimeoutError') return 'The request timed out. ' + checkJob;
  if (error instanceof AiapbotImageAspectError) return error.message;
  return failedJob;
}

// Job and node reads can repeat a provider failure long after the original
// request. Project only diagnostic fields, without modifying the stored job.
export function publicSnapshot(key: string, value: unknown): unknown {
  if (key === 'errorMessage' && typeof value === 'string' && value) return failedJob;
  if (!value || typeof value !== 'object' || !('status' in value) || !('kind' in value) || !('projectId' in value)) return value;
  if (value.status !== 'error' && value.status !== 'cancelled' && value.status !== 'waiting') return value;
  const reason = value.status === 'cancelled' ? cancelled : value.status === 'waiting' ? checkJob : failedJob;
  return { ...value, ...('message' in value ? { message: reason } : {}), ...('error' in value ? { error: reason } : {}) };
}

export function toolFailure(error: unknown, message: string, retry: Record<string, unknown>): McpToolResultPayload {
  if (error instanceof NodeValidationError) {
    const payload = {
      ...retry,
      error: message,
      code: 'node_validation_error',
      ...(error.code ? { reason: error.code } : {}),
    };
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: payload,
    };
  }
  if (error instanceof CanvasRevisionConflictError) {
    const payload = {
      ...retry,
      error: message,
      code: error.code,
      ...(CANVAS_REVISION_PATTERN.test(error.expectedRevision) ? { expectedRevision: error.expectedRevision } : {}),
      ...(CANVAS_REVISION_PATTERN.test(error.currentRevision) ? { currentRevision: error.currentRevision } : {}),
      hint: 'Re-read the canvas with opentv_get_canvas to obtain the latest canvasRevision before retrying.',
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }
  if (error instanceof ProviderRequestError && error.code) {
    const payload = {
      ...retry,
      error: message,
      code: error.code,
      providerId: error.providerId,
      providerKind: error.providerKind,
      status: error.status,
      ...(error.taskId ? { taskId: error.taskId } : {}),
    };
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: payload,
    };
  }
  if (error instanceof AiapbotImageAspectError) {
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { ...retry, error: message, code: error.code, modelId: error.modelId, aspectRatio: error.aspectRatio },
    };
  }
  if (error instanceof ModelUnavailableError) {
    const modelId = error.modelId?.trim() || '';
    if (modelId === 'aiapbot' || modelId.toLowerCase().startsWith('lf/')) {
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { ...retry, error: message, code: 'model_unavailable', modelId },
      };
    }
  }
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { ...retry, ...(missingWeights(error) ? { code: 'H3_WEIGHTS_MISSING' } : {}), error: message },
  };
}
