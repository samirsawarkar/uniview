import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { ShellBridge } from "../core/types";

/** Viewer toolbars slide away after this long without mouse movement, like the video controls. */
export const FULLSCREEN_IDLE_MS = 2500;
export const FULLSCREEN_HINT_MS = 3000;

/** Something already open that owns Escape before the app leaves full screen. */
function escapeOwnerOpen(): boolean {
  if (typeof document === "undefined") return false;
  const element = document.fullscreenElement;
  if (element && element !== document.documentElement) return true;
  // Inactive tabs stay mounted, so their find bars and player views must not own Escape.
  const activePanel = document.querySelector('[role="tabpanel"]:not([hidden])');
  if ((activePanel ?? document).querySelector(".uv-find-bar, .hex-search, .presenter, .is-player-fullscreen")) {
    return true;
  }
  return Array.from(
    document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal-backdrop, [role="menu"]')
  ).some(isRendered);
}

/** Dialogs and menus count only while visible; a hidden tab keeps its overlays mounted too. */
function isRendered(element: Element): boolean {
  if (element.closest("[hidden]")) return false;
  const view = element.ownerDocument.defaultView;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = view?.getComputedStyle(node);
    if (style?.display === "none" || style?.visibility === "hidden") return false;
  }
  return true;
}

/**
 * Whole-app full screen: native window on desktop, the Fullscreen API on web and phone, UI-only
 * where the API does not exist. The renderer follows changes made outside it (menu, OS shortcuts).
 */
export function useFullScreen(bridge: ShellBridge) {
  const [active, setActive] = useState(false);
  const [hint, setHint] = useState(false);
  const [idle, setIdle] = useState(false);
  const activeRef = useRef(false);
  const hintTimer = useRef<number | null>(null);
  const idleTimer = useRef<number | null>(null);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const clearTimer = (ref: MutableRefObject<number | null>) => {
    if (ref.current !== null) {
      window.clearTimeout(ref.current);
      ref.current = null;
    }
  };

  const apply = useCallback((on: boolean) => {
    if (activeRef.current === on) return;
    activeRef.current = on;
    setActive(on);
    clearTimer(hintTimer);
    clearTimer(idleTimer);
    if (!on) {
      setHint(false);
      setIdle(false);
      return;
    }
    setHint(true);
    hintTimer.current = window.setTimeout(() => setHint(false), FULLSCREEN_HINT_MS);
    setIdle(false);
    idleTimer.current = window.setTimeout(() => setIdle(true), FULLSCREEN_IDLE_MS);
  }, []);

  const wake = useCallback(() => {
    if (!activeRef.current) return;
    setIdle(false);
    clearTimer(idleTimer);
    idleTimer.current = window.setTimeout(() => setIdle(true), FULLSCREEN_IDLE_MS);
  }, []);

  const setMode = useCallback((on: boolean) => {
    apply(on);
    const result = bridgeRef.current.setFullScreen?.(on);
    if (result) {
      void result.catch(() => {
        if (activeRef.current === on) apply(!on);
      });
    }
  }, [apply]);

  const toggle = useCallback(() => setMode(!activeRef.current), [setMode]);
  const exit = useCallback(() => setMode(false), [setMode]);

  useEffect(() => {
    const off = bridgeRef.current.onFullScreenChange?.((on) => apply(on === true));
    return () => off?.();
  }, [apply]);

  useEffect(() => {
    if (!active) return;
    window.addEventListener("mousemove", wake, { passive: true });
    window.addEventListener("focusin", wake);
    return () => {
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("focusin", wake);
    };
  }, [active, wake]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F11") {
        e.preventDefault();
        toggle();
        return;
      }
      if (e.key !== "Escape" || !activeRef.current || e.defaultPrevented) return;
      // Check now: a find bar or dialog may close itself before this event finishes bubbling.
      const owned = escapeOwnerOpen();
      window.setTimeout(() => {
        if (owned || e.defaultPrevented) return;
        exit();
      }, 0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, exit]);

  useEffect(
    () => () => {
      clearTimer(hintTimer);
      clearTimer(idleTimer);
    },
    []
  );

  return { active, hint, idle, toggle, exit };
}
