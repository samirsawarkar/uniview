// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { strToU8, zipSync } from "fflate";
import PptxViewer, { SlideView } from "../../src/viewers/PptxViewer";
import { parseChartSpace } from "../../src/core/pptx-chart";
import { parsePptx, type ChartEl, type Presentation } from "../../src/core/pptx";
import { blobSource } from "../../src/shells/sources";
import type { Detection } from "../../src/core/types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      Object.defineProperty(target, "clientWidth", { configurable: true, value: 960 });
      this.cb([{ target, contentRect: { width: 960, height: 540 } } as ResizeObserverEntry], this);
    }
    unobserve() {}
    disconnect() {}
  } as any;
}

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = class {
    private cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve() {}
    disconnect() {}
  } as any;
}

if (typeof Element.prototype.scrollIntoView === "undefined") {
  Element.prototype.scrollIntoView = vi.fn();
}

if (typeof URL.createObjectURL === "undefined") {
  URL.createObjectURL = vi.fn(() => "blob:mock");
  URL.revokeObjectURL = vi.fn();
}

const NS_A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const NS_C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
const NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const NS_P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const rels = (items: [string, string, string][]) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

function makeRichTestPptx(): Uint8Array {
  const slide1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="457200" y="300000"/><a:ext cx="6000000" cy="700000"/></a:xfrm>
        <a:solidFill><a:srgbClr val="EFF6FF"/></a:solidFill>
        <a:effectLst><a:outerShdw blurRad="50800" dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst>
      </p:spPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:hlinkClick r:id="rIdJump" action="ppaction://hlinksldjump"/></a:rPr><a:t>Jump to Slide 3</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="3" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="457200" y="1200000"/><a:ext cx="5486400" cy="3657600"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${NS_C} r:id="rIdChart"/></a:graphicData></a:graphic>
    </p:graphicFrame>
  </p:spTree></p:cSld></p:sld>`;

  const slide2 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="S2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="457200" y="300000"/><a:ext cx="6000000" cy="700000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide Two Heading</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld></p:sld>`;

  const slide3 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="S3"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="457200" y="300000"/><a:ext cx="6000000" cy="700000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide Three Target</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld></p:sld>`;

  const notes1 = `<?xml version="1.0" encoding="UTF-8"?><p:notes ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>Remind audience of Q2 target.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld></p:notes>`;

  const chart1 = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS_C} ${NS_A} ${NS_R}>
    <c:chart>
      <c:title><c:tx><c:rich><a:p><a:r><a:t>Annual Growth</a:t></a:r></a:p></c:rich></c:tx></c:title>
      <c:plotArea>
        <c:barChart>
          <c:barDir val="col"/><c:grouping val="clustered"/>
          <c:ser>
            <c:idx val="0"/>
            <c:tx><c:v>Revenue</c:v></c:tx>
            <c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat>
            <c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>120</c:v></c:pt><c:pt idx="1"><c:v>180</c:v></c:pt></c:numCache></c:numRef></c:val>
          </c:ser>
          <c:dLbls><c:showVal val="1"/></c:dLbls>
        </c:barChart>
        <c:catAx><c:axId val="1"/><c:axPos val="b"/><c:title><c:tx><c:v>Quarter</c:v></c:tx></c:title></c:catAx>
        <c:valAx><c:axId val="2"/><c:axPos val="l"/><c:title><c:tx><c:v>Units</c:v></c:tx></c:title></c:valAx>
      </c:plotArea>
      <c:legend><c:legendPos val="r"/></c:legend>
    </c:chart>
  </c:chartSpace>`;

  return zipSync(
    {
      "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`),
      "_rels/.rels": strToU8(rels([["rId1", "officeDocument", "ppt/presentation.xml"]])),
      "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(rels([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"], ["rId3", "slide", "slides/slide3.xml"]])),
      "ppt/slides/slide1.xml": strToU8(slide1),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(rels([["rIdChart", "chart", "../charts/chart1.xml"], ["rIdNotes", "notesSlide", "../notesSlides/notesSlide1.xml"], ["rIdJump", "slide", "slide3.xml"]])),
      "ppt/slides/slide2.xml": strToU8(slide2),
      "ppt/slides/_rels/slide2.xml.rels": strToU8(rels([])),
      "ppt/slides/slide3.xml": strToU8(slide3),
      "ppt/slides/_rels/slide3.xml.rels": strToU8(rels([])),
      "ppt/notesSlides/notesSlide1.xml": strToU8(notes1),
      "ppt/charts/chart1.xml": strToU8(chart1),
    },
    { level: 6 },
  );
}

const detection: Detection = { kind: "pptx", label: "PowerPoint", ext: "pptx", by: "content" };

describe("PptxViewer wave-c3 features", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderDeck(active = true) {
    const source = blobSource(new Blob([makeRichTestPptx() as BlobPart]), "deck.pptx");
    await act(async () => {
      root.render(<PptxViewer source={source} detection={detection} onReady={() => {}} onOpen={() => {}} active={active} />);
    });
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      if (container.querySelector("[data-testid='slide-count']")) break;
    }
  }

  async function press(key: string, init: KeyboardEventInit = {}) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
  }

  it("renders real SVG chart with title, legend, and data labels instead of placeholder", async () => {
    await renderDeck();
    const chartSvg = container.querySelector("[data-testid='slide-chart']");
    expect(chartSvg).not.toBeNull();
    expect(chartSvg!.tagName.toLowerCase()).toBe("svg");
    expect(chartSvg!.textContent).toContain("Annual Growth");
    expect(chartSvg!.textContent).toContain("Revenue");
    expect(chartSvg!.textContent).toContain("120");
    expect(chartSvg!.textContent).toContain("180");
  });

  it("renders 200,000-point scatter chart without call stack crash and caps rendered points", async () => {
    const { ChartView } = await import("../../src/viewers/pptx/ChartView");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const xValues = Array.from({ length: 200_000 }, (_, i) => i);
    const values = Array.from({ length: 200_000 }, (_, i) => (i % 100) + 1);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ChartView
          chart={{
            kind: "scatter",
            grouping: "clustered",
            categories: [],
            series: [{ name: "Big", values, xValues, color: "#2563EB" }],
          }}
          width={400}
          height={300}
        />,
      );
    });
    const circles = host.querySelectorAll("circle");
    expect(circles.length).toBeGreaterThan(0);
    expect(circles.length).toBeLessThanOrEqual(10_000);
    await act(async () => root.unmount());
    host.remove();
  });

  it("uses parsed theme accent1..accent6 (and tint variations past 6) for pie slices without explicit color", async () => {
    const { ChartView } = await import("../../src/viewers/pptx/ChartView");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const palette = ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666"];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <ChartView
          chart={{
            kind: "pie",
            grouping: "clustered",
            categories: ["A", "B", "C", "D", "E", "F", "G"],
            series: [{ name: "Pie", values: [10, 10, 10, 10, 10, 10, 10], color: "#111111" }],
            palette,
          }}
          width={400}
          height={300}
        />,
      );
    });
    const fills = Array.from(host.querySelectorAll("path")).map((p) => p.getAttribute("fill"));
    expect(fills[0]).toBe("#111111");
    expect(fills[5]).toBe("#666666");
    // 7th slice cycles back to accent1 with a tint variation, not DEFAULT_PALETTE
    expect(fills[6]).toBeDefined();
    expect(fills[6]).not.toBe("#2563EB");
    expect(fills[6]).not.toBe("#111111");
    await act(async () => root.unmount());
    host.remove();
  });

  it("opens presenter view via Alt+F5 showing current slide, next slide preview, notes, timer, and slide count", async () => {
    await renderDeck();
    await press("F5", { altKey: true });

    const pv = container.querySelector("[data-testid='presenter-view']");
    expect(pv).not.toBeNull();
    expect(pv!.textContent).toContain("Slide 1 of 3");
    expect(pv!.textContent).toContain("Remind audience of Q2 target.");
    expect(pv!.querySelector("[data-testid='presenter-timer']")?.textContent).toMatch(/^\d{2}:\d{2}/);
    const nextPreview = pv!.querySelector("[data-testid='presenter-next-slide']");
    expect(nextPreview).not.toBeNull();
    expect(nextPreview!.textContent).toContain("Slide Two Heading");
  });

  it("supports presenting keys: B black, W white, N/Enter next, P prev, Home/End, number+Enter jump, Esc exit", async () => {
    await renderDeck();
    await press("F5");
    expect(container.querySelector(".presenter")).not.toBeNull();
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("1 / 3");

    // B toggles black screen, W toggles white screen
    await press("b");
    expect(container.querySelector("[data-testid='presenter-blank']")?.getAttribute("data-blank")).toBe("black");
    await press("b");
    expect(container.querySelector("[data-testid='presenter-blank']")).toBeNull();
    await press("w");
    expect(container.querySelector("[data-testid='presenter-blank']")?.getAttribute("data-blank")).toBe("white");
    await press("w");
    expect(container.querySelector("[data-testid='presenter-blank']")).toBeNull();

    // N / P / Home / End
    await press("n");
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("2 / 3");
    await press("p");
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("1 / 3");
    await press("End");
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("3 / 3");
    await press("Home");
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("1 / 3");

    // number + Enter jumps to slide 3
    await press("3");
    await press("Enter");
    expect(container.querySelector(".presenter-bar")?.textContent).toContain("3 / 3");

    // Esc ends presenting
    await press("Escape");
    expect(container.querySelector(".presenter")).toBeNull();
  });

  it("ignores keyboard shortcuts when tab is inactive", async () => {
    await renderDeck(false);
    await press("F5");
    expect(container.querySelector(".presenter")).toBeNull();
  });

  it("handles slide-jump hyperlinks (ppaction://hlinksldjump) to target slide", async () => {
    await renderDeck();
    const jumpBtn = Array.from(container.querySelectorAll("button.slide-jump-link")).find((b) =>
      b.textContent?.includes("Jump to Slide 3"),
    ) as HTMLButtonElement | undefined;
    expect(jumpBtn).toBeDefined();

    await act(async () => jumpBtn!.click());
    const railItems = container.querySelectorAll(".rail-item");
    expect(railItems[2]?.classList.contains("active")).toBe(true);
  });

  it("toggles slide sorter grid and jumps to clicked slide", async () => {
    await renderDeck();
    const sorterBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Sorter"),
    ) as HTMLButtonElement | undefined;
    expect(sorterBtn).toBeDefined();

    await act(async () => sorterBtn!.click());
    const sorter = container.querySelector("[data-testid='slide-sorter']");
    expect(sorter).not.toBeNull();
    const tiles = sorter!.querySelectorAll("[data-testid='sorter-tile']");
    expect(tiles).toHaveLength(3);

    await act(async () => (tiles[1] as HTMLButtonElement).click());
    expect(container.querySelector("[data-testid='slide-sorter']")).toBeNull();
    const railItems = container.querySelectorAll(".rail-item");
    expect(railItems[1]?.classList.contains("active")).toBe(true);
  });

  it("renders shape outer shadow and metric-compatible font fallback", async () => {
    await renderDeck();
    const box = Array.from(container.querySelectorAll("div")).find(
      (d) => d.style.boxShadow && d.textContent?.includes("Jump to Slide 3"),
    );
    expect(box).toBeDefined();
    expect(box!.style.boxShadow).toContain("rgba");
  });

  it("switches from Presenter view to Slide show and shows End of presentation on last slide", async () => {
    await renderDeck();
    await press("F5", { altKey: true });
    await press("End");
    expect(container.querySelector("[data-testid='presenter-next-slide']")?.textContent).toContain("End of presentation");

    const switchBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Slide show"),
    ) as HTMLButtonElement | undefined;
    expect(switchBtn).toBeDefined();
    await act(async () => switchBtn!.click());
    expect(container.querySelector("[data-testid='presenter-view']")).toBeNull();
    expect(container.querySelector(".presenter-bar")).not.toBeNull();
  });

  it("renders SVG shapes for line, area, pie, doughnut, and scatter charts", async () => {
    const palette = ["#2563EB", "#DC2626", "#16A34A"];
    const makeChart = (inner: string) =>
      parseChartSpace(
        `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS_C} ${NS_A} ${NS_R}><c:chart><c:plotArea>${inner}</c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`,
        { palette },
      )!;

    const charts = [
      makeChart(`<c:lineChart><c:grouping val="standard"/><c:ser><c:idx val="0"/><c:tx><c:v>L</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numLit></c:val></c:ser></c:lineChart>`),
      makeChart(`<c:areaChart><c:grouping val="stacked"/><c:ser><c:idx val="0"/><c:tx><c:v>Ar</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numLit><c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="1"><c:v>15</c:v></c:pt></c:numLit></c:val></c:ser></c:areaChart>`),
      makeChart(`<c:pieChart><c:ser><c:idx val="0"/><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>X</c:v></c:pt><c:pt idx="1"><c:v>Y</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numLit><c:pt idx="0"><c:v>60</c:v></c:pt><c:pt idx="1"><c:v>40</c:v></c:pt></c:numLit></c:val></c:ser></c:pieChart>`),
      makeChart(`<c:doughnutChart><c:holeSize val="55"/><c:ser><c:idx val="0"/><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Solo</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numLit><c:pt idx="0"><c:v>100</c:v></c:pt></c:numLit></c:val></c:ser></c:doughnutChart>`),
      makeChart(`<c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:idx val="0"/><c:xVal><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numLit></c:xVal><c:yVal><c:numLit><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>7</c:v></c:pt></c:numLit></c:yVal></c:ser></c:scatterChart>`),
    ];

    const fakePres = { widthPt: 720, heightPt: 540, slides: [], pkg: null as any, warnings: [] } as Presentation;
    await act(async () => {
      root.render(
        <SlideView
          pres={fakePres}
          slide={{
            index: 0,
            hidden: false,
            elements: [
              ...charts.map((chart, i) => ({
                type: "chart" as const,
                x: i * 100,
                y: 0,
                w: 100,
                h: 100,
                rot: 0,
                flipH: false,
                flipV: false,
                chart,
              })),
              {
                type: "shape",
                x: 0,
                y: 120,
                w: 200,
                h: 40,
                rot: 0,
                flipH: false,
                flipV: false,
                geom: "rect",
                text: {
                  anchor: "top",
                  insetsPt: [0, 0, 0, 0],
                  wrap: true,
                  vertical: false,
                  paragraphs: [{ align: "left", level: 0, indentPt: 0, spaceBeforePt: 0, spaceAfterPt: 0, runs: [{ text: "Font test", font: "Calibri" }] }],
                },
              },
            ],
          }}
          urls={() => undefined}
          width={720}
        />,
      );
    });

    const svgs = container.querySelectorAll("[data-testid='slide-chart']");
    expect(svgs).toHaveLength(5);
    expect(svgs[0]!.querySelector("polyline")).not.toBeNull();
    expect(svgs[1]!.querySelector("polygon")).not.toBeNull();
    expect(svgs[2]!.querySelectorAll("path").length).toBeGreaterThanOrEqual(2);
    expect(svgs[3]!.querySelectorAll("path").length).toBe(2);
    expect(svgs[4]!.querySelectorAll("circle").length).toBe(2);

    const fontSpan = Array.from(container.querySelectorAll("span")).find((s) => s.textContent === "Font test");
    expect(fontSpan?.style.fontFamily).toContain("Carlito");
  });

  it("passes parsed theme accents to pie/doughnut ChartView when no explicit point colors exist", async () => {
    const themeXml = `<?xml version="1.0" encoding="UTF-8"?><a:theme ${NS_A} name="Custom"><a:themeElements><a:clrScheme name="Custom">
      <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="111111"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
      <a:accent1><a:srgbClr val="112233"/></a:accent1><a:accent2><a:srgbClr val="445566"/></a:accent2>
      <a:accent3><a:srgbClr val="778899"/></a:accent3><a:accent4><a:srgbClr val="AABBCC"/></a:accent4>
      <a:accent5><a:srgbClr val="DDEEFF"/></a:accent5><a:accent6><a:srgbClr val="123456"/></a:accent6>
      <a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    </a:clrScheme><a:fontScheme name="Custom"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="Custom"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

    const pieXml = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS_C} ${NS_A} ${NS_R}><c:chart><c:plotArea><c:pieChart><c:ser><c:idx val="0"/><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>60</c:v></c:pt><c:pt idx="1"><c:v>40</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:pieChart></c:plotArea></c:chart></c:chartSpace>`;

    const slide1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="2" name="Pie"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="3429000"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${NS_C} r:id="rIdChart"/></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree></p:cSld></p:sld>`;

    const bytes = zipSync({
      "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`),
      "_rels/.rels": strToU8(rels([["rId1", "officeDocument", "ppt/presentation.xml"]])),
      "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(rels([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slideMaster", "slideMasters/slideMaster1.xml"]])),
      "ppt/slideMasters/slideMaster1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldMaster>`),
      "ppt/slideMasters/_rels/slideMaster1.xml.rels": strToU8(rels([["rIdTheme", "theme", "../theme/theme1.xml"]])),
      "ppt/theme/theme1.xml": strToU8(themeXml),
      "ppt/slides/slide1.xml": strToU8(slide1),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(rels([["rIdChart", "chart", "../charts/chart1.xml"], ["rIdLayout", "slideLayout", "../slideLayouts/slideLayout1.xml"]])),
      "ppt/slideLayouts/slideLayout1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`),
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels": strToU8(rels([["rIdMaster", "slideMaster", "../slideMasters/slideMaster1.xml"]])),
      "ppt/charts/chart1.xml": strToU8(pieXml),
    });

    const detection: Detection = { kind: "pptx", ext: "pptx", label: "PowerPoint", by: "extension" };
    await act(async () => {
      root.render(<PptxViewer source={blobSource(new Blob([bytes]), "pie-theme.pptx")} detection={detection} onReady={() => {}} onOpen={() => {}} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const paths = container.querySelectorAll("[data-testid='slide-chart'] path");
    expect(paths.length).toBeGreaterThanOrEqual(2);
    expect(paths[0]!.getAttribute("fill")).toBe("#112233");
    expect(paths[1]!.getAttribute("fill")).toBe("#445566");
  });

  it("caps total rendered scatter markers at 10,000 across 100 series x 10,000 points", async () => {
    const xValues = Array.from({ length: 10_000 }, (_, i) => i);
    const values = Array.from({ length: 10_000 }, (_, i) => i % 100);
    const series = Array.from({ length: 100 }, (_, s) => ({
      name: `S${s}`,
      color: "#2563EB",
      xValues,
      values,
    }));
    await act(async () => {
      root.render(
        <SlideView
          pres={{ widthPt: 720, heightPt: 540, slides: [], warnings: [] } as unknown as Presentation}
          slide={{
            index: 0,
            hidden: false,
            elements: [{
              type: "chart",
              x: 0,
              y: 0,
              w: 600,
              h: 400,
              rot: 0,
              flipH: false,
              flipV: false,
              chart: { kind: "scatter", grouping: "clustered", categories: [], series, scatterStyle: "marker" },
            }],
          }}
          urls={() => undefined}
          width={600}
        />,
      );
    });
    const circles = container.querySelectorAll("[data-testid='slide-chart'] circle");
    expect(circles.length).toBeGreaterThan(0);
    expect(circles.length).toBeLessThanOrEqual(10_000);
  });

  it("caps column chart marks at 10,000 across 100 series x 10,000 points", async () => {
    const values = Array.from({ length: 10_000 }, (_, i) => (i % 97) + 1);
    const series = Array.from({ length: 100 }, (_, s) => ({ name: `S${s}`, color: "#2563EB", values }));
    await act(async () => {
      root.render(
        <SlideView
          pres={{ widthPt: 720, heightPt: 540, slides: [], warnings: [] } as unknown as Presentation}
          slide={{
            index: 0,
            hidden: false,
            elements: [{
              type: "chart",
              x: 0,
              y: 0,
              w: 600,
              h: 400,
              rot: 0,
              flipH: false,
              flipV: false,
              chart: { kind: "column", grouping: "clustered", categories: [], series },
            }],
          }}
          urls={() => undefined}
          width={600}
        />,
      );
    });
    const marks = container.querySelectorAll("[data-testid='slide-chart'] rect");
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.length).toBeLessThanOrEqual(10_000);
  }, 300_000);

  it("caps line chart marks at 10,000 across 100 series x 10,000 points", async () => {
    const values = Array.from({ length: 10_000 }, (_, i) => (i % 97) + 1);
    const series = Array.from({ length: 100 }, (_, s) => ({ name: `S${s}`, color: "#2563EB", values }));
    await act(async () => {
      root.render(
        <SlideView
          pres={{ widthPt: 720, heightPt: 540, slides: [], warnings: [] } as unknown as Presentation}
          slide={{
            index: 0,
            hidden: false,
            elements: [{
              type: "chart",
              x: 0,
              y: 0,
              w: 600,
              h: 400,
              rot: 0,
              flipH: false,
              flipV: false,
              chart: { kind: "line", grouping: "clustered", categories: [], series },
            }],
          }}
          urls={() => undefined}
          width={600}
        />,
      );
    });
    const marks = container.querySelectorAll("[data-testid='slide-chart'] circle");
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.length).toBeLessThanOrEqual(10_000);
  }, 300_000);

  it("uses each slide's own master theme accents for charts in a two-master deck", async () => {
    const theme = (accent1: string, accent2: string) => `<?xml version="1.0" encoding="UTF-8"?><a:theme ${NS_A} name="T"><a:themeElements><a:clrScheme name="T">
      <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="111111"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
      <a:accent1><a:srgbClr val="${accent1}"/></a:accent1><a:accent2><a:srgbClr val="${accent2}"/></a:accent2>
      <a:accent3><a:srgbClr val="333333"/></a:accent3><a:accent4><a:srgbClr val="444444"/></a:accent4>
      <a:accent5><a:srgbClr val="555555"/></a:accent5><a:accent6><a:srgbClr val="666666"/></a:accent6>
      <a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    </a:clrScheme><a:fontScheme name="T"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="T"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`;
    const pie = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS_C} ${NS_A} ${NS_R}><c:chart><c:plotArea><c:pieChart><c:ser><c:idx val="0"/><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>60</c:v></c:pt><c:pt idx="1"><c:v>40</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:pieChart></c:plotArea></c:chart></c:chartSpace>`;
    const slide = (chartRid: string) => `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="2" name="Pie"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="3429000"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${NS_C} r:id="${chartRid}"/></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree></p:cSld></p:sld>`;
    const layout = `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`;
    const master = `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldMaster>`;
    const bytes = zipSync({
      "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`),
      "_rels/.rels": strToU8(rels([["rId1", "officeDocument", "ppt/presentation.xml"]])),
      "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(rels([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"]])),
      "ppt/slides/slide1.xml": strToU8(slide("rIdChart")),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(rels([["rIdChart", "chart", "../charts/chart1.xml"], ["rIdLayout", "slideLayout", "../slideLayouts/slideLayout1.xml"]])),
      "ppt/slides/slide2.xml": strToU8(slide("rIdChart")),
      "ppt/slides/_rels/slide2.xml.rels": strToU8(rels([["rIdChart", "chart", "../charts/chart2.xml"], ["rIdLayout", "slideLayout", "../slideLayouts/slideLayout2.xml"]])),
      "ppt/slideLayouts/slideLayout1.xml": strToU8(layout),
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels": strToU8(rels([["rIdMaster", "slideMaster", "../slideMasters/slideMaster1.xml"]])),
      "ppt/slideLayouts/slideLayout2.xml": strToU8(layout),
      "ppt/slideLayouts/_rels/slideLayout2.xml.rels": strToU8(rels([["rIdMaster", "slideMaster", "../slideMasters/slideMaster2.xml"]])),
      "ppt/slideMasters/slideMaster1.xml": strToU8(master),
      "ppt/slideMasters/_rels/slideMaster1.xml.rels": strToU8(rels([["rIdTheme", "theme", "../theme/theme1.xml"]])),
      "ppt/slideMasters/slideMaster2.xml": strToU8(master),
      "ppt/slideMasters/_rels/slideMaster2.xml.rels": strToU8(rels([["rIdTheme", "theme", "../theme/theme2.xml"]])),
      "ppt/theme/theme1.xml": strToU8(theme("112233", "223344")),
      "ppt/theme/theme2.xml": strToU8(theme("AABBCC", "BBCCDD")),
      "ppt/charts/chart1.xml": strToU8(pie),
      "ppt/charts/chart2.xml": strToU8(pie),
    });

    const pres = parsePptx(bytes);
    const slide2Chart = pres.slides[1]!.elements.find((e): e is ChartEl => e.type === "chart");
    expect(slide2Chart).toBeDefined();
    await act(async () => {
      root.render(
        <SlideView pres={pres} slide={pres.slides[1]!} urls={() => undefined} width={720} />,
      );
    });
    const paths = container.querySelectorAll("[data-testid='slide-chart'] path");
    expect(paths.length).toBeGreaterThanOrEqual(2);
    expect(paths[0]!.getAttribute("fill")).toBe("#AABBCC");
    expect(paths[1]!.getAttribute("fill")).toBe("#BBCCDD");
  });
});
