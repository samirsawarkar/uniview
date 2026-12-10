// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useZoomGestures, type ZoomPreview } from "../../src/viewers/zoom-gestures";
import { blockBrowserZoom } from "../../src/ui/browser-zoom-guard";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.requestAnimationFrame === "undefined") {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)) as any;
}
if (typeof globalThis.cancelAnimationFrame === "undefined") {
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as any;
}

interface HarnessProps {
  enabled?: boolean;
  skipDoubleClick?: boolean;
  plainWheel?: boolean;
  onPreview?: (preview: ZoomPreview | null) => void;
}

let zoom = 1;

function Harness({ enabled, skipDoubleClick, plainWheel, onPreview }: HarnessProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [z, setZ] = useState(1);
  zoom = z;
  useZoomGestures(ref, {
    zoom: z,
    setZoom: setZ,
    min: 0.5,
    max: 4,
    fit: 1,
    enabled,
    skipDoubleClick,
    plainWheel,
    onPreview,
  });
  return (
    <div ref={ref} data-testid="stage">
      <div className="textLayer" data-testid="text-layer">
        <span data-testid="glyph">word</span>
      </div>
      <div data-testid="page" />
    </div>
  );
}

function fire(el: Element, event: Event): void {
  act(() => {
    el.dispatchEvent(event);
  });
}

function wheel(el: Element, init: { deltaY: number; ctrlKey?: boolean }): WheelEvent {
  const e = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaY: init.deltaY,
    ctrlKey: !!init.ctrlKey,
    clientX: 10,
    clientY: 10,
  });
  fire(el, e);
  return e;
}

function touchEvent(type: string, touches: { x: number; y: number }[], changed = touches): Event {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const toTouch = (p: { x: number; y: number }) => ({ clientX: p.x, clientY: p.y });
  Object.assign(e, { touches: touches.map(toTouch), changedTouches: changed.map(toTouch) });
  return e;
}

function tap(el: Element, x = 10, y = 10): void {
  fire(el, touchEvent("touchstart", [{ x, y }]));
  fire(el, touchEvent("touchend", [], [{ x, y }]));
}

describe("useZoomGestures gating (D1/D2)", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    zoom = 1;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (props: HarnessProps) => act(() => root.render(<Harness {...props} />));
  const stage = () => host.querySelector('[data-testid="stage"]')!;

  it("ignores keyboard zoom on an inactive tab", () => {
    render({ enabled: false });
    fire(document.body, new KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(zoom).toBe(1);
  });

  it("still zooms from the keyboard on the active tab", () => {
    render({ enabled: true });
    fire(document.body, new KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(zoom).toBeCloseTo(1.25);
  });

  it("ignores keyboard zoom while focus is in an input, textarea or contenteditable", () => {
    render({ enabled: true });
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.append(textarea, editable);
    for (const el of [textarea, editable]) {
      fire(el, new KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true, cancelable: true }));
    }
    expect(zoom).toBe(1);
    textarea.remove();
    editable.remove();
  });

  it("ignores wheel, pinch, double-click and double-tap while disabled", () => {
    render({ enabled: false });
    const e = wheel(stage(), { deltaY: -120, ctrlKey: true });
    expect(e.defaultPrevented).toBe(false);
    fire(stage(), touchEvent("touchstart", [{ x: 0, y: 0 }, { x: 100, y: 100 }]));
    fire(stage(), touchEvent("touchmove", [{ x: 0, y: 0 }, { x: 200, y: 200 }]));
    fire(stage(), touchEvent("touchend", [], [{ x: 0, y: 0 }]));
    tap(stage());
    tap(stage());
    fire(stage(), new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    expect(zoom).toBe(1);
  });
});

describe("useZoomGestures plain wheel (image stage)", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    zoom = 1;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (props: HarnessProps) => act(() => root.render(<Harness {...props} />));
  const stage = () => host.querySelector('[data-testid="stage"]') as HTMLElement;

  it("leaves plain wheel to native scrolling unless plainWheel is set", () => {
    render({});
    const e = wheel(stage(), { deltaY: -120 });
    expect(e.defaultPrevented).toBe(false);
    expect(zoom).toBe(1);
  });

  it("zooms toward the cursor on plain wheel when plainWheel is set", () => {
    render({ plainWheel: true });
    const e = wheel(stage(), { deltaY: -120 });
    expect(e.defaultPrevented).toBe(true);
    expect(zoom).toBeGreaterThan(1);
    // Focal point (10, 10) stays put: the scroll moved toward it.
    expect(stage().scrollLeft).toBeGreaterThan(0);
    expect(stage().scrollTop).toBeGreaterThan(0);
  });
});

describe("useZoomGestures touch double-tap (D3)", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    zoom = 1;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  const render = (props: HarnessProps) => act(() => root.render(<Harness {...props} />));
  const stage = () => host.querySelector('[data-testid="stage"]')!;

  it("zooms on a genuine double tap", () => {
    render({});
    tap(stage());
    vi.advanceTimersByTime(50);
    tap(stage());
    expect(zoom).toBeCloseTo(2);
  });

  it("does not zoom when skipDoubleClick is set, as in text viewers", () => {
    render({ skipDoubleClick: true });
    tap(stage());
    vi.advanceTimersByTime(50);
    tap(stage());
    expect(zoom).toBe(1);
  });

  it("does not count a finger-up that ended a scroll as the first tap", () => {
    render({});
    fire(stage(), touchEvent("touchstart", [{ x: 10, y: 10 }]));
    vi.advanceTimersByTime(40);
    fire(stage(), touchEvent("touchend", [], [{ x: 10, y: 90 }]));
    tap(stage());
    expect(zoom).toBe(1);
  });

  it("does not count a long press as the first tap", () => {
    render({});
    fire(stage(), touchEvent("touchstart", [{ x: 10, y: 10 }]));
    vi.advanceTimersByTime(800);
    fire(stage(), touchEvent("touchend", [], [{ x: 10, y: 10 }]));
    tap(stage());
    expect(zoom).toBe(1);
  });
});

describe("useZoomGestures double-click over a PDF text layer (D4)", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    zoom = 1;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (props: HarnessProps) => act(() => root.render(<Harness {...props} />));
  const at = (id: string) => host.querySelector(`[data-testid="${id}"]`)!;

  it("keeps native word selection over a glyph", () => {
    render({});
    const e = new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
    fire(at("glyph"), e);
    expect(zoom).toBe(1);
    expect(e.defaultPrevented).toBe(false);
  });

  it("zooms when the click lands on the text layer itself or the page", () => {
    render({});
    fire(at("text-layer"), new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    expect(zoom).toBeCloseTo(2);
    fire(at("page"), new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    expect(zoom).toBe(1);
  });
});

describe("useZoomGestures pending wheel preview (D6)", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    zoom = 1;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("does not let a pending wheel preview overwrite a later keyboard zoom", () => {
    const previews: (ZoomPreview | null)[] = [];
    act(() => root.render(<Harness onPreview={(p) => previews.push(p)} />));
    const stage = host.querySelector('[data-testid="stage"]')!;
    wheel(stage, { deltaY: -120, ctrlKey: true });
    expect(previews.length).toBeGreaterThan(0);
    fire(document.body, new KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(zoom).toBeCloseTo(1.25);
    expect(previews.at(-1)).toBe(null);
    vi.advanceTimersByTime(500);
    expect(zoom).toBeCloseTo(1.25);
  });
});

describe("blockBrowserZoom (D5)", () => {
  it("prevents Chromium page zoom on ctrl/meta wheel and leaves plain wheel alone", () => {
    blockBrowserZoom();
    const ctrl = new WheelEvent("wheel", { ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ctrl);
    expect(ctrl.defaultPrevented).toBe(true);
    const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    window.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
  });
});
