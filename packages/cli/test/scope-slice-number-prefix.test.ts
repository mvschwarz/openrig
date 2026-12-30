// `rig scope slice create` numbers a mission's slices in order. A name given in the folder's own shape (01-build-cli)
// carries a number, not a longer slug, so the folder is never numbered twice (01-01-build-cli).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import YAML from "yaml";

import { scopeCommand } from "../src/commands/scope.js";
import { readFrontmatter } from "../src/lib/scope/scope-fs.js";

interface CaptureResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[]): Promise<CaptureResult> {
  const stdoutBuf: string[] = [];
  const stderrBuf: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const origExit = process.exit;
  let exitCode = 0;
  process.stdout.write = ((chunk: unknown) => { stdoutBuf.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { stderrBuf.push(String(chunk)); return true; }) as typeof process.stderr.write;
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`__EXIT__${exitCode}`);
  }) as typeof process.exit;
  const program = new Command();
  program.addCommand(scopeCommand());
  program.exitOverride();
  try {
    await program.parseAsync(["node", "rig", "scope", ...args]);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (!msg.startsWith("__EXIT__")) stderrBuf.push(msg + "\n");
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErrWrite;
    process.exit = origExit;
  }
  return { exitCode, stdout: stdoutBuf.join(""), stderr: stderrBuf.join("") };
}

describe("rig scope slice create with a numbered name", () => {
  let root: string;
  let mission: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rig-scope-slice-number-"));
    fs.mkdirSync(path.join(root, "missions"));
    const created = await run(["--workspace", root, "mission", "create", "habit-tracker", "--json"]);
    expect(created.exitCode, created.stderr).toBe(0);
    mission = path.join(root, "missions", "habit-tracker");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function create(name: string) {
    const result = await run(["--workspace", root, "slice", "create", "habit-tracker", name, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    return JSON.parse(result.stdout).slice as { name: string; id: string; path: string; readmePath: string; advisories: string[] };
  }

  it("uses a leading slice number as the number, not as part of the slug", async () => {
    const slice = await create("01-build-cli");
    expect(slice).toMatchObject({ name: "01-build-cli", id: "OPR.99.0.1.1", advisories: [] });
    expect(slice.path).toBe(path.join(mission, "slices", "01-build-cli"));
    expect(readFrontmatter(slice.readmePath)).toMatchObject({ id: "OPR.99.0.1.1" });
    expect(fs.readFileSync(slice.readmePath, "utf8")).toContain("Build Cli");
    expect(fs.readFileSync(slice.readmePath, "utf8")).not.toContain("01 Build Cli");
    const manifest = YAML.parse(fs.readFileSync(path.join(mission, "mission.yaml"), "utf8"));
    expect(manifest.composition.slices.map((member: { ref: string }) => member.ref)).toEqual(["slices/01-build-cli/slice.yaml"]);
    expect(JSON.parse(fs.readFileSync(path.join(mission, "slices", ".nn-01"), "utf8")).ref).toBe("slices/01-build-cli/slice.yaml");
  });

  it("gives the next free number when the name's number is taken, and says which slice has it", async () => {
    await create("01-build-cli");
    const slice = await create("01-api");
    expect(slice).toMatchObject({ name: "02-api", id: "OPR.99.0.1.2" });
    expect(slice.advisories).toEqual([
      `Slice number 01 is taken by 01-build-cli (${path.join(mission, "slices", "01-build-cli")}), so this slice is 02; the 01- was dropped from its name.`,
    ]);
    const human = await run(["--workspace", root, "slice", "create", "habit-tracker", "02-docs"]);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).toContain("Created habit-tracker/slices/03-docs\n");
    expect(human.stdout).toContain(`  advisory: Slice number 02 is taken by 02-api (${path.join(mission, "slices", "02-api")}), so this slice is 03; the 02- was dropped from its name.\n`);
  });

  it("numbers in order when the name asks for a number ahead of the next one", async () => {
    const slice = await create("05-docs");
    expect(slice).toMatchObject({ name: "01-docs", id: "OPR.99.0.1.1" });
    expect(slice.advisories).toEqual(["Slices are numbered in order, so this slice is 01; the 05- was dropped from its name."]);
    const next = await create("02-tests");
    expect(next).toMatchObject({ name: "02-tests", advisories: [] });
  });

  it("keeps a name that does not start with a two-digit number whole", async () => {
    expect((await create("build-cli")).name).toBe("01-build-cli");
    expect((await create("2fa-login")).name).toBe("02-2fa-login");
    expect((await create("404-page")).name).toBe("03-404-page");
  });
});
