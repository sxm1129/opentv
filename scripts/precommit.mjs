#!/usr/bin/env node
// Fast local checks on the staged change. Opt in with `git config core.hooksPath .githooks`,
// or run `node scripts/precommit.mjs` by hand. CI remains the source of truth.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

const started = Date.now();
const failures = [];
const notes = [];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error && result.error.code !== 'ENOENT') throw result.error;
  return result;
}

function gitOutput(...args) {
  const result = run('git', args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

const root = gitOutput('rev-parse', '--show-toplevel').trim();
process.chdir(root);
const list = (...args) => gitOutput('diff', '--cached', '--name-only', '--no-renames', '-z', ...args).split('\0').filter(Boolean);
// Every touched path, including deletions and both sides of a rename, decides which checks run.
const changed = list();
// Only paths that still have a staged blob can be read.
const staged = list('--diff-filter=ACMT');
if (!changed.length) {
  console.log('Nothing staged. Pre-commit quick check skipped.');
  process.exit(0);
}

// Conflict markers and whitespace errors on staged lines.
const check = run('git', ['-c', 'core.quotePath=false', 'diff', '--cached', '--check']);
if (check.status !== 0) failures.push(check.stdout.trim() || check.stderr.trim());

// Parse the staged blob, not the working tree copy.
for (const file of staged.filter(name => name.endsWith('.json') && !/(^|\/)tsconfig[^/]*\.json$/.test(name))) {
  const blob = gitOutput('show', `:${file}`);
  try {
    JSON.parse(blob);
  } catch (error) {
    failures.push(`${file}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
}

const REGEX_PREFIX_CHARS = new Set(['=', '(', '[', '{', ',', ';', ':', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'in', 'of', 'yield', 'await', 'delete', 'new', 'else', 'do',
]);

function scanRegexEnd(source, start) {
  let inClass = false;
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === '/') {
      let end = i;
      while (end + 1 < source.length && /[a-z]/i.test(source[end + 1])) end += 1;
      return end;
    }
  }
  return -1;
}

function maskJsSource(source) {
  const masked = [];
  const codeOnly = [];
  const stack = [{ mode: 'code', depth: 0 }];
  let lastToken = '';

  const pushBoth = ch => {
    masked.push(ch);
    codeOnly.push(ch);
  };
  const pushBlank = ch => {
    const fill = ch === '\n' ? '\n' : ' ';
    masked.push(fill);
    codeOnly.push(fill);
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] ?? '';
    const top = stack[stack.length - 1];

    if (top.mode === 'line') {
      if (ch === '\n') {
        stack.pop();
        pushBoth('\n');
      } else {
        pushBlank(ch);
      }
      continue;
    }
    if (top.mode === 'block') {
      if (ch === '*' && next === '/') {
        pushBlank(' ');
        pushBlank(' ');
        i += 1;
        stack.pop();
      } else {
        pushBlank(ch);
      }
      continue;
    }
    if (top.mode === 'single' || top.mode === 'double') {
      const quote = top.mode === 'single' ? "'" : '"';
      masked.push(ch);
      codeOnly.push(ch === '\n' ? '\n' : ' ');
      if (ch === '\\' && i + 1 < source.length) {
        masked.push(next);
        codeOnly.push(next === '\n' ? '\n' : ' ');
        i += 1;
      } else if (ch === quote || ch === '\n') {
        stack.pop();
        lastToken = 'string';
      }
      continue;
    }
    if (top.mode === 'template') {
      if (ch === '\\' && i + 1 < source.length) {
        pushBlank(' ');
        pushBlank(next);
        i += 1;
      } else if (ch === '$' && next === '{') {
        pushBlank(' ');
        pushBlank(' ');
        i += 1;
        stack.push({ mode: 'expr', depth: 0 });
        lastToken = '{';
      } else if (ch === '`') {
        pushBlank(' ');
        stack.pop();
        lastToken = 'string';
      } else {
        pushBlank(ch);
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      pushBlank(' ');
      pushBlank(' ');
      i += 1;
      stack.push({ mode: 'line', depth: 0 });
      continue;
    }
    if (ch === '/' && next === '*') {
      pushBlank(' ');
      pushBlank(' ');
      i += 1;
      stack.push({ mode: 'block', depth: 0 });
      continue;
    }
    if (ch === '`') {
      pushBlank(' ');
      stack.push({ mode: 'template', depth: 0 });
      continue;
    }
    if (ch === "'" || ch === '"') {
      masked.push(ch);
      codeOnly.push(' ');
      stack.push({ mode: ch === "'" ? 'single' : 'double', depth: 0 });
      continue;
    }
    if (ch === '/' && (lastToken === '' || lastToken === '=>' || REGEX_PREFIX_CHARS.has(lastToken) || REGEX_PREFIX_KEYWORDS.has(lastToken))) {
      const regexEnd = scanRegexEnd(source, i);
      if (regexEnd > i) {
        for (let k = i; k <= regexEnd; k += 1) pushBlank(source[k]);
        i = regexEnd;
        lastToken = 'regex';
        continue;
      }
    }
    if (top.mode === 'expr') {
      if (ch === '{') {
        top.depth += 1;
        pushBoth(ch);
        lastToken = '{';
        continue;
      }
      if (ch === '}') {
        if (top.depth === 0) {
          pushBlank(' ');
          stack.pop();
          continue;
        }
        top.depth -= 1;
        pushBoth(ch);
        lastToken = '}';
        continue;
      }
    }

    pushBoth(ch);
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i;
      while (end + 1 < source.length && /[A-Za-z0-9_$]/.test(source[end + 1])) {
        end += 1;
        pushBoth(source[end]);
      }
      lastToken = source.slice(i, end + 1);
      i = end;
    } else if (ch === '=' && next === '>') {
      pushBoth(next);
      i += 1;
      lastToken = '=>';
    } else if (!/\s/.test(ch)) {
      lastToken = ch;
    }
  }
  return { masked: masked.join(''), codeOnly: codeOnly.join('') };
}

function parseNamedImports(clause) {
  const match = /\{([\s\S]*?)\}/.exec(clause);
  if (!match) return [];
  const names = [];
  for (const part of match[1].split(',')) {
    const cleaned = part.trim().replace(/^type\s+/, '').replace(/\s+as\s+[\s\S]+$/, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) names.push(cleaned);
  }
  return names;
}

function extractRelativeImports(source) {
  const { masked, codeOnly } = maskJsSource(source);
  const specs = [];
  const isCodeOffset = (match, keyword) => {
    const kwIdx = match.index + match[0].indexOf(keyword);
    return kwIdx >= 0 && codeOnly[kwIdx] === keyword[0];
  };
  const staticRe = /(?:^|[;\n])[ \t]*(import|export)\s+(?:type\s+)?((?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};]*\}|[A-Za-z_$][\w$]*))\s+from\s+(['"])(\.[^'"\r\n]+)\3/g;
  for (const m of masked.matchAll(staticRe)) {
    if (isCodeOffset(m, m[1])) specs.push({ spec: m[4], names: parseNamedImports(m[2]) });
  }
  const sideEffectRe = /(?:^|[;\n])[ \t]*(import)\s+(['"])(\.[^'"\r\n]+)\2/g;
  for (const m of masked.matchAll(sideEffectRe)) {
    if (isCodeOffset(m, 'import')) specs.push({ spec: m[3], names: [] });
  }
  const dynamicRe = /(?<![.\w$'"`])(import)\(\s*(['"])(\.[^'"\r\n]+)\2\s*(?:,|\))/g;
  for (const m of masked.matchAll(dynamicRe)) {
    if (isCodeOffset(m, 'import')) specs.push({ spec: m[3], names: [] });
  }
  return specs;
}

function resolveImportCandidates(fromFile, spec) {
  const clean = spec.split(/[?#]/, 1)[0];
  if (!clean.startsWith('.')) return [];
  const isDirSpec = clean === '.' || clean === '..' || clean.endsWith('/');
  const dir = posix.dirname(fromFile);
  const base = posix.normalize(dir === '.' ? clean : `${dir}/${clean}`).replace(/\/+$/, '');
  if (base.startsWith('../') || base === '..') return [];
  const prefix = base === '.' || base === '' ? '' : `${base}/`;
  const cands = [];
  if (!isDirSpec && base !== '.' && base !== '') {
    cands.push(base);
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css']) {
      cands.push(base + ext);
    }
    if (/\.(?:js|jsx|mjs|cjs)$/.test(base)) {
      const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) cands.push(stem + ext);
    }
  }
  for (const idx of ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs']) {
    cands.push(prefix + idx);
  }
  return [...new Set(cands)];
}

function hasExplicitExport(codeOnly, sym) {
  const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declRe = new RegExp(
    `(?<![A-Za-z0-9_$])export\\s+(?:declare\\s+)?(?:async\\s+)?(?:const|let|var|function\\s*\\*?|class|interface|type|enum)\\s+${esc}(?![A-Za-z0-9_$])`,
  );
  if (declRe.test(codeOnly)) return true;
  const nsRe = new RegExp(`(?<![A-Za-z0-9_$])export\\s+\\*\\s+as\\s+${esc}(?![A-Za-z0-9_$])`);
  if (nsRe.test(codeOnly)) return true;
  for (const m of codeOnly.matchAll(/(?<![A-Za-z0-9_$])export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const exported = (asParts[1] ?? asParts[0]).trim();
      if (exported === sym) return true;
    }
  }
  for (const m of codeOnly.matchAll(/(?<![A-Za-z0-9_$])export\s+(?:const|let|var)\s+\{([^};]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim().replace(/=[\s\S]*$/, '').trim();
      if (!cleaned) continue;
      const colonParts = cleaned.split(':');
      const bound = (colonParts[1] ?? colonParts[0]).trim();
      if (bound === sym) return true;
    }
  }
  return false;
}

// Verify staged JS/TS modules do not depend on untracked files, staged deletions,
// unmerged paths, or newly exported symbols that remain unstaged in the working tree.
const stagedCode = staged.filter(name => /\.(?:[cm]?[jt]sx?)$/.test(name));
if (stagedCode.length) {
  const indexFiles = new Set(gitOutput('ls-files', '-z').split('\0').filter(Boolean));
  const untrackedFiles = new Set(gitOutput('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean));
  const unmergedFiles = new Set(gitOutput('diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean));
  const stagedDeleted = new Set(list('--diff-filter=D'));
  const unstagedModified = new Set(gitOutput('diff', '--name-only', '-z').split('\0').filter(Boolean));
  const indexBlobCache = new Map();
  const indexCodeCache = new Map();
  const worktreeCodeCache = new Map();
  const seenClosureErrors = new Set();

  const readIndexBlob = file => {
    if (!indexBlobCache.has(file)) indexBlobCache.set(file, gitOutput('show', `:${file}`));
    return indexBlobCache.get(file);
  };
  const readIndexCodeOnly = file => {
    if (!indexCodeCache.has(file)) indexCodeCache.set(file, maskJsSource(readIndexBlob(file)).codeOnly);
    return indexCodeCache.get(file);
  };
  const readWorktreeCodeOnly = file => {
    if (!worktreeCodeCache.has(file)) {
      const full = join(root, file);
      const raw = statSync(full, { throwIfNoEntry: false })?.isFile() ? readFileSync(full, 'utf8') : '';
      worktreeCodeCache.set(file, raw ? maskJsSource(raw).codeOnly : '');
    }
    return worktreeCodeCache.get(file);
  };
  const recordFailure = msg => {
    if (!seenClosureErrors.has(msg)) {
      seenClosureErrors.add(msg);
      failures.push(msg);
    }
  };

  for (const file of stagedCode) {
    if (unmergedFiles.has(file)) continue;
    const blob = readIndexBlob(file);
    for (const { spec, names } of extractRelativeImports(blob)) {
      const cands = resolveImportCandidates(file, spec);
      const inIndex = cands.find(c => indexFiles.has(c));
      if (!inIndex) {
        const untrackedHit = cands.find(c => untrackedFiles.has(c));
        if (untrackedHit) {
          recordFailure(`${file}: imports '${spec}' -> '${untrackedHit}' exists in working tree but is not staged`);
          continue;
        }
        const deletedHit = cands.find(c => stagedDeleted.has(c));
        if (deletedHit) {
          recordFailure(`${file}: imports '${spec}' -> '${deletedHit}' is staged for deletion`);
        }
        continue;
      }
      if (unmergedFiles.has(inIndex)) {
        recordFailure(`${file}: imports '${spec}' -> '${inIndex}' has unresolved merge conflicts`);
        continue;
      }
      if (names.length && unstagedModified.has(inIndex)) {
        const idxCode = readIndexCodeOnly(inIndex);
        const wtCode = readWorktreeCodeOnly(inIndex);
        for (const sym of names) {
          if (!hasExplicitExport(idxCode, sym) && hasExplicitExport(wtCode, sym)) {
            recordFailure(`${file}: imports '${sym}' from '${inIndex}', which is only exported in unstaged working-tree edits`);
          }
        }
      }
    }
  }
}

const harnessPackage = join(root, 'node_modules/@opendesignai/harness/package.json');
if (existsSync(harnessPackage) && existsSync(join(root, '.harness/config.json'))) {
  const { bin } = JSON.parse(readFileSync(harnessPackage, 'utf8'));
  const cli = join(dirname(harnessPackage), typeof bin === 'string' ? bin : bin['od-harness']);
  const harness = (...args) => run(process.execPath, [cli, ...args]);
  // Lints changed JS/TS and applies the size and suppression ratchets against the merge base.
  const verify = harness('verify', '--quick');
  if (verify.status !== 0) failures.push(`od-harness verify --quick failed:\n${verify.stdout}${verify.stderr}`.trim());
  if (changed.some(name => /(^|\/)(AGENTS|CLAUDE|REVIEW)\.md$/.test(name))) {
    const docs = harness('agents', 'docs');
    if (docs.status !== 0) failures.push(`od-harness agents docs failed:\n${docs.stdout}${docs.stderr}`.trim());
  }
} else {
  notes.push('Harness not installed; run npm ci to lint changed code.');
}

const workflows = staged.filter(name => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(name));
for (const file of workflows) {
  // Feed the staged blob so a working-tree fix cannot hide a staged error.
  const lint = run('actionlint', ['-shellcheck=', '-pyflakes=', '-stdin-filename', file, '-'], { input: gitOutput('show', `:${file}`) });
  if (lint.error) {
    notes.push('actionlint is not on PATH; CI lints workflows.');
    break;
  }
  if (lint.status !== 0) failures.push(`actionlint failed:\n${lint.stdout}${lint.stderr}`.trim());
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);
for (const note of notes) console.log(`note: ${note}`);
if (failures.length) {
  for (const failure of failures) console.error(failure);
  console.error(`Pre-commit quick check failed in ${seconds}s. Fix the findings, or bypass once with git commit --no-verify.`);
  process.exit(1);
}
console.log(`Pre-commit quick check passed in ${seconds}s (${changed.length} staged paths).`);
