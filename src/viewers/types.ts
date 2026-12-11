import type { Detection, FileSource, FormatKind } from "../core/types";

export interface ViewerProps {
  source: FileSource;
  detection: Detection;
  /** Call once the first meaningful content is on screen (used for time-to-first-view). */
  onReady: () => void;
  /** Open more files in new tabs (archive entries). */
  onOpen: (files: FileSource[]) => void;
  /** This viewer's tab is the visible one; default true. */
  active?: boolean;
  /** The whole app is in full screen (native window or Fullscreen API). */
  appFullScreen?: boolean;
  /** Enter or leave whole-app full screen; the video player follows it. */
  onToggleAppFullScreen?: () => void;
  /** Show this tab with another viewer. */
  onFallback?: (kind: FormatKind) => void;
}

/** Size above which in-memory parsers refuse and offer the hex view instead. */
export const MAX_IN_MEMORY = 512 * 1024 * 1024;
