import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateAiapbotSpeech } from '../server/providers/aiapbot.ts';
import { normalizeAiapbotSpeechOutput, repairStreamingWavFile } from '../server/providers/aiapbot-speech-format.ts';
import { validateMediaFile } from '../server/media/validate-media.ts';
import { VALID_WAV_BUFFER } from './fixtures/media.ts';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function streamingWav(): Buffer {
  const buffer = Buffer.alloc(44);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(0x7fffffbf, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(24000, 24);
  buffer.writeUInt32LE(48000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(0x7fffff9b, 40);
  return buffer;
}

test('Aiapbot speech keeps WAV bytes and repairs an oversized RIFF length', async () => {
  const wav = streamingWav();
  const normalized = normalizeAiapbotSpeechOutput(wav, 'audio/mpeg');
  assert.equal(normalized.mimeType, 'audio/wav');
  assert.equal(normalized.buffer.readUInt32LE(4), normalized.buffer.length - 8);
  assert.equal(normalized.buffer.readUInt32LE(40), normalized.buffer.length - 44);
  const speech = await generateAiapbotSpeech({
    model: 'lf/cosyvoice-v3.5-flash', apiKey: 'test-aiapbot-speech-key', prompt: 'hello',
  }, {
    request: async () => new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/mpeg' } }),
  });
  assert.equal(speech.mimeType, 'audio/wav');
  assert.equal(speech.buffer.toString('latin1', 0, 4), 'RIFF');
  assert.equal(speech.buffer.readUInt32LE(4), speech.buffer.length - 8);
});

test('legacy Aiapbot speech saved as streaming WAV under .mp3 is repaired before validation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-legacy-speech-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'voice.mp3');
  const streaming = Buffer.from(VALID_WAV_BUFFER);
  streaming.writeUInt32LE(0x7fffffbf, 4);
  streaming.writeUInt32LE(0x7fffff9b, 40);
  await writeFile(file, streaming);
  assert.equal((await validateMediaFile(file, 'audio')).ok, true);
  const repaired = await readFile(file);
  assert.equal(repaired.readUInt32LE(4), repaired.length - 8);
  assert.equal(repaired.readUInt32LE(40), repaired.length - 44);
  await repairStreamingWavFile(file);
});
