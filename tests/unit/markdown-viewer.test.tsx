// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import MarkdownViewer from "../../src/viewers/MarkdownViewer";
import {
  applyHeadingAnchors,
  extractFootnotes,
  githubSlug,
  loadDocState,
  pickActiveHeading,
  resolveDocTheme,
  saveDocState,
  splitFrontMatter,
} from "../../src/viewers/markdown/md-doc";
import { setTheme } from "../../src/ui/theme";
import type { Detection } from "../../src/core/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no rAF and no scrollIntoView; useReady() and anchor jumps need both.
if (typeof globalThis.requestAnimationFrame === "undefined") {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)) as unknown as typeof requestAnimationFrame;
}

const detection: Detection = { kind: "markdown", label: "Markdown", ext: "md", by: "extension" };

function makeSource(text: string, path = "C:/docs/readme.md") {
  const bytes = new TextEncoder().encode(text);
  const buffer = bytes.buffer.slice(0) as ArrayBuffer;
  return {
    id: path,
    name: path.split("/").pop() ?? "readme.md",
    size: bytes.byteLength,
    path,
    readAll: async () => buffer,
    readRange: async (start: number, end: number) => buffer.slice(start, end),
    url: async () => "blob:test",
    release: () => {},
  };
}

async function renderViewer(text: string, path?: string) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const source = makeSource(text, path);
  await act(async () => {
    root.render(<MarkdownViewer source={source} detection={detection} onReady={() => {}} onOpen={() => {}} active />);
  });
  // flush the load promise chain resolved inside useLoad's effect
  await act(async () => {});
  return {
    container,
    article: () => container.querySelector<HTMLElement>("article.prose"),
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

let scrollSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  scrollSpy = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: scrollSpy, configurable: true, writable: true });
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
});

describe("markdown helpers", () => {
  it("githubSlug follows GitHub's lower-case, strip-punctuation, spaces-to-hyphens rules", () => {
    expect(githubSlug("Hello, World! (v2)")).toBe("hello-world-v2");
    expect(githubSlug("Café déjà vu")).toBe("café-déjà-vu");
    expect(githubSlug("C# & .NET")).toBe("c--net");
    expect(githubSlug("snake_case and-dash")).toBe("snake_case-and-dash");
    expect(githubSlug("!!!")).toBe("");
  });

  it("applyHeadingAnchors ids headings h1-h4 and dedupes repeats", () => {
    const root = document.createElement("div");
    root.innerHTML = "<h2>Run</h2><h3>Run</h3><h4>Run</h4><p>x</p>";
    const headings = applyHeadingAnchors(root);

    expect(headings.map((h) => [h.level, h.text, h.id])).toEqual([
      [2, "Run", "run"],
      [3, "Run", "run-1"],
      [4, "Run", "run-2"],
    ]);
    expect(root.querySelector("h2 > a.md-anchor")?.getAttribute("href")).toBe("#run");
    // second pass is idempotent (no duplicated anchors)
    expect(applyHeadingAnchors(root).map((h) => h.id)).toEqual(["run", "run-1", "run-2"]);
    expect(root.querySelectorAll("h2 > a.md-anchor").length).toBe(1);
  });

  it("pickActiveHeading tracks the last heading above the offset", () => {
    const ids = ["a", "b", "c"];
    const tops = [0, 500, 1000];
    expect(pickActiveHeading(ids, tops, 0, 80)).toBe("a");
    expect(pickActiveHeading(ids, tops, 520, 80)).toBe("b");
    expect(pickActiveHeading(ids, tops, 900, 80)).toBe("b");
    expect(pickActiveHeading(ids, tops, 5000, 80)).toBe("c");
    expect(pickActiveHeading([], [], 0, 80)).toBeNull();
  });

  it("splitFrontMatter reads key/value pairs and leaves body markdown", () => {
    const { entries, body } = splitFrontMatter("---\ntitle: Release notes\nauthor: \"Sam\"\n---\n\n# Body\n");
    expect(entries).toEqual([
      { key: "title", value: "Release notes" },
      { key: "author", value: "Sam" },
    ]);
    expect(body.trim()).toBe("# Body");
  });

  it("splitFrontMatter leaves a plain horizontal rule alone", () => {
    const text = "Intro\n\n---\n\nAfter\n";
    expect(splitFrontMatter(text).entries).toEqual([]);
    expect(splitFrontMatter(text).body).toBe(text);
  });

  it("extractFootnotes numbers by first reference and ignores fenced code", () => {
    const md = [
      "Alpha[^one] beta[^two] again[^one].",
      "",
      "```",
      "[^one]: not a definition inside a fence",
      "```",
      "",
      "[^one]: first *note*",
      "[^two]: second note",
    ].join("\n");
    const { body, notes } = extractFootnotes(md);

    expect(notes).toEqual([
      { id: "one", n: 1, text: "first *note*", backrefs: ["fnref-1", "fnref-1-2"] },
      { id: "two", n: 2, text: "second note", backrefs: ["fnref-2"] },
    ]);
    expect(body).toContain('href="#fn-one" id="fnref-1"');
    expect(body).toContain('href="#fn-one" id="fnref-1-2"');
    expect(body).toContain('href="#fn-one"');
    expect(body).toContain('href="#fn-two"');
    expect(body).not.toContain("[^one]: first");
    expect(body).toContain("[^one]: not a definition inside a fence");
  });

  it("extractFootnotes keeps references inside code literal and gives every reference its own id", () => {
    const md = [
      "Alpha[^one] beta[^one] and `[^one]` stays literal[^one].",
      "",
      "```md",
      "[^one] inside a fence",
      "```",
      "",
      "[^one]: the note",
    ].join("\n");
    const { body, notes } = extractFootnotes(md);

    expect(body).toContain("`[^one]` stays literal");
    expect(body).toContain("[^one] inside a fence");
    expect((body.match(/<sup class="md-fn-ref">/g) ?? []).length).toBe(3);
    expect(body).toContain('id="fnref-1"');
    expect(body).toContain('id="fnref-1-2"');
    expect(body).toContain('id="fnref-1-3"');
    expect(notes[0]?.backrefs).toEqual(["fnref-1", "fnref-1-2", "fnref-1-3"]);
  });

  it("extractFootnotes leaves [^id] inside multiline spans and indented/fenced code alone", () => {
    const md = [
      "Prose `a[^n]",
      "b[^n]` and[^n].",
      "",
      "    indented [^n]",
      "",
      "~~~md",
      "fenced [^n]",
      "~~~",
      "",
      "[^n]: the note",
    ].join("\n");
    const { body, notes } = extractFootnotes(md);

    expect(body).toContain("`a[^n]\nb[^n]`");
    expect(body).toContain("    indented [^n]");
    expect(body).toContain("fenced [^n]");
    expect((body.match(/<sup class="md-fn-ref">/g) ?? []).length).toBe(1);
    expect(notes[0]?.backrefs).toEqual(["fnref-1"]);
  });

  it("splitFrontMatter keeps YAML lists, block scalars and indented continuations", () => {
    const { entries } = splitFrontMatter(
      [
        "---",
        "title: Release",
        "tags:",
        "  - alpha",
        "  - beta",
        "summary: |",
        "  first line",
        "  second line",
        "note: >",
        "  folded",
        "  onto one line",
        "draft:",
        "  continued text",
        "---",
        "",
        "# Body",
      ].join("\n"),
    );

    expect(entries).toEqual([
      { key: "title", value: "Release" },
      { key: "tags", value: "alpha, beta" },
      { key: "summary", value: "first line\nsecond line" },
      { key: "note", value: "folded onto one line" },
      { key: "draft", value: "continued text" },
    ]);
  });

  it("splitFrontMatter hands back the raw block when it cannot be parsed", () => {
    const result = splitFrontMatter("---\nnot yaml at all\n---\n\n# Body\n");

    expect(result.entries).toEqual([]);
    expect(result.raw).toContain("not yaml at all");
    expect(result.body.trim()).toBe("# Body");
  });

  it("resolveDocTheme follows the app theme, and only falls back to the OS for system", () => {
    Object.defineProperty(window, "matchMedia", {
      value: (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }),
      configurable: true,
      writable: true,
    });
    document.documentElement.dataset.theme = "light";
    expect(resolveDocTheme()).toBe("light");
    document.documentElement.dataset.theme = "dark";
    expect(resolveDocTheme()).toBe("dark");
    document.documentElement.dataset.theme = "system";
    expect(resolveDocTheme()).toBe("dark");
  });

  it("loadDocState/saveDocState round-trip per key", () => {
    expect(loadDocState("a.md")).toBeNull();
    saveDocState("a.md", { mode: "source", scrollTop: 120 });
    expect(loadDocState("a.md")).toEqual({ mode: "source", scrollTop: 120 });
    expect(loadDocState("b.md")).toBeNull();
  });
});

describe("MarkdownViewer", () => {
  it("renders GFM tables, strikethrough, autolinks and disabled task lists", async () => {
    const view = await renderViewer(
      [
        "# Tasks",
        "",
        "- [x] done",
        "- [ ] todo",
        "",
        "~~gone~~ https://example.com",
        "",
        "| a | b |",
        "| - | - |",
        "| 1 | 2 |",
      ].join("\n"),
    );
    const article = view.article()!;

    const boxes = article.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes.length).toBe(2);
    expect(boxes[0]?.checked).toBe(true);
    expect(boxes[0]?.disabled).toBe(true);
    expect(article.querySelector("li.md-task")).not.toBeNull();
    expect(article.querySelector("del")?.textContent).toBe("gone");
    expect(article.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(article.querySelector("table th")?.textContent).toBe("a");
    expect(article.querySelector(".md-table-wrap > table")).not.toBeNull();
    view.unmount();
  });

  it("keeps sanitisation strict: scripts, event handlers and javascript: URLs never survive", async () => {
    const view = await renderViewer(
      ['<script>window.hacked = 1</script>', "", '<img src="x" onerror="window.hacked = 1">', "", "[click](javascript:alert(1))"].join("\n"),
    );
    const article = view.article()!;
    const html = article.innerHTML;

    expect(article.querySelector("script")).toBeNull();
    expect(article.querySelector("img[onerror]")).toBeNull();
    expect(html).not.toContain("javascript:");
    expect(view.container.querySelector(".md-sanitised")).not.toBeNull();
    view.unmount();
  });

  it("adds GitHub heading anchors and jumps in-document links with a scroll", async () => {
    const view = await renderViewer("# One\n\ntext\n\n## Two Words\n\n[go](#two-words)\n");
    const article = view.article()!;

    const h2 = article.querySelector("h2")!;
    expect(h2.id).toBe("two-words");
    expect(h2.querySelector("a.md-anchor")?.getAttribute("href")).toBe("#two-words");

    const link = Array.from(article.querySelectorAll("a")).find((a) => a.getAttribute("href") === "#two-words" && !a.classList.contains("md-anchor"))!;
    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(scrollSpy).toHaveBeenCalled();
    view.unmount();
  });

  it("builds an h1-h3 outline and scrolls when an entry is clicked", async () => {
    const view = await renderViewer("# Top\n\n## Middle\n\n### Small\n\n#### Deep\n");
    const entries = Array.from(view.container.querySelectorAll(".md-outline a"));
    expect(entries.map((a) => a.textContent)).toEqual(["Top", "Middle", "Small"]);

    await act(async () => {
      entries[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(scrollSpy).toHaveBeenCalled();
    view.unmount();
  });

  it("keeps the enclosing h1-h3 section active when reading under an h4", async () => {
    const view = await renderViewer("# Top\n\n## Middle\n\n### Small\n\n#### Deep\n\nbody\n");
    const article = view.article()!;
    const tops: Record<string, number> = { top: 0, middle: 100, small: 200, deep: 300 };
    for (const [id, top] of Object.entries(tops)) {
      Object.defineProperty(article.querySelector(`#${id}`)!, "offsetTop", { value: top, configurable: true });
    }
    const scroll = view.container.querySelector<HTMLElement>(".md-body .scroll")!;
    scroll.scrollTop = 260;
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
    });

    expect(view.container.querySelector(".md-outline a.active")?.textContent).toBe("Small");
    view.unmount();
  });

  it("finds text in Source mode too", async () => {
    vi.useFakeTimers();
    const view = await renderViewer("# Find\n\nneedle here\n");
    const sourceButton = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Source")!;
    await act(async () => {
      sourceButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    });
    const input = view.container.querySelector<HTMLInputElement>(".uv-find-input");
    expect(input).not.toBeNull();

    typeInto(input!, "needle");
    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(view.container.querySelectorAll(".code mark.uv-find-hit").length).toBe(1);
    expect(view.container.querySelector(".uv-find-count")?.textContent).toBe("1 of 1");
    view.unmount();
  });

  it("finds rendered text with the shared FindBar (count, current hit, next)", async () => {
    vi.useFakeTimers();
    const view = await renderViewer("# Find\n\nneedle here and needle there\n");
    const article = view.article()!;

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    });
    const input = view.container.querySelector<HTMLInputElement>(".uv-find-input");
    expect(input).not.toBeNull();

    typeInto(input!, "needle");
    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(article.querySelectorAll("mark.uv-find-hit").length).toBe(2);
    expect(view.container.querySelector(".uv-find-count")?.textContent).toBe("1 of 2");

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>('[aria-label="Next match"]')?.click();
    });
    expect(view.container.querySelector(".uv-find-count")?.textContent).toBe("2 of 2");
    expect(article.querySelectorAll("mark.uv-find-current").length).toBe(1);
    view.unmount();
  });

  it("highlights fenced code and copies it with the copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const view = await renderViewer("```ts\nconst a = 1;\n```\n");
    const article = view.article()!;
    const code = article.querySelector(".md-code code")!;

    expect(code.querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(article.querySelector(".md-code-head")?.textContent).toContain("ts");

    await act(async () => {
      article.querySelector<HTMLButtonElement>(".md-code-copy")?.click();
    });
    expect(writeText).toHaveBeenCalledWith("const a = 1;");
    view.unmount();
  });

  it("shows front matter as a small table instead of an <hr>", async () => {
    const view = await renderViewer("---\ntitle: Release notes\nauthor: Sam\n---\n\n# Body\n");
    const table = view.container.querySelector(".md-frontmatter");
    expect(table?.textContent).toContain("title");
    expect(table?.textContent).toContain("Release notes");
    expect(view.article()!.querySelector("hr")).toBeNull();
    view.unmount();
  });

  it("shows the raw front matter block when it cannot be parsed", async () => {
    const view = await renderViewer("---\njust plain words\n---\n\n# Body\n");

    expect(view.container.querySelector(".md-frontmatter-raw")?.textContent).toContain("just plain words");
    view.unmount();
  });

  it("takes code colours from the app theme, not the OS, and follows theme changes", async () => {
    Object.defineProperty(window, "matchMedia", {
      value: (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }),
      configurable: true,
      writable: true,
    });
    // OS says dark, the user picked Light in the app.
    setTheme("light");
    const view = await renderViewer("```ts\nconst a = 1;\n```\n");
    const body = view.container.querySelector(".md-body");

    expect(body?.getAttribute("data-hljs")).toBe("light");
    await act(async () => setTheme("dark"));
    expect(body?.getAttribute("data-hljs")).toBe("dark");
    view.unmount();
  });

  it("renders one backlink per reference so repeats return to their own reference", async () => {
    const view = await renderViewer("A[^n] B[^n] C[^n]\n\n[^n]: note\n");
    const article = view.article()!;

    expect(Array.from(article.querySelectorAll(".md-fn-ref a")).map((a) => a.id)).toEqual([
      "fnref-1",
      "fnref-1-2",
      "fnref-1-3",
    ]);
    expect(Array.from(article.querySelectorAll(".md-footnotes a.md-fn-back")).map((a) => a.getAttribute("href"))).toEqual([
      "#fnref-1",
      "#fnref-1-2",
      "#fnref-1-3",
    ]);
    view.unmount();
  });

  it("keys the highlight.js palette off that attribute instead of the OS preference", () => {
    const css = readFileSync("src/viewers/markdown/markdown.css", "utf8");

    expect(css).toContain('[data-hljs="light"] .hljs-keyword');
    expect(css).toContain('[data-hljs="dark"] .hljs-keyword');
    expect(css).not.toContain("prefers-color-scheme");
  });

  it("shows YAML lists and block scalars in the front matter table", async () => {
    const view = await renderViewer("---\ntags:\n  - alpha\n  - beta\ndesc: |\n  one\n  two\n---\n\n# Body\n");

    expect(Array.from(view.container.querySelectorAll(".md-frontmatter td")).map((td) => td.textContent)).toEqual([
      "alpha, beta",
      "one\ntwo",
    ]);
    view.unmount();
  });

  it("renders footnotes with a reference and a backlink", async () => {
    const view = await renderViewer("Text[^1] and code `[^1]`\n\n[^1]: Footnote *body*\n");
    const article = view.article()!;

    expect(article.querySelector(".md-fn-ref a")?.textContent).toBe("1");
    expect(article.querySelector("code")?.textContent).toBe("[^1]");
    const note = article.querySelector(".md-footnotes li");
    expect(note?.textContent).toContain("Footnote");
    expect(note?.querySelector("em")?.textContent).toBe("body");
    expect(note?.querySelector("a.md-fn-back")?.getAttribute("href")).toBe("#fnref-1");
    view.unmount();
  });

  it("shows [^id] literally inside multiline spans and indented/fenced code", async () => {
    const view = await renderViewer(
      [
        "Prose `a[^n]",
        "b[^n]` and[^n].",
        "",
        "    indented [^n]",
        "",
        "~~~md",
        "fenced [^n]",
        "~~~",
        "",
        "[^n]: the note",
      ].join("\n"),
    );
    const article = view.article()!;
    const codes = Array.from(article.querySelectorAll("code")).map((code) => code.textContent);

    expect(codes).toEqual(["a[^n] b[^n]", "indented [^n]", "fenced [^n]"]);
    expect(article.querySelectorAll(".md-fn-ref").length).toBe(1);
    expect(article.querySelector(".md-fn-ref a")?.textContent).toBe("1");
    view.unmount();
  });

  it("replaces relative images with an alt+path placeholder and keeps remote ones", async () => {
    const view = await renderViewer("![Chart](./chart.png)\n\n![Remote](https://example.com/x.png)\n");
    const article = view.article()!;

    const placeholder = article.querySelector(".md-img-missing");
    expect(placeholder?.textContent).toContain("./chart.png");
    expect(placeholder?.textContent).toContain("Chart");
    expect(article.querySelector('img[src="https://example.com/x.png"]')).not.toBeNull();
    view.unmount();
  });

  it("prints the rendered view through the toolbar button", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    const view = await renderViewer("# Print me\n");
    const printButton = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Print")!;
    act(() => printButton.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();
    view.unmount();
  });

  it("remembers preview/source mode per file", async () => {
    const first = await renderViewer("# Doc\n", "C:/docs/notes.md");
    const sourceButton = Array.from(first.container.querySelectorAll("button")).find((b) => b.textContent === "Source")!;
    await act(async () => {
      sourceButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(sourceButton.className).toContain("active");
    first.unmount();

    const second = await renderViewer("# Doc\n", "C:/docs/notes.md");
    const sourceAgain = Array.from(second.container.querySelectorAll("button")).find((b) => b.textContent === "Source")!;
    expect(sourceAgain.className).toContain("active");
    second.unmount();
  });
});
