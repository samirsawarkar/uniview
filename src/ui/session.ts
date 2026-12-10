/** The tabs to reopen on launch. Only local file paths are remembered; pages and agent tabs are not. */
export interface SavedSession {
  tabs: string[];
  /** Index into tabs of the tab that was active, 0 when the stored value is unusable. */
  active: number;
}

const KEY = "uniview.session.v1";

export function loadSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as { tabs?: unknown; active?: unknown };
    const tabs = Array.isArray(data?.tabs)
      ? data.tabs.filter((p): p is string => typeof p === "string" && p.length > 0)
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

export function saveSession(paths: string[], active: number): void {
  const tabs = paths.filter((p) => typeof p === "string" && p.length > 0);
  try {
    if (!tabs.length) {
      localStorage.removeItem(KEY);
      return;
    }
    const index = Math.max(0, Math.min(Number.isFinite(active) ? Math.trunc(active) : 0, tabs.length - 1));
    localStorage.setItem(KEY, JSON.stringify({ tabs, active: index }));
  } catch {
    /* storage unavailable: the session simply is not remembered */
  }
}

export function clearSession(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
}
