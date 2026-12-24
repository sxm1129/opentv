import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';

// Protect web links before scanning prose. Tool summaries can be truncated
// stringified JSON, so parsing nested strings alone would miss paths.
const webLink = /(https?:\/\/[^\s"'<>，。；（）]+|\/api\/[^\s"'<>，。；（）]+)/gi;
// In prose, limit Unix paths to system roots and require a host and share
// for UNC paths. Keep spaces within directory names such as "Alice SSD".
const unixRoot = /\/(?:Users|home|Volumes|private|var|tmp|opt|etc|mnt|media|root|srv|Applications|Library|System|usr)\//;
const windowsRoot = /(?:[a-z]:[\\/]+|\\{2,4}[\w.-]+\\+(?=[^\s\\]))/;
const pathWord = /[^\s\\/"'<>()[\]{},，。；：（）【】「」、]+/.source;
const pathTail = String.raw`(?:${pathWord}(?: +${pathWord})*[\\/]+)*(?:${pathWord})?`;
const localPath = new RegExp(
  String.raw`(?<![a-z0-9_/\\])(?:file:///?|${unixRoot.source}|${windowsRoot.source})${pathTail}`,
  'giu',
);

export async function createLocalPathRedactor(projectRoot: string) {
  const aliases = new Set<string>();
  for (const dir of [projectRoot, os.homedir()]) {
    for (const root of [dir, await realpath(dir).catch(() => dir)]) {
      if (root === path.parse(root).root) continue;
      aliases.add(root);
      aliases.add(root.replaceAll('\\', '/'));
      aliases.add(JSON.stringify(root).slice(1, -1));
    }
  }
  const roots = [...aliases].map((root) =>
    new RegExp(root.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), process.platform === 'win32' ? 'gi' : 'g'),
  );

  return (field: string, isPathField = false) => {
    if (isPathField && !field.startsWith(`${standaloneApiPrefix}/`) &&
        (path.win32.isAbsolute(field) || /^file:\/\//i.test(field))) {
      return '[local]';
    }
    return field.split(webLink).map((part, index) => {
      if (index % 2) return part;
      part = part.replace(localPath, '[local]');
      for (const root of roots) part = part.replace(root, '[local]');
      return part;
    }).join('');
  };
}
