// #5129 combined round: the installed daemon runs the COMPILED worker, found beside the compiled process module. `rig down`
// is silent when the report fails, so a broken dist path would otherwise go unseen. This runs the built
// dist/domain/routing-dependencies-process.js with its default entry and asks it for a complete report.
//
// The repository's `npm test` builds the daemon before the workspace tests, so dist exists there. A process module built
// without its worker always fails here; no build at all fails in CI and is skipped elsewhere, saying so.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const DIST_PROCESS = fileURLToPath(new URL("../dist/domain/routing-dependencies-process.js", import.meta.url));
const DIST_WORKER = fileURLToPath(new URL("../dist/domain/routing-dependencies-worker.js", import.meta.url));
const processBuilt = existsSync(DIST_PROCESS);
const inCi = process.env.CI === "true";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the compiled routing worker (dist)", () => {
  it("is built beside the compiled process module", () => {
    if (!processBuilt && !inCi) {
      console.log(`compiled routing worker: not checked, ${DIST_PROCESS} isn't built (run the daemon build first)`);
      return;
    }
    expect(processBuilt, `${DIST_PROCESS} is missing: the daemon must be built before this test in CI`).toBe(true);
    expect(existsSync(DIST_WORKER), `${DIST_WORKER} is missing beside the compiled process module`).toBe(true);
  });

  it.skipIf(!processBuilt)("runs from the compiled process module's default entry and returns a complete report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "routing-dist-worker-"));
    dirs.push(dir);
    const file = join(dir, "openrig.sqlite");
    const db = createDb(file);
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-team', 'team')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-team', 'orch.lead', 'claude-code')").run();
    db.close();

    const compiled = await import(pathToFileURL(DIST_PROCESS).href) as typeof import("../src/domain/routing-dependencies-process.js");
    let cmdline = "";
    const started = performance.now();
    // No entry option: the module resolves its own worker, as the installed daemon does. The deadline is widened only so
    // a loaded test host can't turn this into a timing test; the elapsed time is printed for the evidence.
    const outcome = await compiled.runRoutingWorker(file, { rigId: "rig-team" }, new AbortController().signal, {
      deadlineMs: 10_000,
      onSpawn: (pid) => {
        if (process.platform === "linux") {
          try { cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "); } catch { /* exited already */ }
        }
      },
    });
    console.log(`compiled routing worker: ${(performance.now() - started).toFixed(1)} ms, ${outcome.kind}`);

    expect(outcome).toMatchObject({ kind: "report", report: { scope: "rig", rigId: "rig-team", unavailable: [] } });
    if (outcome.kind === "report") expect(Array.isArray(outcome.report.findings)).toBe(true);
    if (process.platform === "linux" && cmdline) {
      // The compiled worker itself, with no TypeScript loader.
      expect(cmdline).toContain(DIST_WORKER);
      expect(cmdline).not.toContain("--import");
    }
  });
});
