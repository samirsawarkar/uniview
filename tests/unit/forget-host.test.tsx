import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { App } from "../../src/ui/App";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mockBridge = {
  kind: "capacitor" as const,
  remoteTransport: {} as any,
  onExternalOpen: vi.fn(() => () => {}),
};

vi.mock("../../src/shells", () => ({
  getBridge: () => mockBridge,
}));

vi.mock("../../src/ui/TabView", () => ({
  TabView: () => <div data-testid="tab-view" />,
}));

const HOSTS_KEY = "uniview.remote.hosts.v1";
const host = { hostId: "host-1", hostName: "Studio PC", hostPub: "pk", hosts: ["127.0.0.1"], port: 1, deviceId: "d1" };

describe("Forget a paired computer", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(HOSTS_KEY, JSON.stringify([host]));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("closes the tab browsing that computer instead of leaving it on Home", async () => {
    await act(async () => {
      root.render(<App />);
    });
    // Tapping the paired computer on Home opens its browsing tab.
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>(".computers .recent")).find((b) => b.textContent?.includes("Studio PC"))!.click();
    });
    const titles = () => Array.from(container.querySelectorAll(".tab-title")).map((el) => el.textContent);
    expect(titles()).toContain("Studio PC");

    // Home lists the paired computer with a Forget button.
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".tab-new")!.click();
    });
    const forget = container.querySelector<HTMLButtonElement>('[aria-label="Forget Studio PC"]');
    expect(forget).toBeTruthy();
    await act(async () => {
      forget!.click();
    });

    // The browsing tab is gone, not re-rendered as a Home tab next to the real one.
    expect(titles()).toHaveLength(1);
    expect(container.querySelectorAll(".tab").length).toBe(1);
    expect(localStorage.getItem(HOSTS_KEY)).toBe("[]");
    expect(container.querySelector(".tab-panel:not([hidden]) .home")).toBeTruthy();
  });
});
