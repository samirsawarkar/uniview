/**
 * Markdown reading-view helpers: GitHub heading slugs, front matter, footnotes,
 * code-fence chrome, and remembered view state. No React, no markdown parser.
 */

export interface MdHeading {
  level: number;
  text: string;
  id: string;
}

export interface FrontMatterEntry {
  key: string;
  value: string;
}

export interface Footnote {
  id: string;
  n: number;
  text: string;
}

export interface MdDocState {
  mode: "preview" | "source";
  scrollTop: number;
}

const STATE_KEY = "uniview.mdstate.v1";
const MAX_STATES = 100;

/** GitHub's slug: lower-case, punctuation stripped, spaces to hyphens, Unicode letters kept. */
export function githubSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

function uniqueId(base: string, used: Set<string>): string {
  const start = base || "section";
  let id = start;
  let n = 1;
  while (used.has(id)) id = `${start}-${n++}`;
  return id;
}

/** Give headings stable GitHub-style ids plus a hover "#" anchor; returns them in document order. */
export function applyHeadingAnchors(root: HTMLElement): MdHeading[] {
  const used = new Set<string>();
  const headings: MdHeading[] = [];
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("h1, h2, h3, h4"))) {
    if (el.closest(".md-footnotes")) continue;
    const anchor = Array.from(el.children).find((child) => child.classList.contains("md-anchor"));
    let text = (el.textContent ?? "").trim();
    if (anchor) text = text.slice(0, -(anchor.textContent?.length ?? 0)).trim();
    const id = el.id || uniqueId(githubSlug(text), used);
    el.id = id;
    used.add(id);
    if (!anchor) {
      const link = document.createElement("a");
      link.className = "md-anchor";
      link.href = `#${id}`;
      link.setAttribute("aria-label", `Link to ${text}`);
      link.textContent = "#";
      el.appendChild(link);
    }
    headings.push({ level: Number(el.tagName.slice(1)), text, id });
  }
  return headings;
}

/** The last heading at or above the reading line; used for the outline's active entry. */
export function pickActiveHeading(ids: string[], tops: number[], scrollTop: number, offset: number): string | null {
  if (ids.length === 0) return null;
  const line = scrollTop + offset;
  let active = ids[0] ?? null;
  for (let i = 0; i < ids.length; i++) {
    const top = tops[i];
    if (top === undefined || top > line) break;
    active = ids[i] ?? active;
  }
  return active;
}

const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function unquote(value: string): string {
  return /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/** Move a leading `---` key/value block out of the markdown so it renders as a table, not an <hr>. */
export function splitFrontMatter(text: string): { entries: FrontMatterEntry[]; body: string } {
  const match = FRONT_MATTER.exec(text);
  if (!match) return { entries: [], body: text };
  const entries: FrontMatterEntry[] = [];
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (pair) entries.push({ key: pair[1] ?? "", value: unquote((pair[2] ?? "").trim()) });
  }
  if (entries.length === 0) return { entries: [], body: text };
  return { entries, body: text.slice(match[0].length) };
}

const FENCE_LINE = /^\s*(?:```|~~~)/;

/**
 * Turn `[^id]` references into numbered superscript links and drop their definitions.
 * `marked` has no footnote rule, so this is the smallest thing that renders them.
 */
export function extractFootnotes(text: string): { body: string; notes: Footnote[] } {
  const definitions = new Map<string, string>();
  const kept: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    const definition = inFence ? null : /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(line);
    if (definition) {
      definitions.set(definition[1] ?? "", definition[2] ?? "");
      continue;
    }
    kept.push(line);
  }
  if (definitions.size === 0) return { body: text, notes: [] };

  const notes: Footnote[] = [];
  const numbers = new Map<string, number>();
  inFence = false;
  const body = kept
    .map((line) => {
      if (FENCE_LINE.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // ponytail: references inside inline code are rewritten too; only fenced blocks are exempt.
      return line.replace(/\[\^([^\]\s]+)\]/g, (whole, id: string) => {
        const definition = definitions.get(id);
        if (definition === undefined) return whole;
        let n = numbers.get(id);
        if (n === undefined) {
          n = notes.length + 1;
          numbers.set(id, n);
          notes.push({ id, n, text: definition });
        }
        return `<sup class="md-fn-ref"><a href="#fn-${id}" id="fnref-${id}">${n}</a></sup>`;
      });
    })
    .join("\n");
  return { body, notes };
}

function decodeEntities(html: string): string {
  return html
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const FENCE = /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g;

export type Highlighter = (code: string, language?: string) => string | null;

/** Add a language label and a copy button to every fenced block, highlighting it with highlight.js. */
export function enhanceFences(html: string, highlight: Highlighter): string {
  return html.replace(FENCE, (_match, rawLanguage: string | undefined, escaped: string) => {
    const language = (rawLanguage ?? "").trim().toLowerCase().replace(/[^\w+#.-]/g, "");
    const code = decodeEntities(escaped).replace(/\n$/, "");
    const highlighted = language ? highlight(code, language) : null;
    const label = escapeHtml(language || "text");
    const codeHtml = highlighted ?? escapeHtml(code);
    return (
      `<div class="md-code" data-lang="${label}">` +
      `<div class="md-code-head"><span>${label}</span>` +
      `<button type="button" class="md-code-copy" aria-label="Copy code">Copy</button></div>` +
      `<pre><code class="hljs${language ? ` language-${language}` : ""}">${codeHtml}</code></pre></div>`
    );
  });
}

const IMG_TAG = /<img\b[^>]*>/gi;

function attr(tag: string, name: string): string {
  return new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag)?.[1] ?? "";
}

/**
 * The offline sanitiser drops relative URLs, which would make local images vanish silently.
 * Show the alt text and path instead; resolving the file needs shell IPC ("Needs IPC").
 */
export function placeRelativeImages(html: string): string {
  return html.replace(IMG_TAG, (tag) => {
    const src = attr(tag, "src");
    if (!src || /^(?:data:image\/|https?:)/i.test(src)) return tag;
    const alt = attr(tag, "alt").trim();
    const label = alt ? `${alt} (${src})` : src;
    return `<span class="md-img-missing" role="img" aria-label="${escapeHtml(label)}">image: ${escapeHtml(label)}</span>`;
  });
}

/** Post-render DOM touches that keep React in charge of the HTML string. */
export function decorateArticle(root: HTMLElement): void {
  for (const table of Array.from(root.querySelectorAll("table"))) {
    const parent = table.parentElement;
    if (parent?.classList.contains("md-table-wrap")) continue;
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    parent?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }
  for (const box of Array.from(root.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"]'))) {
    box.disabled = true;
    box.parentElement?.classList.add("md-task");
    box.parentElement?.parentElement?.classList.add("md-task-list");
  }
  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href^="http"], a[href^="mailto"]'))) {
    link.title = "External link (opens outside UniView)";
  }
}

type StateMap = Record<string, MdDocState>;

function readStates(): StateMap {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object" ? (parsed as StateMap) : {};
  } catch {
    return {};
  }
}

export function loadDocState(key: string): MdDocState | null {
  const state = readStates()[key];
  if (!state || (state.mode !== "preview" && state.mode !== "source")) return null;
  return { mode: state.mode, scrollTop: Number(state.scrollTop) || 0 };
}

export function saveDocState(key: string, state: MdDocState): void {
  const states = readStates();
  states[key] = state;
  const keys = Object.keys(states);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_STATES))) delete states[stale];
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(states));
  } catch {
    /* private mode: mode/scroll simply are not remembered */
  }
}
