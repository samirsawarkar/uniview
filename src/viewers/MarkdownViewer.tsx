import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { decodeText } from "../core/zip";
import { Loading, Spacer, Toolbar, readAllChecked, useLoad, useReady } from "./common";
import { CodeBlock } from "./TextViewer";
import { highlight } from "./highlight";
import { ZoomWrapper } from "./ZoomWrapper";
import { FindBar } from "./find/FindBar";
import { useFindShortcut } from "./find/useFindShortcut";
import { highlightRanges } from "./find/text-search";
import {
  applyHeadingAnchors,
  decorateArticle,
  enhanceFences,
  extractFootnotes,
  loadDocState,
  pickActiveHeading,
  placeRelativeImages,
  resolveDocTheme,
  saveDocState,
  splitFrontMatter,
  type DocTheme,
  type Footnote,
  type MdDocState,
  type MdHeading,
} from "./markdown/md-doc";
import "./markdown/markdown.css";
import type { ViewerProps } from "./types";

const SANITIZE = {
  FORBID_TAGS: ["style", "form", "iframe", "object", "embed"],
  // Offline viewer: keep data: images and in-page anchors; remote URLs would never load anyway.
  ALLOWED_URI_REGEXP: /^(?:#|data:image\/|https?:|mailto:)/i,
  // "type" is a keyword, not a URL. Without this the strict URI check above eats `type="checkbox"`.
  ADD_URI_SAFE_ATTR: ["type"],
};

// DOMPurify does not always record a removal (a leading <script> vanishes silently), so scan the
// pre-sanitise markup for the constructs worth telling the reader about.
const UNSAFE = /<(?:script|style|iframe|object|embed|form)\b|\son[a-z]+\s*=|\s(?:href|src)\s*=\s*["']?\s*(?:javascript|vbscript|data:text\/html)/i;

function footnotesHtml(notes: Footnote[]): string {
  if (notes.length === 0) return "";
  const items = notes
    .map((note) => {
      // GitHub-style: one backlink per reference, numbered once a note is cited again.
      const backs = note.backrefs
        .map(
          (ref, i) =>
            `<a class="md-fn-back" href="#${ref}" aria-label="Back to reference ${i === 0 ? note.n : `${note.n}-${i + 1}`}">` +
            `${i === 0 ? "↩" : `↩<sup>${i + 1}</sup>`}</a>`,
        )
        .join(" ");
      return `<li id="fn-${note.id}">${marked.parseInline(note.text) as string} <span class="md-fn-backs">${backs}</span></li>`;
    })
    .join("");
  return `<section class="md-footnotes" aria-label="Footnotes"><h2>Footnotes</h2><ol>${items}</ol></section>`;
}

export default function MarkdownViewer({ source, onReady, active = true }: ViewerProps) {
  const text = useLoad(async (signal) => decodeText(new Uint8Array(await readAllChecked(source, signal, 32 * 1024 * 1024))), [source]);
  const stateKey = source.path ?? source.id;
  const savedRef = useRef<MdDocState | null | undefined>(undefined);
  if (savedRef.current === undefined) savedRef.current = loadDocState(stateKey);
  const saved = savedRef.current;

  const [mode, setMode] = useState<"preview" | "source">(() => saved?.mode ?? "preview");
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [headings, setHeadings] = useState<MdHeading[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [findOpts, setFindOpts] = useState({ caseSensitive: false, wholeWord: false });
  const [index, setIndex] = useState(0);
  const [total, setTotal] = useState<number | null>(null);
  const [docTheme, setDocTheme] = useState<DocTheme>(resolveDocTheme);

  const articleRef = useRef<HTMLElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const headingIndexRef = useRef<{ ids: string[]; tops: number[] }>({ ids: [], tops: [] });
  const scrollTopRef = useRef(saved?.scrollTop ?? 0);
  const modeRef = useRef(mode);
  const restoredRef = useRef(false);

  const doc = useMemo(() => {
    if (text === undefined) return null;
    const frontMatter = splitFrontMatter(text);
    const footnotes = extractFootnotes(frontMatter.body);
    const body = marked.parse(footnotes.body, { async: false, gfm: true }) as string;
    const raw = placeRelativeImages(enhanceFences(body, highlight)) + footnotesHtml(footnotes.notes);
    const html = DOMPurify.sanitize(raw, SANITIZE);
    // Only removed elements are worth a notice; dropped URI attributes are the normal offline path.
    const sanitised = UNSAFE.test(raw) || DOMPurify.removed.some((entry) => !("attribute" in entry));
    return { html, entries: frontMatter.entries, raw: frontMatter.raw, sanitised };
  }, [text]);

  useReady(text !== undefined, onReady);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  // Follow the app theme (root data-theme) so code colours never drift to the OS preference.
  useEffect(() => {
    const sync = () => setDocTheme(resolveDocTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      media?.removeEventListener("change", sync);
    };
  }, []);

  useEffect(() => {
    const key = stateKey;
    return () => saveDocState(key, { mode: modeRef.current, scrollTop: scrollTopRef.current });
  }, [stateKey]);

  // Give headings their anchors once the sanitised HTML is in the DOM, then collect the outline.
  useEffect(() => {
    const article = articleRef.current;
    if (!article || mode !== "preview" || !doc) {
      setHeadings([]);
      headingIndexRef.current = { ids: [], tops: [] };
      return;
    }
    const found = applyHeadingAnchors(article);
    decorateArticle(article);
    // The outline is h1-h3; tracking deeper headings would clear the active entry while reading them.
    const outline = found.filter((heading) => heading.level <= 3);
    setHeadings(outline);
    headingIndexRef.current = {
      ids: outline.map((heading) => heading.id),
      tops: outline.map((heading) => {
        const el = article.ownerDocument.getElementById(heading.id);
        return el && article.contains(el) ? el.offsetTop - article.offsetTop : 0;
      }),
    };
    setActiveId(outline[0]?.id ?? null);
  }, [doc, mode]);

  // Restore the width/scroll the file was left at.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !doc || mode !== "preview" || restoredRef.current) return;
    restoredRef.current = true;
    if (saved && saved.scrollTop > 0) container.scrollTop = saved.scrollTop;
  }, [doc, mode, saved]);

  const jumpTo = useCallback((hash: string) => {
    const article = articleRef.current;
    if (!article) return;
    const id = decodeURIComponent(hash);
    const target = article.ownerDocument.getElementById(id);
    if (!target || !article.contains(target)) return;
    setActiveId(id);
    target.scrollIntoView?.({ block: "start" });
  }, []);

  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    scrollTopRef.current = container.scrollTop;
    const { ids, tops } = headingIndexRef.current;
    setActiveId(pickActiveHeading(ids, tops, container.scrollTop, 80));
  }, []);

  // Find: re-highlight through the shared helper; it owns the <mark> wrapping and clearing.
  // Preview searches the article, Source searches the code block's scroll box.
  useEffect(() => {
    const article = articleRef.current;
    const root = mode === "preview" ? article : containerRef.current;
    if (!root || !findOpen || !query) {
      setTotal(findOpen ? 0 : null);
      return;
    }
    const result = highlightRanges(root, query, {
      caseSensitive: findOpts.caseSensitive,
      wholeWord: findOpts.wholeWord,
      currentIndex: index,
    });
    setTotal(result.marks.length);
    if (result.marks.length > 0 && index >= result.marks.length) setIndex(0);
    return () => result.clear();
  }, [doc, mode, findOpen, query, findOpts.caseSensitive, findOpts.wholeWord, index]);

  const openFind = useCallback(() => setFindOpen(true), []);
  const nextMatch = useCallback(() => setIndex((i) => (total ? (i + 1) % total : 0)), [total]);
  const prevMatch = useCallback(() => setIndex((i) => (total ? (i - 1 + total) % total : 0)), [total]);
  useFindShortcut(active, openFind, nextMatch, prevMatch);

  const onQuery = useCallback((q: string, opts: { caseSensitive: boolean; wholeWord: boolean }) => {
    setQuery(q);
    setFindOpts(opts);
    setIndex(0);
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setQuery("");
    setTotal(null);
  }, []);

  const onArticleClick = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    const copyButton = target.closest<HTMLButtonElement>("button.md-code-copy");
    if (copyButton) {
      const code = copyButton.closest(".md-code")?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard
        ?.writeText(code)
        .then(() => {
          copyButton.textContent = "Copied";
          window.setTimeout(() => {
            copyButton.textContent = "Copy";
          }, 1200);
        })
        .catch(() => {
          copyButton.textContent = "Copy failed";
        });
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a");
    if (!link) return;
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      e.preventDefault();
      jumpTo(href.slice(1));
      return;
    }
    // External and relative links stay inert until the shell exposes openExternal (Needs IPC).
    e.preventDefault();
  };

  if (text === undefined) return <Loading />;

  const shownIndex = total && total > 0 ? Math.min(index, total - 1) : 0;
  const outlineVisible = mode === "preview" && outlineOpen && headings.length > 0;

  return (
    <div className="viewer">
      <Toolbar>
        <button className={mode === "preview" ? "active" : ""} onClick={() => setMode("preview")}>Preview</button>
        <button className={mode === "source" ? "active" : ""} onClick={() => setMode("source")}>Source</button>
        <button
          className={outlineVisible ? "active" : ""}
          aria-pressed={outlineOpen}
          disabled={mode !== "preview" || headings.length === 0}
          onClick={() => setOutlineOpen((open) => !open)}
        >
          Outline
        </button>
        <button onClick={() => window.print()} disabled={mode !== "preview"}>Print</button>
        <Spacer />
      </Toolbar>
      <div className="md-body" data-hljs={docTheme}>
        {outlineVisible && (
          <aside className="md-outline" aria-label="Outline">
            <nav>
              {headings.map((heading) => (
                <a
                  key={heading.id}
                  href={`#${heading.id}`}
                  className={`md-outline-${heading.level}${activeId === heading.id ? " active" : ""}`}
                  aria-current={activeId === heading.id ? "true" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    jumpTo(heading.id);
                  }}
                >
                  {heading.text}
                </a>
              ))}
            </nav>
          </aside>
        )}
        <ZoomWrapper active={active} containerRef={containerRef} onScroll={handleScroll}>
          {mode === "preview" ? (
            <>
              {doc?.sanitised && (
                <div className="md-sanitised" role="status">
                  Some embedded HTML was removed for safety.
                </div>
              )}
              {doc?.raw !== undefined && (
                <pre className="md-frontmatter-raw" aria-label="Front matter (raw)">
                  {doc.raw}
                </pre>
              )}
              {doc && doc.entries.length > 0 && (
                <table className="md-frontmatter">
                  <tbody>
                    {doc.entries.map((entry) => (
                      <tr key={entry.key}>
                        <th scope="row">{entry.key}</th>
                        <td>{entry.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <article
                ref={articleRef}
                className="prose"
                data-testid="markdown"
                onClick={onArticleClick}
                dangerouslySetInnerHTML={{ __html: doc?.html ?? "" }}
              />
            </>
          ) : (
            <CodeBlock text={text} language="markdown" wrap />
          )}
        </ZoomWrapper>
        <FindBar
          open={findOpen}
          total={total}
          index={shownIndex}
          onQuery={onQuery}
          onNext={nextMatch}
          onPrev={prevMatch}
          onClose={closeFind}
        />
      </div>
    </div>
  );
}
