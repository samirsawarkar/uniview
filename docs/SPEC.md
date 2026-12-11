# UniView V1 specification

UniView opens common files in one simple, Chrome-like app on Windows, macOS, Android and iOS, fully offline.

Decision record: Obsidian `uniview/decisions/20261023T061049567396Z-d3f9d814` (Electron + Capacitor behind a ShellBridge; Tauri gate before signing).

## Goals and measures

| Goal | Measure (V1 target) |
|---|---|
| Format coverage | Every file opens in a readable view. Unknown or broken files fall back to text or hex, never a blank screen or crash. |
| Fast access | Cold app start to interactive under 1.5 s on desktop. Warm open-to-first-view p50 under 300 ms for files under 5 MB (`npm run bench`). |
| Offline | No network request is possible: CSP `connect-src` excludes remote hosts and Electron blocks every non-app request. No telemetry. |
| Simplicity | Open by drag-and-drop, the Open button, double-click (file association) or the share sheet. One tab per file, one omnibox. |

## Architecture

```
src/core      Shell-agnostic logic: types, detection, parsers (PPTX, EPUB, ZIP), utilities. No DOM framework imports.
src/viewers   React viewers, one per format family, lazily loaded.
src/ui        Chrome-like shell: tab strip, omnibox, home page, error boundary.
src/shells    ShellBridge implementations: web (also used by Capacitor), electron (preload API client).
electron/     Electron main and preload (plain ESM/CJS) plus testable lib/ modules.
android/      Capacitor Android project (generated, then patched for VIEW/SEND intents).
```

Fence rule (enforced by `tests/fence.test.ts`): nothing under `src/core`, `src/viewers` or `src/ui` imports `electron`, `@capacitor/*` or `@tauri-apps/*`. Only `src/shells/*` may.

## Interfaces

```ts
interface FileSource {
  id: string;                 // stable per open
  name: string;               // display name with extension
  size: number;               // bytes, -1 if unknown
  mimeHint?: string;          // from the OS, if any
  path?: string;              // desktop absolute path, if any
  readAll(signal?: AbortSignal): Promise<ArrayBuffer>;
  readRange(start: number, end: number, signal?: AbortSignal): Promise<ArrayBuffer>; // [start, end)
  url(): Promise<string>;     // streamable URL for media (blob: or uniview-file:)
  release(): void;            // free blob URLs and handles
}

interface ShellBridge {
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
  /** Enter or leave whole-app full screen: native window on desktop, the Fullscreen API on web and phone. */
  setFullScreen?(on: boolean): Promise<void>;
  /** Follow full-screen changes made outside the renderer (menu, OS shortcut, Windows key + Up). */
  onFullScreenChange?(cb: (on: boolean) => void): () => void;
}
```

Errors are typed: `UnsupportedFormatError`, `CorruptFileError(reason)`, `TooLargeError(limit)`, `AccessDeniedError`. Viewers throw; the tab's error boundary shows the reason and offers the text/hex fallback.

## Format detection (`src/core/detect.ts`)

`detect(name, head: Uint8Array /* first 64 KB */, size, mimeHint?) => { kind, subtype, confidence }`.
Order: magic bytes, then container inspection (ZIP: `[Content_Types].xml` parts and `mimetype`), then extension, then a text heuristic (valid UTF-8/UTF-16 with BOM, no NUL in the first 8 KB). Signature beats extension when they disagree.

| kind | Detected by | Viewer |
|---|---|---|
| pdf | `%PDF-` | pdf.js 6.4 (canvas, lazy pages, find, zoom) |
| image | PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, SVG text | `<img>` with zoom, pan, rotate |
| tiff | `II*\0` / `MM\0*` | UTIF2 decode to canvas |
| video / audio | ftyp, EBML, OGG, RIFF WAVE, ID3, fLaC, extension | HTML5 media (OS decoders); clear message if a codec is unsupported |
| docx | ZIP + `word/document.xml` | docx-preview (Apache-2.0) |
| xlsx / xls / ods / csv | ZIP + `xl/workbook.xml`, CFB + Workbook stream, `.csv`/`.tsv` | SheetJS CE 0.20.3, virtualized grid, sheet tabs |
| pptx | ZIP + `ppt/presentation.xml` | UniView's own OOXML renderer (shapes, text, images, tables, groups, placeholders inherited from layout and master), embedded thumbnail first. Pure permissive; the optional second PowerPoint engine is deferred to V1.1 as an isolated chunk. |
| epub | ZIP + `mimetype` = `application/epub+zip` | UniView's own reader: spine, TOC, sanitized chapters in a script-less sandboxed iframe |
| zip | ZIP otherwise | entry list; any entry opens in a new tab |
| markdown | `.md` family | marked + DOMPurify |
| json | `.json` or leading `{`/`[` that parses | pretty-printed, collapsible tree for under 5 MB |
| text / code | text heuristic | highlight.js (common languages), paged 2 MB at a time |
| font | `wOFF`, `wOF2`, `OTTO`, TrueType | FontFace preview with sample text and glyph grid |
| legacy-office | CFB (`D0 CF 11 E0`) not a workbook | message: legacy .doc/.ppt, text extraction preview |
| binary | everything else | hex + ASCII view, paged |

Limits: files over 2 GB stream (media) or page (text/hex). In-memory parsers refuse above 512 MB with `TooLargeError` and offer hex.

## UI

- Tab strip: favicon by kind, title, close (middle-click too), `+` new tab = home. Ctrl+T, Ctrl+W, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+1..9.
- Omnibox: shows the path or name of the active tab. Typing filters recent files and open tabs; Enter opens the selected entry.
- Home: drop zone, Open button, recent files (desktop reopens by the opaque id its session record holds; web/mobile list names only). Drops go through the preload's `openFile(file)`; session tabs restore by `restoreId`.
- Drag-and-drop anywhere opens each file in a new tab. Ctrl+O opens the picker.
- Full screen (F11, or the button next to Open, or View > Full screen): the desktop window covers the screen with no title bar, and the tab strip and app header are hidden so only the active viewer shows. Viewer toolbars slide away after 2.5 s without mouse movement and return on mouse move or keyboard focus. Esc leaves full screen after any open dialog, menu, find bar, presenter or player full screen has closed; closing the last tab also leaves it. The mode is not remembered across launches.
- Theme follows the system (light/dark).

## Electron security

`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`. App served from the `uniview://app/` scheme. Files served from `uniview-file://<token>` with HTTP range support, only for paths the user granted (picker, drop, argv/file association, recent list confirmed by the user). Every other request is cancelled. `will-navigate` and `window.open` are denied. Single instance; second-instance argv opens files in tabs. IPC channels are allow-listed and validate their arguments. `uniview:set-full-screen` takes only a boolean, is accepted only from the app frame, and acts only on the sender's own `BrowserWindow`; `enter-full-screen` and `leave-full-screen` are reported back on `uniview:full-screen-changed`.

## Packaging and Agent Integration

- Desktop packaging via electron-builder (`electron-builder.json`).
- CLI client: `UniView open <files>...` runs early in the GUI executable and communicates with the running app or cold-starts it.
- MCP stdio server: because Electron's GUI executable on Windows closes stdin in the main process, stdio MCP cannot run directly via `UniView.exe --mcp`. Instead, the MCP server runs via `ELECTRON_RUN_AS_NODE=1 UniView.exe resources/app.asar/electron/mcp-entry.mjs` or the bundled launcher `resources/uniview-mcp.cmd` (shipped via extraResources). Invoking `UniView.exe --mcp` writes an explanatory error message to stderr and exits with code 2 (CTO decision 2026-10-25).

## Tests

- Unit (vitest): detection table, PPTX parser, EPUB parser, ZIP listing, CSV/XLSX adapter, text heuristic, hex formatter, Electron path grants and range parsing, fence.
- E2E (Playwright, web build): open each fixture via the file input and assert visible content; tab keyboard flow; corrupt file falls back to hex.
- Electron smoke (Playwright `_electron`): window loads, opens a fixture from argv, a remote fetch is blocked.
- Fixtures are generated by `scripts/make-fixtures.mjs`, so no third-party binaries are checked in.
- Benchmark: `npm run bench` reports open-to-first-view per fixture (p50/p95).
