import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Detection, FileSource, FormatKind } from "../core/types";
import { blobSource } from "../shells/sources";
import { getBridge } from "../shells";
import { formatBytes } from "../core/errors";
import { TabView } from "./TabView";
import { FileIcon } from "./badges";
import { loadRecents, rememberRecent, forgetRecent, updateRecentIcon, type Recent } from "./recents";
import { captureRecentThumb, RecentThumb } from "./recent-thumbs";
import { TabStrip, type StripTab } from "./tabs/TabStrip";
import { moveTab } from "./tabs/tab-order";
import { dayBucket, relativeTime } from "./tabs/relative-time";
import { loadPinned, recentPinKey, savePinned } from "./tabs/pinned";
import { loadSession, saveSession, mergeSessionSlot, type SavedTab, type SavedSession } from "./session";
import "./app-shell.css";
import { SharingPanel } from "./remote/SharingPanel";
import { AgentsPanel } from "./AgentsPanel";
import { PairDialog } from "./remote/PairDialog";
import { RemoteBrowser, type RemoteLocation } from "./remote/RemoteBrowser";
import { forgetHost, loadHosts } from "../remote/store";
import { disconnect } from "../remote/connections";
import { reopenRemoteRecent } from "../remote/reopen-recent";
import type { HostRecord } from "../../shared/remote-client.mjs";
import logoUrl from "./assets/logo.png";
import { setTheme, type Theme } from "./theme";
import ReviewTab from "../viewers/ReviewTab";
import { scopeIdOf, hasElectronApi, type AgentConnectStatusResult } from "../shells/electron";
import { AgentBar, type AgentBarMessage } from "./AgentBar";
import { useFullScreen } from "./fullscreen";

const MAX_LINES_PER_SESSION = 200;

type Page = { kind: "sharing" } | { kind: "agents" } | { kind: "remote"; hostId: string; location: RemoteLocation };

interface Tab {
  id: string;
  source: FileSource | null; // null = home tab (or a page)
  detection?: Detection;
  page?: Page;
  scopeId?: string;
  agentReview?: any;
  agentSupplied?: boolean;
  sessionId?: string;
  /** A tab restored from the last session that has not been loaded yet; it loads when first activated. */
  restore?: SavedTab;
  /** This tab came from the saved session, so an external open of the same file reuses it. */
  restoredFromSession?: boolean;
}

/** Ctrl+Shift+T keeps the 10 most recently closed tabs. */
type ClosedEntry =
  | { kind: "page"; page: Page }
  | { kind: "reopen"; reopen: () => Promise<FileSource>; name: string };

const homeTab = (): Tab => ({ id: `home-${Math.random().toString(36).slice(2)}`, source: null });

/** A tab that shows Home: no file, no page, and not a saved tab still waiting to load. */
const isEmptyTab = (t: Tab) => !t.source && !t.page && !t.restore;

declare global {
  interface Window {
    __univiewMetrics?: { name: string; kind?: FormatKind; ms: number }[];
  }
}

export function App() {
  const bridge = useMemo(() => getBridge(), []);
  const [tabs, setTabs] = useState<Tab[]>(() => [homeTab()]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [activeId, setActiveId] = useState(() => tabs[0]!.id);
  const [dragging, setDragging] = useState(false);
  const [recents, setRecents] = useState<Recent[]>(() => loadRecents());
  const [notice, setNotice] = useState<string | null>(null);
  const [hosts, setHosts] = useState<HostRecord[]>(() => loadHosts());
  const [pairing, setPairing] = useState(false);
  const [sessionStates, setSessionStates] = useState<Record<string, string>>({});
  const [messagesBySession, setMessagesBySession] = useState<Record<string, AgentBarMessage[]>>({});
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [errorsBySession, setErrorsBySession] = useState<Record<string, string | null>>({});
  const [showOmnibox, setShowOmnibox] = useState(false);
  const [missingPaths, setMissingPaths] = useState<Set<string>>(() => new Set());
  const [sessionRestored, setSessionRestored] = useState(false);
  const restoreStarted = useRef(false);
  const closedTabs = useRef<ClosedEntry[]>([]);
  const dragDepth = useRef(0);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]!;
  const fullScreen = useFullScreen(bridge);
  const sessionSlot = bridge.windowSession?.id ?? "main";
  const restoreSessionOnLaunch = bridge.windowSession?.restore ?? true;

  /** A listed media sibling joins the session record only when main confirms the user opened it; listing a
   * folder's media never records anything by itself. */
  const recordRestorable = useCallback((f: FileSource) => {
    if (f.restoreId || !f.sibling || !bridge.openToken) return;
    void bridge.openToken(f).then((id) => {
      if (!id) return;
      f.restoreId = id;
      f.sibling = false;
      setTabs((prev) => prev.map((t) => (t.source === f ? { ...t, source: f } : t)));
    }).catch(() => {});
  }, [bridge]);

  const openFiles = useCallback((files: FileSource[], replaceHome = true, forceNew = false) => {
    if (!files.length) return;
    const current = tabsRef.current;
    const next = [...current];
    const created: Tab[] = [];
    const toRelease: FileSource[] = [];
    let focusedId: string | null = null;

    const norm = (p: string) => p.toLowerCase();

    for (const f of files) {
      const sessionId = (f as any).sessionId;
      const fPath = f.path;
      // Agent opens reload in place by path; a file the session is already waiting to restore (same opaque
      // restore id) is that tab, not a second copy. Compare paths case-insensitively like Windows.
      const existingIdx = sessionId && fPath
        ? next.findIndex((t) => t.source?.path && norm(t.source.path) === norm(fPath))
        : f.restoreId && !forceNew
          ? next.findIndex((t) => t.restore?.id === f.restoreId || (t.restoredFromSession && t.source?.restoreId === f.restoreId))
          : -1;
      if (existingIdx >= 0) {
        const oldTab = next[existingIdx]!;
        if (oldTab.source) toRelease.push(oldTab.source);
        // A viewspec or receipt tab keeps its detection across a reload; a plain file tab lets TabView re-detect.
        const keepDetection =
          oldTab.detection?.kind === "viewspec" || oldTab.detection?.kind === "receipt";
        next[existingIdx] = {
          ...oldTab,
          source: f,
          detection: keepDetection ? oldTab.detection : undefined,
          scopeId: (f as any).scopeId ?? scopeIdOf(f),
          sessionId,
          restore: undefined,
        };
        focusedId = oldTab.id;
      } else {
        created.push({
          id: f.id,
          source: f,
          scopeId: (f as any).scopeId ?? scopeIdOf(f),
          sessionId,
        });
      }
    }

    if (created.length > 0) {
      const idx = next.findIndex((t) => t.id === activeId);
      // Opening from the home tab replaces it, like typing a URL into Chrome's new tab page.
      if (replaceHome && idx >= 0 && isEmptyTab(next[idx]!)) next.splice(idx, 1, ...created);
      else next.splice(idx + 1, 0, ...created);
      focusedId = created[created.length - 1]!.id;
    }

    // Release old scopes outside the updater so release runs exactly once.
    for (const s of toRelease) {
      try {
        s.release();
      } catch {}
    }

    setTabs(next);
    if (focusedId) setActiveId(focusedId);
    else if (next.length > 0) setActiveId(next[next.length - 1]!.id);

    for (const f of files) {
      recordRestorable(f);
      if (f.remote) {
        setRecents(rememberRecent({ name: f.name, size: f.size, remote: f.remote }));
      } else {
        setRecents(rememberRecent({ name: f.name, path: f.path, size: f.size, restoreId: f.restoreId }));
        if (f.path && bridge.fileIcon) {
          const targetPath = f.path;
          void bridge.fileIcon(f, "normal").then((blob) => {
            if (!blob || typeof FileReader === "undefined") return;
            const reader = new FileReader();
            reader.onload = () => {
              if (typeof reader.result === "string") {
                setRecents(updateRecentIcon(targetPath, reader.result));
              }
            };
            reader.readAsDataURL(blob);
          }).catch(() => {});
        }
      }
    }
  }, [activeId, bridge, recordRestorable]);

  const replaceTabSource = useCallback((tabId: string, file: FileSource) => {
    const oldSource = tabsRef.current.find((t) => t.id === tabId)?.source;
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId
          ? {
              ...t,
              source: file,
              detection: undefined,
              scopeId: (file as any).scopeId ?? scopeIdOf(file),
              sessionId: (file as any).sessionId,
            }
          : t
      )
    );
    if (oldSource && oldSource !== file) {
      try {
        oldSource.release();
      } catch {}
    }
    recordRestorable(file);
    if (file.remote) {
      setRecents(rememberRecent({ name: file.name, size: file.size, remote: file.remote }));
    } else {
      setRecents(rememberRecent({ name: file.name, path: file.path, size: file.size, restoreId: file.restoreId }));
    }
  }, [recordRestorable]);

  const releaseTab = useCallback((tab: Tab) => {
    try {
      tab.source?.release();
    } catch {}
    if (tab.scopeId && hasElectronApi()) {
      try {
        (window as any).uniview?.tabClosed?.(tab.scopeId);
      } catch {}
    }
  }, []);

  const rememberClosed = useCallback((tab: Tab) => {
    let entry: ClosedEntry | null = null;
    if (tab.page) entry = { kind: "page", page: tab.page };
    // Reopen through the shell so the file keeps its restore id (and agent files their scope).
    else if (tab.source && !tab.source.remote && tab.source.reopen) entry = { kind: "reopen", reopen: tab.source.reopen, name: tab.source.name };
    if (!entry) return;
    closedTabs.current = [entry, ...closedTabs.current].slice(0, 10);
  }, []);

  const closeTab = useCallback((id: string) => {
    const prev = tabsRef.current;
    const i = prev.findIndex((t) => t.id === id);
    if (i < 0) return;
    const tab = prev[i]!;
    rememberClosed(tab);
    releaseTab(tab);
    const next = prev.filter((t) => t.id !== id);
    if (!next.length) next.push(homeTab());
    setTabs(next);
    if (id === activeId) setActiveId(next[Math.min(i, next.length - 1)]!.id);
    // Full screen is for the file; closing the last one returns to the app.
    if (fullScreen.active && next.every(isEmptyTab)) fullScreen.exit();
  }, [activeId, releaseTab, rememberClosed, fullScreen.active, fullScreen.exit]);

  /** Chrome's Close others / Close to the right. The clicked tab is the one that stays. */
  const closeMany = useCallback((keepId: string, rightOnly: boolean) => {
    const prev = tabsRef.current;
    const keepIdx = prev.findIndex((t) => t.id === keepId);
    if (keepIdx < 0) return;
    const doomed = rightOnly ? prev.slice(keepIdx + 1) : prev.filter((t) => t.id !== keepId);
    if (!doomed.length) return;
    for (const tab of doomed) {
      rememberClosed(tab);
      releaseTab(tab);
    }
    const gone = new Set(doomed.map((t) => t.id));
    const next = prev.filter((t) => !gone.has(t.id));
    if (!next.length) next.push(homeTab());
    setTabs(next);
    if (gone.has(activeId)) setActiveId(keepId);
  }, [activeId, releaseTab, rememberClosed]);

  /** Open (or focus) a page tab: Sharing, or a remote computer's folders. */
  const openPage = useCallback((page: Page, replaceActive = false) => {
    const t: Tab = { id: `page-${Math.random().toString(36).slice(2)}`, source: null, page };
    setTabs((prev) => {
      if (page.kind === "sharing" || page.kind === "agents") {
        const existing = prev.find((x) => x.page?.kind === page.kind);
        if (existing) {
          setActiveId(existing.id);
          return prev;
        }
      }
      const i = prev.findIndex((x) => x.id === activeId);
      const next = [...prev];
      if (i >= 0 && (replaceActive ? isEmptyTab(next[i]!) : false)) next.splice(i, 1, t);
      else next.splice(i + 1, 0, t);
      setActiveId(t.id);
      return next;
    });
  }, [activeId]);

  const navigateRemote = useCallback((tabId: string, location: RemoteLocation) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId && t.page?.kind === "remote" ? { ...t, page: { ...t.page, location } } : t)));
  }, []);

  const newTab = useCallback(() => {
    const t = homeTab();
    setTabs((prev) => [...prev, t]);
    setActiveId(t.id);
  }, []);

  const goHome = useCallback(() => {
    const existing = tabs.find(isEmptyTab);
    if (existing) {
      setActiveId(existing.id);
    } else {
      const t = homeTab();
      setTabs((prev) => [...prev, t]);
      setActiveId(t.id);
    }
  }, [tabs]);

  const pick = useCallback(async () => {
    try {
      openFiles(await bridge.pickFiles());
    } catch (err) {
      setNotice((err as Error).message);
    }
  }, [bridge, openFiles]);

  const reopenClosed = useCallback(async () => {
    const entry = closedTabs.current.shift();
    if (!entry) return;
    if (entry.kind === "page") {
      openPage(entry.page);
      return;
    }
    try {
      openFiles([await entry.reopen()]);
    } catch (err) {
      setNotice(`Could not reopen ${entry.name}: ${(err as Error).message}`);
    }
  }, [openFiles, openPage]);

  const reopenRecent = useCallback(async (r: Recent) => {
    if (r.remote) {
      await reopenRemoteRecent(r, {
        hosts,
        transport: bridge.remoteTransport,
        onNotice: setNotice,
        onOpen: (source) => openFiles([source]),
      });
      return;
    }
    // Main owns the record: the renderer can name a recent only by the opaque id main handed out.
    if (!r.restoreId || !bridge.openRecent) {
      setNotice(`Could not reopen ${r.name}: open it again from Open.`);
      return;
    }
    try {
      openFiles([await bridge.openRecent(r.restoreId)]);
      setMissingPaths((prev) => {
        if (!r.path || !prev.has(r.path)) return prev;
        const next = new Set(prev);
        next.delete(r.path);
        return next;
      });
    } catch (err) {
      const failedPath = r.path;
      if (failedPath) setMissingPaths((prev) => (prev.has(failedPath) ? prev : new Set(prev).add(failedPath)));
      setNotice(`Could not reopen ${r.name}: ${(err as Error).message}`);
    }
  }, [bridge, hosts, openFiles]);

  const reloadActiveTab = useCallback(async () => {
    if (!active.source?.reopen) return;
    try {
      const fresh = await active.source.reopen();
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== activeId) return t;
          const keepDetection =
            t.detection?.kind === "viewspec" || t.detection?.kind === "receipt";
          return {
            ...t,
            source: fresh,
            detection: keepDetection ? t.detection : undefined,
          };
        })
      );
    } catch {}
  }, [active, activeId]);

  useEffect(() => {
    (window as any).__univiewReloadActiveTab = reloadActiveTab;
  }, [reloadActiveTab]);

  // Restore the last session's tabs on launch as unloaded entries; the main process re-grants a file
  // (by its opaque restore id) only when its tab is first shown, so launch never reads every file at once.
  // Only the first window restores; each window saves into its own slot.
  useEffect(() => {
    if (restoreStarted.current) return;
    restoreStarted.current = true;
    const saved = restoreSessionOnLaunch && bridge.restoreSession ? loadSession(sessionSlot) : null;

    const apply = (session: SavedSession | null, missing: string[] = []) => {
      if (session) {
        const gone = new Set(missing);
        const kept = session.tabs.filter((t) => !gone.has(t.id));
        if (kept.length) {
          const restored: Tab[] = kept.map((s) => ({
            id: `restore-${Math.random().toString(36).slice(2)}`,
            source: null,
            restore: s,
            restoredFromSession: true,
          }));
          const wanted = session.tabs[session.active]?.id;
          const index = Math.max(0, kept.findIndex((t) => t.id === wanted));
          setTabs(restored);
          setActiveId(restored[index]!.id);
        }
        if (missing.length) {
          setNotice(`${missing.length} file${missing.length === 1 ? "" : "s"} could not be reopened`);
        }
      }
      setSessionRestored(true);
    };

    if (!saved) {
      apply(null);
      return;
    }
    if (!bridge.sessionMissing) {
      apply(saved);
      return;
    }
    // A stat-only pass in main filters missing files before any restored tab is shown or activated.
    let cancelled = false;
    void bridge.sessionMissing(saved.tabs.map((t) => t.id)).then(
      (missing) => {
        if (!cancelled) apply(saved, missing);
      },
      () => {
        if (!cancelled) apply(saved);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [bridge, restoreSessionOnLaunch, sessionSlot]);

  const restoring = useRef(new Set<string>());
  useEffect(() => {
    const tab = tabs.find((t) => t.id === activeId);
    const pending = tab?.restore;
    if (!pending || !bridge.restoreSession || restoring.current.has(activeId)) return;
    const tabId = activeId;
    restoring.current.add(tabId);
    bridge.restoreSession(pending.id).then(
      (source) => {
        restoring.current.delete(tabId);
        const tab = tabsRef.current.find((t) => t.id === tabId);
        // An external open of the same file may have filled this tab while the load was in flight.
        if (!tab || tab.restore?.id !== pending.id) return source.release();
        setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, source, restore: undefined } : t)));
      },
      () => {
        restoring.current.delete(tabId);
        const current = tabsRef.current.find((t) => t.id === tabId);
        if (!current || current.restore?.id !== pending.id) return;
        setNotice(`${pending.name} could not be reopened`);
        const prev = tabsRef.current;
        const i = prev.findIndex((t) => t.id === tabId);
        if (i < 0) return;
        const next = prev.filter((t) => t.id !== tabId);
        if (!next.length) next.push(homeTab());
        setTabs(next);
        setActiveId((cur) => (cur === tabId ? next[Math.min(i, next.length - 1)]!.id : cur));
      }
    );
  }, [tabs, activeId, bridge]);

  // Persist restorable tabs (by restore id, never by path) and which one is active. Pages, remote and agent tabs are not restorable.
  useEffect(() => {
    if (!sessionRestored) return;
    const saved: SavedTab[] = [];
    let activeIndex = -1;
    for (const tab of tabs) {
      const s = tab.source;
      const entry = tab.restore ?? (s?.restoreId && !s.remote && !tab.scopeId ? { id: s.restoreId, name: s.name } : null);
      if (!entry) continue;
      if (tab.id === activeId) activeIndex = saved.length;
      saved.push(entry);
    }
    saveSession(saved, Math.max(0, activeIndex), sessionSlot);
  }, [tabs, activeId, sessionRestored, sessionSlot]);

  // Merge this window's tabs into the main slot when the window goes away, like Chrome folding windows on quit.
  useEffect(() => {
    if (sessionSlot === "main") return;
    const merge = () => mergeSessionSlot(sessionSlot);
    window.addEventListener("pagehide", merge);
    return () => window.removeEventListener("pagehide", merge);
  }, [sessionSlot]);

  // Files from the OS: file associations, second instance, share/VIEW intents. Subscribe only after the
  // session restore has committed its tabs; the preload flushes queued opens synchronously on subscribe.
  useEffect(() => {
    if (!sessionRestored) return;
    return bridge.onExternalOpen((files) => openFiles(files));
  }, [bridge, openFiles, sessionRestored]);

  // Agent subscriptions for view, review, and close-tab events
  useEffect(() => {
    const electron = (window as any).uniview;
    if (!electron) return;

    const unsubView = electron.onAgentShowView?.((item: any) => {
      if (!item?.scopeId) return;
      const specBytes =
        item.specBytes instanceof Uint8Array
          ? item.specBytes
          : new Uint8Array(item.specBytes?.data ?? item.specBytes ?? []);
      const source: FileSource = {
        id: `agent-view-${item.scopeId}`,
        name: item.spec?.title || "Agent View",
        size: specBytes.byteLength,
        path: undefined,
        readAll: async () => specBytes.buffer.slice(specBytes.byteOffset, specBytes.byteOffset + specBytes.byteLength),
        readRange: async (start, end) => specBytes.subarray(start, end).buffer.slice(0),
        url: async () => "",
        release: () => {
          electron.tabClosed?.(item.scopeId);
        },
      };
      const newTab: Tab = {
        id: `tab-${item.scopeId}`,
        source,
        detection: { kind: "viewspec", label: "View Spec", ext: ".viewspec.json", by: "container" },
        scopeId: item.scopeId,
        agentSupplied: true,
      };
      setTabs((prev) => {
        const next = [...prev];
        const idx = next.findIndex((t) => t.id === activeId);
        if (idx >= 0 && isEmptyTab(next[idx]!)) {
          next.splice(idx, 1, newTab);
        } else {
          next.push(newTab);
        }
        return next;
      });
      setActiveId(newTab.id);
    });

    const unsubReview = electron.onAgentShowReview?.((item: any) => {
      if (!item?.scopeId) return;
      const receiptBytes =
        item.receiptBytes instanceof Uint8Array
          ? item.receiptBytes
          : new Uint8Array(item.receiptBytes?.data ?? item.receiptBytes ?? []);
      const source: FileSource = {
        id: `agent-review-${item.scopeId}`,
        name: `${item.receipt?.agent?.name || "agent"}.receipt.json`,
        size: receiptBytes.byteLength,
        path: undefined,
        readAll: async () => receiptBytes.buffer.slice(receiptBytes.byteOffset, receiptBytes.byteOffset + receiptBytes.byteLength),
        readRange: async (start, end) => receiptBytes.subarray(start, end).buffer.slice(0),
        url: async () => "",
        release: () => {
          electron.tabClosed?.(item.scopeId);
        },
      };
      const newTab: Tab = {
        id: `tab-${item.scopeId}`,
        source,
        detection: { kind: "receipt", label: "Review receipt", ext: ".receipt.json", by: "container" },
        scopeId: item.scopeId,
        agentReview: item,
        agentSupplied: true,
      };
      setTabs((prev) => {
        const next = [...prev];
        const idx = next.findIndex((t) => t.id === activeId);
        if (idx >= 0 && isEmptyTab(next[idx]!)) {
          next.splice(idx, 1, newTab);
        } else {
          next.push(newTab);
        }
        return next;
      });
      setActiveId(newTab.id);
    });

    const unsubClose = electron.onAgentCloseTab?.((scopeId: string) => {
      if (!scopeId) return;
      setTabs((prev) => {
        const tab = prev.find(
          (t) => t.scopeId === scopeId || t.id === `tab-${scopeId}` || (t.source as any)?.scopeId === scopeId
        );
        if (!tab) return prev;
        tab.source?.release();
        const next = prev.filter((t) => t.id !== tab.id);
        if (!next.length) next.push(homeTab());
        const idx = prev.indexOf(tab);
        if (tab.id === activeId) setActiveId(next[Math.min(idx, next.length - 1)]!.id);
        if (fullScreen.active && next.every(isEmptyTab)) fullScreen.exit();
        return next;
      });
    });

    return () => {
      unsubView?.();
      unsubReview?.();
      unsubClose?.();
    };
  }, [activeId, fullScreen.active, fullScreen.exit]);

  // Agent subscriptions for message, session state, and View > Agents (subscribed once)
  useEffect(() => {
    const electron = (window as any).uniview;
    if (!electron) return;

    const unsubTheme = electron.onTheme?.((t: string) => setTheme(t as Theme));

    const unsubMsg = electron.onAgentMessage?.((msg: { sessionId: string; text: string }) => {
      if (!msg?.sessionId || !msg?.text) return;
      setMessagesBySession((prev) => ({
        ...prev,
        [msg.sessionId]: [
          ...(prev[msg.sessionId] || []),
          { id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`, sender: "agent", text: msg.text },
        ].slice(-MAX_LINES_PER_SESSION) as AgentBarMessage[],
      }));
    });

    const unsubState = electron.onAgentSessionState?.((st: { sessionId: string; state: string }) => {
      if (!st?.sessionId || !st?.state) return;
      setSessionStates((prev) => ({
        ...prev,
        [st.sessionId]: st.state,
      }));
    });

    const unsubOpenAgents = electron.onOpenAgents?.(() => {
      openPage({ kind: "agents" }, false);
    });

    const unsubOpenShare = electron.onOpenShare?.(() => {
      openPage({ kind: "sharing" }, false);
    });

    return () => {
      unsubMsg?.();
      unsubState?.();
      unsubOpenAgents?.();
      unsubOpenShare?.();
      unsubTheme?.();
    };
  }, [openPage]);

  // Test-only hooks: the preload exposes e2eHooks only under UNIVIEW_E2E=1, so the shipped app never gets them.
  useEffect(() => {
    if (!(window as any).uniview?.e2eHooks) return;
    (window as any).__univiewOpenPage = openPage;
    (window as any).__univiewSetPairing = setPairing;
  }, [openPage, setPairing]);

  const handleAgentSend = useCallback(async (sessionId: string, text: string, documentPath?: string) => {
    const electron = (window as any).uniview;
    if (!electron?.sendMessage) {
      throw new Error("Agent messaging not available");
    }
    setErrorsBySession((prev) => ({ ...prev, [sessionId]: null }));
    const res = await electron.sendMessage({ sessionId, text, documentPath });
    if (res && res.ok === false) {
      const errMsg = res.error || "Failed to send message";
      setErrorsBySession((prev) => ({ ...prev, [sessionId]: errMsg }));
      throw new Error(errMsg);
    }
    setMessagesBySession((prev) => ({
      ...prev,
      [sessionId]: [
        ...(prev[sessionId] || []),
        { id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`, sender: "person", text },
      ],
    }));
  }, []);

  const handleAgentEnd = useCallback(async (sessionId: string) => {
    const electron = (window as any).uniview;
    if (!electron?.endSession) return;
    try {
      await electron.endSession(sessionId);
    } catch (err: unknown) {
      setErrorsBySession((prev) => ({
        ...prev,
        [sessionId]: err instanceof Error ? err.message : String(err),
      }));
    }
  }, []);

  // External open errors from the OS (e.g. unreadable shared files).
  useEffect(() => bridge.onExternalOpenError?.((err) => setNotice(err)), [bridge]);

  // Keyboard shortcuts, Chrome-style.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "o") { e.preventDefault(); void pick(); }
      else if (k === "t" && e.shiftKey) { e.preventDefault(); void reopenClosed(); }
      else if (k === "t") { e.preventDefault(); newTab(); }
      else if (k === "n") {
        e.preventDefault();
        (window as unknown as { uniview?: { newWindow?: () => void } }).uniview?.newWindow?.();
      }
      else if (k === "w" && e.shiftKey) {
        e.preventDefault();
        const win = window as unknown as { uniview?: { closeWindow?: () => void }; close?: () => void };
        if (win.uniview?.closeWindow) win.uniview.closeWindow();
        // Needs IPC on desktop; the browser fallback only works for script-opened windows.
        else try { win.close?.(); } catch {}
      }
      else if (k === "w") { e.preventDefault(); closeTab(activeId); }
      else if (k === "r") { e.preventDefault(); void reloadActiveTab(); }
      else if (k === "l") {
        e.preventDefault();
        setShowOmnibox((prev) => !prev);
        setTimeout(() => document.getElementById("omnibox")?.focus(), 50);
      }
      else if (e.key === "Tab") {
        e.preventDefault();
        const i = tabs.findIndex((t) => t.id === activeId);
        const n = (i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        setActiveId(tabs[n]!.id);
      } else if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const n = e.key === "9" ? tabs.length - 1 : Number(e.key) - 1;
        if (tabs[n]) setActiveId(tabs[n]!.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, activeId, pick, newTab, closeTab, reopenClosed]);

  // Android back navigation.
  useEffect(() => {
    const onBack = (e: Event) => {
      if (e.defaultPrevented) return;
      const viewer = new Event("uniview:back:viewer", { cancelable: true });
      window.dispatchEvent(viewer);
      if (viewer.defaultPrevented) {
        e.preventDefault();
        return;
      }
      if (pairing) {
        e.preventDefault();
        setPairing(false);
        return;
      }
      if (active.page?.kind === "remote" && active.page.location?.root) {
        e.preventDefault();
        const loc = active.page.location;
        const trimmed = (loc.path || "").replace(/[\/\\]$/, "");
        if (trimmed) {
          const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
          const parent = i >= 0 ? trimmed.slice(0, i) : "";
          navigateRemote(activeId, { ...loc, path: parent });
        } else {
          navigateRemote(activeId, { root: undefined, path: "" });
        }
        return;
      }
      if (active.source || active.page || tabs.length > 1) {
        e.preventDefault();
        closeTab(activeId);
        return;
      }
    };
    window.addEventListener("uniview:back", onBack);
    return () => window.removeEventListener("uniview:back", onBack);
  }, [pairing, active, activeId, tabs, navigateRemote, closeTab]);

  // Drag-and-drop anywhere.
  useEffect(() => {
    const has = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => { if (has(e)) { dragDepth.current++; setDragging(true); } };
    const leave = () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); };
    const over = (e: DragEvent) => { if (has(e)) e.preventDefault(); };
    const drop = (e: DragEvent) => {
      if (!has(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 1 && bridge.openFile) {
        // Desktop: the preload resolves the real OS path; main refuses a File the page built in JS.
        void bridge.openFile(files[0]!).then(
          (s) => openFiles(s),
          (err: Error) => setNotice(err.message)
        );
      } else if (bridge.openDropped) {
        // Desktop: the preload resolves real OS paths with webUtils and main records them as user opens.
        void bridge.openDropped(files).then(
          (s) => openFiles(s.length ? s : files.map((f) => blobSource(f, f.name))),
          (err: Error) => setNotice(err.message)
        );
      } else {
        openFiles(files.map((f) => blobSource(f, f.name)));
      }
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [bridge, openFiles]);

  useEffect(() => {
    const t = active.source?.name ?? active.restore?.name ?? pageTitle(active, hosts);
    document.title = `${t} – UniView`;
  }, [active, hosts]);

  const hostFor = (hostId: string) => hosts.find((h) => h.hostId === hostId);

  const onDetected = useCallback((id: string, d: Detection) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? (t.detection === d ? t : { ...t, detection: d }) : t)));
    const tab = tabsRef.current.find((t) => t.id === id);
    if (tab?.source && !tab.source.remote) {
      void captureRecentThumb(bridge, tab.source, d.kind);
    }
  }, [bridge]);
  const onReady = useCallback((tab: Tab, ms: number) => {
    (window.__univiewMetrics ??= []).push({ name: tab.source?.name ?? "", kind: tab.detection?.kind, ms: Math.round(ms) });
  }, []);

  const stripTabs = useMemo<StripTab[]>(
    () =>
      tabs.map((t) => ({
        id: t.id,
        label: t.source?.name ?? t.restore?.name ?? pageTitle(t, hosts),
        path: t.source?.path,
        size: t.source?.size,
        icon: t.source ? (
          <FileIcon source={t.source} kind={t.detection?.kind} small />
        ) : (
          <span className="tab-home" aria-hidden>
            {t.page?.kind === "sharing" ? "⇄" : t.page?.kind === "agents" ? "🤖" : t.page?.kind === "remote" ? "🖥" : <img className="tab-logo" src={logoUrl} alt="" />}
          </span>
        ),
      })),
    [tabs, hosts]
  );

  const copyPath = useCallback((path: string) => {
    try {
      void navigator.clipboard?.writeText(path);
    } catch {}
  }, []);

  const duplicateTab = useCallback((id: string) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab?.source || tab.source.remote || tab.scopeId || !tab.source.reopen) return;
    void tab.source.reopen().then(
      (fresh) => openFiles([fresh], true, true),
      (err: Error) => setNotice(`Could not duplicate ${tab.source!.name}: ${err.message}`)
    );
  }, [openFiles]);

  const revealTab = (id: string) => {
    const tab = tabsRef.current.find((t) => t.id === id);
    if (tab?.source) bridge.revealInFolder?.(tab.source);
  };

  return (
    <div className={`app${fullScreen.active ? " is-fullscreen" : ""}${fullScreen.active && fullScreen.idle ? " is-idle" : ""}`}>
      {!fullScreen.active && (
        <header className="chrome">
          <TabStrip
            tabs={stripTabs}
            activeId={activeId}
            onActivate={setActiveId}
            onClose={closeTab}
            onCloseOthers={(id) => closeMany(id, false)}
            onCloseRight={(id) => closeMany(id, true)}
            onDuplicate={duplicateTab}
            onCopyPath={copyPath}
            onReveal={bridge.revealInFolder ? revealTab : undefined}
            onReorder={(fromId, insertIndex) => setTabs((prev) => moveTab(prev, fromId, insertIndex))}
            onNew={newTab}
            onOpen={pick}
            onFullScreen={fullScreen.toggle}
          />
          {showOmnibox && (
            <Omnibox
              active={active}
              tabs={tabs}
              recents={recents}
              onPick={pick}
              onSwitch={(id) => { setActiveId(id); setShowOmnibox(false); }}
              onOpenRecent={(r) => { void reopenRecent(r); setShowOmnibox(false); }}
              onReveal={active.source && bridge.revealInFolder ? () => bridge.revealInFolder!(active.source!) : undefined}
              onHome={() => { goHome(); setShowOmnibox(false); }}
            />
          )}
        </header>
      )}
      {!fullScreen.active && notice && (
        <div className="banner warn" role="alert">
          {notice}
          <button className="link" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}
      <main className="content">
        {tabs.map((t) => (
          <div key={t.id} className="tab-panel" hidden={t.id !== activeId} role="tabpanel">
            {t.agentReview && t.source ? (
              <ReviewTab
                key={t.source.id}
                source={t.source}
                active={t.id === activeId}
                initialReview={t.agentReview}
                onOpen={(f) => openFiles(f, false)}
              />
            ) : t.source ? (
              <TabView
                key={t.source.id}
                source={t.source}
                detection={t.agentSupplied ? t.detection : undefined}
                onDetected={(d) => { onDetected(t.id, d); }}
                onReady={(ms) => onReady(t, ms)}
                onOpen={(f) => {
                  if ((t.detection?.kind === "video" || t.detection?.kind === "audio") && f.length === 1) {
                    replaceTabSource(t.id, f[0]!);
                  } else {
                    openFiles(f, false);
                  }
                }}
                active={t.id === activeId}
                appFullScreen={fullScreen.active}
                onToggleAppFullScreen={fullScreen.toggle}
              />
            ) : t.restore ? (
              <p className="tab-restoring muted" aria-live="polite">Reopening {t.restore.name}…</p>
            ) : t.page?.kind === "sharing" && bridge.share ? (
              <SharingPanel share={bridge.share} />
            ) : t.page?.kind === "agents" ? (
              <AgentsPanel agents={bridge.agents} />
            ) : t.page?.kind === "remote" && bridge.remoteTransport && hostFor(t.page.hostId) ? (
              <RemoteBrowser
                record={hostFor(t.page.hostId)!}
                transport={bridge.remoteTransport}
                location={t.page.location}
                onNavigate={(loc) => navigateRemote(t.id, loc)}
                onOpen={(f) => openFiles(f, false)}
              />
            ) : (
              <Home
                recents={recents}
                hosts={hosts}
                canShare={Boolean(hasElectronApi() && bridge.share)}
                missingPaths={missingPaths}
                onPick={pick}
                onReopen={reopenRecent}
                onForget={(r) => setRecents(forgetRecent(r))}
                onConnect={() => setPairing(true)}
                onOpenHost={(h) => openPage({ kind: "remote", hostId: h.hostId, location: { path: "" } }, true)}
                onForgetHost={(hostId) => {
                  disconnect(hostId);
                  setHosts(forgetHost(hostId));
                  // Close tabs browsing that computer rather than leaving them on Home.
                  for (const t of tabsRef.current) {
                    if (t.page?.kind === "remote" && t.page.hostId === hostId) closeTab(t.id);
                  }
                }}
                onOpenSharing={() => openPage({ kind: "sharing" }, true)}
              />
            )}
            {t.source && t.sessionId && (
              <AgentBar
                sessionId={t.sessionId}
                documentPath={t.source.path}
                state={sessionStates[t.sessionId]}
                isKnown={sessionStates[t.sessionId] !== "disconnected"}
                messages={messagesBySession[t.sessionId] ?? []}
                draft={draftsBySession[t.sessionId] ?? ""}
                onDraftChange={(d) => setDraftsBySession((prev) => ({ ...prev, [t.sessionId!]: d }))}
                onSend={(text) => handleAgentSend(t.sessionId!, text, t.source?.path)}
                onEnd={() => handleAgentEnd(t.sessionId!)}
                error={errorsBySession[t.sessionId]}
              />
            )}
          </div>
        ))}
      </main>
      {pairing && bridge.remoteTransport && (
        <PairDialog
          transport={bridge.remoteTransport}
          canScan={!!bridge.canScanQr}
          onClose={() => setPairing(false)}
          onPaired={(h) => {
            setPairing(false);
            setHosts(loadHosts());
            openPage({ kind: "remote", hostId: h.hostId, location: { path: "" } }, true);
          }}
        />
      )}
      {dragging && !fullScreen.active && (
        <div className="drop-overlay" aria-hidden>
          <div className="drop-card">Drop files to open them</div>
        </div>
      )}
      {fullScreen.active && fullScreen.hint && (
        <div className="fullscreen-hint" role="status">
          Press F11 or Esc to exit full screen
        </div>
      )}
      {fullScreen.active && (
        <div className="fullscreen-edge">
          <button
            type="button"
            className="fullscreen-exit"
            aria-label="Exit full screen"
            title="Exit full screen (Esc)"
            onClick={fullScreen.exit}
          >
            Exit full screen
          </button>
        </div>
      )}
    </div>
  );
}

/** Exact name, then prefix, then substring, then a loose subsequence match; 0 = no match. */
function omniboxScore(name: string, q: string): number {
  const n = name.toLowerCase();
  if (n === q) return 100;
  if (n.startsWith(q)) return 80;
  if (n.includes(q)) return 50;
  let j = 0;
  for (let i = 0; i < n.length && j < q.length; i++) if (n[i] === q[j]) j++;
  return j === q.length ? 20 : 0;
}

function Omnibox({ active, tabs, recents, onPick, onSwitch, onOpenRecent, onReveal, onHome, onAgents }: {
  active: Tab;
  tabs: Tab[];
  recents: Recent[];
  onPick: () => void;
  onSwitch: (id: string) => void;
  onOpenRecent: (r: Recent) => void;
  onReveal?: () => void;
  onHome: () => void;
  onAgents?: () => void;
}) {
  const [value, setValue] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const shown = value ?? (active.source ? active.source.path ?? active.source.name : "");
  const q = (value ?? "").trim().toLowerCase();
  const matches = q
    ? [
        ...tabs
          .filter((t) => t.source)
          .map((t) => ({ kind: "tab" as const, label: t.source!.name, id: t.id, detail: "Open tab" })),
        ...recents.map((r) => ({
          kind: "recent" as const,
          label: r.name,
          id: r.restoreId ?? r.path ?? r.name,
          detail: r.path ?? "Recent",
          recent: r,
        })),
      ]
        .map((m) => ({ ...m, score: omniboxScore(m.label, q) }))
        .filter((m) => m.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
    : [];
  const selectedIndex = Math.min(selected, Math.max(0, matches.length - 1));
  const submit = () => {
    if (matches[selectedIndex]) choose(matches[selectedIndex]!);
    setValue(null);
    (document.activeElement as HTMLElement | null)?.blur();
  };
  const choose = (m: (typeof matches)[number]) => {
    if (m.kind === "tab") onSwitch(m.id);
    else onOpenRecent(m.recent);
    setValue(null);
  };
  return (
    <div className="omnibar">
      <button
        className="home-button"
        onClick={onHome}
        aria-label="Home"
        title="Home"
        data-testid="home-button"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          <polyline points="9 22 9 12 15 12 15 22" />
        </svg>
      </button>
      {onAgents && (
        <button
          className="home-button agents-btn"
          onClick={onAgents}
          aria-label="Agents"
          title="Agents"
          data-testid="header-agents"
        >
          🤖
        </button>
      )}
      <button className="omni-open" onClick={onPick} title="Open files (Ctrl+O)">Open</button>
      <div className="omnibox-wrap">
        <span className="omni-icon" aria-hidden>{active.source ? <FileIcon source={active.source} kind={active.detection?.kind} small /> : "🔍"}</span>
        <input
          id="omnibox"
          className="omnibox"
          value={shown}
          placeholder="Search open tabs and recent files"
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => { setValue(""); setSelected(0); requestAnimationFrame(() => e.target.select()); }}
          onBlur={() => setTimeout(() => setValue(null), 150)}
          onChange={(e) => { setValue(e.target.value); setSelected(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              if (!matches.length) return;
              e.preventDefault();
              const delta = e.key === "ArrowDown" ? 1 : -1;
              setSelected(Math.min(matches.length - 1, Math.max(0, selectedIndex + delta)));
              return;
            }
            if (e.key === "Enter") submit();
            if (e.key === "Escape") { setValue(null); e.currentTarget.blur(); }
          }}
          aria-label="Address and search"
        />
        {active.detection && value === null && <span className="omni-meta">{active.detection.label} · {formatBytes(active.source?.size ?? -1)}</span>}
        {matches.length > 0 && value !== null && (
          <ul className="omni-suggest" role="listbox">
            {matches.map((m, i) => (
              <li
                key={m.kind + m.id}
                role="option"
                aria-selected={i === selectedIndex}
                onMouseEnter={() => setSelected(i)}
                onMouseDown={(e) => { e.preventDefault(); choose(m); }}
              >
                <span>{m.label}</span>
                <span className="muted small ellipsis">{m.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {onReveal && <button className="omni-reveal" onClick={onReveal} title="Show in folder">📂</button>}
    </div>
  );
}

function pageTitle(t: Tab, hosts: HostRecord[]): string {
  if (t.page?.kind === "sharing") return "Sharing";
  if (t.page?.kind === "agents") return "Agents";
  if (t.page?.kind === "remote") {
    const p = t.page;
    const host = hosts.find((h) => h.hostId === p.hostId)?.hostName ?? "Computer";
    const leaf = p.location.path.split("/").filter(Boolean).pop() ?? p.location.root?.name;
    return leaf ? `${leaf} – ${host}` : host;
  }
  return "New tab";
}

function Home({
  recents,
  hosts = [],
  canShare,
  missingPaths,
  onPick,
  onReopen,
  onForget,
  onConnect,
  onOpenHost,
  onForgetHost,
  onOpenSharing,
}: {
  recents: Recent[];
  hosts?: HostRecord[];
  canShare?: boolean;
  missingPaths?: Set<string>;
  onPick: () => void;
  onReopen: (r: Recent) => void;
  onForget: (r: Recent) => void;
  onConnect?: () => void;
  onOpenHost?: (h: HostRecord) => void;
  onForgetHost?: (hostId: string) => void;
  onOpenSharing?: () => void;
}) {
  const [connectStatus, setConnectStatus] = useState<AgentConnectStatusResult | null>(null);
  const [confirmClient, setConfirmClient] = useState<"claude" | "codex" | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [busyClient, setBusyClient] = useState<string | null>(null);
  const [recentQuery, setRecentQuery] = useState("");
  const [pinned, setPinned] = useState<string[]>(() => loadPinned());

  const q = recentQuery.trim().toLowerCase();
  const matchingRecents = recents.filter(
    (r) => !q || r.name.toLowerCase().includes(q) || (r.path ?? "").toLowerCase().includes(q)
  );
  const isPinned = (r: Recent) => pinned.includes(recentPinKey(r));
  // Pinned always show, however old; the 12-item limit applies only to the unpinned rest.
  const pinnedRecents = matchingRecents.filter(isPinned);
  const otherRecents = matchingRecents.filter((r) => !isPinned(r)).slice(0, 12);
  const visibleCount = pinnedRecents.length + otherRecents.length;
  const recentGroups = (["today", "yesterday", "earlier"] as const)
    .map((key) => ({
      key,
      label: key === "today" ? "Today" : key === "yesterday" ? "Yesterday" : "Earlier",
      items: otherRecents.filter((r) => dayBucket(r.openedAt) === key),
    }))
    .filter((g) => g.items.length > 0);

  const togglePin = (r: Recent) => {
    const key = recentPinKey(r);
    setPinned(savePinned(pinned.includes(key) ? pinned.filter((k) => k !== key) : [...pinned, key]));
  };

  const renderRecent = (r: Recent) => {
    const key = recentPinKey(r);
    const pinnedHere = pinned.includes(key);
    const missing = !!r.path && !!missingPaths?.has(r.path);
    const canOpen = !missing && (!!r.remote || !!r.restoreId);
    return (
      <li key={key} className={`recent-tile${missing ? " missing" : ""}`}>
        <button
          type="button"
          className="recent-tile-open"
          disabled={!canOpen}
          onClick={() => onReopen(r)}
          title={
            missing
              ? "This file is no longer at that path"
              : canOpen
                ? (r.path ?? r.name)
                : "Reopen by choosing the file again"
          }
        >
          <span className="recent-tile-thumb">
            <RecentThumb recent={r} />
          </span>
          <span className="recent-name">{r.name}</span>
          <span className="muted small ellipsis">{missing ? "File not found" : (r.path ?? formatBytes(r.size))}</span>
          <span className="recent-when muted small">{relativeTime(r.openedAt)}</span>
        </button>
        <div className="recent-tile-actions">
          <button
            type="button"
            className="link small"
            aria-pressed={pinnedHere}
            aria-label={`${pinnedHere ? "Unpin" : "Pin"} ${r.name}`}
            onClick={() => togglePin(r)}
          >
            {pinnedHere ? "Unpin" : "Pin"}
          </button>
          {missing && (
            <button type="button" className="link small" aria-label={`Locate ${r.name}`} onClick={onPick}>
              Locate…
            </button>
          )}
          <button
            type="button"
            className="link small"
            onClick={() => {
              if (pinnedHere) setPinned(savePinned(pinned.filter((k) => k !== key)));
              onForget(r);
            }}
            aria-label={`Remove ${r.name} from recent`}
          >
            Remove
          </button>
        </div>
      </li>
    );
  };

  const refreshStatus = useCallback(async () => {
    const electron = (window as any).uniview;
    if (electron?.connectStatus) {
      try {
        const res = await electron.connectStatus();
        setConnectStatus(res);
      } catch {
        setConnectStatus(null);
      }
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleConnect = async (client: "claude" | "codex") => {
    const electron = (window as any).uniview;
    if (!electron?.connect) return;
    setBusyClient(client);
    setConnectError(null);
    try {
      const res = await electron.connect(client);
      if (!res.ok) {
        setConnectError(res.error || `Failed to connect ${client}`);
      } else {
        setConfirmClient(null);
        await refreshStatus();
      }
    } catch (err: unknown) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyClient(null);
    }
  };

  const handleDisconnect = async (client: "claude" | "codex") => {
    const electron = (window as any).uniview;
    if (!electron?.disconnect) return;
    setBusyClient(client);
    setConnectError(null);
    try {
      const res = await electron.disconnect(client);
      if (!res.ok) {
        setConnectError(res.error || `Failed to disconnect ${client}`);
      } else {
        await refreshStatus();
      }
    } catch (err: unknown) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyClient(null);
    }
  };

  const renderClientItem = (client: "claude" | "codex", name: string) => {
    const st = connectStatus?.[client];
    let stateLabel = "";
    if (st) {
      if (!st.installed) {
        stateLabel = "Not installed";
      } else if (st.connected) {
        stateLabel = st.stale ? "Reconnect (stale)" : "Connected";
      }
    }

    // A client that is not installed gets no Connect button: there is nothing to connect to yet.
    const showConnect = !!st?.installed && (!st.connected || st.stale);
    const isConfirming = confirmClient === client;

    return (
      <div key={client} className="home-agent-item-wrap">
        <div className="home-agent-item">
          <span className="home-agent-name">{name}</span>
          {!st?.installed ? null : showConnect ? (
            <button
              type="button"
              className="link small"
              onClick={() => {
                setConnectError(null);
                setConfirmClient(isConfirming ? null : client);
              }}
              disabled={busyClient === client}
            >
              Connect
            </button>
          ) : (
            <button
              type="button"
              className="link small"
              onClick={() => void handleDisconnect(client)}
              disabled={busyClient === client}
            >
              Disconnect
            </button>
          )}
          {stateLabel && <span className="home-agent-state">{stateLabel}</span>}
        </div>

        {isConfirming && (
          <div className="home-agent-confirm" role="region" aria-label={`Connect ${name}`}>
            <p className="home-agent-confirm-text">
              {client === "claude"
                ? "This adds UniView to Claude Code's user settings using its own command."
                : "This adds a UniView section to your Codex config.toml, and keeps a backup."}
            </p>
            {connectError && (
              <div className="home-agent-error" role="alert">
                {connectError}
              </div>
            )}
            <div className="home-agent-confirm-actions">
              <button
                type="button"
                className="primary small"
                disabled={busyClient === client}
                onClick={() => void handleConnect(client)}
              >
                Connect
              </button>
              <button
                type="button"
                className="small"
                onClick={() => {
                  setConfirmClient(null);
                  setConnectError(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="home">
      <img className="logo" src={logoUrl} alt="UniView" />
      {/* 1. Drop zone with an Open file button */}
      <div className="home-dropzone" onClick={onPick}>
        <button
          type="button"
          className="primary big"
          onClick={(e) => {
            e.stopPropagation();
            onPick();
          }}
          data-testid="open-button"
        >
          Open file
        </button>
        <span className="muted small">or drop files anywhere</span>
      </div>

      {/* 2. Connect to a computer (phone and non-Electron shell) */}
      {!hasElectronApi() && (
        <section className="computers recents" aria-label="Paired computers">
          <button
            type="button"
            onClick={onConnect}
            data-testid="connect-computer"
          >
            Connect to a computer
          </button>
          {/* ponytail: plain host list without connection status probe; upgrade: ping host on mount if live status is desired */}
          {hosts.length > 0 && (
            <ul>
              {hosts.map((h) => (
                <li key={h.hostId}>
                  <button
                    type="button"
                    className="recent plain"
                    onClick={() => onOpenHost?.(h)}
                  >
                    <span className="recent-name">{h.hostName}</span>
                  </button>
                  <button
                    type="button"
                    className="link small"
                    onClick={() => onForgetHost?.(h.hostId)}
                    aria-label={`Forget ${h.hostName}`}
                  >
                    Forget
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 3. Compact AI agents row (Electron only) */}
      {hasElectronApi() && (
        <div className="home-agents-row" aria-label="AI agents">
          <div className="home-agents-clients">
            {renderClientItem("claude", "Claude Code")}
            {renderClientItem("codex", "Codex")}
          </div>
          {connectError && !confirmClient && (
            <div className="home-agent-error" role="alert">
              {connectError}
            </div>
          )}
        </div>
      )}

      {/* ponytail: Phone sharing row does not probe network or active peer count on Home; upgrade: show live connected phone badge if desired */}
      {(canShare ?? hasElectronApi()) && onOpenSharing && (
        <div className="home-agents-row" aria-label="Phone">
          <div className="home-agent-item">
            <span className="home-agent-name">Phone</span>
            <button
              type="button"
              className="link small"
              onClick={onOpenSharing}
              data-testid="open-sharing"
            >
              Share with phone
            </button>
          </div>
        </div>
      )}

      {/* 3. Recents as a thumbnail grid, pinned first, searchable */}
      {recents.length > 0 && (
        <section className="recents home-recents" aria-label="Recent files">
          <div className="recents-head">
            <h2>Recent</h2>
            <input
              className="recent-search"
              type="search"
              value={recentQuery}
              onChange={(e) => setRecentQuery(e.target.value)}
              placeholder="Search recent files…"
              autoComplete="off"
              aria-label="Search recent files"
            />
          </div>
          {pinnedRecents.length > 0 && (
            <div className="recent-group">
              <h3>Pinned</h3>
              <ul className="recent-grid">{pinnedRecents.map(renderRecent)}</ul>
            </div>
          )}
          {recentGroups.map((group) => (
            <div key={group.key} className="recent-group">
              <h3>{group.label}</h3>
              <ul className="recent-grid">{group.items.map(renderRecent)}</ul>
            </div>
          ))}
          {q && visibleCount === 0 && (
            <p className="muted small">No recent files match “{recentQuery}”.</p>
          )}
        </section>
      )}
    </div>
  );
}
