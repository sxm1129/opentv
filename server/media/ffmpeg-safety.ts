import { open } from 'node:fs/promises';

export type FfmpegInputKind = 'video' | 'image' | 'audio' | 'media';

/** Single-file demuxer whitelists excluding concat, hls, dash, http, pipe, and image2 globbing. */
export const FFMPEG_FORMAT_WHITELISTS = {
  video: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,flv',
  audio: 'wav,mp3,ogg,flac,aac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
  image: 'png_pipe,jpeg_pipe,bmp_pipe,gif,webp_pipe',
  media: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,flv,wav,mp3,ogg,flac,aac,png_pipe,jpeg_pipe,bmp_pipe,gif,webp_pipe',
} as const satisfies Record<FfmpegInputKind, string>;

// Reject playlists, concat scripts and network protocols before any untrusted
// file is passed to a decoder. FFprobe sniffs contents independently of the suffix.
export const remakeFormats = {
  image: 'png_pipe,jpeg_pipe,webp_pipe',
  video: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
  audio: 'mp3,wav,ogg,aac,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
};

export function ffmpegSafeInputArgs(kind: FfmpegInputKind, overrideFormats?: string): string[] {
  return ['-protocol_whitelist', 'file', '-format_whitelist', overrideFormats ?? FFMPEG_FORMAT_WHITELISTS[kind]];
}

// Pin known stills to single-file demuxers. Auto-probing can choose image2
// (and interpret literal %d filenames as sequences), even for ordinary JPEGs.
export async function stillImageDemuxer(file: string) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    await handle.read(header, 0, header.length, 0);
    if (header.readUIntBE(0, 3) === 0xffd8ff) return 'jpeg_pipe';
    if (header.readUInt32BE() === 0x89504e47) return 'png_pipe';
    if (header.toString('latin1', 0, 2) === 'BM') return 'bmp_pipe';
    if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8) === 'WEBP') return 'webp_pipe';
  } finally {
    await handle.close();
  }
}
