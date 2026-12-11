import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

// GitHub runners have no I: drive, so a test that pins TEMP/TMP to one loses every scratch dir it makes there.
describe("test scratch root", () => {
  it("is taken from os.tmpdir(), never pinned to a drive by a test file", () => {
    const pinned = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((f) => basename(f).endsWith(".test.ts"))
      .filter((f) => f !== basename(__filename))
      .filter((f) => /process\.env\.(TEMP|TMP)\s*=/.test(readFileSync(join(__dirname, f), "utf8")));
    expect(pinned).toEqual([]);
  });
});
