import { BRAND } from '../../shared/brand.ts';
import { agentInvocation } from '../agents/invocation.ts';
import { buildExternalAgentEnv } from '../agents/environment.ts';
import { runCommand as execFileAsync, spawnManaged as spawn, stopChild } from '../child-processes.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { checkOutput, outputError, withScultaOutputs } from './sculta-output.ts';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AssetItem,
  ScultaBuildResult,
  ScultaPreset,
  ScultaStatus,
} from '../../shared/types.ts';
import { emitEvent } from '../events.ts';
import { ProjectStore, sanitizeFilename } from '../projects/store.ts';


export type ScultaViewMode =
  | 'quad'
  | 'front'
  | 'back'
  | 'right'
  | 'left'
  | 'top'
  | 'iso';

export interface BuildScultaOptions {
  name?: string;
  code: string;
  unit?: 'm' | 'mm';
  views?: ScultaViewMode;
  strict?: boolean;
  drawBlueprint?: boolean;
  canvasId?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
}

export interface RenderScultaViewOptions {
  glbRelativePath: string;
  views?: ScultaViewMode;
  outputName?: string;
  canvasId?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
}

interface ScultaCommandSpec {
  mode: 'native' | 'npx';
  command: string;
  prefixArgs: string[];
  binaryPath?: string;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ScultaPartStat {
  verts?: number;
  faces?: number;
  tris?: number;
  watertight?: boolean;
  non_manifold_edges?: number;
}

interface ScultaEvalJson {
  ok?: boolean;
  error?: string;
  elapsed_ms?: number;
  parts?: Record<string, ScultaPartStat>;
  warnings?: string[];
  text?: string;
  lint?: {
    clean?: boolean;
    findings?: unknown[];
    text?: string;
  };
}

let cachedNpxVersion: string | undefined;

export const SCULTA_PRESETS: ScultaPreset[] = [
  {
    id: 'cyber-street-lamp',
    name: '赛博霓虹路灯',
    nameEn: 'Cyber Neon Street Lamp',
    category: 'prop',
    description:
      '带有青色灯带与洋红霓虹灯牌的赛博朋克街头路灯，适合雨夜短剧与科幻漫剧空镜打底。',
    unit: 'm',
    code: `# Cyber Neon Street Lamp (赛博霓虹路灯)
base = box(0.55, 0.55, 0.22, at=(0, 0, 0.11)) | bevel(top_rim, 0.04) | mat("secondary", color=(0.16, 0.18, 0.23), metallic=0.75, roughness=0.4)
plinth = cyl(0.18, 0.35, segs=8, at=(0, 0, 0.39)) | mat("trim", color=(0.24, 0.27, 0.33), metallic=0.8, roughness=0.35)
pole = cyl(0.065, 3.8, segs=16, at=(0, 0, 2.25)) | mat("primary", color=(0.20, 0.23, 0.29), metallic=0.85, roughness=0.3)
arm = box(1.15, 0.12, 0.12, at=(0.52, 0, 3.92)) | bevel(all, 0.015) | mat("primary", color=(0.20, 0.23, 0.29), metallic=0.85, roughness=0.3)
brace = box(0.55, 0.06, 0.06, at=(0.24, 0, 3.68), rot=(0, -35, 0)) | mat("trim", color=(0.30, 0.34, 0.40), metallic=0.8, roughness=0.35)
hood = box(0.52, 0.28, 0.10, at=(0.95, 0, 3.84)) | bevel(top_rim, 0.025) | mat("secondary", color=(0.14, 0.16, 0.22), metallic=0.7, roughness=0.35)
lamp_glow = box(0.42, 0.20, 0.04, at=(0.95, 0, 3.77)) | mat("emissive", color=(0.15, 0.92, 1.0), emissive=(0.15, 0.92, 1.0), roughness=0.1)
sign_frame = box(0.06, 0.42, 0.95, at=(-0.18, 0, 2.75)) | mat("trim", color=(0.18, 0.20, 0.26), metallic=0.8, roughness=0.35)
neon_panel = box(0.08, 0.34, 0.85, at=(-0.18, 0, 2.75)) | mat("accent", color=(0.98, 0.18, 0.58), emissive=(0.98, 0.18, 0.58), roughness=0.15)`,
  },
  {
    id: 'tang-pavilion-base',
    name: '古风亭台基座',
    nameEn: 'Tang Pavilion Base',
    category: 'architecture',
    description:
      '重檐六角古风凉亭与双层石阶基座，用于古装短剧/仙侠漫剧多机位空间一致性锁定。',
    unit: 'm',
    code: `# Tang Pavilion Base & Pillars (古风亭台基座)
tier1 = cyl(2.6, 0.24, segs=8, at=(0, 0, 0.12)) | mat("secondary", color=(0.76, 0.73, 0.68), roughness=0.78)
tier2 = cyl(2.25, 0.26, segs=8, at=(0, 0, 0.37)) | mat("primary", color=(0.82, 0.79, 0.74), roughness=0.72)
steps = box(1.2, 0.75, 0.18, at=(0, -2.45, 0.09)) | add(box(1.1, 0.45, 0.18, at=(0, -2.30, 0.27))) | mat("secondary", color=(0.74, 0.71, 0.66), roughness=0.78)
pillars = [cyl(0.11, 2.55, segs=16, at=(1.65*cos(i*pi/3), 1.65*sin(i*pi/3), 1.77)) for i in range(6)] | mat("accent", color=(0.56, 0.14, 0.12), roughness=0.45)
eaves_beam = pipe(1.88, 1.48, 0.22, at=(0, 0, 3.12)) | mat("trim", color=(0.34, 0.21, 0.13), roughness=0.55)
roof_lower = cone(2.55, 1.35, 0.78, segs=6, at=(0, 0, 3.60)) | mat("primary", color=(0.24, 0.28, 0.33), roughness=0.55)
roof_upper = cone(1.55, 0.16, 0.72, segs=6, at=(0, 0, 4.30)) | mat("primary", color=(0.21, 0.25, 0.30), roughness=0.52)
finial = sphere(0.16, segs=16, at=(0, 0, 4.74)) | mat("emissive", color=(0.90, 0.72, 0.26), metallic=0.85, roughness=0.25)`,
  },
  {
    id: 'scifi-airlock-door',
    name: '科幻飞船舱门',
    nameEn: 'Sci-Fi Airlock Door',
    category: 'architecture',
    description:
      '带双观察窗、气密锁轮和状态指示灯条的星舰气密舱门，适合硬科幻开场或转场镜头。',
    unit: 'm',
    code: `# Sci-Fi Spaceship Airlock Door (科幻飞船舱门)
frame = box(3.4, 0.48, 3.2, at=(0, 0, 1.6)) | cut(box(2.3, 0.7, 2.45, at=(0, 0, 1.35))) | bevel(outer_rim, 0.05) | mat("primary", color=(0.28, 0.31, 0.36), metallic=0.75, roughness=0.38)
door_left = box(1.12, 0.18, 2.42, at=(-0.57, 0, 1.34)) | cut(box(0.55, 0.24, 0.65, at=(-0.57, 0, 1.65))) | mat("secondary", color=(0.42, 0.46, 0.52), metallic=0.7, roughness=0.35)
door_right = box(1.12, 0.18, 2.42, at=(0.57, 0, 1.34)) | cut(box(0.55, 0.24, 0.65, at=(0.57, 0, 1.65))) | mat("secondary", color=(0.42, 0.46, 0.52), metallic=0.7, roughness=0.35)
viewport_l = box(0.53, 0.05, 0.63, at=(-0.57, 0, 1.65)) | mat("glass", color=(0.55, 0.85, 0.98), roughness=0.08, transmission=0.7)
viewport_r = box(0.53, 0.05, 0.63, at=(0.57, 0, 1.65)) | mat("glass", color=(0.55, 0.85, 0.98), roughness=0.08, transmission=0.7)
lock_wheel = torus(0.24, 0.035, segs=24, at=(0, -0.14, 1.20), rot=(90, 0, 0)) | mat("accent", color=(0.94, 0.62, 0.12), metallic=0.6, roughness=0.32)
status_bar = box(1.6, 0.08, 0.10, at=(0, -0.25, 2.86)) | mat("emissive", color=(0.12, 0.95, 0.72), emissive=(0.12, 0.95, 0.72), roughness=0.1)
threshold = box(3.4, 0.72, 0.12, at=(0, 0, 0.06)) | mat("trim", color=(0.18, 0.20, 0.24), metallic=0.8, roughness=0.45)`,
  },
  {
    id: 'interior-stage-room',
    name: '室内分镜房间白模',
    nameEn: 'Interior Storyboard Room',
    category: 'scene',
    description:
      '含开窗双面墙、书桌、沙发、茶几与落地灯的 L 型摄影棚白模，方便正反打机位预演。',
    unit: 'm',
    code: `# Interior Storyboard Blocking Room (室内分镜房间白模)
floor = box(6.0, 4.6, 0.16, at=(0, 0, 0.08)) | mat("secondary", color=(0.72, 0.69, 0.64), roughness=0.8)
back_wall = box(6.0, 0.20, 3.0, at=(0, 2.20, 1.66)) | cut(box(2.0, 0.4, 1.45, at=(0.4, 2.20, 1.85))) | mat("primary", color=(0.86, 0.85, 0.82), roughness=0.85)
window_glass = box(1.96, 0.04, 1.41, at=(0.4, 2.20, 1.85)) | mat("glass", color=(0.72, 0.88, 0.98), roughness=0.08, transmission=0.75)
left_wall = box(0.20, 4.4, 3.0, at=(-2.90, 0, 1.66)) | mat("primary", color=(0.82, 0.81, 0.78), roughness=0.85)
desk_top = box(1.8, 0.82, 0.07, at=(0.35, 1.45, 0.91)) | bevel(top_rim, 0.015) | mat("trim", color=(0.48, 0.34, 0.23), roughness=0.55)
desk_legs = [box(0.07, 0.07, 0.72, at=(0.35 + dx, 1.45 + dy, 0.52)) for (dx, dy) in [(-0.82, -0.34), (0.82, -0.34), (-0.82, 0.34), (0.82, 0.34)]] | mat("trim", color=(0.24, 0.26, 0.30), metallic=0.7, roughness=0.4)
sofa_base = box(2.1, 0.88, 0.42, at=(-1.45, -0.35, 0.37)) | bevel(top_rim, 0.04) | mat("accent", color=(0.30, 0.38, 0.48), roughness=0.78)
sofa_back = box(2.1, 0.24, 0.62, at=(-1.45, -0.68, 0.76)) | bevel(top_rim, 0.04) | mat("accent", color=(0.27, 0.35, 0.45), roughness=0.78)
coffee_table = box(1.15, 0.62, 0.36, at=(-1.35, 0.75, 0.34)) | bevel(top_rim, 0.02) | mat("secondary", color=(0.56, 0.42, 0.30), roughness=0.5)
lamp_stand = cyl(0.03, 1.55, segs=12, at=(2.15, 1.55, 0.93)) | mat("trim", color=(0.20, 0.22, 0.26), metallic=0.8, roughness=0.35)
lamp_shade = cone(0.28, 0.16, 0.30, segs=20, at=(2.15, 1.55, 1.76)) | mat("emissive", color=(1.0, 0.88, 0.65), emissive=(0.95, 0.78, 0.45), roughness=0.3)`,
  },
  {
    id: 'hero-prop-pedestal',
    name: '悬疑道具展示台',
    nameEn: 'Hero Prop Pedestal',
    category: 'prop',
    description:
      '博物馆/密室核心信物展示台，包含发光能量环、悬浮几何体与玻璃罩，适合特写推镜。',
    unit: 'm',
    code: `# Suspense Hero Prop Pedestal (悬疑道具展示台)
plinth_low = cyl(0.75, 0.14, segs=32, at=(0, 0, 0.07)) | bevel(top_rim, 0.02) | mat("secondary", color=(0.14, 0.15, 0.19), metallic=0.5, roughness=0.45)
column = cyl(0.42, 0.96, segs=24, at=(0, 0, 0.62)) | mat("primary", color=(0.19, 0.21, 0.26), metallic=0.4, roughness=0.38)
glow_ring = torus(0.44, 0.025, segs=32, at=(0, 0, 1.09)) | mat("emissive", color=(0.48, 0.36, 1.0), emissive=(0.48, 0.36, 1.0), roughness=0.1)
top_plate = cyl(0.52, 0.08, segs=32, at=(0, 0, 1.14)) | bevel(top_rim, 0.015) | mat("trim", color=(0.24, 0.27, 0.34), metallic=0.75, roughness=0.28)
artifact_core = icosphere(0.20, subdiv=1, at=(0, 0, 1.56)) | mat("accent", color=(0.96, 0.76, 0.26), metallic=0.9, roughness=0.18)
orbit_ring = torus(0.32, 0.02, segs=32, at=(0, 0, 1.56), rot=(58, 22, 0)) | mat("emissive", color=(0.16, 0.86, 0.96), emissive=(0.16, 0.86, 0.96), roughness=0.12)
glass_dome = cyl(0.46, 0.78, segs=32, at=(0, 0, 1.57)) | mat("glass", color=(0.82, 0.92, 1.0), roughness=0.05, transmission=0.82)`,
  },
];

function isWindows(): boolean { return process.platform === 'win32'; }
function defaultEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv { return env ?? process.env; }
function isNpxScultaDisabled(env: NodeJS.ProcessEnv): boolean {
  return env.OPENTV_DISABLE_NPX_SCULTA === '1' || env.OPENTV_PROVIDER_MODE === 'maas-only';
}

const SCULTA_NPX_DISABLED_ERROR =
  'Sculta native binary is unavailable and runtime npx download is disabled (OPENTV_DISABLE_NPX_SCULTA=1 or maas-only mode). Install the native sculta binary and set OPENTV_SCULTA_BIN (or SCULTA_BIN).';

function slugifyModelName(raw?: string): string {
  const base = sanitizeFilename(raw?.trim() || 'sculta-model')
    .replace(/\.[a-z0-9]+$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${(base || 'sculta-model').slice(0, 48)}-${randomUUID().slice(0, 6)}`;
}

async function resolveBinaryOnPath(name: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const locator = isWindows() ? 'where' : 'which';
  try {
    const { stdout } = await execFileAsync(locator, [name], { timeout: 4000, ...(env ? { env } : {}) });
    const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return first && existsSync(first) ? first : undefined;
  } catch { return undefined; } // fail-open: binary not found on PATH
}

async function findNativeScultaBinary(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const explicitBin = env.OPENTV_SCULTA_BIN?.trim();
  if (explicitBin) return existsSync(explicitBin) ? explicitBin : undefined;
  const envBin = env.SCULTA_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const exeName = isWindows() ? 'sculta.exe' : 'sculta';
  const fromPath = await resolveBinaryOnPath(exeName, env);
  if (fromPath) return fromPath;
  const home = os.homedir();
  const candidates = [path.join(home, '.cargo', 'bin', exeName), path.join(home, '.local', 'bin', exeName), '/opt/homebrew/bin/sculta', '/usr/local/bin/sculta'];
  return candidates.find((candidate) => existsSync(candidate));
}

async function findNpxCommand(env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const npxName = isWindows() ? 'npx.cmd' : 'npx';
  const resolved = await resolveBinaryOnPath(npxName, env);
  if (resolved || isWindows()) return resolved;
  try {
    await execFileAsync(npxName, ['--version'], { timeout: 4000, ...(env ? { env } : {}) });
    return npxName;
  } catch { return undefined; } // fail-open: npx is unavailable or failed version probe
}

async function resolveScultaCommand(env?: NodeJS.ProcessEnv): Promise<ScultaCommandSpec | null> {
  const activeEnv = defaultEnv(env);
  const explicitBin = activeEnv.OPENTV_SCULTA_BIN?.trim();
  if (explicitBin && !existsSync(explicitBin)) {
    throw new Error('Configured OPENTV_SCULTA_BIN does not exist. Set it to a valid native sculta binary path.');
  }
  const nativeBin = await findNativeScultaBinary(activeEnv);
  if (nativeBin) return { mode: 'native', command: nativeBin, prefixArgs: [], binaryPath: nativeBin };
  if (isNpxScultaDisabled(activeEnv)) throw new Error(SCULTA_NPX_DISABLED_ERROR);
  const npxCmd = await findNpxCommand(activeEnv);
  if (npxCmd) return { mode: 'npx', command: npxCmd, prefixArgs: ['-y', '-p', 'sculta-3d', 'sculta'], binaryPath: npxCmd };
  return null;
}

async function runSubprocess(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    stdinText?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecResult> {
  const invocation = await agentInvocation(command, args);
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Sculta execution aborted'));
      return;
    }

    const child = spawn(invocation.bin, invocation.args, {
      env: buildExternalAgentEnv(defaultEnv(opts.env), undefined, invocation.spawnOptions?.env),
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (err: Error | null, res?: ExecResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(res!);
    };

    const onAbort = () => {
      void stopChild(child);
      finish(new Error('Sculta execution cancelled'));
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutMs = opts.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      void stopChild(child);
      finish(new Error(`Sculta timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      finish(new Error(`Failed to spawn Sculta (${command}): ${err.message}`));
    });

    child.on('close', (code) => {
      finish(null, {
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code ?? 1,
      });
    });

    // A pending write can fail even after cancellation or child exit.
    child.stdin.on('error', () => {
      if (settled) return;
      finish(Object.assign(new Error('Sculta failed to receive stdin.'), { code: 'process' }));
      void stopChild(child);
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

function tryParseEvalJson(stdout: string): ScultaEvalJson | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as ScultaEvalJson;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as ScultaEvalJson;
      } catch {
        // fail-open: non-JSON stdout falls back to plain-text lint summary
        return null;
      }
    }
    return null;
  }
}

function formatLintSummary(parsed: ScultaEvalJson | null, rawOut: string): string | undefined {
  if (!parsed) {
    const firstLine = rawOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstLine ? firstLine.slice(0, 200) : undefined;
  }

  const segments: string[] = [];
  if (parsed.parts && typeof parsed.parts === 'object') {
    const entries = Object.values(parsed.parts);
    const totalTris = entries.reduce((sum, p) => sum + (p.tris ?? 0), 0);
    const allWatertight = entries.every((p) => p.watertight !== false);
    segments.push(
      `${entries.length} parts · ${totalTris} tris · ${allWatertight ? 'watertight' : 'open mesh'}`,
    );
  }
  if (parsed.lint?.text) {
    const firstLintLine = parsed.lint.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLintLine) {
      segments.push(firstLintLine);
    }
  } else if (parsed.lint?.clean === true) {
    segments.push('OK lint: 0 findings');
  }
  if (Array.isArray(parsed.warnings) && parsed.warnings.length > 0) {
    segments.push(`${parsed.warnings.length} warning(s)`);
  }
  return segments.length > 0 ? segments.join(' | ') : undefined;
}

export async function getScultaStatus(env?: NodeJS.ProcessEnv): Promise<ScultaStatus> {
  const activeEnv = defaultEnv(env);
  const npxDisabled = isNpxScultaDisabled(activeEnv);
  const [nativeBin, npxCmd] = await Promise.all([
    findNativeScultaBinary(activeEnv),
    npxDisabled ? Promise.resolve(undefined) : findNpxCommand(activeEnv),
  ]);
  const npxAvailable = Boolean(npxCmd);

  if (nativeBin) {
    let version: string | undefined;
    try {
      const invocation = await agentInvocation(nativeBin, ['--version']);
      const { stdout } = await execFileAsync(invocation.bin, invocation.args, {
        timeout: 5000, windowsHide: true,
        env: buildExternalAgentEnv(activeEnv, undefined, invocation.spawnOptions?.env),
      });
      version = stdout.trim() || undefined;
    } catch { version = undefined; }
    return { available: true, mode: 'native', binaryPath: nativeBin, version, npxAvailable, hint: 'Using native Rust sculta binary (fastest zero-GPU 3D generation).' };
  }
  if (npxDisabled) return { available: false, mode: 'missing', npxAvailable: false, hint: SCULTA_NPX_DISABLED_ERROR };

  if (npxAvailable) {
    return {
      available: true,
      mode: 'npx',
      binaryPath: npxCmd,
      version: cachedNpxVersion,
      npxAvailable: true,
      hint:
        'Running via npx -y -p sculta-3d sculta (WASM). Install native Rust binary (`cargo install sculta-cli`) for even faster runs.',
    };
  }

  return {
    available: false,
    mode: 'missing',
    npxAvailable: false,
    hint:
      'Neither native `sculta` nor `npx` was found on PATH. Install Node.js (for `npx -y -p sculta-3d sculta`) or `cargo install sculta-cli`.',
  };
}

export async function buildScultaAsset(
  store: ProjectStore,
  projectId: string,
  opts: BuildScultaOptions,
  env?: NodeJS.ProcessEnv,
): Promise<ScultaBuildResult> {
  const code = opts.code?.trim();
  if (!code) {
    throw new Error('Sculta script `code` cannot be empty.');
  }

  const project = await store.getProject(projectId);
  const cmdSpec = await resolveScultaCommand(env);
  if (!cmdSpec) {
    throw new Error(
      'Sculta engine is unavailable. Install Node.js (for npx sculta-3d) or native `sculta` binary.',
    );
  }

  const unit = opts.unit === 'mm' ? 'mm' : 'm';
  const views: ScultaViewMode = opts.views ?? 'quad';
  const strict = opts.strict !== false;
  const slug = slugifyModelName(opts.name);

  const scriptsDir = path.join(project.rootDir, 'assets', 'scripts');
  const modelsDir = path.join(project.rootDir, 'assets', '3d');
  const imagesDir = path.join(project.rootDir, 'assets', 'images');
  await Promise.all([
    mkdir(scriptsDir, { recursive: true }),
    mkdir(modelsDir, { recursive: true }),
    mkdir(imagesDir, { recursive: true }),
  ]);

  const scriptRelPath = `assets/scripts/${slug}.sculta`;
  const glbRelPath = `assets/3d/${slug}.glb`;
  const previewRelPath = `assets/images/${slug}-${views}.png`;
  const blueprintRelPath = `assets/images/${slug}-blueprint.svg`;

  const displayName = opts.name?.trim() || slug;
  const { durationMs, parsed, execResult, hasPreview, hasBlueprint } = await withScultaOutputs(project.rootDir, async dir => {
    const absScriptPath = path.join(dir, path.basename(scriptRelPath));
    const absGlbPath = path.join(dir, path.basename(glbRelPath));
    const absPreviewPath = path.join(dir, path.basename(previewRelPath));
    const absBlueprintPath = path.join(dir, path.basename(blueprintRelPath));

    await writeFile(absScriptPath, `${code}\n`, 'utf8');

    const buildEvalArgs = (withCritique: boolean): string[] => {
      const args = [
        ...cmdSpec.prefixArgs,
        'eval',
        '--scene',
        '--unit',
        unit,
        strict ? '--strict' : '--no-strict',
        '--json',
        ...(withCritique ? ['--critique'] : []),
        '--out',
        absGlbPath,
        '--render',
        absPreviewPath,
        '--view',
        views,
        '--size',
        '768',
      ];
      if (opts.drawBlueprint) {
        args.push('--draw', absBlueprintPath);
      }
      args.push(absScriptPath);
      return args;
    };

    const startedAt = Date.now();
    let execResult = await runSubprocess(cmdSpec.command, buildEvalArgs(true), {
      cwd: project.rootDir,
      signal: opts.signal,
      env,
    });

    // Compatibility fallback if an older native binary rejects `--critique`
    if (
      execResult.exitCode === 2 &&
      /unknown|unexpected|flag|critique/i.test(execResult.stderr || execResult.stdout)
    ) {
      execResult = await runSubprocess(cmdSpec.command, buildEvalArgs(false), {
        cwd: project.rootDir,
        signal: opts.signal,
        env,
      });
    }

    const durationMs = Date.now() - startedAt;
    const parsed = tryParseEvalJson(execResult.stdout);

    if (execResult.exitCode !== 0 || parsed?.ok === false) {
      const detail =
        parsed?.error ||
        execResult.stderr.trim() ||
        execResult.stdout.trim() ||
        `Sculta exited with code ${execResult.exitCode}`;
      throw new Error(`Sculta build failed: ${detail}`);
    }

    if (!existsSync(absGlbPath)) {
      throw outputError(
        `Sculta finished without producing GLB output. Check that your script defines at least one geometry part.`,
      );
    }

    await checkOutput(absGlbPath, 'GLB');
    const hasPreview = existsSync(absPreviewPath);
    const hasBlueprint = opts.drawBlueprint && existsSync(absBlueprintPath);
    if (hasPreview) await checkOutput(absPreviewPath, 'PNG');
    if (hasBlueprint) await checkOutput(absBlueprintPath, 'SVG');

    if (cmdSpec.mode === 'npx' && !cachedNpxVersion) {
      cachedNpxVersion = 'sculta-3d (npx)';
    }

    opts.signal?.throwIfAborted();
    opts.onPersist?.();
    await rename(absScriptPath, path.join(project.rootDir, scriptRelPath));
    await rename(absGlbPath, path.join(project.rootDir, glbRelPath));
    if (hasPreview) await rename(absPreviewPath, path.join(project.rootDir, previewRelPath));
    if (hasBlueprint) await rename(absBlueprintPath, path.join(project.rootDir, blueprintRelPath));
    return { durationMs, parsed, execResult, hasPreview, hasBlueprint };
  });

  await store.registerExistingAsset(project.id, scriptRelPath, {
    kind: 'script',
    category: 'script',
    name: `${displayName}.sculta`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    source: 'generated',
  });

  const glbAsset = await store.registerExistingAsset(project.id, glbRelPath, {
    kind: 'model3d',
    category: 'model3d',
    role: 'scene',
    name: `${displayName}.glb`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    prompt: code.slice(0, 600),
    source: 'generated',
  });

  let previewAsset: AssetItem | undefined;
  if (hasPreview) {
    previewAsset = await store.registerExistingAsset(project.id, previewRelPath, {
      kind: 'image',
      category: 'scene',
      role: 'reference',
      name: `${displayName}-${views}.png`,
      canvasId: opts.canvasId,
      model: 'sculta-3d',
      prompt: `Sculta ${views} studio render of ${displayName}`,
      source: 'generated',
    });
  }

  let blueprintAsset: AssetItem | undefined;
  if (hasBlueprint) {
    blueprintAsset = await store.registerExistingAsset(project.id, blueprintRelPath, {
      kind: 'image',
      category: 'scene',
      role: 'reference',
      name: `${displayName}-blueprint.svg`,
      canvasId: opts.canvasId,
      model: 'sculta-3d',
      prompt: `Sculta 3-view orthographic blueprint of ${displayName}`,
      source: 'generated',
    });
  }

  const lintSummary = formatLintSummary(parsed, execResult.stdout);

  emitEvent({
    type: 'assets:updated',
    projectId: project.id,
    canvasId: opts.canvasId,
    payload: {
      source: 'sculta',
      glbAssetId: glbAsset.id,
      previewAssetId: previewAsset?.id,
      blueprintAssetId: blueprintAsset?.id,
    },
  });

  return {
    glbAsset,
    previewAsset,
    blueprintAsset,
    durationMs,
    lintSummary,
    stdout: parsed?.text?.trim() || execResult.stdout.trim() || undefined,
  };
}

export async function renderScultaGlbView(
  store: ProjectStore,
  projectId: string,
  opts: RenderScultaViewOptions,
  env?: NodeJS.ProcessEnv,
): Promise<{ previewAsset: AssetItem; durationMs: number }> {
  const project = await store.getProject(projectId);
  const absGlbPath = await store.resolveAssetAbsolutePath(
    project.id,
    opts.glbRelativePath,
  );
  if (!existsSync(absGlbPath)) {
    throw new Error(`3D model not found: ${opts.glbRelativePath}`);
  }

  const cmdSpec = await resolveScultaCommand(env);
  if (!cmdSpec) {
    throw new Error(
      'Sculta engine is unavailable. Install Node.js (for npx sculta-3d) or native `sculta` binary.',
    );
  }

  const views: ScultaViewMode = opts.views ?? 'quad';
  const glbStem = path.basename(absGlbPath, path.extname(absGlbPath));
  const outStem = opts.outputName?.trim()
    ? slugifyModelName(opts.outputName)
    : `${sanitizeFilename(glbStem)}-${views}-${randomUUID().slice(0, 6)}`;
  const previewRelPath = `assets/images/${outStem}.png`;
  await mkdir(path.dirname(path.join(project.rootDir, previewRelPath)), { recursive: true });
  const { durationMs } = await withScultaOutputs(project.rootDir, async dir => {
    const absPreviewPath = path.join(dir, path.basename(previewRelPath));

    // Prefer paired .sculta script when present (works identically in both native and WASM modes)
    const pairedScriptPath = path.join(
      project.rootDir,
      'assets',
      'scripts',
      `${glbStem}.sculta`,
    );

    const startedAt = Date.now();
    let execResult: ExecResult;

    if (existsSync(pairedScriptPath)) {
      execResult = await runSubprocess(
        cmdSpec.command,
        [
          ...cmdSpec.prefixArgs,
          'render',
          '--scene',
          '--no-strict',
          '--out',
          absPreviewPath,
          '--view',
          views,
          '--size',
          '768',
          pairedScriptPath,
        ],
        { cwd: project.rootDir, signal: opts.signal, env },
      );
    } else {
      const loadScript = `m = load(${JSON.stringify(absGlbPath)})\n`;
      execResult = await runSubprocess(
        cmdSpec.command,
        [
          ...cmdSpec.prefixArgs,
          'render',
          '--no-strict',
          '--out',
          absPreviewPath,
          '--view',
          views,
          '--size',
          '768',
          '-',
        ],
        {
          cwd: project.rootDir,
          stdinText: loadScript,
          signal: opts.signal,
          env,
        },
      );
    }

    const durationMs = Date.now() - startedAt;

    if (execResult.exitCode !== 0 || !existsSync(absPreviewPath)) {
      const rawErr = (execResult.stderr || execResult.stdout).trim();
      if (/filesystem import disabled in sandboxed mode/i.test(rawErr)) {
        throw new Error(
          `Rendering external GLB files without a paired .sculta script requires the native Rust \`sculta\` binary (\`cargo install sculta-cli\`). You can also open this GLB in ${BRAND.displayName}'s 3D Viewport and capture any camera angle directly.`,
        );
      }
      if (execResult.exitCode === 0) throw outputError('Sculta finished without producing PNG output.');
      throw new Error(
        `Sculta render failed: ${rawErr || `exit code ${execResult.exitCode}`}`,
      );
    }

    await checkOutput(absPreviewPath, 'PNG');
    opts.signal?.throwIfAborted();
    opts.onPersist?.();
    await rename(absPreviewPath, path.join(project.rootDir, previewRelPath));
    return { durationMs };
  });

  const previewAsset = await store.registerExistingAsset(project.id, previewRelPath, {
    kind: 'image',
    category: 'scene',
    role: 'reference',
    name: `${outStem}.png`,
    canvasId: opts.canvasId,
    model: 'sculta-3d',
    prompt: `Sculta ${views} view render of ${path.basename(absGlbPath)}`,
    source: 'generated',
  });

  emitEvent({
    type: 'assets:updated',
    projectId: project.id,
    canvasId: opts.canvasId,
    payload: {
      source: 'sculta-render',
      previewAssetId: previewAsset.id,
    },
  });

  return { previewAsset, durationMs };
}
