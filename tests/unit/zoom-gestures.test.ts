import { describe, expect, it } from "vitest";
import { clampZoom, wheelZoomFactor, pinchZoom } from "../../src/viewers/zoom-gestures";

describe("clampZoom", () => {
  it("keeps values within bounds", () => {
    expect(clampZoom(1.5, 0.5, 3.0)).toBe(1.5);
    expect(clampZoom(1.0, 1.0, 1.0)).toBe(1.0);
  });

  it("clamps values below minimum", () => {
    expect(clampZoom(0.2, 0.5, 3.0)).toBe(0.5);
    expect(clampZoom(-1, 0.05, 16)).toBe(0.05);
  });

  it("clamps values above maximum", () => {
    expect(clampZoom(4.0, 0.5, 3.0)).toBe(3.0);
    expect(clampZoom(25, 0.05, 16)).toBe(16);
  });

  it("respects boundary values exactly", () => {
    expect(clampZoom(0.5, 0.5, 3.0)).toBe(0.5);
    expect(clampZoom(3.0, 0.5, 3.0)).toBe(3.0);
  });
});

describe("wheelZoomFactor", () => {
  it("returns 1 for no delta", () => {
    expect(wheelZoomFactor(0)).toBe(1);
  });

  it("produces zoom in (>1) for negative deltaY (scroll up)", () => {
    const factor = wheelZoomFactor(-100);
    expect(factor).toBeGreaterThan(1);
    expect(factor).toBeCloseTo(1.1618, 3);
  });

  it("produces zoom out (<1) for positive deltaY (scroll down)", () => {
    const factor = wheelZoomFactor(100);
    expect(factor).toBeLessThan(1);
    expect(factor).toBeCloseTo(0.8607, 3);
  });

  it("is exponentially symmetric: zoom in followed by zoom out yields identity", () => {
    const delta = 85;
    const factorIn = wheelZoomFactor(-delta);
    const factorOut = wheelZoomFactor(delta);
    expect(factorIn * factorOut).toBeCloseTo(1.0, 6);
  });

  it("scales smoothly for trackpad steps and mouse wheel notches", () => {
    const trackpadStep = wheelZoomFactor(-3);
    const mouseNotch = wheelZoomFactor(-100);
    expect(trackpadStep).toBeGreaterThan(1);
    expect(trackpadStep).toBeLessThan(mouseNotch);
  });
});

describe("pinchZoom", () => {
  it("returns startZoom when distance is unchanged", () => {
    expect(pinchZoom(1.0, 100, 100, 0.5, 3.0)).toBe(1.0);
  });

  it("scales linearly with pinch distance ratio", () => {
    // 2x distance = 2x zoom
    expect(pinchZoom(1.0, 100, 200, 0.5, 3.0)).toBe(2.0);
    // 0.75x distance = 0.75x zoom
    expect(pinchZoom(1.0, 100, 75, 0.5, 3.0)).toBe(0.75);
  });

  it("clamps pinch zoom to maximum", () => {
    expect(pinchZoom(2.0, 100, 250, 0.5, 3.0)).toBe(3.0);
  });

  it("clamps pinch zoom to minimum", () => {
    expect(pinchZoom(1.0, 100, 20, 0.5, 3.0)).toBe(0.5);
  });

  it("handles non-positive distances safely without NaN", () => {
    expect(pinchZoom(1.0, 0, 100, 0.5, 3.0)).toBe(1.0);
    expect(pinchZoom(1.0, 100, 0, 0.5, 3.0)).toBe(1.0);
    expect(pinchZoom(0.2, 0, 0, 0.5, 3.0)).toBe(0.5);
  });
});
