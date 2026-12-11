/** A file the user opened. Shells create these; viewers only read through them. */
export interface FileSource {
  id: string;
  name: string;
  /** Size in bytes, or -1 when unknown. */
  size: number;
  mimeHint?: string;
  /** Absolute desktop path, when the shell has one. */
  path?: string;
  /** Remote file reference when opened from a paired computer. */
  remote?: {
    hostId: string;
    rootId: string;
    rootName: string;
    path: string;
    mtime: number;
  };
  readAll(signal?: AbortSignal): Promise<ArrayBuffer>;
  /** Bytes in [start, end). */
  readRange(start: number, end: number, signal?: AbortSignal): Promise<ArrayBuffer>;
  /** A URL media elements can stream from (blob: or uniview-file:). */
  url(): Promise<string>;
  release(): void;
  /** A fresh source for the same file with its current size; absent when the shell cannot reopen it. */
  reopen?(): Promise<FileSource>;
  /** Opaque id the desktop shell's own session record knows this file by; absent for anything not restorable. */
  restoreId?: string;
  /** A media sibling of a file the user opened; main confirms it when the user opens it as a tab. */
  sibling?: boolean;
}

export interface MediaBridgeInfo {
  duration?: number;
  chapters: { start: number; end: number; title: string }[];
  audioTracks: { id: number; label: string }[];
  subtitleTracks?: { index: number; label: string; language?: string }[];
  stats: Record<string, string>;
  cover?: string;
  planMode?: "direct" | "remux" | "transcode" | "unsupported";
}

export interface MediaBridgeSubtitleTrack {
  id: string;
  label: string;
  language?: string;
  kind: "sidecar" | "embedded";
  token?: string;
  name?: string;
  size?: number;
}

export interface MediaBridgeStreamOpts {
  start?: number;
  audioIndex?: number;
  caps: Record<string, boolean>;
}

export interface MediaBridgeStreamInfo {
  url: string;
  startOffset: number;
  duration: number;
  mode: "remux" | "transcode";
}

export interface MediaBridge {
  info(source: FileSource, caps?: Record<string, boolean>): Promise<MediaBridgeInfo | null>;
  siblings(source: FileSource): Promise<FileSource[]>;
  subtitles(source: FileSource): Promise<MediaBridgeSubtitleTrack[]>;
  loadSubtitleBytes(track: MediaBridgeSubtitleTrack): Promise<ArrayBuffer>;
  loadEmbeddedSubtitle(source: FileSource, index: number): Promise<string | null>;
  pickSubtitle(): Promise<{ label: string; text: string } | null>;
  stream(source: FileSource, opts: MediaBridgeStreamOpts): Promise<MediaBridgeStreamInfo | null>;
}

export interface ShellBridge {
  kind: "web" | "electron" | "capacitor";
  pickFiles(): Promise<FileSource[]>;
  /** Open a file from the main process's own record (recent files); only opaque ids it handed out work. */
  openRecent?(id: string): Promise<FileSource>;
  /** Reopen a file from the last session by its restoreId; rejects for ids the shell did not record. */
  restoreSession?(id: string): Promise<FileSource>;
  /** Confirm a media sibling the user opened; returns its restoreId when main trusts its provenance. */
  openToken?(source: FileSource): Promise<string | undefined>;
  /** Which saved restore ids point at files that no longer exist (stat only, no grants). */
  sessionMissing?(ids: string[]): Promise<string[]>;
  /** Open one OS File the person chose; the desktop preload resolves its real disk path. */
  openFile?(file: File): Promise<FileSource[]>;
  /** Open OS-dropped File handles that the preload resolved to real paths (desktop only). */
  openDropped?(files: File[]): Promise<FileSource[]>;
  /** This window's session slot; only the first window restores the previous session. */
  windowSession?: { id: string; restore: boolean };
  onExternalOpen(cb: (files: FileSource[]) => void): () => void;
  onExternalOpenError?(cb: (message: string) => void): () => void;
  revealInFolder?(source: FileSource): void;
  /** An OS thumbnail for a local file, when the platform has a thumbnailer. */
  thumbnail?(source: FileSource, size: number): Promise<Blob | null>;
  /** Real OS file icon as PNG bytes, when the shell can provide one. */
  fileIcon?(source: FileSource, size?: "small" | "normal" | "large"): Promise<Blob | null>;
  /** Native media capabilities (ffprobe, ffmpeg streaming, siblings, subtitles). */
  media?: MediaBridge;
  /** LAN transport to another computer's sharing service; absent where remote browsing is unavailable. */
  remoteTransport?: RemoteTransport;
  /** Sharing this computer with paired devices (desktop only). */
  share?: ShareApi;
  /** Agents panel API (desktop only). */
  agents?: AgentsApi;
  /** Whether a camera can be used to scan pairing QR codes. */
  canScanQr?: boolean;
  /** Enter or leave whole-app full screen: native window on desktop, the Fullscreen API elsewhere. */
  setFullScreen?(on: boolean): Promise<void>;
  /** Follow full-screen changes made outside the renderer (menu, OS shortcut, Alt+Up). */
  onFullScreenChange?(cb: (on: boolean) => void): () => void;
}

export type RemoteTransport = (
  host: string,
  port: number,
  path: string,
  body: Uint8Array,
  contentType: string,
  opts?: { timeoutMs?: number },
) => Promise<{ status: number; body: Uint8Array }>;

export interface SharedRoot {
  id: string;
  name: string;
  path: string;
}

export interface TrustedDevice {
  id: string;
  name: string;
  addedAt: number;
  lastSeen: number;
  connected: boolean;
}

export interface AccessLogEntry {
  at: number;
  device: string;
  action: string;
  path: string;
}

export interface ShareState {
  enabled: boolean;
  listening: boolean;
  port: number;
  addresses: string[];
  hostName: string;
  roots: SharedRoot[];
  devices: TrustedDevice[];
  offer: { text: string; expiresAt: number } | null;
  log: AccessLogEntry[];
}

export interface ShareApi {
  state(): Promise<ShareState>;
  setEnabled(on: boolean): Promise<ShareState>;
  /** Native folder picker. Returns the chosen path, or null when cancelled. */
  pickFolder(): Promise<string | null>;
  syncthing(): Promise<{ found: boolean; folders: { label: string; path: string }[] }>;
  /** Share a folder the user just picked (after the permission screen). */
  addRoot(path: string, name?: string): Promise<ShareState>;
  removeRoot(id: string): Promise<ShareState>;
  removeDevice(id: string): Promise<ShareState>;
  offer(): Promise<{ text: string; expiresAt: number }>;
  cancelOffer(): Promise<ShareState>;
  onChanged(cb: (state: ShareState) => void): () => void;
}

export interface AgentSessionInfo {
  sessionId: string;
  kind: string;
  client: { name: string; version: string };
  approval: string;
  clientId: string | null;
  openedAt: string;
  pendingReviews: number;
  openTabs?: number;
}

export interface EnrolledClientInfo {
  clientId: string;
  name: string;
  enrolledAt: string;
}

export interface AgentActivityEntry {
  at: string;
  type: string;
  sessionId?: string;
  client?: string;
  detail?: string;
}

export interface AgentsListResult {
  ok: boolean;
  sessions?: AgentSessionInfo[];
  clients?: EnrolledClientInfo[];
  activity?: AgentActivityEntry[];
  error?: string;
  code?: string;
}

export interface AgentsRevokeParams {
  clientId: string;
}

export interface AgentsRevokeResult {
  ok: boolean;
  removed?: boolean;
  sessionsClosed?: number;
  error?: string;
  code?: string;
}

export interface AgentsActivityParams {
  limit?: number;
}

export interface AgentsActivityResult {
  ok: boolean;
  activity?: AgentActivityEntry[];
  error?: string;
  code?: string;
}

export interface AgentsApi {
  list(): Promise<AgentsListResult>;
  revoke(params: string | AgentsRevokeParams): Promise<AgentsRevokeResult>;
  activity(params?: number | AgentsActivityParams): Promise<AgentsActivityResult>;
}

export type FormatKind =
  | "pdf"
  | "image"
  | "tiff"
  | "video"
  | "audio"
  | "docx"
  | "sheet"
  | "pptx"
  | "epub"
  | "zip"
  | "markdown"
  | "json"
  | "viewspec"
  | "receipt"
  | "text"
  | "font"
  | "legacy-office"
  | "binary";

export interface Detection {
  kind: FormatKind;
  /** Finer label shown to the user, e.g. "PNG image" or "Excel workbook". */
  label: string;
  /** Lower-case extension without the dot, or "". */
  ext: string;
  /** Highlight.js language for text and code, when known. */
  language?: string;
  /** How detection decided: signature beats container beats extension beats content. */
  by: "signature" | "container" | "extension" | "content";
}
