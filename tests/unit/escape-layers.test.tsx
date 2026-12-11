import { act } from "react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShareApi, ShareState } from "../../src/core/types";
import { SharingPanel } from "../../src/ui/remote/SharingPanel";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const state: ShareState = {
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

function shareApi() {
  const api: ShareApi = {
    state: vi.fn(async () => state),
    setEnabled: vi.fn(async () => state),
    pickFolder: vi.fn(async () => "C:\\Pictures"),
    syncthing: vi.fn(async () => ({ found: false, folders: [] })),
    addRoot: vi.fn(async () => state),
    removeRoot: vi.fn(async () => state),
    removeDevice: vi.fn(async () => state),
    offer: vi.fn(async () => ({ text: "", expiresAt: 0 })),
    cancelOffer: vi.fn(async () => state),
    onChanged: vi.fn(() => () => {}),
  };
  return api;
}

const pressEscape = async () => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
};

describe("Escape layers", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    container.remove();
  });

  it("Escape closes the share permission screen and returns focus to Add folder", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const share = shareApi();
    await act(async () => {
      root!.render(<SharingPanel share={share} />);
      await Promise.resolve();
    });

    const opener = container.querySelector<HTMLButtonElement>('[data-testid="add-folder"]')!;
    opener.focus();
    await act(async () => {
      opener.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[data-testid="permission-screen"]')).toBeTruthy();

    await pressEscape();
    expect(container.querySelector('[data-testid="permission-screen"]')).toBeNull();
    expect(share.addRoot).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it("every component that carries the escape-layer marker also handles Escape", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") || file.endsWith(".ts"))
      .map((file) => join("src", file))
      .filter((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .some((line) => line.includes("data-escape-layer") && !line.includes("querySelector"))
      )
      .map((file) => file.replace(/\\/g, "/"))
      .sort();

    expect(files).toEqual([
      "src/ui/AgentsPanel.tsx",
      "src/ui/remote/PairDialog.tsx",
      "src/ui/remote/SharingPanel.tsx",
      "src/ui/tabs/TabStrip.tsx",
      "src/viewers/FontViewer.tsx",
      "src/viewers/JsonViewer.tsx",
      "src/viewers/MediaViewer.tsx",
      "src/viewers/find/FindBar.tsx",
      "src/viewers/hex/HexSearchBar.tsx",
      "src/viewers/pptx/PresenterView.tsx",
    ]);

    for (const file of files) {
      // The slide show's Escape lives in the viewer that renders it.
      const owner = file.endsWith("/PresenterView.tsx")
        ? file.replace("/pptx/PresenterView.tsx", "/PptxViewer.tsx")
        : file;
      expect(readFileSync(owner, "utf8")).toMatch(/key\s*(?:===|!==)\s*["']Escape["']/u);
    }
  });
});
