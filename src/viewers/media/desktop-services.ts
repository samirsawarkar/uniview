import type { FileSource, MediaBridgeInfo, MediaBridgeSubtitleTrack, ShellBridge } from "../../core/types";
import { createResumeStore, type ResumeStore } from "../../core/media-resume";
import { parseSubtitles } from "../../core/subtitles";
import { noServices, type Cue, type MediaInfo, type MediaServices, type SubtitleTrack } from "./services";

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function defaultIsTypeSupported(mime: string): boolean {
  return typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function"
    ? MediaSource.isTypeSupported(mime)
    : false;
}

/** Detect browser/MSE codec support for FFmpeg playback planning. */
export function detectPlaybackCaps(
  isTypeSupported: (mime: string) => boolean = defaultIsTypeSupported,
): Record<string, boolean> {
  const h264 = isTypeSupported('video/mp4; codecs="avc1.42E01E"');
  const hevc =
    isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
    isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"');
  const vp9 =
    isTypeSupported('video/webm; codecs="vp9"') ||
    isTypeSupported('video/mp4; codecs="vp09.00.10.08"');
  const av1 =
    isTypeSupported('video/mp4; codecs="av01.0.04M.08"') ||
    isTypeSupported('video/webm; codecs="av01.0.04M.08"');
  const vp8 = isTypeSupported('video/webm; codecs="vp8"');
  const aac = isTypeSupported('audio/mp4; codecs="mp4a.40.2"');
  const opus = isTypeSupported('audio/webm; codecs="opus"');
  const mp3 = isTypeSupported("audio/mpeg") || isTypeSupported('audio/mp4; codecs="mp3"');
  const flac = isTypeSupported('audio/mp4; codecs="flac"') || isTypeSupported("audio/flac");
  const vorbis = isTypeSupported('audio/webm; codecs="vorbis"');
  return {
    h264,
    hevc,
    vp9,
    av1,
    vp8,
    aac,
    opus,
    mp3,
    flac,
    vorbis,
    mp4: h264 || aac,
    webm: vp9 || opus,
  };
}

/**
 * Build MediaServices from the active ShellBridge: full FFmpeg/sidecar/playlist services on desktop,
 * or noServices + persistent resume store on web/phone.
 */
export function createMediaServices(
  bridge: ShellBridge,
  opts: {
    storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
    isTypeSupported?: (mime: string) => boolean;
  } = {},
): MediaServices {
  const storage = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : memoryStorage());
  const resume: ResumeStore = createResumeStore(storage);
  const reveal = bridge.revealInFolder ? (source: FileSource) => bridge.revealInFolder?.(source) : undefined;

  const media = bridge.media;
  if (!media) {
    return { ...noServices, resume, reveal };
  }

  const sidecarsBySource = new WeakMap<FileSource, Map<string, MediaBridgeSubtitleTrack>>();
  const infoBySource = new WeakMap<FileSource, Promise<MediaBridgeInfo | null>>();
  let cachedCaps: Record<string, boolean> | null = null;
  const getCaps = () => (cachedCaps ??= detectPlaybackCaps(opts.isTypeSupported));

  const getBridgeInfo = (source: FileSource): Promise<MediaBridgeInfo | null> => {
    if (source.remote) return Promise.resolve(null);
    let p = infoBySource.get(source);
    if (!p) {
      p = media.info(source, getCaps()).catch(() => null);
      infoBySource.set(source, p);
    }
    return p;
  };

  return {
    info: async (source): Promise<MediaInfo | null> => {
      const res = await getBridgeInfo(source);
      if (!res) return null;
      return {
        duration: res.duration,
        chapters: res.chapters ?? [],
        audioTracks: res.audioTracks ?? [],
        stats: res.stats ?? {},
        cover: res.cover,
      };
    },

    subtitles: async (source): Promise<SubtitleTrack[]> => {
      if (source.remote) return [];
      const list = await media.subtitles(source).catch(() => []);
      const map = new Map<string, MediaBridgeSubtitleTrack>();
      for (const item of list) {
        if (item.kind === "sidecar") map.set(item.id, item);
      }
      sidecarsBySource.set(source, map);
      return list.map((t) => ({
        id: t.id,
        label: t.label,
        language: t.language,
        kind: t.kind,
      }));
    },

    loadSubtitle: async (source, id): Promise<Cue[]> => {
      try {
        if (id.startsWith("embedded:")) {
          const index = Number(id.slice("embedded:".length));
          if (!Number.isInteger(index) || index < 0) return [];
          const vtt = await media.loadEmbeddedSubtitle(source, index);
          if (!vtt) return [];
          return parseSubtitles(new TextEncoder().encode(vtt).buffer as ArrayBuffer, "embedded.vtt");
        }
        const track = sidecarsBySource.get(source)?.get(id);
        if (!track) return [];
        const bytes = await media.loadSubtitleBytes(track);
        return parseSubtitles(bytes, track.name ?? track.label);
      } catch {
        return [];
      }
    },

    pickSubtitle: async () => {
      try {
        const picked = await media.pickSubtitle();
        if (!picked) return null;
        const bytes = new TextEncoder().encode(picked.text).buffer as ArrayBuffer;
        return { label: picked.label, cues: parseSubtitles(bytes, picked.label) };
      } catch {
        return null;
      }
    },

    playlist: async (source) => {
      if (source.remote) return [source];
      const siblings = await media.siblings(source).catch(() => []);
      return siblings.length > 0 ? siblings : [source];
    },

    resume,

    stream: async (source, { start, audioTrack }) => {
      if (source.remote) return null;
      return media.stream(source, { start, audioIndex: audioTrack, caps: getCaps() }).catch(() => null);
    },

    reveal,
    needsStream: async (source: FileSource): Promise<boolean> => {
      const res = await getBridgeInfo(source);
      return Boolean(res?.planMode && res.planMode !== "direct");
    },
  } as MediaServices & { needsStream?: (source: FileSource) => Promise<boolean> };
}
