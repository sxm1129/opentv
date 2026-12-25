import { isScalar, parseDocument, type Document } from 'yaml';
import type { FieldEdit } from '../types.ts';

function parseYamlDocument(text: string): Document {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error('Invalid YAML');
  return doc;
}

export function parseYamlConfig(text: string): unknown {
  return parseYamlDocument(text).toJS();
}

export function patchYamlConfig(text: string, edit: FieldEdit, eol: string): string {
  const { path, value } = edit;
  const doc = parseYamlDocument(text);
  if (value === undefined) doc.deleteIn(path);
  else {
    // A bare section or document marker can parse as a null scalar
    // carrying comments. Keep them when materializing the mapping.
    for (let i = 0; i < path.length; i++) {
      const parent = path.slice(0, i);
      const node = i === 0 ? doc.contents : doc.getIn(parent, true);
      if (!isScalar(node) || node.value !== null) continue;
      const map = doc.createNode({});
      map.anchor = node.anchor;
      map.comment = node.comment;
      map.commentBefore = node.commentBefore;
      if (i === 0) doc.contents = map;
      else doc.setIn(parent, map);
    }
    doc.setIn(path, value);
  }
  return doc.toString({ lineWidth: 0 }).replace(/\r?\n/g, eol);
}
