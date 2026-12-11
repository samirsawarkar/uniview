export interface InputEventLike {
  type?: string;
  key?: string;
  code?: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
  isAutoRepeat?: boolean;
  [key: string]: unknown;
}

export interface LiveWindowLike {
  isDestroyed?: () => boolean;
  [key: string]: unknown;
}

export interface FullScreenWindowLike {
  setFullScreen(on: boolean): void;
  isFullScreen?(): boolean;
  isMaximized?(): boolean;
  maximize?(): void;
  on(event: string, listener: () => void): void;
}

export function attachFullScreenRestore(window: FullScreenWindowLike): void;
export function createSetFullScreenHandler(deps: {
  BrowserWindow: { fromWebContents?: (sender: unknown) => FullScreenWindowLike | null };
  fromApp?: (event: unknown) => boolean;
}): (event: unknown, on: unknown) => void;
export function isNewWindowShortcut(input: unknown, platform?: string): boolean;
export function hasOtherLiveWindows(allWindows: unknown, currentWindow?: unknown): boolean;
export function shouldStopAppAgentsOnRenderProcessGone(allWindows: unknown, currentWindow?: unknown): boolean;
export function windowSessionArgs(index: number): { slot: string; restore: boolean; args: string[] };
