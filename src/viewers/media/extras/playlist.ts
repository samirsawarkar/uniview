/** Folder playlist ordering: next/previous with repeat and shuffle. No DOM. */

export type RepeatMode = "off" | "one" | "all";

export const REPEAT_MODES: readonly RepeatMode[] = ["off", "one", "all"];

export function nextRepeatMode(mode: RepeatMode): RepeatMode {
  const index = REPEAT_MODES.indexOf(mode);
  return REPEAT_MODES[(index + 1) % REPEAT_MODES.length] ?? "off";
}

export function parseRepeatMode(raw: string | null): RepeatMode {
  return raw === "one" || raw === "all" ? raw : "off";
}

/**
 * Index of the item `direction` steps from `current`, or null at the end of a playlist
 * that does not repeat. `repeat: "one"` only matters when the media ends (the caller
 * replays the current item); manual next/previous still moves on, like VLC.
 */
export function stepIndex(
  current: number,
  length: number,
  direction: 1 | -1,
  opts: { repeat: RepeatMode; shuffle?: boolean; random?: () => number },
): number | null {
  if (!Number.isInteger(length) || length <= 0) return null;
  const inRange = Number.isInteger(current) && current >= 0 && current < length;

  if (opts.shuffle && length > 1) {
    const start = inRange ? current : 0;
    const random = opts.random ?? Math.random;
    const value = Math.min(Math.max(random(), 0), 0.999999);
    return (start + 1 + Math.floor(value * (length - 1))) % length;
  }

  const base = inRange ? current : direction > 0 ? -1 : length;
  const next = base + direction;
  if (next >= 0 && next < length) return next;
  return opts.repeat === "all" ? (next + length) % length : null;
}
