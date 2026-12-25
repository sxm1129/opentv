import { resolveGitHubRepository } from '../../shared/brand.ts';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { posix } from 'node:path';

export function releaseTarget(tag: string) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-test\.(?:0|[1-9]\d*))?$/.test(tag)) {
    throw new Error('Expected vX.Y.Z or vX.Y.Z-test.N');
  }
  const prerelease = tag.includes('-test.');
  return { version: tag.slice(1), channel: prerelease ? 'test' : 'stable', prerelease };
}

// The Git refs API returns a tag object for annotated tags.
export function tagCommit(tag: string, api: (path: string) => string): string {
  releaseTarget(tag);
  const object = (path: string) => JSON.parse(api(path)).object;
  let target = object('git/ref/tags/' + tag);
  if (target.type === 'tag') target = object('git/tags/' + target.sha);
  if (target.type !== 'commit' || !/^[a-f0-9]{40}$/.test(target.sha)) throw new Error('Expected a release commit');
  return target.sha;
}

type Ruleset = {
  id: number; target: string; enforcement: string;
  conditions?: { ref_name?: { include: string[]; exclude: string[] } };
  rules?: { type: string }[];
};

// GitHub's ref_protected flag can miss tag rulesets. Inspect the active rules
// themselves, including inherited and separately configured restrictions.
export function requireTagRules(tag: string, repo: string, read = (path: string) =>
  execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8' })) {
  releaseTarget(tag);
  const missing = new Set(['creation', 'update', 'deletion']);
  const matches = (pattern: string) => {
    if (pattern === '~ALL') return true;
    // Only claim coverage for the simple ref globs shared by fnmatch and
    // matchesGlob. An unknown exclusion makes this ruleset inconclusive.
    if (!/^refs\/tags\/[a-zA-Z0-9_.?*-]+$/.test(pattern)) return undefined;
    return posix.matchesGlob('refs/tags/' + tag, pattern);
  };
  const active = (rule: Ruleset) => rule.target === 'tag' && rule.enforcement === 'active';
  for (let page = 1; ; page++) {
    const list: Ruleset[] = JSON.parse(read(`rulesets?includes_parents=true&per_page=100&page=${page}`));
    if (!Array.isArray(list)) throw new Error('Invalid GitHub ruleset list');
    for (const entry of list.filter(active)) {
      if (!Number.isSafeInteger(entry.id)) throw new Error('Invalid GitHub ruleset ID');
      const rule: Ruleset = JSON.parse(read(`rulesets/${entry.id}?includes_parents=true`));
      const refs = rule.conditions?.ref_name;
      if (rule.id !== entry.id || !active(rule) || !refs?.include?.some(matches) ||
          !refs.exclude?.every(pattern => matches(pattern) === false)) continue;
      for (const restriction of rule.rules ?? []) missing.delete(restriction.type);
      if (!missing.size) return;
    }
    if (list.length < 100) break;
  }
  throw new Error(`Missing active tag rules for ${tag}: ${[...missing].join(', ')}`);
}

export function verifyTag(env: NodeJS.ProcessEnv) {
  const tag = env.GITHUB_REF_NAME!;
  const { channel, prerelease } = releaseTarget(tag);
  const channelOk = env.CANDIDATE_CHANNEL === undefined ||
    env.CANDIDATE_CHANNEL === channel ||
    (env.ALLOW_NONE_UPDATE_CHANNEL === 'true' && env.INCLUDE_WINDOWS === 'false' && env.CANDIDATE_CHANNEL === 'none');
  if (env.GITHUB_REF !== 'refs/tags/' + tag ||
      (env.REQUESTED_TAG !== undefined && env.REQUESTED_TAG !== tag) ||
      !channelOk) {
    throw new Error('Expected a protected release tag matching the request and channel');
  }
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const sha = git('rev-parse', '--verify', env.GITHUB_REF + '^{commit}');
  if (sha !== env.GITHUB_SHA || sha !== git('rev-parse', 'HEAD') ||
      git('branch', '-r', '--list', 'origin/' + tag)) throw new Error('Moved or ambiguous release tag');
  requireTagRules(tag, resolveGitHubRepository(env));
  appendFileSync(env.GITHUB_OUTPUT!, `channel=${channel}\nprerelease=${prerelease}\n`);
}
