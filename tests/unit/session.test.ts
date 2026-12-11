import { describe, it, expect, beforeEach } from "vitest";
import { loadSession, mergeSessionSlot, saveSession } from "../../src/ui/session";

const A = "a".repeat(32);
const B = "b".repeat(32);

describe("session storage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("round-trips restore ids, names and the active index", () => {
    saveSession([{ id: A, name: "a.pdf" }, { id: B, name: "b.png" }], 1);
    expect(loadSession()).toEqual({ tabs: [{ id: A, name: "a.pdf" }, { id: B, name: "b.png" }], active: 1 });
  });

  it("never stores a path", () => {
    saveSession([{ id: A, name: "a.pdf", path: "C:\\docs\\a.pdf" } as any], 0);
    expect(localStorage.getItem("uniview.session.v2")).not.toContain("docs");
  });

  it("deletes the legacy path-based session and ignores path entries", () => {
    localStorage.setItem("uniview.session.v1", JSON.stringify({ tabs: ["C:\\secret.txt"], active: 0 }));
    expect(loadSession()).toBeNull();
    expect(localStorage.getItem("uniview.session.v1")).toBeNull();
    localStorage.setItem("uniview.session.v2", JSON.stringify({ tabs: ["C:\\secret.txt", { id: "C:\\x", name: "x" }], active: 0 }));
    expect(loadSession()).toBeNull();
  });

  it("returns null for missing, corrupt or empty storage", () => {
    expect(loadSession()).toBeNull();
    localStorage.setItem("uniview.session.v2", "{not json");
    expect(loadSession()).toBeNull();
    localStorage.setItem("uniview.session.v2", JSON.stringify({ tabs: [], active: 0 }));
    expect(loadSession()).toBeNull();
  });

  it("clamps an invalid active index and clears when there are no tabs", () => {
    localStorage.setItem("uniview.session.v2", JSON.stringify({ tabs: [{ id: A, name: "a" }, 42], active: 99 }));
    expect(loadSession()).toEqual({ tabs: [{ id: A, name: "a" }], active: 0 });
    saveSession([], 0);
    expect(localStorage.getItem("uniview.session.v2")).toBeNull();
  });

  it("keeps at most 50 tabs on save and on read", () => {
    const tabs = Array.from({ length: 60 }, (_, i) => ({ id: (i + 1).toString(16).padStart(32, "0"), name: `f${i}` }));
    saveSession(tabs, 0);
    expect(loadSession()!.tabs).toHaveLength(50);

    localStorage.setItem("uniview.session.v2", JSON.stringify({ tabs, active: 0 }));
    expect(loadSession()!.tabs).toHaveLength(50);
  });

  it("gives each window its own slot and merges a window slot into the main one on quit", () => {
    saveSession([{ id: A, name: "a.pdf" }], 0);
    saveSession([{ id: B, name: "b.png" }], 0, "w1");

    expect(loadSession()!.tabs).toEqual([{ id: A, name: "a.pdf" }]);
    expect(loadSession("w1")!.tabs).toEqual([{ id: B, name: "b.png" }]);

    mergeSessionSlot("w1");
    expect(loadSession()!.tabs).toEqual([
      { id: A, name: "a.pdf" },
      { id: B, name: "b.png" },
    ]);
    expect(localStorage.getItem("uniview.session.v2:w1")).toBeNull();
  });

  it("keeps a closed window's tabs when the main slot saves again", () => {
    saveSession([{ id: A, name: "a.pdf" }], 0);
    saveSession([{ id: B, name: "b.png" }], 0, "w1");
    mergeSessionSlot("w1");

    // The first window saving its own tabs must not overwrite the merged ones.
    saveSession([{ id: A, name: "a.pdf" }], 0);
    expect(loadSession()!.tabs).toEqual([
      { id: A, name: "a.pdf" },
      { id: B, name: "b.png" },
    ]);
  });

  it("never merges the main slot into itself", () => {
    saveSession([{ id: A, name: "a.pdf" }], 0);
    mergeSessionSlot("main");
    expect(loadSession()!.tabs).toEqual([{ id: A, name: "a.pdf" }]);
  });
});
