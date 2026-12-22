import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@openrig/daemon/snapshot-diff": fileURLToPath(new URL("../daemon/src/snapshot-diff.ts", import.meta.url)),
    },
  },
  test: {
    // Vitest 5 defaults clearMocks to true. Keep Vitest 4's behavior: mock-call history made at module scope, in a
    // setup file or in a beforeAll survives into each test, so a "never called" assertion still sees those calls.
    clearMocks: false,
    include: ["test/**/*.test.ts"],
    // P11 base-health (createProgram-wired flap): a handful of tests build the FULL CLI
    // command tree via createProgram() and drive it through parseAsync — legitimately ~2s
    // of work under tsx (the "mounts both commands" wiring tests re-create the program per
    // parse because Commander consumes parseAsync). Under whole-suite load that flapped the
    // 5000ms default -> non-deterministic timeouts misread as regressions. Match the daemon
    // precedent (P6-2, 20000) so real-work tests get honest headroom; the companion fix
    // static-imports src/index.js in the wiring files so the on-demand COMPILE no longer
    // lands under the per-test timeout. Neither masks a product defect (the cost is tsx
    // dev-compile + tree-build, not shipped-CLI latency).
    testTimeout: 20000,
    hookTimeout: 20000,
    // D12 base-health: scrub the seat's live-daemon connection env before every
    // test module so the whole-suite fold gate is hermetic (see
    // test/hermetic-env.setup.ts); production env behavior is untouched.
    setupFiles: ["./test/hermetic-env.setup.ts"],
  },
});
