// The CLI twin of the daemon's slice_id_shared advisory: two slices of one mission declare the same ID.
// Advisory only: no ID is changed and the audit does not fail because of it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { scopeCommand } from "../src/commands/scope.js";

let workspace: string;
let missionDir: string;
// A valid ID and a PROGRESS.md each, so the audit succeeds apart from what a test adds.
function node(dir: string, id: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SPEC.md"), `---\nid: ${id}\n---\n# node\n`);
  fs.writeFileSync(path.join(dir, "PROGRESS.md"), "# progress\n");
}
const slice = (folder: string, id: string) => node(path.join(missionDir, folder), id);
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cli-slice-id-audit-"));
  missionDir = path.join(workspace, "missions", "alpha");
  node(missionDir, "OPR.0.3.2");
  slice("slices/01-login", "OPR.0.3.2.1");
  slice("slices/02-logout", "OPR.0.3.2.2");
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

async function audit(): Promise<{ ok: boolean; mission: { findings: Array<{ kind: string; severity: string; message: string }> } }> {
  const buf: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: unknown) => { buf.push(String(c)); return true; }) as typeof process.stdout.write;
  const program = new Command();
  program.addCommand(scopeCommand());
  program.exitOverride();
  try {
    await program.parseAsync(["node", "rig", "scope", "audit", "--mission", "alpha", "--json", "--workspace", workspace]);
  } finally {
    process.stdout.write = origWrite;
  }
  return JSON.parse(buf.join(""));
}

const sharedIds = async () => (await audit()).mission.findings.filter((f) => f.kind === "slice_id_shared");

describe("rig scope audit — slices of one mission that share an ID", () => {
  it("says nothing while each slice has its own ID", async () => {
    expect(await sharedIds()).toEqual([]);
  });

  it("names every folder that shares the ID, closed/ included, as advice", async () => {
    slice("closed/03-signup", "OPR.0.3.2.1");
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const result = await audit();
      expect(result.mission.findings.filter((f) => f.kind === "slice_id_shared")).toEqual([expect.objectContaining({
        severity: "low",
        message: 'Slices closed/03-signup, slices/01-login share the ID "OPR.0.3.2.1".',
      })]);
      expect(result.ok).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
