import { emitEvent } from '../events.ts';
import type { ProjectStore } from '../projects/store.ts';
import { ModelUnavailableError } from '../providers/store.ts';
import { WorkflowExecutor } from './executor.ts';

let installed = false;

function executorStore(executor: WorkflowExecutor): ProjectStore {
  return (executor as unknown as { store: ProjectStore }).store;
}

function isAiapbotUnavailable(error: unknown): error is ModelUnavailableError {
  if (!(error instanceof ModelUnavailableError)) return false;
  const modelId = error.modelId.trim().toLowerCase();
  return modelId === 'aiapbot' || modelId.startsWith('lf/');
}

export async function persistFailedNodeRun(
  executor: WorkflowExecutor,
  projectId: string,
  canvasId: string | undefined,
  nodeId: string,
  error: unknown,
  aborted?: boolean,
) {
  if (aborted || !isAiapbotUnavailable(error)) return;
  const store = executorStore(executor);
  const message = error instanceof Error ? error.message : String(error);
  try {
    const canvas = await store.getCanvas(projectId, canvasId);
    const node = canvas.nodes.find((item) => item.id === nodeId);
    if (!node || (node.data.status === 'error' && node.data.errorMessage)) return;
    const updated = await store.updateNode(projectId, canvas.id, nodeId, {
      data: { status: 'error', errorMessage: message },
    });
    emitEvent({
      type: 'canvas:updated',
      projectId,
      canvasId: updated.canvas.id,
      payload: { canvas: updated.canvas },
    });
  } catch {
    // fail-open: keep the original run failure even if the canvas write cannot land.
  }
}

export function installRunNodeErrorPersistence() {
  if (installed) return;
  installed = true;
  const original = WorkflowExecutor.prototype.runNode;
  WorkflowExecutor.prototype.runNode = async function (projectId, canvasId, nodeId, options = {}, workflowRevision) {
    try {
      return await original.call(this, projectId, canvasId, nodeId, options, workflowRevision);
    } catch (error) {
      await persistFailedNodeRun(this, projectId, canvasId, nodeId, error, options.signal?.aborted);
      throw error;
    }
  };
}
