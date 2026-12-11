import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";

const FX = join(process.cwd(), "fixtures", "generated");

async function open(page: Page, ...names: string[]) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await (await chooser).setFiles(names.map((n) => join(FX, n)));
}

test("the Full screen button hides the app chrome and Esc restores it", async ({ page }) => {
  await page.goto("/");
  await open(page, "report.pdf");
  const panel = page.locator(".tab-panel:not([hidden])");
  await expect(panel.getByLabel("Current page")).toHaveValue("1");

  await page.getByRole("button", { name: "Full screen", exact: true }).click();
  await expect(page.locator(".app")).toHaveClass(/is-fullscreen/);
  await expect(page.locator(".chrome")).toHaveCount(0);
  await expect(page.locator(".fullscreen-hint")).toContainText("Press F11 or Esc to exit full screen");
  await expect(panel.locator(".toolbar")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).not.toHaveClass(/is-fullscreen/);
  await expect(page.locator(".chrome")).toBeVisible();
  await expect(page.getByRole("button", { name: "Full screen", exact: true })).toBeVisible();
});
