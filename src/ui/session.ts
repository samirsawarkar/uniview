/**
 * Tab order and the active tab of the last session, keyed by the desktop shell's opaque restore ids.
 * No paths are stored here: the main process owns the id -> path record and decides what can be reopened.
 * The first window uses the main slot; every other window saves into its own slot, and a slot is folded into
 * the main slot when its window closes. The main slot always writes those folded tabs too, so a later save by
 * the first window cannot overwrite them; the first window adopts them on the next launch.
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
/** Tabs folded in from closed windows, waiting for the first window's next launch. */
const CLOSED_KEY = `${KEY}:closed`;
const ID = /^[0-9a-f]{32}$/;
const MAX_TABS = 50;
const MAX_BYTES = 1024 * 1024;

function slotKey(slot: string): string {
  return slot && slot !== "main" ? `${KEY}:${slot}` : KEY;
}

function parse(raw: string | null): SavedSession | null {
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
}

function readKey(key: string): SavedSession | null {
  try {
    return parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function readSlot(slot: string): SavedSession | null {
  return readKey(slotKey(slot));
}

function union(primary: SavedTab[], extra: SavedTab[]): SavedTab[] {
  const seen = new Set(primary.map((t) => t.id));
  return [...primary, ...extra.filter((t) => !seen.has(t.id))].slice(0, MAX_TABS);
}

export function loadSession(slot = "main"): SavedSession | null {
  try {
    if (slot !== "main") return readSlot(slot);
    localStorage.removeItem(LEGACY_KEY);
    const main = readSlot("main");
    const closed = readKey(CLOSED_KEY);
    // The first window adopts folded tabs once; from then on they are its own tabs and each save keeps them.
    if (closed) localStorage.removeItem(CLOSED_KEY);
    const tabs = union(main?.tabs ?? [], closed?.tabs ?? []);
    if (!tabs.length) return null;
    return { tabs, active: main?.active ?? 0 };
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
    const out = slot === "main" ? union(list, readKey(CLOSED_KEY)?.tabs ?? []) : list;
    if (!out.length) {
      localStorage.removeItem(slotKey(slot));
      return;
    }
    const index = Math.max(0, Math.min(Number.isFinite(active) ? Math.trunc(active) : 0, out.length - 1));
    localStorage.setItem(slotKey(slot), JSON.stringify({ tabs: out, active: index }));
  } catch {
    /* storage unavailable: the session simply is not remembered */
  }
}

/** Fold a closing window's saved tabs into the main slot, then forget its own slot (called on pagehide). */
export function mergeSessionSlot(slot: string): void {
  if (!slot || slot === "main") return;
  try {
    const own = readSlot(slot);
    if (own) {
      const tabs = union(readKey(CLOSED_KEY)?.tabs ?? [], own.tabs);
      localStorage.setItem(CLOSED_KEY, JSON.stringify({ tabs, active: 0 }));
    }
    localStorage.removeItem(slotKey(slot));
  } catch {
    /* storage unavailable */
  }
}
