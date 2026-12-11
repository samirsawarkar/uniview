import type { Recent } from "../recents";

const KEY = "uniview.pinned-recents.v1";

/** A stable key for a recent row, matching how recents de-duplicate themselves. */
export function recentPinKey(r: Pick<Recent, "name" | "path" | "remote">): string {
  if (r.remote) return `remote|${r.remote.hostId}|${r.remote.rootId}|${r.remote.path}`;
  if (r.path) return `local|${r.path}`;
  return `name|${r.name}`;
}

export function loadPinned(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

export function savePinned(keys: string[]): string[] {
  const unique = [...new Set(keys)];
  try {
    localStorage.setItem(KEY, JSON.stringify(unique));
  } catch {
    /* storage unavailable: pins are not remembered */
  }
  return unique;
}
