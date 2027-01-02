// OPR.0.7.0.13 (B): the seat mode of `rig skill loadout`. It never changes folder mode, never guesses a seat, and
// describes delivery only by the transport's evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { skillCommand } from "../src/commands/skill.js";
import { seatSkillStatesLines, seatSkillStatesSummary, type SeatSkillStatesView } from "../src/seat-skill-states-lines.js";

function makeDeps(get: { status: number; data: unknown }, post: { status: number; data: unknown } = { status: 200, data: {} }) {
  const client = { get: vi.fn(async () => get), post: vi.fn(async () => post) };
  return {
    client,
    deps: {
      lifecycleDeps: {
        spawn: vi.fn(), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
        readFile: vi.fn(() => JSON.stringify({ pid: 1, port: 3000, db: "t.sqlite", startedAt: new Date().toISOString() })),
        writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => true), mkdirp: vi.fn(), openForAppend: vi.fn(() => 1), isProcessAlive: vi.fn(() => true),
      },
      clientFactory: () => client,
    },
  };
}

const inspection = {
  seat: { sessionName: "dev-impl@team", runtime: "codex" }, storage: "/home/x/.openrig/state/seats/r/dev.impl/codex",
  skills: [{ id: "queue-handoff", trigger: "Use when handing work to another seat.", path: "/home/x/.openrig/state/seats/r/dev.impl/codex/skills/queue-handoff/SKILL.md" }],
  catalogDigest: "abc", occupant: "gen-1", delivery: null,
};

describe("rig skill loadout --seat", () => {
  let logs: string[];
  let errors: string[];
  let session: string | undefined;
  beforeEach(() => {
    logs = []; errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
    process.exitCode = undefined;
    session = process.env["OPENRIG_SESSION_NAME"];
  });
  afterEach(() => {
    if (session === undefined) delete process.env["OPENRIG_SESSION_NAME"]; else process.env["OPENRIG_SESSION_NAME"] = session;
    vi.restoreAllMocks();
  });

  it("`self` is this shell's own seat, read-only by default, listing each skill's trigger and path", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const { deps, client } = makeDeps({ status: 200, data: inspection });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(client.get).toHaveBeenCalledWith("/api/skills/seat?session=dev-impl%40team");
    expect(client.post).not.toHaveBeenCalled();
    expect(logs).toContain("skill       queue-handoff: Use when handing work to another seat.");
    expect(logs.some((l) => l.includes("read-only"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [{ id: "openrig-seat-router", path: "/s/skills/openrig-seat-router/SKILL.md", written: true }, { state: "unasked" },
      "router      openrig-seat-router: /s/skills/openrig-seat-router/SKILL.md", "bootstrap   off: not asked yet (skills.router_line.enabled)"],
    [{ id: "openrig-seat-router", path: "/s/r/SKILL.md", written: false, kept: "edited" }, { state: "no", by: "saved" },
      "router      openrig-seat-router: /s/r/SKILL.md (kept as it is: it differs from what OpenRig wrote)", "bootstrap   off: the person's saved no (skills.router_line.enabled)"],
    [{ id: "openrig-seat-router", path: "/s/r/SKILL.md", written: false }, { state: "yes", by: "saved" },
      "router      openrig-seat-router: /s/r/SKILL.md (not written yet)", "bootstrap   on: the person's saved yes (skills.router_line.enabled)"],
    [null, { state: "yes", by: "environment" }, null, "bootstrap   on: set by the environment, not the person's saved answer (skills.router_line.enabled)"],
  ])("OPR.0.7.0.13 (router): reports the router and the bootstrap line's recorded choice apart (%#)", async (router, bootstrapLine, routerLine, lineLine) => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const { deps } = makeDeps({ status: 200, data: { ...inspection, router, bootstrapLine } });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    if (routerLine) expect(logs).toContain(routerLine);
    expect(logs).toContain(lineLine);
  });

  it("#3245: says the router is a file to read when the seat loads no plugin", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const router = { id: "openrig-seat-router", path: "/s/r/SKILL.md", written: true };
    const { deps } = makeDeps({ status: 200, data: { ...inspection, router: { ...router, readAsFile: true }, bootstrapLine: null } });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    const line = "            a file to read, not an installed skill: launch.claude_sideload is off, so this seat loads no plugin";
    expect(logs).toContain(line);
    logs.length = 0;
    await skillCommand(makeDeps({ status: 200, data: { ...inspection, router, bootstrapLine: null } }).deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(logs).not.toContain(line);
  });

  describe("a skill file OpenRig couldn't index is named with the parser's reason, never silently missing", () => {
    const bad = { path: "/s/skills/tour-guide/SKILL.md", reason: "frontmatter YAML parse error: Nested mappings are not allowed in compact mappings at line 2, column 14" };
    const unread = { path: "/s/skills/locked/SKILL.md", reason: "SKILL.md read error: EACCES: permission denied" };
    const show = async (data: unknown, json = false) => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const { deps } = makeDeps({ status: 200, data });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", ...(json ? ["--json"] : [])]);
    };

    it("beside the skills it read, and without changing the exit code", async () => {
      await show({ ...inspection, rejected: [bad] });
      expect(logs).toContain("skill       queue-handoff: Use when handing work to another seat.");
      expect(logs).toContain(`not indexed ${bad.path}`);
      expect(logs).toContain(`            ${bad.reason}`);
      expect(logs.some((l) => l.includes("they're unchanged, and the seat's harness may still load them"))).toBe(true);
      expect(logs.some((l) => l.startsWith("skills      none"))).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });

    it("when every file was rejected, says none were indexed and why, not an empty list", async () => {
      await show({ ...inspection, skills: [], rejected: [bad, unread] });
      expect(logs).toContain("skills      none indexed: OpenRig couldn't read any of the 2 skill files below");
      expect(logs).toContain(`not indexed ${unread.path}`);
      expect(logs).toContain(`            ${unread.reason}`);
      expect(process.exitCode).toBeUndefined();
    });

    it("an empty storage says so, with nothing named", async () => {
      await show({ ...inspection, skills: [], rejected: [] });
      expect(logs).toContain("skills      none in this seat's storage");
      expect(logs.some((l) => l.startsWith("not indexed"))).toBe(false);
    });

    it("--json carries the daemon's rejected list as it is", async () => {
      await show({ ...inspection, rejected: [bad] }, true);
      expect(JSON.parse(logs.join("\n")).rejected).toEqual([bad]);
    });
  });

  it("OPR.0.7.0.9: prints what the seat's launch passes of its own additions, and any copy missing or refused", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const launchAdditions = { agent: "openrig:reviewer", agentPromptReplacesDefault: true, appendSystemPromptFile: "/s/additions/system-prompt.md", pluginDirs: ["/s/additions/plugins/review"],
      missing: ["/s/additions/plugins/gone"], refused: ["/s/additions/x can't be read back"] };
    const { deps } = makeDeps({ status: 200, data: { ...inspection, launchAdditions } });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(logs).toContain("agent       openrig:reviewer (--agent; its prompt replaces Claude's default system prompt)");
    expect(logs).toContain("prompt      /s/additions/system-prompt.md (--append-system-prompt-file)");
    expect(logs).toContain("plugin dir  /s/additions/plugins/review (CLAUDE_CODE_PLUGIN_DIRS)");
    expect(logs).toContain("missing     /s/additions/plugins/gone: not passed to the launch");
    expect(logs).toContain("refused     /s/additions/x can't be read back: not passed to the launch");
  });

  it("an older daemon's report, without the router fields, prints as before", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const { deps } = makeDeps({ status: 200, data: inspection });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(logs.some((l) => l.startsWith("router") || l.startsWith("bootstrap") || l.startsWith("agent") || l.startsWith("prompt"))).toBe(false);
  });

  it("#2895 (b): a seat on a runtime without seat skills prints the daemon's note and exits 0, in text and in --json", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const note = "dev-impl@team is a pi-tui seat; seat skills are kept for Claude Code and Codex seats";
    const unsupported = { seat: { sessionName: "dev-impl@team", runtime: "pi-tui" }, unsupported: true, note,
      storage: null, skills: [], catalogDigest: null, occupant: null, delivery: null };
    const { deps } = makeDeps({ status: 200, data: unsupported });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(logs).toEqual([note]);
    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    logs.length = 0;
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--json"]);
    expect(JSON.parse(logs.join("\n"))).toEqual(unsupported);
    expect(process.exitCode).toBeUndefined();
  });

  it("#2895 (b): an unknown session and --apply on a runtime without seat skills still exit 1 with the daemon's error", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "nobody@nowhere";
    const unknown = makeDeps({ status: 404, data: { error: "no OpenRig seat has the session nobody@nowhere" } });
    await skillCommand(unknown.deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(errors).toEqual(["no OpenRig seat has the session nobody@nowhere"]);
    expect(process.exitCode).toBe(1);
    errors.length = 0; process.exitCode = undefined;
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const refused = "dev-impl@team is a pi-tui seat; seat skills are kept for Claude Code and Codex seats";
    const apply = makeDeps({ status: 200, data: {} }, { status: 404, data: { error: refused } });
    await skillCommand(apply.deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(errors).toEqual([refused]);
    expect(process.exitCode).toBe(1);
  });

  it("says plainly that a shell without a seat identity is not an OpenRig seat, and shows no one else's skills", async () => {
    delete process.env["OPENRIG_SESSION_NAME"];
    const { deps, client } = makeDeps({ status: 200, data: inspection });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
    expect(client.get).not.toHaveBeenCalled();
    expect(errors[0]).toMatch(/^not an OpenRig seat: OPENRIG_SESSION_NAME isn't set/);
    expect(process.exitCode).toBe(1);
  });

  it("won't mix seat mode with the folder options, and folder mode still requires --runtime", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const { deps, client } = makeDeps({ status: 200, data: inspection });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--cwd", "/somewhere"]);
    expect(errors[0]).toContain("--seat can't be combined with --cwd");
    expect(client.get).not.toHaveBeenCalled();
    errors.length = 0; process.exitCode = undefined;
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--cwd", "/somewhere"]);
    expect(errors[0]).toContain("required option '--runtime <runtime>' not specified");
    expect(process.exitCode).toBe(1);
  });

  it("--apply reports the disk result and the transport's evidence separately, never as the agent having read it", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const cases: Array<[unknown, string, number | undefined]> = [
      [{ state: "sent", record: { outcome: "rendered-unconfirmed", deliveryId: "seat-skills:gen-1:abc" } }, "rendered-unconfirmed: the text and Enter landed, but the transport couldn't re-confirm it. This is what the transport saw, not the agent reading it.", undefined],
      [{ state: "earlier-attempt-unconfirmed", record: { outcome: "retained", deliveryId: "seat-skills:gen-1:abc" } }, "an earlier attempt for this same list came back retained (seat-skills:gen-1:abc); not resent. Check the seat with: rig capture dev-impl@team", undefined],
      [{ state: "sent", record: { outcome: "failed", deliveryId: "seat-skills:gen-1:abc" }, detail: "session_missing" }, "failed: session_missing", 1],
    ];
    for (const [delivery, expected, exit] of cases) {
      logs.length = 0; process.exitCode = undefined;
      const { deps, client } = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection, disk: { ok: true, receipts: [], removed: [], errors: [] }, delivery } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply", "--wait-for-idle", "5000"]);
      expect(client.post).toHaveBeenCalledWith("/api/skills/seat/apply", { session: "dev-impl@team", waitForIdleMs: 5000 }, { timeoutMs: 10000 });
      expect(logs).toContain("on disk     reconciled");
      expect(logs.some((l) => l.includes(expected)), expected).toBe(true);
      expect(process.exitCode).toBe(exit);
    }
  });

  it("#5420: --apply names the declared skills added, refreshed or kept, and says when the seat's spec couldn't be read today", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const kept = "Apply: kept /s/skills/notes: /s/skills/notes/SKILL.md was edited; it is declared today, but an edit is never overwritten";
    const delivery = { state: "not-sent", reason: "the seat has no running occupant to send to" };
    const today = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection, delivery,
      disk: { ok: true, selection: "reconciled", receipts: [], removed: [], errors: [], declared: { added: ["aws"], refreshed: ["tdd"], kept: [kept] } } } });
    await skillCommand(today.deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(logs).toContain("added       aws (declared in the seat's spec today)");
    expect(logs).toContain("refreshed   tdd (brought up to its source; it was as OpenRig wrote it)");
    expect(logs).toContain(kept);
    expect(logs).toContain("on disk     reconciled");
    expect(logs.some((l) => l.startsWith("spec "))).toBe(false);
    logs.length = 0;
    const stored = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection, delivery, todayUnavailable: "dev.impl has no launch recipe",
      disk: { ok: true, selection: "none", receipts: [], removed: [], errors: [] } } });
    await skillCommand(stored.deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(logs).toContain("spec        couldn't be read today (dev.impl has no launch recipe); the stored selection was applied");
    expect(logs).toContain("on disk     no stored selection");
    expect(process.exitCode).toBeUndefined();
  });

  describe("discussion #5420: each skill's declared, resolved, projected and loaded states, apart", () => {
    const row = (id: string, rest: Record<string, unknown>) => ({ id, folder: `/s/skills/${id}`, notes: [], loaded: "unknown", ...rest });
    const comparison = {
      spec: { read: true },
      skills: [
        row("tdd", { declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "current" }),
        row("aws", { declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "absent" }),
        row("queue-handoff", { declared: "declared", declaredBy: "loadout", resolved: "resolved", projected: "behind_source" }),
        row("old", { declared: "not_declared", resolved: "not_declared", projected: "current" }),
        row("mine", { declared: "not_declared", resolved: "not_declared", projected: "not_openrigs", notes: ["/s/skills/mine/SKILL.md is not a file OpenRig wrote"] }),
      ],
      declaredNotProjected: ["aws"],
      noLongerDeclared: { openrigs: ["old"], kept: [{ id: "mine", why: "/s/skills/mine/SKILL.md is not a file OpenRig wrote" }] },
      loadedNote: "a Codex agent reads its skills from the list it's sent; OpenRig sees only the transport's delivery, not what the agent read",
    };

    it("the read-only form prints each state per skill, names a declared skill that isn't projected and what an apply would remove, and never says loaded", async () => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const { deps, client } = makeDeps({ status: 200, data: { ...inspection, comparison } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
      expect(client.post).not.toHaveBeenCalled();
      expect(logs).toContain("  tdd: declared (agent spec), resolved, projected current (OpenRig's copy, as its source is now), loaded unknown");
      expect(logs).toContain("  queue-handoff: declared (loadout), resolved, projected behind its source (OpenRig's copy), loaded unknown");
      expect(logs).toContain("  old: not declared, projected current (OpenRig's copy, as its source is now), loaded unknown");
      expect(logs).toContain("    /s/skills/mine/SKILL.md is not a file OpenRig wrote");
      expect(logs).toContain("not projected aws: declared today, but not in this seat's storage; rig skill loadout --seat dev-impl@team --apply copies it in when its source is a skill folder, not a single file");
      expect(logs).toContain("would remove old (no longer declared; OpenRig's copy, unchanged): rig skill loadout --seat dev-impl@team --apply removes it");
      expect(logs).toContain("kept        mine (no longer declared): /s/skills/mine/SKILL.md is not a file OpenRig wrote");
      expect(logs).toContain(`loaded      ${comparison.loadedNote}`);
      expect(logs.some((l) => /loaded (yes|true)\b/.test(l))).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });

    it("a skill installed from a single file, declared and absent or behind: no line promises the apply copies or refreshes it, and the apply's own warning for it is printed", async () => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const single = { ...comparison, declaredNotProjected: ["one-file"], noLongerDeclared: { openrigs: [], kept: [] },
        skills: [row("one-file", { declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "absent" }),
          row("onboard", { declared: "declared", declaredBy: "startup_file", resolved: "resolved", projected: "behind_source" })] } as unknown as SeatSkillStatesView;
      const lines = [...seatSkillStatesLines(single, "dev-impl@team"), ...seatSkillStatesSummary("dev-impl@team", "codex", single)];
      expect(lines).toContain("not projected one-file: declared today, but not in this seat's storage; rig skill loadout --seat dev-impl@team --apply copies it in when its source is a skill folder, not a single file");
      expect(lines).toContain("    behind their source: onboard (rig skill loadout --seat dev-impl@team --apply takes today's copy of each skill folder; a skill installed as a single file isn't brought up that way)");
      expect(lines.filter((line) => /--apply (copies it in|brings OpenRig's copies up)\)?$/.test(line))).toEqual([]);
      // The apply itself names a single-file source it didn't copy, and that line is printed as the daemon wrote it.
      const warning = "Apply: one-file is declared today, but its source /a/one-file.md is a single file, and this step brings up only skill folders; its saved copy is kept";
      const { deps } = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection: { ...inspection, comparison: single },
        delivery: { state: "not-sent", reason: "the seat has no running occupant to send to" },
        disk: { ok: true, selection: "reconciled", receipts: [], removed: [], errors: [], declared: { added: [], refreshed: [], kept: [warning], noLongerDeclared: { removed: [], kept: [] } } } } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
      expect(logs).toContain(warning);
      expect(process.exitCode).toBeUndefined();
    });

    it("says when a record it compares with can't be used, prints a copy it can't vouch for as projected unknown, and names a skill only the stored selection still selects", async () => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const stored = "the seat's stored selection (skill-loadout.json) still selects it; today's spec doesn't declare it";
      const unsure = { ...comparison,
        projections: { read: false, reason: "/s/skill-projections.json is missing" },
        storedSelection: { state: "read", selected: ["queue-handoff", "retro"], notDeclared: ["retro"] },
        skills: [row("tdd", { declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "unknown",
          notes: ["whether /s/skills/tdd is OpenRig's copy can't be told: a record of the files OpenRig wrote there can't be used (/s/skill-projections.json is missing)"] }),
        row("retro", { declared: "not_declared", resolved: "not_declared", projected: "absent", notes: [stored] })] };
      const { deps } = makeDeps({ status: 200, data: { ...inspection, comparison: unsure } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
      expect(logs).toContain("record      OpenRig's record of the skill files it wrote here can't be used (/s/skill-projections.json is missing); a copy only it could vouch for reads projected unknown");
      expect(logs).toContain("  tdd: declared (agent spec), resolved, projected unknown (OpenRig's record of it can't be used), loaded unknown");
      expect(logs).toContain("  retro: not declared, projected absent, loaded unknown");
      expect(logs).toContain(`    ${stored}`);
      expect(logs).toContain("stored      retro: the seat's stored selection still selects it, but today's spec doesn't declare it");
      // A stored selection that is missing or can't be read is said, never compared as if it were empty.
      for (const [state, said] of [["none", "the seat has no stored selection"], ["unreadable", "the seat's stored selection can't be read"]] as const) {
        logs.length = 0;
        const reason = state === "none" ? "/s/skill-loadout.json is missing" : "/s/skill-loadout.json: not a selection record";
        const { deps: d } = makeDeps({ status: 200, data: { ...inspection, comparison: { ...comparison, storedSelection: { state, reason } } } });
        await skillCommand(d).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
        expect(logs).toContain(`stored      ${said} (${reason}), so it isn't compared with today's spec`);
      }
      // Both records read: no line about them.
      logs.length = 0;
      const { deps: read } = makeDeps({ status: 200, data: { ...inspection, comparison: { ...comparison, projections: { read: true },
        storedSelection: { state: "read", selected: ["queue-handoff"], notDeclared: [] } } } });
      await skillCommand(read).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
      expect(logs.some((l) => l.startsWith("record ") || l.startsWith("stored "))).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });

    it("says when the seat's spec couldn't be read, and that declared and resolved are then unknown", async () => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const unread = { ...comparison, spec: { read: false, reason: "dev.impl has no launch recipe" }, declaredNotProjected: [], noLongerDeclared: { openrigs: [], kept: [] },
        skills: [row("tdd", { declared: "unknown", resolved: "unknown", projected: "current" })] };
      const { deps } = makeDeps({ status: 200, data: { ...inspection, comparison: unread } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self"]);
      expect(logs).toContain("spec        couldn't be read today (dev.impl has no launch recipe); declared and resolved are unknown");
      expect(logs).toContain("  tdd: declared unknown, resolved unknown, projected current (OpenRig's copy, as its source is now), loaded unknown");
    });

    it("--apply prints a skill no longer declared that it removed as it prints a deselected one, and a copy it kept, once each", async () => {
      process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
      const delivery = { state: "not-sent", reason: "a Claude seat reads its skills from its own plugin; nothing is sent to the running session" };
      const after = { ...comparison, skills: comparison.skills.filter((s) => s.id !== "old"), noLongerDeclared: { openrigs: [], kept: comparison.noLongerDeclared.kept } };
      const { deps } = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection: { ...inspection, comparison: after }, delivery,
        disk: { ok: true, selection: "reconciled", receipts: [], removed: ["old"], errors: [],
          declared: { added: ["aws"], refreshed: [], kept: [], noLongerDeclared: { removed: ["old"], kept: [{ id: "mine", why: "/s/skills/mine/SKILL.md is not a file OpenRig wrote" }] } } } } });
      await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
      expect(logs.filter((l) => l === "removed     old (deselected, owned, unchanged)")).toHaveLength(1);
      expect(logs.filter((l) => l === "kept        mine (no longer declared): /s/skills/mine/SKILL.md is not a file OpenRig wrote")).toHaveLength(1);
      expect(logs.some((l) => l.startsWith("would remove"))).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });
  });

  it.each([60000, 600000])("waits past five seconds through the real client, in one %ims request", async (waitMs) => {
    vi.useFakeTimers();
    try {
      const response = { inspection, disk: { ok: true, receipts: [], removed: [], errors: [] },
        delivery: { state: "sent", record: { outcome: "delivered", deliveryId: "done" } } };
      const reply = ((_url, init) => new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(response)), 6000);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
      })) as typeof fetch;
      const fetchImpl = vi.fn(reply);
      const longFetchImpl = vi.fn(reply);
      const client = new DaemonClient("http://fixture.invalid", { sessionName: "", fetchImpl, longFetchImpl });
      vi.spyOn(client, "assertLocalOwner").mockResolvedValue();
      const { deps } = makeDeps({ status: 200, data: inspection });
      const outcome = skillCommand({ ...deps, clientFactory: () => client })
        .parseAsync(["node", "rig", "loadout", "--seat", "dev-impl@team", "--apply", "--wait-for-idle", String(waitMs), "--json"])
        .then(() => "completed", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(6001);
      expect(await outcome).toBe("completed");
      const selected = waitMs >= 300000 ? longFetchImpl : fetchImpl;
      const other = waitMs >= 300000 ? fetchImpl : longFetchImpl;
      expect(selected).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      expect(JSON.parse(String(selected.mock.calls[0]![1]!.body))).toEqual({ session: "dev-impl@team", waitForIdleMs: waitMs });
      expect(JSON.parse(logs.at(-1)!)).toEqual(response);
    } finally { vi.useRealTimers(); }
  });

  it.each([60000, 600000])("bounds the %ims wait with a five-second response margin and never repeats an apply", async (waitMs) => {
    const response = { inspection, disk: { ok: true, receipts: [], removed: [], errors: [] },
      delivery: { state: "sent", record: { outcome: "failed", deliveryId: "busy" }, transportOutcome: "failed", detail: "wait_for_idle_timeout" } };
    const { deps, client } = makeDeps({ status: 200, data: inspection }, { status: 200, data: response });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "dev-impl@team", "--apply", "--wait-for-idle", String(waitMs), "--json"]);
    expect(client.post).toHaveBeenCalledExactlyOnceWith("/api/skills/seat/apply", { session: "dev-impl@team", waitForIdleMs: waitMs }, { timeoutMs: waitMs + 5000 });
    expect(JSON.parse(logs.at(-1)!)).toEqual(response);
  });

  it("--resend asks the daemon to send again, only with --apply, and an undelivered earlier attempt says how", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const failed = { state: "earlier-attempt-unconfirmed", record: { outcome: "failed", deliveryId: "seat-skill-list:n:gen-1:abc:1" } };
    const { deps, client } = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection, disk: { ok: true, selection: "reconciled", receipts: [], removed: [], errors: [] }, delivery: failed } });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(logs.some((l) => l.includes("then add --resend to send it again"))).toBe(true);
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply", "--resend"]);
    expect(client.post).toHaveBeenLastCalledWith("/api/skills/seat/apply", { session: "dev-impl@team", resend: true }, undefined);
    client.post.mockClear();
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--resend"]);
    expect(errors).toContain("--resend needs --apply");
    expect(client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("names an unreadable stored selection and an attempt in flight", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@team";
    const { deps } = makeDeps({ status: 200, data: inspection }, { status: 409, data: { inspection,
      disk: { ok: false, selection: "unreadable", receipts: [], removed: [], errors: ["skill-loadout.json: Unexpected end of JSON input"] },
      delivery: { state: "not-sent", reason: "the seat's stored selection couldn't be read, so nothing was reconciled or sent" } } });
    await skillCommand(deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(logs).toContain("on disk     not reconciled: the stored selection couldn't be read");
    expect(process.exitCode).toBe(1);
    logs.length = 0;
    const inFlight = makeDeps({ status: 200, data: inspection }, { status: 200, data: { inspection, disk: { ok: true, selection: "reconciled", receipts: [], removed: [], errors: [] },
      delivery: { state: "attempt-in-flight", record: { outcome: "in-flight", deliveryId: "seat-skill-list:n:gen-1:abc:1" } } } });
    await skillCommand(inFlight.deps).parseAsync(["node", "rig", "loadout", "--seat", "self", "--apply"]);
    expect(logs.some((l) => l.includes("an attempt for this same list is in flight"))).toBe(true);
  });
});
