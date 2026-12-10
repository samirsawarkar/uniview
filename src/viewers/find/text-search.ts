export interface FindOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

export interface HighlightOptions extends FindOptions {
  currentIndex?: number;
}

export interface TextRange {
  start: number;
  end: number;
}

const MAX_HITS = 10_000;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const prev = text[index - 1] ?? '';
  const curr = text[index] ?? '';
  return !WORD_CHAR.test(prev) || !WORD_CHAR.test(curr);
}

export function findAll(text: string, query: string, opts: FindOptions = {}): TextRange[] {
  if (!query) return [];
  const haystack = opts.caseSensitive ? text : text.toLowerCase();
  const needle = opts.caseSensitive ? query : query.toLowerCase();
  const hits: TextRange[] = [];
  let pos = 0;

  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    const end = idx + needle.length;
    if (!opts.wholeWord || (isWordBoundary(text, idx) && isWordBoundary(text, end))) {
      hits.push({ start: idx, end });
      if (hits.length >= MAX_HITS) break;
    }
    pos = end;
  }

  return hits;
}

const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'TD',
  'TH',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'MAIN',
  'NAV',
  'TR',
  'DT',
  'DD',
  'FIGCAPTION',
  'FIGURE',
  'ADDRESS',
  'HR',
]);

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT']);
const BLOCK_SEP = '\u0000';

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function isHiddenElement(el: HTMLElement): boolean {
  if (el.hidden) return true;
  // Computed style also catches elements hidden by a stylesheet class, not only inline styles.
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return style?.display === 'none' || style?.visibility === 'hidden';
}

export function highlightRanges(
  root: HTMLElement,
  query: string,
  opts: HighlightOptions = {},
): { marks: HTMLElement[]; hitMarks: HTMLElement[][]; clear(): void } {
  // marks has exactly one entry per hit (its first segment), so marks.length is the hit count.
  // hitMarks[i] lists every segment of hit i when it spans inline elements.
  const marks: HTMLElement[] = [];
  const allMarks: HTMLElement[] = [];
  if (!query) return { marks, hitMarks: [], clear: () => {} };

  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let offset = 0;

  const pushSeparator = () => {
    if (chunks.length > 0 && chunks[chunks.length - 1] !== BLOCK_SEP) {
      chunks.push(BLOCK_SEP);
      offset += 1;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag) || isHiddenElement(el)) return;
      if (tag === 'BR') {
        pushSeparator();
        return;
      }
      const isBlock = el !== root && BLOCK_TAGS.has(tag);
      if (isBlock) pushSeparator();
      for (let child = el.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
      if (isBlock) pushSeparator();
      return;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? '';
      if (text.length === 0) return;
      segments.push({ node: node as Text, start: offset, end: offset + text.length });
      chunks.push(text);
      offset += text.length;
    }
  };

  walk(root);

  const hits = findAll(chunks.join(''), query, opts);
  if (hits.length === 0) return { marks, hitMarks: [], clear: () => {} };

  const hitMarks: HTMLElement[][] = Array.from({ length: hits.length }, () => []);
  let hitIdx = 0;

  for (const seg of segments) {
    while (hitIdx < hits.length && hits[hitIdx]!.end <= seg.start) {
      hitIdx++;
    }
    if (hitIdx >= hits.length) break;
    if (hits[hitIdx]!.start >= seg.end) continue;

    const text = seg.node.nodeValue ?? '';
    const frag = document.createDocumentFragment();
    let cursor = 0;
    let i = hitIdx;

    while (i < hits.length && hits[i]!.start < seg.end) {
      const hit = hits[i]!;
      const localStart = Math.max(0, hit.start - seg.start);
      const localEnd = Math.min(text.length, hit.end - seg.start);

      if (localStart > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, localStart)));
      }
      const mark = document.createElement('mark');
      mark.className = 'uv-find-hit';
      mark.textContent = text.slice(localStart, localEnd);
      mark.dataset.hit = String(i);
      frag.appendChild(mark);
      allMarks.push(mark);
      hitMarks[i]!.push(mark);
      cursor = localEnd;

      if (hit.end <= seg.end) {
        i++;
        hitIdx = i;
      } else {
        break;
      }
    }

    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    seg.node.parentNode?.replaceChild(frag, seg.node);
  }

  for (const group of hitMarks) if (group[0]) marks.push(group[0]);

  const currentIdx = opts.currentIndex ?? 0;
  const currentHitMarks = hitMarks[currentIdx];
  if (currentHitMarks && currentHitMarks.length > 0) {
    for (const mark of currentHitMarks) {
      mark.classList.add('uv-find-current');
    }
    const first = currentHitMarks[0]!;
    if (typeof first.scrollIntoView === 'function') {
      first.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  const clear = () => {
    const parents = new Set<Node>();
    for (const mark of allMarks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parents.add(parent);
      parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
    }
    for (const parent of parents) {
      parent.normalize();
    }
    marks.length = 0;
    allMarks.length = 0;
  };

  return { marks, hitMarks, clear };
}
