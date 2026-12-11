/**
 * Tab order and the active tab of the last session, keyed by the desktop shell's opaque restore ids.
 * No paths are stored here: the main process owns the id -> path record and decides what can be reopened.
 * The first window uses the main slot; every other window gets its own slot and merges into main on quit.
 */
export interface SavedTab {
  /** Opaque restore id handed out by the main process. */
  id: string;
  /** File name for the tab label before the file is loaded. */
  name: string;
}

export interface SavedSession {
  tabs: SavedTab[];
  /** Index into tabs of the tab that was active, 0 when the stored value is unusable. */
  active: number;
}

const KEY = "uniview.session.v2";
/** v1 stored raw paths; it is deleted on sight so no path lingers in renderer storage. */
const LEGACY_KEY = "uniview.session.v1";
const ID = /^[0-9a-f]{32}$/;
const MAX_TABS = 50;
const MAX_BYTES = 1024 * 1024;

function slotKey(slot: string): string {
  return slot && slot !== "main" ? `${KEY}:${slot}` : KEY;
}

export function loadSession(slot = "main"): SavedSession | null {
  try {
    if (slot === "main") localStorage.removeItem(LEGACY_KEY);
    const raw = localStorage.getItem(slotKey(slot));
    if (!raw || raw.length > MAX_BYTES) return null;
    const data = JSON.parse(raw) as { tabs?: unknown; active?: unknown };
    const tabs = Array.isArray(data?.tabs)
      ? data.tabs
          .filter((t): t is SavedTab => !!t && typeof t.id === "string" && ID.test(t.id) && typeof t.name === "string")
          .map((t) => ({ id: t.id, name: t.name }))
          .slice(0, MAX_TABS)
      : [];
    if (!tabs.length) return null;
    const active =
      typeof data.active === "number" && Number.isInteger(data.active) && data.active >= 0 && data.active < tabs.length
        ? data.active
        : 0;
    return { tabs, active };
  } catch {
    return null;
  }
}

export function saveSession(tabs: SavedTab[], active: number, slot = "main"): void {
  const list = tabs
    .filter((t) => ID.test(t.id))
    .map((t) => ({ id: t.id, name: t.name }))
    .slice(0, MAX_TABS);
  try {
    if (!list.length) {
      localStorage.removeItem(slotKey(slot));
      return;
    }
    const index = Math.max(0, Math.min(Number.isFinite(active) ? Math.trunc(active) : 0, list.length - 1));
    localStorage.setItem(slotKey(slot), JSON.stringify({ tabs: list, active: index }));
  } catch {
    /* storage unavailable: the session simply is not remembered */
  }
}

export function clearSession(slot = "main"): void {
  try {
    localStorage.removeItem(slotKey(slot));
  } catch {
    /* storage unavailable */
  }
}

/** Fold a second window's saved tabs into the main session, then forget its slot (called on quit). */
export function mergeSessionSlot(slot: string): void {
  if (!slot || slot === "main") return;
  try {
    const own = loadSession(slot);
    if (own) {
      const primary = loadSession("main");
      const seen = new Set((primary?.tabs ?? []).map((t) => t.id));
      const tabs = [...(primary?.tabs ?? []), ...own.tabs.filter((t) => !seen.has(t.id))].slice(0, MAX_TABS);
      saveSession(tabs, primary?.active ?? 0);
    }
    localStorage.removeItem(slotKey(slot));
  } catch {
    /* storage unavailable */
  }
}
