import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import type { Detection, FileSource, RemoteTransport, ShareApi, ShareState } from "../../src/core/types";
import type { FontInfo } from "../../src/core/font-info";
import type { AgentsApi } from "../../src/shells/electron";
import type { MediaServices } from "../../src/viewers/media/services";
import { flattenJson, parseJsonText } from "../../src/viewers/json-tree";
import { blobSource } from "../../src/shells/sources";
import { SharingPanel } from "../../src/ui/remote/SharingPanel";
import { PairDialog } from "../../src/ui/remote/PairDialog";
import { AgentsPanel } from "../../src/ui/AgentsPanel";
import { TabStrip } from "../../src/ui/tabs/TabStrip";
import { FindBar } from "../../src/viewers/find/FindBar";
import { HexSearchBar } from "../../src/viewers/hex/HexSearchBar";
import JsonViewer from "../../src/viewers/JsonViewer";
import MediaViewer from "../../src/viewers/MediaViewer";
import PptxViewer from "../../src/viewers/PptxViewer";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The font viewer is the only escape layer that needs real font bytes; stub the parser instead.
const fontHolder = vi.hoisted(() => ({ info: null as FontInfo | null }));
vi.mock("../../src/core/font-info", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/font-info")>();
  return {
    ...actual,
    parseFontInfo: async () => fontHolder.info!,
    extractFace: (bytes: Uint8Array) => bytes,
  };
});
const FontViewer = (await import("../../src/viewers/FontViewer")).default;

if (typeof Element.prototype.scrollIntoView === "undefined") {
  Element.prototype.scrollIntoView = vi.fn();
}
if (typeof URL.createObjectURL === "undefined") {
  URL.createObjectURL = vi.fn(() => "blob:mock");
  URL.revokeObjectURL = vi.fn();
}
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof IntersectionObserver;

class FakeFontFace {
  constructor(
    public family: string,
    public source: ArrayBuffer | string,
  ) {}
  load() {
    return Promise.resolve(this);
  }
}

/* ------------------------------------------------------------------ mounting */

const mounted: { container: HTMLDivElement; root: Root }[] = [];

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ container, root });
  await act(async () => {
    root.render(element);
  });
  await flush();
  return container;
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function unmountAll() {
  for (const { container, root } of mounted.splice(0)) {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
}

/* --------------------------------------------------------------- the checks */

const FOCUSABLE = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** Every control a user can tab to inside the layer, in document order. */
function focusables(layer: Element): HTMLElement[] {
  return Array.from(layer.querySelectorAll<HTMLElement>(FOCUSABLE));
}

/** Escape as the browser delivers it: from the focused control, bubbling up to window. */
async function pressEscape(target: EventTarget) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * The behaviour every escape layer owes the user: Escape from any control inside it closes it. The old
 * version of this test grepped the sources for the marker, which passed while a bar with a focused
 * button stayed open under the marker.
 */
async function escapeClosesFromEveryControl(open: () => Promise<HTMLDivElement>) {
  const probe = await open();
  const layer = probe.querySelector("[data-escape-layer]");
  expect(layer, "the layer never opened").toBeTruthy();
  const count = focusables(layer!).length;
  expect(count, "the layer has no focusable control to test").toBeGreaterThan(0);
  await unmountAll();

  for (let i = 0; i < count; i++) {
    const container = await open();
    const controls = focusables(container.querySelector("[data-escape-layer]")!);
    const control = controls[i]!;
    control.focus();
    expect(document.activeElement, `control ${i} (${control.outerHTML.slice(0, 60)}) did not take focus`).toBe(control);

    await pressEscape(control);

    expect(
      container.querySelector("[data-escape-layer]"),
      `Escape from ${control.tagName.toLowerCase()} "${control.getAttribute("aria-label") ?? control.textContent}" left the layer open`,
    ).toBeNull();
    await unmountAll();
  }
}

/* ----------------------------------------------------------------- the layers */

const videoDetection: Detection = { kind: "video", ext: "mp4", label: "MP4 video", by: "extension" };

function makeSource(name: string, bytes = new Uint8Array([0, 1, 0, 0, 0, 1])): FileSource {
  return {
    id: name,
    name,
    size: bytes.byteLength,
    readAll: async () => bytes.buffer.slice(0) as ArrayBuffer,
    readRange: async (start: number, end: number) => bytes.buffer.slice(start, end) as ArrayBuffer,
    url: async () => `blob:${name}`,
    release: () => {},
  };
}

const shareState: ShareState = {
  enabled: true,
  listening: true,
  port: 1234,
  addresses: [],
  hostName: "host",
  roots: [],
  devices: [],
  offer: null,
  log: [],
};

function shareApi(): ShareApi {
  return {
    state: vi.fn(async () => shareState),
    setEnabled: vi.fn(async () => shareState),
    pickFolder: vi.fn(async () => "C:\\Pictures"),
    syncthing: vi.fn(async () => ({ found: false, folders: [] })),
    addRoot: vi.fn(async () => shareState),
    removeRoot: vi.fn(async () => shareState),
    removeDevice: vi.fn(async () => shareState),
    offer: vi.fn(async () => ({ text: "", expiresAt: 0 })),
    cancelOffer: vi.fn(async () => shareState),
    onChanged: vi.fn(() => () => {}),
  };
}

function agentsApi(): AgentsApi {
  const sessions = [
    {
      sessionId: "sess-1",
      kind: "mcp",
      client: { name: "Agent Claude", version: "2.1.0" },
      approval: "always",
      clientId: "client-1",
      openedAt: "2026-10-25T01:00:00.000Z",
      pendingReviews: 0,
      openTabs: 1,
    },
  ];
  const clients = [{ clientId: "client-1", name: "Agent Claude", enrolledAt: "2026-10-25T00:30:00.000Z" }];
  return {
    list: vi.fn(async () => ({ ok: true, sessions, clients, activity: [] })),
    revoke: vi.fn(async () => ({ ok: true, removed: true, sessionsClosed: 1 })),
    activity: vi.fn(async () => ({ ok: true, activity: [] })),
  } as unknown as AgentsApi;
}

function fontInfo(): FontInfo {
  const codepoints = Array.from({ length: 95 }, (_, index) => 0x20 + index);
  return {
    valid: true,
    truncated: false,
    format: "TrueType",
    faceCount: 1,
    names: {
      family: "Test Sans",
      subfamily: "Regular",
      fullName: "Test Sans Regular",
      postScriptName: "TestSans-Regular",
      version: "Version 1.000",
      copyright: "",
      trademark: "",
      manufacturer: "",
      designer: "",
      description: "",
      licence: "",
      licenceUrl: "",
      vendorUrl: "",
      designerUrl: "",
      uniqueId: "TestSans;1.000",
    },
    unitsPerEm: 1000,
    glyphCount: 900,
    weightClass: 400,
    widthClass: 5,
    capHeight: 700,
    xHeight: 500,
    fsType: 0,
    embedding: "Installable embedding allowed",
    isVariable: false,
    axes: [],
    instances: [],
    features: ["kern"],
    codepoints,
    blocks: [{ name: "Basic Latin", start: 0x20, end: 0x7e, count: codepoints.length }],
    hasLatin: true,
    note: "",
  };
}

/** A parse worker stand-in that answers like the real one, so the JSON tree renders. */
function stubJsonWorker() {
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    postMessage(message: { id: number; text: string }) {
      queueMicrotask(() => {
        const parse = parseJsonText(message.text);
        if (parse.ok) {
          const flat = flattenJson(parse.value);
          this.onmessage?.({
            data: { id: message.id, ok: true, rows: flat.rows, truncated: flat.truncated, note: parse.note },
          } as MessageEvent);
        } else {
          this.onmessage?.({ data: { id: message.id, ok: false, error: parse.error } } as MessageEvent);
        }
      });
    }
    terminate() {}
  }
  vi.stubGlobal("Worker", FakeWorker);
}

function mediaServices(): MediaServices {
  const resume = new Map<string, number>();
  return {
    info: async () => ({ chapters: [], audioTracks: [], stats: {} }),
    subtitles: async () => [],
    loadSubtitle: async () => [],
    pickSubtitle: async () => null,
    playlist: async (source) => [source],
    resume: {
      get: (key) => resume.get(key) ?? null,
      set: (key, time) => {
        resume.set(key, time);
      },
      clear: (key) => {
        resume.delete(key);
      },
    },
  };
}

const NS = [
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
].join(" ");
const rels = (items: [string, string, string][]) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

function makePptx(slideCount: number): Uint8Array {
  const slide = (index: number) =>
    `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS}><p:cSld><p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
      <p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="300000"/><a:ext cx="6000000" cy="700000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide ${index + 1}</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>`;
  const ids = Array.from({ length: slideCount }, (_, index) => index);
  return zipSync({
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(rels([["rId1", "officeDocument", "ppt/presentation.xml"]])),
    "ppt/presentation.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS}><p:sldIdLst>${ids
        .map((index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`)
        .join("")}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      rels(ids.map((index) => [`rId${index + 1}`, "slide", `slides/slide${index + 1}.xml`] as [string, string, string])),
    ),
    ...Object.fromEntries(ids.map((index) => [`ppt/slides/slide${index + 1}.xml`, strToU8(slide(index))])),
  });
}

/**
 * Opens a bar the way a viewer does: a toolbar button takes focus first, the bar mounts inside the
 * viewer next to the focusable scroll box (the element arrow keys and PageDown act on), and the box
 * is what Escape must hand the keyboard back to.
 */
async function openBarFromToolbar(openerTestId: string, bar: (open: boolean, close: () => void) => React.ReactElement): Promise<HTMLDivElement> {
  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <div className="viewer">
        {/* The scroll box ZoomWrapper gives every viewer: what arrows and PageDown act on. */}
        <div className="scroll uv-text-scroll" data-testid="viewer-content" />
        <button data-testid={openerTestId} onClick={() => setOpen(true)}>
          Find
        </button>
        {bar(open, () => setOpen(false))}
      </div>
    );
  }
  const container = await mount(<Host />);
  const opener = container.querySelector<HTMLButtonElement>(`[data-testid="${openerTestId}"]`)!;
  opener.focus();
  await act(async () => {
    opener.click();
  });
  await flush();
  return container;
}

async function openFindBar(): Promise<HTMLDivElement> {
  return openBarFromToolbar("open-find", (open, close) => (
    <FindBar open={open} total={3} index={0} onQuery={() => {}} onNext={() => {}} onPrev={() => {}} onClose={close} />
  ));
}

async function openHexSearchBar(): Promise<HTMLDivElement> {
  return openBarFromToolbar("open-hex-search", (open, close) => (
    <HexSearchBar
      open={open}
      progress={null}
      hits={3}
      index={0}
      capped={false}
      onSearch={() => {}}
      onCancel={() => {}}
      onNext={() => {}}
      onPrev={() => {}}
      onClose={close}
    />
  ));
}

async function openSharePermission(): Promise<HTMLDivElement> {
  const container = await mount(<SharingPanel share={shareApi()} />);
  const opener = container.querySelector<HTMLButtonElement>('[data-testid="add-folder"]')!;
  await act(async () => {
    opener.click();
  });
  return flush().then(() => container);
}

async function openPairDialog(): Promise<HTMLDivElement> {
  function Host() {
    const [open, setOpen] = useState(true);
    return open ? (
      <PairDialog transport={{} as RemoteTransport} canScan={false} onClose={() => setOpen(false)} onPaired={() => {}} />
    ) : null;
  }
  return mount(<Host />);
}

async function openTabMenu(): Promise<HTMLDivElement> {
  const noop = () => {};
  const container = await mount(
    <TabStrip
      tabs={[
        { id: "a", label: "a.txt", path: "C:\\docs\\a.txt", size: 2048, icon: null },
        { id: "b", label: "b.txt", path: "C:\\docs\\b.txt", size: 1024, icon: null },
      ]}
      activeId="a"
      onActivate={noop}
      onClose={noop}
      onCloseOthers={noop}
      onCloseRight={noop}
      onDuplicate={noop}
      onCopyPath={noop}
      onReveal={noop}
      onReorder={noop}
      onNew={noop}
      onOpen={noop}
    />,
  );
  const tab = container.querySelector<HTMLElement>('[role="tab"]')!;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
  });
  return flush().then(() => container);
}

async function openAgentRevoke(): Promise<HTMLDivElement> {
  const container = await mount(<AgentsPanel agents={agentsApi()} />);
  await flush();
  const revoke = container.querySelector<HTMLButtonElement>("[data-testid='revoke-client-1']")!;
  await act(async () => {
    revoke.click();
  });
  return flush().then(() => container);
}

async function openFontZoom(): Promise<HTMLDivElement> {
  fontHolder.info = fontInfo();
  const container = await mount(
    <FontViewer
      source={makeSource("Test.ttf")}
      detection={{ kind: "font", label: "Font", ext: "ttf", by: "extension" } as Detection}
      onReady={() => {}}
      onOpen={() => {}}
    />,
  );
  await flush();
  const characters = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
    (tab) => tab.textContent === "Characters",
  )!;
  await act(async () => {
    characters.click();
  });
  await flush();
  const cell = Array.from(container.querySelectorAll<HTMLElement>(".fv-cell")).find(
    (item) => Number(item.dataset.cp) === 0x41,
  )!;
  await act(async () => {
    cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  return flush().then(() => container);
}

async function openJsonMenu(): Promise<HTMLDivElement> {
  stubJsonWorker();
  const container = await mount(
    <JsonViewer
      source={makeSource("data.json", new TextEncoder().encode('{"a":[10],"b":{"c":"d"}}'))}
      detection={{ kind: "json", ext: "json", by: "extension", label: "JSON" } as Detection}
      onReady={() => {}}
      onOpen={() => {}}
    />,
  );
  await flush();
  const row = container.querySelector<HTMLElement>(".json-row")!;
  await act(async () => {
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 12, clientY: 12 }));
  });
  return flush().then(() => container);
}

async function openMediaMenu(): Promise<HTMLDivElement> {
  const container = await mount(
    <MediaViewer
      source={makeSource("clip.mp4")}
      detection={videoDetection}
      onReady={() => {}}
      onOpen={() => {}}
      services={mediaServices()}
    />,
  );
  await flush();
  const settings = container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
  await act(async () => {
    settings.click();
  });
  return flush().then(() => container);
}

async function openPresenter(): Promise<HTMLDivElement> {
  const container = await mount(
    <PptxViewer
      source={blobSource(new Blob([makePptx(2) as BlobPart]), "deck.pptx")}
      detection={{ kind: "pptx", ext: "pptx", label: "PowerPoint", by: "extension" } as Detection}
      onReady={() => {}}
      onOpen={() => {}}
    />,
  );
  await flush();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true, cancelable: true }));
  });
  return flush().then(() => container);
}

/**
 * What the user needs back after a search bar closes: the keyboard on the document, not on the
 * toolbar button that opened the bar — a focused button swallows the arrow keys that scroll.
 */
async function escapeReturnsFocusToViewer(open: () => Promise<HTMLDivElement>) {
  const probe = await open();
  const layer = probe.querySelector("[data-escape-layer]");
  expect(layer, "the bar never opened from the toolbar").toBeTruthy();
  const count = focusables(layer!).length;
  expect(count, "the bar has no focusable control to test").toBeGreaterThan(0);
  await unmountAll();

  for (let i = 0; i < count; i++) {
    const container = await open();
    const content = container.querySelector<HTMLElement>('[data-testid="viewer-content"]')!;
    const opener = container.querySelector<HTMLButtonElement>('[data-testid^="open-"]')!;
    const controls = focusables(container.querySelector("[data-escape-layer]")!);
    const control = controls[i]!;
    control.focus();
    if (control.tagName === "SELECT") {
      await act(async () => {
        (control as HTMLSelectElement).value = "hex";
        control.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
    }
    const focused = document.activeElement as HTMLElement;
    expect(container.querySelector("[data-escape-layer]")!.contains(focused), "the control that must take Escape lost focus").toBe(true);

    await pressEscape(focused);

    expect(container.querySelector("[data-escape-layer]"), `Escape from control ${i} (${control.tagName.toLowerCase()}) left the bar open`).toBeNull();
    expect(document.activeElement, `Escape from ${control.tagName.toLowerCase()} "${control.getAttribute("aria-label") ?? control.textContent}" left focus on the opener button instead of the viewer`).toBe(content);
    expect(document.activeElement).not.toBe(opener);
    await unmountAll();
  }
}

/* -------------------------------------------------------------------- tests */

describe("Escape layers", () => {
  beforeEach(() => {
    localStorage.clear();
    fontHolder.info = null;
    (globalThis as any).FontFace = FakeFontFace;
    Object.defineProperty(document, "fonts", { configurable: true, value: { add: vi.fn(), delete: vi.fn() } });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  });

  afterEach(async () => {
    await unmountAll();
    vi.unstubAllGlobals();
  });

  it("Escape closes the share permission screen and returns focus to Add folder", async () => {
    const container = await mount(<SharingPanel share={shareApi()} />);
    const opener = container.querySelector<HTMLButtonElement>('[data-testid="add-folder"]')!;
    opener.focus();
    await act(async () => {
      opener.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="permission-screen"]')).toBeTruthy();

    await pressEscape(window);
    expect(container.querySelector('[data-testid="permission-screen"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  // The bug report: Escape from a button inside the bar returned focus to the toolbar button that
  // opened the bar, or nowhere, instead of to the document.
  it("Escape from a find bar button returns focus to the viewer content", () =>
    escapeReturnsFocusToViewer(openFindBar));

  it("Escape from a hex search bar button or the type select returns focus to the viewer content", () =>
    escapeReturnsFocusToViewer(openHexSearchBar));

  it("Escape closes the hex search bar after the search type changed and returns focus to the viewer", async () => {
    const container = await openHexSearchBar();
    const content = container.querySelector<HTMLElement>('[data-testid="viewer-content"]')!;
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Search type"]')!;
    select.focus();
    await act(async () => {
      select.value = "hex";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(document.activeElement, "the type select kept focus and would swallow the arrow keys").not.toBe(select);
    expect(container.querySelector("[data-escape-layer]")!.contains(document.activeElement)).toBe(true);

    await pressEscape(document.activeElement!);
    expect(container.querySelector("[data-escape-layer]")).toBeNull();
    expect(document.activeElement).toBe(content);
  });

  it("the find bar closes from every control inside it", () => escapeClosesFromEveryControl(openFindBar));
  it("the hex search bar closes from every control inside it", () => escapeClosesFromEveryControl(openHexSearchBar));
  it("the share permission screen closes from every control inside it", () =>
    escapeClosesFromEveryControl(openSharePermission));
  it("the pair dialog closes from every control inside it", () => escapeClosesFromEveryControl(openPairDialog));
  it("the tab menu closes from every control inside it", () => escapeClosesFromEveryControl(openTabMenu));
  it("the agent revoke dialog closes from every control inside it", () => escapeClosesFromEveryControl(openAgentRevoke));
  it("the font zoom dialog closes from every control inside it", () => escapeClosesFromEveryControl(openFontZoom));
  it("the JSON row menu closes from every control inside it", () => escapeClosesFromEveryControl(openJsonMenu));
  it("the player settings menu closes from every control inside it", () => escapeClosesFromEveryControl(openMediaMenu));
  it("the slide show closes from every control inside it", () => escapeClosesFromEveryControl(openPresenter));
});
