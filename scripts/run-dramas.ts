import { BRAND } from '../shared/brand.ts';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  computeEstimatedCostUsd,
  FLAGSHIP_VIDEO_BENCHMARK_USD_PER_SEC,
} from '../shared/model-presets.ts';
import type { CanvasDocument, CanvasNode, ScriptShot } from '../shared/types.ts';
import { createServer } from '../server/index.ts';
import { probeMedia, resolveMediaBinaries } from '../server/media/ffmpeg.ts';

const execFileAsync = promisify(execFile);

interface CostLineItem {
  nodeId: string;
  label: string;
  modality: string;
  model: string;
  durationSec?: number;
  actualCostUsd: number;
  seedance25BenchmarkUsd?: number;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 600)}`);
  }
  return JSON.parse(text) as T;
}

async function extractThumbnails(
  ffmpeg: string,
  mp4Path: string,
  outDir: string,
  durationSec: number,
): Promise<string[]> {
  const t1 = Math.min(1.0, Math.max(0.2, durationSec * 0.15));
  const t2 = Math.min(Math.max(1.5, durationSec * 0.65), Math.max(0.5, durationSec - 0.5));
  const thumb1 = path.join(outDir, 'thumb-1.png');
  const thumb2 = path.join(outDir, 'thumb-2.png');

  await execFileAsync(ffmpeg, [
    '-y',
    '-ss',
    t1.toFixed(2),
    '-i',
    mp4Path,
    '-frames:v',
    '1',
    thumb1,
  ]);
  await execFileAsync(ffmpeg, [
    '-y',
    '-ss',
    t2.toFixed(2),
    '-i',
    mp4Path,
    '-frames:v',
    '1',
    thumb2,
  ]);
  return [thumb1, thumb2];
}

function buildCostReport(
  projectId: string,
  title: string,
  canvas: CanvasDocument,
  videoDurationSec: number,
  extra: Record<string, unknown> = {},
) {
  const items: CostLineItem[] = [];
  let totalActualCostUsd = 0;
  let totalVideoSec = 0;

  for (const node of canvas.nodes) {
    if (!node.data.model && node.type !== 'editor') continue;
    const modality =
      node.type === 'image'
        ? 'image'
        : node.type === 'video'
          ? 'video'
          : node.type === 'audio'
            ? 'audio'
            : node.type === 'editor'
              ? 'stitch'
              : 'text';
    const model = node.data.model || (node.type === 'editor' ? 'ffmpeg-local' : 'default');
    const dur = node.type === 'video' ? (node.data.durationSec ?? 5) : undefined;
    const cost =
      node.type === 'editor'
        ? 0
        : (node.data.lastCostUsd ??
          computeEstimatedCostUsd(model, { durationSec: dur, count: 1 }));
    totalActualCostUsd += cost;
    if (dur) totalVideoSec += dur;
    items.push({
      nodeId: node.id,
      label: node.data.label,
      modality,
      model,
      ...(dur ? { durationSec: dur } : {}),
      actualCostUsd: Number(cost.toFixed(5)),
      ...(dur
        ? {
            seedance25BenchmarkUsd: Number(
              (dur * FLAGSHIP_VIDEO_BENCHMARK_USD_PER_SEC).toFixed(4),
            ),
          }
        : {}),
    });
  }

  const benchmarkVideoCostUsd = Number(
    (Math.max(totalVideoSec, 1) * FLAGSHIP_VIDEO_BENCHMARK_USD_PER_SEC).toFixed(4),
  );
  const actualVideoCostUsd = Number(
    items
      .filter((i) => i.modality === 'video')
      .reduce((sum, i) => sum + i.actualCostUsd, 0)
      .toFixed(4),
  );
  const videoSavingsPct =
    benchmarkVideoCostUsd > 0
      ? Number(
          (((benchmarkVideoCostUsd - actualVideoCostUsd) / benchmarkVideoCostUsd) * 100).toFixed(1),
        )
      : 0;

  return {
    projectId,
    title,
    generatedAt: new Date().toISOString(),
    finalDurationSec: videoDurationSec,
    totalActualCostUsd: Number(totalActualCostUsd.toFixed(4)),
    actualVideoCostUsd,
    seedance25VideoBenchmarkUsd: benchmarkVideoCostUsd,
    seedance25RatePerSecUsd: FLAGSHIP_VIDEO_BENCHMARK_USD_PER_SEC,
    videoCostSavingsPercent: videoSavingsPct,
    costRatioVsSeedance25:
      benchmarkVideoCostUsd > 0
        ? `${Number((actualVideoCostUsd / benchmarkVideoCostUsd).toFixed(2))}x`
        : 'n/a',
    items,
    ...extra,
  };
}

async function runCase1NeonRain(baseUrl: string, examplesDir: string, ffmpeg: string) {
  console.log('\n=== Case 1: 霓虹雨夜 / Neon Rain (9:16 Short Drama) ===');
  const projId = 'short-drama-neon-rain';
  const projDir = path.join(examplesDir, projId);
  await rm(projDir, { recursive: true, force: true });

  const created = await apiJson<{ project: { id: string; rootDir: string }; canvas: CanvasDocument }>(
    `${baseUrl}/api/projects`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: projId,
        name: '霓虹雨夜 / Neon Rain',
        description: '9:16 赛博都市悬疑短剧：雨夜侦探追寻失落芯片线索',
        kind: 'short-drama',
        aspectRatio: '9:16',
        tags: ['short-drama', '9:16', 'cyberpunk', 'h3-developer', 'happywan'],
      }),
    },
  );

  const cid = created.canvas.id;
  const premiseNode: CanvasNode = {
    id: 'neon-premise',
    type: 'text',
    position: { x: 60, y: 180 },
    data: {
      label: '故事设定 · 霓虹雨夜',
      nodeType: 'text',
      status: 'completed',
      prompt:
        '竖屏 9:16 赛博都市悬疑短剧《霓虹雨夜》。主角林夜（穿黑色风衣、冷峻气质的年轻侦探）在暴雨倾盆的霓虹巷道中发现一枚发光的记忆芯片，突然听到背后脚步声转身对峙。需要极强电影感、湿润霓虹反光、2 个紧凑镜头（每个 5 秒）。',
      outputText:
        '竖屏 9:16 赛博都市悬疑短剧《霓虹雨夜》。主角林夜在暴雨霓虹巷道拾起记忆芯片并转身对峙。',
    },
  };

  const scriptNode: CanvasNode = {
    id: 'neon-script',
    type: 'script',
    position: { x: 400, y: 180 },
    data: {
      label: 'AI 分镜剧本 (DeepSeek V4.1)',
      nodeType: 'script',
      status: 'idle',
      model: 'deepseek-ai/deepseek-v4.1-flash',
      prompt:
        '请将上述短剧拆解为恰好 2 个竖屏 9:16 分镜（每个 5 秒），保持主角林夜（黑风衣、雨夜霓虹冷蓝洋红光影）外貌一致。严格只输出 2 个 shot！',
    },
  };

  await apiJson(`${baseUrl}/api/projects/${projId}/canvases/${cid}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nodes: [premiseNode, scriptNode],
      edges: [{ id: 'e-prem-script', source: 'neon-premise', target: 'neon-script' }],
    }),
  });

  console.log('Running script node (deepseek-ai/deepseek-v4.1-flash)...');
  const scriptRun = await apiJson<{ node: CanvasNode; canvas: CanvasDocument }>(
    `${baseUrl}/api/projects/${projId}/canvases/${cid}/nodes/neon-script/run?wait=1`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  );

  const shots: ScriptShot[] = (scriptRun.node.data.scriptShots ?? []).slice(0, 2);
  if (shots.length < 2) {
    throw new Error(`Expected >=2 shots from script node, got ${shots.length}`);
  }
  console.log('Generated shots:', shots.map((s) => `${s.index}:${s.title}`).join(' | '));

  const img1: CanvasNode = {
    id: 'neon-img-1',
    type: 'image',
    position: { x: 760, y: 60 },
    data: {
      label: `Shot 1 首帧 · ${shots[0].title}`,
      nodeType: 'image',
      status: 'idle',
      model: 'google/nano-banana-3/text-to-image',
      aspectRatio: '9:16',
      prompt: `${shots[0].visualPrompt}, vertical 9:16 cinematic film still, photorealistic cyberpunk rain alley, neon cyan and magenta reflections`,
    },
  };
  const img2: CanvasNode = {
    id: 'neon-img-2',
    type: 'image',
    position: { x: 760, y: 340 },
    data: {
      label: `Shot 2 首帧 · ${shots[1].title}`,
      nodeType: 'image',
      status: 'idle',
      model: 'google/nano-banana-3/text-to-image',
      aspectRatio: '9:16',
      prompt: `${shots[1].visualPrompt}, vertical 9:16 cinematic film still, same detective in black trench coat, rainy neon alley`,
    },
  };
  const vid1: CanvasNode = {
    id: 'neon-vid-1',
    type: 'video',
    position: { x: 1120, y: 60 },
    data: {
      label: 'Shot 1 视频 (MiniMax H3 Dev $0.015/s)',
      nodeType: 'video',
      status: 'idle',
      model: 'minimax/h3-developer/image-to-video',
      aspectRatio: '9:16',
      resolution: '720p',
      durationSec: 5,
      prompt: shots[0].motionPrompt || shots[0].visualPrompt,
    },
  };
  const vid2: CanvasNode = {
    id: 'neon-vid-2',
    type: 'video',
    position: { x: 1120, y: 340 },
    data: {
      label: 'Shot 2 视频 (HappyWan $0.045/s)',
      nodeType: 'video',
      status: 'idle',
      model: 'alibaba/happywan/image-to-video',
      aspectRatio: '9:16',
      resolution: '720p',
      durationSec: 5,
      generateAudio: false,
      prompt: shots[1].motionPrompt || shots[1].visualPrompt,
    },
  };

  const combinedDialogue =
    shots
      .map((s) => s.dialogue?.trim())
      .filter(Boolean)
      .join(' ') || '暴雨掩盖不了城市的秘密，今夜所有线索都会水落石出。';

  const audVo: CanvasNode = {
    id: 'neon-aud-vo',
    type: 'audio',
    position: { x: 1120, y: 600 },
    data: {
      label: '剧情配音 (Gemini 2.5 Flash TTS)',
      nodeType: 'audio',
      status: 'idle',
      model: 'google/gemini-2.5-flash-tts',
      mode: 'text-to-speech',
      dialogueText: combinedDialogue,
      prompt: combinedDialogue,
    },
  };

  const editorNode: CanvasNode = {
    id: 'neon-editor',
    type: 'editor',
    position: { x: 1480, y: 260 },
    data: {
      label: 'FFmpeg 竖屏成片合成',
      nodeType: 'editor',
      status: 'idle',
      aspectRatio: '9:16',
      resolution: '720p',
      fps: 24,
    },
  };

  await apiJson<{ canvas: CanvasDocument }>(
    `${baseUrl}/api/projects/${projId}/canvases/${cid}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodes: [
          ...scriptRun.canvas.nodes,
          img1,
          img2,
          vid1,
          vid2,
          audVo,
          editorNode,
        ],
        edges: [
          ...scriptRun.canvas.edges,
          { id: 'e-img1-vid1', source: 'neon-img-1', target: 'neon-vid-1' },
          { id: 'e-img2-vid2', source: 'neon-img-2', target: 'neon-vid-2' },
          { id: 'e-vid1-ed', source: 'neon-vid-1', target: 'neon-editor' },
          { id: 'e-vid2-ed', source: 'neon-vid-2', target: 'neon-editor' },
          { id: 'e-aud-ed', source: 'neon-aud-vo', target: 'neon-editor' },
        ],
      }),
    },
  );

  console.log('Running Case 1 DAG (images -> H3-dev + HappyWan videos + TTS -> FFmpeg editor)...');
  const dagRes = await apiJson<{ job: { status: string; totalCostUsd?: number }; canvas: CanvasDocument }>(
    `${baseUrl}/api/projects/${projId}/canvases/${cid}/run?wait=1`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeIds: ['neon-img-1', 'neon-img-2', 'neon-vid-1', 'neon-vid-2', 'neon-aud-vo', 'neon-editor'],
        concurrency: 2,
      }),
    },
  );

  if (dagRes.job.status !== 'completed') {
    throw new Error(`Case 1 DAG job did not complete: ${JSON.stringify(dagRes.job)}`);
  }

  const finishedEditor = dagRes.canvas.nodes.find((n) => n.id === 'neon-editor');
  const finalAsset = finishedEditor?.data.outputAssets?.[0];
  if (!finalAsset) {
    throw new Error('Case 1 editor node produced no output asset');
  }

  const absGeneratedFinal = path.join(projDir, finalAsset.relativePath);
  const canonicalFinal = path.join(projDir, 'final.mp4');
  await copyFile(absGeneratedFinal, canonicalFinal);

  const probed = await probeMedia(canonicalFinal);
  if (!probed.hasVideo || !probed.hasAudio || probed.durationSec <= 0) {
    throw new Error(`Case 1 final.mp4 probe invalid: ${JSON.stringify(probed)}`);
  }
  console.log('Case 1 ffprobe:', probed);

  await extractThumbnails(ffmpeg, canonicalFinal, projDir, probed.durationSec);
  await apiJson(`${baseUrl}/api/projects/${projId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      coverAssetPath: img1 ? dagRes.canvas.nodes.find((n) => n.id === 'neon-img-1')?.data.outputAssets?.[0]?.relativePath : undefined,
    }),
  });

  const costReport = buildCostReport(projId, '霓虹雨夜 / Neon Rain', dagRes.canvas, probed.durationSec, {
    aspectRatio: '9:16',
    ffprobe: probed,
  });
  await writeFile(path.join(projDir, 'cost-report.json'), JSON.stringify(costReport, null, 2), 'utf8');
  console.log('Case 1 cost report saved. Savings vs Seedance 2.5:', costReport.videoCostSavingsPercent + '%');
}

async function runCase2CyberChangan(baseUrl: string, examplesDir: string, ffmpeg: string) {
  console.log('\n=== Case 2: 赛博长安 / Cyber Chang\'an (16:9 Motion Comic driven by Real Local Agent) ===');
  const projId = 'comic-drama-cyber-changan';
  const projDir = path.join(examplesDir, projId);
  await rm(projDir, { recursive: true, force: true });

  const created = await apiJson<{ project: { id: string; rootDir: string }; canvas: CanvasDocument }>(
    `${baseUrl}/api/projects`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: projId,
        name: '赛博长安 / Cyber Chang\'an',
        description: '16:9 国风赛博漫剧：由本地 Codex CLI Agent 编排工作流并生成成片',
        kind: 'comic-drama',
        aspectRatio: '16:9',
        tags: ['comic-drama', '16:9', 'cyber-guofeng', 'codex-agent', 'magi-2', 'h3'],
      }),
    },
  );
  const cid = created.canvas.id;

  // Create real Agent session using local Codex CLI
  const { session } = await apiJson<{ session: { id: string } }>(
    `${baseUrl}/api/projects/${projId}/agent/sessions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Codex 赛博长安漫剧编排',
        agentId: 'codex',
        modelId: 'default',
        mode: 'auto',
        canvasId: cid,
      }),
    },
  );

  const agentPrompt = [
    `你在当前 ${BRAND.displayName} 本地项目目录工作。请直接完成以下两个本地文件写入任务（不要调用网络或生成媒体，只编排工作流文件）：`,
    '1. 创建 `assets/scripts/cyber-changan-story.md`，写入一部 2 个分镜的 16:9 国风赛博漫剧《赛博长安》剧本（唐代朱雀大街悬浮霓虹飞檐、机械机关雀与唐装女侠客沈星河）。',
    '2. 更新 `canvases/canvas-1.canvas.json`（保留 id="canvas-1", projectId="comic-drama-cyber-changan"），在 nodes 和 edges 中编排以下 7 个已连接节点（status 全设为 "idle"）：',
    '   - `changan-text` (type: "text", outputText 为剧本梗概)',
    '   - `changan-img-1` (type: "image", model: "openai/gpt-image-2.5-flare/text-to-image", aspectRatio: "16:9", prompt: 英文漫剧分镜1提示词 — Cyber ChangAn neon Tang dynasty street, ink-wash cyberpunk anime comic style)',
    '   - `changan-img-2` (type: "image", model: "google/nano-banana-3/text-to-image", aspectRatio: "16:9", prompt: 英文漫剧分镜2提示词 — female Tang swordswoman with glowing cybernetic hairpin on neon pagoda rooftop, guofeng anime style)',
    '   - `changan-vid-1` (type: "video", model: "minimax/h3/image-to-video", aspectRatio: "16:9", resolution: "720p", durationSec: 5, prompt: 英文动态运镜提示词, 由 changan-img-1 连入)',
    '   - `changan-vid-2` (type: "video", model: "sand-ai/magi-2/image-to-video", aspectRatio: "16:9", resolution: "720p", durationSec: 5, prompt: 英文动态运镜提示词, 由 changan-img-2 连入)',
    '   - `changan-aud-vo` (type: "audio", model: "google/gemini-2.5-flash-tts", mode: "text-to-speech", dialogueText: 中文漫剧旁白台词)',
    '   - `changan-editor` (type: "editor", aspectRatio: "16:9", resolution: "720p", fps: 24, 由 changan-vid-1, changan-vid-2, changan-aud-vo 连入)',
    '完成后简短汇报你创建的节点 ID。',
  ].join('\n');

  console.log('Dispatching local Codex CLI agent via /api/projects/:id/agent/sessions/:sid/messages...');
  const msgRes = await apiJson<{
    session: {
      id: string;
      messages: Array<{ role: string; content: string; toolCalls?: unknown[] }>;
    };
  }>(`${baseUrl}/api/projects/${projId}/agent/sessions/${session.id}/messages?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: agentPrompt,
      agentId: 'codex',
      mode: 'auto',
      canvasId: cid,
    }),
  });

  const lastAssistant = [...msgRes.session.messages].reverse().find((m) => m.role === 'assistant');
  console.log('Codex Agent reply preview:', (lastAssistant?.content || '').slice(0, 220));

  // Read back the canvas authored by Codex and validate/normalize schema fields if needed
  const fetchedCanvasRes = await apiJson<{ canvas: CanvasDocument }>(
    `${baseUrl}/api/projects/${projId}/canvases/${cid}`,
  );
  let canvas = fetchedCanvasRes.canvas;
  console.log(`Codex authored ${canvas.nodes.length} nodes and ${canvas.edges.length} edges.`);

  if (canvas.nodes.length < 6 || canvas.edges.length < 4) {
    throw new Error(`Codex agent did not populate expected workflow nodes/edges: nodes=${canvas.nodes.length}, edges=${canvas.edges.length}`);
  }

  // Ensure node.data.nodeType matches node.type and status is idle for execution
  const normalizedNodes = canvas.nodes.map((n) => ({
    ...n,
    data: {
      ...n.data,
      nodeType: n.type,
      status: 'idle' as const,
      aspectRatio: (n.data.aspectRatio ?? '16:9') as '16:9',
    },
  }));
  canvas = (
    await apiJson<{ canvas: CanvasDocument }>(`${baseUrl}/api/projects/${projId}/canvases/${cid}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodes: normalizedNodes, edges: canvas.edges }),
    })
  ).canvas;

  const runnableIds = canvas.nodes.filter((n) => n.type !== 'text').map((n) => n.id);
  console.log('Running Codex-authored Case 2 DAG (GPT Image 2.5 + Nano Banana 3 -> H3 + MAGI-2 -> TTS -> FFmpeg)...');
  const dagRes = await apiJson<{ job: { status: string; totalCostUsd?: number }; canvas: CanvasDocument }>(
    `${baseUrl}/api/projects/${projId}/canvases/${cid}/run?wait=1`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeIds: runnableIds,
        concurrency: 2,
      }),
    },
  );

  if (dagRes.job.status !== 'completed') {
    throw new Error(`Case 2 DAG job did not complete: ${JSON.stringify(dagRes.job)}`);
  }

  const editorNode = dagRes.canvas.nodes.find((n) => n.type === 'editor');
  const finalAsset = editorNode?.data.outputAssets?.[0];
  if (!finalAsset) {
    throw new Error('Case 2 editor node produced no output asset');
  }

  const absGeneratedFinal = path.join(projDir, finalAsset.relativePath);
  const canonicalFinal = path.join(projDir, 'final.mp4');
  await copyFile(absGeneratedFinal, canonicalFinal);

  const probed = await probeMedia(canonicalFinal);
  if (!probed.hasVideo || !probed.hasAudio || probed.durationSec <= 0) {
    throw new Error(`Case 2 final.mp4 probe invalid: ${JSON.stringify(probed)}`);
  }
  console.log('Case 2 ffprobe:', probed);

  await extractThumbnails(ffmpeg, canonicalFinal, projDir, probed.durationSec);
  const firstImg = dagRes.canvas.nodes.find((n) => n.type === 'image' && n.data.outputAssets?.length);
  if (firstImg?.data.outputAssets?.[0]) {
    await apiJson(`${baseUrl}/api/projects/${projId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coverAssetPath: firstImg.data.outputAssets[0].relativePath }),
    });
  }

  const costReport = buildCostReport(projId, '赛博长安 / Cyber Chang\'an', dagRes.canvas, probed.durationSec, {
    aspectRatio: '16:9',
    drivenByLocalAgent: 'codex',
    agentSessionId: session.id,
    storyScriptExists: existsSync(path.join(projDir, 'assets/scripts/cyber-changan-story.md')),
    ffprobe: probed,
  });
  await writeFile(path.join(projDir, 'cost-report.json'), JSON.stringify(costReport, null, 2), 'utf8');
  console.log('Case 2 cost report saved. Savings vs Seedance 2.5:', costReport.videoCostSavingsPercent + '%');
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
  const examplesDir = path.resolve('examples');
  await mkdir(examplesDir, { recursive: true });
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('ffmpeg not found');

  const handle = await createServer({
    port: 0,
    host: '127.0.0.1',
    projectsDir: examplesDir,
    enableWatcher: false,
    tracking: { spmA: null },
  });
  const info = await handle.listen(0, '127.0.0.1');
  console.log(`OpenTV Drama Runner listening on ${info.url} (projectsDir=${examplesDir})`);

  try {
    if (!onlyArg || onlyArg === '1') {
      await runCase1NeonRain(info.url, examplesDir, ffmpeg);
    }
    if (!onlyArg || onlyArg === '2') {
      await runCase2CyberChangan(info.url, examplesDir, ffmpeg);
    }
  } finally {
    await handle.close();
  }
  console.log('\nALL E2E DRAMAS COMPLETED SUCCESSFULLY.');
}

main().catch((err) => {
  console.error('Drama runner failed:', err);
  process.exit(1);
});
