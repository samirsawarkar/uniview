import type { CSSProperties } from "react";
import type { ChartDataLabels, ChartModel } from "../../core/pptx-chart";

const DEFAULT_PALETTE = ["#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"];
const MAX_MARKS = 10_000;

function seriesBudgets(series: { values: number[] }[], max: number): number[] {
  const total = series.reduce((sum, s) => sum + s.values.length, 0);
  if (total <= max) return series.map((s) => s.values.length);
  return series.map((s) => Math.max(1, Math.floor((s.values.length / total) * max)));
}

function sliceColor(i: number, palette: string[]): string {
  const base = palette[i % palette.length]!;
  const cycle = Math.floor(i / palette.length);
  if (cycle === 0 || !/^#[0-9a-fA-F]{6}$/.test(base)) return base;
  const factor = Math.min(0.75, cycle * 0.25);
  const mix = cycle % 2 === 1 ? 255 : 0;
  const r = Math.round(parseInt(base.slice(1, 3), 16) * (1 - factor) + mix * factor);
  const g = Math.round(parseInt(base.slice(3, 5), 16) * (1 - factor) + mix * factor);
  const b = Math.round(parseInt(base.slice(5, 7), 16) * (1 - factor) + mix * factor);
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function formatNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e6) return `${Math.round((n / 1e6) * 10) / 10}M`;
  if (abs >= 1e3) return `${Math.round((n / 1e3) * 10) / 10}K`;
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

function niceScale(rawMin: number, rawMax: number, count = 5): { min: number; max: number; ticks: number[] } {
  let lo = Number.isFinite(rawMin) ? rawMin : 0;
  let hi = Number.isFinite(rawMax) ? rawMax : 1;
  if (lo === hi) {
    lo = lo > 0 ? 0 : lo - 1;
    hi = hi < 0 ? 0 : hi + 1;
  }
  const range = hi - lo;
  const rough = range / Math.max(2, count - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * mag;
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = min; v <= max + step * 0.001; v += step) {
    ticks.push(Math.round(v * 1e6) / 1e6);
  }
  return { min, max, ticks };
}

function formatLabel(
  val: number,
  pct: number | undefined,
  cat: string | undefined,
  ser: string | undefined,
  dl: ChartDataLabels | undefined,
): string | undefined {
  if (!dl) return undefined;
  const parts: string[] = [];
  if (dl.showSerName && ser) parts.push(ser);
  if (dl.showCatName && cat) parts.push(cat);
  if (dl.showVal) parts.push(formatNum(val));
  if (dl.showPercent && pct !== undefined) parts.push(`${Math.round(pct)}%`);
  return parts.length ? parts.join(" ") : undefined;
}

function slicePath(cx: number, cy: number, rOut: number, rIn: number, startRad: number, endRad: number): string {
  const large = endRad - startRad > Math.PI ? 1 : 0;
  const x1 = r2(cx + rOut * Math.cos(startRad));
  const y1 = r2(cy + rOut * Math.sin(startRad));
  const x2 = r2(cx + rOut * Math.cos(endRad));
  const y2 = r2(cy + rOut * Math.sin(endRad));
  if (rIn <= 0.1) {
    return `M ${r2(cx)} ${r2(cy)} L ${x1} ${y1} A ${r2(rOut)} ${r2(rOut)} 0 ${large} 1 ${x2} ${y2} Z`;
  }
  const ix2 = r2(cx + rIn * Math.cos(endRad));
  const iy2 = r2(cy + rIn * Math.sin(endRad));
  const ix1 = r2(cx + rIn * Math.cos(startRad));
  const iy1 = r2(cy + rIn * Math.sin(startRad));
  return `M ${x1} ${y1} A ${r2(rOut)} ${r2(rOut)} 0 ${large} 1 ${x2} ${y2} L ${ix2} ${iy2} A ${r2(rIn)} ${r2(rIn)} 0 ${large} 0 ${ix1} ${iy1} Z`;
}

export function ChartView({
  chart,
  width,
  height,
  style,
}: {
  chart: ChartModel;
  width: number;
  height: number;
  style?: CSSProperties;
}) {
  const activePalette = chart.palette?.length ? chart.palette : DEFAULT_PALETTE;
  const w = Math.max(width, 40);
  const h = Math.max(height, 40);
  const pad = 8;
  const titleH = chart.title ? 20 : 0;
  const isPie = chart.kind === "pie" || chart.kind === "doughnut";
  const isHorizBar = chart.kind === "bar";

  const legendItems = isPie
    ? chart.categories.map((c, i) => ({
        label: c || `Slice ${i + 1}`,
        color: chart.series[0]?.sliceColors?.[i] ?? sliceColor(i, activePalette),
      }))
    : chart.series.map((s, i) => ({
        label: s.name || `Series ${i + 1}`,
        color: s.color || activePalette[i % activePalette.length]!,
      }));

  const hasLegend = !!chart.legendPos && legendItems.length > 0;
  const legPos = chart.legendPos ?? "r";
  const legTopH = hasLegend && (legPos === "t" || legPos === "tr") ? 18 : 0;
  const legBotH = hasLegend && legPos === "b" ? 18 : 0;
  const legLeftW = hasLegend && legPos === "l" ? Math.min(82, w * 0.28) : 0;
  const legRightW = hasLegend && legPos === "r" ? Math.min(82, w * 0.28) : 0;

  const hasCatTitle = !isPie && !!chart.catAxis?.title && !chart.catAxis.deleted;
  const hasValTitle = !isPie && !!chart.valAxis?.title && !chart.valAxis.deleted;
  const axisLeft = isPie ? 4 : (isHorizBar ? 54 : 36) + (isHorizBar ? (hasCatTitle ? 14 : 0) : hasValTitle ? 14 : 0);
  const axisBottom = isPie ? 4 : 22 + (isHorizBar ? (hasValTitle ? 14 : 0) : hasCatTitle ? 14 : 0);
  const axisRight = isPie ? 4 : 10;
  const axisTop = 6;

  const plotX = pad + legLeftW + axisLeft;
  const plotY = pad + titleH + legTopH + axisTop;
  const plotW = Math.max(20, w - plotX - pad - legRightW - axisRight);
  const plotH = Math.max(20, h - plotY - pad - legBotH - axisBottom);

  const renderLegend = () => {
    if (!hasLegend) return null;
    if (legPos === "l" || legPos === "r") {
      const lx = legPos === "l" ? pad : w - legRightW - pad + 4;
      const ly = plotY;
      return (
        <g className="uv-chart-legend" transform={`translate(${r2(lx)}, ${r2(ly)})`}>
          {legendItems.slice(0, 12).map((item, i) => (
            <g key={i} transform={`translate(0, ${i * 13})`}>
              <rect x={0} y={2} width={8} height={8} rx={1.5} fill={item.color} />
              <text x={11} y={9} fontSize={8.5} fill="#374151">
                {item.label.slice(0, 12)}
              </text>
            </g>
          ))}
        </g>
      );
    }
    const ly = legPos === "b" ? h - pad - 10 : pad + titleH + 6;
    const itemW = Math.min(90, (w - pad * 2) / Math.max(1, legendItems.length));
    const startX = Math.max(pad, (w - itemW * legendItems.length) / 2);
    return (
      <g className="uv-chart-legend">
        {legendItems.slice(0, 10).map((item, i) => {
          const ix = startX + i * itemW;
          return (
            <g key={i} transform={`translate(${r2(ix)}, ${r2(ly)})`}>
              <rect x={0} y={-7} width={8} height={8} rx={1.5} fill={item.color} />
              <text x={11} y={0} fontSize={8.5} fill="#374151">
                {item.label.slice(0, 12)}
              </text>
            </g>
          );
        })}
      </g>
    );
  };

  const renderPie = () => {
    const ser = chart.series[0];
    if (!ser) return null;
    const vals = ser.values.map((v) => Math.max(0, v));
    const total = vals.reduce((a, b) => a + b, 0);
    const cx = plotX + plotW / 2;
    const cy = plotY + plotH / 2;
    const rOut = Math.max(12, Math.min(plotW, plotH) * 0.43);
    const rIn = chart.kind === "doughnut" ? rOut * ((chart.holeSizePct ?? 50) / 100) : 0;
    if (total <= 0) {
      return (
        <text x={r2(cx)} y={r2(cy)} textAnchor="middle" fontSize={10} fill="#6B7280">
          No data
        </text>
      );
    }
    let angle = -Math.PI / 2;
    const dl = ser.dataLabels ?? chart.dataLabels;
    return (
      <g>
        {vals.map((val, i) => {
          if (val <= 0) return null;
          const sweep = (val / total) * Math.PI * 2;
          const mid = angle + sweep / 2;
          const color = ser.sliceColors?.[i] ?? sliceColor(i, activePalette);
          const end = angle + sweep;
          const isFull = sweep >= Math.PI * 2 - 0.0001;
          const el = isFull ? (
            rIn > 0.1 ? (
              <g key={i}>
                <path d={slicePath(cx, cy, rOut, rIn, angle, angle + Math.PI)} fill={color} stroke="#fff" strokeWidth={1} />
                <path d={slicePath(cx, cy, rOut, rIn, angle + Math.PI, end)} fill={color} stroke="#fff" strokeWidth={1} />
              </g>
            ) : (
              <circle key={i} cx={r2(cx)} cy={r2(cy)} r={r2(rOut)} fill={color} />
            )
          ) : (
            <path key={i} d={slicePath(cx, cy, rOut, rIn, angle, end)} fill={color} stroke="#fff" strokeWidth={1} />
          );
          angle = end;
          const label = formatLabel(val, (val / total) * 100, chart.categories[i], ser.name, dl);
          const lr = rIn > 0.1 ? (rOut + rIn) / 2 : rOut * 0.65;
          return (
            <g key={i}>
              {el}
              {label ? (
                <text
                  x={r2(cx + lr * Math.cos(mid))}
                  y={r2(cy + lr * Math.sin(mid) + 3)}
                  textAnchor="middle"
                  fontSize={8.5}
                  fontWeight={600}
                  fill="#fff"
                >
                  {label}
                </text>
              ) : null}
            </g>
          );
        })}
      </g>
    );
  };

  const renderScatter = () => {
    let xMin = 0;
    let xMax = 1;
    let yMin = 0;
    let yMax = 1;
    for (const s of chart.series) {
      for (let i = 0; i < s.values.length; i++) {
        const x = s.xValues?.[i] ?? i + 1;
        const y = s.values[i]!;
        if (x < xMin) xMin = x;
        if (x > xMax) xMax = x;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
      }
    }
    const xScale = niceScale(chart.catAxis?.min ?? xMin, chart.catAxis?.max ?? xMax);
    const yScale = niceScale(chart.valAxis?.min ?? yMin, chart.valAxis?.max ?? yMax);
    const xToPx = (x: number) => plotX + ((x - xScale.min) / (xScale.max - xScale.min || 1)) * plotW;
    const yToPx = (y: number) => plotY + plotH - ((y - yScale.min) / (yScale.max - yScale.min || 1)) * plotH;
    const showLine = (chart.scatterStyle ?? "").includes("line") || (chart.scatterStyle ?? "").includes("smooth");
    const budgets = seriesBudgets(chart.series, MAX_MARKS);

    return (
      <g>
        {yScale.ticks.map((t, i) => {
          const y = r2(yToPx(t));
          return (
            <g key={i}>
              <line x1={r2(plotX)} y1={y} x2={r2(plotX + plotW)} y2={y} stroke="rgba(0,0,0,0.1)" strokeWidth={0.75} />
              {!chart.valAxis?.deleted ? (
                <text x={r2(plotX - 4)} y={r2(y + 3)} textAnchor="end" fontSize={8.5} fill="#4B5563">
                  {formatNum(t)}
                </text>
              ) : null}
            </g>
          );
        })}
        {xScale.ticks.map((t, i) => {
          const x = r2(xToPx(t));
          return (
            <g key={i}>
              <line x1={x} y1={r2(plotY)} x2={x} y2={r2(plotY + plotH)} stroke="rgba(0,0,0,0.06)" strokeWidth={0.75} />
              {!chart.catAxis?.deleted ? (
                <text x={x} y={r2(plotY + plotH + 11)} textAnchor="middle" fontSize={8.5} fill="#4B5563">
                  {formatNum(t)}
                </text>
              ) : null}
            </g>
          );
        })}
        <line x1={r2(plotX)} y1={r2(plotY)} x2={r2(plotX)} y2={r2(plotY + plotH)} stroke="#9CA3AF" strokeWidth={1} />
        <line x1={r2(plotX)} y1={r2(plotY + plotH)} x2={r2(plotX + plotW)} y2={r2(plotY + plotH)} stroke="#9CA3AF" strokeWidth={1} />
        {chart.series.map((s, si) => {
          const budget = budgets[si]!;
          const count = Math.min(s.values.length, budget);
          const step = s.values.length > budget ? s.values.length / budget : 1;
          const pts: { x: number; y: number; rawY: number }[] = new Array(count);
          for (let k = 0; k < count; k++) {
            const idx = Math.floor(k * step);
            const y = s.values[idx]!;
            pts[k] = {
              x: xToPx(s.xValues?.[idx] ?? idx + 1),
              y: yToPx(y),
              rawY: y,
            };
          }
          const dl = s.dataLabels ?? chart.dataLabels;
          return (
            <g key={si}>
              {showLine && pts.length > 1 ? (
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeWidth={1.75}
                  points={pts.map((p) => `${r2(p.x)},${r2(p.y)}`).join(" ")}
                />
              ) : null}
              {pts.map((p, pi) => {
                const label = formatLabel(p.rawY, undefined, undefined, s.name, dl);
                return (
                  <g key={pi}>
                    <circle cx={r2(p.x)} cy={r2(p.y)} r={3} fill={s.color} stroke="#fff" strokeWidth={0.75} />
                    {label ? (
                      <text x={r2(p.x)} y={r2(p.y - 5)} textAnchor="middle" fontSize={8} fill="#1F2937">
                        {label}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </g>
          );
        })}
      </g>
    );
  };

  const renderCartesian = () => {
    const catCount = Math.max(1, chart.categories.length, ...chart.series.map((s) => s.values.length));
    const isPercent = chart.grouping === "percentStacked";
    const isStacked = chart.grouping === "stacked" || isPercent;

    let dataMin = 0;
    let dataMax = 0;
    const totals: number[] = [];
    for (let ci = 0; ci < catCount; ci++) {
      let pos = 0;
      let neg = 0;
      for (const s of chart.series) {
        const v = s.values[ci] ?? 0;
        if (isStacked) {
          if (v >= 0) pos += v;
          else neg += v;
        } else {
          dataMax = Math.max(dataMax, v);
          dataMin = Math.min(dataMin, v);
        }
      }
      totals[ci] = pos + Math.abs(neg);
      if (isStacked) {
        dataMax = Math.max(dataMax, pos);
        dataMin = Math.min(dataMin, neg);
      }
    }
    if (isPercent) {
      dataMin = 0;
      dataMax = 100;
    }

    const vScale = niceScale(chart.valAxis?.min ?? dataMin, chart.valAxis?.max ?? dataMax);
    const span = vScale.max - vScale.min || 1;
    const valToFrac = (v: number) => (v - vScale.min) / span;
    const zeroFrac = Math.min(1, Math.max(0, valToFrac(0)));

    const stepPx = (isHorizBar ? plotH : plotW) / catCount;
    const labelStride = Math.max(1, Math.ceil(catCount / Math.max(1, Math.floor((isHorizBar ? plotH : plotW) / 28))));

    const axesAndGrid = (
      <>
        {vScale.ticks.map((t, i) => {
          const frac = valToFrac(t);
          if (isHorizBar) {
            const x = r2(plotX + frac * plotW);
            return (
              <g key={i}>
                <line x1={x} y1={r2(plotY)} x2={x} y2={r2(plotY + plotH)} stroke="rgba(0,0,0,0.1)" strokeWidth={0.75} />
                {!chart.valAxis?.deleted ? (
                  <text x={x} y={r2(plotY + plotH + 11)} textAnchor="middle" fontSize={8.5} fill="#4B5563">
                    {isPercent ? `${t}%` : formatNum(t)}
                  </text>
                ) : null}
              </g>
            );
          }
          const y = r2(plotY + plotH - frac * plotH);
          return (
            <g key={i}>
              <line x1={r2(plotX)} y1={y} x2={r2(plotX + plotW)} y2={y} stroke="rgba(0,0,0,0.1)" strokeWidth={0.75} />
              {!chart.valAxis?.deleted ? (
                <text x={r2(plotX - 4)} y={r2(y + 3)} textAnchor="end" fontSize={8.5} fill="#4B5563">
                  {isPercent ? `${t}%` : formatNum(t)}
                </text>
              ) : null}
            </g>
          );
        })}
        {chart.categories.map((cat, ci) => {
          if (ci % labelStride !== 0) return null;
          if (chart.catAxis?.deleted) return null;
          if (isHorizBar) {
            const y = r2(plotY + (ci + 0.5) * stepPx + 3);
            return (
              <text key={ci} x={r2(plotX - 4)} y={y} textAnchor="end" fontSize={8.5} fill="#4B5563">
                {cat.slice(0, 10)}
              </text>
            );
          }
          const x = r2(plotX + (ci + 0.5) * stepPx);
          return (
            <text key={ci} x={x} y={r2(plotY + plotH + 11)} textAnchor="middle" fontSize={8.5} fill="#4B5563">
              {cat.slice(0, 10)}
            </text>
          );
        })}
        <line x1={r2(plotX)} y1={r2(plotY)} x2={r2(plotX)} y2={r2(plotY + plotH)} stroke="#9CA3AF" strokeWidth={1} />
        <line x1={r2(plotX)} y1={r2(plotY + plotH)} x2={r2(plotX + plotW)} y2={r2(plotY + plotH)} stroke="#9CA3AF" strokeWidth={1} />
      </>
    );

    const normVal = (v: number, ci: number) => (isPercent ? (totals[ci] ? (v / totals[ci]!) * 100 : 0) : v);

    const budgets = seriesBudgets(chart.series, MAX_MARKS);

    const seriesEls = (() => {
      const elements: React.ReactNode[] = [];
      if (chart.kind === "column" || chart.kind === "bar") {
        const serCount = chart.series.length;
        const posAcc = new Array<number>(catCount).fill(0);
        const negAcc = new Array<number>(catCount).fill(0);

        chart.series.forEach((s, si) => {
          const dl = s.dataLabels ?? chart.dataLabels;
          const groupPad = stepPx * 0.16;
          const avail = Math.max(2, stepPx - groupPad * 2);
          const barThick = isStacked ? avail : Math.max(1.5, (avail / serCount) * 0.88);
          const gap = isStacked ? 0 : (avail - barThick * serCount) / Math.max(1, serCount - 1);
          const len = Math.min(catCount, s.values.length);
          const count = Math.min(len, budgets[si]!);
          const stride = len > count ? len / count : 1;

          for (let k = 0; k < count; k++) {
            const ci = Math.floor(k * stride);
            const raw = s.values[ci] ?? 0;
            const v = normVal(raw, ci);
            const base = isStacked ? (v >= 0 ? posAcc[ci]! : negAcc[ci]!) : 0;
            if (isStacked) {
              if (v >= 0) posAcc[ci] = base + v;
              else negAcc[ci] = base + v;
            }
            const f0 = valToFrac(base);
            const f1 = valToFrac(base + v);
            const lo = Math.min(f0, f1);
            const hi = Math.max(f0, f1);
            const offset = isStacked ? groupPad : groupPad + si * (barThick + gap);
            const x = isHorizBar ? plotX + lo * plotW : plotX + ci * stepPx + offset;
            const y = isHorizBar ? plotY + ci * stepPx + offset : plotY + plotH - hi * plotH;
            const bw = isHorizBar ? Math.max(0.5, (hi - lo) * plotW) : barThick;
            const bh = isHorizBar ? barThick : Math.max(0.5, (hi - lo) * plotH);
            const fill = s.sliceColors?.[ci] ?? s.color;
            const label = formatLabel(raw, isPercent ? v : undefined, chart.categories[ci], s.name, dl);

            elements.push(
              <g key={`${si}-${ci}`}>
                <rect x={r2(x)} y={r2(y)} width={r2(bw)} height={r2(bh)} fill={fill} rx={0.75} />
                {label ? (
                  <text
                    x={r2(isHorizBar ? x + bw + 3 : x + bw / 2)}
                    y={r2(isHorizBar ? y + bh / 2 + 3 : v >= 0 ? y - 3 : y + bh + 9)}
                    textAnchor={isHorizBar ? "start" : "middle"}
                    fontSize={8}
                    fill="#1F2937"
                  >
                    {label}
                  </text>
                ) : null}
              </g>,
            );
          }
        });
        return elements;
      }

      // Line or area.
      const acc = new Array<number>(catCount).fill(0);
      chart.series.forEach((s, si) => {
        const dl = s.dataLabels ?? chart.dataLabels;
        const budget = budgets[si]!;
        const count = Math.min(s.values.length, budget);
        const stride = count > 0 && s.values.length > count ? s.values.length / count : 1;
        const pts: { x: number; y: number; baseY: number; raw: number; pct: number }[] = [];
        for (let ci = 0; ci < s.values.length; ci++) {
          const raw = s.values[ci] ?? 0;
          const v = normVal(raw, ci);
          const base = isStacked ? acc[ci]! : 0;
          if (isStacked) acc[ci] = base + v;
          if (ci < Math.floor(pts.length * stride)) continue;
          const x = plotX + (ci + 0.5) * stepPx;
          const y = plotY + plotH - valToFrac(base + v) * plotH;
          const baseY = plotY + plotH - (isStacked ? valToFrac(base) : zeroFrac) * plotH;
          pts.push({ x, y, baseY, raw, pct: v });
        }
        if (!pts.length) return;
        if (chart.kind === "area") {
          const topPts = pts.map((p) => `${r2(p.x)},${r2(p.y)}`);
          const botPts = [...pts].reverse().map((p) => `${r2(p.x)},${r2(p.baseY)}`);
          elements.push(
            <polygon
              key={`area-${si}`}
              points={[...topPts, ...botPts].join(" ")}
              fill={s.color}
              fillOpacity={isStacked ? 0.8 : 0.4}
            />,
          );
        }
        elements.push(
          <polyline
            key={`line-${si}`}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            points={pts.map((p) => `${r2(p.x)},${r2(p.y)}`).join(" ")}
          />,
        );
        pts.forEach((p, pi) => {
          const label = formatLabel(p.raw, isPercent ? p.pct : undefined, chart.categories[pi], s.name, dl);
          elements.push(
            <g key={`pt-${si}-${pi}`}>
              {s.showMarker !== false && chart.kind === "line" ? (
                <circle cx={r2(p.x)} cy={r2(p.y)} r={2.5} fill={s.color} stroke="#fff" strokeWidth={0.75} />
              ) : null}
              {label ? (
                <text x={r2(p.x)} y={r2(p.y - 5)} textAnchor="middle" fontSize={8} fill="#1F2937">
                  {label}
                </text>
              ) : null}
            </g>,
          );
        });
      });
      return elements;
    })();

    return (
      <g>
        {axesAndGrid}
        {seriesEls}
      </g>
    );
  };

  const renderAxisTitles = () => {
    if (isPie) return null;
    const xTitle = isHorizBar ? chart.valAxis?.title : chart.catAxis?.title;
    const yTitle = isHorizBar ? chart.catAxis?.title : chart.valAxis?.title;
    const xDeleted = isHorizBar ? chart.valAxis?.deleted : chart.catAxis?.deleted;
    const yDeleted = isHorizBar ? chart.catAxis?.deleted : chart.valAxis?.deleted;
    return (
      <>
        {xTitle && !xDeleted ? (
          <text x={r2(plotX + plotW / 2)} y={r2(plotY + plotH + 24)} textAnchor="middle" fontSize={9} fontWeight={600} fill="#374151">
            {xTitle}
          </text>
        ) : null}
        {yTitle && !yDeleted ? (
          <text
            x={r2(pad + legLeftW + 10)}
            y={r2(plotY + plotH / 2)}
            textAnchor="middle"
            fontSize={9}
            fontWeight={600}
            fill="#374151"
            transform={`rotate(-90 ${r2(pad + legLeftW + 10)} ${r2(plotY + plotH / 2)})`}
          >
            {yTitle}
          </text>
        ) : null}
      </>
    );
  };

  return (
    <svg
      style={{ ...style, overflow: "visible", background: "transparent" }}
      viewBox={`0 0 ${r2(w)} ${r2(h)}`}
      role="img"
      aria-label={chart.title ? `Chart: ${chart.title}` : "Chart"}
      data-testid="slide-chart"
      data-chart-kind={chart.kind}
    >
      {chart.title ? (
        <text x={r2(w / 2)} y={r2(pad + 12)} textAnchor="middle" fontSize={12} fontWeight={700} fill="#111827">
          {chart.title}
        </text>
      ) : null}
      {isPie ? renderPie() : chart.kind === "scatter" ? renderScatter() : renderCartesian()}
      {renderAxisTitles()}
      {renderLegend()}
    </svg>
  );
}
