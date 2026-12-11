/** Subtitle timing offset: VLC/mpv-style 100 ms steps, shown in a bubble. No DOM. */

export const SUBTITLE_DELAY_STEP = 0.1;
/** Nothing useful needs more than ten seconds of subtitle offset. */
export const SUBTITLE_DELAY_LIMIT = 10;

export function stepSubtitleDelay(current: number, delta: number): number {
  const base = Number.isFinite(current) ? current : 0;
  const change = Number.isFinite(delta) ? delta : 0;
  const next = Math.round((base + change) * 10) / 10;
  return Math.max(-SUBTITLE_DELAY_LIMIT, Math.min(SUBTITLE_DELAY_LIMIT, next));
}

export function formatSubtitleDelay(seconds: number): string {
  const ms = Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000);
  if (ms === 0) return "0 ms";
  return `${ms > 0 ? "+" : "-"}${Math.abs(ms)} ms`;
}
