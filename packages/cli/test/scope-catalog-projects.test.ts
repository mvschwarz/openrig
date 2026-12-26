// A mission in another catalogued project is named, with the command that reaches it, instead of reading as absent.
// Selection itself is unchanged: the configured root, a rig's catalog entry, --workspace and OPENRIG_WORK_ROOT choose
// the tree exactly as before, and nothing switches projects on its own.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";

import { scopeCommand } from "../src/commands/scope.js";
import { createLazyProgram, runProgram } from "../src/lazy-program.js";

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
  const origError = console.error;
  const origExit = process.exit;
  let exitCode = 0;
  process.stdout.write = ((chunk: unknown) => { stdoutBuf.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { stderrBuf.push(String(chunk)); return true; }) as typeof process.stderr.write;
  console.error = (...parts: unknown[]) => { stderrBuf.push(parts.map(String).join(" ") + "\n"); };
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
    console.error = origError;
    process.exit = origExit;
  }
  return { exitCode, stdout: stdoutBuf.join(""), stderr: stderrBuf.join("") };
}

/** The scope command as the shipped `rig` runs it: the one-command program the wrapper loads, through its runProgram. */
async function runReal(args: string[]): Promise<CaptureResult> {
  const stdoutBuf: string[] = [];
  const stderrBuf: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const origError = console.error;
  const origExit = process.exit;
  let exitCode = 0;
  process.stdout.write = ((chunk: unknown) => { stdoutBuf.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { stderrBuf.push(String(chunk)); return true; }) as typeof process.stderr.write;
  console.error = (...parts: unknown[]) => { stderrBuf.push(parts.map(String).join(" ") + "\n"); };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`__EXIT__${exitCode}`);
  }) as typeof process.exit;
  try {
    const program = await createLazyProgram("scope");
    if (!program) throw new Error("no scope program");
    const code = await runProgram(program, ["node", "rig", "scope", ...args], {
      out: (line) => stdoutBuf.push(line + "\n"),
      err: (line) => { if (!line.includes("__EXIT__")) stderrBuf.push(line + "\n"); },
      exit: (c) => { exitCode = c; },
    });
    if (exitCode === 0) exitCode = code;
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErrWrite;
    console.error = origError;
    process.exit = origExit;
  }
  return { exitCode, stdout: stdoutBuf.join(""), stderr: stderrBuf.join("") };
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

/** A path as a command shows it: bare when the shell reads it as is. */
const q = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value}'`;

describe("rig scope with a mission in another catalogued project", () => {
  let root: string;
  let workspace: string;
  let defaultMissions: string;
  let habits: string;
  let catalog: string;

  function writeCatalog(extra = ""): void {
    writeFile(catalog, `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: default\n    root: .\n  - id: habits\n    root: ../habits\n${extra}`);
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rig-scope-catalog-")));
    workspace = path.join(root, "workspace");
    defaultMissions = path.join(workspace, "missions");
    habits = path.join(root, "habits");
    catalog = path.join(workspace, "workspace.yaml");
    fs.mkdirSync(defaultMissions, { recursive: true });
    writeFile(path.join(workspace, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmissions:\n  root: missions\n");
    writeFile(path.join(habits, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: habits\n");
    writeFile(path.join(habits, "missions", "habit-tracker", "SPEC.md"), "---\nid: OPR.99.0.1\n---\n# Habit tracker\n");
    writeCatalog();
    vi.stubEnv("OPENRIG_WORKSPACE_CATALOG_PATH", catalog);
    vi.stubEnv("OPENRIG_WORKSPACE_SLICES_ROOT", defaultMissions);
    vi.stubEnv("OPENRIG_WORK_ROOT", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.spyOn(process, "cwd").mockReturnValue(habits);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const pointer = () => `It is in catalogued project habits: ${path.join(habits, "missions", "habit-tracker")}.`;
  const route = (verb: string) => `rig scope --workspace ${q(habits)} mission ${verb}`;

  it("names the other catalogued projects when the configured default root is used", async () => {
    const result = await run(["mission", "ls"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("(no missions)\n");
    expect(result.stderr).toBe([
      `Project unbound: ${defaultMissions} (configured missions root)`,
      `Also catalogued, not used here: project habits at ${habits} (1 mission; the working directory is inside it). Select it with: ${route("ls")}`,
      "",
    ].join("\n"));
  });

  // chmod does not stop root from reading, and Windows has no such mode bits.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says a project's missions aren't readable when its missions folder can't be read, never no missions", async () => {
      const missions = path.join(habits, "missions");
      fs.chmodSync(missions, 0o000);
      try {
        const result = await run(["mission", "ls"]);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stderr).toContain(`Also catalogued, not used here: project habits at ${habits} (missions not readable; the working directory is inside it). Select it with: ${route("ls")}`);
      } finally {
        fs.chmodSync(missions, 0o755);
      }
    });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says a project's missions aren't readable when its missions folder can be listed but not entered, never no missions", async () => {
      const missions = path.join(habits, "missions");
      fs.chmodSync(missions, 0o444);
      try {
        const result = await run(["mission", "ls"]);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stderr).toContain(`Also catalogued, not used here: project habits at ${habits} (missions not readable; the working directory is inside it). Select it with: ${route("ls")}`);
      } finally {
        fs.chmodSync(missions, 0o755);
      }
    });

  it("suggests a --workspace that reaches the mission when the project's own folder is named missions", async () => {
    const plans = path.join(root, "missions");
    writeFile(path.join(plans, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: plans\nmissions:\n  root: work\n");
    writeFile(path.join(plans, "work", "team-plan", "SPEC.md"), "---\nid: OPR.99.0.5\n---\n# Team plan\n");
    writeCatalog("  - id: plans\n    root: ../missions\n");
    const show = await run(["mission", "show", "team-plan"]);
    expect(show.exitCode).toBe(1);
    expect(show.stderr).toContain(`for example: rig scope --workspace ${q(plans)} mission show team-plan`);
    const pasted = await run(["--workspace", plans, "mission", "show", "team-plan"]);
    expect(pasted.exitCode, pasted.stderr).toBe(0);
    expect(pasted.stdout).toContain(`path: ${path.join(plans, "work", "team-plan")}`);
    // A missions folder named directly is still read as is.
    const direct = await run(["--workspace", path.join(habits, "missions"), "mission", "show", "habit-tracker"]);
    expect(direct.exitCode, direct.stderr).toBe(0);
  });

  it("points mission show, slice ls, slice create and audit at the project that has the mission", async () => {
    for (const args of [
      ["mission", "show", "habit-tracker"],
      ["slice", "ls", "--mission", "habit-tracker"],
      ["slice", "create", "habit-tracker", "build-cli"],
      ["audit", "--mission", "habit-tracker"],
    ]) {
      const result = await run(args);
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(pointer());
      expect(result.stderr, args.join(" ")).toContain(`Select that project with the parent --workspace option and run the command again, for example: ${route("show habit-tracker")}`);
    }
    expect(fs.readdirSync(path.join(habits, "missions", "habit-tracker"))).toEqual(["SPEC.md"]);
    expect(fs.readdirSync(defaultMissions)).toEqual([]);
  });

  it("points a slice named by its folder and a --mission hint at the project that has the mission", async () => {
    const result = await run(["slice", "show", "01-build-cli", "--mission", "habit-tracker"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Error: Slice "01-build-cli" not found. Mission habit-tracker is in catalogued project habits: ${path.join(habits, "missions", "habit-tracker")}.\n`);
    expect(result.stderr).toContain(route("show habit-tracker"));
  });

  it("names the mission another catalogued project has when one of the same name is created", async () => {
    const result = await run(["mission", "create", "habit-tracker", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const mission = JSON.parse(result.stdout).mission;
    expect(mission.path).toBe(path.join(defaultMissions, "habit-tracker"));
    expect(mission.advisories).toEqual([
      `Catalogued project habits already has a mission named habit-tracker (${path.join(habits, "missions", "habit-tracker")}). If that is the one you meant, work in it with ${route("show habit-tracker")} and remove this new one.`,
    ]);
  });

  it("lists every project that has the mission and chooses none", async () => {
    writeFile(path.join(root, "shop", "missions", "habit-tracker", "SPEC.md"), "---\nid: OPR.99.0.4\n---\n# Another\n");
    writeCatalog("  - id: shop\n    root: ../shop\n");
    const result = await run(["mission", "show", "habit-tracker"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Catalogued projects habits and shop each have a mission named habit-tracker: ${path.join(habits, "missions", "habit-tracker")}; ${path.join(root, "shop", "missions", "habit-tracker")}.`);
    expect(result.stderr).toContain(`Select the one you mean with the parent --workspace option and run the command again: ${route("show habit-tracker")} (habits), or rig scope --workspace ${q(path.join(root, "shop"))} mission show habit-tracker (shop)`);
  });

  it("keeps explicit selection exactly as it was", async () => {
    const flag = await run(["--workspace", habits, "mission", "show", "habit-tracker"]);
    expect(flag.exitCode, flag.stderr).toBe(0);
    expect(flag.stderr).toBe("");
    expect(flag.stdout).toContain(`path: ${path.join(habits, "missions", "habit-tracker")}`);

    vi.stubEnv("OPENRIG_WORK_ROOT", habits);
    const env = await run(["mission", "ls"]);
    expect(env.exitCode, env.stderr).toBe(0);
    expect(env.stderr).toBe("");
    expect(env.stdout).toContain("habit-tracker    OPR.99.0.1");

    vi.stubEnv("OPENRIG_WORK_ROOT", "");
    const full = await run(["mission", "show", path.join(habits, "missions", "habit-tracker")]);
    expect(full.exitCode, full.stderr).toBe(0);
    expect(full.stdout).toContain("Mission: habit-tracker");
    // A mission named by its absolute path is an explicit target: no other project is listed, not even its own as "not used".
    expect(full.stderr).not.toContain("Also catalogued");
  });

  it("lists no other project when slice ls --mission or audit --mission is given a mission's absolute path", async () => {
    const abs = path.join(habits, "missions", "habit-tracker");
    const ls = await run(["slice", "ls", "--mission", abs]);
    expect(ls.exitCode, ls.stderr).toBe(0);
    expect(ls.stderr).not.toContain("Also catalogued");
    // audit reads --mission under the selected root, so an absolute one isn't found there; it still lists no other project.
    const audit = await run(["audit", "--mission", abs]);
    expect(audit.stderr).not.toContain("Also catalogued");
  });

  it("creates a mission where mission show then finds it, when the named workspace is a project folder called missions", async () => {
    const plans = path.join(root, "missions");
    writeFile(path.join(plans, "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: plans\nmissions:\n  root: work\n");
    writeFile(path.join(plans, "work", "team-plan", "SPEC.md"), "---\nid: OPR.99.0.5\n---\n# Team plan\n");
    const created = await run(["--workspace", plans, "mission", "create", "demo", "--json"]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout).mission.path).toBe(path.join(plans, "work", "demo"));
    const shown = await run(["--workspace", plans, "mission", "show", "demo"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(shown.stdout).toContain(`path: ${path.join(plans, "work", "demo")}`);
    expect(fs.existsSync(path.join(plans, "demo"))).toBe(false);
  });

  it("lists a catalogued project with no missions tree yet without a select command, since that listing would fall back to the configured root", async () => {
    writeFile(path.join(root, "fresh", "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: fresh\n");
    writeCatalog("  - id: fresh\n    root: ../fresh\n");
    const result = await run(["mission", "ls"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(`Also catalogued, not used here: project fresh at ${path.join(root, "fresh")} (no missions tree yet).\n`);
    expect(result.stderr).not.toContain(`rig scope --workspace ${q(path.join(root, "fresh"))} mission ls`);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a catalogued project whose root can't be reached, as missions not readable, never dropped", async () => {
      const locked = path.join(root, "locked-parent");
      writeFile(path.join(locked, "hidden", "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nid: hidden\n");
      writeFile(path.join(locked, "hidden", "missions", "habit-tracker", "SPEC.md"), "---\nid: OPR.99.0.6\n---\n# Hidden\n");
      writeCatalog("  - id: hidden\n    root: ../locked-parent/hidden\n");
      fs.chmodSync(locked, 0o000);
      try {
        const ls = await run(["mission", "ls"]);
        expect(ls.exitCode, ls.stderr).toBe(0);
        expect(ls.stderr).toContain(`Also catalogued, not used here: project hidden at ${path.join(locked, "hidden")} (missions not readable).\n`);
        const show = await run(["mission", "show", "habit-tracker"]);
        expect(show.exitCode).toBe(1);
        expect(show.stderr).toContain(`${pointer()} Project hidden couldn't be checked: its missions aren't readable.`);
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a project whose missions can't be entered as unchecked, never as having no such mission", async () => {
      const missions = path.join(habits, "missions");
      fs.chmodSync(missions, 0o444);
      try {
        const show = await run(["mission", "show", "habit-tracker"]);
        expect(show.exitCode).toBe(1);
        expect(show.stderr).toContain("Project habits couldn't be checked: its missions aren't readable.");
        expect(show.stderr).not.toContain("It is in catalogued project habits");
        const created = await run(["mission", "create", "habit-tracker", "--json"]);
        expect(created.exitCode, created.stderr).toBe(0);
        expect(JSON.parse(created.stdout).mission.advisories).toContain("Project habits couldn't be checked: its missions aren't readable.");
      } finally {
        fs.chmodSync(missions, 0o755);
      }
    });

  it("suggests a command the shipped rig runs for a mission whose name starts with a dash", async () => {
    writeFile(path.join(habits, "missions", "-dash", "SPEC.md"), "---\nid: OPR.99.0.7\n---\n# Dash\n");
    const lookup = await runReal(["mission", "show", "--", "-dash"]);
    expect(lookup.exitCode).toBe(1);
    const suggested = `rig scope --workspace ${q(habits)} mission show -- -dash`;
    expect(lookup.stderr).toContain(suggested);
    const pasted = await runReal(suggested.replace(/^rig scope /, "").split(" "));
    expect(pasted.exitCode, pasted.stderr).toBe(0);
    expect(pasted.stdout).toContain(`path: ${path.join(habits, "missions", "-dash")}`);
    // Every other name's suggestion is unchanged.
    const plain = await run(["mission", "show", "habit-tracker"]);
    expect(plain.stderr).toContain(route("show habit-tracker"));
  });

  it("adds nothing when a rig's catalog entry selects the project", async () => {
    writeCatalog("    rigs: [team]\n");
    vi.stubEnv("OPENRIG_SESSION_NAME", "builder@team");
    const result = await run(["mission", "ls"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe(`Project habits: ${habits} (selected by rig team)\n`);
    expect(result.stdout).toContain("habit-tracker    OPR.99.0.1");
  });

  it("says when the catalog can't be read instead of reading as nothing elsewhere", async () => {
    writeFile(catalog, "projects: [unclosed\n");
    const ls = await run(["mission", "ls"]);
    expect(ls.exitCode, ls.stderr).toBe(0);
    expect(ls.stderr).toContain(`warning: the project catalog (${catalog}) could not be read, so other catalogued projects are not listed:`);
    const show = await run(["mission", "show", "habit-tracker"]);
    expect(show.exitCode).toBe(1);
    expect(show.stderr).toContain(`The project catalog (${catalog}) could not be read, so other projects were not checked:`);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says when the catalog's folder can't be entered instead of reading as no catalog", async () => {
      const locked = path.join(root, "locked");
      const lockedCatalog = path.join(locked, "workspace.yaml");
      writeFile(lockedCatalog, "schema: openrig.workspace/v0alpha1\nprojects:\n  - id: habits\n    root: ../habits\n");
      vi.stubEnv("OPENRIG_WORKSPACE_CATALOG_PATH", lockedCatalog);
      fs.chmodSync(locked, 0o000);
      try {
        const ls = await run(["mission", "ls"]);
        expect(ls.exitCode, ls.stderr).toBe(0);
        expect(ls.stderr).toContain(`warning: the project catalog (${lockedCatalog}) could not be read, so other catalogued projects are not listed:`);
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    });

  it("keeps today's output when no other catalogued project is involved", async () => {
    fs.rmSync(catalog);
    const ls = await run(["mission", "ls"]);
    expect(ls.stderr).toBe(`Project unbound: ${defaultMissions} (configured missions root)\n`);
    const show = await run(["mission", "show", "habit-tracker"]);
    expect(show.stderr).toContain(`Error: Mission "habit-tracker" not found under ${defaultMissions}.\nCommand did not run.\nList available missions with: rig scope mission ls. For a mission in another workspace, such as a catalog project, select its tree with the parent option: rig scope --workspace <project root> mission <verb> <mission>\n`);
  });
});
