/** Resume points for audio and video, kept in one versioned storage entry. Pure: storage is injected. */

export interface ResumeStore {
  /** Saved position in seconds, or null when there is no usable point. */
  get(key: string): number | null;
  /** Remembers a position; ignores the first 10 s and forgets positions at the end. */
  set(key: string, time: number, duration: number): void;
  clear(key: string): void;
}

interface ResumeEntry {
  k: string;
  t: number;
  d: number;
  at: number;
}

const KEY = "uniview.resume.v1";
const DEFAULT_MAX = 500;
const MIN_TIME = 10;
const END_GAP_MIN = 15;
const END_GAP_RATIO = 0.05;
const MAX_AGE = 180 * 24 * 60 * 60 * 1000;

export function createResumeStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  opts: { max?: number; now?: () => number } = {},
): ResumeStore {
  const wanted = opts.max ?? DEFAULT_MAX;
  const max = Number.isFinite(wanted) && wanted >= 1 ? Math.floor(wanted) : DEFAULT_MAX;
  const now = opts.now ?? Date.now;

  function read(): ResumeEntry[] {
    try {
      const raw = storage.getItem(KEY);
      const list: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) return [];
      return list.filter(
        (e): e is ResumeEntry =>
          !!e &&
          typeof e.k === "string" &&
          Number.isFinite(e.t) &&
          Number.isFinite(e.d) &&
          Number.isFinite(e.at),
      );
    } catch {
      return [];
    }
  }

  function write(list: ResumeEntry[]): void {
    try {
      storage.setItem(KEY, JSON.stringify(list));
    } catch {
      /* storage full or blocked: the position is not remembered */
    }
  }

  return {
    get(key) {
      const entry = read().find((e) => e.k === key);
      if (!entry) return null;
      if (now() - entry.at > MAX_AGE) return null;
      return entry.t;
    },

    set(key, time, duration) {
      if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return;
      if (time < MIN_TIME) return;
      const others = read().filter((e) => e.k !== key);
      if (duration - time <= Math.max(END_GAP_MIN, duration * END_GAP_RATIO)) {
        // Watched to the end: there is nothing to resume.
        write(others);
        return;
      }
      write([{ k: key, t: time, d: duration, at: now() }, ...others].slice(0, max));
    },

    clear(key) {
      write(read().filter((e) => e.k !== key));
    },
  };
}
