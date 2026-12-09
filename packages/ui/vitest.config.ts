import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // Vitest 5 defaults clearMocks to true. Keep Vitest 4's behavior: mock-call history made at module scope, in a
    // setup file or in a beforeAll survives into each test, so a "never called" assertion still sees those calls.
    clearMocks: false,
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "jsdom",
    setupFiles: ["test/setup.ts"],
    css: true,
    // Vitest 5 Doctor measured this suite at 12.9 s on vmThreads against 21.0 s on isolated threads. Keep isolation on:
    // vitest doctor showed that disabling it fails this suite.
    pool: "vmThreads",
    isolate: true,
  },
});
