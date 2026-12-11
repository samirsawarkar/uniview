/**
 * Audio tags out of the ffprobe `stats` map (`Title`, `Artist`, `Album`, …).
 * The bridge sends tags as display strings, so this only reads and tidies them.
 */

export interface AudioTags {
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
}

/** Lower-case, drop a `tag:` prefix, and treat `_`, `-` and repeated spaces as one space. */
function normalizeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^tag:/, "")
    .replace(/[_\s-]+/g, " ");
}

export function readAudioTags(stats: Record<string, string> | null | undefined): AudioTags {
  if (!stats) return {};
  const byKey = new Map<string, string>();
  for (const [key, value] of Object.entries(stats)) {
    const name = normalizeKey(key);
    const text = typeof value === "string" ? value.trim() : "";
    if (name && text && !byKey.has(name)) byKey.set(name, text);
  }

  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = byKey.get(name);
      if (value) return value;
    }
    return undefined;
  };

  const tags: AudioTags = {};
  const title = pick("title");
  const artist = pick("artist", "album artist", "albumartist");
  const album = pick("album");
  const year = pick("year", "date", "date released");
  if (title) tags.title = title;
  if (artist) tags.artist = artist;
  if (album) tags.album = album;
  if (year) tags.year = year;
  return tags;
}
