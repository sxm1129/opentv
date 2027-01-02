import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CURATED_MODELS } from '../shared/model-presets.ts';
import { listMcpToolCatalog } from '../server/mcp/tools.ts';
import {
  ALLOWED_SKILL_FILE_EXTENSIONS,
  DEFAULT_HOSTED_SKILLS_ORIGIN,
  DEFAULT_HOSTED_SKILLS_PREFIX,
  detectSkillCoverImage,
  isSafeSkillRelativePath,
  isSkillRasterImagePath,
  isSkillCatalogTime,
  SKILL_CATALOG_CLOCK_SKEW_MS,
  parseSkillFrontmatter,
  SKILL_CATALOG_NAMESPACE,
  SKILL_CATALOG_SCHEMA_VERSION,
  SKILL_CATEGORY_CATALOG,
  validateSkillCatalogManifest,
  type SkillCatalogEntry,
  type SkillCatalogManifest,
  type SkillFileManifestEntry,
} from '../shared/skill-catalog.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_SKILLS_DIR = path.resolve(__dirname, '..', 'skills');

export const KNOWN_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  listMcpToolCatalog().map((tool) => tool.name),
);

const KNOWN_MODEL_IDS = new Set(CURATED_MODELS.map((m) => m.id));
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_SKILL = 32;

export function inferSkillFileMediaType(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  switch (ext) {
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.yaml':
    case '.yml':
      return 'application/yaml; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function computeCatalogVersion(entries: readonly SkillCatalogEntry[]): string {
  const hash = createHash('sha256');
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id));
  for (const skill of sorted) {
    hash.update(
      `skill:${skill.id}:${skill.version}:${skill.executionBoundary}:${skill.category}:${skill.coverImage ?? ''}\n`,
    );
    const files = [...skill.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const file of files) {
      hash.update(`file:${file.path}:${file.bytes}:${file.sha256}\n`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export async function collectSkillFiles(skillDir: string): Promise<SkillFileManifestEntry[]> {
  const rootInfo = await lstat(skillDir);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Skill directory must be a real directory (not symlink): ${skillDir}`);
  }

  const out: SkillFileManifestEntry[] = [];

  const walk = async (currentDir: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'opentv-install.json') continue;
      if (entry.name.startsWith('.')) {
        throw new Error(`Hidden file/directory is not allowed inside skill package: ${path.join(prefix, entry.name)}`);
      }
      const abs = path.join(currentDir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const linkInfo = await lstat(abs);
      if (linkInfo.isSymbolicLink()) {
        throw new Error(`Symbolic link is not allowed inside skill package: ${rel}`);
      }
      if (linkInfo.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!linkInfo.isFile()) {
        throw new Error(`Unsupported filesystem entry inside skill package: ${rel}`);
      }
      if (!isSafeSkillRelativePath(rel)) {
        throw new Error(
          `Unsupported or unsafe skill file "${rel}" (allowed extensions: ${[...ALLOWED_SKILL_FILE_EXTENSIONS].join(', ')})`,
        );
      }
      const fileInfo = await stat(abs);
      if (fileInfo.size <= 0) {
        throw new Error(`Skill file "${rel}" must not be empty`);
      }
      if (fileInfo.size > MAX_SKILL_FILE_BYTES) {
        throw new Error(`Skill file "${rel}" exceeds ${MAX_SKILL_FILE_BYTES} bytes limit`);
      }
      const bytes = await readFile(abs);
      const digest = sha256Hex(bytes);
      out.push({
        path: rel,
        bytes: bytes.byteLength,
        sha256: digest,
        mediaType: inferSkillFileMediaType(rel),
        objectKey: `objects/${digest}`,
      });
    }
  };

  await walk(skillDir, '');
  if (out.length === 0) {
    throw new Error(`No skill files found under ${skillDir}`);
  }
  if (out.length > MAX_FILES_PER_SKILL) {
    throw new Error(`Skill package exceeds max ${MAX_FILES_PER_SKILL} files: ${skillDir}`);
  }
  if (!out.some((f) => f.path === 'SKILL.md')) {
    throw new Error(`Skill package is missing required SKILL.md: ${skillDir}`);
  }
  return out.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path)));
}

export async function syncSkillCatalog(skillsDir = DEFAULT_SKILLS_DIR): Promise<SkillCatalogManifest> {
  const catalogPath = path.join(skillsDir, 'catalog.json');
  const raw = JSON.parse(await readFile(catalogPath, 'utf8')) as SkillCatalogManifest;
  const nextSkills: SkillCatalogEntry[] = [];

  for (const skill of raw.skills) {
    const skillDir = path.join(skillsDir, skill.id);
    if (!existsSync(skillDir)) {
      throw new Error(`Listed skill directory does not exist: ${skillDir}`);
    }
    const files = await collectSkillFiles(skillDir);
    const explicitCover =
      skill.coverImage &&
      isSkillRasterImagePath(skill.coverImage) &&
      files.some((f) => f.path === skill.coverImage)
        ? skill.coverImage
        : undefined;
    const coverImage = explicitCover ?? detectSkillCoverImage(files);
    const { coverImage: _prevCover, ...restSkill } = skill;
    nextSkills.push({
      ...restSkill,
      ...(coverImage ? { coverImage } : {}),
      entryFile: 'SKILL.md',
      files,
    });
  }

  const catalogVersion = computeCatalogVersion(nextSkills);
  const now = Date.now();
  const changed = catalogVersion !== raw.catalogVersion;
  if (!isSkillCatalogTime(raw.generatedAt) || Date.parse(raw.generatedAt) > now + SKILL_CATALOG_CLOCK_SKEW_MS) {
    throw new Error('Invalid or future generatedAt. Check the catalog timestamp and system clock.');
  }
  if (changed && now <= Date.parse(raw.generatedAt)) {
    throw new Error('Cannot advance generatedAt. The system clock must be later than the previous revision.');
  }
  const nextManifest: SkillCatalogManifest = {
    schemaVersion: SKILL_CATALOG_SCHEMA_VERSION,
    namespace: SKILL_CATALOG_NAMESPACE,
    catalogVersion,
    generatedAt: changed ? new Date(now).toISOString() : raw.generatedAt,
    ...(raw.sourceCommit ? { sourceCommit: raw.sourceCommit } : {}),
    hostedBaseUrl: raw.hostedBaseUrl || `${DEFAULT_HOSTED_SKILLS_ORIGIN}/${DEFAULT_HOSTED_SKILLS_PREFIX}`,
    categories: [...SKILL_CATEGORY_CATALOG],
    skills: nextSkills,
  };

  const check = validateSkillCatalogManifest(nextManifest);
  if (!check.ok) {
    throw new Error(`Synced catalog failed schema validation:\n- ${check.errors.join('\n- ')}`);
  }

  await writeFile(catalogPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
  return nextManifest;
}

export async function validateRepositorySkillCatalog(
  skillsDir = DEFAULT_SKILLS_DIR,
): Promise<{ ok: true; manifest: SkillCatalogManifest; skillCount: number; fileCount: number } | { ok: false; errors: string[] }> {
  const errors: string[] = [];
  const catalogPath = path.join(skillsDir, 'catalog.json');
  if (!existsSync(catalogPath)) {
    return { ok: false, errors: [`Missing catalog manifest at ${catalogPath}`] };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(await readFile(catalogPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Invalid JSON in ${catalogPath}: ${err instanceof Error ? err.message : String(err)}`] };
  }

  const schemaCheck = validateSkillCatalogManifest(parsedRaw);
  if (!schemaCheck.ok) {
    return { ok: false, errors: schemaCheck.errors };
  }
  const manifest = schemaCheck.manifest;

  if (Date.parse(manifest.generatedAt) > Date.now() + SKILL_CATALOG_CLOCK_SKEW_MS) {
    errors.push('generatedAt exceeds the allowed clock skew of five minutes');
  }

  const expectedCatalogVersion = computeCatalogVersion(manifest.skills);
  if (manifest.catalogVersion !== expectedCatalogVersion) {
    errors.push(
      `catalogVersion mismatch: manifest has "${manifest.catalogVersion}", expected "${expectedCatalogVersion}" (run npm run skills:sync)`,
    );
  }

  // Ensure every non-hidden directory in skills/ is registered in catalog.json,
  // excluding SOP bundles served through a custom static MCP resource loader.
  const staticOnlySkillDirs = new Set(['opentv-drama-adaptation']);
  const diskDirs = (await readdir(skillsDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !staticOnlySkillDirs.has(e.name))
    .map((e) => e.name)
    .sort();
  const manifestIds = new Set(manifest.skills.map((s) => s.id));
  for (const dirName of diskDirs) {
    if (!manifestIds.has(dirName)) {
      errors.push(`Unregistered skill directory found on disk: skills/${dirName}`);
    }
  }

  let totalFiles = 0;
  for (const skill of manifest.skills) {
    const skillDir = path.join(skillsDir, skill.id);
    if (!existsSync(skillDir)) {
      errors.push(`Missing skill directory on disk: skills/${skill.id}`);
      continue;
    }

    // Validate MCP tools and curated models exist in OpenTV
    for (const toolName of skill.mcpTools) {
      if (!KNOWN_MCP_TOOL_NAMES.has(toolName)) {
        errors.push(`Skill "${skill.id}" references unknown MCP tool "${toolName}"`);
      }
    }
    for (const modelId of skill.recommendedModels) {
      if (!KNOWN_MODEL_IDS.has(modelId)) {
        errors.push(`Skill "${skill.id}" references unknown curated model "${modelId}"`);
      }
    }

    // Validate SKILL.md frontmatter
    try {
      const md = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
      const fm = parseSkillFrontmatter(md);
      if (fm.name !== skill.id) {
        errors.push(`Skill "${skill.id}" SKILL.md frontmatter name "${fm.name ?? ''}" does not match id`);
      }
      if (!fm.description || fm.description.length < 16) {
        errors.push(`Skill "${skill.id}" SKILL.md frontmatter description is missing or too short`);
      }
    } catch (err) {
      errors.push(`Skill "${skill.id}" failed to read SKILL.md: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Validate exact disk file inventory, bytes, and SHA-256 digests
    try {
      const actualFiles = await collectSkillFiles(skillDir);
      totalFiles += actualFiles.length;
      const actualMap = new Map(actualFiles.map((f) => [f.path, f]));
      const manifestMap = new Map(skill.files.map((f) => [f.path, f]));

      for (const [rel, actual] of actualMap) {
        const expected = manifestMap.get(rel);
        if (!expected) {
          errors.push(`Skill "${skill.id}" has unregistered file "${rel}" (run npm run skills:sync)`);
          continue;
        }
        if (expected.bytes !== actual.bytes) {
          errors.push(`Skill "${skill.id}" file "${rel}" bytes mismatch (${expected.bytes} vs ${actual.bytes})`);
        }
        if (expected.sha256 !== actual.sha256) {
          errors.push(`Skill "${skill.id}" file "${rel}" sha256 mismatch (run npm run skills:sync)`);
        }
        if (expected.mediaType !== undefined && expected.mediaType !== actual.mediaType) {
          errors.push(`Skill "${skill.id}" file "${rel}" mediaType mismatch (run npm run skills:sync)`);
        }
        if (expected.objectKey && expected.objectKey !== `objects/${actual.sha256}`) {
          errors.push(`Skill "${skill.id}" file "${rel}" objectKey mismatch`);
        }
      }

      for (const rel of manifestMap.keys()) {
        if (!actualMap.has(rel)) {
          errors.push(`Skill "${skill.id}" manifest lists missing file "${rel}"`);
        }
      }
    } catch (err) {
      errors.push(`Skill "${skill.id}" file scan error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest, skillCount: manifest.skills.length, fileCount: totalFiles };
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'check';
  const dirFlagIdx = process.argv.indexOf('--dir');
  const skillsDir =
    dirFlagIdx >= 0 && process.argv[dirFlagIdx + 1]
      ? path.resolve(process.argv[dirFlagIdx + 1])
      : DEFAULT_SKILLS_DIR;

  if (command === 'sync') {
    const manifest = await syncSkillCatalog(skillsDir);
    const check = await validateRepositorySkillCatalog(skillsDir);
    if (!check.ok) {
      console.error('Skill catalog validation failed after sync:\n- ' + check.errors.join('\n- '));
      process.exit(1);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'sync',
          catalogVersion: manifest.catalogVersion,
          skillCount: check.skillCount,
          fileCount: check.fileCount,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === 'check') {
    const result = await validateRepositorySkillCatalog(skillsDir);
    if (!result.ok) {
      console.error('Skill catalog check failed:\n- ' + result.errors.join('\n- '));
      process.exit(1);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'check',
          catalogVersion: result.manifest.catalogVersion,
          skillCount: result.skillCount,
          fileCount: result.fileCount,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(`Usage: node --experimental-strip-types scripts/skills-catalog.ts <check|sync> [--dir <skillsDir>]`);
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
