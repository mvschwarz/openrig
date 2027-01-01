import { CLI_VERSION } from "../src/version.js";
// With no daemon, `rig walk` stops at the shared daemon guard: under --json the daemon_not_running envelope on stdout, and
// in plain output the guard's three lines. The exit code is as before (1).
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const piece = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "walk-piece-")), "piece.md");
fs.writeFileSync(piece, "# A piece\n");

describe("rig walk with no daemon", () => {
  it("--json prints the daemon_not_running envelope on stdout and exits 1", async () => {
    const r = await runRig([...["walk", "demo@demo", "--through", piece], "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({ code: "daemon_not_running", outcome: "not_delivered", message: "Daemon not running." });
  });
  it("plain prints the guard's three lines on stderr and exits 1", async () => {
    const r = await runRig(["walk", "demo@demo", "--through", piece]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(`Error: Daemon not running.\n  This command needs a running daemon.\n  Run 'rig up' (it auto-starts the daemon), or 'rig daemon start': either starts this install's daemon, ${CLI_VERSION}. If OpenRig is being upgraded right now, let the upgrade start its daemon instead.`);
  });
});
