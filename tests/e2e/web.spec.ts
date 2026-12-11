import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";

const FX = join(process.cwd(), "fixtures", "generated");

async function open(page: Page, ...names: string[]) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await (await chooser).setFiles(names.map((n) => join(FX, n)));
}

const panel = (page: Page) => page.locator(".tab-panel:not([hidden])");

test.beforeEach(async ({ page }) => {
  // Every network request must stay on the app's own origin.
  page.on("request", (req) => {
    const url = req.url();
    if (!/^(http:\/\/localhost:4173|blob:|data:)/.test(url)) throw new Error(`Unexpected network request: ${url}`);
  });
  await page.goto("/");
});

test("home page offers opening files", async ({ page }) => {
  await expect(page.locator(".home-dropzone")).toBeVisible();
  await expect(page.getByTestId("open-button")).toBeVisible();
});

test("PDF renders its pages and finds text", async ({ page }) => {
  await open(page, "report.pdf");
  await expect(panel(page).getByLabel("Current page")).toHaveValue("1");
  await expect(panel(page).getByTestId("pdf-page-total")).toHaveText("/ 1");
  await expect(panel(page).locator(".textLayer")).toContainText("Hello from UniView");
  await panel(page).getByRole("button", { name: "Find", exact: true }).click();
  const find = panel(page).getByRole("textbox", { name: "Find", exact: true });
  await find.fill("uniview");
  await find.press("Enter");
  await expect(panel(page).locator(".uv-find-count")).toHaveText(/^[1-9]\d* of [1-9]\d*$/);
  await expect(panel(page).locator(".pdf-find-hit").first()).toBeVisible();
});

test("Word document renders", async ({ page }) => {
  await open(page, "charter.docx");
  await expect(panel(page).getByTestId("docx-body")).toContainText("UniView opens every file offline.");
});

test("spreadsheet shows cells, UTF-8 CSV keeps accents, sheets switch", async ({ page }) => {
  await open(page, "sales.xlsx");
  await expect(panel(page).getByTestId("sheet-grid")).toContainText("Café");
  await panel(page).getByRole("tab", { name: "Plan" }).click();
  await expect(panel(page).getByTestId("sheet-grid")).toContainText("Samir");
  await open(page, "people.csv");
  await expect(panel(page).getByTestId("sheet-grid")).toContainText("Zürich");
  await expect(panel(page).getByTestId("sheet-grid")).toContainText("Ōsaka");
});

test("50,000-row workbook opens and scrolls", async ({ page }) => {
  await page.evaluate(() => {
    (window as unknown as { __maxLongTask: number }).__maxLongTask = 0;
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const cur = (window as unknown as { __maxLongTask: number }).__maxLongTask;
        if (entry.duration > cur) (window as unknown as { __maxLongTask: number }).__maxLongTask = entry.duration;
      }
    });
    obs.observe({ entryTypes: ["longtask"] });
  });
  await open(page, "big.xlsx");
  const grid = panel(page).getByTestId("sheet-grid");
  await expect(grid).toContainText("row 1");
  const maxTask = await page.evaluate(() => (window as unknown as { __maxLongTask: number }).__maxLongTask);
  expect(maxTask).toBeLessThan(200);
  await grid.evaluate((el) => (el.scrollTop = 24 * 40000));
  await expect(grid).toContainText("row 400");
  expect(await grid.locator(".cell").count()).toBeLessThan(600);
});

test("PowerPoint deck renders slides with inherited layout", async ({ page }) => {
  await open(page, "deck.pptx");
  await expect(panel(page).getByTestId("slide-count")).toHaveText("2 slides");
  const first = panel(page).locator(".pptx-main [data-testid=slide]").first();
  await expect(first).toContainText("Quarterly Review");
  await expect(first).toContainText("Revenue up 12%");
  await expect(first).toContainText("North");
  await panel(page).getByRole("button", { name: "▶ Present" }).click();
  await expect(page.locator(".presenter")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".presenter")).toContainText("Next Steps");
  await page.keyboard.press("Escape");
  await expect(page.locator(".presenter")).toHaveCount(0);
});

test("EPUB renders chapters without running book scripts", async ({ page }) => {
  await open(page, "book.epub");
  const frame = panel(page).frameLocator("[data-testid=epub-frame]");
  await expect(frame.locator("body")).toContainText("It was a bright cold day.");
  const chapterTwo = panel(page).getByRole("button", { name: "Chapter Two" });
  // Phone widths start with the table of contents closed.
  if (!(await chapterTwo.isVisible())) {
    await panel(page).getByRole("button", { name: "Table of contents" }).click();
  }
  await chapterTwo.click();
  await expect(frame.locator("body")).toContainText("The end.");
  const hacked = await panel(page).locator("[data-testid=epub-frame]").evaluate((f: HTMLIFrameElement) => (f.contentWindow as unknown as { hacked?: boolean }).hacked ?? null);
  expect(hacked).toBeNull();
});

test("rail click on a deck of short slides keeps the clicked slide", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) <= 760, "the slide rail is hidden below 760px");
  await open(page, "hard.pptx");
  const main = panel(page).locator(".pptx-main");
  const height = await main.evaluate((el) => el.clientHeight);
  // Slides shorter than half the panel: the scroll a click causes used to re-pick slide 2.
  const short = Math.round(height * 0.36);
  await page.addStyleTag({ content: `.pptx-main .slide, .pptx-main .slide-holder > div { height: ${short}px !important; }` });
  const lastSlide = panel(page).getByRole("button", { name: "Slide 3", exact: true });
  await lastSlide.click();
  await expect.poll(() => main.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(lastSlide).toHaveClass(/active/);
  await panel(page).getByRole("button", { name: "▶ Present" }).click();
  await expect(page.getByText("Conclusion")).toBeVisible();
});

test("rail click with no scroll still releases the pin", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) <= 760, "the slide rail is hidden below 760px");
  // A short panel makes the three-slide deck overflow.
  await page.setViewportSize({ width: 1280, height: 420 });
  await open(page, "hard.pptx");
  const main = panel(page).locator(".pptx-main");
  await expect(main.locator("[data-slide]")).toHaveCount(3);
  // Park the deck where clicking slide 1 lands, so that click scrolls nowhere.
  await main.evaluate((el) => el.querySelector("[data-slide]")?.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await panel(page).getByRole("button", { name: "Slide 1", exact: true }).click();
  await page.waitForTimeout(300);
  // Nothing ever settles the pin, so a later drag would leave the rail stuck.
  await main.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(panel(page).getByRole("button", { name: "Slide 3", exact: true })).toHaveClass(/active/);
});

test("ZIP entries open in new tabs", async ({ page }) => {
  await open(page, "bundle.zip");
  await panel(page).getByRole("row", { name: "data", exact: true }).dblclick();
  await panel(page).getByRole("row", { name: /report\.md/ }).dblclick();
  await expect(page.locator(".tab.active")).toContainText("report.md");
  await expect(panel(page).getByTestId("markdown")).toContainText("Nested report");
});

test("Markdown is sanitized, JSON shows a tree, code is highlighted", async ({ page }) => {
  await open(page, "notes.md");
  await expect(panel(page).getByTestId("markdown")).toContainText("Release notes");
  expect(await panel(page).getByTestId("markdown").innerHTML()).not.toContain("<script");
  await open(page, "data.json");
  const jsonTree = panel(page).getByRole("tree", { name: "JSON tree" });
  await expect(jsonTree).toContainText("formats");
  await expect(jsonTree).toContainText("pdf");
  await open(page, "app.ts");
  await expect(panel(page).locator(".hljs-keyword").first()).toBeVisible();
});

test("images, SVG and audio open", async ({ page }) => {
  await open(page, "pixel.png");
  await expect(panel(page).getByText("320 × 200")).toBeVisible();
  await open(page, "shape.svg");
  await expect(panel(page).locator(".image-viewer img")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked ?? null)).toBeNull();
  await open(page, "tone.wav");
  await expect(panel(page).locator(".ytp-audio-shell")).toBeVisible();
  await expect(panel(page).getByTestId("audio")).toBeAttached();
});

test("broken and unknown files never leave a blank tab", async ({ page }) => {
  await open(page, "broken.pdf");
  await expect(panel(page).getByTestId("error-panel")).toContainText("could not be read");
  await panel(page).getByRole("button", { name: "View as hex" }).click();
  await expect(panel(page).getByTestId("hex")).toContainText("25504446");
  await open(page, "random.bin");
  await expect(panel(page).getByTestId("hex")).toBeVisible();
  await open(page, "minutes.doc");
  await expect(panel(page).getByTestId("legacy-text")).toContainText("Budget approved unanimously");
  await open(page, "empty.txt");
  await expect(panel(page).getByTestId("text-content")).toBeVisible();
});

test("tabs: several files at once, keyboard switching and closing", async ({ page }) => {
  await open(page, "report.pdf", "notes.md", "data.json");
  await expect(page.locator(".tab")).toHaveCount(3);
  await expect(page.locator(".tab.active")).toContainText("data.json");
  await page.keyboard.press("Control+1");
  await expect(page.locator(".tab.active")).toContainText("report.pdf");
  await page.keyboard.press("Control+w");
  await expect(page.locator(".tab")).toHaveCount(2);
  await page.keyboard.press("Control+t");
  await expect(page.locator(".tab.active")).toContainText("New tab");
  await expect(page.getByRole("heading", { name: "Recent" })).toBeVisible();
});

// ---- Regression tests for the Codex review (aes run aes-2c1b389d7adb) ----

test("a truncated ZIP can still be viewed as hex (finding 2)", async ({ page }) => {
  await open(page, "broken.zip");
  await expect(panel(page).getByTestId("error-panel")).toBeVisible();
  await panel(page).getByRole("button", { name: "View as hex" }).click();
  await expect(panel(page).getByTestId("hex")).toContainText("504b0304");
});

test("short UTF-8 text is not mistaken for Windows-1252 (finding 5)", async ({ page }) => {
  await open(page, "unicode.txt");
  await expect(panel(page).getByTestId("text-content")).toContainText("éà – naïve café 日本語");
});

test("TIFF and font files render", async ({ page }) => {
  await open(page, "photo.tif");
  await expect(panel(page).getByText("64 × 48")).toBeVisible();
  await expect(panel(page).locator(".image-viewer canvas")).toBeVisible();
  await open(page, "sans.ttf");
  await expect(panel(page).getByTestId("font-sheet")).toContainText("The quick brown fox");
  const family = await panel(page).locator(".fv-line").first().evaluate((el) => getComputedStyle(el).fontFamily);
  expect(family).toContain("uv-font-");
});

test("closing a tab mid-load leaves no errors and no stray fonts (finding 7)", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page, "big.xlsx");
  await page.keyboard.press("Control+w");
  await open(page, "sans.ttf");
  await page.keyboard.press("Control+w");
  await open(page, "report.pdf");
  await expect(panel(page).locator(".textLayer")).toContainText("Hello from UniView");
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => [...document.fonts].filter((f) => f.family.startsWith("uv-font-")).length)).toBe(0);
});

test("a recently opened image shows in the recent list on the home page", async ({ page }) => {
  await open(page, "pixel.png");
  await expect(panel(page).locator("img").first()).toBeVisible();
  await page.locator(".tab-new").click();
  const recent = page.locator(".recents .recent-tile").filter({ hasText: "pixel.png" });
  await expect(recent).toBeVisible();
  await expect(recent.locator(".recent-name")).toHaveText("pixel.png");
  // Files without a thumbnail also show in the recent list.
  await open(page, "notes.md");
  await page.locator(".tab-new").click();
  await expect(page.locator(".recents .recent-tile").filter({ hasText: "notes.md" })).toBeVisible();
});

test("Ctrl+wheel zooms an image", async ({ page }) => {
  await open(page, "pixel.png");
  const zoomBtn = panel(page).getByRole("button", { name: /%/ });
  await expect(zoomBtn).toBeVisible();
  const initPercent = parseInt(await zoomBtn.innerText(), 10);
  const stage = panel(page).locator(".image-viewer .stage");
  await stage.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect.poll(async () => parseInt(await zoomBtn.innerText(), 10)).toBeGreaterThan(initPercent);
});

test("Ctrl+wheel zooms a PDF", async ({ page }) => {
  await open(page, "report.pdf");
  const zoomBtn = panel(page).getByTestId("pdf-zoom-label");
  await expect(zoomBtn).toBeVisible();
  const initPercent = parseInt(await zoomBtn.innerText(), 10);
  const pages = panel(page).locator(".pdf-pages");
  await pages.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect.poll(async () => parseInt(await zoomBtn.innerText(), 10)).toBeGreaterThan(initPercent);
});

test("Ctrl+wheel zooms a text file", async ({ page }) => {
  await open(page, "notes.md");
  const zoomContent = panel(page).locator(".zoom-content");
  await expect(zoomContent).toBeVisible();
  const scroll = panel(page).locator(".scroll");
  await scroll.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect.poll(async () => {
    const z = await zoomContent.evaluate((el) => getComputedStyle(el).zoom);
    return parseFloat(z);
  }).toBeGreaterThan(1.0);
});

test("Ctrl+wheel over the tab bar cannot change browser page zoom", async ({ page }) => {
  await open(page, "pixel.png");
  const before = await page.evaluate(() => ({ dpr: window.devicePixelRatio, width: window.innerWidth }));
  await page.getByRole("tablist", { name: "Open files" }).hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  const after = await page.evaluate(() => ({ dpr: window.devicePixelRatio, width: window.innerWidth }));
  expect(after).toEqual(before);
});

test("keyboard zoom leaves a hidden tab alone", async ({ page }) => {
  await open(page, "pixel.png");
  await open(page, "notes.md");
  const hiddenZoom = page.locator(".tab-panel[hidden]").getByTitle("Fit to window");
  const start = await hiddenZoom.innerText();
  await panel(page).locator(".zoom-content").click();
  await page.keyboard.down("Control");
  await page.keyboard.press("=");
  await page.keyboard.up("Control");
  await expect.poll(async () => {
    const z = await panel(page).locator(".zoom-content").evaluate((el) => getComputedStyle(el).zoom);
    return parseFloat(z);
  }).toBeGreaterThan(1.0);
  expect(await hiddenZoom.innerText()).toBe(start);
});

test("double-click on a PDF: glyph keeps word selection, empty page area zooms", async ({ page }) => {
  await open(page, "report.pdf");
  const zoomBtn = panel(page).getByTestId("pdf-zoom-label");
  await expect(zoomBtn).toBeVisible();
  const fitPercent = parseInt(await zoomBtn.innerText(), 10);
  const pages = panel(page).locator(".pdf-pages");
  await pages.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, 120);
  await page.keyboard.up("Control");
  await expect.poll(async () => parseInt(await zoomBtn.innerText(), 10)).toBeLessThan(fitPercent);
  const reduced = parseInt(await zoomBtn.innerText(), 10);

  // A double-click below the rendered lines hits the text layer, which covers the page, but no glyph.
  const pdfPage = panel(page).locator(".pdf-pages-inner > div").first();
  const box = await pdfPage.boundingBox();
  if (!box) throw new Error("Could not measure the PDF page");
  await pdfPage.click({ position: { x: box.width / 2, y: box.height - 12 }, clickCount: 2 });
  await expect.poll(async () => parseInt(await zoomBtn.innerText(), 10)).toBeGreaterThan(reduced);

  const zoomed = parseInt(await zoomBtn.innerText(), 10);
  await panel(page).locator(".textLayer span").first().dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString())).not.toBe("");
  expect(parseInt(await zoomBtn.innerText(), 10)).toBe(zoomed);
});

test("two-finger pinch zooms PDF on mobile", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP pinch requires Chromium");
  await open(page, "report.pdf");
  const zoomBtn = panel(page).getByTestId("pdf-zoom-label");
  await expect(zoomBtn).toBeVisible();
  const initPercent = parseInt(await zoomBtn.innerText(), 10);

  const box = await panel(page).locator(".pdf-pages").boundingBox();
  if (!box) throw new Error("Could not get bounding box of .pdf-pages");

  const client = await page.context().newCDPSession(page);
  await client.send("Input.synthesizePinchGesture", {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    scaleFactor: 2.0,
    relativeSpeed: 800,
    gestureSourceType: "touch",
  });

  await expect.poll(async () => parseInt(await zoomBtn.innerText(), 10)).toBeGreaterThan(initPercent);
});


test("with three tabs open, Open and + stay on screen", async ({ page }) => {
  // A small phone: three tabs plus the two buttons no longer fit on one row.
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, "report.pdf", "charter.docx", "pixel.png");
  await expect(page.locator(".tab")).toHaveCount(3);
  // Only the tab list scrolls; + and Open sit outside it, so tabs cannot push them off.
  await expect(page.locator(".tabstrip > .tab-new")).toHaveCount(1);
  await expect(page.locator(".tabstrip > .top-open")).toHaveCount(1);
  await expect(page.locator(".tabscroll .tab-new")).toHaveCount(0);
  await expect(page.locator(".tabscroll .top-open")).toHaveCount(0);
  const vw = page.viewportSize()!.width;
  for (const sel of [".tab-new", ".top-open"]) {
    const box = await page.locator(sel).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(vw);
    await expect(page.locator(sel)).toBeVisible();
  }
});

test("a tap on a rail thumbnail still selects its slide", async ({ page, isMobile }) => {
  test.skip(!isMobile, "needs a touch context");
  // Wide enough for the rail, which is hidden on phone widths.
  await page.setViewportSize({ width: 1024, height: 700 });
  await open(page, "hard.pptx");
  await expect(panel(page).locator(".pptx-main [data-slide]")).toHaveCount(3);
  const thumb = page.locator(".slide-rail .rail-item").nth(2);
  const box = await thumb.boundingBox();
  if (!box) throw new Error("no rail thumbnail");
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(thumb).toHaveClass(/active/);
});
