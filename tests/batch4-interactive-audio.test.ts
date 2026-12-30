import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { registerInteractiveRoutes } from '../server/interactive/routes.ts';
import type { InteractiveShareAccountClient } from '../server/interactive/share-account.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import type { CanvasNode } from '../shared/types.ts';

async function tempStore(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-batch4-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new ProjectStore(root) };
}

function createShareAccountFixture(opts: {
  onStop?: (args: string[], storyFileExists: boolean, shareDirCount: number) => Promise<string>;
} = {}) {
  const calls: string[][] = [];
  const published = new Map<string, { slug: string; cloudProjectId: string; status: 'active' | 'stopped' }>();
  const catalogs = new Map<string, {
    projectId: string;
    workspaceId: string;
    ownerMemberId: string;
    resourceId: string;
    metadata: Record<string, unknown>;
  }>();
  let versionCounter = 0;

  const client: InteractiveShareAccountClient = {
    async getStatus() {
      return { signedIn: true, email: 'creator@example.com', connectorInstalled: true };
    },
    async listWorkspaces() {
      return [{
        workspaceId: 'ws-personal-1',
        workspaceName: 'Personal Workspace',
        workspaceType: 'personal',
        workspaceMemberId: 'member-owner-1',
        isDefault: true,
      }];
    },
    async runVela(args, extraEnv) {
      calls.push([...args]);
      const wsId = extraEnv?.VELA_WORKSPACE_ID ?? 'ws-personal-1';
      if (args[0] === 'team-projects' && args[1] === 'ensure-private') {
        const projectId = args[2];
        if (!catalogs.has(projectId)) {
          catalogs.set(projectId, {
            projectId, workspaceId: wsId, ownerMemberId: 'member-owner-1', resourceId: `root-${projectId}`, metadata: {},
          });
        }
        return JSON.stringify({ projectId });
      }
      if (args[0] === 'team-projects' && args[1] === 'register-resource') {
        return JSON.stringify({ ok: true });
      }
      if (args[0] === 'resource' && args[1] === 'push') {
        versionCounter += 1;
        return JSON.stringify({ id: `ver-${versionCounter}` });
      }
      if (args[0] === 'team-projects' && args[1] === 'get') {
        return JSON.stringify(catalogs.get(args[2])!);
      }
      if (args[0] === 'team-projects' && args[1] === 'upsert') {
        const row = catalogs.get(args[2])!;
        const meta = JSON.parse(args[args.indexOf('--metadata-json') + 1]) as Record<string, unknown>;
        const cf = meta._commentFiles as {
          baseRevision: number; resourceId: string; versionId: string; files: Array<Record<string, unknown>>;
        };
        row.metadata = {
          ...meta,
          _commentFiles: {
            schemaVersion: 1,
            revision: cf.baseRevision + 1,
            files: cf.files.map(file => ({ ...file, resourceId: cf.resourceId, versionId: cf.versionId })),
          },
        };
        return JSON.stringify({ ok: true });
      }
      if (args[0] === 'share' && args[1] === 'publish') {
        const projectId = args[args.indexOf('--project-id') + 1];
        const slug = args[args.indexOf('--slug') + 1];
        const versionId = args[args.indexOf('--version-id') + 1];
        published.set(slug, { slug, cloudProjectId: projectId, status: 'active' });
        return JSON.stringify({
          status: 'published',
          slug,
          version: 1,
          publishedAt: 1700000000000,
          url: `https://open-design.app/artifact/${projectId}/${slug}`,
          snapshot: { versionId },
        });
      }
      if (args[0] === 'share' && args[1] === 'stop') {
        if (opts.onStop) {
          return opts.onStop(args, true, 1);
        }
        const slug = args[2];
        const rec = published.get(slug)!;
        rec.status = 'stopped';
        return JSON.stringify({ status: 'stopped', slug });
      }
      throw new Error(`Unexpected vela args: ${args.join(' ')}`);
    },
  };
  return { client, calls, published };
}

test('[P1-41] DELETE story stops active remote share before removing local story and share state', async t => {
  const { root, store } = await tempStore(t);
  const { project } = await store.createProject({ name: 'Delete Share Order' });
  let storyExistedDuringStop = false;
  let shareCountDuringStop = 0;

  const mock = createShareAccountFixture({
    async onStop(args) {
      const slug = args[2];
      const files = await readdir(path.join(project.rootDir, 'interactive'));
      storyExistedDuringStop = files.some(name => name.endsWith('.json'));
      shareCountDuringStop = (await readdir(path.join(root, '.interactive-shares'))).length;
      mock.published.get(slug)!.status = 'stopped';
      return JSON.stringify({ status: 'stopped', slug });
    },
  });

  const app = new Hono();
  const service = registerInteractiveRoutes(app, { store, shareAccount: mock.client, optimizeShareMedia: false });
  const created = await service.createStory(project.id, { mode: 'template', templateId: 'midnight-station', renderVideos: false });
  const storyId = created.story.id;
  const base = `/api/projects/${project.id}/interactive/${storyId}`;

  const pubRes = await app.request(`${base}/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(pubRes.status, 200);
  const slug = (await pubRes.json()).publication.slug as string;

  const delRes = await app.request(base, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(storyExistedDuringStop, true, 'local story file must still exist when stopRemote runs');
  assert.equal(shareCountDuringStop, 1, 'local share record must still exist when stopRemote runs');
  assert.equal(mock.published.get(slug)?.status, 'stopped');
  assert.equal((await app.request(base)).status, 404);
  assert.deepEqual(await readdir(path.join(root, '.interactive-shares')), []);
});

test('[P1-41] DELETE story aborts local deletion when stopRemote fails with 503 or non-gone 502', async t => {
  const { root, store } = await tempStore(t);
  const { project } = await store.createProject({ name: 'Delete Share Abort' });
  let stopError: Error = Object.assign(new Error('Share service unavailable'), { status: 503, code: 'PROVIDER_UNAVAILABLE' });

  const mock = createShareAccountFixture({
    async onStop() {
      throw stopError;
    },
  });

  const app = new Hono();
  const service = registerInteractiveRoutes(app, { store, shareAccount: mock.client, optimizeShareMedia: false });
  const created = await service.createStory(project.id, { mode: 'template', templateId: 'midnight-station', renderVideos: false });
  const storyId = created.story.id;
  const base = `/api/projects/${project.id}/interactive/${storyId}`;

  const pubRes = await app.request(`${base}/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(pubRes.status, 200);
  const shareDir = path.join(root, '.interactive-shares');
  const [shareFile] = await readdir(shareDir);
  const storyPath = path.join(project.rootDir, 'interactive', `${storyId}.json`);

  // 503 keeps both local story and published share record intact.
  const del503 = await app.request(base, { method: 'DELETE' });
  assert.equal(del503.status, 503);
  await access(storyPath);
  const savedAfter503 = JSON.parse(await readFile(path.join(shareDir, shareFile), 'utf8'));
  assert.equal(savedAfter503.publication.status, 'published');

  // 502 "vela: command not found" must NOT be mistaken for a deleted remote share.
  stopError = Object.assign(new Error('vela: command not found'), { status: 502, code: 'SHARE_FAILED' });
  const del502 = await app.request(base, { method: 'DELETE' });
  assert.equal(del502.status, 502);
  await access(storyPath);
  const savedAfter502 = JSON.parse(await readFile(path.join(shareDir, shareFile), 'utf8'));
  assert.equal(savedAfter502.publication.status, 'published');
});

test('[P1-41] DELETE story cleans up locally when remote share is 404/gone, stopped, or absent', async t => {
  const { root, store } = await tempStore(t);
  const { project } = await store.createProject({ name: 'Delete Share Gone' });
  let stopError: Error = Object.assign(new Error('Not found'), { status: 404 });

  const mock = createShareAccountFixture({
    async onStop() {
      throw stopError;
    },
  });

  const app = new Hono();
  const service = registerInteractiveRoutes(app, { store, shareAccount: mock.client, optimizeShareMedia: false });

  // 1) Remote returns HTTP 404
  const s1 = (await service.createStory(project.id, { mode: 'template', templateId: 'midnight-station', renderVideos: false })).story.id;
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s1}/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s1}`, { method: 'DELETE' })).status, 200);
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s1}`)).status, 404);
  assert.deepEqual(await readdir(path.join(root, '.interactive-shares')), []);

  // 2) Remote returns HTTP 410 Gone
  stopError = Object.assign(new Error('Gone'), { status: 410 });
  const s2 = (await service.createStory(project.id, { mode: 'template', templateId: 'midnight-station', renderVideos: false })).story.id;
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s2}/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s2}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await readdir(path.join(root, '.interactive-shares')), []);

  // 3) Story without any share deletes cleanly without invoking share stop
  const stopCallsBefore = mock.calls.filter(c => c[0] === 'share' && c[1] === 'stop').length;
  const s3 = (await service.createStory(project.id, { mode: 'template', templateId: 'midnight-station', renderVideos: false })).story.id;
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/${s3}`, { method: 'DELETE' })).status, 200);
  assert.equal(mock.calls.filter(c => c[0] === 'share' && c[1] === 'stop').length, stopCallsBefore);

  // 4) Non-existent story still returns 404
  assert.equal((await app.request(`/api/projects/${project.id}/interactive/story-missing-001`, { method: 'DELETE' })).status, 404);
});

test('[P1-22] audio TTS fallback syncs speakerVoice and voiceSource to default even when provider returns voiceId', async t => {
  const { store } = await tempStore(t);
  const model = 'opendesign:byteplus-tts-2';
  const { project, canvas } = await store.createProject({
    name: 'Voice Fallback Sync', kind: 'short-drama', aspectRatio: '16:9', tags: ['adaptation'],
  });
  const nodes: CanvasNode[] = [
    {
      id: 'adapt-audio-res-voice',
      type: 'audio',
      position: { x: 0, y: 0 },
      data: {
        label: 'S01 配音 · 林晚',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-speech',
        dialogueText: '测试台词一',
        model,
        voiceId: 'Zephyr',
        speakerVoice: 'Zephyr',
        voiceSource: 'selected',
      },
    },
    {
      id: 'adapt-audio-no-res-voice',
      type: 'audio',
      position: { x: 0, y: 120 },
      data: {
        label: 'S02 配音 · 林晚',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-speech',
        dialogueText: '测试台词二',
        model,
        voiceId: 'Zephyr',
        speakerVoice: 'Zephyr',
        voiceSource: 'selected',
      },
    },
    {
      id: 'adapt-audio-selected-ok',
      type: 'audio',
      position: { x: 0, y: 240 },
      data: {
        label: 'S03 配音 · 林晚',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-speech',
        dialogueText: '测试台词三',
        model,
        voiceId: 'zh_male_m191_uranus_bigtts',
        speakerVoice: 'zh_male_m191_uranus_bigtts',
        voiceSource: 'selected',
      },
    },
    {
      id: 'adapt-audio-blank-clear',
      type: 'audio',
      position: { x: 0, y: 360 },
      data: {
        label: 'S04 配音 · 林晚',
        nodeType: 'audio',
        status: 'idle',
        mode: 'text-to-speech',
        dialogueText: '测试台词四',
        model: 'opendesign:custom-tts-no-presets',
        voiceId: '   ',
        speakerVoice: '   ',
        voiceSource: 'selected',
      },
    },
  ];
  await store.updateCanvas(project.id, canvas.id, { nodes, edges: [] });

  const requestedVoices = new Map<string, string | undefined>();
  const gateway: ProviderGatewayLike = {
    async generateAudio({ text, voiceId }) {
      requestedVoices.set(text!, voiceId);
      const echoVoice = text === '测试台词一' || text === '测试台词三' ? voiceId : undefined;
      return {
        model: text === '测试台词四' ? 'opendesign:custom-tts-no-presets' : model,
        ...(echoVoice ? { voiceId: echoVoice } : {}),
        outputs: [{ buffer: Buffer.from('mock-audio'), mimeType: 'audio/mpeg' }],
      };
    },
    async generateImage() { throw new Error('unexpected'); },
    async generateVideo() { throw new Error('unexpected'); },
    async generateText() { throw new Error('unexpected'); },
  };

  const executor = new WorkflowExecutor(store, gateway);
  const result = await executor.runWorkflow(project.id, canvas.id, { all: true, concurrency: 1 });
  assert.equal(result.job.status, 'completed');

  const n1 = result.canvas.nodes.find(n => n.id === 'adapt-audio-res-voice')!;
  assert.equal(n1.data.voiceId, requestedVoices.get('测试台词一'));
  assert.equal(n1.data.speakerVoice, n1.data.voiceId);
  assert.notEqual(n1.data.voiceId, 'Zephyr');
  assert.equal(n1.data.voiceSource, 'default', 'fallback voice must not stay labeled selected when provider returns voiceId');

  const n2 = result.canvas.nodes.find(n => n.id === 'adapt-audio-no-res-voice')!;
  assert.equal(n2.data.voiceId, requestedVoices.get('测试台词二'));
  assert.equal(n2.data.speakerVoice, n2.data.voiceId);
  assert.notEqual(n2.data.voiceId, 'Zephyr');
  assert.equal(n2.data.voiceSource, 'default', 'fallback voice must sync speakerVoice and voiceSource even without res.voiceId');

  const n3 = result.canvas.nodes.find(n => n.id === 'adapt-audio-selected-ok')!;
  assert.equal(n3.data.voiceId, 'zh_male_m191_uranus_bigtts');
  assert.equal(n3.data.speakerVoice, 'zh_male_m191_uranus_bigtts');
  assert.equal(n3.data.voiceSource, 'selected', 'compatible explicit selection must remain selected');

  const n4 = result.canvas.nodes.find(n => n.id === 'adapt-audio-blank-clear')!;
  assert.equal(n4.data.voiceId, undefined);
  assert.equal(n4.data.speakerVoice, undefined);
  assert.equal(n4.data.voiceSource, undefined);
});
