import type { execFile, spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface VideoStreamInfo {
  index: number;
  codec: string;
  width: number;
  height: number;
  fps: number;
  profile: string;
  pixFmt: string;
}

export interface AudioStreamInfo {
  index: number;
  codec: string;
  channels: number;
  language?: string;
  title?: string;
  default: boolean;
}

export interface SubtitleStreamInfo {
  index: number;
  codec: string;
  language?: string;
  title?: string;
  forced: boolean;
  default: boolean;
  bitmap: boolean;
}

export interface ChapterInfo {
  start: number;
  end: number;
  title: string;
}

export interface ProbeTags {
  title?: string;
  artist?: string;
  album?: string;
}

export interface Probe {
  duration: number;
  formatName: string;
  video: VideoStreamInfo[];
  audio: AudioStreamInfo[];
  subtitles: SubtitleStreamInfo[];
  chapters: ChapterInfo[];
  tags: ProbeTags;
  hasCover: boolean;
}

export interface PlaybackCaps {
  h264?: boolean;
  hevc?: boolean;
  vp9?: boolean;
  av1?: boolean;
  vp8?: boolean;
  aac?: boolean;
  opus?: boolean;
  mp3?: boolean;
  flac?: boolean;
  vorbis?: boolean;
  mp4?: boolean;
  webm?: boolean;
  encoders?: string[];
}

export type Plan =
  | {
      mode: "direct" | "remux" | "transcode";
      container: "mp4" | "webm";
      video: "copy" | string | null;
      audio: "copy" | "aac" | "opus" | null;
    }
  | {
      mode: "unsupported";
      reason: string;
    };

export interface PlanOptions {
  encoders?: string[];
  platform?: string;
}

export interface StreamOptions {
  start?: number;
  audioIndex?: number;
  plan: Plan;
  audioChannels?: number;
}

export interface StreamHandle {
  stream: Readable;
  contentType: string;
  kill(): void;
}

export interface SubtitleOptions {
  codec?: string;
  bitmap?: boolean;
}

export interface FfmpegMediaOptions {
  ffmpegPath: string;
  ffprobePath: string;
  spawn?: typeof spawn;
  execFile?: typeof execFile;
  platform?: string;
  maxProcesses?: number;
}

export interface FfmpegMedia {
  probe(path: string): Promise<Probe | { error: string }>;
  planPlayback(probe: Probe, caps: PlaybackCaps, options?: PlanOptions): Plan;
  stream(path: string, options: StreamOptions): StreamHandle;
  extractSubtitle(
    path: string,
    streamIndex: number,
    options?: SubtitleOptions
  ): Promise<{ vtt: string } | { error: string }>;
  cover(path: string): Promise<{ dataUrl: string } | { error: string }>;
  encoders(): Promise<string[]>;
  killAll(): void;
}

export function planPlayback(probe: Probe, caps: PlaybackCaps, options?: PlanOptions): Plan;
export function createFfmpegMedia(options?: FfmpegMediaOptions): FfmpegMedia;
