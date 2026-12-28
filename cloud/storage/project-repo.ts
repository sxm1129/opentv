import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CanvasDocument, ProjectMetadata } from '../../shared/types.ts';

/** Evolution seam enabling Phase 2 swap from workspace filesystem JSON to PgJsonbProjectRepository. */
export interface ProjectMetaRepository {
  readProject(workspaceId: string, projectId: string): Promise<ProjectMetadata | undefined>;
  writeProject(workspaceId: string, projectId: string, metadata: ProjectMetadata): Promise<void>;
  listCanvasIds(workspaceId: string, projectId: string): Promise<string[]>;
  readCanvas(workspaceId: string, projectId: string, canvasId: string): Promise<CanvasDocument | undefined>;
  writeCanvas(workspaceId: string, projectId: string, canvasId: string, doc: CanvasDocument): Promise<void>;
}

function assertSafeId(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean === '.' || clean.includes('/') || clean.includes('\\') || clean.includes('..') || clean.includes('\0')) {
    throw new Error(`Unsafe ${label}`);
  }
  return clean;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmp, filePath);
  } catch (error) {
    // fail-open: remove temp file before rethrowing write/rename error.
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class WorkspaceFsProjectRepository implements ProjectMetaRepository {
  private readonly baseProjectsRoot: string;

  constructor(baseProjectsRoot: string) {
    this.baseProjectsRoot = baseProjectsRoot;
  }

  private projectDir(workspaceId: string, projectId: string): string {
    return path.join(
      this.baseProjectsRoot,
      'workspaces',
      assertSafeId(workspaceId, 'workspaceId'),
      assertSafeId(projectId, 'projectId'),
    );
  }

  async readProject(workspaceId: string, projectId: string): Promise<ProjectMetadata | undefined> {
    const filePath = path.join(this.projectDir(workspaceId, projectId), 'project.json');
    try {
      return JSON.parse(await readFile(filePath, 'utf8')) as ProjectMetadata;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async writeProject(workspaceId: string, projectId: string, metadata: ProjectMetadata): Promise<void> {
    await atomicWriteJson(path.join(this.projectDir(workspaceId, projectId), 'project.json'), metadata);
  }

  async listCanvasIds(workspaceId: string, projectId: string): Promise<string[]> {
    const dir = path.join(this.projectDir(workspaceId, projectId), 'canvases');
    try {
      return (await readdir(dir))
        .filter((name) => name.endsWith('.canvas.json'))
        .map((name) => name.slice(0, -'.canvas.json'.length))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async readCanvas(workspaceId: string, projectId: string, canvasId: string): Promise<CanvasDocument | undefined> {
    const filePath = path.join(
      this.projectDir(workspaceId, projectId),
      'canvases',
      `${assertSafeId(canvasId, 'canvasId')}.canvas.json`,
    );
    try {
      return JSON.parse(await readFile(filePath, 'utf8')) as CanvasDocument;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async writeCanvas(workspaceId: string, projectId: string, canvasId: string, doc: CanvasDocument): Promise<void> {
    const filePath = path.join(
      this.projectDir(workspaceId, projectId),
      'canvases',
      `${assertSafeId(canvasId, 'canvasId')}.canvas.json`,
    );
    await atomicWriteJson(filePath, doc);
  }
}
