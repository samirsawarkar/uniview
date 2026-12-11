export const VIDEO_EXTS: readonly string[];
export const AUDIO_EXTS: readonly string[];
export const SUBTITLE_EXTS: readonly string[];
/** Image extensions the playlist lists: detect.ts's image family minus tif/tiff/heic. */
export const IMAGE_EXTS: readonly string[];

export interface MediaSibling {
  path: string;
  name: string;
  size: number;
}

export interface SubtitleSidecar {
  path: string;
  label: string;
  language?: string;
  forced: boolean;
}

/** The subset of node:fs/promises that media-files uses. */
export interface MediaFsLike {
  readdir(
    dir: string,
    options: { withFileTypes: true },
  ): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>>;
  stat(file: string): Promise<{ size: number }>;
}

/** The subset of node:path that media-files uses. */
export interface MediaPathLike {
  join(...parts: string[]): string;
  dirname(p: string): string;
  basename(p: string, ext?: string): string;
  extname(p: string): string;
}

export interface MediaFiles {
  /** Regular video/audio files in the same folder, natural order, at most 2,000 around the file. */
  siblings(filePath: string): Promise<MediaSibling[]>;
  /** Subtitle files next to the video and in Subs/Subtitles/Sub folders. Never throws. */
  sidecarSubtitles(videoPath: string): Promise<SubtitleSidecar[]>;
}

export function createMediaFiles(options?: {
  fs?: MediaFsLike;
  path?: MediaPathLike;
}): MediaFiles;
