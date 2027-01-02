// Keep the studio's input limits aligned with the /adapt/analyze request schema.
export const storyLimits = { min: 20, max: 15_000 };

export function extractFirstUrl(raw: string): string | null {
  const match = raw.match(/https?:\/\/[^\s"'<>，。；！）】]+/i);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    return url.href.length <= 8000 ? url.href : null;
  } catch { // fail-open: invalid URL candidate is ignored
    return null;
  }
}

export function validateVideo(file: { name: string; size: number }) {
  if (!/\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name)) return 'invalidFile';
  if (!file.size) return 'emptyFile';
  if (file.size > 500 * 1024 * 1024) return 'tooLarge';
  return null;
}
