// Files the person opened in this app, remembered by the main process for session restore.
// The renderer only ever sees opaque ids; it cannot add paths here or ask for one by path.
import { randomBytes } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { dirname } from "node:path";

const ID = /^[0-9a-f]{32}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_PATH = 32767;

/**
 * A path session.json may restore: absolute, no NUL, no device namespace, and no UNC unless the person opened
 * the file over UNC (such entries carry an `unc` marker written by the main-process open path).
 *
 * @param {unknown} path
 * @param {{ platform?: string, allowUnc?: boolean }} [opts]
 * @returns {boolean}
 */
export function isSessionPath(path, { platform = process.platform, allowUnc = false } = {}) {
  if (typeof path !== "string" || !path || path.length > MAX_PATH) return false;
  if (path.includes("\0")) return false;
  // Device namespaces: \\.\ and \\?\ (also written with forward slashes).
  if (/^[\\/]{2}[?.][\\/]/.test(path)) return false;
  const unc = /^[\\/]{2}[^\\/]/.test(path);
  if (unc) return allowUnc && platform === "win32";
  return platform === "win32" ? /^[a-zA-Z]:[\\/]/.test(path) : path.startsWith("/");
}

const isUnc = (path) => /^[\\/]{2}[^\\/]/.test(path);

/**
 * @param {{ file: string, fs?: typeof fsPromises, limit?: number, platform?: string, maxBytes?: number }} opts
 */
export function createSessionStore({
  file,
  fs = fsPromises,
  limit = 50,
  platform = process.platform,
  maxBytes = MAX_BYTES,
}) {
  const key = (p) => (platform === "win32" ? p.toLowerCase() : p);
  /** Newest first. @type {Promise<{ id: string, path: string, unc?: boolean }[]>} */
  let entries = null;
  /** Restore ids claimed by a window this run; a manual restore from another window is refused. */
  const windowBindings = new Map();
  let writing = Promise.resolve();

  // Read at most maxBytes + 1: a large or replaced file is treated as no record, never parsed whole.
  async function readCapped() {
    let handle;
    try {
      handle = await fs.open(file, "r");
      const info = await handle.stat();
      const size = Math.min(Number(info.size) || 0, maxBytes + 1);
      const buf = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buf, 0, size, 0);
      return bytesRead > maxBytes ? "" : buf.toString("utf8", 0, bytesRead);
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  const load = () =>
    (entries ??= readCapped().then(
      (raw) => {
        const data = JSON.parse(raw);
        return Array.isArray(data?.entries)
          ? data.entries
              .filter((e) => e && ID.test(e.id) && isSessionPath(e.path, { platform, allowUnc: e.unc === true }))
              .slice(0, limit)
          : [];
      },
      () => [],
    ).catch(() => []));

  const save = (list) => {
    writing = writing
      .then(async () => {
        await fs.mkdir(dirname(file), { recursive: true });
        // Write a sibling temp file, then rename over the record: a crash leaves the old file intact.
        const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await fs.writeFile(tmp, JSON.stringify({ entries: list }), "utf8");
          await fs.rename(tmp, file);
        } catch (err) {
          await fs.unlink(tmp).catch(() => {});
          throw err;
        }
      })
      .catch((err) => console.warn("Could not save the session record", err?.message));
    return writing;
  };

  return {
    /**
     * Remember a path the person opened; returns its opaque id (stable for the same path). Pass windowId for
     * ids minted for one window; userOpened lets a UNC path the person chose through the OS in.
     */
    async record(path, { windowId, userOpened = false } = {}) {
      if (!isSessionPath(path, { platform, allowUnc: userOpened && isUnc(path) })) {
        throw new Error("Invalid session path");
      }
      const list = await load();
      const existing = list.find((e) => key(e.path) === key(path));
      const entry = existing ?? { id: randomBytes(16).toString("hex"), path, ...(isUnc(path) ? { unc: true } : {}) };
      if (existing && isUnc(path)) existing.unc = true;
      if (windowId !== undefined) windowBindings.set(entry.id, windowId);
      const next = [entry, ...list.filter((e) => e !== existing)].slice(0, limit);
      list.splice(0, list.length, ...next);
      await save(next);
      return entry.id;
    },
    /**
     * The recorded path for an id, or undefined for anything this store did not hand out. A manual restore
     * (windowId given) binds the id to that window; another window cannot then redeem it.
     */
    async resolve(id, windowId) {
      if (typeof id !== "string" || !ID.test(id)) return undefined;
      const entry = (await load()).find((e) => e.id === id);
      if (!entry) return undefined;
      if (windowId !== undefined) {
        const bound = windowBindings.get(id);
        if (bound !== undefined && bound !== windowId) return undefined;
        windowBindings.set(id, windowId);
      }
      return entry.path;
    },
    /** Resolves once pending writes reach disk (tests). */
    flush: () => writing,
  };
}
