import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { formatBytes } from "../../core/errors";

export interface StripTab {
  id: string;
  label: string;
  /** Absolute path for the hover card and path actions. */
  path?: string;
  size?: number;
  icon?: ReactNode;
}

export interface TabStripProps {
  tabs: StripTab[];
  activeId: string;
  onActivate(id: string): void;
  onClose(id: string): void;
  onCloseOthers(id: string): void;
  onCloseRight(id: string): void;
  onDuplicate(id: string): void;
  onCopyPath(path: string): void;
  /** Absent when the shell cannot reveal files. */
  onReveal?: (id: string) => void;
  onReorder(fromId: string, insertIndex: number): void;
  onNew(): void;
  onOpen(): void;
  /** When present, the strip shows the whole-app full screen button next to Open. */
  onFullScreen?: () => void;
}

const MENU_WIDTH = 200;
const MENU_HEIGHT = 230;
const HOVER_DELAY = 500;

/** Chrome-like tab strip: roving focus, drag reorder, context menu, overflow arrows and a hover card. */
export function TabStrip({
  tabs,
  activeId,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseRight,
  onDuplicate,
  onCopyPath,
  onReveal,
  onReorder,
  onNew,
  onOpen,
  onFullScreen,
}: TabStripProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const hoverTimer = useRef<number | null>(null);
  const dragIdRef = useRef<string | null>(null);
  const dropIndexRef = useRef<number | null>(null);

  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [hover, setHover] = useState<{ id: string; left: number } | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  /** Where keyboard focus goes after the next render: a tab index (after Delete) or the active tab (after a menu action). */
  const focusAfter = useRef<number | "active" | null>(null);

  // Runs after every render so it sees the tab list the parent produced for the close.
  useEffect(() => {
    const want = focusAfter.current;
    if (want === null) return;
    focusAfter.current = null;
    const id = want === "active" ? activeId : tabs[Math.min(want, tabs.length - 1)]?.id;
    if (id) tabRefs.current.get(id)?.focus();
  });

  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setOverflow({
      left: el.scrollLeft > 0,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    });
  }, []);

  useEffect(() => {
    measure();
    const el = scrollRef.current;
    if (!el) return;
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [measure, tabs.length]);

  // The active tab is always fully visible, like Chrome.
  useEffect(() => {
    tabRefs.current.get(activeId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId]);

  useEffect(() => {
    return () => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.(".tab-menu")) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        const index = tabs.findIndex((t) => t.id === menu.id);
        focusAfter.current = index >= 0 ? index : "active";
        setMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    // Keyboard users land inside the menu; mouse users get the same first row.
    document.querySelector<HTMLButtonElement>(".tab-menu [role='menuitem']:not(:disabled)")?.focus();
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const scrollTabs = (direction: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    const step = direction * Math.max(120, el.clientWidth * 0.6);
    if (typeof el.scrollBy === "function") el.scrollBy({ left: step, behavior: "smooth" });
    else el.scrollLeft += step;
    window.setTimeout(measure, 0);
  };

  const startHover = (tab: StripTab, el: HTMLDivElement) => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      setHover({ id: tab.id, left: el.getBoundingClientRect().left });
    }, HOVER_DELAY);
  };

  const endHover = () => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHover(null);
  };

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
    const tab = tabs[index]!;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const rect = tabRefs.current.get(tab.id)?.getBoundingClientRect();
      setMenu({
        id: tab.id,
        x: Math.min(rect?.left ?? 0, Math.max(0, window.innerWidth - MENU_WIDTH - 8)),
        y: Math.min((rect?.bottom ?? 0) + 4, Math.max(0, window.innerHeight - MENU_HEIGHT)),
      });
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onActivate(tab.id);
      return;
    }
    if (e.key === "Delete") {
      e.preventDefault();
      // The tab that slides into this slot takes focus, or the previous one when this was the last.
      focusAfter.current = index;
      onClose(tab.id);
      return;
    }
    let next = -1;
    if (e.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    tabRefs.current.get(tabs[next]!.id)?.focus();
  };

  const menuTab = menu ? tabs.find((t) => t.id === menu.id) : undefined;
  const menuIndex = menu ? tabs.findIndex((t) => t.id === menu.id) : -1;
  const hoverTab = hover ? tabs.find((t) => t.id === hover.id) : undefined;

  const run = (action: () => void) => {
    focusAfter.current = "active";
    setMenu(null);
    action();
  };

  return (
    <div className="tabstrip">
      {overflow.left && (
        <button type="button" className="tabscroll-arrow" aria-label="Scroll tabs left" onClick={() => scrollTabs(-1)}>
          ‹
        </button>
      )}
      <div className="tabscroll" role="tablist" aria-label="Open files" ref={scrollRef}>
        {tabs.map((t, i) => {
          const dropBefore = dropIndex === i;
          const dropAfter = dropIndex === tabs.length && i === tabs.length - 1;
          return (
            <div
              key={t.id}
              role="tab"
              aria-selected={t.id === activeId}
              tabIndex={t.id === activeId ? 0 : -1}
              className={`tab ${t.id === activeId ? "active" : ""} ${dropBefore ? "drop-before" : ""} ${dropAfter ? "drop-after" : ""}`}
              ref={(el) => {
                if (el) tabRefs.current.set(t.id, el);
                else tabRefs.current.delete(t.id);
              }}
              draggable
              onMouseDown={(e: ReactMouseEvent<HTMLDivElement>) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(t.id);
                }
              }}
              onClick={() => onActivate(t.id)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
              onContextMenu={(e) => {
                e.preventDefault();
                endHover();
                setMenu({
                  id: t.id,
                  x: Math.min(e.clientX, Math.max(0, window.innerWidth - MENU_WIDTH - 8)),
                  y: Math.min(e.clientY, Math.max(0, window.innerHeight - MENU_HEIGHT)),
                });
              }}
              onMouseEnter={(e) => startHover(t, e.currentTarget)}
              onMouseLeave={endHover}
              onDragStart={(e: ReactDragEvent<HTMLDivElement>) => {
                dragIdRef.current = t.id;
                dropIndexRef.current = i;
                setDropIndex(i);
                endHover();
                e.dataTransfer?.setData("text/plain", t.id);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
                if (!dragIdRef.current) return;
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                const gap = e.clientX > rect.left + rect.width / 2 ? i + 1 : i;
                dropIndexRef.current = gap;
                setDropIndex(gap);
              }}
              onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
                e.preventDefault();
                const from = dragIdRef.current;
                const gap = dropIndexRef.current ?? i;
                dragIdRef.current = null;
                dropIndexRef.current = null;
                setDropIndex(null);
                if (from) onReorder(from, gap);
              }}
              onDragEnd={() => {
                dragIdRef.current = null;
                dropIndexRef.current = null;
                setDropIndex(null);
              }}
              title={t.path ?? t.label}
            >
              {t.icon}
              <span className="tab-title">{t.label}</span>
              <button
                type="button"
                className="tab-close"
                aria-label={`Close ${t.label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(t.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      {overflow.right && (
        <button type="button" className="tabscroll-arrow" aria-label="Scroll tabs right" onClick={() => scrollTabs(1)}>
          ›
        </button>
      )}
      <button type="button" className="tab-new" onClick={onNew} aria-label="New tab" title="New tab (Ctrl+T)">
        +
      </button>
      <button type="button" className="top-open" onClick={onOpen} title="Open files (Ctrl+O)">
        Open
      </button>
      {onFullScreen && (
        <button
          type="button"
          className="top-fullscreen"
          onClick={onFullScreen}
          aria-label="Full screen"
          title="Full screen (F11)"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
          </svg>
        </button>
      )}

      {menu && menuTab && (
        <div
          className="tab-menu"
          role="menu"
          data-escape-layer
          style={{ left: menu.x, top: menu.y }}
          aria-label={`Tab actions for ${menuTab.label}`}
        >
          <button type="button" role="menuitem" onClick={() => run(() => onClose(menuTab.id))}>
            Close
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={tabs.length < 2}
            onClick={() => run(() => onCloseOthers(menuTab.id))}
          >
            Close others
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={menuIndex >= tabs.length - 1}
            onClick={() => run(() => onCloseRight(menuTab.id))}
          >
            Close to the right
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!menuTab.path}
            onClick={() => run(() => onDuplicate(menuTab.id))}
          >
            Duplicate
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!menuTab.path}
            onClick={() => run(() => onCopyPath(menuTab.path!))}
          >
            Copy path
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!menuTab.path || !onReveal}
            onClick={() => run(() => onReveal?.(menuTab.id))}
          >
            Show in folder
          </button>
        </div>
      )}

      {hover && hoverTab && (
        <div className="tab-hovercard" role="tooltip" style={{ left: hover.left }}>
          <strong>{hoverTab.label}</strong>
          {hoverTab.path && <span className="tab-hovercard-path">{hoverTab.path}</span>}
          {hoverTab.size !== undefined && <span className="muted small">{formatBytes(hoverTab.size)}</span>}
        </div>
      )}
    </div>
  );
}
