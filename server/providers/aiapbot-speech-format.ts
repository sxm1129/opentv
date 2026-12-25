import { readFile, writeFile } from 'node:fs/promises';

function isWav(buffer: Buffer) {
  return buffer.length >= 12
    && buffer.toString('latin1', 0, 4) === 'RIFF'
    && buffer.toString('latin1', 8, 12) === 'WAVE';
}

function isMp3(buffer: Buffer) {
  if (buffer.length >= 3 && buffer.toString('latin1', 0, 3) === 'ID3') return true;
  return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0;
}

const STREAMING_WAV_SIZE = 0x7fff0000;

export function isStreamingWav(buffer: Buffer): boolean {
  if (!isWav(buffer) || buffer.length < 44) return false;
  if (buffer.readUInt32LE(4) >= STREAMING_WAV_SIZE) return true;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32LE(offset + 4);
    const remaining = buffer.length - offset - 8;
    if (size > remaining && size >= STREAMING_WAV_SIZE) return true;
    const advance = 8 + size + (size % 2);
    if (advance < 8 || offset + advance > buffer.length) break;
    offset += advance;
  }
  return false;
}

function repairWavSizes(buffer: Buffer): Buffer {
  const repaired = Buffer.from(buffer);
  const riffSize = repaired.length - 8;
  if (repaired.readUInt32LE(4) !== riffSize) repaired.writeUInt32LE(riffSize, 4);
  let offset = 12;
  while (offset + 8 <= repaired.length) {
    const size = repaired.readUInt32LE(offset + 4);
    const remaining = repaired.length - offset - 8;
    if (size > remaining) repaired.writeUInt32LE(remaining, offset + 4);
    const nextSize = repaired.readUInt32LE(offset + 4);
    const advance = 8 + nextSize + (nextSize % 2);
    if (advance < 8) break;
    offset += advance;
  }
  return repaired;
}

/** CosyVoice currently returns WAV even when the request asks for mp3. */
export function normalizeAiapbotSpeechOutput(
  buffer: Buffer,
  headerMime?: string,
): { buffer: Buffer; mimeType: string } {
  if (isWav(buffer)) {
    return { buffer: repairWavSizes(buffer), mimeType: 'audio/wav' };
  }
  if (isMp3(buffer)) return { buffer, mimeType: 'audio/mpeg' };
  const mimeType = headerMime && headerMime !== 'application/octet-stream' ? headerMime : 'audio/mpeg';
  return { buffer, mimeType };
}

export function repairStreamingWavBuffer(buffer: Buffer): Buffer {
  return isStreamingWav(buffer) ? repairWavSizes(buffer) : buffer;
}

export async function repairStreamingWavFile(absPath: string): Promise<void> {
  try {
    const bytes = await readFile(absPath);
    if (!isStreamingWav(bytes)) return;
    await writeFile(absPath, repairWavSizes(bytes));
  } catch {
    // fail-open: keep the original file if the streaming WAV header cannot be rewritten.
  }
}
