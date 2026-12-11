// Sandboxed preload: the only bridge between the UI and the main process. Keep in sync with src/shells/electron.ts.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const listeners = new Set();
const queued = [];
const shareListeners = new Set();
const viewListeners = new Set();
const reviewListeners = new Set();
const closeTabListeners = new Set();
const agentMessageListeners = new Set();
const agentSessionStateListeners = new Set();
const openAgentsListeners = new Set();
const openShareListeners = new Set();
const themeListeners = new Set();
const fullScreenListeners = new Set();

const sessionSlotArg = process.argv.find((arg) => arg.startsWith("--uniview-session-slot="));
const windowSession = {
  id: sessionSlotArg ? sessionSlotArg.slice("--uniview-session-slot=".length) : "main",
  restore: process.argv.includes("--uniview-restore-session"),
};

/** Resolve real OS File handles here, in the isolated world; a File the page builds in JS has no disk path. */
function pathsFromFiles(files) {
  const paths = [];
  for (const file of Array.isArray(files) ? files : []) {
    try {
      const p = webUtils.getPathForFile(file);
      if (p) paths.push(p);
    } catch {
      // not a real OS file: it contributes no path, and main refuses an empty list
    }
  }
  return paths.slice(0, 100);
}

ipcRenderer.on("open-files", (_e, files) => {
  if (!Array.isArray(files)) return;
  if (!listeners.size) queued.push(files);
  for (const cb of listeners) cb(files);
});

ipcRenderer.on("share:changed", (_e, state) => {
  for (const cb of shareListeners) cb(state);
});

ipcRenderer.on("agent:show-view", (_e, item) => {
  for (const cb of viewListeners) cb(item);
});

ipcRenderer.on("agent:show-review", (_e, item) => {
  for (const cb of reviewListeners) cb(item);
});

ipcRenderer.on("agent:close-tab", (_e, scopeId) => {
  for (const cb of closeTabListeners) cb(scopeId);
});

ipcRenderer.on("agent:message", (_e, msg) => {
  for (const cb of agentMessageListeners) cb(msg);
});

ipcRenderer.on("agent:session-state", (_e, state) => {
  for (const cb of agentSessionStateListeners) cb(state);
});

ipcRenderer.on("view:agents", () => {
  for (const cb of openAgentsListeners) cb();
});

ipcRenderer.on("view:share", () => {
  for (const cb of openShareListeners) cb();
});

ipcRenderer.on("view:theme", (_e, theme) => {
  for (const cb of themeListeners) cb(theme);
});

ipcRenderer.on("uniview:full-screen-changed", (_e, on) => {
  if (typeof on !== "boolean") return;
  for (const cb of fullScreenListeners) cb(on);
});

contextBridge.exposeInMainWorld("uniview", {
  pickFiles: () => ipcRenderer.invoke("uniview:pick"),
  restoreSession: (id) => ipcRenderer.invoke("uniview:session-restore", String(id)),
  openRecent: (id) => ipcRenderer.invoke("uniview:open-recent", String(id)),
  openToken: (token) => ipcRenderer.invoke("uniview:open-token", String(token)),
  sessionMissing: (ids) =>
    ipcRenderer.invoke("uniview:session-missing", Array.isArray(ids) ? ids.map(String).slice(0, 50) : []),
  windowSession,
  reopenAgent: (scopeId, token) =>
    ipcRenderer.invoke("uniview:reopen-agent", String(scopeId), String(token)),
  viewGrant: (scopeIdOrArgs, maybePath) => {
    let scopeId, p;
    if (scopeIdOrArgs && typeof scopeIdOrArgs === "object") {
      scopeId = scopeIdOrArgs.scopeId;
      p = scopeIdOrArgs.path;
    } else {
      scopeId = scopeIdOrArgs;
      p = maybePath;
    }
    return ipcRenderer.invoke("agent:view-grant", {
      scopeId: String(scopeId ?? ""),
      path: String(p ?? ""),
    });
  },
  readRange: (token, start, end, scopeId) =>
    ipcRenderer.invoke(
      "uniview:read",
      String(token),
      Number(start),
      Number(end),
      scopeId ? String(scopeId) : undefined
    ),
  thumbnail: (token, size, scopeId) =>
    ipcRenderer.invoke(
      "uniview:thumb",
      String(token),
      Number(size),
      scopeId ? String(scopeId) : undefined
    ),
  fileIcon: (token, size = "normal", scopeId) =>
    ipcRenderer.invoke(
      "uniview:file-icon",
      String(token),
      String(size),
      scopeId ? String(scopeId) : undefined
    ),
  reveal: (token) => ipcRenderer.send("uniview:reveal", String(token)),
  media: {
    info: (token, scopeId, caps) =>
      ipcRenderer.invoke(
        "media:info",
        String(token),
        scopeId ? String(scopeId) : undefined,
        caps && typeof caps === "object" ? caps : undefined
      ),
    siblings: (token) => ipcRenderer.invoke("media:siblings", String(token)),
    subtitles: (token) => ipcRenderer.invoke("media:subtitles", String(token)),
    subtitleEmbedded: (token, index, scopeId) =>
      ipcRenderer.invoke(
        "media:subtitle-embedded",
        String(token),
        Number(index),
        scopeId ? String(scopeId) : undefined
      ),
    stream: (token, opts) => {
      const o = opts && typeof opts === "object" ? opts : {};
      return ipcRenderer.invoke("media:stream", String(token), {
        start: typeof o.start === "number" ? o.start : 0,
        audioIndex: Number.isInteger(o.audioIndex) ? o.audioIndex : undefined,
        caps: o.caps && typeof o.caps === "object" ? o.caps : {},
        scopeId: o.scopeId ? String(o.scopeId) : undefined,
      });
    },
    pickSubtitle: () => ipcRenderer.invoke("media:pick-subtitle"),
  },
  tabClosed: (scopeId) => ipcRenderer.send("uniview:tab-closed", String(scopeId)),
  /** Open one real OS File; main refuses the empty path a page-built File yields. */
  openFile: (file) => ipcRenderer.invoke("uniview:drop", pathsFromFiles([file])),

  /** Turn real OS-dropped File handles into recorded opens; the preload, not the renderer, resolves paths. */
  openDropped: (files) => ipcRenderer.invoke("uniview:drop", pathsFromFiles(files)),
  onOpenFiles: (cb) => {
    if (typeof cb !== "function") return () => {};
    listeners.add(cb);
    for (const files of queued.splice(0)) cb(files);
    return () => listeners.delete(cb);
  },
  onAgentShowView: (cb) => {
    if (typeof cb !== "function") return () => {};
    viewListeners.add(cb);
    return () => viewListeners.delete(cb);
  },
  onAgentShowReview: (cb) => {
    if (typeof cb !== "function") return () => {};
    reviewListeners.add(cb);
    return () => reviewListeners.delete(cb);
  },
  onAgentCloseTab: (cb) => {
    if (typeof cb !== "function") return () => {};
    closeTabListeners.add(cb);
    return () => closeTabListeners.delete(cb);
  },
  newWindow: () => ipcRenderer.send("uniview:new-window"),
  sendMessage: (args) => ipcRenderer.invoke("agent:send-message", args),
  endSession: (sessionId) => ipcRenderer.invoke("agent:end-session", String(sessionId)),
  onAgentMessage: (cb) => {
    if (typeof cb !== "function") return () => {};
    agentMessageListeners.add(cb);
    return () => agentMessageListeners.delete(cb);
  },
  onAgentSessionState: (cb) => {
    if (typeof cb !== "function") return () => {};
    agentSessionStateListeners.add(cb);
    return () => agentSessionStateListeners.delete(cb);
  },
  ready: () => ipcRenderer.send("uniview:ready"),
  // Test-only capability: renderer test hooks stay off unless main passed the flag (never in a packaged build).
  e2eHooks: process.argv.includes("--uniview-e2e"),
  connectStatus: () => ipcRenderer.invoke("agents:connect-status"),
  connect: (client) => ipcRenderer.invoke("agents:connect", String(client)),
  disconnect: (client) => ipcRenderer.invoke("agents:disconnect", String(client)),
  onOpenAgents: (cb) => {
    if (typeof cb !== "function") return () => {};
    openAgentsListeners.add(cb);
    return () => openAgentsListeners.delete(cb);
  },
  onOpenShare: (cb) => {
    if (typeof cb !== "function") return () => {};
    openShareListeners.add(cb);
    return () => openShareListeners.delete(cb);
  },
  onTheme: (cb) => {
    if (typeof cb !== "function") return () => {};
    themeListeners.add(cb);
    return () => themeListeners.delete(cb);
  },
  setFullScreen: (on) => ipcRenderer.invoke("uniview:set-full-screen", on === true),
  onFullScreenChange: (cb) => {
    if (typeof cb !== "function") return () => {};
    fullScreenListeners.add(cb);
    return () => fullScreenListeners.delete(cb);
  },

  // Review tab desktop IPC. Receipts are named by the grant token of a file the person opened, never by a
  // path; main resolves the token itself. Only the known fields are forwarded, with their types checked.
  review: {
    open: (args) => {
      const a = args && typeof args === "object" ? args : {};
      const out = {};
      if (a.receiptToken != null) out.receiptToken = String(a.receiptToken);
      if (a.receiptBytes != null) out.receiptBytes = a.receiptBytes;
      return ipcRenderer.invoke("review:open", out);
    },
    decide: (args) => {
      const a = args && typeof args === "object" ? args : {};
      return ipcRenderer.invoke("review:decide", {
        reviewId: String(a.reviewId),
        decision: String(a.decision),
        comment: a.comment == null ? undefined : String(a.comment),
      });
    },
    dismiss: (reviewId) => ipcRenderer.invoke("review:dismiss", String(reviewId)),
    refresh: (reviewId) => ipcRenderer.invoke("review:refresh", String(reviewId)),
  },

  // Sharing this computer with paired devices (host side).
  share: {
    state: () => ipcRenderer.invoke("share:state"),
    setEnabled: (on) => ipcRenderer.invoke("share:set-enabled", !!on),
    pickFolder: () => ipcRenderer.invoke("share:pick-folder"),
    syncthing: () => ipcRenderer.invoke("share:syncthing"),
    addRoot: (path, name) => ipcRenderer.invoke("share:add-root", String(path), name == null ? undefined : String(name)),
    removeRoot: (id) => ipcRenderer.invoke("share:remove-root", String(id)),
    removeDevice: (id) => ipcRenderer.invoke("share:remove-device", String(id)),
    offer: () => ipcRenderer.invoke("share:offer"),
    cancelOffer: () => ipcRenderer.invoke("share:cancel-offer"),
    onChanged: (cb) => {
      if (typeof cb !== "function") return () => {};
      shareListeners.add(cb);
      return () => shareListeners.delete(cb);
    },
  },

  // Talking to another computer's sharing service (client side), LAN only.
  remotePost: (host, port, path, body, type, timeoutMs) => ipcRenderer.invoke("remote:post", String(host), Number(port), String(path), body, String(type), timeoutMs),

  // Agents panel desktop IPC (P17b-2). Exposes only list, revoke, and activity.
  agents: {
    list: () => ipcRenderer.invoke("agents:list"),
    revoke: (args) => {
      const clientId = typeof args === "object" && args !== null ? args.clientId : args;
      return ipcRenderer.invoke("agents:revoke", { clientId: String(clientId) });
    },
    activity: (args) => {
      const limit = typeof args === "object" && args !== null ? args.limit : args;
      return ipcRenderer.invoke("agents:activity", { limit: limit === undefined ? 100 : Number(limit) });
    },
  },
});
