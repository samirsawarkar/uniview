import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// base "./" lets the same build load from file://, uniview://app/ and the Capacitor WebView.
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
    chunkSizeWarningLimit: 4096,
  },
  worker: { format: "es" },
  test: {
    environment: "jsdom",
    include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
    // Heavy agent tests run dozens of sequential reviews; a busy machine can starve them past the 5s default.
    testTimeout: 30_000,
  },
});
