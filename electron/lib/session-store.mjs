// Files the person opened in this app, remembered by the main process for session restore.
// The renderer only ever sees opaque ids; it cannot add paths here or ask for one by path.
import { randomBytes } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { dirname } from "node:path";

const ID = /^[0-9a-f]{32}$/;
const MAX_BYTES = 1024 * 1024;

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
  /** Newest first. @type {Promise<{ id: string, path: string }[]>} */
  let entries = null;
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
          ? data.entries.filter((e) => e && ID.test(e.id) && typeof e.path === "string" && e.path).slice(0, limit)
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
    /** Remember a path the person opened; returns its opaque id (stable for the same path). */
    async record(path) {
      const list = await load();
      const existing = list.find((e) => key(e.path) === key(path));
      const entry = existing ?? { id: randomBytes(16).toString("hex"), path };
      const next = [entry, ...list.filter((e) => e !== existing)].slice(0, limit);
      list.splice(0, list.length, ...next);
      await save(next);
      return entry.id;
    },
    /** The recorded path for an id, or undefined for anything this store did not hand out. */
    async resolve(id) {
      if (typeof id !== "string" || !ID.test(id)) return undefined;
      return (await load()).find((e) => e.id === id)?.path;
    },
    /** Resolves once pending writes reach disk (tests). */
    flush: () => writing,
  };
}
