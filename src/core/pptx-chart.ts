import { attr, descendants, kid, kids, numAttr, parseXml } from "./xml";

export type ChartKind = "column" | "bar" | "line" | "pie" | "doughnut" | "area" | "scatter";
export type ChartGrouping = "clustered" | "stacked" | "percentStacked";

export interface ChartDataLabels {
  showVal?: boolean;
  showCatName?: boolean;
  showSerName?: boolean;
  showPercent?: boolean;
}

export interface ChartSeries {
  name?: string;
  color: string;
  sliceColors?: Record<number, string>;
  values: number[];
  xValues?: number[];
  dataLabels?: ChartDataLabels;
  showMarker?: boolean;
  kind?: ChartKind;
}

export interface ChartAxis {
  title?: string;
  min?: number;
  max?: number;
  position?: "b" | "l" | "r" | "t";
  deleted?: boolean;
}

export interface ChartModel {
  kind: ChartKind;
  grouping: ChartGrouping;
  title?: string;
  categories: string[];
  series: ChartSeries[];
  legendPos?: "b" | "t" | "l" | "r" | "tr";
  catAxis?: ChartAxis;
  valAxis?: ChartAxis;
  dataLabels?: ChartDataLabels;
  holeSizePct?: number;
  scatterStyle?: string;
}

export interface ChartParseOptions {
  palette: string[];
  resolveColor?: (spPr: Element | undefined) => string | undefined;
}

const DEFAULT_PALETTE = ["#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"];

const UNSUPPORTED_CHARTS = new Set([
  "radarChart",
  "stockChart",
  "surfaceChart",
  "surface3DChart",
  "bubbleChart",
  "ofPieChart",
  "bar3DChart",
  "pie3DChart",
  "line3DChart",
  "area3DChart",
]);

const SUPPORTED_CHARTS = new Set([
  "barChart",
  "lineChart",
  "pieChart",
  "doughnutChart",
  "areaChart",
  "scatterChart",
]);

function boolAttr(el: Element | undefined, defaultWhenPresent = true): boolean | undefined {
  if (!el) return undefined;
  const v = attr(el, "val");
  if (v === undefined) return defaultWhenPresent;
  return v !== "0" && v !== "false";
}

function readRichOrCachedText(el: Element | undefined): string | undefined {
  if (!el) return undefined;
  const tx = kid(el, "tx") ?? el;
  const rich = kid(tx, "rich");
  if (rich) {
    const paras = kids(rich, "p")
      .map((p) => descendants(p, "t").map((t) => t.textContent ?? "").join(""))
      .filter((s) => s.length > 0);
    const joined = paras.join("\n").trim();
    return joined || undefined;
  }
  const cache = kid(kid(tx, "strRef"), "strCache") ?? kid(tx, "strLit");
  if (cache) {
    const pts = kids(cache, "pt")
      .map((pt) => kid(pt, "v")?.textContent ?? "")
      .filter((s) => s.length > 0);
    const joined = pts.join(" ").trim();
    return joined || undefined;
  }
  const v = kid(tx, "v")?.textContent?.trim();
  return v || undefined;
}

const MAX_POINTS_PER_SERIES = 10_000;
const MAX_SERIES_PER_CHART = 100;

function readPointsFromCache(cache: Element | undefined): string[] {
  if (!cache) return [];
  const rawPtCount = numAttr(kid(cache, "ptCount"), "val");
  const ptCount = rawPtCount !== undefined && Number.isFinite(rawPtCount) && rawPtCount >= 0
    ? Math.min(Math.floor(rawPtCount), MAX_POINTS_PER_SERIES)
    : undefined;
  const sparse = new Map<number, string>();
  let seq = 0;
  let maxIdx = -1;
  for (const pt of kids(cache, "pt")) {
    const idx = numAttr(pt, "idx") ?? seq;
    seq++;
    if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_POINTS_PER_SERIES) continue;
    if (ptCount !== undefined && idx >= ptCount) continue;
    sparse.set(idx, kid(pt, "v")?.textContent ?? "");
    if (idx > maxIdx) maxIdx = idx;
  }
  const len = ptCount !== undefined ? ptCount : maxIdx + 1;
  if (len <= 0) return [];
  const out = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    out[i] = sparse.get(i) ?? "";
  }
  return out;
}

function readStringValues(container: Element | undefined): string[] {
  if (!container) return [];
  const strCache = kid(kid(container, "strRef"), "strCache") ?? kid(container, "strLit");
  if (strCache) return readPointsFromCache(strCache);
  const numCache = kid(kid(container, "numRef"), "numCache") ?? kid(container, "numLit");
  if (numCache) return readPointsFromCache(numCache);
  const multi = kid(kid(container, "multiLvlStrRef"), "multiLvlStrCache");
  if (multi) {
    const lvls = kids(multi, "lvl").map((lvl) => readPointsFromCache(lvl));
    if (!lvls.length) return [];
    const count = Math.max(...lvls.map((l) => l.length));
    const merged: string[] = [];
    for (let i = 0; i < count; i++) {
      merged.push(
        lvls
          .map((l) => l[i] ?? "")
          .filter(Boolean)
          .join(" / "),
      );
    }
    return merged;
  }
  return [];
}

function readNumericValues(container: Element | undefined): number[] {
  if (!container) return [];
  const numCache = kid(kid(container, "numRef"), "numCache") ?? kid(container, "numLit");
  const strCache = kid(kid(container, "strRef"), "strCache") ?? kid(container, "strLit");
  const raw = readPointsFromCache(numCache ?? strCache);
  return raw.map((s) => {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  });
}

function readDataLabels(el: Element | undefined): ChartDataLabels | undefined {
  if (!el) return undefined;
  if (boolAttr(kid(el, "delete"), false)) return undefined;
  const dl: ChartDataLabels = {
    showVal: boolAttr(kid(el, "showVal")),
    showCatName: boolAttr(kid(el, "showCatName")),
    showSerName: boolAttr(kid(el, "showSerName")),
    showPercent: boolAttr(kid(el, "showPercent")),
  };
  if (dl.showVal || dl.showCatName || dl.showSerName || dl.showPercent) return dl;
  return undefined;
}

function fallbackSrgb(spPr: Element | undefined): string | undefined {
  if (!spPr) return undefined;
  const fill = kid(spPr, "solidFill") ?? kid(kid(spPr, "ln"), "solidFill");
  const val = attr(kid(fill, "srgbClr"), "val");
  return val ? `#${val.toUpperCase()}` : undefined;
}

function normalizeGrouping(raw: string | undefined): ChartGrouping {
  if (raw === "stacked") return "stacked";
  if (raw === "percentStacked") return "percentStacked";
  return "clustered";
}

function readAxis(axEl: Element | undefined): ChartAxis | undefined {
  if (!axEl) return undefined;
  const deleted = boolAttr(kid(axEl, "delete"), false) ?? false;
  const pos = attr(kid(axEl, "axPos"), "val");
  const position = pos === "b" || pos === "l" || pos === "r" || pos === "t" ? pos : undefined;
  const scaling = kid(axEl, "scaling");
  const min = numAttr(kid(scaling, "min"), "val");
  const max = numAttr(kid(scaling, "max"), "val");
  const title = readRichOrCachedText(kid(axEl, "title"));
  return { title, min, max, position, deleted };
}

function chartKindOf(chartEl: Element): ChartKind {
  switch (chartEl.localName) {
    case "barChart":
      return attr(kid(chartEl, "barDir"), "val") === "bar" ? "bar" : "column";
    case "lineChart":
      return "line";
    case "pieChart":
      return "pie";
    case "doughnutChart":
      return "doughnut";
    case "areaChart":
      return "area";
    case "scatterChart":
      return "scatter";
    default:
      return "column";
  }
}

/** Parse an OOXML `c:chartSpace` XML string into a `ChartModel`, or `undefined` when unsupported/empty. */
export function parseChartSpace(xml: string, opts: ChartParseOptions): ChartModel | undefined {
  const doc = parseXml(xml);
  const chart = kid(doc.documentElement, "chart") ?? descendants(doc, "chart")[0];
  if (!chart) return undefined;
  const plotArea = kid(chart, "plotArea");
  if (!plotArea) return undefined;

  const plotChildren = Array.from(plotArea.children);
  if (plotChildren.some((c) => UNSUPPORTED_CHARTS.has(c.localName))) return undefined;

  const chartEls = plotChildren.filter((c) => SUPPORTED_CHARTS.has(c.localName));
  if (chartEls.length !== 1) return undefined;

  const palette = opts.palette.length ? opts.palette : DEFAULT_PALETTE;
  const resolveColor = (spPr: Element | undefined) => opts.resolveColor?.(spPr) ?? fallbackSrgb(spPr);

  const primary = chartEls[0]!;
  const kind = chartKindOf(primary);
  const grouping = normalizeGrouping(attr(kid(primary, "grouping"), "val"));
  const holeSizePct = kind === "doughnut" ? numAttr(kid(primary, "holeSize"), "val") ?? 50 : undefined;
  const scatterStyle = kind === "scatter" ? attr(kid(primary, "scatterStyle"), "val") ?? "marker" : undefined;
  const chartDataLabels = readDataLabels(kid(primary, "dLbls"));

  const series: ChartSeries[] = [];
  let categories: string[] = [];
  let colorCursor = 0;

  for (const el of chartEls) {
    const elKind = chartKindOf(el);
    const elLabels = readDataLabels(kid(el, "dLbls")) ?? chartDataLabels;
    const rawSeries = kids(el, "ser")
      .sort((a, b) => (numAttr(kid(a, "order"), "val") ?? 0) - (numAttr(kid(b, "order"), "val") ?? 0))
      .slice(0, MAX_SERIES_PER_CHART);

    for (const ser of rawSeries) {
      const idx = colorCursor++;
      const name = readRichOrCachedText(kid(ser, "tx"));
      const color = resolveColor(kid(ser, "spPr")) ?? palette[idx % palette.length]!;
      const sliceColors: Record<number, string> = {};
      for (const dPt of kids(ser, "dPt")) {
        const ptIdx = numAttr(kid(dPt, "idx"), "val");
        const ptColor = resolveColor(kid(dPt, "spPr"));
        if (ptIdx !== undefined && ptColor) sliceColors[ptIdx] = ptColor;
      }

      const cats = readStringValues(kid(ser, "cat"));
      if (cats.length > categories.length) categories = cats;

      const xValues = elKind === "scatter" ? readNumericValues(kid(ser, "xVal")) : undefined;
      const values = elKind === "scatter" ? readNumericValues(kid(ser, "yVal")) : readNumericValues(kid(ser, "val"));
      if (!values.length) continue;

      const markerSym = attr(kid(kid(ser, "marker"), "symbol"), "val");
      const showMarker = elKind === "line" ? markerSym !== "none" && markerSym !== undefined : undefined;

      series.push({
        name,
        color,
        sliceColors: Object.keys(sliceColors).length ? sliceColors : undefined,
        values,
        xValues,
        dataLabels: readDataLabels(kid(ser, "dLbls")) ?? elLabels,
        showMarker,
        kind: chartEls.length > 1 ? elKind : undefined,
      });
    }
  }

  if (!series.length) return undefined;

  if (!categories.length && kind !== "scatter") {
    const maxLen = Math.max(...series.map((s) => s.values.length));
    categories = Array.from({ length: maxLen }, (_, i) => String(i + 1));
  }

  const autoTitleDeleted = boolAttr(kid(chart, "autoTitleDeleted"), false);
  const title = autoTitleDeleted ? undefined : readRichOrCachedText(kid(chart, "title"));

  const legend = kid(chart, "legend");
  const rawLegendPos = legend ? attr(kid(legend, "legendPos"), "val") ?? "r" : undefined;
  const legendPos =
    rawLegendPos === "b" || rawLegendPos === "t" || rawLegendPos === "l" || rawLegendPos === "r" || rawLegendPos === "tr"
      ? rawLegendPos
      : legend
        ? "r"
        : undefined;

  let catAxis: ChartAxis | undefined;
  let valAxis: ChartAxis | undefined;
  if (kind === "scatter") {
    const valAxes = kids(plotArea, "valAx").map(readAxis).filter((a): a is ChartAxis => !!a);
    catAxis = valAxes.find((a) => a.position === "b" || a.position === "t") ?? valAxes[0];
    valAxis = valAxes.find((a) => a !== catAxis && (a.position === "l" || a.position === "r")) ?? valAxes[1];
  } else if (kind !== "pie" && kind !== "doughnut") {
    catAxis = readAxis(kid(plotArea, "catAx") ?? kid(plotArea, "dateAx"));
    valAxis = readAxis(kid(plotArea, "valAx"));
  }

  return {
    kind,
    grouping,
    title,
    categories,
    series,
    legendPos,
    catAxis,
    valAxis,
    dataLabels: chartDataLabels ?? (series.length === 1 ? series[0]?.dataLabels : undefined),
    holeSizePct,
    scatterStyle,
  };
}
