import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabView } from "../../src/ui/TabView";
import { createElectronBridge, toSource, type ElectronApi, type GrantedFile } from "../../src/shells/electron";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);

const granted = (token: string, name: string): GrantedFile => ({ token, name, path: `C:\\pics\\${name}`, size: jpeg.length });

let bridge: ReturnType<typeof createElectronBridge>;
let siblingsSpy: ReturnType<typeof vi.fn>;

vi.mock("../../src/shells", () => ({ getBridge: () => bridge }));

describe("TabView image siblings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    siblingsSpy = vi.fn(async (token: string) =>
      token === "token-a" ? [granted("token-a", "a.jpg"), granted("token-b", "b.jpg")] : [],
    );
    (window as unknown as { uniview: ElectronApi }).uniview = {
      readRange: async () => jpeg.buffer.slice(0),
      media: { siblings: siblingsSpy },
      share: {},
    } as unknown as ElectronApi;
    bridge = createElectronBridge();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as unknown as { uniview?: ElectronApi }).uniview;
  });

  it("asks the typed bridge with the grant token and hands siblings to ImageViewer", async () => {
    const source = toSource(granted("token-a", "a.jpg"));
    const props = { source, onDetected: vi.fn(), onReady: vi.fn(), onOpen: vi.fn() };
    await act(async () => {
      root.render(<TabView {...props} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(siblingsSpy).toHaveBeenCalledWith("token-a");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelector("img")?.getAttribute("src")).toContain("token-b/b.jpg");

    // A TabView re-render must not re-list the folder.
    await act(async () => {
      root.render(<TabView {...props} active={false} />);
    });
    expect(siblingsSpy).toHaveBeenCalledTimes(1);
  });
});
