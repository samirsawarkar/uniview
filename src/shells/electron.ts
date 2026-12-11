import type {
  FileSource,
  RemoteTransport,
  ShareApi,
  ShellBridge,
  MediaBridge,
  MediaBridgeInfo,
  MediaBridgeSubtitleTrack,
  MediaBridgeStreamInfo,
  AgentSessionInfo,
  EnrolledClientInfo,
  AgentActivityEntry,
  AgentsListResult,
  AgentsRevokeParams,
  AgentsRevokeResult,
  AgentsActivityParams,
  AgentsActivityResult,
  AgentsApi,
} from "../core/types";
import type { Receipt, Decision, FileState } from "../../shared/receipt.d.mts";
import { AccessDeniedError } from "../core/errors";
import { nextId } from "./sources";

export type {
  AgentSessionInfo,
  EnrolledClientInfo,
  AgentActivityEntry,
  AgentsListResult,
  AgentsRevokeParams,
  AgentsRevokeResult,
  AgentsActivityParams,
  AgentsActivityResult,
  AgentsApi,
};

/**
 * A receipt is named by the opaque grant token of a file the person opened (see grantTokenOf); main resolves
 * it to a path itself. The renderer never sends a path. `receiptBytes` is for receipts that have no file.
 */
export interface ReviewOpenParams {
  receiptToken?: string;
  receiptBytes?: Uint8Array;
}

/** A validation problem in a receipt, as main reports it: fixed wording, never file content. */
export interface ReviewValidationError {
  code: string;
  path: string;
  message: string;
}

export interface ReviewOpenResult {
  ok: boolean;
  reviewId?: string;
  receiptDigest?: string;
  receipt?: Receipt;
  files?: Array<{ path: string; expectedSha256: string; observedSha256: string | null; state: FileState }>;
  verifiedAt?: string;
  error?: string;
  code?: string;
  errors?: ReviewValidationError[];
}

export interface ReviewDecideParams {
  reviewId: string;
  decision: "approved" | "changes_requested";
  comment?: string;
}

export interface ReviewDecideResult {
  ok: boolean;
  decision?: Decision;
  code?: string;
  message?: string;
  current?: Array<{ path: string; expectedSha256: string; observedSha256: string | null; state: FileState }>;
  verifiedAt?: string;
  error?: string;
  sidecarConflict?: boolean;
}

export interface ReviewApi {
  open(params: ReviewOpenParams): Promise<ReviewOpenResult>;
  decide(params: ReviewDecideParams): Promise<ReviewDecideResult>;
  dismiss(reviewId: string): Promise<{ ok: boolean; dismissed?: boolean; error?: string }>;
  refresh(reviewId: string): Promise<{ ok: boolean; files?: Array<{ path: string; expectedSha256: string; observedSha256: string | null; state: FileState }>; verifiedAt?: string; error?: string }>;
}

export interface AgentConnectClientStatus {
  installed: boolean;
  connected: boolean;
  stale: boolean;
}

export interface AgentConnectStatusResult {
  ok: boolean;
  error?: string;
  claude?: AgentConnectClientStatus;
  codex?: AgentConnectClientStatus;
}

export interface AgentConnectResult {
  ok: boolean;
  error?: string;
}

/** What electron/preload.cjs exposes on window.uniview. Keep in sync with the preload. */
export interface ElectronApi {
  pickFiles(): Promise<GrantedFile[]>;
  /** Open a file the main process recorded earlier; the renderer only holds the opaque id. */
  openRecent?(id: string): Promise<GrantedFile>;
  restoreSession?(id: string): Promise<GrantedFile>;
  /** Confirm a listed media sibling as opened; main checks its provenance and returns its restore id. */
  openToken?(token: string): Promise<GrantedFile>;
  sessionMissing?(ids: string[]): Promise<string[]>;
  /** Resolve a real OS File in the preload and open it; main refuses a File the page built in JS. */
  openFile?(file: File): Promise<GrantedFile[]>;
  openDropped?(files: File[]): Promise<GrantedFile[]>;
  windowSession?: { id: string; restore: boolean };
  readRange(token: string, start: number, end: number, scopeId?: string): Promise<ArrayBuffer>;
  reveal(token: string): void;
  onOpenFiles(cb: (files: GrantedFile[]) => void): () => void;
  ready(): void;
  newWindow?(): void;
  tabClosed?(scopeId: string): void;
  thumbnail(token: string, size: number, scopeId?: string): Promise<Uint8Array | null>;
  fileIcon?(token: string, size?: "small" | "normal" | "large", scopeId?: string): Promise<Uint8Array | null>;
  media?: {
    info(token: string, scopeId?: string, caps?: Record<string, boolean>): Promise<MediaBridgeInfo | null>;
    siblings(token: string): Promise<GrantedFile[]>;
    subtitles(token: string): Promise<MediaBridgeSubtitleTrack[]>;
    subtitleEmbedded(token: string, index: number, scopeId?: string): Promise<string | null>;
    stream(token: string, opts: { start?: number; audioIndex?: number; caps: Record<string, boolean>; scopeId?: string }): Promise<MediaBridgeStreamInfo | null>;
    pickSubtitle(): Promise<{ label: string; text: string } | null>;
  };
  share: ShareApi;
  remotePost(host: string, port: number, path: string, body: Uint8Array, type: string, timeoutMs?: number): Promise<{ status: number; body: Uint8Array }>;
  review?: ReviewApi;
  agents?: AgentsApi;
  connectStatus?(): Promise<AgentConnectStatusResult>;
  connect?(client: "claude" | "codex" | string): Promise<AgentConnectResult>;
  disconnect?(client: "claude" | "codex" | string): Promise<AgentConnectResult>;
  onOpenAgents?(cb: () => void): () => void;
  onOpenShare?(cb: () => void): () => void;
  onTheme?(cb: (theme: string) => void): () => void;
  /** Whole-window full screen on the window this page belongs to. */
  setFullScreen?(on: boolean): Promise<void>;
  onFullScreenChange?(cb: (on: boolean) => void): () => void;
  sendMessage?(args: { sessionId: string; text: string; documentPath?: string }): Promise<{ ok: boolean; error?: string }>;
  endSession?(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  onAgentMessage?(cb: (msg: { sessionId: string; text: string }) => void): () => void;
  onAgentSessionState?(cb: (state: { sessionId: string; state: string }) => void): () => void;
  onAgentShowView?(cb: (item: any) => void): () => void;
  onAgentShowReview?(cb: (item: any) => void): () => void;
  onAgentCloseTab?(cb: (scopeId: string) => void): () => void;
  reopenAgent?(scopeId: string, token: string): Promise<GrantedFile>;
  viewGrant?(scopeId: string, path: string): Promise<GrantedFile>;
}

export interface GrantedFile {
  token: string;
  name: string;
  path: string;
  size: number;
  scopeId?: string;
  sessionId?: string;
  /** Set by the main process for files recorded in its session store. */
  restoreId?: string;
  /** A media sibling of a user-opened file; main records it only when the user opens it as a tab. */
  sibling?: boolean;
}

export function hasElectronApi(): boolean {
  return typeof window !== "undefined" && !!(window as unknown as { uniview?: ElectronApi }).uniview;
}

function api(): ElectronApi {
  return (window as unknown as { uniview: ElectronApi }).uniview;
}

const tokens = new WeakMap<FileSource, string>();
const scopes = new WeakMap<FileSource, string>();

/** The grant token of a file the person opened on this computer; undefined for any other source. */
export function grantTokenOf(source: FileSource): string | undefined {
  return tokens.get(source);
}

/** The scopeId of an agent file opened on this computer; undefined for any other source. */
export function scopeIdOf(source: FileSource): string | undefined {
  return scopes.get(source) ?? (source as any).scopeId;
}

/** Associates a grant token with a file source (e.g. in tests or when creating from a granted file). */
export function attachGrantToken(source: FileSource, token: string): void {
  tokens.set(source, token);
}

export function toSource(f: GrantedFile, ownsScope = true): FileSource {
  const read = async (start: number, end: number, signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      return await api().readRange(f.token, start, end, f.scopeId);
    } catch (err) {
      throw new AccessDeniedError((err as Error).message);
    }
  };
  const source: FileSource = {
    id: nextId(),
    name: f.name,
    size: f.size,
    path: f.path,
    ...(f.restoreId && !f.scopeId ? { restoreId: f.restoreId } : {}),
    ...(f.sibling && !f.scopeId ? { sibling: true } : {}),
    readAll: async (signal) => {
      if (f.scopeId && typeof fetch === "function") {
        try {
          const u = await source.url();
          const res = await fetch(u, { signal });
          if (res.ok) {
            return await res.arrayBuffer();
          }
        } catch {}
      }
      return read(0, f.size, signal);
    },
    readRange: read,
    // Served by the main process with HTTP range support, so media streams instead of loading whole.
    url: async () =>
      f.scopeId
        ? `uniview-file://${f.token}/${encodeURIComponent(f.name)}?scope=${encodeURIComponent(f.scopeId)}`
        : `uniview-file://${f.token}/${encodeURIComponent(f.name)}`,
    release() {
      if (ownsScope && f.scopeId && hasElectronApi()) {
        try {
          api().tabClosed?.(f.scopeId);
        } catch {}
      }
    },
    reopen: async () => {
      if (f.scopeId) {
        if (api().reopenAgent) {
          return toSource(await api().reopenAgent!(f.scopeId, f.token), false);
        }
        return toSource(f, false);
      }
      // A reopen keeps the file's restore id: a fresh grant outside main's record would fall out of the session.
      if (f.restoreId && api().restoreSession) {
        try {
          return toSource(await api().restoreSession!(f.restoreId));
        } catch {}
      }
      // A media sibling is not restorable until the user opens it as a tab; main confirms it here, never by path.
      if (api().openToken) {
        try {
          const granted = await api().openToken!(f.token);
          if (granted?.restoreId) return toSource(granted);
        } catch {}
      }
      return toSource(f, false);
    },
  };
  tokens.set(source, f.token);
  if (f.scopeId) {
    scopes.set(source, f.scopeId);
    (source as any).scopeId = f.scopeId;
  }
  if (f.sessionId) {
    (source as any).sessionId = f.sessionId;
  }
  return source;
}

export function createElectronBridge(): ShellBridge {
  const remoteTransport: RemoteTransport = (host, port, path, body, type, opts) => api().remotePost(host, port, path, body, type, opts?.timeoutMs);
  const mediaApi = api().media;
  const media: MediaBridge | undefined = mediaApi
    ? {
        info: async (source, caps) => {
          if (source.remote) return null;
          const token = tokens.get(source);
          if (!token) return null;
          return mediaApi.info(token, scopeIdOf(source), caps);
        },
        siblings: async (source) => {
          if (source.remote || scopeIdOf(source)) return [];
          const token = tokens.get(source);
          if (!token) return [];
          const list = await mediaApi.siblings(token);
          return list.map((f) => toSource(f));
        },
        subtitles: async (source) => {
          if (source.remote) return [];
          const token = tokens.get(source);
          if (!token) return [];
          return mediaApi.subtitles(token);
        },
        loadSubtitleBytes: async (track) => {
          if (!track.token || typeof track.size !== "number") return new ArrayBuffer(0);
          return api().readRange(track.token, 0, Math.min(track.size, 20 * 1024 * 1024 + 1));
        },
        loadEmbeddedSubtitle: async (source, index) => {
          if (source.remote) return null;
          const token = tokens.get(source);
          if (!token) return null;
          return mediaApi.subtitleEmbedded(token, index, scopeIdOf(source));
        },
        pickSubtitle: () => mediaApi.pickSubtitle(),
        stream: async (source, opts) => {
          if (source.remote) return null;
          const token = tokens.get(source);
          if (!token) return null;
          return mediaApi.stream(token, { ...opts, scopeId: scopeIdOf(source) });
        },
      }
    : undefined;

  return {
    kind: "electron",
    remoteTransport,
    share: api().share,
    agents: api().agents,
    canScanQr: false,
    thumbnail: async (source, size) => {
      const token = tokens.get(source);
      if (!token) return null;
      const scopeId = scopeIdOf(source);
      const png = await api().thumbnail(token, size, scopeId).catch(() => null);
      return png ? new Blob([png as BlobPart], { type: "image/png" }) : null;
    },
    fileIcon: async (source, size = "normal") => {
      if (source.remote) return null;
      const token = tokens.get(source);
      if (!token || !api().fileIcon) return null;
      const scopeId = scopeIdOf(source);
      const png = await api().fileIcon!(token, size, scopeId).catch(() => null);
      return png ? new Blob([png as BlobPart], { type: "image/png" }) : null;
    },
    media,
    pickFiles: async () => (await api().pickFiles()).map((f) => toSource(f)),
    openRecent: api().openRecent ? async (id) => toSource(await api().openRecent!(id)) : undefined,
    restoreSession: api().restoreSession ? async (id) => toSource(await api().restoreSession!(id)) : undefined,
    openToken: async (source) => {
      if (source.remote || scopeIdOf(source)) return undefined;
      const token = tokens.get(source);
      if (!token || !api().openToken) return undefined;
      try {
        return (await api().openToken!(token)).restoreId;
      } catch {
        return undefined;
      }
    },
    sessionMissing: async (ids) => (api().sessionMissing ? api().sessionMissing!(ids) : []),
    openFile: async (file) => (api().openFile ? (await api().openFile!(file)).map((f) => toSource(f)) : []),
    openDropped: async (files) =>
      api().openDropped ? (await api().openDropped!(files)).map((f) => toSource(f)) : [],
    windowSession: api().windowSession ?? { id: "main", restore: true },
    onExternalOpen: (cb) => api().onOpenFiles((files) => cb(files.map((f) => toSource(f)))),
    setFullScreen: api().setFullScreen ? (on) => api().setFullScreen!(on === true) : undefined,
    onFullScreenChange: api().onFullScreenChange
      ? (cb) => api().onFullScreenChange!((on) => cb(on === true))
      : undefined,
    revealInFolder: (source) => {
      const token = tokens.get(source);
      if (token) api().reveal(token);
    },
  };
}
