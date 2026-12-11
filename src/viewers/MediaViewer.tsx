import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileSource } from "../core/types";
import { getBridge } from "../shells";
import { parseSubtitles } from "../core/subtitles";
import { Loading, useLoad, useReady } from "./common";
import type { ViewerProps } from "./types";
import {
  CAPTION_SIZES,
  OPACITY_PRESETS,
  SPEED_PRESETS,
  isEditableTarget,
  keyToAction,
  type PlayerAction,
} from "./media/shortcuts";
import {
  noServices,
  resumeKey,
  type Cue,
  type MediaInfo,
  type MediaServices,
  type StreamInfo,
  type SubtitleTrack,
} from "./media/services";
import { readAudioTags } from "./media/extras/audio-tags";
import { formatSubtitleDelay, stepSubtitleDelay } from "./media/extras/subtitle-delay";
import { nextRepeatMode, parseRepeatMode, stepIndex, type RepeatMode } from "./media/extras/playlist";
import "./media/player.css";

export function mediaErrorText(code: number): { message: string; decoderNote: boolean } {
  if (code === 1) {
    return { message: "Playback was stopped.", decoderNote: false };
  }
  if (code === 2) {
    return {
      message: "Reading the file failed. If it is on another computer, it may no longer be shared or the computer may be off.",
      decoderNote: false,
    };
  }
  if (code === 3) {
    return {
      message: "This file is damaged or uses an encoding this device cannot decode.",
      decoderNote: true,
    };
  }
  return {
    message: "This device has no decoder for this format or codec.",
    decoderNote: code === 4,
  };
}

interface CaptionStyle {
  sizeIdx: number;
  textColor: string;
  bgOpacityIdx: number;
  textOpacityIdx: number;
  windowOpacityIdx: number;
}

const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  sizeIdx: 2,
  textColor: "#ffffff",
  bgOpacityIdx: 3,
  textOpacityIdx: 4,
  windowOpacityIdx: 0,
};

const STORAGE_PREFIX = "uniview.player.";

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(STORAGE_PREFIX + key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(STORAGE_PREFIX + key);
  } catch {
    return null;
  }
}

function readNum(key: string, fallback: number): number {
  try {
    const v = localStorage.getItem(STORAGE_PREFIX + key);
    if (v === null) return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

function readCaptionStyle(): CaptionStyle {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + "captionStyle");
    if (!raw) return DEFAULT_CAPTION_STYLE;
    return { ...DEFAULT_CAPTION_STYLE, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_CAPTION_STYLE;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, value);
  } catch {
    // ignore storage quota / private mode errors
  }
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

type MenuPanel = "closed" | "main" | "speed" | "subtitles" | "subtitleStyle" | "audio" | "chapters";

const SUBTITLE_FILE_RE = /\.(?:srt|vtt|ass|ssa|webvtt)$/i;
// Same ceiling as core/subtitles.ts; checked here so an oversized drop is refused before it is read.
const MAX_SUBTITLE_BYTES = 20 * 1024 * 1024;

/** The first dropped file that looks like a subtitle; anything else is left to the app's own drop handler. */
function findSubtitleFile(files: FileList | File[] | null | undefined): File | null {
  for (const file of Array.from(files ?? [])) {
    if (SUBTITLE_FILE_RE.test(file.name)) return file;
  }
  return null;
}

export interface MediaViewerProps extends ViewerProps {
  services?: MediaServices;
}

export default function MediaViewer({
  source,
  detection,
  onReady,
  onOpen,
  active = true,
  appFullScreen = false,
  onToggleAppFullScreen,
  services = noServices,
}: MediaViewerProps) {
  const directUrl = useLoad(() => source.url(), [source]);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useRef<HTMLDivElement | null>(null);

  const [ready, setReady] = useState(false);
  const [errorState, setErrorState] = useState<{ source: FileSource; error: { message: string; decoderNote: boolean } } | null>(null);
  const [streamState, setStreamState] = useState<{ source: FileSource; stream: StreamInfo } | null>(null);
  const [paused, setPaused] = useState(true);
  const [buffering, setBuffering] = useState(false);
  const [rawTime, setRawTime] = useState(0);
  const [rawDuration, setRawDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);

  const [volume, setVolume] = useState(() => clamp(readNum("volume", 1), 0, 1));
  const [muted, setMuted] = useState(() => readBool("muted", false));
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(false);
  const [showRemaining, setShowRemaining] = useState(false);
  const [autoplay, setAutoplay] = useState(() => readBool("autoplay", false));

  const [captionsOn, setCaptionsOn] = useState(() => readBool("captions", false));
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(readCaptionStyle);
  const [subTracks, setSubTracks] = useState<SubtitleTrack[]>([]);
  const [activeSubId, setActiveSubId] = useState<string | null>(null);
  const [cues, setCues] = useState<Cue[]>([]);
  // Cues parsed from dropped/picked files have no bytes behind their id in services, so keep them here.
  const [localCues, setLocalCues] = useState<Map<string, Cue[]>>(() => new Map());

  const [infoState, setInfoState] = useState<{ source: FileSource; info: MediaInfo | null } | null>(null);
  const [playlist, setPlaylist] = useState<FileSource[]>([]);
  const [activeAudioTrack, setActiveAudioTrack] = useState<number | undefined>(undefined);

  const info = infoState?.source === source ? infoState.info : null;
  const infoResolved = infoState?.source === source;
  const streamInfo = streamState?.source === source ? streamState.stream : null;
  const errorInfo = errorState?.source === source ? errorState.error : null;

  const setStreamInfo = useCallback(
    (s: StreamInfo | null) => {
      // A new stream carries its own start offset, so the element clock restarts at zero.
      // Without this the position doubles after an audio-track switch or a far seek.
      if (s) setRawTime(0);
      setStreamState(s ? { source, stream: s } : null);
    },
    [source],
  );
  const setErrorInfo = useCallback(
    (err: { message: string; decoderNote: boolean } | null) => setErrorState(err ? { source, error: err } : null),
    [source],
  );

  const [controlsVisible, setControlsVisible] = useState(true);
  const [menuPanel, setMenuPanel] = useState<MenuPanel>("closed");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [playerFullScreen, setPlayerFullScreen] = useState(false);

  const [subtitleDelay, setSubtitleDelay] = useState(0);
  const [showPlaylist, setShowPlaylist] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>(() => parseRepeatMode(readRaw("repeat")));
  const [shuffle, setShuffle] = useState(() => readBool("shuffle", false));
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);

  const [bubble, setBubble] = useState<string | null>(null);
  const [centerFlash, setCenterFlash] = useState<"▶" | "❚❚" | null>(null);
  const [hold2x, setHold2x] = useState(false);
  const [touchRipple, setTouchRipple] = useState<{ side: "left" | "right"; seconds: number } | null>(null);
  const [resumeToast, setResumeToast] = useState<number | null>(null);
  const [ended, setEnded] = useState(false);
  const [upNextCountdown, setUpNextCountdown] = useState<number | null>(null);

  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const [scrubFrac, setScrubFrac] = useState<number | null>(null);

  const idleTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const preHoldSpeedRef = useRef<number>(1);
  const lastTapRef = useRef<{ time: number; side: "left" | "right"; count: number } | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const resumeCheckedRef = useRef(false);
  const pendingSwitchRef = useRef<{ time: number; wasPlaying: boolean } | null>(null);
  // True when this player asked for app full screen, so leaving the player also restores the window.
  const enteredAppFullScreenRef = useRef(false);
  const sawAppFullScreenRef = useRef(false);

  const isVideo = detection.kind === "video";
  const rKey = useMemo(() => resumeKey(source), [source]);

  const totalDuration = streamInfo ? streamInfo.duration : rawDuration;
  const displayTime = streamInfo ? streamInfo.startOffset + rawTime : rawTime;
  const effectiveSrc = streamInfo ? streamInfo.url : directUrl ?? "";

  useReady(ready || !!errorInfo, onReady);

  const flashBubble = useCallback((text: string) => {
    setBubble(text);
    if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current);
    bubbleTimerRef.current = window.setTimeout(() => setBubble(null), 1200);
  }, []);

  const flashCenter = useCallback((icon: "▶" | "❚❚") => {
    setCenterFlash(icon);
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setCenterFlash(null), 500);
  }, []);

  const loadDroppedSubtitle = useCallback(async (file: File) => {
    if (file.size > MAX_SUBTITLE_BYTES) {
      flashBubble("This subtitle file is larger than 20 MB, the most UniView reads at once.");
      return;
    }
    try {
      const loaded = parseSubtitles(await file.arrayBuffer(), file.name);
      const id = `dropped:${file.name}:${Date.now()}`;
      setSubTracks((prev) => [...prev, { id, label: file.name, kind: "picked" }]);
      setLocalCues((prev) => new Map(prev).set(id, loaded));
      setActiveSubId(id);
      setCues(loaded);
      setCaptionsOn(true);
      writeStorage("captions", "true");
      setSubtitleDelay(0);
      flashBubble(`Subtitle loaded: ${file.name}`);
    } catch (err) {
      flashBubble(err instanceof Error ? err.message : "This subtitle file could not be read.");
    }
  }, [flashBubble]);

  const resetIdleTimer = useCallback(() => {
    setControlsVisible(true);
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    if (isVideo && !paused && menuPanel === "closed" && !contextMenu) {
      idleTimerRef.current = window.setTimeout(() => setControlsVisible(false), 3000);
    }
  }, [isVideo, paused, menuPanel, contextMenu]);

  useEffect(() => {
    resetIdleTimer();
    return () => {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
  }, [resetIdleTimer]);

  // Load metadata services (info, subtitles, playlist)
  useEffect(() => {
    let cancelled = false;
    resumeCheckedRef.current = false;
    // A pending audio-track switch belongs to the previous file; never carry its position over.
    pendingSwitchRef.current = null;
    setReady(false);
    setRawTime(0);
    setRawDuration(0);
    setBufferedEnd(0);
    setActiveAudioTrack(undefined);
    setEnded(false);
    setUpNextCountdown(null);
    setSubtitleDelay(0);
    setVideoSize(null);
    setLocalCues(new Map());

    services
      .info(source)
      .then(async (res) => {
        if (cancelled) return;
        setInfoState({ source, info: res });
        if (res?.planMode && res.planMode !== "direct") {
          if (res.planMode === "unsupported" || !services.stream) {
            if (res.planMode === "unsupported") setErrorState({ source, error: mediaErrorText(4) });
            return;
          }
          const s = await services.stream(source, { start: 0, audioTrack: undefined });
          if (cancelled) return;
          if (s) {
            setStreamState({ source, stream: s });
          } else {
            setErrorState({ source, error: mediaErrorText(4) });
          }
        }
      })
      .catch(() => {
        if (!cancelled) setInfoState({ source, info: null });
      });
    services.subtitles(source).then((tracks) => {
      if (cancelled) return;
      setSubTracks(tracks);
      const first = tracks[0];
      if (first) {
        setActiveSubId(first.id);
        services.loadSubtitle(source, first.id).then((loaded) => {
          if (!cancelled) setCues(loaded);
        });
      }
    });
    services.playlist(source).then((list) => {
      if (!cancelled) setPlaylist(list);
    });

    return () => {
      cancelled = true;
    };
  }, [source, services]);

  // Sync volume, muted, speed, loop to element
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.volume = volume;
    el.muted = muted;
    el.playbackRate = speed;
    el.loop = loop;
  }, [volume, muted, speed, loop, effectiveSrc]);

  const applyVolume = useCallback((next: number) => {
    const clamped = Math.round(clamp(next, 0, 1) * 100) / 100;
    setVolume(clamped);
    writeStorage("volume", String(clamped));
    if (mediaRef.current) mediaRef.current.volume = clamped;
    flashBubble(`${Math.round(clamped * 100)}%`);
  }, [flashBubble]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      writeStorage("muted", String(next));
      if (mediaRef.current) mediaRef.current.muted = next;
      flashBubble(next ? "Muted" : `${Math.round(volume * 100)}%`);
      return next;
    });
  }, [flashBubble, volume]);

  const seekTo = useCallback(async (targetSeconds: number) => {
    const el = mediaRef.current;
    if (!el) return;
    const maxDur = totalDuration > 0 ? totalDuration : el.duration || 0;
    const target = clamp(targetSeconds, 0, maxDur || targetSeconds);

    if (streamInfo && services.stream) {
      const streamEnd = streamInfo.startOffset + bufferedEnd;
      if (target < streamInfo.startOffset || target > streamEnd + 10) {
        const nextStream = await services.stream(source, { start: target, audioTrack: activeAudioTrack });
        if (nextStream) {
          setStreamInfo(nextStream);
          return;
        }
      }
      el.currentTime = Math.max(0, target - streamInfo.startOffset);
      setRawTime(el.currentTime);
      return;
    }

    el.currentTime = target;
    setRawTime(target);
  }, [totalDuration, streamInfo, services, bufferedEnd, source, activeAudioTrack]);

  const togglePlay = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    setEnded(false);
    setUpNextCountdown(null);
    if (el.paused) {
      void el.play();
      flashCenter("▶");
    } else {
      el.pause();
      flashCenter("❚❚");
    }
  }, [flashCenter]);

  const collapsePlayerFullScreen = useCallback(() => {
    setPlayerFullScreen(false);
    if (enteredAppFullScreenRef.current) {
      enteredAppFullScreenRef.current = false;
      onToggleAppFullScreen?.();
    }
  }, [onToggleAppFullScreen]);

  const toggleFullscreen = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    // In Electron the Web Fullscreen API would fight the native window: the player fills the app
    // window instead, and the first press also puts that window into full screen.
    if (getBridge().kind === "electron") {
      if (playerFullScreen) {
        collapsePlayerFullScreen();
        return;
      }
      setPlayerFullScreen(true);
      if (!appFullScreen) {
        enteredAppFullScreenRef.current = true;
        onToggleAppFullScreen?.();
      }
      return;
    }
    if (document.fullscreenElement === el) {
      void document.exitFullscreen?.();
    } else {
      void el.requestFullscreen?.();
    }
  }, [playerFullScreen, appFullScreen, onToggleAppFullScreen, collapsePlayerFullScreen]);

  // Leaving app full screen by any other route (edge button, menu, OS) must drop the player layer too,
  // otherwise it stays fixed over the windowed app. Entering is batched with appFullScreen becoming true.
  useEffect(() => {
    if (appFullScreen) {
      sawAppFullScreenRef.current = true;
      return;
    }
    if (sawAppFullScreenRef.current && enteredAppFullScreenRef.current) {
      enteredAppFullScreenRef.current = false;
      setPlayerFullScreen(false);
    }
  }, [appFullScreen]);

  const currentIndex = useMemo(
    () => playlist.findIndex((p) => (p.path ?? p.name) === (source.path ?? source.name)),
    [playlist, source],
  );
  const nextIndex = useMemo(
    () => stepIndex(currentIndex, playlist.length, 1, { repeat, shuffle }),
    [currentIndex, playlist.length, repeat, shuffle],
  );
  const prevIndex = useMemo(
    () => stepIndex(currentIndex, playlist.length, -1, { repeat, shuffle }),
    [currentIndex, playlist.length, repeat, shuffle],
  );
  const nextItem = nextIndex === null ? null : playlist[nextIndex] ?? null;
  const prevItem = prevIndex === null ? null : playlist[prevIndex] ?? null;

  const openPlaylistItem = useCallback((item: FileSource | null) => {
    if (item) onOpen([item]);
  }, [onOpen]);

  const handleAction = useCallback((action: PlayerAction) => {
    const el = mediaRef.current;
    switch (action.type) {
      case "togglePlay":
        togglePlay();
        break;
      case "seek":
        void seekTo(displayTime + action.delta);
        flashBubble(`${action.delta > 0 ? "+" : ""}${action.delta} seconds`);
        break;
      case "volume":
        applyVolume(volume + action.delta);
        break;
      case "toggleMute":
        toggleMute();
        break;
      case "toggleFullscreen":
        toggleFullscreen();
        break;
      case "toggleCaptions":
        setCaptionsOn((prev) => {
          const next = !prev;
          writeStorage("captions", String(next));
          return next;
        });
        break;
      case "captionSize":
        setCaptionStyle((prev) => {
          const next = {
            ...prev,
            sizeIdx: clamp(prev.sizeIdx + action.delta, 0, CAPTION_SIZES.length - 1),
          };
          writeStorage("captionStyle", JSON.stringify(next));
          return next;
        });
        break;
      case "cycleCaptionBgOpacity":
        setCaptionStyle((prev) => {
          const next = { ...prev, bgOpacityIdx: (prev.bgOpacityIdx + 1) % OPACITY_PRESETS.length };
          writeStorage("captionStyle", JSON.stringify(next));
          return next;
        });
        break;
      case "cycleCaptionTextOpacity":
        setCaptionStyle((prev) => {
          const next = { ...prev, textOpacityIdx: (prev.textOpacityIdx + 1) % OPACITY_PRESETS.length };
          writeStorage("captionStyle", JSON.stringify(next));
          return next;
        });
        break;
      case "cycleCaptionWindowOpacity":
        setCaptionStyle((prev) => {
          const next = { ...prev, windowOpacityIdx: (prev.windowOpacityIdx + 1) % OPACITY_PRESETS.length };
          writeStorage("captionStyle", JSON.stringify(next));
          return next;
        });
        break;
      case "seekPercent":
        if (totalDuration > 0) void seekTo(totalDuration * action.fraction);
        break;
      case "seekStart":
        void seekTo(0);
        break;
      case "seekEnd":
        if (totalDuration > 0) void seekTo(totalDuration);
        break;
      case "frameStep":
        if (el && el.paused) {
          void seekTo(displayTime + action.direction * (1 / 30));
        }
        break;
      case "speedStep": {
        const idx = SPEED_PRESETS.indexOf(speed as (typeof SPEED_PRESETS)[number]);
        const cur = idx >= 0 ? idx : SPEED_PRESETS.indexOf(1);
        const nextIdx = (cur + action.direction + SPEED_PRESETS.length) % SPEED_PRESETS.length;
        const nextSpeed = SPEED_PRESETS[nextIdx] ?? 1;
        setSpeed(nextSpeed);
        if (el) el.playbackRate = nextSpeed;
        flashBubble(`${nextSpeed}×`);
        break;
      }
      case "playlistStep":
        openPlaylistItem((action.direction > 0 ? nextItem : prevItem) ?? null);
        break;
      case "chapterStep": {
        const chapters = info?.chapters ?? [];
        if (chapters.length === 0) break;
        const idx = chapters.findIndex((c) => displayTime >= c.start && displayTime < c.end);
        const targetIdx = clamp((idx >= 0 ? idx : 0) + action.direction, 0, chapters.length - 1);
        const targetChapter = chapters[targetIdx];
        if (targetChapter) void seekTo(targetChapter.start);
        break;
      }
      case "subtitleDelay": {
        const next = stepSubtitleDelay(subtitleDelay, action.delta);
        setSubtitleDelay(next);
        flashBubble(`Subtitle delay: ${formatSubtitleDelay(next)}`);
        break;
      }
      case "toggleStats":
        setShowStats((s) => !s);
        break;
      case "togglePlaylist":
        setShowPlaylist((p) => !p);
        break;
      case "toggleShortcuts":
        setShowShortcuts((s) => !s);
        break;
    }
  }, [
    togglePlay,
    seekTo,
    displayTime,
    flashBubble,
    applyVolume,
    volume,
    toggleMute,
    toggleFullscreen,
    totalDuration,
    speed,
    openPlaylistItem,
    nextItem,
    prevItem,
    info,
    subtitleDelay,
  ]);

  // Global keyboard shortcuts
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Overlays close first; the app's Escape handler also sees data-escape-layer and stays put.
        if (showStats) {
          e.preventDefault();
          setShowStats(false);
          return;
        }
        if (showShortcuts) {
          e.preventDefault();
          setShowShortcuts(false);
          return;
        }
        if (contextMenu) {
          e.preventDefault();
          setContextMenu(null);
          return;
        }
        if (menuPanel !== "closed") {
          e.preventDefault();
          setMenuPanel("closed");
          return;
        }
        if (playerFullScreen) {
          e.preventDefault();
          collapsePlayerFullScreen();
          return;
        }
      }
      if (isEditableTarget(e.target)) return;
      const action = keyToAction(e, { paused: mediaRef.current?.paused ?? paused });
      if (!action) return;
      e.preventDefault();
      resetIdleTimer();
      handleAction(action);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    paused,
    handleAction,
    resetIdleTimer,
    playerFullScreen,
    collapsePlayerFullScreen,
    showStats,
    showShortcuts,
    contextMenu,
    menuPanel,
  ]);

  // Periodic resume save (every 5s while playing) + unmount/source-change save
  const resumeStateRef = useRef({ displayTime, totalDuration, ended });
  resumeStateRef.current = { displayTime, totalDuration, ended };

  useEffect(() => {
    if (paused || ended) return;
    const id = window.setInterval(() => {
      const { displayTime: t, totalDuration: d, ended: isEnded } = resumeStateRef.current;
      if (!isEnded && d > 0 && t > 0) {
        services.resume.set(rKey, t, d);
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [paused, ended, services, rKey]);

  useEffect(() => {
    // React's unmount cleanup does not run when the window is torn down, so a fast close used to lose
    // the position. Save on the page lifecycle events too, where the write still lands.
    const save = () => {
      const { displayTime: t, totalDuration: d, ended: isEnded } = resumeStateRef.current;
      if (d > 0 && t > 0 && !isEnded) {
        services.resume.set(rKey, t, d);
      }
    };
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    return () => {
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
      save();
    };
  }, [services, rKey]);

  // Autoplay-next countdown
  useEffect(() => {
    if (upNextCountdown === null) return;
    if (upNextCountdown <= 0) {
      openPlaylistItem(nextItem ?? null);
      return;
    }
    const id = window.setTimeout(() => setUpNextCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => window.clearTimeout(id);
  }, [upNextCountdown, nextItem, openPlaylistItem]);

  const handleLoadedMetadata = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    if (isVideo && el instanceof HTMLVideoElement && el.videoWidth === 0 && services.stream && !streamInfo) {
      void services.stream(source, { start: 0, audioTrack: activeAudioTrack }).then((s) => {
        if (s) setStreamInfo(s);
      });
      return;
    }
    setReady(true);
    const dur = Number.isFinite(el.duration) ? el.duration : 0;
    setRawDuration(dur);
    if (el instanceof HTMLVideoElement && el.videoWidth > 0) {
      setVideoSize({ width: el.videoWidth, height: el.videoHeight });
    }

    // A source swap (audio-track switch, new stream) ran the load algorithm, which paused the
    // element. Restore the clock and playback the user already had.
    const pending = pendingSwitchRef.current;
    if (pending) {
      pendingSwitchRef.current = null;
      void seekTo(pending.time).then(() => {
        if (pending.wasPlaying) void mediaRef.current?.play();
      });
    }

    if (!resumeCheckedRef.current) {
      resumeCheckedRef.current = true;
      const saved = services.resume.get(rKey);
      const effDur = streamInfo ? streamInfo.duration : dur;
      if (saved !== null && saved >= 10 && effDur > 0 && saved < effDur - Math.max(15, effDur * 0.05)) {
        void seekTo(saved);
        setResumeToast(saved);
        window.setTimeout(() => setResumeToast(null), 5000);
      }
    }
  }, [isVideo, services, streamInfo, source, activeAudioTrack, rKey, seekTo]);

  const handleError = useCallback(async (e: React.SyntheticEvent<HTMLMediaElement>) => {
    const code = e.currentTarget.error?.code ?? 4;
    if ((code === 3 || code === 4) && services.stream && !streamInfo) {
      const s = await services.stream(source, { start: 0, audioTrack: activeAudioTrack });
      if (s) {
        setStreamInfo(s);
        return;
      }
    }
    setErrorInfo(mediaErrorText(code));
  }, [services, streamInfo, source, activeAudioTrack, setStreamInfo, setErrorInfo]);

  const activeCue = useMemo(() => {
    if (!captionsOn) return null;
    // Delay shifts the cue timeline, not the cue data, so changing it never re-parses anything.
    const cueTime = displayTime - subtitleDelay;
    return cues.find((c) => cueTime >= c.start && cueTime <= c.end) ?? null;
  }, [captionsOn, cues, displayTime, subtitleDelay]);

  const activeChapter = useMemo(() => {
    const chapters = info?.chapters ?? [];
    return chapters.find((c) => displayTime >= c.start && displayTime < c.end) ?? null;
  }, [info, displayTime]);

  const audioTags = useMemo(() => readAudioTags(info?.stats), [info]);

  const statsRows: [string, string][] = (() => {
    const fixed: [string, string][] = [
      ["Playback mode", streamInfo ? `${streamInfo.mode} stream` : "direct"],
      ["Path", source.path ?? source.name],
      ["Position", `${formatTime(displayTime)} / ${formatTime(totalDuration)}`],
      ["Buffered", formatTime(bufferedEnd)],
      ...(videoSize ? ([["Resolution", `${videoSize.width}×${videoSize.height}`]] as [string, string][]) : []),
      ["Speed", `${speed}×`],
      ["Volume", muted ? "Muted" : `${Math.round(volume * 100)}%`],
      ["Subtitle delay", formatSubtitleDelay(subtitleDelay)],
    ];
    // Probe rows come last; a tag that repeats one of our labels would duplicate a React key.
    const taken = new Set(fixed.map(([label]) => label.toLowerCase()));
    const probed = Object.entries(info?.stats ?? {}).filter(([label]) => !taken.has(label.toLowerCase()));
    return [...fixed, ...probed];
  })();

  const needsInitialStream = Boolean(
    info?.planMode && info.planMode !== "direct" && (info.planMode === "unsupported" || services.stream),
  );
  if (!infoResolved || (!streamInfo && !errorInfo && (needsInitialStream || !directUrl))) {
    return <Loading />;
  }

  const playedPct = totalDuration > 0 ? clamp(((scrubFrac ?? (displayTime / totalDuration)) * 100), 0, 100) : 0;
  const bufferedPct = totalDuration > 0 ? clamp((bufferedEnd / totalDuration) * 100, 0, 100) : 0;

  return (
    <div
      ref={stageRef}
      className={`viewer media-viewer ${isVideo ? "is-video" : "is-audio"}${playerFullScreen ? " is-player-fullscreen" : ""}`}
      data-escape-layer={playerFullScreen ? "" : undefined}
      onMouseMove={resetIdleTimer}
      onClick={() => setContextMenu(null)}
    >
      {errorInfo ? (
        <div className="center-msg" role="alert">
          <strong>Cannot play “{source.name}”</strong>
          <span>{errorInfo.message}</span>
          {errorInfo.decoderNote && (
            <span className="muted small">
              {detection.label}. UniView uses this device&apos;s own media decoders and bundles none, so playback depends on the formats this system supports.
            </span>
          )}
          {services.reveal && (
            <button
              type="button"
              className="ytp-secondary-btn"
              onClick={() => services.reveal?.(source)}
            >
              Open the folder
            </button>
          )}
        </div>
      ) : (
        <div
          className={`ytp-stage ${!controlsVisible ? "is-idle" : ""}`}
          onDragOver={(e) => {
            // Main-process drop handlers open files; subtitles belong to the running video instead.
            if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            const file = findSubtitleFile(e.dataTransfer?.files);
            if (!file) return;
            e.preventDefault();
            e.stopPropagation();
            void loadDroppedSubtitle(file);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          {isVideo ? (
            <video
              ref={(el) => { mediaRef.current = el; }}
              className="ytp-video"
              src={effectiveSrc}
              playsInline
              preload="metadata"
              data-testid="video"
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={(e) => {
                const el = e.currentTarget;
                setRawTime(el.currentTime);
                if (el.buffered.length > 0) {
                  setBufferedEnd(el.buffered.end(el.buffered.length - 1));
                }
              }}
              onPlay={() => { setPaused(false); setEnded(false); }}
              onPause={() => {
                setPaused(true);
                if (totalDuration > 0 && displayTime > 0) {
                  services.resume.set(rKey, displayTime, totalDuration);
                }
              }}
              onWaiting={() => setBuffering(true)}
              onPlaying={() => setBuffering(false)}
              onEnded={() => {
                setPaused(true);
                setEnded(true);
                services.resume.clear(rKey);
                if (repeat === "one") {
                  void seekTo(0).then(() => { void mediaRef.current?.play(); });
                  return;
                }
                if (autoplay && nextItem) setUpNextCountdown(5);
              }}
              onError={handleError}
              onClick={(e) => {
                if (lastPointerTypeRef.current === "touch") return;
                if (e.detail === 1) togglePlay();
              }}
              onDoubleClick={() => {
                if (lastPointerTypeRef.current === "touch") return;
                toggleFullscreen();
              }}
              onPointerDown={(e) => {
                lastPointerTypeRef.current = e.pointerType;
                if (paused) return;
                preHoldSpeedRef.current = speed;
                holdTimerRef.current = window.setTimeout(() => {
                  setHold2x(true);
                  setSpeed(2);
                }, 500);
              }}
              onPointerUp={() => {
                if (holdTimerRef.current) window.clearTimeout(holdTimerRef.current);
                if (hold2x) {
                  setHold2x(false);
                  setSpeed(preHoldSpeedRef.current);
                }
              }}
              onTouchEnd={(e) => {
                lastPointerTypeRef.current = "touch";
                const rect = e.currentTarget.getBoundingClientRect();
                const touch = e.changedTouches[0];
                if (!touch) return;
                const x = touch.clientX - rect.left;
                const side = x < rect.width / 3 ? "left" : x > (rect.width * 2) / 3 ? "right" : null;
                const now = Date.now();
                if (side && lastTapRef.current && now - lastTapRef.current.time < 300 && lastTapRef.current.side === side) {
                  const count = lastTapRef.current.count + 1;
                  lastTapRef.current = { time: now, side, count };
                  const delta = side === "left" ? -10 : 10;
                  void seekTo(displayTime + delta);
                  setTouchRipple({ side, seconds: count * 10 });
                  window.setTimeout(() => setTouchRipple(null), 600);
                } else {
                  lastTapRef.current = side ? { time: now, side, count: 1 } : null;
                  setControlsVisible((v) => !v);
                }
              }}
            />
          ) : (
            <div className="ytp-audio-shell">
              <div className="ytp-audio-art" aria-hidden>
                {info?.cover ? <img src={info.cover} alt="" /> : "♪"}
              </div>
              <div className="ytp-audio-meta">
                <div className="ytp-audio-title">{audioTags.title ?? source.name}</div>
                {audioTags.artist && <div className="ytp-audio-artist">{audioTags.artist}</div>}
                {(audioTags.album ?? audioTags.year) && (
                  <div className="ytp-audio-album muted small">
                    {[audioTags.album, audioTags.year].filter(Boolean).join(" · ")}
                  </div>
                )}
              </div>
              <audio
                ref={(el) => { mediaRef.current = el; }}
                src={effectiveSrc}
                preload="metadata"
                data-testid="audio"
                onLoadedMetadata={handleLoadedMetadata}
                onTimeUpdate={(e) => {
                  const el = e.currentTarget;
                  setRawTime(el.currentTime);
                  if (el.buffered.length > 0) setBufferedEnd(el.buffered.end(el.buffered.length - 1));
                }}
                onPlay={() => { setPaused(false); setEnded(false); }}
                onPause={() => {
                  setPaused(true);
                  if (totalDuration > 0 && displayTime > 0) {
                    services.resume.set(rKey, displayTime, totalDuration);
                  }
                }}
                onEnded={() => {
                  setPaused(true);
                  setEnded(true);
                  services.resume.clear(rKey);
                  if (repeat === "one") {
                    void seekTo(0).then(() => { void mediaRef.current?.play(); });
                    return;
                  }
                  if (autoplay && nextItem) setUpNextCountdown(5);
                }}
                onError={handleError}
              />
            </div>
          )}

          {activeCue && (
            <div
              className={`ytp-captions ${controlsVisible ? "with-controls" : ""}`}
              style={{
                fontSize: `${(CAPTION_SIZES[captionStyle.sizeIdx] ?? 1) * 18}px`,
                backgroundColor: `rgba(0, 0, 0, ${OPACITY_PRESETS[captionStyle.windowOpacityIdx] ?? 0})`,
              }}
            >
              <span
                style={{
                  color: captionStyle.textColor,
                  opacity: OPACITY_PRESETS[captionStyle.textOpacityIdx] ?? 1,
                  backgroundColor: `rgba(0, 0, 0, ${OPACITY_PRESETS[captionStyle.bgOpacityIdx] ?? 0.75})`,
                }}
              >
                {activeCue.text}
              </span>
            </div>
          )}

          {centerFlash && <div className="ytp-center-flash" aria-hidden>{centerFlash}</div>}
          {hold2x && <div className="ytp-speed-pill">2×</div>}
          {bubble && <div className="ytp-bubble">{bubble}</div>}
          {buffering && <div className="ytp-spinner" aria-label="Buffering" />}
          {touchRipple && (
            <div className={`ytp-touch-ripple ${touchRipple.side}`}>
              {touchRipple.side === "left" ? `-${touchRipple.seconds} seconds` : `+${touchRipple.seconds} seconds`}
            </div>
          )}

          {resumeToast !== null && (
            <div className="ytp-resume-toast">
              <span>Resumed from {formatTime(resumeToast)}</span>
              <button
                type="button"
                onClick={() => {
                  void seekTo(0);
                  setResumeToast(null);
                }}
              >
                Start over
              </button>
            </div>
          )}

          {ended && (
            <div className="ytp-end-card">
              {upNextCountdown !== null && nextItem ? (
                <>
                  <div>Up next: {nextItem.name} ({upNextCountdown}s)</div>
                  <div className="ytp-end-actions">
                    <button type="button" className="ytp-secondary-btn" onClick={() => setUpNextCountdown(null)}>
                      Cancel
                    </button>
                    <button type="button" className="ytp-primary-btn" onClick={() => openPlaylistItem(nextItem)}>
                      Play now
                    </button>
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  className="ytp-primary-btn"
                  onClick={() => {
                    void seekTo(0);
                    void mediaRef.current?.play();
                  }}
                >
                  Replay
                </button>
              )}
            </div>
          )}

          <div className={`ytp-controls ${isVideo && !controlsVisible ? "is-hidden" : ""}`}>
            <div
              ref={progressRef}
              className="ytp-progress-wrap"
              role="slider"
              tabIndex={0}
              aria-label="Seek"
              aria-valuemin={0}
              aria-valuemax={Math.floor(totalDuration)}
              aria-valuenow={Math.floor(displayTime)}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  void seekTo(displayTime - 5);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  void seekTo(displayTime + 5);
                }
              }}
              onPointerMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const frac = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                setHoverFrac(frac);
                if (e.buttons === 1) setScrubFrac(frac);
              }}
              onPointerLeave={() => setHoverFrac(null)}
              onPointerDown={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setScrubFrac(clamp((e.clientX - rect.left) / rect.width, 0, 1));
              }}
              onPointerUp={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const frac = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                setScrubFrac(null);
                if (totalDuration > 0) void seekTo(frac * totalDuration);
              }}
            >
              <div className="ytp-progress-track">
                <div className="ytp-progress-buffered" style={{ width: `${bufferedPct}%` }} />
                {hoverFrac !== null && (
                  <div className="ytp-progress-hover" style={{ width: `${hoverFrac * 100}%` }} />
                )}
                <div className="ytp-progress-played" style={{ width: `${playedPct}%` }} />
                {totalDuration > 0 &&
                  info?.chapters.slice(1).map((c) => (
                    <div
                      key={c.start}
                      className="ytp-chapter-gap"
                      style={{ left: `${(c.start / totalDuration) * 100}%` }}
                    />
                  ))}
              </div>
              {hoverFrac !== null && totalDuration > 0 && (
                <div className="ytp-tooltip" style={{ left: `${hoverFrac * 100}%` }}>
                  {formatTime(hoverFrac * totalDuration)}
                </div>
              )}
            </div>

            <div className="ytp-bar">
              <div className="ytp-left">
                <button type="button" className="ytp-btn" aria-label={paused ? "Play" : "Pause"} onClick={togglePlay}>
                  {paused ? "▶" : "❚❚"}
                </button>
                {nextItem && (
                  <button type="button" className="ytp-btn" aria-label="Next" onClick={() => openPlaylistItem(nextItem)}>
                    ⏭
                  </button>
                )}
                <button
                  type="button"
                  className={`ytp-btn ${showPlaylist ? "is-on" : ""}`}
                  aria-label="Playlist"
                  aria-pressed={showPlaylist}
                  onClick={() => setShowPlaylist((p) => !p)}
                >
                  ☰
                </button>
                <div
                  className="ytp-vol-wrap"
                  onWheel={(e) => {
                    e.preventDefault();
                    applyVolume(volume + (e.deltaY < 0 ? 0.05 : -0.05));
                  }}
                >
                  <button type="button" className="ytp-btn" aria-label={muted ? "Unmute" : "Mute"} onClick={toggleMute}>
                    {muted || volume === 0 ? "🔇" : "🔊"}
                  </button>
                  <input
                    type="range"
                    className="ytp-vol-slider"
                    aria-label="Volume"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      if (muted) setMuted(false);
                      applyVolume(Number(e.target.value));
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="ytp-time"
                  onClick={() => setShowRemaining((r) => !r)}
                >
                  {showRemaining
                    ? `-${formatTime(Math.max(0, totalDuration - displayTime))} / ${formatTime(totalDuration)}`
                    : `${formatTime(displayTime)} / ${formatTime(totalDuration)}`}
                </button>
                {activeChapter && <span className="ytp-chapter-title">{activeChapter.title}</span>}
              </div>

              <div className="ytp-right">
                <button
                  type="button"
                  className={`ytp-btn ytp-cc-btn ${captionsOn ? "is-on" : ""}`}
                  aria-label="Captions"
                  onClick={() => handleAction({ type: "toggleCaptions" })}
                >
                  CC
                </button>
                <button
                  type="button"
                  className="ytp-btn"
                  aria-label="Settings"
                  onClick={() => setMenuPanel((p) => (p === "closed" ? "main" : "closed"))}
                >
                  ⚙
                </button>
                {isVideo && (
                  <button type="button" className="ytp-btn" aria-label="Fullscreen" onClick={toggleFullscreen}>
                    ⛶
                  </button>
                )}
              </div>
            </div>
          </div>

          {menuPanel !== "closed" && (
            <div className="ytp-menu" role="menu" data-escape-layer>
              {menuPanel === "main" && (
                <>
                  <button type="button" className="ytp-menu-item" onClick={() => setMenuPanel("speed")}>
                    <span>Playback speed</span>
                    <span>{speed === 1 ? "Normal" : `${speed}×`} ›</span>
                  </button>
                  <button type="button" className="ytp-menu-item" onClick={() => setMenuPanel("subtitles")}>
                    <span>Subtitles</span>
                    <span>{captionsOn ? "On" : "Off"} ›</span>
                  </button>
                  <button type="button" className="ytp-menu-item" onClick={() => setMenuPanel("subtitleStyle")}>
                    <span>Subtitle style</span>
                    <span>›</span>
                  </button>
                  {(info?.audioTracks.length ?? 0) > 1 && (
                    <button type="button" className="ytp-menu-item" onClick={() => setMenuPanel("audio")}>
                      <span>Audio track</span>
                      <span>›</span>
                    </button>
                  )}
                  {(info?.chapters.length ?? 0) > 1 && (
                    <button type="button" className="ytp-menu-item" onClick={() => setMenuPanel("chapters")}>
                      <span>Chapters</span>
                      <span>›</span>
                    </button>
                  )}
                  <button type="button" className="ytp-menu-item" onClick={() => setShowPlaylist((p) => !p)}>
                    <span>Playlist</span>
                    <span>{showPlaylist ? "On" : "Off"}</span>
                  </button>
                  <button
                    type="button"
                    className="ytp-menu-item"
                    onClick={() => {
                      const next = !autoplay;
                      setAutoplay(next);
                      writeStorage("autoplay", String(next));
                    }}
                  >
                    <span>Autoplay next</span>
                    <span>{autoplay ? "On" : "Off"}</span>
                  </button>
                </>
              )}

              {menuPanel === "speed" && (
                <>
                  <div className="ytp-menu-header">
                    <button type="button" className="ytp-btn" onClick={() => setMenuPanel("main")}>‹</button>
                    <span>Playback speed</span>
                  </div>
                  {SPEED_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="ytp-menu-item"
                      onClick={() => {
                        setSpeed(p);
                        setMenuPanel("main");
                      }}
                    >
                      <span>{p === 1 ? "Normal" : `${p}×`}</span>
                      <span>{speed === p ? "✓" : ""}</span>
                    </button>
                  ))}
                  <div className="ytp-menu-item">
                    <span>Custom ({speed}×)</span>
                    <input
                      type="range"
                      min={0.25}
                      max={4}
                      step={0.05}
                      value={speed}
                      onChange={(e) => setSpeed(Number(e.target.value))}
                    />
                  </div>
                </>
              )}

              {menuPanel === "subtitles" && (
                <>
                  <div className="ytp-menu-header">
                    <button type="button" className="ytp-btn" onClick={() => setMenuPanel("main")}>‹</button>
                    <span>Subtitles</span>
                  </div>
                  <button
                    type="button"
                    className="ytp-menu-item"
                    onClick={() => {
                      setCaptionsOn(false);
                      writeStorage("captions", "false");
                    }}
                  >
                    <span>Off</span>
                    <span>{!captionsOn ? "✓" : ""}</span>
                  </button>
                  {subTracks.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className="ytp-menu-item"
                      onClick={async () => {
                        const loaded = localCues.get(t.id) ?? (await services.loadSubtitle(source, t.id));
                        setCues(loaded);
                        setActiveSubId(t.id);
                        setCaptionsOn(true);
                        writeStorage("captions", "true");
                      }}
                    >
                      <span>{t.label}</span>
                      <span>{captionsOn && activeSubId === t.id ? "✓" : ""}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="ytp-menu-item"
                    onClick={async () => {
                      const picked = await services.pickSubtitle();
                      if (!picked) return;
                      const id = `picked-${Date.now()}`;
                      setSubTracks((prev) => [...prev, { id, label: picked.label, kind: "picked" }]);
                      setLocalCues((prev) => new Map(prev).set(id, picked.cues));
                      setCues(picked.cues);
                      setActiveSubId(id);
                      setCaptionsOn(true);
                      writeStorage("captions", "true");
                    }}
                  >
                    <span>Load subtitle file…</span>
                  </button>
                  <button
                    type="button"
                    className="ytp-menu-item uv-subtitle-delay"
                    onClick={() => setSubtitleDelay(0)}
                  >
                    <span>Subtitle delay (Z / X)</span>
                    <span>{formatSubtitleDelay(subtitleDelay)}</span>
                  </button>
                </>
              )}

              {menuPanel === "subtitleStyle" && (
                <>
                  <div className="ytp-menu-header">
                    <button type="button" className="ytp-btn" onClick={() => setMenuPanel("main")}>‹</button>
                    <span>Subtitle style</span>
                  </div>
                  <button
                    type="button"
                    className="ytp-menu-item"
                    onClick={() => handleAction({ type: "captionSize", delta: 1 })}
                  >
                    <span>Size</span>
                    <span>{Math.round((CAPTION_SIZES[captionStyle.sizeIdx] ?? 1) * 100)}%</span>
                  </button>
                  <button
                    type="button"
                    className="ytp-menu-item"
                    onClick={() => handleAction({ type: "cycleCaptionBgOpacity" })}
                  >
                    <span>Background opacity</span>
                    <span>{Math.round((OPACITY_PRESETS[captionStyle.bgOpacityIdx] ?? 0.75) * 100)}%</span>
                  </button>
                </>
              )}

              {menuPanel === "audio" && (
                <>
                  <div className="ytp-menu-header">
                    <button type="button" className="ytp-btn" onClick={() => setMenuPanel("main")}>‹</button>
                    <span>Audio track</span>
                  </div>
                  {info?.audioTracks.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className="ytp-menu-item"
                      onClick={async () => {
                        setActiveAudioTrack(t.id);
                        if (services.stream) {
                          const at = displayTime;
                          const wasPlaying = mediaRef.current ? !mediaRef.current.paused : !paused;
                          const s = await services.stream(source, { start: at, audioTrack: t.id });
                          if (s) {
                            pendingSwitchRef.current = { time: at, wasPlaying };
                            setStreamInfo(s);
                          }
                        }
                        setMenuPanel("main");
                      }}
                    >
                      <span>{t.label}</span>
                      <span>{activeAudioTrack === t.id ? "✓" : ""}</span>
                    </button>
                  ))}
                </>
              )}

              {menuPanel === "chapters" && (
                <>
                  <div className="ytp-menu-header">
                    <button type="button" className="ytp-btn" onClick={() => setMenuPanel("main")}>‹</button>
                    <span>Chapters</span>
                  </div>
                  {(info?.chapters ?? []).map((c) => (
                    <button
                      key={c.start}
                      type="button"
                      className="ytp-menu-item"
                      onClick={() => {
                        void seekTo(c.start);
                        setMenuPanel("main");
                      }}
                    >
                      <span>{c.title}</span>
                      <span>{formatTime(c.start)}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}

          {showPlaylist && (
            <aside className="uv-playlist" aria-label="Playlist">
              <div className="uv-playlist-head">
                <span className="uv-playlist-title">Playlist</span>
                <button
                  type="button"
                  className="uv-repeat"
                  onClick={() => {
                    const next = nextRepeatMode(repeat);
                    setRepeat(next);
                    writeStorage("repeat", next);
                  }}
                >
                  Repeat: {repeat}
                </button>
                <button
                  type="button"
                  className="uv-shuffle"
                  aria-pressed={shuffle}
                  onClick={() => {
                    const next = !shuffle;
                    setShuffle(next);
                    writeStorage("shuffle", String(next));
                  }}
                >
                  Shuffle
                </button>
                <button type="button" className="ytp-btn" aria-label="Close playlist" onClick={() => setShowPlaylist(false)}>
                  ×
                </button>
              </div>
              <ol className="uv-playlist-list">
                {playlist.map((item, i) => (
                  <li key={`${item.path ?? item.name}-${i}`}>
                    <button
                      type="button"
                      className={`uv-playlist-item ${i === currentIndex ? "is-current" : ""}`}
                      aria-current={i === currentIndex ? "true" : undefined}
                      onClick={() => openPlaylistItem(item)}
                    >
                      <span className="uv-playlist-index">{i + 1}</span>
                      <span className="uv-playlist-name">{item.name}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </aside>
          )}

          {contextMenu && (
            <div
              className="ytp-context-menu"
              data-escape-layer
              style={{ left: contextMenu.x, top: contextMenu.y }}
              onClick={(e) => e.stopPropagation()}
            >
              <button type="button" className="ytp-menu-item" onClick={() => { setLoop((l) => !l); setContextMenu(null); }}>
                <span>Loop</span>
                <span>{loop ? "✓" : ""}</span>
              </button>
              <button
                type="button"
                className="ytp-menu-item"
                onClick={() => {
                  void navigator.clipboard?.writeText(formatTime(displayTime));
                  setContextMenu(null);
                }}
              >
                <span>Copy video time ({formatTime(displayTime)})</span>
              </button>
              <button type="button" className="ytp-menu-item" onClick={() => { setShowStats(true); setContextMenu(null); }}>
                <span>Stats</span>
              </button>
              {services.reveal && (
                <button type="button" className="ytp-menu-item" onClick={() => { services.reveal?.(source); setContextMenu(null); }}>
                  <span>Show in folder</span>
                </button>
              )}
            </div>
          )}

          {showStats && (
            <div className="ytp-modal-backdrop" data-escape-layer onClick={() => setShowStats(false)}>
              <div className="ytp-modal uv-stats" onClick={(e) => e.stopPropagation()}>
                <h3>Media stats</h3>
                <dl className="uv-stats-list">
                  {statsRows.map(([label, value]) => (
                    <div key={label} className="uv-stats-row">
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
                <div className="uv-stats-actions">
                  <button
                    type="button"
                    className="ytp-secondary-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(statsRows.map(([k, v]) => `${k}: ${v}`).join("\n"));
                      flashBubble("Stats copied");
                    }}
                  >
                    Copy stats
                  </button>
                  <button type="button" className="ytp-primary-btn" onClick={() => setShowStats(false)}>Close</button>
                </div>
              </div>
            </div>
          )}

          {showShortcuts && (
            <div className="ytp-modal-backdrop" data-escape-layer onClick={() => setShowShortcuts(false)}>
              <div className="ytp-modal" onClick={(e) => e.stopPropagation()}>
                <h3>Keyboard shortcuts</h3>
                <p>Space / K: Play / Pause · J / L: ±10s · ← / →: ±5s · ↑ / ↓: Volume · M: Mute · F: Fullscreen · C: Captions · Z / X: Subtitle delay · P: Playlist · I: Stats · 0–9: Seek % · &lt; / &gt;: Speed · ? : Close</p>
                <button type="button" className="ytp-primary-btn" onClick={() => setShowShortcuts(false)}>Close</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
