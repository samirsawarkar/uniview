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

export function highlightRanges(
  root: HTMLElement,
  query: string,
  opts: HighlightOptions = {},
): { marks: HTMLElement[]; clear(): void } {
  const marks: HTMLElement[] = [];
  if (!query) return { marks, clear: () => {} };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });

  const textNodes: Text[] = [];
  let current: Node | null;
  while ((current = walker.nextNode())) {
    textNodes.push(current as Text);
  }

  for (const node of textNodes) {
    const text = node.nodeValue ?? '';
    const ranges = findAll(text, query, opts);
    if (ranges.length === 0) continue;

    const frag = document.createDocumentFragment();
    let cursor = 0;

    for (const r of ranges) {
      if (marks.length >= MAX_HITS) break;
      if (r.start > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, r.start)));
      }
      const mark = document.createElement('mark');
      mark.className = 'uv-find-hit';
      mark.textContent = text.slice(r.start, r.end);
      frag.appendChild(mark);
      marks.push(mark);
      cursor = r.end;
    }

    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    node.parentNode?.replaceChild(frag, node);
    if (marks.length >= MAX_HITS) break;
  }

  const currentIdx = opts.currentIndex ?? 0;
  const activeMark = marks[currentIdx];
  if (activeMark) {
    activeMark.classList.add('uv-find-current');
    if (typeof activeMark.scrollIntoView === 'function') {
      activeMark.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  const clear = () => {
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
      parent.normalize();
    }
    marks.length = 0;
  };

  return { marks, clear };
}
