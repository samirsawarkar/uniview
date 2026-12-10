import { createElement, lazy, useMemo, type ComponentType, type LazyExoticComponent } from "react";
import type { FileSource, FormatKind } from "../core/types";
import { getBridge } from "../shells";
import { createMediaServices } from "./media/desktop-services";
import type { ViewerProps } from "./types";

type Lazy = LazyExoticComponent<ComponentType<ViewerProps>>;

// Each viewer is its own chunk, so startup loads none of pdf.js, SheetJS or highlight.js.
const pdf = lazy(() => import("./PdfViewer"));
const image = lazy(() => import("./ImageViewer"));
const tiff = lazy(() => import("./TiffViewer"));
const media = lazy(async () => {
  const { default: MediaViewer } = await import("./MediaViewer");
  const WiredMediaViewer = (props: ViewerProps) => {
    const bridge = getBridge();
    const baseServices = useMemo(() => createMediaServices(bridge), [bridge]);
    const origSource = props.source;
    const wrappedSource = useMemo<FileSource>(() => {
      const needsStream = (baseServices as { needsStream?: (s: FileSource) => Promise<boolean> }).needsStream;
      if (!bridge.media || origSource.remote || !needsStream) return origSource;
      return {
        ...origSource,
        url: async () => ((await needsStream(origSource)) ? "blob:uniview://app/remux-trigger" : origSource.url()),
      };
    }, [origSource, bridge.media, baseServices]);
    const services = useMemo(() => {
      if (wrappedSource === origSource) return baseServices;
      const unwrap = (s: FileSource) => (s === wrappedSource ? origSource : s);
      return {
        info: (s: FileSource) => baseServices.info(unwrap(s)),
        subtitles: (s: FileSource) => baseServices.subtitles(unwrap(s)),
        loadSubtitle: (s: FileSource, id: string) => baseServices.loadSubtitle(unwrap(s), id),
        pickSubtitle: () => baseServices.pickSubtitle(),
        playlist: (s: FileSource) => baseServices.playlist(unwrap(s)),
        resume: baseServices.resume,
        stream: baseServices.stream ? (s: FileSource, opts: { start: number; audioTrack?: number }) => baseServices.stream!(unwrap(s), opts) : undefined,
        reveal: baseServices.reveal ? (s: FileSource) => baseServices.reveal!(unwrap(s)) : undefined,
      };
    }, [baseServices, origSource, wrappedSource]);
    return createElement(MediaViewer, { ...props, source: wrappedSource, services });
  };
  return { default: WiredMediaViewer };
});
const docx = lazy(() => import("./DocxViewer"));
const sheet = lazy(() => import("./SheetViewer"));
const pptx = lazy(() => import("./PptxViewer"));
const epub = lazy(() => import("./EpubViewer"));
const zip = lazy(() => import("./ZipViewer"));
const markdown = lazy(() => import("./MarkdownViewer"));
const json = lazy(() => import("./JsonViewer"));
const viewspec = lazy(() => import("./ViewSpecViewer"));
const receipt = lazy(() => import("./ReceiptViewer"));
const text = lazy(() => import("./TextViewer"));
const font = lazy(() => import("./FontViewer"));
const legacy = lazy(() => import("./LegacyOfficeViewer"));
export const HexViewer = lazy(() => import("./HexViewer"));
export const TextViewer = text;

export const VIEWERS: Record<FormatKind, Lazy> = {
  pdf, image, tiff, video: media, audio: media, docx, sheet, pptx, epub, zip, markdown, json, viewspec, receipt, text, font,
  "legacy-office": legacy, binary: HexViewer,
};

/** Warm the chunk for a kind so the first open of that type is faster. */
export function preload(kind: FormatKind): void {
  const loaders: Partial<Record<FormatKind, () => Promise<unknown>>> = {
    pdf: () => import("./PdfViewer"), docx: () => import("./DocxViewer"), sheet: () => import("./SheetViewer"),
    pptx: () => import("./PptxViewer"), text: () => import("./TextViewer"), image: () => import("./ImageViewer"),
  };
  void loaders[kind]?.().catch(() => {});
}
