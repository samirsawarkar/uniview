import type { FileSource } from "../../core/types";

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface SubtitleTrack {
  id: string;
  label: string;
  language?: string;
  kind: "sidecar" | "embedded" | "picked";
}

export interface Chapter {
  start: number;
  end: number;
  title: string;
}

export interface StreamInfo {
  url: string;
  startOffset: number;
  duration: number;
  mode: "remux" | "transcode";
}

export interface MediaInfo {
  duration?: number;
  chapters: Chapter[];
  audioTracks: { id: number; label: string }[];
  stats: Record<string, string>;
  cover?: string;
  planMode?: "direct" | "remux" | "transcode" | "unsupported";
}

export interface MediaServices {
  info(source: FileSource): Promise<MediaInfo | null>;
  subtitles(source: FileSource): Promise<SubtitleTrack[]>;
  loadSubtitle(source: FileSource, id: string): Promise<Cue[]>;
  pickSubtitle(): Promise<{ label: string; cues: Cue[] } | null>;
  playlist(source: FileSource): Promise<FileSource[]>;
  resume: {
    get(key: string): number | null;
    set(key: string, time: number, duration: number): void;
    clear(key: string): void;
  };
  /** FFmpeg fallback: a stream starting at `start` seconds; null where unavailable (web, phone). */
  stream?(source: FileSource, opts: { start: number; audioTrack?: number }): Promise<StreamInfo | null>;
  reveal?(source: FileSource): void;
}

const memoryResume = new Map<string, number>();

export const noServices: MediaServices = {
  info: async () => null,
  subtitles: async () => [],
  loadSubtitle: async () => [],
  pickSubtitle: async () => null,
  playlist: async (source) => [source],
  resume: {
    get: (key) => memoryResume.get(key) ?? null,
    set: (key, time) => {
      memoryResume.set(key, time);
    },
    clear: (key) => {
      memoryResume.delete(key);
    },
  },
};

export function resumeKey(source: FileSource): string {
  return `${source.path ?? source.name}|${source.size}`;
}
