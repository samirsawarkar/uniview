import { _electron as electron, expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const FX = join(process.cwd(), "fixtures", "generated");
const FFMPEG = join(process.cwd(), "vendor", "ffmpeg", "win-x64", "ffmpeg.exe");

/** A throwaway profile per launch: session restore must never leak tabs between tests or runs. */
function freshProfile(): string {
  const base = join(process.cwd(), "test-results", "electron-profiles");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
}

function launch(args: string[] = ["."], env: Record<string, string> = {}) {
  return electron.launch({
    args,
    cwd: process.cwd(),
    env: { ...process.env, UNIVIEW_USER_DATA: freshProfile(), ...env } as Record<string, string>,
  });
}

/** The position the renderer has actually persisted, so a test can wait for the write instead of guessing. */
function savedResumeTime(page: import("@playwright/test").Page): Promise<number> {
  return page.evaluate(() => {
    try {
      const list: unknown = JSON.parse(localStorage.getItem("uniview.resume.v1") ?? "[]");
      const entry = Array.isArray(list) ? list.find((e: { t?: unknown }) => e && typeof e.t === "number" && e.t > 0) : null;
      return entry ? (entry as { t: number }).t : 0;
    } catch {
      return 0;
    }
  });
}

test("desktop shell opens argv files, streams media and blocks the network", async () => {
  const app = await launch([".", join(FX, "deck.pptx"), join(FX, "tone.wav"), join(FX, "pixel.png")]);
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".tab")).toHaveCount(3, { timeout: 20_000 });
    await page.locator(".tab", { hasText: "deck.pptx" }).click();
    await expect(page.locator(".tab-panel:not([hidden]) .pptx-main [data-testid=slide]").first()).toContainText("Quarterly Review");

    // Media plays from uniview-file:// with HTTP range support instead of loading the whole file.
    await page.locator(".tab", { hasText: "tone.wav" }).click();
    const audioPanel = page.locator(".tab-panel:not([hidden])");
    await expect(audioPanel.locator(".ytp-audio-shell")).toBeVisible();
    await expect(audioPanel.locator(".ytp-controls")).toBeVisible();
    await expect(audioPanel.locator('.ytp-controls [aria-label="Play"]')).toBeVisible();
    const audio = audioPanel.locator("[data-testid=audio]");
    await expect(audio).toBeAttached();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.duration), { timeout: 10_000 }).toBeGreaterThan(0.9);
    expect(await audio.evaluate((a: HTMLAudioElement) => a.currentSrc)).toMatch(/^uniview-file:\/\/[0-9a-f]{32}\//);

    // Offline guarantee: a remote request from the page must fail.
    const remote = await page.evaluate(async () => {
      try {
        await fetch("https://example.com/");
        return "reached";
      } catch {
        return "blocked";
      }
    });
    expect(remote).toBe("blocked");

    // Images stream from uniview-file:// too; the CSP must allow them (Codex finding 1).
    await page.locator(".tab", { hasText: "pixel.png" }).click();
    const image = page.locator('.tab-panel:not([hidden]) img[alt="pixel.png"]');
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
    expect(await image.evaluate((el: HTMLImageElement) => el.currentSrc)).toMatch(/^uniview-file:\/\//);

    // The session itself refuses other hosts, independent of the page CSP. Use a server this test proves is
    // reachable, so "blocked" can only mean the policy refused it (not that the network was down).
    const server = createServer((_req, res) => res.end("reachable"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("reachable");
      const viaSession = await app.evaluate(async ({ session }, url) => {
        try {
          await session.defaultSession.fetch(url);
          return "reached";
        } catch (err) {
          return String((err as Error).message);
        }
      }, `http://127.0.0.1:${port}/`);
      expect(viaSession).toMatch(/ERR_BLOCKED_BY_CLIENT/);
    } finally {
      server.close();
    }

    // An unknown token is refused.
    const forged = await page.evaluate(async () => (await fetch(`uniview-file://${"a".repeat(32)}/x`).catch(() => null))?.status ?? "error");
    expect(forged === 403 || forged === "error").toBe(true);

    // The renderer has no Node.js access.
    expect(await page.evaluate(() => typeof (window as unknown as { require?: unknown }).require)).toBe("undefined");
  } finally {
    await app.close();
  }
});

test("dragging a real OS file onto the window opens it through the preload", async () => {
  // CDP drag data carries a real disk path, so the preload's webUtils.getPathForFile resolves it and main
  // accepts the drop; a File the page built in JS has no path and is refused.
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".home-dropzone")).toBeVisible({ timeout: 20_000 });
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [join(FX, "deck.pptx")], dragOperationsMask: 1 };
    await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x: 400, y: 300, data });
    await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x: 400, y: 300, data });
    await cdp.send("Input.dispatchDragEvent", { type: "drop", x: 400, y: 300, data });
    await expect(page.locator(".tab", { hasText: "deck.pptx" })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".tab")).toHaveCount(1);
    await expect(page.locator(".tab-panel:not([hidden]) .pptx-main [data-testid=slide]").first()).toContainText("Quarterly Review");
  } finally {
    await app.close();
  }
});

test("Ctrl+N opens an independent window and closing it keeps the first window usable", async () => {
  const app = await launch([".", join(FX, "deck.pptx")]);
  try {
    const first = await app.firstWindow();
    await expect(first.locator(".tab", { hasText: "deck.pptx" })).toBeVisible();
    const nextWindow = app.waitForEvent("window");
    await first.keyboard.press("Control+N");
    const second = await nextWindow;
    await expect(second.locator(".tab", { hasText: "deck.pptx" })).toHaveCount(0);
    await expect(second.locator(".tab", { hasText: "New tab" })).toBeVisible();
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, join(FX, "tone.wav"));
    await second.keyboard.press("Control+O");
    await expect(second.locator(".tab", { hasText: "tone.wav" })).toBeVisible();
    await expect(first.locator(".tab", { hasText: "tone.wav" })).toHaveCount(0);
    await second.close();
    await expect(first.locator(".tab", { hasText: "deck.pptx" })).toBeVisible();
    await first.keyboard.press("Control+T");
    await expect(first.locator(".tab")).toHaveCount(2);
  } finally {
    await app.close();
  }
});

test("F11 enters whole-window full screen, Ctrl+Tab still switches, and Esc restores", async () => {
  const app = await launch([".", join(FX, "report.pdf"), join(FX, "charter.docx")]);
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".tab")).toHaveCount(2, { timeout: 20_000 });
    const panel = page.locator(".tab-panel:not([hidden])");
    await expect(panel.getByTestId("docx-body")).toContainText("UniView opens every file offline.");

    await page.keyboard.press("F11");
    await expect(page.locator(".chrome")).toHaveCount(0);
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen()), { timeout: 15_000 })
      .toBe(true);

    await page.keyboard.press("Control+Tab");
    await expect(panel.getByLabel("Current page")).toHaveValue("1");
    await expect(panel.locator(".textLayer")).toContainText("Hello from UniView");

    await page.keyboard.press("Escape");
    await expect(page.locator(".chrome")).toBeVisible();
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFullScreen()), { timeout: 15_000 })
      .toBe(false);
  } finally {
    await app.close();
  }
});

test("clicking Share with phone on Home opens the Sharing panel with turn-on and pair controls", async () => {
  const app = await launch();
  try {
    const page = await app.firstWindow();
    const openSharing = page.locator('[data-testid="open-sharing"]');
    await expect(openSharing).toBeVisible();
    await openSharing.click();

    await expect(page.locator('[data-testid="sharing-panel"]')).toBeVisible();
    await expect(page.locator('[data-testid="sharing-toggle"]')).toBeVisible();
    await expect(page.locator('[data-testid="pair-device"]')).toBeVisible();
  } finally {
    await app.close();
  }
});

function makeMediaTempDir(prefix: string): string {
  const base = join(process.cwd(), "test-results");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

test("opens a generated MKV (h264 + AC3 + embedded SRT), plays via remux and shows subtitle", async () => {
  const dir = makeMediaTempDir("mkv-remux-");
  try {
    const srtPath = join(dir, "sub.srt");
    const mkvPath = join(dir, "sample.mkv");
    writeFileSync(srtPath, "1\n00:00:00,000 --> 00:00:04,000\nHello Remux Subtitle\n", "utf8");
    execFileSync(FFMPEG, [
      "-y",
      "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-i", srtPath,
      "-c:v", "libopenh264", "-pix_fmt", "yuv420p",
      "-c:a", "ac3",
      "-c:s", "srt",
      mkvPath,
    ], { stdio: "pipe", windowsHide: true });

    const app = await launch([".", mkvPath]);
    try {
      const page = await app.firstWindow();
      await expect(page.locator(".tab", { hasText: "sample.mkv" })).toBeVisible({ timeout: 20_000 });
      const video = page.locator(".tab-panel:not([hidden]) [data-testid=video]");
      await expect(video).toBeVisible({ timeout: 20_000 });

      await expect.poll(
        () => video.evaluate((v: HTMLVideoElement) => v.currentSrc),
        { timeout: 20_000 }
      ).toMatch(/^uniview-media:\/\/[0-9a-f]{32}\//);

      await expect.poll(
        () => video.evaluate((v: HTMLVideoElement) => v.videoWidth),
        { timeout: 20_000 }
      ).toBe(320);

      // Enable captions with C and verify embedded SRT cue is shown
      await expect(page.locator(".ytp-cc-btn")).toBeVisible();
      await page.keyboard.press("c");
      await expect(page.locator(".ytp-captions")).toContainText("Hello Remux Subtitle", { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opens an MP4 in a folder with 3 numbered clips and Shift+N goes to the next in the same tab", async () => {
  const dir = makeMediaTempDir("playlist-");
  try {
    for (const name of ["clip1.mp4", "clip2.mp4", "clip3.mp4"]) {
      execFileSync(FFMPEG, [
        "-y",
        "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
        "-c:v", "libopenh264", "-pix_fmt", "yuv420p",
        join(dir, name),
      ], { stdio: "pipe", windowsHide: true });
    }

    const app = await launch([".", join(dir, "clip1.mp4")]);
    try {
      const page = await app.firstWindow();
      await expect(page.locator(".tab")).toHaveCount(1, { timeout: 20_000 });
      await expect(page.locator(".tab", { hasText: "clip1.mp4" })).toBeVisible();
      const video = page.locator(".tab-panel:not([hidden]) [data-testid=video]");
      await expect(video).toBeVisible();
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration), { timeout: 10_000 }).toBeGreaterThan(0.5);

      // Wait for playlist to load (Next button appears once siblings resolve)
      await expect(page.locator('[aria-label="Next"]')).toBeVisible({ timeout: 10_000 });

      await page.keyboard.press("Shift+N");
      await expect(page.locator(".tab")).toHaveCount(1);
      await expect(page.locator(".tab", { hasText: "clip2.mp4" })).toBeVisible({ timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shows resume toast after reopening a video from a saved mid-playback position", async () => {
  const dir = makeMediaTempDir("resume-");
  const profileDir = join(dir, "profile");
  const videoPath = join(dir, "long.mp4");
  try {
    execFileSync(FFMPEG, [
      "-y",
      "-f", "lavfi", "-i", "color=c=blue:duration=30:size=160x120:rate=5",
      "-c:v", "libopenh264", "-pix_fmt", "yuv420p",
      videoPath,
    ], { stdio: "pipe", windowsHide: true });

    const env = { ...process.env, UNIVIEW_USER_DATA: profileDir };

    // First session: seek to 40% (12s), play briefly, then pause so resume position is saved
    const app1 = await electron.launch({ args: [".", videoPath], cwd: process.cwd(), env });
    try {
      const page = await app1.firstWindow();
      const video = page.locator(".tab-panel:not([hidden]) [data-testid=video]");
      await expect(video).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration), { timeout: 10_000 }).toBeGreaterThan(25);

      await page.keyboard.press("4");
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 5_000 }).toBeGreaterThanOrEqual(11);
      // End on a pause so the player flushes its position, then wait until that position is really in the
      // resume store. Closing on the strength of React's unmount cleanup was the flaky part.
      const wasPaused = await video.evaluate((v: HTMLVideoElement) => v.paused);
      await page.keyboard.press("Space");
      if (wasPaused) await page.keyboard.press("Space");
      await expect.poll(() => savedResumeTime(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(11);
    } finally {
      await app1.close();
    }

    // Second session: reopen the same file with the same profile and verify resume toast
    const app2 = await electron.launch({ args: [".", videoPath], cwd: process.cwd(), env });
    try {
      const page = await app2.firstWindow();
      const toast = page.locator(".ytp-resume-toast");
      await expect(toast).toBeVisible({ timeout: 20_000 });
      await expect(toast).toContainText(/Resumed from 0:1[1-9]/);
    } finally {
      await app2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
