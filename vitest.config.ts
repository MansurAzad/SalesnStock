import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // Heavy PDF/PNG-rendering and crypto tests can exceed Vitest's 5s
    // default on slower CI runners; allow them room without masking hangs.
    testTimeout: 30_000,
    // Surface failing test names as GitHub annotations in CI.
    reporters: process.env["GITHUB_ACTIONS"] ? ["default", "github-actions"] : ["default"],
    hookTimeout: 30_000,
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
