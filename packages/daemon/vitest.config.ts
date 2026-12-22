import { configDefaults, defineConfig } from "vitest/config";

// Files that fail on competing CPU and process load rather than on an assertion run apart from the parallel pool,
// in the order listed. Each group is its own Vitest project, so a group starts only after the one before it finishes,
// and a one-file group stays alone even when CI sets VITEST_MAX_WORKERS. Every assertion, timeout and budget is
// unchanged; only the files that may share a worker pool with them change.
// - timing-ps and timing-beat measure real HTTP and beat latency and launch several real processes, so another file's
//   CPU work lands inside their fixed windows (a scaled-clock beat run, not a long one: its real-speed control runs
//   in the parallel pool).
// - tmux-load holds the real-tmux files that failed once, each in a different full-suite run, under the whole pool's
//   load: they start private tmux servers and daemons and then poll them against fixed deadlines. They share one group
//   (they use separate servers and sockets) so the tail grows by the slowest of them, not their sum.
const isolatedGroups = [
  { name: "tmux-load", files: ["test/seat-launch-dir.test.ts", "test/terminal-linked-window-cleanup-native.test.ts", "test/tmux-server-two-instances.test.ts"] },
  { name: "timing-ps", files: ["test/ps-summary-stall-red.test.ts"] },
  { name: "timing-beat", files: ["test/runner-conformance-beat.test.ts"] },
];
const isolatedFiles = isolatedGroups.flatMap((group) => group.files);

export default defineConfig({
  test: {
    // The host reads emitted files directly, outside Vitest's import graph.
    watchTriggerPatterns: [{
      pattern: /\/asset-src\/.*\.ts$|\/tsconfig\.assets\.json$/,
      testsToRun: () => [
        "test/herdr-app-install.test.ts", "test/herdr-app-strip.test.ts",
        "test/omp-seat-extension.test.ts", "test/omp-core-plugin.test.ts",
      ],
    }],
    // Vitest 5 defaults clearMocks to true. Keep Vitest 4's behavior: mock-call history made at module scope, in a
    // setup file or in a beforeAll survives into each test, so a "never called" assertion still sees those calls.
    clearMocks: false,
    setupFiles: ["../../test/hermetic-env.setup.ts", "./test/host-assets-check.ts"],
    projects: [
      { extends: true, test: { name: "parallel", globalSetup: ["./test/host-assets-watch.ts"], include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...isolatedFiles], sequence: { groupOrder: 0 } } },
      ...isolatedGroups.map((group, index) => ({ extends: true as const, test: { name: group.name, include: group.files, sequence: { groupOrder: index + 1 } } })),
    ],
    // P6/D12-residue: many daemon suites spawn REAL child processes (stub-runner-*,
    // precompact-hook, bridge, restore-from-jsonl — 20+ files). Under fold-gate
    // contention (parallel files + fleet load) a single node spawn can take 5-10s,
    // exceeding vitest's 5s default and flaking on TIMEOUT (not on any assertion).
    // A generous ceiling makes these deterministic; fast tests still finish in ms,
    // so the only cost is a slower surfacing of a genuine hang.
    testTimeout: 20000,
    hookTimeout: 20000,
    // The macOS CI job (CI=true on darwin) also records its CPU, Vitest worker settings and the files its workers held
    // at once. Observation only: the reporters before it are the ones Vitest 5.1.2 picks when none are configured.
    ...(process.env.CI === "true" && process.platform === "darwin"
      ? { reporters: ["default", ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []), "./test/ci-worker-observer.ts"] }
      : {}),
  },
});
