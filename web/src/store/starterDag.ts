import type { AspectRatio, CanvasDocument, CanvasEdge, CanvasNode, CanvasNodeData, NodeType } from '@shared/types';
import type { Locale } from '../i18n/locale';
import { getNodeLabels } from '../i18n/node-labels';

export function defaultNodeLabels(locale: Locale): Record<NodeType, string> {
  return getNodeLabels(locale);
}

export function buildCloudStarterDag(
  prompt: string,
  aspectRatio: AspectRatio,
  makeDefaults: (nodeType: NodeType, aspectRatio: AspectRatio) => CanvasNodeData,
): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const textId = 'node-text-starter';
  const directorId = 'node-director-starter';
  const imageId = 'node-image-starter';
  const videoId = 'node-video-starter';
  const editorId = 'node-editor-starter';
  const nodes: CanvasNode[] = [
    {
      id: textId,
      type: 'text',
      position: { x: 80, y: 200 },
      data: { ...makeDefaults('text', aspectRatio), prompt, outputText: prompt },
    },
    {
      id: directorId,
      type: 'director',
      position: { x: 420, y: 200 },
      data: { ...makeDefaults('director', aspectRatio), prompt },
    },
    { id: imageId, type: 'image', position: { x: 760, y: 200 }, data: makeDefaults('image', aspectRatio) },
    { id: videoId, type: 'video', position: { x: 1100, y: 200 }, data: makeDefaults('video', aspectRatio) },
    { id: editorId, type: 'editor', position: { x: 1440, y: 200 }, data: makeDefaults('editor', aspectRatio) },
  ];
  const edges: CanvasEdge[] = [
    { id: 'edge-starter-text-director', source: textId, sourceHandle: 'out_text', target: directorId, targetHandle: 'prompt' },
    { id: 'edge-starter-director-image', source: directorId, sourceHandle: 'out_text', target: imageId, targetHandle: 'prompt' },
    { id: 'edge-starter-image-video', source: imageId, sourceHandle: 'out_image', target: videoId, targetHandle: 'first_frame' },
    { id: 'edge-starter-video-editor', source: videoId, sourceHandle: 'out_video', target: editorId, targetHandle: 'video' },
  ];
  return { nodes, edges };
}

export async function applyCloudStarterDag(params: {
  projectId: string;
  canvasId: string;
  key: string;
  prompt: string;
  aspectRatio: AspectRatio;
  hasCanvas: boolean;
  makeDefaults: (nodeType: NodeType, aspectRatio: AspectRatio) => CanvasNodeData;
  updateCanvas: (key: string, patch: Pick<CanvasDocument, 'nodes' | 'edges' | 'updatedAt'>) => void;
  saveCanvas: (projectId: string, canvasId: string, immediate: boolean) => Promise<void>;
}): Promise<void> {
  if (!params.hasCanvas) return;
  const { nodes, edges } = buildCloudStarterDag(params.prompt, params.aspectRatio, params.makeDefaults);
  params.updateCanvas(params.key, { nodes, edges, updatedAt: new Date().toISOString() });
  await params.saveCanvas(params.projectId, params.canvasId, true);
}
