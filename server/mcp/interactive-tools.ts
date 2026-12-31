import { randomUUID } from 'node:crypto';
import { link, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { exportInteractiveStoryToFile } from '../interactive/exporter.ts';
import {
  createSchema, exportSchema, importSchema, interactiveDirectory, InteractiveStoryService,
  projectIdSchema, simulationSchema, storyIdSchema, storySchema, validationSchema,
} from '../interactive/service.ts';
import type { McpDeps, McpToolCategory, McpToolDefinition } from './tools.ts';

export const INTERACTIVE_MCP_TOOL_CATEGORIES = {
  opentv_interactive_list: 'project',
  opentv_interactive_get: 'project',
  opentv_interactive_create: 'project',
  opentv_interactive_import_canvas: 'canvas',
  opentv_interactive_save: 'canvas',
  opentv_interactive_validate: 'execution',
  opentv_interactive_simulate: 'execution',
  opentv_interactive_export: 'export',
} satisfies Record<string, McpToolCategory>;

const project = { projectId: projectIdSchema };
const item = { ...project, storyId: storyIdSchema };

function tool<Shape extends McpToolDefinition['inputShape']>(
  name: string, title: string, inputShape: Shape, readOnlyHint: boolean,
  run: (args: z.infer<z.ZodObject<Shape>>, service: InteractiveStoryService, deps: McpDeps) => Promise<Record<string, unknown>>,
): McpToolDefinition {
  return {
    name: `opentv_interactive_${name}`, title, description: title, inputShape, readOnlyHint,
    handler: async (args, deps) => {
      const input = z.object(inputShape).parse(args);
      const allowed = (projectId: string) => projectIdSchema.safeParse(projectId).success
        && (!deps.projectScope || projectId === deps.projectScope.id)
        && (!deps.turn || projectId === deps.turn.binding.projectId) && (deps.canAccessProject?.(projectId) ?? true);
      if (typeof args.projectId === 'string' && !allowed(args.projectId)) throw new Error('Project not found.');
      return deps.projectStore.withProjectAccess(allowed, () =>
        run(input, new InteractiveStoryService(deps.projectStore, deps.providers, deps.templateStore), deps));
    },
  };
}

export function createInteractiveMcpTools(): McpToolDefinition[] {
  return [
    tool('list', 'List interactive stories and built-in templates', { projectId: projectIdSchema.optional() }, true,
      async ({ projectId }, service) => ({
        templates: await service.listTemplates(),
        stories: projectId ? await service.listProjectStories(projectId) : await service.listAllStories(),
      })),
    tool('get', 'Read an interactive story and its validation report', item, true,
      ({ projectId, storyId }, service) => service.getStory(projectId, storyId)),
    tool('create', 'Create an interactive story from a template, script or blank scene',
      { ...project, ...createSchema.shape }, false,
      ({ projectId, ...input }, service) => service.createStory(projectId, input)),
    tool('import_canvas', 'Import a canvas as an interactive story without changing the canvas or generating media',
      { ...project, ...importSchema.shape }, false,
      ({ projectId, ...input }, service) => service.importFromCanvas(projectId, input)),
    tool('save', 'Save a complete interactive story document and validate the graph',
      { ...project, story: storySchema }, false,
      ({ projectId, story }, service) => service.saveStory(projectId, story)),
    tool('validate', 'Check interactive story paths, conditions, timing and media',
      { ...item, ...validationSchema.shape }, true,
      async ({ projectId, storyId, ...options }, service) => ({
        validation: await service.validateStory(projectId, storyId, options),
      })),
    tool('simulate', 'Simulate interactive actions or enumerate reachable endings with enumerateAll',
      { ...item, ...simulationSchema.shape }, true,
      async ({ projectId, storyId, ...request }, service) => ({
        simulation: await service.simulateStory(projectId, storyId, request),
      })),
    tool('export', 'Validate and export a self-contained offline HTML or ZIP player to this project',
      { ...item, ...exportSchema.shape }, false, async ({ projectId, storyId, ...options }, service, deps) => {
        const { story } = await service.getStory(projectId, storyId);
        if (deps.projectScope) {
          const dir = await mkdtemp(path.join(tmpdir(), 'opentv-interactive-export-'));
          const tempPath = path.join(dir, 'bundle');
          try {
            const { summary } = await exportInteractiveStoryToFile(deps.projectStore, story, options, tempPath, deps.signal);
            const buffer = await readFile(tempPath);
            const relativePath = await deps.projectScope.writeArchive(summary.filename, buffer);
            return { relativePath, summary };
          } finally {
            // fail-open: best-effort cleanup of temp export directory.
            await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
          }
        }
        const root = await deps.projectStore.resolveProjectRoot(projectId);
        const directory = await interactiveDirectory(root, true, true);
        const tempPath = path.join(directory, `.export-${randomUUID()}.tmp`);
        try {
          const { summary } = await exportInteractiveStoryToFile(deps.projectStore, story, options, tempPath, deps.signal);
          deps.projectStore.onWrite?.(projectId);
          await link(tempPath, path.join(directory, summary.filename));
          return { relativePath: `exports/interactive/${summary.filename}`, summary };
        } finally {
          // fail-open: best-effort cleanup of temporary interactive export file.
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }),
  ];
}
