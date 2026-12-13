// #4002 — Claude Code 2.1.336 changed the status line's `used_percentage` to count against the auto-compact window.
// OpenRig's context percentage stays against the full model window on every version, with Claude's own compaction
// figure kept beside it, so an `autoCompactWindow` from Claude's settings shows without OpenRig reading settings.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("Claude compaction percentage telemetry", () => {
  let dir: string;
  const db = createAllMigrationsTestDb();
  afterAll(() => { db.close(); });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "compaction-percentage-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** The #4002 numbers: 176,845 tokens in a 1M window, compacting against a 258,000 window set in settings. */
  function collect(version: string | undefined, contextWindow: Record<string, unknown> = {}) {
    const path = join(dir, "sample.json");
    execFileSync(process.execPath, [join(import.meta.dirname, "../assets/claude-statusline-context.cjs"), path], {
      env: { ...process.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "", OPENRIG_OCCUPANT_GENERATION: "generation-1" },
      input: JSON.stringify({ version, session_name: "dev-lead@test", session_id: "native-1", context_window: {
        used_percentage: 69, remaining_percentage: 31, context_window_size: 1000000, total_input_tokens: 176845,
        ...contextWindow,
      } }),
    });
    return JSON.parse(readFileSync(path, "utf8"));
  }

  const store = () => new ContextUsageStore(db, { stateDir: dir });

  it("keeps the percentage on the full window and carries Claude's compaction figure beside it, through storage", () => {
    const repo = new RigRepository(db);
    const rig = repo.createRig("compaction-roundtrip");
    const node = repo.addNode(rig.id, "dev.lead", { runtime: "claude-code" });
    new SessionRegistry(db).registerSession(node.id, "dev-lead@test", "initial", "generation-1");
    const sample = collect("2.1.336");
    // The sidecar stays Claude's own reading: the status line throttle compares against it.
    expect(sample.context_window.used_percentage).toBe(69);

    store().persist(node.id, store().normalizeSample(sample));

    const restored = store().getForNode(node.id, "dev-lead@test");
    expect(restored).toMatchObject({ usedPercentage: 18, remainingPercentage: 82, compactionUsedPercentage: 69 });
    expect(store().getForNode(node.id, "another-session").compactionUsedPercentage ?? null).toBeNull();
  });

  it.each(["2.1.337", "2.1.1000", "2.2.0", "3.0.0"])("reads later version %s the same way", (version) => {
    expect(store().normalizeSample(collect(version))).toMatchObject({ usedPercentage: 18, compactionUsedPercentage: 69 });
  });

  it.each([undefined, "", "unknown", "2.1.335", "2.1.90", "1.9.999"])("takes the percentage as sent from version %s, with no compaction figure", (version) => {
    const usage = store().normalizeSample(collect(version, { used_percentage: 18, remaining_percentage: 82 }));
    expect(usage).toMatchObject({ usedPercentage: 18, remainingPercentage: 82 });
    expect(usage.compactionUsedPercentage ?? null).toBeNull();
  });

  it.each([{ total_input_tokens: null }, { context_window_size: null }, { context_window_size: 0 }])(
    "keeps Claude's compaction figure and shows only the full window as unknown: %o", (missing) => {
      const usage = store().normalizeSample(collect("2.1.336", missing));
      expect(usage).toMatchObject({ availability: "known", usedPercentage: null, remainingPercentage: null, compactionUsedPercentage: 69, sessionId: "native-1" });
    });

  it("reads a sample without Claude's percentage as unknown", () => {
    expect(store().normalizeSample(collect("2.1.336", { used_percentage: null }))).toMatchObject({ availability: "unknown", usedPercentage: null });
  });
});
