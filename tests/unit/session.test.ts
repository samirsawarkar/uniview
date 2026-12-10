import { describe, it, expect, beforeEach } from "vitest";
import { clearSession, loadSession, saveSession } from "../../src/ui/session";

describe("session storage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("round-trips tab paths and the active index", () => {
    saveSession(["C:\\docs\\a.pdf", "/home/me/b.png"], 1);
    expect(loadSession()).toEqual({ tabs: ["C:\\docs\\a.pdf", "/home/me/b.png"], active: 1 });
  });

  it("returns null for missing, corrupt or empty storage", () => {
    expect(loadSession()).toBeNull();
    localStorage.setItem("uniview.session.v1", "{not json");
    expect(loadSession()).toBeNull();
    localStorage.setItem("uniview.session.v1", JSON.stringify({ tabs: [], active: 0 }));
    expect(loadSession()).toBeNull();
    localStorage.setItem("uniview.session.v1", JSON.stringify({ tabs: "nope", active: 0 }));
    expect(loadSession()).toBeNull();
  });

  it("drops non-string paths and clamps an invalid active index", () => {
    localStorage.setItem(
      "uniview.session.v1",
      JSON.stringify({ tabs: ["C:\\a.txt", 42, "", "C:\\b.txt"], active: 99 })
    );
    expect(loadSession()).toEqual({ tabs: ["C:\\a.txt", "C:\\b.txt"], active: 0 });
  });

  it("clears the stored session when there are no paths", () => {
    saveSession(["C:\\a.txt"], 0);
    saveSession([], 0);
    expect(localStorage.getItem("uniview.session.v1")).toBeNull();
    clearSession();
    expect(loadSession()).toBeNull();
  });
});
