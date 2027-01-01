import { describe, it, expect, vi, beforeEach } from "vitest";
import { skillCommand } from "../src/commands/skill.js";

function makeDeps(auditResponse: { status: number; data: unknown }) {
  const client = {
    get: vi.fn(async () => auditResponse),
    post: vi.fn(async () => ({ status: 200, data: {} })),
  };
  return {
    lifecycleDeps: {
      spawn: vi.fn(),
      fetch: vi.fn(async () => ({ ok: true })),
      kill: vi.fn(() => true),
      readFile: vi.fn(() => JSON.stringify({ pid: 1, port: 3000, db: "t.sqlite", startedAt: new Date().toISOString() })),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: vi.fn(() => true),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 1),
      isProcessAlive: vi.fn(() => true),
    },
    clientFactory: () => client,
  };
}

describe("rig skill audit", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
    process.exitCode = undefined;
  });

  it("mirrorDriftError with totalFindings:0 exits nonzero and does NOT print PASS", async () => {
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true,
        entries: [],
        totalFindings: 0,
        mirrorDriftError: "Mirror source not found: /nonexistent/path",
      },
    });

    const cmd = skillCommand(deps);
    await cmd.parseAsync(["node", "rig", "audit"]);

    expect(process.exitCode).toBe(1);
    expect(logs.some((l) => l.includes("MIRROR DRIFT CHECK UNAVAILABLE"))).toBe(true);
    expect(logs.some((l) => l.includes("FAIL"))).toBe(true);
    expect(logs.some((l) => l.includes("PASS"))).toBe(false);
  });

  it("mirrorDriftError in JSON mode exits nonzero", async () => {
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true,
        entries: [],
        totalFindings: 0,
        mirrorDriftError: "rsync not available",
      },
    });

    const cmd = skillCommand(deps);
    await cmd.parseAsync(["node", "rig", "audit", "--json"]);

    expect(process.exitCode).toBe(1);
    expect(logs.some((l) => l.includes("mirrorDriftError"))).toBe(true);
  });

  it("a skipped mirror drift check (installed package) is informational: prints SKIPPED and PASS, exits 0", async () => {
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true,
        entries: [],
        totalFindings: 0,
        mirrorDriftSkipped: "Mirror drift check skipped: no scripts/mirror-skills.mjs under /pkg; it runs only in an OpenRig source checkout",
      },
    });

    const cmd = skillCommand(deps);
    await cmd.parseAsync(["node", "rig", "audit"]);

    expect(process.exitCode).toBeUndefined();
    expect(logs.some((l) => l.includes("MIRROR DRIFT CHECK SKIPPED"))).toBe(true);
    expect(logs.some((l) => l.includes("FAIL"))).toBe(false);
    expect(logs.some((l) => l.includes("PASS"))).toBe(true);
  });

  it("names each skill file it couldn't index, with the parser's reason, in the text output, and still passes and exits 0", async () => {
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true,
        entries: [],
        totalFindings: 0,
        rejected: [{ path: "/h/.openrig/state/seats/r/dev.impl/codex/skills/tour-guide",
          reason: "frontmatter YAML parse error: Nested mappings are not allowed in compact mappings\n\ndescription: folders with tour: true\n             ^\n" }],
      },
    });

    await skillCommand(deps).parseAsync(["node", "rig", "audit"]);

    expect(logs.some((l) => l.startsWith("NOT INDEXED (OpenRig couldn't read these skill files"))).toBe(true);
    expect(logs).toContain("  /h/.openrig/state/seats/r/dev.impl/codex/skills/tour-guide");
    expect(logs).toContain("    reason: frontmatter YAML parse error: Nested mappings are not allowed in compact mappings");
    expect(logs.some((l) => l.includes("PASS"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("discussion #5420: lists each seat's skills compared with its spec today, outside the findings, so the result and exit code don't change", async () => {
    const comparison = {
      spec: { read: true },
      skills: [
        { id: "tdd", declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "behind_source", loaded: "unknown", notes: [] },
        { id: "aws", declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "absent", loaded: "unknown", notes: [] },
        { id: "ghost", declared: "declared", declaredBy: "agent_spec", resolved: "unresolved", projected: "absent", loaded: "unknown", notes: ["its source /a/ghost can't be read (ENOENT)"] },
        { id: "old", declared: "not_declared", resolved: "not_declared", projected: "current", loaded: "unknown", notes: [] },
      ],
      declaredNotProjected: ["aws", "ghost"],
      noLongerDeclared: { openrigs: ["old"], kept: [] },
      loadedNote: "Claude Code reads this seat's skills from its own plugin folder; OpenRig can't see which ones it loaded",
    };
    const deps = makeDeps({ status: 200, data: { ok: true, entries: [], totalFindings: 0, seats: [{ session: "dev-impl@team", runtime: "claude-code", comparison }] } });
    await skillCommand(deps).parseAsync(["node", "rig", "audit"]);
    expect(logs).toContain("SEATS (each skill declared, resolved, projected and loaded; reported, not counted as findings):");
    expect(logs).toContain(`  dev-impl@team (claude-code): 3 declared, 1 of them projected; loaded: ${comparison.loadedNote}`);
    expect(logs).toContain("    declared but not projected: aws, ghost");
    expect(logs).toContain("    declared but not resolved: ghost");
    expect(logs).toContain("    behind their source: tdd (rig skill loadout --seat dev-impl@team --apply takes today's copy of each skill folder; a skill installed as a single file isn't brought up that way)");
    expect(logs).toContain("    no longer declared (rig skill loadout --seat dev-impl@team --apply removes OpenRig's unchanged copy): old");
    expect(logs.some((l) => l.includes("PASS"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("discussion #5420: a seat whose records can't all be read says so, lists what reads projected unknown, and names what only its stored selection selects", async () => {
    const row = (id: string, rest: Record<string, unknown>) => ({ id, loaded: "unknown", notes: [], ...rest });
    const comparison = {
      spec: { read: true },
      skills: [row("tdd", { declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "unknown" }),
        row("retro", { declared: "not_declared", resolved: "not_declared", projected: "absent" })],
      declaredNotProjected: [], noLongerDeclared: { openrigs: [], kept: [] },
      projections: { read: false, reason: "/s/skill-projections.json is missing" },
      storedSelection: { state: "read", selected: ["retro"], notDeclared: ["retro"] },
      loadedNote: "Claude Code reads this seat's skills from its own plugin folder; OpenRig can't see which ones it loaded",
    };
    const unread = { ...comparison, skills: [], projections: { read: true }, storedSelection: { state: "unreadable", reason: "/t/skill-loadout.json: not a selection record" } };
    const deps = makeDeps({ status: 200, data: { ok: true, entries: [], totalFindings: 0,
      seats: [{ session: "dev-impl@team", runtime: "claude-code", comparison }, { session: "qa@team", runtime: "codex", comparison: unread }] } });
    await skillCommand(deps).parseAsync(["node", "rig", "audit"]);
    expect(logs).toContain("    OpenRig's record of the skill files it wrote here can't be used (/s/skill-projections.json is missing); a copy only it could vouch for reads projected unknown");
    expect(logs).toContain("    projected unknown (OpenRig's record of them can't be used): tdd");
    expect(logs).toContain("    in the stored selection, not declared today: retro");
    expect(logs).toContain("    the seat's stored selection can't be read (/t/skill-loadout.json: not a selection record), so it isn't compared with today's spec");
    expect(process.exitCode).toBeUndefined();
  });

  it("clean audit with no mirrorDriftError prints PASS and exits 0", async () => {
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true,
        entries: [],
        totalFindings: 0,
      },
    });

    const cmd = skillCommand(deps);
    await cmd.parseAsync(["node", "rig", "audit"]);

    expect(process.exitCode).toBeUndefined();
    expect(logs.some((l) => l.includes("PASS"))).toBe(true);
  });

  it("the human output closes by saying the audit doesn't judge refresh safety and naming the read-only loadout check, on PASS and FAIL", async () => {
    for (const data of [{ ok: true, entries: [], totalFindings: 0 }, { ok: true, entries: [], totalFindings: 0, mirrorDriftError: "x" }]) {
      logs.length = 0;
      await skillCommand(makeDeps({ status: 200, data })).parseAsync(["node", "rig", "audit"]);
      expect(logs.at(-1)).toContain("doesn't say whether that's safe");
      expect(logs.at(-1)).toContain("rig skill loadout --runtime <claude-code|codex|omp-tui> --cwd <target> --project-root <project> --json");
    }
  });

  it("--help says what stale means, that the audit doesn't judge refresh safety, and which read-only check does", () => {
    const audit = skillCommand(makeDeps({ status: 200, data: {} })).commands.find((c) => c.name() === "audit")!;
    let help = "";
    audit.configureOutput({ writeOut: (s) => { help += s; } });
    audit.outputHelp();
    expect(help).toContain('"stale" is a date finding');
    expect(help).toContain("whether a copy is safe to refresh or overwrite");
    expect(help).toContain("rig skill loadout --runtime <claude-code|codex|omp-tui> --cwd <target> --project-root <project> --json");
    expect(help).toContain("which leaves any difference unknown");
    expect(help).toContain("its origin stays unknown");
  });
});
