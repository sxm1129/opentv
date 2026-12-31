import { randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BRAND } from '../../shared/brand.ts';
import { NODE_RESOLUTIONS } from '../../shared/model-capabilities.ts';
import { WORKFLOW_TEMPLATE_CATEGORIES } from '../../shared/types.ts';
import type { AgentFileOperation } from '../../shared/agent-types.ts';
import type { AgentMessage, AgentSession, AspectRatio, CanvasNode, NodeType } from '../../shared/types.ts';
import { turnHeaders } from '../local-auth.ts';
import { DEFAULT_MCP_TOOL_TIMEOUT_SEC } from '../mcp/hosts.ts';
import type { ChatToolDefinition } from '../providers/atlascloud.ts';

export const ATTACHMENT_EXCERPT_MAX_BYTES = 16 * 1024;
export const MAX_TURN_IMAGES = 8;
export const MAX_CODEX_IMAGE_BYTES = 20 * 1024 * 1024;

export function isExcerptTextFile(mimeType?: string, filename?: string): boolean {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (
    /^application\/(?:json|javascript|typescript|xml|yaml|x-yaml|x-subrip|x-shellscript|x-python)$/i.test(
      mime,
    )
  ) {
    return true;
  }
  const ext = path.extname(filename || '').toLowerCase();
  return [
    '.txt',
    '.md',
    '.markdown',
    '.csv',
    '.fountain',
    '.srt',
    '.vtt',
    '.lrc',
    '.ass',
    '.ssa',
    '.json',
    '.yaml',
    '.yml',
    '.xml',
    '.toml',
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.py',
    '.sh',
    '.html',
    '.css',
    '.scss',
    '.sql',
    '.svg',
  ].includes(ext);
}

export function isCodexLocalImageFile(mimeType?: string, filename?: string): boolean {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/webp' || mime === 'image/gif') {
    return true;
  }
  const ext = path.extname(filename || '').toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
}

export function sliceUtf8Bytes(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end > 0 ? end : maxBytes);
}

export const APPROVAL_TIMEOUT_MS = 120_000;

export const NATIVE_AGENT_TOOLS: ChatToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_project_snapshot',
      description:
        `Read the current ${BRAND.displayName} project metadata, story entities (characters/scenes/props), active canvas nodes, edges, and workspace files.`,
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string', description: 'Optional canvas ID, defaults to active canvas' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_models',
      description:
        'List currently usable (available: true) AI models for text, image, video, or audio generation based on active credentials/OpenDesign sign-in.',
      parameters: {
        type: 'object',
        properties: {
          modality: { type: 'string', enum: ['text', 'image', 'video', 'audio'] },
          providerId: { type: 'string' },
          query: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: 'Update the structured multi-step execution plan shown live in the timeline.',
      parameters: {
        type: 'object',
        properties: {
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['content', 'status'],
            },
          },
        },
        required: ['entries'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_canvas_node',
      description: 'Create a node on the project canvas (script/text, image, video, audio, or editor).',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          type: { type: 'string', enum: ['text', 'script', 'image', 'video', 'audio', 'editor', 'director'] },
          title: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          prompt: { type: 'string' },
          dialogueText: { type: 'string' },
          voiceId: { type: 'string', description: 'Preserve existing voices. Only omit for a new shot with a declared default. Ask before changing a voice.' },
          speakerVoice: { type: 'string' },
          model: { type: 'string' },
          providerId: { type: 'string' },
          mode: { type: 'string' },
          audioTrackKind: { type: 'string', enum: ['voiceover', 'bgm', 'sfx'] },
          aspectRatio: { type: 'string', enum: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'] },
          durationSec: { type: 'number' },
          generateAudio: { type: 'boolean' },
          resolution: { type: 'string', enum: NODE_RESOLUTIONS },
        },
        required: ['type', 'title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_canvas_node',
      description: 'Update an existing node prompt, title, model, parameters, or dialogue.',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          nodeId: { type: 'string' },
          title: { type: 'string' },
          prompt: { type: 'string' },
          dialogueText: { type: 'string' },
          voiceId: { type: 'string', description: 'Use the user-confirmed voice ID for this shot only.' },
          speakerVoice: { type: 'string' },
          model: { type: 'string' },
          providerId: { type: 'string' },
          mode: { type: 'string' },
          audioTrackKind: { type: 'string', enum: ['voiceover', 'bgm', 'sfx'] },
          aspectRatio: { type: 'string' },
          durationSec: { type: 'number' },
          generateAudio: { type: 'boolean' },
          resolution: { type: 'string' },
        },
        required: ['nodeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_node',
      description: 'Delete a node and all edges connected to it from the active canvas.',
      parameters: {
        type: 'object',
        required: ['nodeId'],
        properties: {
          canvasId: { type: 'string' },
          nodeId: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'connect_nodes',
      description: 'Connect an upstream source node to a downstream target node (prompt / image / video / audio flow).',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          sourceNodeId: { type: 'string' },
          targetNodeId: { type: 'string' },
          label: { type: 'string' },
        },
        required: ['sourceNodeId', 'targetNodeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_story_entity',
      description: 'Save a reusable character, scene, or prop bible entity for consistent multi-shot creation.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['character', 'scene', 'prop'] },
          name: { type: 'string' },
          description: { type: 'string' },
          visualPrompt: { type: 'string' },
          voiceId: { type: 'string' },
        },
        required: ['kind', 'name', 'description'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'disconnect_nodes',
      description: 'Disconnect an edge by edgeId or by (source, target) node IDs on the active canvas.',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          edgeId: { type: 'string' },
          source: { type: 'string' },
          target: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'batch_build_workflow',
      description: 'Create or replace multiple connected workflow nodes and edges in one atomic operation (great for multi-shot short dramas or motion comics).',
      parameters: {
        type: 'object',
        required: ['nodes'],
        properties: {
          replaceExisting: { type: 'boolean' },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              required: ['type'],
              properties: {
                id: { type: 'string' },
                key: { type: 'string' },
                refId: { type: 'string' },
                type: { type: 'string', enum: ['text', 'script', 'director', 'image', 'video', 'audio', 'editor'] },
                label: { type: 'string' },
                prompt: { type: 'string' },
                dialogueText: { type: 'string' },
                model: { type: 'string' },
                providerId: { type: 'string' },
                mode: { type: 'string' },
                audioTrackKind: { type: 'string', enum: ['voiceover', 'bgm', 'sfx'] },
                aspectRatio: { type: 'string' },
                resolution: { type: 'string' },
                durationSec: { type: 'number' },
                generateAudio: { type: 'boolean' },
                voiceId: { type: 'string', description: 'Preserve existing voices. Only omit for a new shot with a declared default. Ask before changing a voice.' },
                speakerVoice: { type: 'string' },
                position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
              },
            },
          },
          edges: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                target: { type: 'string' },
                sourceKey: { type: 'string' },
                targetKey: { type: 'string' },
                sourceHandle: { type: 'string' },
                targetHandle: { type: 'string' },
                label: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_node',
      description: 'Execute a single generation node (script/text, image, video, audio, or editor stitch) immediately.',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          nodeId: { type: 'string' },
        },
        required: ['nodeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_workflow',
      description: 'Execute only the named nodes in dependency order. Specify non-empty nodeIds OR all:true for an explicitly authorized full run.',
      parameters: {
        type: 'object',
        properties: {
          canvasId: { type: 'string' },
          nodeIds: { type: 'array', minItems: 1, items: { type: 'string' } },
          all: { type: 'boolean' },
          concurrency: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stitch_video_clips',
      description: 'Concatenate multiple generated video clips and optional voiceover/BGM audio using FFmpeg into a final MP4.',
      parameters: {
        type: 'object',
        properties: {
          clipUrlsOrPaths: { type: 'array', items: { type: 'string' } },
          audioUrlOrPath: { type: 'string' },
          outputTitle: { type: 'string' },
        },
        required: ['clipUrlsOrPaths'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_canvas_file',
      description: 'Read any project workspace file (e.g. project.json, canvases/canvas-1.canvas.json, assets/scripts/...).',
      parameters: {
        type: 'object',
        properties: {
          relativePath: { type: 'string' },
        },
        required: ['relativePath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_canvas_file',
      description: 'Create or update a text/Markdown/JSON file inside the project workspace.',
      parameters: {
        type: 'object',
        properties: {
          relativePath: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['relativePath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_entities',
      description: 'Extract recurring characters (with distinct voiceIds), scenes, and props from text or a script/director node and persist them to project.entities.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          text: { type: 'string' },
          createCharacterNodes: { type: 'boolean' },
          createMaterialPresets: { type: 'boolean' },
          model: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_project_files',
      description: `List files inside the ${BRAND.displayName} project folder.`,
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_templates',
      description: `List built-in and saved WorkflowTemplates (${WORKFLOW_TEMPLATE_CATEGORIES.join(', ')}).`,
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: [...WORKFLOW_TEMPLATE_CATEGORIES] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'instantiate_template',
      description: 'Create a new canvas tab inside the current project from a WorkflowTemplate.',
      parameters: {
        type: 'object',
        required: ['templateId'],
        properties: {
          templateId: { type: 'string' },
          name: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_node',
      description: 'Read one node in detail (prompt, params, input/output assets, takeHistory, errorMessage, and connected edges).',
      parameters: {
        type: 'object',
        required: ['nodeId'],
        properties: {
          nodeId: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_job',
      description: 'Read live status, progress, and outputs of a WorkflowJob by jobId.',
      parameters: {
        type: 'object',
        required: ['jobId'],
        properties: {
          jobId: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_jobs',
      description: 'List recent and active WorkflowJobs for the current project, optionally filtered by status.',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['queued', 'running', 'waiting', 'completed', 'error', 'cancelled'] },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_media',
      description: 'Probe a project asset or canvas node outputs with FFprobe to verify playability, duration, resolution, and codecs.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          relativePath: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'import_asset',
      description: 'Reference an existing project asset by assetRelativePath and optionally attach it to a node or create a media node.',
      parameters: {
        type: 'object',
        properties: {
          assetRelativePath: { type: 'string' },
          category: { type: 'string' },
          role: { type: 'string' },
          attachToNodeId: { type: 'string' },
          createNode: { type: 'boolean' },
          nodeLabel: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_job',
      description: 'Abort an in-flight WorkflowJob via AbortController and mark it cancelled.',
      parameters: {
        type: 'object',
        required: ['jobId'],
        properties: {
          jobId: { type: 'string' },
        },
      },
    },
  },
];

// Old sessions recorded only the last host and canvas. Keep the original
// messages byte-for-byte intact, including across subsequent engine switches.
export function historyWithOrigin(session: AgentSession): AgentMessage[] {
  const last = session.messages.findLast(m => m.role === 'user');
  if (!session.legacyOrigin && session.canvasId && last && (!last.agentId || !last.canvasId)
    && (!last.agentId || last.agentId === session.agentId) && (!last.canvasId || last.canvasId === session.canvasId)) {
    session.legacyOrigin = { messageId: last.id, agentId: session.agentId, canvasId: session.canvasId };
  }
  const origin = session.legacyOrigin;
  if (!origin) return session.messages;
  let legacyTurn = false;
  return session.messages.map(m => {
    if (m.role === 'user') legacyTurn = m.id === origin.messageId;
    if (!legacyTurn || (m.role !== 'user' && m.role !== 'assistant')) return m;
    return { ...m, agentId: m.agentId ?? origin.agentId, canvasId: m.canvasId ?? origin.canvasId };
  });
}

export function summarizeConversationDigest(messages: AgentMessage[], maxItems = 12): string {
  const relevant = messages
    .filter((m) => !m.omitFromContext && (m.role === 'user' || m.role === 'assistant') && m.content.trim())
    .slice(-maxItems);
  return relevant
    .map((m) => {
      const label = m.role === 'user' ? 'User' : `Assistant (${m.agentId || 'agent'})`;
      const trimmed = m.content.trim().slice(0, 600);
      return `- **${label}**: ${trimmed}`;
    })
    .join('\n');
}

export function summarizeChangedFilesForMessage(session: AgentSession, msg: AgentMessage): AgentFileOperation[] | undefined {
  const byTurn = session.turnChangedFiles?.[msg.id];
  if (byTurn?.length) return byTurn;
  return undefined;
}

export function safeParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { // fail-open: malformed JSON returns undefined
    return undefined;
  }
}

export function resolveNativeTurnMaxTokens(modelId: string): number {
  const id = (modelId || '').trim().toLowerCase();
  const isModernClaude =
    /(?:claude|sonnet|opus|haiku)/.test(id) &&
    !/claude-(?:2|instant|3-opus|3-sonnet|3-haiku)/.test(id);
  const isModernOpenAi = /(?:gpt-4\.1|gpt-5|gpt-6|\bo[134](?:[-.]|$))/.test(id);
  const isModernGemini = /gemini-[2-9]/.test(id);
  const isHighCapDeepSeek = /deepseek-(?:r1|reasoner|v[4-9])/.test(id);
  const isModernQwen = /qwen[-.]?3/.test(id);

  if (isModernClaude || isModernOpenAi || isModernGemini || isHighCapDeepSeek || isModernQwen) {
    return 16384;
  }
  return 8192;
}

export function isLengthTruncatedFinishReason(finishReason?: string): boolean {
  const norm = (finishReason || '').trim().toLowerCase();
  return norm === 'length' || norm === 'max_tokens' || norm === 'max_output_tokens';
}

export function parseToolArgumentsJson(
  raw: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || !raw.trim()) {
    return { ok: true, args: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Tool arguments must be a JSON object' };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function voiceFields(args: Record<string, unknown>): Partial<CanvasNode['data']> {
  const voice = args.voiceId ?? args.speakerVoice;
  return typeof voice === 'string' ? { voiceId: voice, speakerVoice: voice } : {};
}

export function dimensionsForAspectRatio(aspectRatio?: AspectRatio): { width: number; height: number } {
  switch (aspectRatio) {
    case '16:9':
      return { width: 1280, height: 720 };
    case '1:1':
      return { width: 1024, height: 1024 };
    case '4:3':
      return { width: 1024, height: 768 };
    case '3:4':
      return { width: 768, height: 1024 };
    case '9:16':
    default:
      return { width: 720, height: 1280 };
  }
}

export const VALID_NODE_TYPES = new Set<NodeType>([
  'text',
  'script',
  'director',
  'image',
  'video',
  'audio',
  'editor',
]);

export async function stageAgySessionMcpPlugin(
  projectRootDir: string,
  mcpUrl: string,
): Promise<{ pluginDir: string; cleanup: () => Promise<void> }> {
  const agentsDir = path.join(projectRootDir, '.agents');
  const pluginsDir = path.join(agentsDir, 'plugins');
  const pluginName = `opentv-session-${randomUUID().slice(0, 8)}`;
  const pluginDir = path.join(pluginsDir, pluginName);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: pluginName }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify(
      {
        mcpServers: {
          opentv: {
            url: mcpUrl, ...turnHeaders(mcpUrl),
            timeoutSeconds: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
          },
        },
      },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', mode: 0o600 },
  );

  const cleanup = async () => {
    await rm(pluginDir, { recursive: true, force: true }).catch(() => undefined);
    // Prune parent directories only if empty so user customizations are never touched.
    await rmdir(pluginsDir).catch(() => undefined);
    await rmdir(agentsDir).catch(() => undefined);
  };

  return { pluginDir, cleanup };
}
