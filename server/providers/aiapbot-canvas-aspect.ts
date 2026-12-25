import { aiapbotUndeclaredImageAspectRatios } from './aiapbot-image-tables.ts';

/** Agent create defaults omitted image aspect to 16:9. Auto-only Aiapbot models must persist auto instead. */
export function reconcileAiapbotBoundImageAspect(
  modelId: string,
  aspectRatio: string | undefined,
): 'auto' | undefined {
  const ratios = aiapbotUndeclaredImageAspectRatios(modelId) ?? ['auto'];
  if (!(ratios.length === 1 && ratios[0] === 'auto')) return;
  if (aspectRatio === undefined || aspectRatio === '16:9') return 'auto';
}

export function reconcileAiapbotCanvasImageAspects<T extends {
  type: string;
  data: { model?: string; providerId?: string; mode?: string; aspectRatio?: string };
}>(nodes: T[]): T[] {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.type !== 'image' || node.data.mode === 'upscale') return node;
    const modelId = node.data.model?.trim() || '';
    const providerId = node.data.providerId?.trim() || '';
    if (!(providerId === 'aiapbot' || modelId.toLowerCase().startsWith('lf/'))) return node;
    const aspectRatio = reconcileAiapbotBoundImageAspect(modelId, node.data.aspectRatio);
    if (!aspectRatio) return node;
    changed = true;
    return { ...node, data: { ...node.data, aspectRatio } };
  });
  return changed ? next : nodes;
}
