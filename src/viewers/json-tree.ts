/**
 * Pure JSON tree model for JsonViewer: tolerant parsing (JSONC, JSON Lines), a flat preorder row
 * index for filtering / keyboard navigation / virtual rows, and value reconstruction for copy.
 * No React, no DOM, no shell code.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonKind = "object" | "array" | "string" | "number" | "boolean" | "null";

export interface JsonRow {
  /** jq-style path, e.g. `$`, `$.items[3].id`, `$["a b"]`. */
  path: string;
  /** Object key; null for the root and for array items. */
  key: string | null;
  /** Array index; -1 outside arrays. */
  index: number;
  depth: number;
  kind: JsonKind;
  /** Row index of the parent; -1 for the root. Rows are in preorder, so a subtree is contiguous. */
  parent: number;
  childCount: number;
  /** Display text for a primitive (JSON-quoted for strings); "" for containers. */
  text: string;
  /** Primitive value; null for containers. */
  value: string | number | boolean | null;
}

export interface JsonParseError {
  message: string;
  line: number;
  column: number;
  /** The offending line, for the caret excerpt; empty when there is no line to show. */
  excerpt: string[];
}

export type JsonParse =
  | { ok: true; value: JsonValue; note: string | null }
  | { ok: false; error: JsonParseError };

export interface FlatJson {
  rows: JsonRow[];
  /** True when MAX_ROWS cut the document short. */
  truncated: boolean;
}

/**
 * Rows kept per document. A 64 MB file can hold many millions of nodes; the cap keeps the worker
 * message, the filter scan and the expanded set bounded. ponytail: flat cap, page the index if a
 * real user needs to scroll a 100 MB document to the end.
 */
export const MAX_ROWS = 200_000;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function childPath(parent: string, key: string | null, index: number): string {
  if (key === null) return `${parent}[${index}]`;
  return IDENT.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

/** Parse strict JSON first, then JSONC (comments, trailing commas), then JSON Lines. */
export function parseJsonText(input: string): JsonParse {
  const text = input.replace(/^\uFEFF/, "");
  if (text.trim() === "") {
    return { ok: false, error: { message: "The file is empty", line: 1, column: 1, excerpt: [] } };
  }
  try {
    return { ok: true, value: JSON.parse(text) as JsonValue, note: null };
  } catch (err) {
    const strict = errorAt(err as Error, text);
    const stripped = stripJsonc(text);
    if (stripped !== text) {
      try {
        return {
          ok: true,
          value: JSON.parse(stripped) as JsonValue,
          note: "Parsed as JSONC: comments and trailing commas ignored",
        };
      } catch {
        /* not JSONC either: fall through to JSON Lines and then the strict error */
      }
    }
    const lines = jsonLines(text);
    if (lines) return { ok: true, value: lines, note: `JSON Lines · ${lines.length} record${lines.length === 1 ? "" : "s"}` };
    return { ok: false, error: strict };
  }
}

function kindOf(value: JsonValue): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value as "string" | "number" | "boolean" | "object";
}

interface Pending {
  value: JsonValue;
  path: string;
  key: string | null;
  index: number;
  depth: number;
  parent: number;
}

/** Flatten to preorder rows iteratively: a 10,000-level document must not blow the stack. */
export function flattenJson(value: JsonValue, opts: { maxRows?: number } = {}): FlatJson {
  const maxRows = opts.maxRows ?? MAX_ROWS;
  const rows: JsonRow[] = [];
  const pending: Pending[] = [{ value, path: "$", key: null, index: -1, depth: 0, parent: -1 }];
  let truncated = false;
  while (pending.length > 0) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const item = pending.pop()!;
    const kind = kindOf(item.value);
    const container = kind === "object" || kind === "array";
    const rowIndex = rows.length;
    rows.push({
      path: item.path,
      key: item.key,
      index: item.index,
      depth: item.depth,
      kind,
      parent: item.parent,
      childCount: 0,
      text: container ? "" : JSON.stringify(item.value),
      value: container ? null : (item.value as string | number | boolean | null),
    });
    if (kind === "array") {
      const items = item.value as JsonValue[];
      rows[rowIndex]!.childCount = items.length;
      for (let i = items.length - 1; i >= 0; i--) {
        pending.push({
          value: items[i]!,
          path: childPath(item.path, null, i),
          key: null,
          index: i,
          depth: item.depth + 1,
          parent: rowIndex,
        });
      }
    } else if (kind === "object") {
      const entries = Object.entries(item.value as { [key: string]: JsonValue });
      rows[rowIndex]!.childCount = entries.length;
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, child] = entries[i]!;
        pending.push({
          value: child,
          path: childPath(item.path, key, -1),
          key,
          index: -1,
          depth: item.depth + 1,
          parent: rowIndex,
        });
      }
    }
  }
  return { rows, truncated };
}

/** Paths of containers shallower than `level`; `Collapse all` is level 0, `Expand all` is Infinity. */
export function expandToDepth(rows: readonly JsonRow[], level: number): Set<string> {
  const out = new Set<string>();
  for (const row of rows) if (row.childCount > 0 && row.depth < level) out.add(row.path);
  return out;
}

export function expandAll(rows: readonly JsonRow[]): Set<string> {
  return expandToDepth(rows, Number.POSITIVE_INFINITY);
}

/**
 * Row indices visible for an expansion set, or — when `matches` is given — the matching rows
 * plus their ancestors (a filtered tree keeps the path to every hit).
 */
export function visibleRowIndices(
  rows: readonly JsonRow[],
  expanded: ReadonlySet<string>,
  matches?: readonly number[] | null,
): number[] {
  const visible = new Array<boolean>(rows.length).fill(false);
  if (matches) {
    for (const match of matches) {
      let i = match;
      while (i >= 0 && i < rows.length && !visible[i]) {
        visible[i] = true;
        i = rows[i]!.parent;
      }
    }
  } else if (rows.length > 0) {
    visible[0] = true;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]!;
      const parent = rows[row.parent];
      visible[i] = parent !== undefined && visible[row.parent] === true && expanded.has(parent.path);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) if (visible[i]) out.push(i);
  return out;
}

/** Rows whose key or primitive value contains `query`. Container rows match on their key only. */
export function matchRowIndices(
  rows: readonly JsonRow[],
  query: string,
  opts: { caseSensitive?: boolean } = {},
): number[] {
  const lower = !opts.caseSensitive;
  const needle = lower ? query.toLowerCase() : query;
  if (needle === "") return [];
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const key = row.key;
    if (key !== null && (lower ? key.toLowerCase() : key).includes(needle)) {
      out.push(i);
      continue;
    }
    if (row.kind === "object" || row.kind === "array") continue;
    const text = row.kind === "string" ? String(row.value) : row.text;
    if ((lower ? text.toLowerCase() : text).includes(needle)) out.push(i);
  }
  return out;
}

/** Rebuild a subtree from preorder rows, iteratively, so copy and pretty-print work for JSONC too. */
export function rowsValue(rows: readonly JsonRow[], index: number): JsonValue {
  const root = rows[index];
  if (!root) return null;
  if (root.kind !== "object" && root.kind !== "array") return root.value;
  let end = index + 1;
  while (end < rows.length && rows[end]!.depth > root.depth) end++;
  const built = new Array<JsonValue>(end - index);
  for (let i = index; i < end; i++) {
    const row = rows[i]!;
    const node: JsonValue = row.kind === "object" ? {} : row.kind === "array" ? [] : row.value;
    built[i - index] = node;
    if (i === index) continue;
    const parent = built[row.parent - index];
    if (Array.isArray(parent)) parent.push(node);
    else if (parent !== null && typeof parent === "object") (parent as { [key: string]: JsonValue })[row.key ?? ""] = node;
  }
  return built[0] ?? null;
}

/** Text for `Copy value`: a string copies raw, a container copies pretty-printed JSON. */
export function copyText(rows: readonly JsonRow[], index: number): string {
  const row = rows[index];
  if (!row) return "";
  if (row.kind === "string") return String(row.value);
  if (row.kind === "object" || row.kind === "array") return JSON.stringify(rowsValue(rows, index), null, 2);
  return row.text;
}

/** Replace comments and trailing commas with spaces, keeping line breaks so error positions stay true. */
function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < text.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return dropTrailingCommas(out);
}

function dropTrailingCommas(text: string): string {
  const chars = text.split("");
  let inString = false;
  let escaped = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch !== ",") continue;
    let j = i + 1;
    while (j < chars.length && /\s/.test(chars[j]!)) j++;
    if (chars[j] === "}" || chars[j] === "]") chars[i] = " ";
  }
  return chars.join("");
}

function jsonLines(text: string): JsonValue[] | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const out: JsonValue[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as JsonValue);
      continue;
    } catch {
      /* a JSONC record is still a line */
    }
    try {
      out.push(JSON.parse(stripJsonc(line)) as JsonValue);
    } catch {
      return null;
    }
  }
  return out;
}

function errorAt(err: Error, text: string): JsonParseError {
  const raw = err.message || "Invalid JSON";
  let line = 1;
  let column = 1;
  const both = /line (\d+) column (\d+)/i.exec(raw);
  const position = /position (\d+)/i.exec(raw);
  const at = position
    ? Math.max(0, Math.min(Number(position[1]), text.length))
    : /unexpected end/i.test(raw)
      ? text.length
      : -1;
  if (both) {
    line = Number(both[1]);
    column = Number(both[2]);
  } else if (at >= 0) {
    const before = text.slice(0, at);
    line = before.split("\n").length;
    column = at - before.lastIndexOf("\n");
  }
  const lines = text.split("\n");
  const excerpt = lines[line - 1] === undefined ? [] : [lines[line - 1]!];
  const message = raw.replace(/\s+(?:in JSON )?at position \d+.*$/i, "").replace(/\s+in JSON$/i, "");
  return { message, line, column, excerpt };
}
