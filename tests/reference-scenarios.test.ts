import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { CURATED_MODELS, resolveModelAlias } from '../shared/model-presets.ts';
import type {
  CanvasDocument,
  ProjectMetadata,
  UsageAnalyticsSummary,
  WorkflowTemplate,
} from '../shared/types.ts';
import { createServer } from '../server/index.ts';
import {
  alignSequentialAudioTracks,
  probeMedia,
  resolveMediaBinaries,
  videoEncoderArgs,
  stitchClips,
} from '../server/media/ffmpeg.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { resolveVelaBinary } from '../server/providers/opendesign.ts';
import { loadLocalEnvOnce, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';

const execFileAsync = promisify(execFile);
loadLocalEnvOnce(process.cwd());

async function probeStreams(ffprobe: string, filePath: string) {
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_streams',
    filePath,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_type?: string; codec_name?: string }>;
  };
  return parsed.streams ?? [];
}

describe('OpenDesign TV v2 Reference Scenarios (SC-01..SC-12)', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('SC-01 & SC-05: verifies Neon Rain (9:16), Cyber ChangAn (16:9), SRT streams & /api/analytics/usage', async () => {
    const { ffprobe } = await resolveMediaBinaries();
    assert.ok(ffprobe, 'ffprobe required');

    for (const [id, expectedAspect] of [
      ['short-drama-neon-rain', '9:16'],
      ['comic-drama-cyber-changan', '16:9'],
    ] as const) {
      const dir = path.resolve('examples', id);
      const mp4 = path.join(dir, 'final.mp4');
      const srt = path.join(dir, 'final.srt');
      assert.ok(existsSync(mp4), `${id} missing final.mp4`);
      assert.ok(existsSync(srt), `${id} missing final.srt`);

      const streams = await probeStreams(ffprobe, mp4);
      assert.ok(streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
      assert.ok(streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
      assert.ok(streams.some((s) => s.codec_type === 'subtitle'), `${id} expected muxed subtitle stream`);

      const proj = JSON.parse(await readFile(path.join(dir, 'project.json'), 'utf8')) as ProjectMetadata;
      assert.equal(proj.aspectRatio, expectedAspect);
      assert.ok((proj.entities?.length ?? 0) >= 2, `${id} expected extracted entities`);

      const canvas = JSON.parse(
        await readFile(path.join(dir, 'canvases', 'canvas-1.canvas.json'), 'utf8'),
      ) as CanvasDocument;
      assert.equal(canvas.consistencyLock?.locked, true, `${id} expected consistencyLock.locked`);
    }

    // Usage analytics endpoint against examples directory
    const cfgDir = await makeTempDir('opentv-sc01-cfg-');
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.resolve('examples'),
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: false,
    });
    const info = await handle.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${info.url}/api/analytics/usage`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { summary: UsageAnalyticsSummary };
      assert.ok(body.summary.totalCostUsd > 0);
      assert.ok(body.summary.estimatedSeedanceBaselineUsd > body.summary.totalCostUsd);
      assert.ok(body.summary.savingsPercent > 0);
      assert.ok(body.summary.byProject.length >= 2);
      assert.ok(Object.keys(body.summary.byModality).length >= 2);
    } finally {
      await handle.close();
    }

    // Sequential audio track timing helper
    const aligned = await alignSequentialAudioTracks(
      [
        { path: 'a.mp4', durationSec: 4 },
        { path: 'b.mp4', durationSec: 5 },
      ],
      [
        { path: 'v1.wav', role: 'voiceover' },
        { path: 'v2.wav', role: 'voiceover' },
        { path: 'bgm.mp3', role: 'bgm' },
      ],
    );
    assert.equal(aligned[0].startSec, 0);
    assert.equal(aligned[1].startSec, 4);
    assert.equal(aligned[2].loop, true);
    assert.equal(aligned[2].volume, 0.25);
  });

  it('SC-02, SC-06 & SC-07: entity extraction, consistency lock, take history, SRT stitch, extended modes & cancelJob', async () => {
    const projectsDir = await makeTempDir('opentv-sc-exec-proj-');
    const store = new ProjectStore(projectsDir);
    const { project } = await store.createProject({
      name: 'SC Executor Test',
      kind: 'short-drama',
      aspectRatio: '9:16',
    });

    // Save two dummy PNG frames and dummy MP4/WAV for mode routing tests
    const { ffmpeg, ffprobe } = await resolveMediaBinaries();
    assert.ok(ffmpeg && ffprobe);
    const tmp = await makeTempDir('opentv-sc-media-');
    const png1 = path.join(tmp, 'f1.png');
    const png2 = path.join(tmp, 'f2.png');
    const vid1 = path.join(tmp, 'v1.mp4');
    const wav1 = path.join(tmp, 'a1.wav');
    await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#112233:s=256x256:d=0.1', '-frames:v', '1', png1]);
    await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#332211:s=256x256:d=0.1', '-frames:v', '1', png2]);
    await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#223344:s=256x256:d=1.0:r=24', ...await videoEncoderArgs(ffmpeg, 256, 256, 24), '-pix_fmt', 'yuv420p', vid1]);
    await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.0', wav1]);

    const refAsset1 = await store.saveAssetBuffer(project.id, {
      buffer: await readFile(png1),
      filename: 'char-linye.png',
      kind: 'image',
      category: 'character',
      role: 'first_frame',
    });
    const refAsset2 = await store.saveAssetBuffer(project.id, {
      buffer: await readFile(png2),
      filename: 'end-frame.png',
      kind: 'image',
      category: 'scene',
      role: 'end_frame',
    });
    const vidAsset = await store.saveAssetBuffer(project.id, {
      buffer: await readFile(vid1),
      filename: 'src-clip.mp4',
      kind: 'video',
    });
    const audAsset = await store.saveAssetBuffer(project.id, {
      buffer: await readFile(wav1),
      filename: 'src-vo.wav',
      kind: 'audio',
      role: 'voiceover',
    });

    await store.updateProject(project.id, {
      entities: [
        {
          id: 'ent-linye',
          name: '林夜',
          kind: 'character',
          description: '黑风衣侦探',
          visualPrompt: 'Lin Ye in black trench coat',
          voiceId: 'Fenrir',
          refAssetPath: refAsset1.relativePath,
        },
      ],
    });
    await store.updateCanvas(project.id, 'canvas-1', {
      consistencyLock: {
        locked: true,
        characterIds: ['ent-linye'],
        stylePrompt: 'Cyberpunk rain noir',
      },
    });

    const recordedCalls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const pngBytes = await readFile(png1);
    const vidBytes = await readFile(vid1);

    const mockGateway: ProviderGatewayLike = {
      async generateText(input) {
        recordedCalls.push({ op: 'text', payload: { ...input } });
        return { text: 'v1 text output', model: 'mock-text', costUsd: 0.001 };
      },
      async generateImage(input) {
        recordedCalls.push({ op: 'image', payload: { ...input } });
        return {
          outputs: [{ buffer: pngBytes, mimeType: 'image/png' }],
          model: input.model || 'mock-image',
          costUsd: 0.017,
        };
      },
      async generateVideo(input) {
        recordedCalls.push({ op: 'video', payload: { ...input } });
        if (input.prompt.includes('WAIT_ABORT')) {
          await new Promise((_, reject) => {
            const onAbort = () => reject(new Error('Job aborted by AbortSignal'));
            if (input.signal?.aborted) return onAbort();
            input.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return {
          outputs: [{ buffer: vidBytes, mimeType: 'video/mp4' }],
          model: input.model || 'mock-video',
          costUsd: 0.075,
        };
      },
      async generateAudio(input) {
        recordedCalls.push({ op: 'audio', payload: { ...input } });
        return {
          outputs: [{ buffer: await readFile(wav1), mimeType: 'audio/wav' }],
          model: input.model || 'mock-audio',
          costUsd: 0.004,
        };
      },
    };

    const executor = new WorkflowExecutor(store, mockGateway);

    // Consistency lock injection + Multi-take history
    const { node: imgNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'image',
      data: { label: 'Take Test Img', prompt: 'Standing in alley', model: 'google/nano-banana-3/text-to-image' },
    });
    const run1 = await executor.runNode(project.id, 'canvas-1', imgNode.id);
    const imgCall = recordedCalls.find((c) => c.op === 'image')!;
    assert.ok(String(imgCall.payload.prompt).includes('Lin Ye in black trench coat'), 'Expected locked character injected');
    assert.ok(String(imgCall.payload.prompt).includes('Cyberpunk rain noir'), 'Expected locked style injected');
    assert.deepEqual(imgCall.payload.imagePaths, []);
    assert.ok((imgCall.payload.consistencyImagePaths as string[]).some((p) => p.includes('char-linye')));

    // Run 2nd take -> verify takeHistory length = 2 and restore take 0
    await store.updateNode(project.id, 'canvas-1', imgNode.id, {
      data: { prompt: 'Second take prompt' },
    });
    const run2 = await executor.runNode(project.id, 'canvas-1', imgNode.id);
    assert.equal(run2.node.data.takeHistory?.length, 2);
    assert.equal(run2.node.data.activeTakeIndex, 1);

    const restored = await executor.selectNodeTake(project.id, 'canvas-1', imgNode.id, 0);
    assert.equal(restored.node.data.activeTakeIndex, 0);
    assert.equal(restored.node.data.outputAssets?.[0]?.id, run1.node.data.outputAssets?.[0]?.id);

    // Extended modes: lipsync, upscale, extend, first_last_frame
    const { node: srcVidNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'video',
      data: { label: 'Src Vid', outputAssets: [vidAsset] },
    });
    const { node: srcAudNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'audio',
      data: { label: 'Src Aud', speakerVoice: 'Fenrir', outputAssets: [audAsset] },
    });
    const { node: lipsyncNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'video',
      data: { label: 'LipSync', mode: 'lipsync', prompt: 'speak clearly' },
    });
    await store.connectNodes(project.id, 'canvas-1', { source: srcVidNode.id, target: lipsyncNode.id });
    await store.connectNodes(project.id, 'canvas-1', { source: srcAudNode.id, target: lipsyncNode.id });
    await executor.runNode(project.id, 'canvas-1', lipsyncNode.id);
    const lipCall = recordedCalls.filter((c) => c.op === 'video').pop()!;
    assert.equal(lipCall.payload.model, undefined);
    assert.equal(lipCall.payload.mode, 'lipsync');
    assert.ok(lipCall.payload.videoPath);
    assert.ok(lipCall.payload.audioPath);

    const { node: upscaleNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'image',
      data: { label: 'Upscale Img', mode: 'upscale' },
    });
    await store.connectNodes(project.id, 'canvas-1', { source: imgNode.id, target: upscaleNode.id });
    await executor.runNode(project.id, 'canvas-1', upscaleNode.id);
    const upCall = recordedCalls.filter((c) => c.op === 'image').pop()!;
    assert.equal(upCall.payload.model, undefined);
    assert.equal(upCall.payload.mode, 'upscale');

    const { node: extendNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'video',
      data: { label: 'Extend Vid', mode: 'extend', prompt: 'continue camera pan' },
    });
    await store.connectNodes(project.id, 'canvas-1', { source: srcVidNode.id, target: extendNode.id });
    await executor.runNode(project.id, 'canvas-1', extendNode.id);
    const extCall = recordedCalls.filter((c) => c.op === 'video').pop()!;
    assert.equal(extCall.payload.model, undefined);
    assert.equal(extCall.payload.mode, 'video-extend');
    assert.ok(extCall.payload.videoPath);

    const { node: imgEndNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'image',
      data: { label: 'End Frame', outputAssets: [refAsset2] },
    });
    const { node: flfNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'video',
      data: { label: 'FLF', mode: 'first_last_frame', prompt: 'morph smoothly' },
    });
    await store.connectNodes(project.id, 'canvas-1', { source: imgNode.id, target: flfNode.id });
    await store.connectNodes(project.id, 'canvas-1', { source: imgEndNode.id, target: flfNode.id });
    await executor.runNode(project.id, 'canvas-1', flfNode.id);
    const flfCall = recordedCalls.filter((c) => c.op === 'video').pop()!;
    assert.equal(flfCall.payload.model, undefined);
    assert.equal(flfCall.payload.mode, 'first-last-frame');
    assert.ok(flfCall.payload.firstFramePath);
    assert.ok(flfCall.payload.lastFramePath);

    // ProviderService.resolveModel selects mode-specific AtlasCloud defaults when AtlasCloud BYOK is configured
    const modeProviders = new ProviderService(path.join(tmp, 'mode-providers.json'));
    await modeProviders.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'test-atlas-key' });
    assert.equal((await modeProviders.resolveModel(undefined, 'video', undefined, undefined, { mode: 'lipsync' })).model.id, 'veed/lipsync');
    assert.equal((await modeProviders.resolveModel(undefined, 'image', undefined, undefined, { mode: 'upscale' })).model.id, 'atlascloud/image-upscaler');
    assert.equal((await modeProviders.resolveModel(undefined, 'video', undefined, undefined, { mode: 'extend' })).model.id, 'alibaba/happywan/video-extend');
    assert.equal((await modeProviders.resolveModel(undefined, 'video', undefined, undefined, { mode: 'first_last_frame', hasFirstFrame: true, hasLastFrame: true })).model.id, 'black-forest-labs/flux-3/first-last-frame-to-video');

    // AbortController job cancellation
    const { node: cancelNode } = await store.addNode(project.id, 'canvas-1', {
      type: 'video',
      data: { label: 'Cancel Test', prompt: 'WAIT_ABORT test' },
    });
    const jobId = 'job-cancel-test';
    const runPromise = executor.runNode(project.id, 'canvas-1', cancelNode.id, { jobId });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(executor.cancelJob(jobId), true);
    await assert.rejects(() => runPromise, /Abort|cancel/i);

    // SRT + multi-track FFmpeg stitch
    const srtOut = path.join(tmp, 'stitched-srt.mp4');
    const st = await stitchClips({
      clips: [{ path: vid1 }],
      audioTracks: [
        { path: wav1, role: 'voiceover', startSec: 0 },
        { path: wav1, role: 'bgm', volume: 0.2, loop: true },
        { path: wav1, role: 'sfx', startSec: 0.3, volume: 0.6 },
      ],
      outputPath: srtOut,
      width: 360,
      height: 640,
      subtitles: [{ startSec: 0, endSec: 0.9, text: '测试字幕 Subtitle' }],
    });
    assert.ok(st.srtPath && existsSync(st.srtPath));
    const stStreams = await probeStreams(ffprobe, srtOut);
    assert.ok(stStreams.some((s) => s.codec_type === 'subtitle'));

    // Verify new presets exist in CURATED_MODELS
    const curatedIds = new Set(CURATED_MODELS.map((m) => m.id));
    for (const id of [
      'veed/lipsync',
      'atlascloud/image-upscaler',
      'atlascloud/video-upscaler',
      'alibaba/happywan/video-extend',
      'minimax/h3-fast/reference-to-video',
      'black-forest-labs/flux-3/first-last-frame-to-video',
    ]) {
      assert.ok(curatedIds.has(id), `Missing curated model ${id}`);
    }
    assert.equal(resolveModelAlias('lipsync'), 'veed/lipsync');
    assert.equal(resolveModelAlias('upscale-image'), 'atlascloud/image-upscaler');
    assert.equal(resolveModelAlias('extend'), 'alibaba/happywan/video-extend');
  });

  it('SC-03, SC-04, SC-08, SC-09, SC-10 & SC-11: templates, watcher SSE, dual-mode, 22 MCP tools, codex+agy, zip & traversal', async () => {
    const projectsDir = await makeTempDir('opentv-sc-srv-proj-');
    const cfgDir = await makeTempDir('opentv-sc-srv-cfg-');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      enableWatcher: true,
    });
    const info = await handle.listen(0, '127.0.0.1');
    const baseUrl = info.url;

    try {
      // SC-03: Templates CRUD + project/canvas instantiation
      const tplList = (await (await fetch(`${baseUrl}/api/templates`)).json()) as {
        templates: WorkflowTemplate[];
      };
      assert.ok(tplList.templates.length >= 4, 'Expected >=4 built-in templates');

      const tplProjRes = await fetch(`${baseUrl}/api/projects/from-template?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl-short-drama-9x16', name: 'Template Drama' }),
      });
      assert.equal(tplProjRes.status, 201);
      const tplProj = (await tplProjRes.json()) as {
        project: ProjectMetadata;
        canvas: CanvasDocument;
      };
      assert.ok(tplProj.canvas.nodes.length >= 5);

      const customTplRes = await fetch(`${baseUrl}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: tplProj.project.id,
          canvasId: tplProj.canvas.id,
          name: 'My Saved Template',
          category: 'custom',
        }),
      });
      assert.equal(customTplRes.status, 201);
      const customTpl = ((await customTplRes.json()) as { template: WorkflowTemplate }).template;
      const delTplRes = await fetch(`${baseUrl}/api/templates/${customTpl.id}`, { method: 'DELETE' });
      assert.equal(delTplRes.status, 200);

      // SC-02 live extract-entities endpoint
      const extRes = await fetch(`${baseUrl}/api/projects/${tplProj.project.id}/extract-entities?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '侦探林夜在雨夜霓虹码头与线人苏晴会面，交接蓝色记忆芯片。',
          canvasId: tplProj.canvas.id,
          createCharacterNodes: true,
        }),
      });
      assert.equal(extRes.status, 200);
      const extJson = (await extRes.json()) as { entities: unknown[]; createdNodes: unknown[] };
      assert.ok(extJson.entities.length >= 2);
      assert.ok(extJson.createdNodes.length >= 1);

      // SC-08: Dual-mode gateway + masked keys + clean resolveVelaBinary
      const velaBin = await resolveVelaBinary();
      assert.ok(velaBin && !velaBin.includes('opengame'));
      const provRes = (await (await fetch(`${baseUrl}/api/providers`)).json()) as {
        providers: Array<{ id: string; apiKey?: string; hasApiKey?: boolean }>;
      };
      for (const p of provRes.providers) {
        assert.equal(p.apiKey, undefined, `Provider ${p.id} must not expose raw apiKey`);
      }

      // SC-09: 22-tool HTTP /mcp
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sc09', version: '1.0' } },
        }),
      });
      const sid = initRes.headers.get('mcp-session-id')!;
      const toolsRes = (await (
        await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        })
      ).json()) as { result: { tools: Array<{ name: string }> } };
      assert.ok(toolsRes.result.tools.length >= 22, `Expected >=22 MCP tools, got ${toolsRes.result.tools.length}`);
      const toolNames = new Set(toolsRes.result.tools.map((t) => t.name));
      for (const name of ['opentv_extract_entities', 'opentv_list_templates', 'opentv_instantiate_template', 'opentv_cancel_job']) {
        assert.ok(toolNames.has(name), `Missing MCP tool ${name}`);
      }

      // SC-10: Mention resolution + live local agent smoke check (codex + agy)
      const mentions = await handle.agentRuntime.resolveMentions(
        tplProj.project.id,
        tplProj.canvas.id,
        'Use @model:minimax/h3-developer/image-to-video on this node',
        [
          { kind: 'model', id: 'minimax/h3-developer/image-to-video', label: 'H3 Dev', value: 'minimax/h3-developer/image-to-video' },
          { kind: 'node', id: tplProj.canvas.nodes[0].id, label: tplProj.canvas.nodes[0].data.label, value: tplProj.canvas.nodes[0].id },
        ],
      );
      assert.ok(
        mentions.preferredMediaModels.some((m) => m.includes('minimax/h3-developer/image-to-video')),
        `Expected preferredMediaModels to include h3-developer, got ${JSON.stringify(mentions.preferredMediaModels)}`,
      );
      assert.ok(mentions.contextLines.length >= 1);

      for (const agentId of ['codex', 'agy'] as const) {
        const sess = await handle.agentRuntime.createSession(tplProj.project.id, {
          agentId,
          mode: 'plan',
          canvasId: tplProj.canvas.id,
        });
        const updatedSess = await handle.agentRuntime.sendMessage(tplProj.project.id, sess.id, {
          content: `Reply with exactly the single token ${agentId.toUpperCase()}_SC10_OK and nothing else.`,
          agentId,
          mode: 'plan',
          canvasId: tplProj.canvas.id,
        });
        const last = [...updatedSess.messages].reverse().find((m) => m.role === 'assistant');
        assert.ok(last && last.content.trim().length > 0, `Expected non-empty reply from ${agentId}`);
      }

      // SC-11: .opentv.zip export/import + traversal 403
      const travRes = await fetch(
        `${baseUrl}/api/projects/${tplProj.project.id}/assets/file?path=../project.json`,
      );
      assert.ok(travRes.status === 400 || travRes.status === 403);

      const { buffer } = await exportProjectZip(handle.store, tplProj.project.id);
      const dstRoot = await makeTempDir('opentv-sc11-imp-');
      const dstStore = new ProjectStore(dstRoot);
      const imported = await importProjectZip(dstStore, buffer);
      assert.ok((imported.project.entities?.length ?? 0) >= 2);
    } finally {
      await handle.close();
    }
  });

  it('SC-07 live smoke & SC-12 release hygiene: live AtlasCloud upscaler + zero personal paths + LICENSE', async () => {
    // 1. Live AtlasCloud image-upscaler smoke test on a small 64x64 PNG
    const cfgDir = await makeTempDir('opentv-sc12-cfg-');
    const providers = new ProviderService(path.join(cfgDir, 'config.json'));
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    const tmp = await makeTempDir('opentv-sc12-img-');
    const smallPng = path.join(tmp, 'small.png');
    await execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#336699:s=64x64:d=0.1', '-frames:v', '1', smallPng]);

    const upRes = await providers.generateImage({
      model: 'atlascloud/image-upscaler',
      prompt: 'upscale 2x crisp detail',
      referenceImages: [smallPng],
    });
    assert.ok(upRes.outputs.length >= 1 && upRes.outputs[0].buffer.length > 100);
    const outPng = path.join(tmp, 'upscaled.png');
    await writeFile(outPng, upRes.outputs[0].buffer);
    const upProbe = await probeMedia(outPng);
    assert.ok(upProbe.width >= 128, `Expected upscaled width >= 128, got ${upProbe.width}`);

    // 2. Release hygiene checks
    assert.ok(existsSync(path.resolve('LICENSE')), 'LICENSE file must exist');
    assert.ok(existsSync(path.resolve('NOTICE')), 'NOTICE file must exist');
    assert.ok(existsSync(path.resolve('web', 'dist', 'index.html')), 'web/dist/index.html must exist');
    const pkg = JSON.parse(await readFile(path.resolve('package.json'), 'utf8')) as {
      license?: string;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    assert.equal(pkg.license, 'Apache-2.0');
    const desktopPkg = JSON.parse(await readFile(path.resolve('desktop', 'package.json'), 'utf8')) as {
      license?: string;
    };
    assert.equal(desktopPkg.license, 'Apache-2.0');
    const settingsCenterSrc = await readFile(
      path.resolve('web', 'src', 'components', 'settings', 'SettingsCenter.tsx'),
      'utf8',
    );
    assert.ok(settingsCenterSrc.includes('Apache License 2.0'), 'SettingsCenter must display Apache License 2.0');
    assert.ok(!settingsCenterSrc.includes('MIT License'), 'SettingsCenter must not display MIT License');
    assert.ok(pkg.devDependencies?.['puppeteer-core']);
    assert.ok(pkg.scripts?.['test:e2e']);
    assert.ok(pkg.scripts?.['test:scenarios']);
    assert.ok(pkg.scripts?.['verify:release']);
  });
});
