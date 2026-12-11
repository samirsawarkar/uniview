import { useEffect, useRef, type CSSProperties, type RefObject } from "react";

/** Clamp zoom value to [min, max]. */
export function clampZoom(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Exponential zoom factor for wheel deltaY.
 * Continuous and smooth for precision trackpad steps, calibrated for mouse wheel notches.
 */
export function wheelZoomFactor(deltaY: number): number {
  return Math.exp(-deltaY * 0.0015);
}

/**
 * Calculate pinch zoom from starting zoom and distance ratio, clamped to [min, max].
 */
export function pinchZoom(
  startZoom: number,
  startDistance: number,
  distance: number,
  min: number,
  max: number,
): number {
  if (startDistance <= 0 || distance <= 0) return clampZoom(startZoom, min, max);
  return clampZoom(startZoom * (distance / startDistance), min, max);
}

export interface ZoomPreview {
  zoom: number;
  style?: CSSProperties;
}

export interface ZoomGesturesOptions {
  zoom: number;
  setZoom: (zoom: number | ((prev: number) => number)) => void;
  min: number;
  max: number;
  fit?: number;
  enabled?: boolean;
  skipDoubleClick?: boolean;
  /** Zoom on a plain wheel too (image stages), not only on Ctrl/Meta + wheel. */
  plainWheel?: boolean;
  onResetToFit?: () => void;
  onPreview?: (preview: ZoomPreview | null) => void;
  additionalTarget?: HTMLElement | Document | null;
}

/**
 * Adjust scrollLeft and scrollTop of container so that the point under (focalX, focalY) remains stationary.
 */
function adjustScroll(
  el: HTMLElement,
  focalX: number,
  focalY: number,
  oldZoom: number,
  newZoom: number,
): void {
  if (oldZoom <= 0 || newZoom <= 0 || oldZoom === newZoom) return;
  const rect = el.getBoundingClientRect();
  const offsetX = focalX - rect.left;
  const offsetY = focalY - rect.top;
  const ratio = newZoom / oldZoom;
  const targetLeft = (el.scrollLeft + offsetX) * ratio - offsetX;
  const targetTop = (el.scrollTop + offsetY) * ratio - offsetY;
  el.scrollLeft = targetLeft;
  el.scrollTop = targetTop;
  requestAnimationFrame(() => {
    el.scrollLeft = targetLeft;
    el.scrollTop = targetTop;
  });
}

/**
 * Hook attaching native gesture listeners (wheel, pinch, double-tap, keyboard)
 * with non-passive listeners where preventDefault is required.
 */
export function useZoomGestures(
  ref: RefObject<HTMLElement | null>,
  options: ZoomGesturesOptions,
): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    let wheelDebounceTimer: number | null = null;
    let wheelPreviewZoom: number | null = null;
    let wheelStartZoom = 0;
    let wheelFocalX = 0;
    let wheelFocalY = 0;

    let pinchState: {
      startDist: number;
      startZoom: number;
      focalX: number;
      focalY: number;
      currentZoom: number;
    } | null = null;

    let lastTapTime = 0;
    let lastTapPos = { x: 0, y: 0 };
    let tapStart: { x: number; y: number; t: number } | null = null;

    // A pending wheel preview would otherwise land after (and undo) a later keyboard/pinch zoom.
    const cancelWheelPreview = () => {
      if (wheelDebounceTimer !== null) window.clearTimeout(wheelDebounceTimer);
      wheelDebounceTimer = null;
      wheelPreviewZoom = null;
      optionsRef.current.onPreview?.(null);
    };

    const handleDoubleTapOrClick = (clientX: number, clientY: number) => {
      cancelWheelPreview();
      const { zoom, setZoom, fit = 1, min, max, onResetToFit } = optionsRef.current;
      const isZoomed = Math.abs(zoom - fit) > 0.02;
      const targetZoom = isZoomed ? fit : clampZoom(2.0, min, max);
      adjustScroll(el, clientX, clientY, zoom, targetZoom);
      if (isZoomed && onResetToFit) {
        onResetToFit();
      } else {
        setZoom(targetZoom);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (optionsRef.current.enabled === false) return;
      if (!e.ctrlKey && !e.metaKey && !optionsRef.current.plainWheel) return;
      e.preventDefault();
      const { zoom, setZoom, min, max, onPreview } = optionsRef.current;
      const factor = wheelZoomFactor(e.deltaY);

      if (onPreview) {
        if (wheelDebounceTimer === null) {
          wheelStartZoom = zoom;
          wheelPreviewZoom = zoom;
          wheelFocalX = e.clientX;
          wheelFocalY = e.clientY;
        }
        const nextPreview = clampZoom((wheelPreviewZoom ?? zoom) * factor, min, max);
        wheelPreviewZoom = nextPreview;
        const ratio = nextPreview / wheelStartZoom;
        const rect = el.getBoundingClientRect();
        const ox = wheelFocalX - rect.left + el.scrollLeft;
        const oy = wheelFocalY - rect.top + el.scrollTop;
        onPreview({
          zoom: nextPreview,
          style: {
            transform: `scale(${ratio})`,
            transformOrigin: `${ox}px ${oy}px`,
          },
        });

        if (wheelDebounceTimer !== null) window.clearTimeout(wheelDebounceTimer);
        wheelDebounceTimer = window.setTimeout(() => {
          const finalZoom = wheelPreviewZoom ?? zoom;
          wheelDebounceTimer = null;
          wheelPreviewZoom = null;
          onPreview(null);
          adjustScroll(el, wheelFocalX, wheelFocalY, wheelStartZoom, finalZoom);
          setZoom(finalZoom);
        }, 150);
      } else {
        const nextZoom = clampZoom(zoom * factor, min, max);
        adjustScroll(el, e.clientX, e.clientY, zoom, nextZoom);
        setZoom(nextZoom);
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (optionsRef.current.enabled === false) return;
      if (e.touches.length === 2) {
        e.preventDefault();
        cancelWheelPreview();
        tapStart = null;
        const t1 = e.touches[0]!;
        const t2 = e.touches[1]!;
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const focalX = (t1.clientX + t2.clientX) / 2;
        const focalY = (t1.clientY + t2.clientY) / 2;
        pinchState = {
          startDist: dist,
          startZoom: optionsRef.current.zoom,
          focalX,
          focalY,
          currentZoom: optionsRef.current.zoom,
        };
      } else if (e.touches.length === 1) {
        // Single touch preserves native scroll; no preventDefault.
        pinchState = null;
        tapStart = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY, t: Date.now() };
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (optionsRef.current.enabled === false) return;
      if (e.touches.length === 2 && pinchState) {
        e.preventDefault();
        const t1 = e.touches[0]!;
        const t2 = e.touches[1]!;
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const focalX = (t1.clientX + t2.clientX) / 2;
        const focalY = (t1.clientY + t2.clientY) / 2;
        const { min, max, onPreview, setZoom } = optionsRef.current;
        const nextZoom = pinchZoom(pinchState.startZoom, pinchState.startDist, dist, min, max);
        pinchState.currentZoom = nextZoom;

        if (onPreview) {
          const ratio = nextZoom / pinchState.startZoom;
          const rect = el.getBoundingClientRect();
          const ox = focalX - rect.left + el.scrollLeft;
          const oy = focalY - rect.top + el.scrollTop;
          onPreview({
            zoom: nextZoom,
            style: {
              transform: `scale(${ratio})`,
              transformOrigin: `${ox}px ${oy}px`,
            },
          });
        } else {
          adjustScroll(el, focalX, focalY, optionsRef.current.zoom, nextZoom);
          setZoom(nextZoom);
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (optionsRef.current.enabled === false) {
        pinchState = null;
        return;
      }
      if (pinchState) {
        const { onPreview, setZoom } = optionsRef.current;
        if (onPreview) {
          onPreview(null);
          adjustScroll(el, pinchState.focalX, pinchState.focalY, pinchState.startZoom, pinchState.currentZoom);
          setZoom(pinchState.currentZoom);
        }
        pinchState = null;
      } else if (e.changedTouches.length === 1 && e.touches.length === 0) {
        const t = e.changedTouches[0]!;
        const now = Date.now();
        // A finger that travelled or lingered was a scroll/drag, not a tap.
        const moved = tapStart ? Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) : Infinity;
        const held = tapStart ? now - tapStart.t : Infinity;
        tapStart = null;
        if (moved > 10 || held > 300) {
          lastTapTime = 0;
          return;
        }
        if (optionsRef.current.skipDoubleClick) return;
        const dt = now - lastTapTime;
        const dist = Math.hypot(t.clientX - lastTapPos.x, t.clientY - lastTapPos.y);
        if (dt < 300 && dist < 30) {
          lastTapTime = 0;
          handleDoubleTapOrClick(t.clientX, t.clientY);
        } else {
          lastTapTime = now;
          lastTapPos = { x: t.clientX, y: t.clientY };
        }
      }
    };

    const onDblClick = (e: MouseEvent) => {
      if (optionsRef.current.enabled === false) return;
      const target = e.target as HTMLElement | null;
      // A PDF's text layer spans the whole page: only a hit on an actual glyph keeps native word selection.
      const layer = target?.closest?.(".textLayer") ?? null;
      const glyph = layer ? target?.closest?.("span") : null;
      if (layer && glyph && layer.contains(glyph)) return;
      if (!layer && target?.closest?.(".code, .prose, .json-tree, .cell")) return;
      if (optionsRef.current.skipDoubleClick) return;
      e.preventDefault();
      handleDoubleTapOrClick(e.clientX, e.clientY);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (optionsRef.current.enabled === false) return;
      if (!e.ctrlKey && !e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest?.("input, textarea, [contenteditable]")) return;
      const { zoom, setZoom, fit = 1, min, max, onResetToFit } = optionsRef.current;

      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        cancelWheelPreview();
        const nextZoom = clampZoom(zoom * 1.25, min, max);
        const rect = el.getBoundingClientRect();
        adjustScroll(el, rect.left + rect.width / 2, rect.top + rect.height / 2, zoom, nextZoom);
        setZoom(nextZoom);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        cancelWheelPreview();
        const nextZoom = clampZoom(zoom / 1.25, min, max);
        const rect = el.getBoundingClientRect();
        adjustScroll(el, rect.left + rect.width / 2, rect.top + rect.height / 2, zoom, nextZoom);
        setZoom(nextZoom);
      } else if (e.key === "0") {
        e.preventDefault();
        cancelWheelPreview();
        const rect = el.getBoundingClientRect();
        adjustScroll(el, rect.left + rect.width / 2, rect.top + rect.height / 2, zoom, fit);
        if (onResetToFit) onResetToFit();
        else setZoom(fit);
      }
    };

    const targets: (HTMLElement | Document)[] = [el];
    if (options.additionalTarget) targets.push(options.additionalTarget);

    for (const target of targets) {
      target.addEventListener("wheel", onWheel as EventListener, { passive: false });
      target.addEventListener("touchstart", onTouchStart as EventListener, { passive: false });
      target.addEventListener("touchmove", onTouchMove as EventListener, { passive: false });
      target.addEventListener("touchend", onTouchEnd as EventListener, { passive: false });
      target.addEventListener("touchcancel", onTouchEnd as EventListener, { passive: false });
      target.addEventListener("dblclick", onDblClick as EventListener);
    }
    window.addEventListener("keydown", onKeyDown);

    return () => {
      if (wheelDebounceTimer !== null) window.clearTimeout(wheelDebounceTimer);
      for (const target of targets) {
        target.removeEventListener("wheel", onWheel as EventListener);
        target.removeEventListener("touchstart", onTouchStart as EventListener);
        target.removeEventListener("touchmove", onTouchMove as EventListener);
        target.removeEventListener("touchend", onTouchEnd as EventListener);
        target.removeEventListener("touchcancel", onTouchEnd as EventListener);
        target.removeEventListener("dblclick", onDblClick as EventListener);
      }
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ref, options.additionalTarget]);
}
