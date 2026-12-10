import { describe, expect, it } from "vitest";
import {
  MAX_ROWS,
  childPath,
  copyText,
  expandAll,
  expandToDepth,
  flattenJson,
  matchRowIndices,
  parseJsonText,
  prettyJson,
  rowsValue,
  visibleRowIndices,
  type JsonRow,
  type JsonValue,
} from "../../src/viewers/json-tree";

function rowsOf(text: string): JsonRow[] {
  const parse = parseJsonText(text);
  if (!parse.ok) throw new Error(parse.error.message);
  return flattenJson(parse.value).rows;
}

function visiblePaths(rows: JsonRow[], expanded: ReadonlySet<string>, matches?: readonly number[] | null): string[] {
  return visibleRowIndices(rows, expanded, matches).map((i) => rows[i]!.path);
}

describe("parseJsonText", () => {
  it("parses strict JSON and strips a UTF-8 BOM", () => {
    const parse = parseJsonText('\uFEFF{"a": 1}');
    expect(parse.ok).toBe(true);
    if (parse.ok) {
      expect(parse.value).toEqual({ a: 1 });
      expect(parse.note).toBeNull();
    }
  });

  it("parses JSONC comments and trailing commas with a note", () => {
    const parse = parseJsonText('{\n  // line\n  "a": 1, /* block */\n  "b": [1, 2,],\n}');
    expect(parse.ok).toBe(true);
    if (parse.ok) {
      expect(parse.value).toEqual({ a: 1, b: [1, 2] });
      expect(parse.note).toContain("JSONC");
    }
  });

  it("does not treat // inside strings as a comment", () => {
    const parse = parseJsonText('{"url": "https://example.org/a//b"}');
    expect(parse.ok).toBe(true);
    if (parse.ok) expect(parse.value).toEqual({ url: "https://example.org/a//b" });
  });

  it("parses JSON Lines with a record count in the note", () => {
    const parse = parseJsonText('{"a":1}\n{"a":2}\n');
    expect(parse.ok).toBe(true);
    if (parse.ok) {
      expect(parse.value).toEqual([{ a: 1 }, { a: 2 }]);
      expect(parse.note).toContain("JSON Lines");
      expect(parse.note).toContain("2");
    }
  });

  it("reports the line, column and offending line for invalid JSON", () => {
    const parse = parseJsonText('{\n  "a": 1,\n  "b" 2\n}');
    expect(parse.ok).toBe(false);
    if (!parse.ok) {
      expect(parse.error.line).toBe(3);
      expect(parse.error.column).toBeGreaterThanOrEqual(6);
      expect(parse.error.excerpt[0]).toContain('"b" 2');
      expect(parse.error.message).not.toMatch(/at position/i);
    }
  });

  it("reports empty input as an error instead of throwing", () => {
    const parse = parseJsonText("   \n ");
    expect(parse.ok).toBe(false);
    if (!parse.ok) expect(parse.error.message.length).toBeGreaterThan(0);
  });

  it("diagnoses existing JSON fixtures with big integers via the raw text, not the tree", () => {
    // 20 digits exceeds Number.MAX_SAFE_INTEGER; JSON.parse rounds it. The tree must stay honest
    // about the unrounded digits being available only in the raw view.
    const parse = parseJsonText('{"id": 12345678901234567890}');
    expect(parse.ok).toBe(true);
    if (parse.ok) expect(Number.isSafeInteger((parse.value as { id: number }).id)).toBe(false);
  });
});

describe("flattenJson", () => {
  it("flattens to preorder rows with paths, depth, parents and kinds", () => {
    const rows = rowsOf('{"a":[{"b":1}],"c":true}');
    expect(rows.map((r) => r.path)).toEqual(["$", "$.a", "$.a[0]", "$.a[0].b", "$.c"]);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 3, 1]);
    expect(rows[0]).toMatchObject({ kind: "object", key: null, parent: -1, childCount: 2 });
    expect(rows[1]).toMatchObject({ kind: "array", key: "a", childCount: 1, parent: 0 });
    expect(rows[2]).toMatchObject({ kind: "object", key: null, index: 0, parent: 1 });
    expect(rows[3]).toMatchObject({ kind: "number", value: 1, parent: 2 });
    expect(rows[4]).toMatchObject({ kind: "boolean", value: true });
  });

  it("quotes keys that are not identifiers and index array children", () => {
    expect(rowsOf('{"a b":1}')[1]!.path).toBe('$["a b"]');
    expect(childPath("$.a", null, 3)).toBe("$.a[3]");
    expect(childPath("$", "x_1", -1)).toBe("$.x_1");
  });

  it("caps the row count and says so", () => {
    const parse = parseJsonText('{"a":{"b":{"c":1}}}');
    expect(parse.ok).toBe(true);
    if (!parse.ok) return;
    const capped = flattenJson(parse.value, { maxRows: 2 });
    expect(capped.rows).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    expect(flattenJson(parse.value).truncated).toBe(false);
    expect(MAX_ROWS).toBeGreaterThan(1000);
  });

  it("flattens a 5,000-level document iteratively", () => {
    const deep = JSON.parse("[".repeat(5000) + "]".repeat(5000)) as JsonValue;
    const flat = flattenJson(deep);
    expect(flat.rows).toHaveLength(5000);
    expect(flat.rows[4999]!.depth).toBe(4999);
  });
});

describe("expansion and filtering", () => {
  const text = '{"a":{"b":1},"c":2}';

  it("expands to a depth, or everything", () => {
    const rows = rowsOf(text);
    expect([...expandAll(rows)].sort()).toEqual(["$", "$.a"]);
    expect(visiblePaths(rows, new Set())).toEqual(["$"]);
    expect(visiblePaths(rows, expandToDepth(rows, 1))).toEqual(["$", "$.a", "$.c"]);
    expect(visiblePaths(rows, expandAll(rows))).toEqual(["$", "$.a", "$.a.b", "$.c"]);
    expect(expandAll(rows).size).toBe(2);
  });

  it("matches keys and primitive values, case-insensitively by default", () => {
    const rows = rowsOf('{"name":"alpha","list":[1,22],"nested":{"alpha":true}}');
    const hits = matchRowIndices(rows, "alpha");
    expect(hits.map((i) => rows[i]!.path)).toEqual(["$.name", "$.nested.alpha"]);
    expect(matchRowIndices(rows, "ALPHA")).toHaveLength(2);
    expect(matchRowIndices(rows, "ALPHA", { caseSensitive: true })).toHaveLength(0);
    expect(matchRowIndices(rows, "22").map((i) => rows[i]!.path)).toEqual(["$.list[1]"]);
  });

  it("keeps ancestors of matches visible and ignores expansion state", () => {
    const rows = rowsOf('{"name":"alpha","list":[1,22],"nested":{"alpha":true}}');
    const hits = matchRowIndices(rows, "alpha");
    expect(visiblePaths(rows, new Set(), hits)).toEqual(["$", "$.name", "$.nested", "$.nested.alpha"]);
  });
});

describe("row values and copy text", () => {
  const value: JsonValue = { a: [1, { b: "x" }], c: null, d: [], e: true };
  const rows = (() => {
    const parse = parseJsonText(JSON.stringify(value));
    if (!parse.ok) throw new Error("fixture failed");
    return flattenJson(parse.value).rows;
  })();
  const at = (path: string) => rows.findIndex((r) => r.path === path);

  it("rebuilds a subtree from rows without recursion", () => {
    expect(rowsValue(rows, 0)).toEqual(value);
    expect(rowsValue(rows, at("$.a"))).toEqual([1, { b: "x" }]);
    expect(rowsValue(rows, at("$.a[1]"))).toEqual({ b: "x" });
    expect(rowsValue(rows, at("$.d"))).toEqual([]);
    expect(rowsValue(rows, at("$.e"))).toBe(true);
  });

  it("copies primitives raw and containers as pretty JSON", () => {
    expect(copyText(rows, at("$.a[1].b"))).toBe("x");
    expect(copyText(rows, at("$.a[0]"))).toBe("1");
    expect(copyText(rows, at("$.c"))).toBe("null");
    expect(copyText(rows, at("$.a[1]"))).toBe('{\n  "b": "x"\n}');
  });

  it("copies a 10,000-level container without overflowing the stack", () => {
    const deep = parseJsonText("[".repeat(10_000) + "]".repeat(10_000));
    expect(deep.ok).toBe(true);
    if (!deep.ok) return;
    const flat = flattenJson(deep.value);
    const text = copyText(flat.rows, 0);
    expect((text!.match(/\[/g) ?? []).length).toBe(10_000);
  });
});

describe("truncated subtrees", () => {
  const text = '{"keep":[1,2],"cut":{"a":1,"b":2,"c":3}}';
  const flat = (() => {
    const parse = parseJsonText(text);
    if (!parse.ok) throw new Error("fixture failed");
    // Rows: $, $.keep, $.keep[0], $.keep[1], $.cut — the cap lands before $.cut's children.
    return flattenJson(parse.value, { maxRows: 5 });
  })();
  const at = (path: string) => flat.rows.findIndex((r) => r.path === path);

  it("marks the containers whose children the row cap left out, and only those", () => {
    expect(flat.truncated).toBe(true);
    expect(flat.rows[at("$")]!.truncated).toBe(true);
    expect(flat.rows[at("$.cut")]!.truncated).toBe(true);
    expect(flat.rows[at("$.keep")]!.truncated).toBe(false);
    expect(flat.rows[at("$.keep[0]")]!.truncated).toBe(false);
  });

  it("refuses to copy a truncated container and copies complete siblings", () => {
    expect(copyText(flat.rows, at("$"))).toBeNull();
    // Without the guard this returned "{}": partial JSON presented as the whole value.
    expect(copyText(flat.rows, at("$.cut"))).toBeNull();
    expect(copyText(flat.rows, at("$.keep"))).toBe("[\n  1,\n  2\n]");
    expect(copyText(flat.rows, at("$.keep[1]"))).toBe("2");
  });
});

describe("prettyJson", () => {
  it("matches JSON.stringify with a two-space indent", () => {
    const value: JsonValue = { a: [1, { b: "x" }], c: null, d: [], e: true, f: 'q"\\n' };
    expect(prettyJson(value)).toBe(JSON.stringify(value, null, 2));
    expect(prettyJson(42)).toBe("42");
    expect(prettyJson({})).toBe("{}");
    expect(prettyJson([])).toBe("[]");
    expect(prettyJson("a\tb")).toBe('"a\\tb"');
  });

  it("pretty-prints a 10,000-level document without overflowing the stack", () => {
    const deep = JSON.parse("[".repeat(10_000) + "]".repeat(10_000)) as JsonValue;
    expect(() => JSON.stringify(deep, null, 2)).toThrow(RangeError);
    const text = prettyJson(deep);
    expect(text.startsWith("[\n")).toBe(true);
    expect((text.match(/\[/g) ?? []).length).toBe(10_000);
    expect((text.match(/\]/g) ?? []).length).toBe(10_000);
    expect(text).toContain("[]");
  });
});
