import { loadPinned, recentPinKey } from "./tabs/pinned";

export interface RemoteRef {
  hostId: string;
  rootId: string;
  rootName: string;
  path: string;
  mtime: number;
}

export interface Recent {
  name: string;
  path?: string;
  size: number;
  openedAt: number;
  remote?: RemoteRef;
  icon?: string;
  /** Opaque main-process id; reopen through the session record instead of a path when present. */
  restoreId?: string;
}

const KEY = "uniview.recents.v1";
const MAX = 50;

function read(): Recent[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((r): r is Recent => typeof r?.name === "string") : [];
  } catch {
    return [];
  }
}

function write(list: Recent[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable (private mode): recents simply are not remembered */
  }
}

export function loadRecents(): Recent[] {
  return read().sort((a, b) => b.openedAt - a.openedAt);
}

const same = (
  a: Pick<Recent, "name" | "path" | "remote">,
  b: Pick<Recent, "name" | "path" | "remote">,
) => {
  if (a.remote || b.remote) {
    if (!a.remote || !b.remote) return false;
    return (
      a.remote.hostId === b.remote.hostId &&
      a.remote.rootId === b.remote.rootId &&
      a.remote.path === b.remote.path
    );
  }
  return a.path ? a.path === b.path : !b.path && a.name === b.name;
};

export function rememberRecent(entry: Omit<Recent, "openedAt">): Recent[] {
  const existing = read();
  const prev = existing.find((r) => same(r, entry));
  const nextEntry: Recent = { ...entry, openedAt: Date.now() };
  if (entry.icon ?? prev?.icon) nextEntry.icon = entry.icon ?? prev?.icon;
  // Keep the main-issued id when the same file is later opened by path, so recents still reopen by record.
  if (!nextEntry.restoreId && prev?.restoreId) nextEntry.restoreId = prev.restoreId;
  const merged = [nextEntry, ...existing.filter((r) => !same(r, entry))];
  // Pinned rows survive any number of newer opens; only the unpinned tail is capped.
  const pinnedKeys = new Set(loadPinned());
  const pinned = merged.filter((r) => pinnedKeys.has(recentPinKey(r)));
  const rest = merged.filter((r) => !pinnedKeys.has(recentPinKey(r))).slice(0, MAX);
  const list = [...pinned, ...rest];
  write(list);
  return list;
}

export function updateRecentIcon(path: string, icon: string): Recent[] {
  const existing = read();
  let changed = false;
  const next = existing.map((r) => {
    if (!r.remote && r.path === path && r.icon !== icon) {
      changed = true;
      return { ...r, icon };
    }
    return r;
  });
  if (changed) write(next);
  return next.sort((a, b) => b.openedAt - a.openedAt);
}

export function forgetRecent(entry: Recent): Recent[] {
  const list = read().filter((r) => !same(r, entry));
  write(list);
  return list.sort((a, b) => b.openedAt - a.openedAt);
}
