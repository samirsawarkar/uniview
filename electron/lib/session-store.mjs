// Files the person opened in this app, remembered by the main process for session restore.
// The renderer only ever sees opaque ids; it cannot add paths here or ask for one by path.
import { randomBytes } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { dirname } from "node:path";

const ID = /^[0-9a-f]{32}$/;

/**
 * @param {{ file: string, fs?: typeof fsPromises, limit?: number, platform?: string }} opts
 */
export function createSessionStore({ file, fs = fsPromises, limit = 100, platform = process.platform }) {
  const key = (p) => (platform === "win32" ? p.toLowerCase() : p);
  /** Newest first. @type {Promise<{ id: string, path: string }[]>} */
  let entries = null;
  let writing = Promise.resolve();

  const load = () =>
    (entries ??= fs.readFile(file, "utf8").then(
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
        await fs.writeFile(file, JSON.stringify({ entries: list }), "utf8");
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
