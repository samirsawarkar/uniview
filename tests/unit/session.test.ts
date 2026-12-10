import { describe, it, expect, beforeEach } from "vitest";
import { clearSession, loadSession, saveSession } from "../../src/ui/session";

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
    clearSession();
    expect(loadSession()).toBeNull();
  });
});
