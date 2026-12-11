import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { parseChartSpace } from "../../src/core/pptx-chart";
import { parsePptx, type ChartEl, type PlaceholderEl } from "../../src/core/pptx";

const NS_C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
const NS_A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const NS_P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const wrapChart = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS_C} ${NS_A} ${NS_R}>${inner}</c:chartSpace>`;

const defaultPalette = ["#2563EB", "#DC2626", "#16A34A", "#CA8A04", "#9333EA", "#0891B2"];

function makePptxWithChart(chartXml: string | null, chartTarget = "../charts/chart1.xml"): Uint8Array {
  const rels = (items: [string, string, string][]) =>
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
      .map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`)
      .join("")}</Relationships>`;

  const slide1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="2" name="Chart 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="914400" y="914400"/><a:ext cx="5486400" cy="3657600"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
        <c:chart ${NS_C} r:id="rIdChart"/>
      </a:graphicData></a:graphic>
    </p:graphicFrame>
  </p:spTree></p:cSld></p:sld>`;

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(rels([["rId1", "officeDocument", "ppt/presentation.xml"]])),
    "ppt/presentation.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(rels([["rId1", "slide", "slides/slide1.xml"]])),
    "ppt/slides/slide1.xml": strToU8(slide1),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(
      chartXml ? rels([["rIdChart", "chart", chartTarget]]) : rels([]),
    ),
  };
  if (chartXml) {
    files["ppt/charts/chart1.xml"] = strToU8(chartXml);
  }
  return zipSync(files, { level: 6 });
}

const relsXml = (items: [string, string, string][]) =>
  `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

const chartFrame = (rid: string) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${NS_C} r:id="${rid}"/></a:graphicData></a:graphic></p:graphicFrame>`;

function makeMultiSlidePptx(
  slides: { frames: string[]; chartTargets: [string, string][] }[],
  chartFiles: Record<string, string>,
): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`),
    "_rels/.rels": strToU8(relsXml([["rId1", "officeDocument", "ppt/presentation.xml"]])),
    "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`),
    "ppt/_rels/presentation.xml.rels": strToU8(relsXml(slides.map((_, i) => [`rId${i + 1}`, "slide", `slides/slide${i + 1}.xml`] as [string, string, string]))),
  };
  slides.forEach((s, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${s.frames.map(chartFrame).join("")}</p:spTree></p:cSld></p:sld>`);
    files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = strToU8(relsXml(s.chartTargets.map(([rid, target]) => [rid, "chart", target] as [string, string, string])));
  });
  for (const [name, xml] of Object.entries(chartFiles)) files[`ppt/charts/${name}`] = strToU8(xml);
  return zipSync(files, { level: 6 });
}

const tinyChart = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:ptCount val="2"/></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);

describe("parseChartSpace", () => {
  it("parses a clustered column chart with series, categories, axis titles, legend, data labels, and colors", () => {
    const xml = wrapChart(`
      <c:chart>
        <c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>Quarterly Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title>
        <c:plotArea>
          <c:barChart>
            <c:barDir val="col"/>
            <c:grouping val="clustered"/>
            <c:ser>
              <c:idx val="0"/><c:order val="0"/>
              <c:tx><c:strRef><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>2025</c:v></c:pt></c:strCache></c:strRef></c:tx>
              <c:spPr><a:solidFill><a:srgbClr val="1D4ED8"/></a:solidFill></c:spPr>
              <c:cat><c:strRef><c:strCache><c:ptCount val="3"/><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt><c:pt idx="2"><c:v>Q3</c:v></c:pt></c:strCache></c:strRef></c:cat>
              <c:val><c:numRef><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>25</c:v></c:pt><c:pt idx="2"><c:v>18</c:v></c:pt></c:numCache></c:numRef></c:val>
            </c:ser>
            <c:ser>
              <c:idx val="1"/><c:order val="1"/>
              <c:tx><c:v>2026</c:v></c:tx>
              <c:cat><c:strRef><c:strCache><c:ptCount val="3"/><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt><c:pt idx="2"><c:v>Q3</c:v></c:pt></c:strCache></c:strRef></c:cat>
              <c:val><c:numRef><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>14</c:v></c:pt><c:pt idx="1"><c:v>30</c:v></c:pt><c:pt idx="2"><c:v>22</c:v></c:pt></c:numCache></c:numRef></c:val>
            </c:ser>
            <c:dLbls><c:showVal val="1"/></c:dLbls>
          </c:barChart>
          <c:catAx><c:axId val="1"/><c:axPos val="b"/><c:title><c:tx><c:rich><a:p><a:r><a:t>Quarter</a:t></a:r></a:p></c:rich></c:tx></c:title></c:catAx>
          <c:valAx><c:axId val="2"/><c:axPos val="l"/><c:title><c:tx><c:rich><a:p><a:r><a:t>USD (M)</a:t></a:r></a:p></c:rich></c:tx></c:title></c:valAx>
        </c:plotArea>
        <c:legend><c:legendPos val="b"/></c:legend>
      </c:chart>
    `);

    const model = parseChartSpace(xml, { palette: defaultPalette });
    expect(model).toBeDefined();
    expect(model!.kind).toBe("column");
    expect(model!.grouping).toBe("clustered");
    expect(model!.title).toBe("Quarterly Revenue");
    expect(model!.categories).toEqual(["Q1", "Q2", "Q3"]);
    expect(model!.series).toHaveLength(2);
    expect(model!.series[0]!.name).toBe("2025");
    expect(model!.series[0]!.color).toBe("#1D4ED8");
    expect(model!.series[0]!.values).toEqual([10, 25, 18]);
    expect(model!.series[1]!.name).toBe("2026");
    expect(model!.series[1]!.color).toBe("#DC2626"); // second palette color fallback
    expect(model!.series[1]!.values).toEqual([14, 30, 22]);
    expect(model!.catAxis?.title).toBe("Quarter");
    expect(model!.valAxis?.title).toBe("USD (M)");
    expect(model!.legendPos).toBe("b");
    expect(model!.dataLabels?.showVal).toBe(true);
  });

  it("parses horizontal stacked bar chart and strCache numeric fallback", () => {
    const xml = wrapChart(`
      <c:chart>
        <c:plotArea>
          <c:barChart>
            <c:barDir val="bar"/>
            <c:grouping val="stacked"/>
            <c:ser>
              <c:idx val="0"/><c:order val="0"/>
              <c:tx><c:v>East</c:v></c:tx>
              <c:cat><c:numRef><c:numCache><c:pt idx="0"><c:v>2024</c:v></c:pt><c:pt idx="1"><c:v>2025</c:v></c:pt></c:numCache></c:numRef></c:cat>
              <c:val><c:strRef><c:strCache><c:pt idx="0"><c:v>40</c:v></c:pt><c:pt idx="1"><c:v>60</c:v></c:pt></c:strCache></c:strRef></c:val>
            </c:ser>
          </c:barChart>
        </c:plotArea>
      </c:chart>
    `);

    const model = parseChartSpace(xml, { palette: defaultPalette });
    expect(model?.kind).toBe("bar");
    expect(model?.grouping).toBe("stacked");
    expect(model?.categories).toEqual(["2024", "2025"]);
    expect(model?.series[0]?.values).toEqual([40, 60]);
  });

  it("parses line, area, pie, doughnut, and scatter charts", () => {
    const lineXml = wrapChart(`<c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/><c:ser><c:idx val="0"/><c:tx><c:v>Users</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Jan</c:v></c:pt><c:pt idx="1"><c:v>Feb</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>100</c:v></c:pt><c:pt idx="1"><c:v>150</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart>`);
    expect(parseChartSpace(lineXml, { palette: defaultPalette })?.kind).toBe("line");

    const areaXml = wrapChart(`<c:chart><c:plotArea><c:areaChart><c:grouping val="stacked"/><c:ser><c:idx val="0"/><c:tx><c:v>Load</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="1"><c:v>9</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:areaChart></c:plotArea></c:chart>`);
    const area = parseChartSpace(areaXml, { palette: defaultPalette });
    expect(area?.kind).toBe("area");
    expect(area?.grouping).toBe("stacked");

    const pieXml = wrapChart(`<c:chart><c:plotArea><c:pieChart><c:ser><c:idx val="0"/><c:tx><c:v>Share</c:v></c:tx><c:dPt><c:idx val="1"/><c:spPr><a:solidFill><a:srgbClr val="F97316"/></a:solidFill></c:spPr></c:dPt><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Desktop</c:v></c:pt><c:pt idx="1"><c:v>Mobile</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>70</c:v></c:pt><c:pt idx="1"><c:v>30</c:v></c:pt></c:numCache></c:numRef></c:val><c:dLbls><c:showPercent val="1"/></c:dLbls></c:ser></c:pieChart></c:plotArea></c:chart>`);
    const pie = parseChartSpace(pieXml, { palette: defaultPalette });
    expect(pie?.kind).toBe("pie");
    expect(pie?.series[0]?.sliceColors?.[1]).toBe("#F97316");
    expect(pie?.dataLabels?.showPercent).toBe(true);

    const doughnutXml = wrapChart(`<c:chart><c:plotArea><c:doughnutChart><c:holeSize val="60"/><c:ser><c:idx val="0"/><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>100</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:doughnutChart></c:plotArea></c:chart>`);
    const doughnut = parseChartSpace(doughnutXml, { palette: defaultPalette });
    expect(doughnut?.kind).toBe("doughnut");
    expect(doughnut?.holeSizePct).toBe(60);

    const scatterXml = wrapChart(`<c:chart><c:plotArea><c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:idx val="0"/><c:tx><c:v>Points</c:v></c:tx><c:xVal><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3.5</c:v></c:pt></c:numCache></c:numRef></c:xVal><c:yVal><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>25</c:v></c:pt></c:numLit></c:yVal></c:ser></c:scatterChart></c:plotArea></c:chart>`);
    const scatter = parseChartSpace(scatterXml, { palette: defaultPalette });
    expect(scatter?.kind).toBe("scatter");
    expect(scatter?.series[0]?.xValues).toEqual([1, 3.5]);
    expect(scatter?.series[0]?.values).toEqual([10, 25]);
  });

  it("returns undefined for unsupported chart types such as radar or surface", () => {
    const radarXml = wrapChart(`<c:chart><c:plotArea><c:radarChart><c:ser><c:idx val="0"/><c:val><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser></c:radarChart></c:plotArea></c:chart>`);
    expect(parseChartSpace(radarXml, { palette: defaultPalette })).toBeUndefined();
  });
});

describe("parsePptx chart integration", () => {
  it("parses linked chart part into a ChartEl", () => {
    const chartXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:tx><c:v>Sales</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>42</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const pres = parsePptx(makePptxWithChart(chartXml));
    const el = pres.slides[0]!.elements.find((e): e is ChartEl => e.type === "chart");
    expect(el).toBeDefined();
    expect(el!.chart.kind).toBe("column");
    expect(el!.chart.series[0]?.values).toEqual([42]);
  });

  it("keeps labelled Chart placeholder when chart part is unsupported or missing", () => {
    const unsupported = wrapChart(`<c:chart><c:plotArea><c:stockChart/></c:plotArea></c:chart>`);
    const pres1 = parsePptx(makePptxWithChart(unsupported));
    expect(pres1.slides[0]!.elements.find((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart")).toBeDefined();

    const pres2 = parsePptx(makePptxWithChart(null));
    expect(pres2.slides[0]!.elements.find((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart")).toBeDefined();
  });

  it("caps/ignores extreme ptCount=1e9 with idx=999999999, absent ptCount, and negative/NaN idx", () => {
    const hugePtAndIdxXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:ptCount val="1000000000"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="999999999"><c:v>99</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const t0 = performance.now();
    const chart1 = parseChartSpace(hugePtAndIdxXml, { palette: defaultPalette });
    expect(performance.now() - t0).toBeLessThan(500);
    expect(chart1).toBeDefined();
    expect(chart1!.series[0]!.values.length).toBeLessThanOrEqual(10_000);
    expect(chart1!.series[0]!.values[0]).toBe(10);

    const noPtCountXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="2"><c:v>15</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const chart2 = parseChartSpace(noPtCountXml, { palette: defaultPalette });
    expect(chart2?.series[0]?.values).toEqual([5, 0, 15]);

    const badIdxXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:pt idx="-1"><c:v>99</c:v></c:pt><c:pt idx="abc"><c:v>88</c:v></c:pt><c:pt idx="0"><c:v>7</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const chart3 = parseChartSpace(badIdxXml, { palette: defaultPalette });
    expect(chart3?.series[0]?.values).toEqual([7]);
  });

  it("slices 5,000 series to 100 before sorting so it parses quickly", () => {
    const serXml = Array.from({ length: 5_000 }, (_, i) => {
      const order = i === 4999 ? 0 : i + 1;
      return `<c:ser><c:idx val="${i}"/><c:order val="${order}"/><c:val><c:numLit><c:pt idx="0"><c:v>${i}</c:v></c:pt></c:numLit></c:val></c:ser>`;
    }).join("");
    const xml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/>${serXml}</c:barChart></c:plotArea></c:chart>`);
    const t0 = performance.now();
    const chart = parseChartSpace(xml, { palette: defaultPalette });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(chart?.series.length).toBe(100);
    // Series 4999 had order=0, so if sliced to 100 BEFORE sorting, it was dropped.
    expect(chart?.series[0]?.values[0]).not.toBe(4999);
  });

  it("caps parsed chart frames per slide at 20 and shows placeholders beyond that", () => {
    const chartXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const frames = Array.from({ length: 200 }, (_, i) => `
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="${i + 2}" name="Chart ${i + 1}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${NS_C} r:id="rIdChart"/></a:graphicData></a:graphic>
      </p:graphicFrame>`).join("");
    const slide1 = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${NS_A} ${NS_R} ${NS_P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${frames}</p:spTree></p:cSld></p:sld>`;
    const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>`;
    const bytes = zipSync({
      "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>`),
      "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
      "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><p:presentation ${NS_A} ${NS_R} ${NS_P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`),
      "ppt/slides/slide1.xml": strToU8(slide1),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(relsXml),
      "ppt/charts/chart1.xml": strToU8(chartXml),
    });
    const pres = parsePptx(bytes);
    const charts = pres.slides[0]!.elements.filter((e) => e.type === "chart");
    const placeholders = pres.slides[0]!.elements.filter((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart");
    expect(charts.length).toBe(20);
    expect(placeholders.length).toBe(180);
  });

  it("handles column-plus-line combo charts by either keeping labelled placeholder or preserving line series", () => {
    const comboXml = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart><c:lineChart><c:ser><c:idx val="1"/><c:val><c:numLit><c:pt idx="0"><c:v>20</c:v></c:pt></c:numLit></c:val></c:ser></c:lineChart></c:plotArea></c:chart>`);
    const pres = parsePptx(makePptxWithChart(comboXml));
    const placeholder = pres.slides[0]!.elements.find((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart");
    expect(placeholder).toBeDefined();
  });

  it("parses one heavy chart part once when 20 frames on each of 50 slides reference it", () => {
    const heavy = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:ptCount val="1000"/></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart>`);
    const bytes = makeMultiSlidePptx(
      Array.from({ length: 50 }, () => ({
        frames: Array.from({ length: 20 }, () => "rIdChart"),
        chartTargets: [["rIdChart", "../charts/chart1.xml"]],
      })),
      { "chart1.xml": heavy },
    );
    const pres = parsePptx(bytes);
    const charts = pres.slides.flatMap((s) => s.elements.filter((e): e is ChartEl => e.type === "chart"));
    expect(charts).toHaveLength(1000);
    expect(charts[0]!.chart.series[0]!.values).toHaveLength(1000);
    for (const c of charts) expect(c.chart).toBe(charts[0]!.chart);
  });

  it("caps deck-wide parsed charts at 200 and shows placeholders beyond it", () => {
    const slides = Array.from({ length: 25 }, (_, i) => ({
      frames: Array.from({ length: 10 }, (_, j) => `rId${j}`),
      chartTargets: Array.from({ length: 10 }, (_, j) => [`rId${j}`, `../charts/chart${i * 10 + j + 1}.xml`] as [string, string]),
    }));
    const chartFiles = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`chart${i + 1}.xml`, tinyChart]));
    const pres = parsePptx(makeMultiSlidePptx(slides, chartFiles));
    const charts = pres.slides.flatMap((s) => s.elements.filter((e) => e.type === "chart"));
    const placeholders = pres.slides.flatMap((s) => s.elements.filter((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart"));
    expect(charts).toHaveLength(200);
    expect(placeholders).toHaveLength(50);
  });

  it("caps deck-wide cached chart points at 2 million and shows placeholders beyond it", () => {
    const millionPointSeries = Array.from({ length: 100 }, (_, i) =>
      `<c:ser><c:idx val="${i}"/><c:val><c:numRef><c:numCache><c:ptCount val="10000"/></c:numCache></c:numRef></c:val></c:ser>`,
    ).join("");
    const million = wrapChart(`<c:chart><c:plotArea><c:barChart><c:barDir val="col"/>${millionPointSeries}</c:barChart></c:plotArea></c:chart>`);
    const bytes = makeMultiSlidePptx(
      [{ frames: ["rId0", "rId1", "rId2"], chartTargets: [["rId0", "../charts/chart1.xml"], ["rId1", "../charts/chart2.xml"], ["rId2", "../charts/chart3.xml"]] }],
      { "chart1.xml": million, "chart2.xml": million, "chart3.xml": million },
    );
    const pres = parsePptx(bytes);
    const charts = pres.slides[0]!.elements.filter((e) => e.type === "chart");
    const placeholders = pres.slides[0]!.elements.filter((e): e is PlaceholderEl => e.type === "placeholder" && e.label === "Chart");
    expect(charts).toHaveLength(2);
    expect(placeholders).toHaveLength(1);
  });
});
