export type DayBucket = "today" | "yesterday" | "earlier";

function startOfDay(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function dayBucket(at: number, now = Date.now()): DayBucket {
  const today = startOfDay(now);
  const then = startOfDay(at);
  if (then >= today) return "today";
  if (then >= today - 86_400_000) return "yesterday";
  return "earlier";
}

export function relativeTime(at: number, now = Date.now()): string {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(at).toLocaleDateString();
}
