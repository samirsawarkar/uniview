import { useRef, useState, type CSSProperties, type ReactNode, type UIEventHandler } from "react";
import { useZoomGestures } from "./zoom-gestures";

export interface ZoomWrapperProps {
  children: ReactNode | ((zoom: number) => ReactNode);
  className?: string;
  style?: CSSProperties;
  contentStyle?: CSSProperties;
  onScroll?: UIEventHandler<HTMLDivElement>;
  containerRef?: React.RefObject<HTMLDivElement | null>;
  dataTestId?: string;
  active?: boolean;
}

// ponytail: CSS zoom property is non-standard in Firefox. Upgrade: use CSS transform scale with width/height compensation if Firefox support is needed.
export function ZoomWrapper({
  children,
  className = "scroll",
  style,
  contentStyle,
  onScroll,
  containerRef,
  dataTestId,
  active = true,
}: ZoomWrapperProps) {
  const [zoom, setZoom] = useState(1);
  const fallbackRef = useRef<HTMLDivElement>(null);
  const ref = containerRef ?? fallbackRef;

  useZoomGestures(ref, {
    zoom,
    setZoom,
    min: 0.5,
    max: 3.0,
    fit: 1,
    enabled: active,
    skipDoubleClick: true,
  });

  return (
    <div
      ref={ref}
      className={className}
      style={{ touchAction: "pan-x pan-y", ...style }}
      onScroll={onScroll}
      data-testid={dataTestId}
    >
      <div className="zoom-content" style={{ zoom, ...contentStyle }}>
        {typeof children === "function" ? children(zoom) : children}
      </div>
    </div>
  );
}
