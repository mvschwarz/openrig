// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { runRig } from "./json-errors-harness.js";

describe("rig exec history and status with nothing to show", () => {
  it.each([
    [["exec", "history"], "no_current_rig", /^No current rig\. Use rig exec history --rig <name> outside a managed seat\.$/],
    [["exec", "status", "demo"], "exec_run_not_found", /^No rig exec run for demo on this machine$/],
  ])("%j: --json prints one JSON error on stdout; plain is unchanged", async (args, code, message) => {
    const j = await runRig([...(args as string[]), "--json"]);
    expect(j.code).toBe(1);
    const body = JSON.parse(j.out);
    expect(body.ok).toBe(false); expect(body.error.code).toBe(code); expect(body.error.message).toMatch(message as RegExp);
    const p = await runRig(args as string[]);
    expect(p.code).toBe(1); expect(p.out).toBe(""); expect(p.err).toMatch(message as RegExp);
  });
});

describe("rig exec status --json on a run whose connector is gone, with no daemon", () => {
  it("prints the settled run as the one JSON document on stdout; the row note's guard words go to stderr", async () => {
    const runId = "exec-20261226000000-0123abcd";
    const r = await runRig(["exec", "status", runId, "--json"], { seed: (home) => {
      const runs = path.join(home, "acp", "runs");
      fs.mkdirSync(runs, { recursive: true });
      // A requested run whose connector never recorded itself and no longer runs: status settles it as interrupted and tries
      // to note the row, which needs the daemon.
      fs.writeFileSync(path.join(runs, `${runId}.json`), JSON.stringify({ runId, qitemId: "qitem-task", harness: "claude",
        agent: ["claude-agent-acp"], cwd: runs, self: "worker@my-team", pollMs: 1000, native: "x", state: "requested",
        pid: process.pid, requestedAt: "2026-12-26T00:00:00Z", transcript: path.join(runs, `${runId}.jsonl`),
        connectorLog: path.join(runs, `${runId}.connector.log`) }));
    } });
    expect(JSON.parse(r.out)).toMatchObject({ runId, state: "interrupted", outcome: "unknown" });
    expect(r.err).toContain("Daemon not running.");
  });
});
