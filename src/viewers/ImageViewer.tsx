import { useEffect, useRef, useState } from "react";
import { CorruptFileError } from "../core/errors";
import { Loading, Spacer, Toolbar, useLoad, useReady } from "./common";
import { useZoomGestures } from "./zoom-gestures";
import type { ViewerProps } from "./types";

export default function ImageViewer({ source, detection, onReady, active = true }: ViewerProps) {
  const url = useLoad(() => source.url(), [source]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (error) throw new CorruptFileError(error);
  if (!url) return <Loading />;
  return (
    <ZoomStage
      label={detection.label}
      natural={natural}
      onReady={onReady}
      active={active}
      render={(style) => (
        <img
          src={url}
          alt={source.name}
          style={style}
          draggable={false}
          onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth || 300, h: e.currentTarget.naturalHeight || 150 })}
          onError={() => setError("This image could not be decoded. It may be damaged or use an unsupported encoding.")}
        />
      )}
    />
  );
}

/** Fit, zoom, pan and rotate any image-like content. */
export function ZoomStage({ label, natural, onReady, render, active = true }: {
  label: string;
  natural: { w: number; h: number } | null;
  onReady: () => void;
  render: (style: React.CSSProperties) => React.ReactNode;
  active?: boolean;
}) {
  const [zoom, setZoom] = useState<"fit" | number>("fit");
  const [rotation, setRotation] = useState(0);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const panStart = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  useReady(!!natural, onReady);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rotated = rotation % 180 !== 0;
  const nw = natural ? (rotated ? natural.h : natural.w) : 0;
  const nh = natural ? (rotated ? natural.w : natural.h) : 0;
  const fit = natural && box.w ? Math.min(1, (box.w - 24) / nw, (box.h - 24) / nh) : 1;
  const scale = zoom === "fit" ? fit : zoom;

  useZoomGestures(stage, {
    zoom: scale,
    setZoom: (z) => setZoom(typeof z === "function" ? z(scale) : z),
    min: 0.05,
    max: 16,
    fit,
    onResetToFit: () => setZoom("fit"),
    enabled: active,
  });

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
  return (
    <div className="viewer image-viewer">
      <Toolbar>
        <button onClick={() => setZoom(Math.max(0.05, scale / 1.25))} aria-label="Zoom out">−</button>
        <button onClick={() => setZoom("fit")} className={zoom === "fit" ? "active" : ""} title="Fit to window">{Math.round(scale * 100)}%</button>
        <button onClick={() => setZoom(Math.min(16, scale * 1.25))} aria-label="Zoom in">+</button>
        <button onClick={() => setZoom(1)} title="Actual size">1:1</button>
        <button onClick={() => setRotation((r) => (r + 90) % 360)} aria-label="Rotate" title="Rotate 90°">⟳</button>
        <Spacer />
        <span className="muted small">{label}{natural ? ` · ${natural.w} × ${natural.h}` : ""}</span>
      </Toolbar>
      <div
        className="scroll stage checker"
        ref={stage}
        onMouseDown={onMouseDown}
        style={{
          cursor: isLarger ? (isPanning ? "grabbing" : "grab") : undefined,
          userSelect: isPanning ? "none" : undefined,
          touchAction: "pan-x pan-y",
        }}
      >
        <div className="stage-inner" style={{ width: rotated ? h : w, height: rotated ? w : h }}>
          {render({ width: w, height: h, transform: `rotate(${rotation}deg)`, maxWidth: "none" })}
        </div>
      </div>
    </div>
  );
}
