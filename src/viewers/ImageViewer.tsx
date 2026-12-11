import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { detect } from "../core/detect";
import { CorruptFileError } from "../core/errors";
import type { FileSource } from "../core/types";
import { Loading, Spacer, Toolbar, useLoad, useReady } from "./common";
import { formatBytes, parseExif, type ExifSummary } from "./image/exif";
import "./image/image.css";
import type { ViewerProps } from "./types";
import { useZoomGestures } from "./zoom-gestures";

export interface ImageViewerProps extends ViewerProps {
  getSiblings?: (source: FileSource) => Promise<FileSource[]>;
}

const isInputFocused = () => {
  const el = document.activeElement;
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
};

export default function ImageViewer({ source, detection, onReady, active = true, onFallback, getSiblings }: ImageViewerProps) {
  const [currentSource, setCurrentSource] = useState<FileSource>(source);
  const [siblings, setSiblings] = useState<FileSource[]>([]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [exif, setExif] = useState<ExifSummary>({});
  const [paused, setPaused] = useState(false);
  const [frameIndex, setFrameIndex] = useState(0);
  const [frameCount, setFrameCount] = useState(0);
  const [frameDurations, setFrameDurations] = useState<number[]>([]);
  const [animFailed, setAnimFailed] = useState(false);
  const animCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const animFrames = useRef<{ image: VideoFrame; duration: number }[]>([]);
  const hasImageDecoder = typeof globalThis.ImageDecoder !== "undefined";

  const reset = useCallback((next: FileSource) => {
    setCurrentSource(next);
    setNatural(null);
    setError(null);
    setFallbackUrl(null);
    setPreviewUrl(null);
    setFullLoaded(false);
    setPaused(false);
    setFrameIndex(0);
    setFrameCount(0);
    setFrameDurations([]);
    setAnimFailed(false);
    setExif({});
    animFrames.current = [];
  }, []);

  useEffect(() => {
    reset(source);
  }, [source, reset]);

  useEffect(() => {
    if (!getSiblings) {
      setSiblings([]);
      return;
    }
    let cancelled = false;
    getSiblings(source)
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setSiblings(list);
      })
      .catch(() => {
        if (!cancelled) setSiblings([]);
      });
    return () => {
      cancelled = true;
    };
  }, [source, getSiblings]);

  const siblingIndex = siblings.findIndex((s) => s.name === currentSource.name && s.size === currentSource.size);

  // Preload neighbouring images.
  useEffect(() => {
    if (siblingIndex < 0) return;
    for (const idx of [siblingIndex - 1, siblingIndex + 1]) {
      const nb = siblings[idx];
      if (!nb) continue;
      nb.url().then((u) => {
        const img = new Image();
        img.src = u;
      }).catch(() => {});
    }
  }, [siblings, siblingIndex]);

  const goSibling = useCallback((nextIdx: number) => {
    if (siblings.length === 0) return;
    const clamped = Math.max(0, Math.min(siblings.length - 1, nextIdx));
    const target = siblings[clamped];
    if (target && target !== currentSource) reset(target);
  }, [siblings, currentSource, reset]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInputFocused() || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "i" || e.key === "I") {
        setShowInfo((v) => !v);
        return;
      }
      if (siblings.length <= 1 || siblingIndex < 0) return;
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        goSibling(siblingIndex + 1);
      } else if (e.key === "ArrowLeft" || e.key === "Backspace") {
        e.preventDefault();
        goSibling(siblingIndex - 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        goSibling(0);
      } else if (e.key === "End") {
        e.preventDefault();
        goSibling(siblings.length - 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, siblings.length, siblingIndex, goSibling]);

  useEffect(() => {
    if (!showInfo || !currentSource.readAll) return;
    let cancelled = false;
    currentSource.readAll().then((buf) => {
      if (!cancelled) setExif(parseExif(buf));
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showInfo, currentSource]);

  const url = useLoad(() => currentSource.url(), [currentSource]);
  // A sibling must be judged by its own name/MIME, not the format of the tab's first file.
  const ownDetection = useMemo(
    () => (currentSource === source ? detection : detect(currentSource.name, new Uint8Array(), currentSource.mimeHint)),
    [currentSource, source, detection],
  );
  const isAnimated = ownDetection.ext === "gif" || ownDetection.ext === "webp" || ownDetection.ext === "apng";
  // A broken ImageDecoder must not leave a blank canvas: fall back to the plain <img>.
  const animatable = isAnimated && hasImageDecoder && !animFailed;
  const isLargeFile = currentSource.size > 15 * 1024 * 1024;

  // Fast preview for large photos (>15 MB) before full <img> decode completes.
  useEffect(() => {
    if (!isLargeFile || !currentSource.readAll || typeof createImageBitmap !== "function") return;
    let cancelled = false;
    currentSource.readAll().then(async (buf) => {
      if (cancelled) return;
      const blob = new Blob([buf]);
      const resizeWidth = Math.max(window.innerWidth || 1920, 1280);
      const bmp = await createImageBitmap(blob, { resizeWidth, resizeQuality: "medium" });
      if (cancelled) { bmp.close(); return; }
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(bmp, 0, 0);
        setPreviewUrl(canvas.toDataURL("image/jpeg", 0.85));
      }
      bmp.close();
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [currentSource, isLargeFile]);

  const drawAnimFrame = (idx: number) => {
    const c = animCanvasRef.current;
    const f = animFrames.current[idx];
    if (!c || !f) return;
    if (c.width !== f.image.displayWidth || c.height !== f.image.displayHeight) {
      c.width = f.image.displayWidth;
      c.height = f.image.displayHeight;
    }
    c.getContext("2d")?.drawImage(f.image, 0, 0);
  };

  // Animated GIF/WebP/APNG playback via ImageDecoder when available.
  useEffect(() => {
    if (!isAnimated || !hasImageDecoder || !currentSource.readAll) return;
    let cancelled = false;
    let decoder: ImageDecoder | null = null;
    const frames: { image: VideoFrame; duration: number }[] = [];
    animFrames.current = frames;

    currentSource.readAll().then(async (buf) => {
      if (cancelled) return;
      const mime = ownDetection.ext === "gif" ? "image/gif" : ownDetection.ext === "webp" ? "image/webp" : "image/png";
      decoder = new ImageDecoder({ data: buf, type: mime });
      await decoder.tracks.ready;
      const count = decoder.tracks.selectedTrack?.frameCount ?? 1;
      if (cancelled) return;
      setFrameCount(count);
      for (let i = 0; i < count; i++) {
        const res = await decoder.decode({ frameIndex: i });
        if (cancelled) { res.image.close(); return; }
        frames.push({ image: res.image, duration: Math.max(20, (res.image.duration ?? 100000) / 1000) });
        if (i === 0) {
          setNatural({ w: res.image.displayWidth, h: res.image.displayHeight });
          drawAnimFrame(0);
        }
      }
      if (!cancelled) setFrameDurations(frames.map((f) => f.duration));
    }).catch(() => {
      if (!cancelled) setAnimFailed(true);
    });

    return () => {
      cancelled = true;
      if (animFrames.current === frames) animFrames.current = [];
      for (const f of frames) f.image.close();
      decoder?.close();
    };
  }, [currentSource, isAnimated, hasImageDecoder, ownDetection.ext]);

  // Draw the current frame, then hold it for that frame's own ImageDecoder duration.
  useEffect(() => {
    if (!animatable) return;
    drawAnimFrame(frameIndex);
    if (paused || frameCount <= 1 || frameDurations.length === 0) return;
    const id = window.setTimeout(() => {
      setFrameIndex((i) => (i + 1) % frameCount);
    }, frameDurations[frameIndex] ?? 100);
    return () => window.clearTimeout(id);
  }, [animatable, paused, frameCount, frameIndex, frameDurations]);

  useEffect(() => {
    if (!active || !animatable || frameCount <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInputFocused() || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ",") {
        e.preventDefault();
        setPaused(true);
        setFrameIndex((i) => (i - 1 + frameCount) % frameCount);
      } else if (e.key === ".") {
        e.preventDefault();
        setPaused(true);
        setFrameIndex((i) => (i + 1) % frameCount);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, animatable, frameCount]);

  const isUnsupported = /not supported/i.test(ownDetection.label);
  if (isUnsupported) {
    return (
      <div className="image-unsupported-card">
        <h3>{ownDetection.label}</h3>
        <p>{currentSource.name} ({formatBytes(currentSource.size)}) cannot be rendered directly by this viewer.</p>
        {onFallback && (
          <div className="image-unsupported-actions">
            <button onClick={() => onFallback("binary")}>View as hex</button>
          </div>
        )}
      </div>
    );
  }

  if (error) {
    if (onFallback) {
      return (
        <div className="image-unsupported-card">
          <h3>Could not decode image</h3>
          <p>{error}</p>
          <div className="image-unsupported-actions">
            <button onClick={() => onFallback("binary")}>View as hex</button>
          </div>
        </div>
      );
    }
    throw new CorruptFileError(error);
  }

  if (!url) return <Loading />;

  const handleImgError = async () => {
    if (typeof createImageBitmap === "function" && currentSource.readAll && !fallbackUrl) {
      try {
        const buf = await currentSource.readAll();
        const blob = new Blob([buf], { type: "image/jpeg" });
        const bmp = await createImageBitmap(blob, { resizeWidth: 4096, resizeQuality: "medium" });
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          setFallbackUrl(canvas.toDataURL("image/png"));
          return;
        }
        bmp.close();
      } catch {
        // Fall through to error state.
      }
    }
    setError("This image could not be decoded. It may be damaged or use an unsupported encoding.");
  };

  const showPreview = !!previewUrl && !fullLoaded && !fallbackUrl;

  const extraToolbar = (
    <>
      {siblings.length > 1 && (
        <>
          <button onClick={() => goSibling(siblingIndex - 1)} disabled={siblingIndex <= 0} aria-label="Previous image" title="Previous (←)">‹</button>
          <span className="muted small">{siblingIndex + 1}/{siblings.length}</span>
          <button onClick={() => goSibling(siblingIndex + 1)} disabled={siblingIndex >= siblings.length - 1} aria-label="Next image" title="Next (→)">›</button>
        </>
      )}
      {animatable && (
        <>
          <button onClick={() => setPaused((p) => !p)} aria-label={paused ? "Play animation" : "Pause animation"}>
            {paused ? "▶" : "⏸"}
          </button>
          <button onClick={() => { setPaused(true); setFrameIndex((i) => (i - 1 + Math.max(1, frameCount)) % Math.max(1, frameCount)); }} aria-label="Previous frame" title="Previous frame (,)">‹|</button>
          <button onClick={() => { setPaused(true); setFrameIndex((i) => (i + 1) % Math.max(1, frameCount)); }} aria-label="Next frame" title="Next frame (.)">|›</button>
        </>
      )}
      <button onClick={() => setShowInfo((v) => !v)} className={showInfo ? "active" : ""} aria-label="Image info" title="Info (I)">ℹ</button>
    </>
  );

  const infoPanel = showInfo ? (
    <aside className="image-info-panel" aria-label="Image information">
      <h3>Image info</h3>
      <div className="image-info-row"><span className="image-info-label">Name</span><span className="image-info-value">{currentSource.name}</span></div>
      <div className="image-info-row"><span className="image-info-label">Format</span><span className="image-info-value">{ownDetection.label}</span></div>
      {natural && <div className="image-info-row"><span className="image-info-label">Dimensions</span><span className="image-info-value">{natural.w} × {natural.h}</span></div>}
      <div className="image-info-row"><span className="image-info-label">Size</span><span className="image-info-value">{formatBytes(currentSource.size)}</span></div>
      {exif.camera && <div className="image-info-row"><span className="image-info-label">Camera</span><span className="image-info-value">{exif.camera}</span></div>}
      {exif.dateTaken && <div className="image-info-row"><span className="image-info-label">Date taken</span><span className="image-info-value">{exif.dateTaken}</span></div>}
      {exif.gps && <div className="image-info-row"><span className="image-info-label">GPS</span><span className="image-info-value">{exif.gps}</span></div>}
    </aside>
  ) : null;

  return (
    <ZoomStage
      label={ownDetection.label}
      natural={natural}
      onReady={onReady}
      active={active}
      extraToolbar={extraToolbar}
      sidePanel={infoPanel}
      render={(style) => (
        <>
          {animatable && (
            <canvas ref={animCanvasRef} style={style} aria-label={currentSource.name} />
          )}
          {!animatable && (
            <>
              {showPreview && <img src={previewUrl!} alt="" aria-hidden="true" style={style} draggable={false} />}
              <img
                src={fallbackUrl ?? url}
                alt={currentSource.name}
                style={showPreview ? { display: "none" } : style}
                draggable={false}
                onLoad={(e) => {
                  setFullLoaded(true);
                  setNatural({ w: e.currentTarget.naturalWidth || 300, h: e.currentTarget.naturalHeight || 150 });
                }}
                onError={handleImgError}
              />
            </>
          )}
        </>
      )}
    />
  );
}

/** Fit, zoom, pan, rotate, flip and fullscreen any image-like content. */
export function ZoomStage({ label, natural, onReady, render, active = true, extraToolbar, sidePanel }: {
  label: string;
  natural: { w: number; h: number } | null;
  onReady: () => void;
  render: (style: React.CSSProperties) => React.ReactNode;
  active?: boolean;
  extraToolbar?: React.ReactNode;
  sidePanel?: React.ReactNode;
}) {
  const [zoom, setZoom] = useState<"fit" | "fill" | "fit-width" | "fit-height" | number>("fit");
  const [rotation, setRotation] = useState(0);
  const [flipX, setFlipX] = useState(false);
  const [flipY, setFlipY] = useState(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hideChrome, setHideChrome] = useState(false);
  const panStart = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | null>(null);
  useReady(!!natural, onReady);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      const fs = document.fullscreenElement === rootRef.current;
      setIsFullscreen(fs);
      if (!fs) setHideChrome(false);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!isFullscreen) return;
    const resetTimer = () => {
      setHideChrome(false);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setHideChrome(true), 2000);
    };
    resetTimer();
    window.addEventListener("mousemove", resetTimer);
    return () => {
      window.removeEventListener("mousemove", resetTimer);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    };
  }, [isFullscreen]);

  const rotated = rotation % 180 !== 0;
  const nw = natural ? (rotated ? natural.h : natural.w) : 0;
  const nh = natural ? (rotated ? natural.w : natural.h) : 0;
  const fit = natural && box.w ? Math.min(1, (box.w - 24) / nw, (box.h - 24) / nh) : 1;
  const fill = natural && box.w && box.h ? Math.max(0.05, Math.max((box.w - 24) / nw, (box.h - 24) / nh)) : 1;
  const fitWidth = natural && box.w ? Math.max(0.05, (box.w - 24) / nw) : 1;
  const fitHeight = natural && box.h ? Math.max(0.05, (box.h - 24) / nh) : 1;
  const scale = zoom === "fit" ? fit : zoom === "fill" ? fill : zoom === "fit-width" ? fitWidth : zoom === "fit-height" ? fitHeight : zoom;

  useZoomGestures(stage, {
    zoom: scale,
    setZoom: (z) => setZoom(typeof z === "function" ? z(scale) : z),
    min: 0.05,
    max: 16,
    fit,
    onResetToFit: () => setZoom("fit"),
    enabled: active,
    plainWheel: true,
    skipDoubleClick: true,
  });

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInputFocused()) return;
      // F11 is the app-wide full screen; F stays the image's own element full screen.
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === "Escape" && isFullscreen) {
        document.exitFullscreen?.().catch(() => {});
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        setRotation((r) => (e.shiftKey ? (r + 270) % 360 : (r + 90) % 360));
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "0") {
        e.preventDefault();
        setZoom("fit");
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "1") {
        e.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, isFullscreen, toggleFullscreen]);

  const isLarger = !!natural && (nw * scale > box.w || nh * scale > box.h);

  useEffect(() => {
    if (!isPanning) return;
    const onMouseMove = (e: MouseEvent) => {
      if (!panStart.current || !stage.current) return;
      const dx = e.clientX - panStart.current.x;
      const dy = e.clientY - panStart.current.y;
      stage.current.scrollLeft = panStart.current.sl - dx;
      stage.current.scrollTop = panStart.current.st - dy;
    };
    const onMouseUp = () => {
      panStart.current = null;
      setIsPanning(false);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [isPanning]);

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !isLarger || !stage.current) return;
    panStart.current = {
      x: e.clientX,
      y: e.clientY,
      sl: stage.current.scrollLeft,
      st: stage.current.scrollTop,
    };
    setIsPanning(true);
  };

  const w = natural ? natural.w * scale : undefined;
  const h = natural ? natural.h * scale : undefined;
  const transform = `rotate(${rotation}deg) scaleX(${flipX ? -1 : 1}) scaleY(${flipY ? -1 : 1})`;

  return (
    <div ref={rootRef} className={`viewer image-viewer${isFullscreen ? " is-fullscreen" : ""}${hideChrome ? " hide-chrome" : ""}`}>
      <Toolbar>
        <button onClick={() => setZoom(Math.max(0.05, scale / 1.25))} aria-label="Zoom out">−</button>
        <button onClick={() => setZoom("fit")} className={zoom === "fit" ? "active" : ""} title="Fit to window (0)">{Math.round(scale * 100)}%</button>
        <button onClick={() => setZoom("fill")} className={zoom === "fill" ? "active" : ""} title="Fill window">Fill</button>
        <button onClick={() => setZoom(Math.min(16, scale * 1.25))} aria-label="Zoom in">+</button>
        <button onClick={() => setZoom(1)} className={zoom === 1 ? "active" : ""} title="Actual size (1)">1:1</button>
        <button onClick={() => setZoom("fit-width")} className={zoom === "fit-width" ? "active" : ""} title="Fit width">↔</button>
        <button onClick={() => setZoom("fit-height")} className={zoom === "fit-height" ? "active" : ""} title="Fit height">↕</button>
        <button onClick={() => setRotation((r) => (r + 270) % 360)} aria-label="Rotate left" title="Rotate left (Shift+R)">⟲</button>
        <button onClick={() => setRotation((r) => (r + 90) % 360)} aria-label="Rotate" title="Rotate right (R)">⟳</button>
        <button onClick={() => setFlipX((v) => !v)} className={flipX ? "active" : ""} aria-label="Flip horizontal" title="Flip horizontal">⇄</button>
        <button onClick={() => setFlipY((v) => !v)} className={flipY ? "active" : ""} aria-label="Flip vertical" title="Flip vertical">⇅</button>
        <button onClick={toggleFullscreen} className={isFullscreen ? "active" : ""} aria-label="Fullscreen" title="Fullscreen (F)">⛶</button>
        {extraToolbar}
        <Spacer />
        <span className="muted small">{label}{natural ? ` · ${natural.w} × ${natural.h}` : ""}</span>
      </Toolbar>
      {sidePanel}
      <div
        className="scroll stage checker"
        ref={stage}
        onMouseDown={onMouseDown}
        onDoubleClick={toggleFullscreen}
        style={{
          cursor: isLarger ? (isPanning ? "grabbing" : "grab") : undefined,
          userSelect: isPanning ? "none" : undefined,
          touchAction: "pan-x pan-y",
        }}
      >
        <div className="stage-inner" style={{ width: rotated ? h : w, height: rotated ? w : h }}>
          {render({ width: w, height: h, transform, maxWidth: "none" })}
        </div>
      </div>
    </div>
  );
}
