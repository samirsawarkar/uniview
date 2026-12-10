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
  const icon = entry.icon ?? prev?.icon;
  const nextEntry: Recent = icon ? { ...entry, icon, openedAt: Date.now() } : { ...entry, openedAt: Date.now() };
  const list = [nextEntry, ...existing.filter((r) => !same(r, entry))].slice(0, MAX);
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
