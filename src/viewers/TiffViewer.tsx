import { useEffect, useMemo, useRef, useState } from "react";
import * as UTIF from "utif2";
import { CorruptFileError } from "../core/errors";
import { Loading, readAllChecked, useLoad } from "./common";
import { ZoomStage } from "./ImageViewer";
import "./image/image.css";
import type { ViewerProps } from "./types";

/** Largest page UniView decodes: 64 megapixels is 256 MB of RGBA. */
export const MAX_TIFF_PIXELS = 64 * 1024 * 1024;
const MAX_PAGES = 200;

interface Page {
  width: number;
  height: number;
  ifd: UTIF.IFD;
}

/** Detect BigTIFF header (II+\\0 or MM\\0+). */
export function isBigTiff(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 4) return false;
  const b = new Uint8Array(buf, 0, 4);
  return (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2b && b[3] === 0x00)
    || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2b);
}

/** Page dimensions from the TIFF tags, read before anything is decoded or allocated. */
export function tiffPages(buf: ArrayBuffer): Page[] {
  if (isBigTiff(buf)) {
    throw new CorruptFileError("BigTIFF (>4 GB) is not supported by this decoder.");
  }
  let ifds: UTIF.IFD[];
  try {
    ifds = UTIF.decode(buf);
  } catch (err) {
    throw new CorruptFileError(`This TIFF could not be read: ${(err as Error).message}`);
  }
  const pages: Page[] = [];
  for (const ifd of ifds.slice(0, MAX_PAGES)) {
    const tag = (n: string) => (ifd[n] as number[] | undefined)?.[0] ?? 0;
    const width = tag("t256");
    const height = tag("t257");
    if (width > 0 && height > 0) pages.push({ width, height, ifd });
  }
  if (!pages.length) throw new CorruptFileError("This TIFF has no image pages.");
  return pages;
}

/** Decode one page, refusing sizes that would exhaust memory. */
export function decodeTiffPage(buf: ArrayBuffer, page: Page): Uint8Array {
  if (page.width * page.height > MAX_TIFF_PIXELS) {
    throw new CorruptFileError(`This TIFF page is ${page.width} × ${page.height} pixels, larger than the 64-megapixel limit UniView decodes.`);
  }
  try {
    UTIF.decodeImage(buf, page.ifd);
    return UTIF.toRGBA8(page.ifd);
  } catch (err) {
    throw new CorruptFileError(`This TIFF page could not be decoded: ${(err as Error).message}`);
  }
}

export default function TiffViewer({ source, onReady, active = true, onFallback }: ViewerProps) {
  const data = useLoad(async (signal) => {
    const buf = await readAllChecked(source, signal, 256 * 1024 * 1024);
    if (isBigTiff(buf)) return { bigTiff: true as const, buf, pages: [] as Page[] };
    return { bigTiff: false as const, buf, pages: tiffPages(buf) };
  }, [source]);
  const [index, setIndex] = useState(0);

  const pageCount = data && !data.bigTiff ? data.pages.length : 0;
  useEffect(() => {
    if (!active || pageCount <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "PageDown" || e.key === "ArrowRight") {
        e.preventDefault();
        setIndex((i) => Math.min(pageCount - 1, i + 1));
      } else if (e.key === "PageUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, pageCount]);

  // Only the visible page is decoded, off the render path with a yield; switching pages releases the previous one.
  const [decoded, setDecoded] = useState<{ rgba: Uint8Array | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!data || data.bigTiff) {
      setDecoded(null);
      return;
    }
    let cancelled = false;
    setDecoded(null);
    const id = window.setTimeout(() => {
      if (cancelled) return;
      try {
        const rgba = decodeTiffPage(data.buf, data.pages[Math.min(index, data.pages.length - 1)]!);
        if (!cancelled) setDecoded({ rgba, error: null });
      } catch (err) {
        if (!cancelled) setDecoded({ rgba: null, error: (err as Error).message });
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [data, index]);

  if (!data) return <Loading />;

  if (data.bigTiff || decoded?.error) {
    const msg = data.bigTiff ? "BigTIFF (>4 GB) is not supported by this decoder." : decoded!.error!;
    if (onFallback) {
      return (
        <div className="image-unsupported-card">
          <h3>{data.bigTiff ? "BigTIFF not supported" : "Could not decode TIFF"}</h3>
          <p>{msg}</p>
          <div className="image-unsupported-actions">
            <button onClick={() => onFallback("binary")}>View as hex</button>
          </div>
        </div>
      );
    }
    throw new CorruptFileError(msg);
  }

  if (!decoded?.rgba) return <Loading />;
  const page = data.pages[Math.min(index, data.pages.length - 1)]!;
  return (
    <div className="viewer column">
      {data.pages.length > 1 && (
        <div className="page-strip">
          {data.pages.map((_, i) => (
            <button key={i} className={i === index ? "active" : ""} onClick={() => setIndex(i)}>Page {i + 1}</button>
          ))}
        </div>
      )}
      <ZoomStage
        label={data.pages.length > 1 ? `TIFF · Page ${index + 1} of ${data.pages.length}` : "TIFF image"}
        natural={{ w: page.width, h: page.height }}
        onReady={onReady}
        active={active}
        render={(style) => <TiffCanvas width={page.width} height={page.height} rgba={decoded.rgba!} style={style} />}
      />
    </div>
  );
}

function TiffCanvas({ width, height, rgba, style }: { width: number; height: number; rgba: Uint8Array; style: React.CSSProperties }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    c.width = width;
    c.height = height;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    // View the decoded RGBA buffer without copying.
    const clamped = new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength);
    ctx.putImageData(new ImageData(clamped, width, height), 0, 0);
  }, [width, height, rgba]);
  return <canvas ref={ref} style={style} />;
}
