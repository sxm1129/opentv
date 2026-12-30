import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_HOSTED_SKILLS_ORIGIN,
  DEFAULT_HOSTED_SKILLS_PREFIX,
  type SkillCatalogManifest,
} from '../shared/skill-catalog.ts';
import {
  DEFAULT_SKILLS_DIR,
  inferSkillFileMediaType,
  sha256Hex,
  validateRepositorySkillCatalog,
} from './skills-catalog.ts';

const executeAsync = promisify(execFile);
const defaultExecute = async (command: string, args: string[]) => (await executeAsync(command, args)).stdout;

export type SkillPublishChannel = 'main' | 'test';

export interface PublishSkillCatalogOptions {
  skillsDir?: string;
  commit: string;
  endpoint: string;
  bucket: string;
  publicOrigin?: string;
  prefix?: string;
  channel?: SkillPublishChannel;
  promote?: boolean;
  dryRun?: boolean;
}

export interface PublishSkillCatalogResult {
  ok: true;
  dryRun: boolean;
  channel: SkillPublishChannel;
  commit: string;
  catalogVersion: string;
  skillCount: number;
  /** Content-addressed blobs only, retained for existing callers. */
  uploadedObjects: string[];
  /** All planned keys, including catalog manifests, in publication order. */
  objectSha256: Record<string, string>;
  /** SHA-256 of the compact UTF-8 JSON encoding of objectSha256, without a trailing newline. */
  objectListSha256: string;
  snapshotUrl: string;
  pointerUrl?: string;
}

export async function publishSkillCatalogToR2(
  options: PublishSkillCatalogOptions,
  deps: {
    execute?: (command: string, args: string[]) => Promise<string>;
    fetcher?: typeof fetch;
    currentMainCommit?: () => Promise<string>;
  } = {},
): Promise<PublishSkillCatalogResult> {
  const skillsDir = path.resolve(options.skillsDir ?? DEFAULT_SKILLS_DIR);
  const channel: SkillPublishChannel = options.channel ?? 'main';
  const promote = options.promote ?? true;
  const dryRun = Boolean(options.dryRun);
  const publicOrigin = (options.publicOrigin ?? DEFAULT_HOSTED_SKILLS_ORIGIN).replace(/\/+$/, '');
  const prefix = (options.prefix ?? DEFAULT_HOSTED_SKILLS_PREFIX).replace(/^\/+|\/+$/g, '');
  const commit = options.commit.trim().toLowerCase();
  const execute = deps.execute ?? defaultExecute;
  const fetcher = deps.fetcher ?? fetch;
  const currentMainCommit =
    deps.currentMainCommit ??
    (async () => (await execute('git', ['ls-remote', 'origin', 'refs/heads/main'])).split(/\s/)[0] ?? '');

  assert(channel === 'main' || channel === 'test', `Invalid channel "${String(channel)}"; expected "main" or "test"`);
  assert(
    /^[a-z0-9][a-z0-9/_-]{0,127}$/.test(prefix) && !prefix.includes('..') && !prefix.includes('//'),
    `Invalid R2 prefix "${prefix}"`,
  );
  assert(
    promote && channel === 'main' ? /^[0-9a-f]{40}$/.test(commit) : /^[0-9a-f]{7,40}$/.test(commit),
    promote && channel === 'main'
      ? 'Require a full 40-char lowercase git commit SHA when promoting to main'
      : 'Require a valid git commit SHA',
  );

  const check = await validateRepositorySkillCatalog(skillsDir);
  if (!check.ok) {
    throw new Error(`Refusing to publish invalid skill catalog:\n- ${check.errors.join('\n- ')}`);
  }

  const originUrl = new URL(publicOrigin);
  assert(
    originUrl.protocol === 'https:' ||
      (originUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(originUrl.hostname)),
    'publicOrigin must be https:// (or loopback http:// for tests)',
  );

  let endpointOrigin = '';
  if (!dryRun) {
    const api = new URL(options.endpoint);
    assert(
      api.protocol === 'https:' &&
        api.hostname.endsWith('.r2.cloudflarestorage.com') &&
        api.href === `${api.origin}/`,
      'Require an R2 S3 HTTPS origin (https://<account-id>.r2.cloudflarestorage.com/)',
    );
    assert(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(options.bucket), 'Require a valid R2 bucket name');
    endpointOrigin = api.origin;
  }

  const hostedBaseUrl = `${publicOrigin}/${prefix}`;
  const snapshotKey = `${prefix}/snapshots/${commit}/catalog.json`;
  const snapshotUrl = `${publicOrigin}/${snapshotKey}`;
  const pointerKey = `${prefix}/${channel}/catalog.json`;
  const pointerUrl = `${publicOrigin}/${pointerKey}`;

  // Collect deduplicated content-addressed objects keyed by SHA-256.
  const objectMap = new Map<string, { key: string; absPath: string; contentType: string; sha256: string }>();
  for (const skill of check.manifest.skills) {
    for (const file of skill.files) {
      const objectKey = `${prefix}/objects/${file.sha256}`;
      if (!objectMap.has(objectKey)) {
        objectMap.set(objectKey, {
          key: objectKey,
          absPath: path.join(skillsDir, skill.id, file.path),
          contentType: file.mediaType || inferSkillFileMediaType(file.path),
          sha256: file.sha256,
        });
      }
    }
  }

  const publishedManifest: SkillCatalogManifest = {
    ...check.manifest,
    sourceCommit: commit,
    hostedBaseUrl,
    skills: check.manifest.skills.map((skill) => ({
      ...skill,
      files: skill.files.map((f) => ({
        ...f,
        objectKey: `objects/${f.sha256}`,
      })),
    })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(publishedManifest, null, 2) + '\n', 'utf8');
  const uploadedObjects = [...objectMap.keys()].sort();

  const catalogSha256 = sha256Hex(manifestBytes);
  const catalogContentType = 'application/json; charset=utf-8';
  const objectSha256 = {
    ...Object.fromEntries(uploadedObjects.map((key) => [key, objectMap.get(key)!.sha256])),
    [snapshotKey]: catalogSha256,
    ...(promote ? { [pointerKey]: catalogSha256 } : {}),
  };
  const result: PublishSkillCatalogResult = {
    ok: true,
    dryRun,
    channel,
    commit,
    catalogVersion: publishedManifest.catalogVersion,
    skillCount: publishedManifest.skills.length,
    uploadedObjects,
    objectSha256,
    objectListSha256: sha256Hex(Buffer.from(JSON.stringify(objectSha256))),
    snapshotUrl,
    ...(promote ? { pointerUrl } : {}),
  };
  if (dryRun) return result;

  // Fail fast BEFORE uploading any blobs if trying to promote a stale commit to main.
  if (promote && channel === 'main') {
    const headCommit = (await currentMainCommit()).trim().toLowerCase();
    assert.equal(
      headCommit,
      commit,
      `Refusing to promote stale commit ${commit}; remote main is at ${headCommit}`,
    );
  }

  const putObject = (key: string, bodyPath: string, contentType: string, cacheControl: string, immutable = false) =>
    execute('aws', [
      '--endpoint-url',
      endpointOrigin,
      '--region',
      'auto',
      's3api',
      'put-object',
      '--bucket',
      options.bucket,
      '--key',
      key,
      '--body',
      bodyPath,
      '--content-type',
      contentType,
      '--cache-control',
      cacheControl,
      ...(immutable ? ['--if-none-match', '*'] : []),
    ]);

  const mimeType = (value: string) => value.split(';', 1)[0].trim().toLowerCase();
  const verifyPublicReadback = async (url: string, expectedSha256: string, contentType: string) => {
    const res = await fetcher(url, {
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(60_000),
    });
    assert.equal(res.status, 200, `Public R2 readback returned HTTP ${res.status} for ${url}`);
    assert.equal(
      mimeType(res.headers.get('content-type') ?? ''),
      mimeType(contentType),
      `Public R2 readback Content-Type mismatch for ${url}`,
    );
    const actual = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256Hex(actual), expectedSha256, `Public R2 readback SHA-256 mismatch for ${url}`);
  };

  const stagingDir = await mkdtemp(path.join(tmpdir(), 'opentv-skills-publish-'));
  try {
    // 1. Upload immutable content-addressed blobs first; reuse existing objects on HTTP 412.
    for (const key of uploadedObjects) {
      const obj = objectMap.get(key)!;
      try {
        await putObject(obj.key, obj.absPath, obj.contentType, 'public, max-age=31536000, immutable', true);
      } catch (err) {
        if (!/PreconditionFailed|\(412\)/.test(String(err))) {
          throw err;
        }
      }
      await verifyPublicReadback(`${publicOrigin}/${obj.key}`, obj.sha256, obj.contentType);
    }

    // 2. Upload immutable commit snapshot catalog.json and verify public readback.
    const snapshotFile = path.join(stagingDir, 'snapshot-catalog.json');
    await writeFile(snapshotFile, manifestBytes);
    try {
      await putObject(
        snapshotKey,
        snapshotFile,
        catalogContentType,
        'public, max-age=31536000, immutable',
        true,
      );
    } catch (err) {
      if (!/PreconditionFailed|\(412\)/.test(String(err))) {
        throw err;
      }
    }
    await verifyPublicReadback(snapshotUrl, catalogSha256, catalogContentType);

    if (!promote) return result;

    // 3. Re-check remote main head right before pointer promotion.
    if (channel === 'main') {
      const headCommit = (await currentMainCommit()).trim().toLowerCase();
      assert.equal(
        headCommit,
        commit,
        `Refusing to promote stale commit ${commit}; remote main is at ${headCommit}`,
      );
    }

    const pointerFile = path.join(stagingDir, 'latest-catalog.json');
    await writeFile(pointerFile, manifestBytes);
    await putObject(
      pointerKey,
      pointerFile,
      catalogContentType,
      'no-cache, max-age=0, must-revalidate',
      false,
    );
    await verifyPublicReadback(pointerUrl, catalogSha256, catalogContentType);

    return result;
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

export interface ParsedPublishArgs {
  dryRun: boolean;
  noPromote: boolean;
  channel: SkillPublishChannel;
}

export function parsePublishArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = {},
): ParsedPublishArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'dry-run': { type: 'boolean', default: false },
      'no-promote': { type: 'boolean', default: false },
      channel: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  let rawChannel: string;
  if (values.channel !== undefined) {
    assert(typeof values.channel === 'string', '--channel requires an explicit value ("main" or "test")');
    rawChannel = values.channel.trim();
    assert(rawChannel.length > 0, '--channel requires an explicit value ("main" or "test")');
  } else {
    rawChannel = (env.OPENTV_SKILLS_CHANNEL || 'main').trim();
  }
  assert(
    rawChannel === 'main' || rawChannel === 'test',
    `Unsupported channel "${rawChannel}"; expected "main" or "test"`,
  );

  return {
    dryRun: Boolean(values['dry-run']),
    noPromote: Boolean(values['no-promote']),
    channel: rawChannel,
  };
}

async function main(): Promise<void> {
  const { dryRun, noPromote, channel } = parsePublishArgs(process.argv.slice(2), process.env);

  const commit =
    process.env.GITHUB_SHA?.trim() ||
    (await defaultExecute('git', ['rev-parse', 'HEAD'])).trim();

  if (!dryRun) {
    assert(
      process.env.OPENTV_R2_ENDPOINT && process.env.OPENTV_R2_BUCKET,
      'Missing OPENTV_R2_ENDPOINT or OPENTV_R2_BUCKET (pass --dry-run to preview without credentials)',
    );
  }

  const result = await publishSkillCatalogToR2({
    commit,
    endpoint: process.env.OPENTV_R2_ENDPOINT || '',
    bucket: process.env.OPENTV_R2_BUCKET || '',
    publicOrigin: process.env.OPENTV_SKILLS_PUBLIC_ORIGIN || DEFAULT_HOSTED_SKILLS_ORIGIN,
    prefix: process.env.OPENTV_SKILLS_PREFIX || DEFAULT_HOSTED_SKILLS_PREFIX,
    channel,
    promote: !noPromote,
    dryRun,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
