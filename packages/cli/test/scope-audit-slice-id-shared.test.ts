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
function slice(folder: string, id: string) {
  fs.mkdirSync(path.join(missionDir, folder), { recursive: true });
  fs.writeFileSync(path.join(missionDir, folder, "SPEC.md"), `---\nid: ${id}\n---\n# slice\n`);
}
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cli-slice-id-audit-"));
  missionDir = path.join(workspace, "missions", "alpha");
  fs.mkdirSync(missionDir, { recursive: true });
  fs.writeFileSync(path.join(missionDir, "SPEC.md"), "---\nid: OPR.1\n---\n# mission\n");
  slice("slices/01-login", "OPR.1.2");
  slice("slices/02-logout", "OPR.1.3");
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

async function audit(): Promise<{ mission: { findings: Array<{ kind: string; severity: string; message: string }> } }> {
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
    slice("closed/03-signup", "OPR.1.2");
    expect(await sharedIds()).toEqual([expect.objectContaining({
      severity: "low",
      message: 'Slices closed/03-signup, slices/01-login share the ID "OPR.1.2".',
    })]);
  });
});
