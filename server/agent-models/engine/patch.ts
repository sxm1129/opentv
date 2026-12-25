import {
  applyEdits, createScanner, findNodeAtLocation, modify, parse, parseTree, SyntaxKind, type ParseError,
} from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import type { FieldEdit, FileFormat } from '../types.ts';
import { patchToml } from './toml.ts';
import { hash } from './io.ts';

export function fingerprint(value: unknown): string {
  return hash(JSON.stringify([value !== undefined, value], (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    }
    return item;
  }));
}

export function lookup(root: unknown, path: FieldEdit['path']): unknown {
  let node = root;
  for (const key of path) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

export function parseConfig(format: FileFormat, input: string): unknown {
  const text = input.replace(/^\uFEFF/, '');
  if (!text.trim()) return {};
  if (format === 'toml') return parseToml(text);
  if (format === 'yaml') throw new Error('Use parseConfigAsync for YAML configuration');
  const errors: ParseError[] = [];
  const result = parse(text, errors, {
    allowTrailingComma: format === 'jsonc',
    disallowComments: format === 'json',
    allowEmptyContent: format === 'jsonc',
  });
  if (errors.length) throw new Error('Invalid JSON configuration');
  return result;
}

export async function parseConfigAsync(format: FileFormat, input: string): Promise<unknown> {
  if (format !== 'yaml') return parseConfig(format, input);
  const text = input.replace(/^\uFEFF/, '');
  if (!text.trim()) return {};
  return (await import('./yaml-patch.ts')).parseYamlConfig(text);
}

// modify() can swallow the next property's leading comments or leave "{,}"
// for a single trailing-comma property. Delete only the item and its separator.
function removeJsonc(text: string, path: FieldEdit['path']) {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const value = root && findNodeAtLocation(root, path);
  const item = value?.parent?.type === 'property' ? value.parent : value;
  if (!item) throw new Error('Missing JSONC field');
  const edits = [{ offset: item.offset, length: item.length, content: '' }];
  const scanner = createScanner(text, true);
  scanner.setPosition(item.offset + item.length);
  const siblings = item.parent?.children ?? [];
  const previous = siblings[siblings.indexOf(item) - 1];
  if (scanner.scan() === SyntaxKind.CommaToken) {
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: '' });
  } else if (previous) {
    scanner.setPosition(previous.offset + previous.length);
    if (scanner.scan() !== SyntaxKind.CommaToken) throw new Error('Invalid separator');
    edits.unshift({ offset: scanner.getTokenOffset(), length: 1, content: '' });
  }
  return applyEdits(text, edits);
}

export function patch(format: FileFormat, input: string, edits: FieldEdit[]) {
  if (format === 'yaml') throw new Error('Use patchAsync for YAML configuration');
  const bom = input.startsWith('\uFEFF') ? '\uFEFF' : '';
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  let text = input.slice(bom.length);
  let parsed = parseConfig(format, text);
  for (const edit of edits) {
    const { path, value } = edit;
    if (!path.length || path.some(k => k === '__proto__' || k === 'constructor' || k === 'prototype')) {
      throw new Error('Invalid field path');
    }
    if (fingerprint(lookup(parsed, path)) === fingerprint(value)) continue;
    if (format === 'toml') {
      text = patchToml(text, edit, eol);
    } else if (format === 'jsonc' && value === undefined) {
      text = removeJsonc(text, path);
    } else {
      if (format === 'jsonc' && parsed === undefined) text += eol + '{}';
      // jsonc-parser can create missing ancestors, but cannot descend
      // through an explicit null. Replace just that node, preserving trivia.
      for (let i = 0; i < path.length && value !== undefined; i++) {
        const parent = path.slice(0, i);
        if (lookup(parsed, parent) !== null) continue;
        text = applyEdits(text, modify(text, parent, typeof path[i] === 'number' ? [] : {}, {}));
        break;
      }
      const indent = text.match(/^([ \t]+)"/m)?.[1] || '  ';
      text = applyEdits(text, modify(text, path, value, {
        formattingOptions: { insertSpaces: !indent.includes('\t'), tabSize: indent.length, eol },
      }));
    }
    parsed = parseConfig(format, text);
  }
  for (const edit of edits) {
    if (fingerprint(lookup(parsed, edit.path)) !== fingerprint(edit.value)) {
      throw new Error('Unexpected field after patch');
    }
  }
  return bom + text;
}

export async function patchAsync(format: FileFormat, input: string, edits: FieldEdit[]): Promise<string> {
  if (format !== 'yaml') return patch(format, input, edits);
  const { parseYamlConfig, patchYamlConfig } = await import('./yaml-patch.ts');
  const bom = input.startsWith('\uFEFF') ? '\uFEFF' : '';
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  let text = input.slice(bom.length);
  let parsed = text.trim() ? parseYamlConfig(text) : {};
  for (const edit of edits) {
    if (!edit.path.length || edit.path.some(k => k === '__proto__' || k === 'constructor' || k === 'prototype')) {
      throw new Error('Invalid field path');
    }
    if (fingerprint(lookup(parsed, edit.path)) === fingerprint(edit.value)) continue;
    text = patchYamlConfig(text, edit, eol);
    parsed = text.trim() ? parseYamlConfig(text) : {};
  }
  for (const edit of edits) {
    if (fingerprint(lookup(parsed, edit.path)) !== fingerprint(edit.value)) {
      throw new Error('Unexpected field after patch');
    }
  }
  return bom + text;
}
