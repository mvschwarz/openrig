// Each slice the execution view shows carries its own outcome on its ladder row, inactive members too, read through the same readers
// mission readiness uses. Mission readiness stays active-only: its slices, active count, state and eligibility don't change.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { buildExecutionView, type ExecutionViewDeps } from "../src/domain/execution-view.js";
import { readSliceReadiness, recordJudgment } from "../src/domain/proof/judgments.js";

const SHA = "a".repeat(40);

describe("execution view: every shown slice's own outcome", () => {
  let tmp: string;
  let db: Database.Database;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-inactive-")));
    db = createDb();
    migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema, queueItemsSchema, queueItemSummarySchema, queueTransitionsSchema]);
  });
  afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const write = (p: string, data: string | object) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof data === "string" ? data : YAML.stringify(data)); };
  const missions = () => path.join(tmp, "missions");
  /** A mission whose slices are members in this order, each `active` as given; `contract: false` leaves a slice without a proof contract. */
  function mission(name: string, members: { id: string; active: boolean; status?: string; contract?: boolean }[]) {
    write(path.join(tmp, "project.yaml"), { kind: "project", metadata: { id: "trial" }, proofPolicy: { judges: ["judge@trial"] }, missions: { root: "missions" } });
    write(path.join(missions(), name, "mission.yaml"), { kind: "mission", metadata: { name, status: "active" },
      composition: { slices: members.map((m, i) => ({ ref: `slices/${m.id}/slice.yaml`, order: i + 1, active: m.active })) } });
    for (const m of members) {
      const dir = path.join(missions(), name, "slices", m.id);
      write(path.join(dir, "slice.yaml"), { kind: "slice", metadata: { id: m.id, status: m.status ?? "active" }, execution: { depends_on: [] } });
      write(path.join(dir, "SPEC.md"), `---\nid: ${m.id}\nstatus: ${m.status ?? "active"}\n---\n# ${m.id}\n${m.contract === false ? "" : `\n## Proof contract\n- [x] Prove ${m.id}.\n`}`);
      write(path.join(dir, "proof", "evidence.md"), `Observed outcome for ${m.id}.\n`);
    }
  }
  function judge(name: string, id: string, verdict: "accept" | "reject") {
    const scope = `${name}/slices/${id}`, item = readSliceReadiness(path.join(missions(), scope)).items[0]!;
    recordJudgment(missions(), { scope, item: item.id, verdict, reason: `Independent ${verdict} judgment`, evidence: ["proof/evidence.md"],
      expectedRevision: item.revision, expectedPrevious: null }, "judge@trial", "transport:v1");
  }
  const deps = (): ExecutionViewDeps => ({ db, slicesRoot: missions, rigsRoot: () => path.join(tmp, "rigs"),
    buildInfo: { semver: null, commit: null, dirty: null, builtAt: null }, now: () => new Date("2026-12-31T00:00:00.000Z"),
    exec: async (_cmd: string, args: string[]) => (args.includes("--git-dir") ? ".git" : SHA) });
  type Row = { dir: string; readiness?: { configured: boolean; state: string; items: { state: string }[] } | null };
  const ladderOf = (doc: Record<string, unknown>) => new Map((doc["q4_ladder"] as Row[]).map((r) => [r.dir, r.readiness]));
  const accepted = (r: Row["readiness"]) => !!r?.configured && r.items.length > 0 && r.items.every((i) => i.state === "accepted");

  it("an inactive member's accepted outcome is on its row; closed-only, rejected and unread ones aren't accepted; mission readiness stays active-only", async () => {
    mission("mixed", [{ id: "one", active: true }, { id: "two", active: false, status: "closed-wontfix" }, { id: "three", active: false, status: "closed-wontfix" },
      { id: "four", active: false }, { id: "five", active: false, contract: false }]);
    judge("mixed", "one", "accept"); judge("mixed", "two", "accept"); judge("mixed", "four", "reject");
    const doc = await buildExecutionView(deps(), { mission: "mixed" });
    const rows = ladderOf(doc);
    expect([...rows.keys()].sort()).toEqual(["five", "four", "one", "three", "two"]);
    expect(Object.fromEntries([...rows].map(([dir, r]) => [dir, accepted(r)]))).toEqual({ one: true, two: true, three: false, four: false, five: false });
    // The same outcome each reader gives: an inactive member's is read the way a slice's own readiness is read.
    expect(rows.get("two")).toEqual(readSliceReadiness(path.join(missions(), "mixed", "slices", "two")));
    expect(rows.get("four")!.items.map((i) => i.state)).toEqual(["rejected"]);
    // Mission readiness judges active members only, as before: the inactive slices' outcomes don't enter it.
    const readiness = doc["readiness"] as { activeSlices: number; state: string; slices: { scope: string; eligible: unknown; readiness: unknown }[] };
    expect(readiness.activeSlices).toBe(1);
    expect(readiness.slices.map((s) => s.scope)).toEqual(["one"]);
    expect(readiness.state).toBe("ready");
    // An active member's row reuses what mission readiness read.
    expect(rows.get("one")).toEqual(readiness.slices[0]!.readiness);
  });

  it("a mission with no active members keeps its readiness (no slices, not ready), and its shown slices still carry their outcomes", async () => {
    mission("resting", [{ id: "one", active: false }, { id: "two", active: false }]);
    judge("resting", "one", "accept");
    const doc = await buildExecutionView(deps(), { mission: "resting" });
    const readiness = doc["readiness"] as { activeSlices: number; state: string; slices: unknown[] };
    expect({ activeSlices: readiness.activeSlices, slices: readiness.slices, state: readiness.state }).toEqual({ activeSlices: 0, slices: [], state: "not-ready" });
    const rows = ladderOf(doc);
    expect(accepted(rows.get("one"))).toBe(true);
    expect(accepted(rows.get("two"))).toBe(false);
  });
});
