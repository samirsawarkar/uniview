import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/App";
import { createElectronBridge } from "../../src/shells/electron";
import { TabStrip, type StripTab } from "../../src/ui/tabs/TabStrip";
import { moveTab } from "../../src/ui/tabs/tab-order";
import { dayBucket, relativeTime } from "../../src/ui/tabs/relative-time";
import { loadPinned, recentPinKey, savePinned } from "../../src/ui/tabs/pinned";
import { mergeSessionSlot, saveSession } from "../../src/ui/session";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let externalOpenCb: ((files: any[]) => void) | null = null;
let sourceSeq = 0;

const restorable: Record<string, { name: string; path: string }> = {};
const rid = (n: number) => n.toString(16).padStart(32, "0");

function makeSource(
  name: string,
  path?: string,
  size = 2048,
  restoreId?: string,
  reopen?: () => Promise<any>
) {
  sourceSeq += 1;
  return {
    id: `src-${sourceSeq}`,
    name,
    path,
    size,
    restoreId,
    ...(reopen ? { reopen } : {}),
    readAll: vi.fn(async () => new ArrayBuffer(0)),
    readRange: vi.fn(async () => new ArrayBuffer(0)),
    url: vi.fn(async () => `blob:${name}`),
    release: vi.fn(),
  };
}

const mockBridge = {
  kind: "electron" as const,
  pickFiles: vi.fn(async () => [] as any[]),
  openRecent: vi.fn(async (id: string) => {
    const f = restorable[id];
    if (!f) throw new Error("Not part of a saved session");
    return makeSource(f.name, f.path, 10, id);
  }),
  restoreSession: vi.fn(async (id: string) => {
    const f = restorable[id];
    if (!f) throw new Error("Not part of a saved session");
    return makeSource(f.name, f.path, 10, id);
  }),
  onExternalOpen: vi.fn((cb: (files: any[]) => void) => {
    externalOpenCb = cb;
    return () => {
      externalOpenCb = null;
    };
  }),
  revealInFolder: vi.fn(),
  fileIcon: vi.fn(async () => null),
};

vi.mock("../../src/shells", () => ({
  getBridge: () => mockBridge,
}));

vi.mock("../../src/ui/TabView", () => ({
  TabView: ({ source }: { source: { name: string } }) => <div data-testid="tab-view">{source.name}</div>,
  default: ({ source }: { source: { name: string } }) => <div data-testid="tab-view">{source.name}</div>,
}));

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function press(key: string, init: KeyboardEventInit = {}) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}

describe("moveTab", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("moves a tab to a gap index", () => {
    expect(moveTab(tabs, "a", 3).map((t) => t.id)).toEqual(["b", "c", "a"]);
    expect(moveTab(tabs, "c", 0).map((t) => t.id)).toEqual(["c", "a", "b"]);
    expect(moveTab(tabs, "a", 2).map((t) => t.id)).toEqual(["b", "a", "c"]);
  });

  it("ignores an unknown id and keeps the same array when nothing moves", () => {
    expect(moveTab(tabs, "zzz", 1)).toBe(tabs);
    expect(moveTab(tabs, "a", 0)).toBe(tabs);
  });
});

describe("relative time and day buckets", () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);

  it("formats recent times", () => {
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2 d ago");
  });

  it("buckets by calendar day", () => {
    expect(dayBucket(now - 60_000, now)).toBe("today");
    expect(dayBucket(now - 86_400_000, now)).toBe("yesterday");
    expect(dayBucket(now - 5 * 86_400_000, now)).toBe("earlier");
  });
});

describe("pinned recents", () => {
  beforeEach(() => localStorage.clear());

  it("round-trips and de-duplicates pinned keys", () => {
    savePinned(["local|C:\\a.png", "local|C:\\a.png", "local|C:\\b.pdf"]);
    expect(loadPinned()).toEqual(["local|C:\\a.png", "local|C:\\b.pdf"]);
  });

  it("returns an empty list for corrupt storage", () => {
    localStorage.setItem("uniview.pinned-recents.v1", "{oops");
    expect(loadPinned()).toEqual([]);
  });

  it("keys local and remote recents distinctly", () => {
    expect(recentPinKey({ name: "a.png", path: "C:\\a.png" })).toBe("local|C:\\a.png");
    expect(
      recentPinKey({
        name: "host:b.png",
        remote: { hostId: "h1", rootId: "r1", rootName: "root", path: "b.png", mtime: 1 },
      })
    ).toBe("remote|h1|r1|b.png");
  });
});

describe("TabStrip", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let calls: ReturnType<typeof makeCalls>;

  const tabs: StripTab[] = [
    { id: "a", label: "a.txt", path: "C:\\docs\\a.txt", size: 2048, icon: null },
    { id: "b", label: "b.txt", path: "C:\\docs\\b.txt", size: 1024, icon: null },
    { id: "c", label: "c.txt", path: "C:\\docs\\c.txt", size: 512, icon: null },
  ];

  function makeCalls() {
    return {
      activate: vi.fn<(id: string) => void>(),
      close: vi.fn<(id: string) => void>(),
      closeOthers: vi.fn<(id: string) => void>(),
      closeRight: vi.fn<(id: string) => void>(),
      duplicate: vi.fn<(id: string) => void>(),
      copyPath: vi.fn<(path: string) => void>(),
      reveal: vi.fn<(id: string) => void>(),
      reorder: vi.fn<(fromId: string, insertIndex: number) => void>(),
      newTab: vi.fn<() => void>(),
      open: vi.fn<() => void>(),
    };
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    calls = makeCalls();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    vi.useRealTimers();
  });

  async function renderStrip(overrides: Partial<StripTab>[] = []) {
    const list = tabs.map((t, i) => ({ ...t, ...(overrides[i] ?? {}) }));
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <TabStrip
          tabs={list}
          activeId="a"
          onActivate={calls.activate}
          onClose={calls.close}
          onCloseOthers={calls.closeOthers}
          onCloseRight={calls.closeRight}
          onDuplicate={calls.duplicate}
          onCopyPath={calls.copyPath}
          onReveal={calls.reveal}
          onReorder={calls.reorder}
          onNew={calls.newTab}
          onOpen={calls.open}
        />
      );
    });
    return list;
  }

  it("renders a roving tablist and closes with the middle mouse button", async () => {
    await renderStrip();
    const els = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(els.map((e) => e.tabIndex)).toEqual([0, -1, -1]);
    expect(els[0]!.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      els[1]!.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
    });
    expect(calls.close).toHaveBeenCalledWith("b");
  });

  it("moves focus with arrows, Home and End; Enter activates and Delete closes", async () => {
    await renderStrip();
    const els = () => Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));

    els()[0]!.focus();
    await act(async () => {
      els()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(els()[1]);

    await act(async () => {
      els()[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(els()[2]);

    await act(async () => {
      els()[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(els()[0]);

    await act(async () => {
      els()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(calls.activate).toHaveBeenCalledWith("a");

    await act(async () => {
      els()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    });
    expect(calls.close).toHaveBeenCalledWith("a");
  });

  it("opens a context menu with the six Chrome actions", async () => {
    await renderStrip();
    const first = container.querySelector<HTMLElement>('[role="tab"]')!;
    const openMenu = async () => {
      await act(async () => {
        first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
      });
      return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    };

    const items = await openMenu();
    expect(items.map((b) => b.textContent)).toEqual([
      "Close",
      "Close others",
      "Close to the right",
      "Duplicate",
      "Copy path",
      "Show in folder",
    ]);

    const click = async (label: string) => {
      const btn = (await openMenu()).find((b) => b.textContent === label)!;
      await act(async () => {
        btn.click();
      });
    };

    await click("Close others");
    expect(calls.closeOthers).toHaveBeenCalledWith("a");
    expect(container.querySelector('[role="menu"]')).toBeNull();

    await click("Close to the right");
    expect(calls.closeRight).toHaveBeenCalledWith("a");

    await click("Duplicate");
    expect(calls.duplicate).toHaveBeenCalledWith("a");

    await click("Copy path");
    expect(calls.copyPath).toHaveBeenCalledWith("C:\\docs\\a.txt");

    await click("Show in folder");
    expect(calls.reveal).toHaveBeenCalledWith("a");
  });

  it("disables close-right and path actions when they cannot apply", async () => {
    await renderStrip([{}, {}, { path: undefined }]);
    const last = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'))[2]!;
    await act(async () => {
      last.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const items = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const byLabel = (label: string) => items.find((b) => b.textContent === label)!;
    expect(byLabel("Close to the right").disabled).toBe(true);
    expect(byLabel("Duplicate").disabled).toBe(true);
    expect(byLabel("Copy path").disabled).toBe(true);
    expect(byLabel("Show in folder").disabled).toBe(true);
  });

  it("shows a hover card with the full path and size after a short delay", async () => {
    vi.useFakeTimers();
    await renderStrip();
    const first = container.querySelector<HTMLElement>('[role="tab"]')!;
    await act(async () => {
      first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.querySelector('[role="tooltip"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const card = container.querySelector('[role="tooltip"]');
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain("C:\\docs\\a.txt");
    expect(card!.textContent).toContain("2.0 KB");
  });

  it("shows scroll arrows only when the strip overflows and scrolls on click", async () => {
    await renderStrip();
    const scroller = container.querySelector<HTMLElement>(".tabscroll")!;
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(scroller, "scrollLeft", { configurable: true, value: 0, writable: true });
    const scrollBy = vi.fn();
    (scroller as any).scrollBy = scrollBy;

    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });

    const right = container.querySelector<HTMLButtonElement>('[aria-label="Scroll tabs right"]');
    expect(right).toBeTruthy();
    expect(container.querySelector('[aria-label="Scroll tabs left"]')).toBeNull();

    await act(async () => {
      right!.click();
    });
    expect(scrollBy).toHaveBeenCalled();
    expect((scrollBy.mock.calls[0]![0] as { left: number }).left).toBeGreaterThan(0);

    (scroller as any).scrollLeft = 100;
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[aria-label="Scroll tabs left"]')).toBeTruthy();
  });

  function Harness({ initial }: { initial: StripTab[] }) {
    const [list, setList] = useState(initial);
    const [active, setActive] = useState(initial[0]!.id);
    const close = (id: string) => {
      const next = list.filter((t) => t.id !== id);
      setList(next);
      if (id === active) setActive(next[0]?.id ?? "");
    };
    return (
      <TabStrip
        tabs={list}
        activeId={active}
        onActivate={setActive}
        onClose={close}
        onCloseOthers={(id) => setList(list.filter((t) => t.id === id))}
        onCloseRight={calls.closeRight}
        onDuplicate={calls.duplicate}
        onCopyPath={calls.copyPath}
        onReveal={calls.reveal}
        onReorder={calls.reorder}
        onNew={calls.newTab}
        onOpen={calls.open}
      />
    );
  }

  async function renderHarness() {
    root = createRoot(container);
    await act(async () => root!.render(<Harness initial={tabs} />));
  }
  const tabEl = (label: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((t) => t.textContent?.includes(label))!;
  const key = (el: HTMLElement, k: string) =>
    act(async () => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    });

  it("after Delete, focus moves to the tab that takes its place, or the previous one at the end", async () => {
    await renderHarness();
    tabEl("b.txt").focus();
    await key(tabEl("b.txt"), "Delete");
    expect(document.activeElement).toBe(tabEl("c.txt"));

    await key(tabEl("c.txt"), "Delete");
    expect(document.activeElement).toBe(tabEl("a.txt"));
  });

  it("context-menu actions return focus to the tab strip", async () => {
    await renderHarness();
    const openMenu = async (el: HTMLElement) =>
      act(async () => {
        el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
    const click = async (label: string) => {
      const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) => b.textContent === label)!;
      await act(async () => btn.click());
    };

    await openMenu(tabEl("b.txt"));
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
    await click("Copy path");
    expect(document.activeElement).toBe(tabEl("a.txt"));

    await openMenu(tabEl("a.txt"));
    await click("Close others");
    expect(container.querySelectorAll('[role="tab"]').length).toBe(1);
    expect(document.activeElement).toBe(tabEl("a.txt"));
  });

  it("Escape closes the context menu and returns focus to its tab", async () => {
    await renderHarness();
    await act(async () => {
      tabEl("c.txt").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const item = container.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(document.activeElement).toBe(item);
    await key(item, "Escape");
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(tabEl("c.txt"));
  });

  it("reorders on drop using the insertion gap", async () => {
    await renderStrip();
    const els = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    (els[2] as any).getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 100,
      height: 30,
      right: 100,
      bottom: 30,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      els[0]!.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
      els[2]!.dispatchEvent(new MouseEvent("dragover", { bubbles: true, cancelable: true, clientX: 90 }));
      els[2]!.dispatchEvent(new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 90 }));
    });

    expect(calls.reorder).toHaveBeenCalledWith("a", 3);
  });
});

describe("App shell", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    localStorage.clear();
    delete (window as any).uniview;
    delete (mockBridge as any).windowSession;
    delete (mockBridge as any).openToken;
    delete (mockBridge as any).sessionMissing;
    delete (mockBridge as any).openDropped;
    externalOpenCb = null;
    for (const key of Object.keys(restorable)) delete restorable[key];
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    delete (window as any).uniview;
    delete (mockBridge as any).windowSession;
    delete (mockBridge as any).openToken;
    delete (mockBridge as any).sessionMissing;
    delete (mockBridge as any).openDropped;
    container.remove();
  });

  async function renderApp() {
    root = createRoot(container);
    await act(async () => {
      root!.render(<App />);
      await Promise.resolve();
    });
    return root;
  }

  async function openFiles(...files: any[]) {
    expect(externalOpenCb).toBeTruthy();
    await act(async () => {
      externalOpenCb!(files);
      await Promise.resolve();
    });
  }

  const flush = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  const titles = () =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).map((t) => t.querySelector(".tab-title")?.textContent);

  it("restores by opaque id only, never by a path from renderer storage", async () => {
    localStorage.setItem("uniview.session.v1", JSON.stringify({ tabs: ["C:\\secret.txt"], active: 0 }));
    await renderApp();
    await flush();
    expect(mockBridge.openRecent).not.toHaveBeenCalled();
    expect(mockBridge.restoreSession).not.toHaveBeenCalled();
    expect(titles()).toEqual(["New tab"]);
  });

  it("restores 10 tabs lazily: only the active one loads and mounts a viewer", async () => {
    const saved = Array.from({ length: 10 }, (_, i) => {
      restorable[rid(i + 1)] = { name: `f${i}.zip`, path: `C:\\z\\f${i}.zip` };
      return { id: rid(i + 1), name: `f${i}.zip` };
    });
    localStorage.setItem("uniview.session.v2", JSON.stringify({ tabs: saved, active: 3 }));
    await renderApp();
    await flush();

    expect(titles()).toEqual(saved.map((s) => s.name));
    expect(mockBridge.restoreSession).toHaveBeenCalledTimes(1);
    expect(mockBridge.restoreSession).toHaveBeenCalledWith(rid(4));
    expect(container.querySelectorAll('[data-testid="tab-view"]').length).toBe(1);
    const tabs = () => Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs()[3]!.getAttribute("aria-selected")).toBe("true");

    // Another tab loads on first activation, and not again after that.
    await act(async () => tabs()[7]!.click());
    await flush();
    expect(mockBridge.restoreSession).toHaveBeenCalledTimes(2);
    expect(mockBridge.restoreSession).toHaveBeenLastCalledWith(rid(8));
    expect(container.querySelectorAll('[data-testid="tab-view"]').length).toBe(2);
    await act(async () => tabs()[3]!.click());
    await act(async () => tabs()[7]!.click());
    await flush();
    expect(mockBridge.restoreSession).toHaveBeenCalledTimes(2);

    // The session keeps unloaded tabs and stores ids, never paths.
    const stored = localStorage.getItem("uniview.session.v2")!;
    expect(JSON.parse(stored).tabs.map((t: { id: string }) => t.id)).toEqual(saved.map((s) => s.id));
    expect(stored).not.toContain("C:");
  });

  it("drops a restored tab whose file is gone when it is activated, with a note", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({ tabs: [{ id: rid(1), name: "a.txt" }, { id: rid(2), name: "gone.txt" }], active: 1 })
    );
    await renderApp();
    await flush();
    await flush();
    expect(titles()).toEqual(["a.txt"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("gone.txt could not be reopened");
    expect(container.querySelectorAll('[data-testid="tab-view"]').length).toBe(1);
  });

  it("saves restorable tabs by id and the active index; files without an id are not saved", async () => {
    await renderApp();
    await openFiles(
      makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1)),
      makeSource("agent.txt", "C:\\docs\\agent.txt"),
      makeSource("b.txt", "C:\\docs\\b.txt", 10, rid(2))
    );

    const saved = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(saved.tabs).toEqual([{ id: rid(1), name: "a.txt" }, { id: rid(2), name: "b.txt" }]);
    expect(saved.active).toBe(1);
  });

  it("keeps an old pinned recent on Home ahead of 20 newer ones and caps the rest at 12", async () => {
    const now = Date.now();
    const recents = Array.from({ length: 20 }, (_, i) => ({
      name: `new${i}.txt`,
      path: `C:\\n\\new${i}.txt`,
      size: 1,
      openedAt: now - i * 1000,
    }));
    recents.push({ name: "old.pdf", path: "C:\\o\\old.pdf", size: 1, openedAt: now - 90 * 86_400_000 });
    localStorage.setItem("uniview.recents.v1", JSON.stringify(recents));
    savePinned([recentPinKey({ name: "old.pdf", path: "C:\\o\\old.pdf" })]);
    await renderApp();

    const names = Array.from(container.querySelectorAll(".recent-tile .recent-name")).map((n) => n.textContent);
    expect(names[0]).toBe("old.pdf");
    expect(names.slice(1)).toEqual(recents.slice(0, 12).map((r) => r.name));
  });

  it("reopens a recent by its opaque id, and disables a path-only recent", async () => {
    restorable[rid(7)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.recents.v1",
      JSON.stringify([
        { name: "a.txt", path: "C:\\docs\\a.txt", size: 10, openedAt: Date.now(), restoreId: rid(7) },
        { name: "old.txt", path: "C:\\docs\\old.txt", size: 10, openedAt: Date.now() - 1000 },
      ])
    );
    await renderApp();
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".recent-tile-open"));
    expect(buttons[1]!.disabled).toBe(true);

    await act(async () => buttons[0]!.click());
    await flush();
    expect(mockBridge.openRecent).toHaveBeenCalledWith(rid(7));
    expect(titles()).toContain("a.txt");
  });

  it("reopens the last closed tab with Ctrl+Shift+T and keeps a stack", async () => {
    const reopen = vi.fn(async () => makeSource("a.txt", "C:\\docs\\a.txt", 10));
    await renderApp();
    await openFiles(makeSource("a.txt", "C:\\docs\\a.txt", 10, undefined, reopen));
    expect(container.querySelectorAll('[role="tab"]').length).toBe(1);

    await act(async () => {
      press("w", { ctrlKey: true });
    });
    const home = container.querySelector<HTMLElement>('[role="tab"]')!;
    expect(container.querySelectorAll('[role="tab"]').length).toBe(1);
    expect(home.querySelector(".tab-title")?.textContent).toBe("New tab");

    await act(async () => {
      press("T", { ctrlKey: true, shiftKey: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.length).toBe(1);
    expect(tabs[0]!.querySelector(".tab-title")?.textContent).toBe("a.txt");
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it("closes the window with Ctrl+Shift+W", async () => {
    const closeWindow = vi.fn();
    (window as any).uniview = { closeWindow };
    await renderApp();
    await act(async () => {
      press("W", { ctrlKey: true, shiftKey: true });
    });
    expect(closeWindow).toHaveBeenCalledTimes(1);
  });

  it("closes other tabs from the context menu and activates the tab that stays", async () => {
    await renderApp();
    await openFiles(
      makeSource("a.txt", "C:\\docs\\a.txt"),
      makeSource("b.txt", "C:\\docs\\b.txt"),
      makeSource("c.txt", "C:\\docs\\c.txt")
    );
    const tabs = () => Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs().length).toBe(3);

    const openMenu = async (tab: HTMLElement) => {
      await act(async () => {
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
    };
    const click = async (label: string) => {
      const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
        (b) => b.textContent === label
      )!;
      await act(async () => {
        btn.click();
      });
    };

    await openMenu(tabs()[1]!);
    await click("Close to the right");
    expect(tabs().map((t) => t.querySelector(".tab-title")?.textContent)).toEqual(["a.txt", "b.txt"]);
    expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");

    await openMenu(tabs()[0]!);
    await click("Close others");
    expect(tabs().map((t) => t.querySelector(".tab-title")?.textContent)).toEqual(["a.txt"]);
    expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("filters recents, renders a thumbnail grid, pins and removes", async () => {
    localStorage.setItem(
      "uniview.recents.v1",
      JSON.stringify([
        { name: "alpha.png", path: "C:\\pics\\alpha.png", size: 2048, openedAt: Date.now() },
        { name: "beta.pdf", path: "C:\\docs\\beta.pdf", size: 4096, openedAt: Date.now() },
      ])
    );
    await renderApp();

    expect(container.querySelector(".recent-grid")).toBeTruthy();
    expect(container.querySelectorAll(".recent-tile").length).toBe(2);

    const search = container.querySelector<HTMLInputElement>('[aria-label="Search recent files"]')!;
    await act(async () => {
      setInputValue(search, "alpha");
    });
    const tiles = Array.from(container.querySelectorAll(".recent-tile"));
    expect(tiles.length).toBe(1);
    expect(tiles[0]!.textContent).toContain("alpha.png");

    const pin = container.querySelector<HTMLButtonElement>('[aria-label="Pin alpha.png"]')!;
    await act(async () => {
      pin.click();
    });
    expect(loadPinned()).toContain(recentPinKey({ name: "alpha.png", path: "C:\\pics\\alpha.png" }));
    expect(container.querySelector('[aria-label="Unpin alpha.png"]')).toBeTruthy();

    const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove alpha.png from recent"]')!;
    await act(async () => {
      remove.click();
    });
    expect(container.querySelector(".recent-tile")).toBeNull();
  });

  it("opens the ranked omnibox suggestion chosen with the arrow keys", async () => {
    await renderApp();
    await openFiles(makeSource("alpha-report.txt", "C:\\docs\\alpha-report.txt"), makeSource("beta-report.txt", "C:\\docs\\beta-report.txt"));

    await act(async () => {
      press("l", { ctrlKey: true });
    });
    const input = container.querySelector<HTMLInputElement>("#omnibox")!;
    expect(input).toBeTruthy();
    await act(async () => {
      setInputValue(input, "report");
    });

    const options = Array.from(container.querySelectorAll('[role="option"]'));
    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(options[0]!.textContent).toContain("alpha-report.txt");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    const active = tabs.find((t) => t.getAttribute("aria-selected") === "true");
    expect(active!.textContent).toContain("beta-report.txt");
  });

  it("treats pending restored tabs as tabs, not as empty Home tabs, when Home is opened", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    restorable[rid(2)] = { name: "b.txt", path: "C:\\docs\\b.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({ tabs: [{ id: rid(1), name: "a.txt" }, { id: rid(2), name: "b.txt" }], active: 1 })
    );
    await renderApp();
    await flush();
    expect(titles()).toEqual(["a.txt", "b.txt"]);

    await act(async () => {
      press("l", { ctrlKey: true });
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="home-button"]')!.click();
    });

    expect(container.querySelector(".home")).toBeTruthy();
    expect(titles()).toEqual(["a.txt", "b.txt", "New tab"]);
  });

  it("keeps the restored session when an external open arrives while the app mounts", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({ tabs: [{ id: rid(1), name: "a.txt" }], active: 0 })
    );
    mockBridge.onExternalOpen.mockImplementationOnce((cb: (files: any[]) => void) => {
      cb([makeSource("launch.txt", "C:\\launch.txt", 2)]);
      return () => {};
    });

    await renderApp();
    await flush();
    await flush();

    expect(titles()).toContain("a.txt");
    expect(titles()).toContain("launch.txt");
    const stored = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(stored.tabs).toEqual([{ id: rid(1), name: "a.txt" }]);
  });

  it("an external open of a file the restored session is waiting for loads that tab instead of duplicating it", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({ tabs: [{ id: rid(1), name: "a.txt" }], active: 0 })
    );
    // The preload flushes argv opens on subscribe, before the lazy restore promise resolves.
    mockBridge.onExternalOpen.mockImplementationOnce((cb: (files: any[]) => void) => {
      externalOpenCb = cb;
      cb([makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1))]);
      return () => {
        externalOpenCb = null;
      };
    });

    await renderApp();
    await flush();
    await flush();
    expect(titles()).toEqual(["a.txt"]);
    expect(container.querySelectorAll('[data-testid="tab-view"]').length).toBe(1);

    // A later open of the same file also reuses the loaded restored tab.
    await openFiles(makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1)));
    await flush();
    expect(titles()).toEqual(["a.txt"]);
    expect(JSON.parse(localStorage.getItem("uniview.session.v2")!).tabs).toEqual([{ id: rid(1), name: "a.txt" }]);
  });

  it("only the first window restores; a new window saves to its own slot", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({ tabs: [{ id: rid(1), name: "a.txt" }], active: 0 })
    );
    (mockBridge as any).windowSession = { id: "w1", restore: false };

    await renderApp();
    await flush();

    expect(mockBridge.restoreSession).not.toHaveBeenCalled();
    expect(titles()).toEqual(["New tab"]);

    await openFiles(makeSource("b.txt", "C:\\docs\\b.txt", 10, rid(2)));
    expect(JSON.parse(localStorage.getItem("uniview.session.v2:w1")!).tabs).toEqual([
      { id: rid(2), name: "b.txt" },
    ]);
    expect(JSON.parse(localStorage.getItem("uniview.session.v2")!).tabs).toEqual([
      { id: rid(1), name: "a.txt" },
    ]);
  });

  it("removing a pinned recent unpins it, so reopening the file does not silently re-pin it", async () => {
    localStorage.setItem(
      "uniview.recents.v1",
      JSON.stringify([{ name: "alpha.png", path: "C:\\pics\\alpha.png", size: 2048, openedAt: Date.now() }])
    );
    await renderApp();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Pin alpha.png"]')!.click();
    });
    expect(loadPinned()).toContain(recentPinKey({ name: "alpha.png", path: "C:\\pics\\alpha.png" }));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Remove alpha.png from recent"]')!.click();
    });
    expect(loadPinned()).toEqual([]);

    await openFiles(makeSource("alpha.png", "C:\\pics\\alpha.png"));
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".tab-new")!.click();
    });
    expect(container.querySelector('[aria-label="Unpin alpha.png"]')).toBeNull();
    expect(container.querySelector('[aria-label="Pin alpha.png"]')).toBeTruthy();
  });

  it("notes how many restored files no longer exist before any tab is activated", async () => {
    restorable[rid(1)] = { name: "a.txt", path: "C:\\docs\\a.txt" };
    localStorage.setItem(
      "uniview.session.v2",
      JSON.stringify({
        tabs: [
          { id: rid(1), name: "a.txt" },
          { id: rid(2), name: "gone.txt" },
          { id: rid(3), name: "gone2.txt" },
        ],
        active: 0,
      })
    );
    (mockBridge as any).sessionMissing = vi.fn(async (ids: string[]) => [ids[1], ids[2]]);

    await renderApp();
    await flush();
    await flush();

    expect((mockBridge as any).sessionMissing).toHaveBeenCalledWith([rid(1), rid(2), rid(3)]);
    expect(titles()).toEqual(["a.txt"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("2 files could not be reopened");
  });

  it("asks main to confirm a media sibling when the user opens it as a tab", async () => {
    (mockBridge as any).openToken = vi.fn(async () => rid(9));
    await renderApp();

    const sibling = { ...makeSource("clip2.mp4", "C:\\videos\\clip2.mp4", 30), sibling: true };
    await openFiles(sibling);
    await flush();

    expect((mockBridge as any).openToken).toHaveBeenCalledWith(sibling);
    const stored = localStorage.getItem("uniview.session.v2");
    expect(JSON.parse(stored!).tabs).toEqual([{ id: rid(9), name: "clip2.mp4" }]);
  });

  it("keeps a second window's tabs after the first window saves again", async () => {
    await renderApp();
    await flush();

    // Window 2 saves into its own slot, then closes and folds its slot into the main one.
    saveSession([{ id: rid(2), name: "b.txt" }], 0, "w1");
    mergeSessionSlot("w1");

    // The still-open first window saves its own tabs; window 2's tabs must survive.
    await openFiles(makeSource("c.txt", "C:\\docs\\c.txt", 10, rid(3)));
    await flush();

    const stored = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(stored.tabs.map((t: { id: string }) => t.id)).toEqual([rid(3), rid(2)]);
  });

  it("keeps the tab in the next session save after Ctrl+R", async () => {
    const restoreId = rid(1);
    const api = {
      pickFiles: vi.fn(async () => [
        { token: "t1", name: "a.txt", path: "C:\\docs\\a.txt", size: 10, restoreId },
      ]),
      // A plain regrant loses the session id; only restoreSession keeps the tab restorable.
      restoreSession: vi.fn(async (id: string) => ({
        token: "t3",
        name: "a.txt",
        path: "C:\\docs\\a.txt",
        size: 11,
        restoreId: id,
      })),
      readRange: vi.fn(async () => new ArrayBuffer(0)),
      reveal: vi.fn(),
      onOpenFiles: vi.fn(() => () => {}),
      ready: vi.fn(),
      share: {},
      remotePost: vi.fn(),
    };
    (window as any).uniview = api;
    const [source] = await createElectronBridge().pickFiles();
    await renderApp();
    await openFiles(source!);
    await flush();

    await act(async () => {
      press("r", { ctrlKey: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    expect(api.restoreSession).toHaveBeenCalledWith(restoreId);
    const stored = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(stored.tabs).toEqual([{ id: restoreId, name: "a.txt" }]);
  });

  it("keeps the tab in the next session save after reopening it from the closed stack", async () => {
    await renderApp();
    const source = makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1), async () =>
      makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1))
    );
    await openFiles(source);
    await act(async () => {
      press("w", { ctrlKey: true });
    });

    await act(async () => {
      press("T", { ctrlKey: true, shiftKey: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    const stored = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(stored.tabs).toEqual([{ id: rid(1), name: "a.txt" }]);
  });

  it("keeps the tab in the next session save after Duplicate", async () => {
    await renderApp();
    const source = makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1), async () =>
      makeSource("a.txt", "C:\\docs\\a.txt", 10, rid(1))
    );
    await openFiles(source);
    await flush();

    await act(async () => {
      container.querySelector<HTMLElement>('[role="tab"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
      );
    });
    const duplicate = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (b) => b.textContent === "Duplicate"
    )!;
    await act(async () => {
      duplicate.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    const stored = JSON.parse(localStorage.getItem("uniview.session.v2")!);
    expect(stored.tabs.map((t: { id: string }) => t.id)).toEqual([rid(1), rid(1)]);
  });
});
