import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { operationalLaunchArgs, teamRosterEditRules } from "../src/adapters/kernel-authority.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { codexCommandResumeToken } from "../src/domain/native-process-lineage.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const dbs: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.unstubAllEnvs(); });
function fixture(runtime: string, name = "workshop") {
  vi.stubEnv("OPENRIG_YOLO", "0");
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(db), rig = rigRepo.createRig(name);
  const node = rigRepo.addNode(rig.id, "dev.builder", { runtime, cwd: "/inert/project" });
  const store = new NativePermissionStore(db), registry = new SessionRegistry(db);
  const session = registry.registerSession(node.id, `dev-builder@${name}`);
  const binding = { id: "binding", nodeId: node.id, cwd: "/inert/project", tmuxSession: session.sessionName,
    launchPosture: "floor" } as NodeBinding;
  return { db, rigRepo, rig, node, store, registry, session, binding };
}

describe.each(["omp", "omp-tui"])("%s approval policy", runtime => {
  it.each(["kernel", "workshop"])("keeps the floor in %s unless a policy is configured", rigName => {
    const { store, node, rig, rigRepo, binding } = fixture(runtime, rigName);
    vi.stubEnv("OPENRIG_YOLO", "1");

    expect(store.apply(binding, runtime)).toMatchObject({ kernelAuthority: false, launchPosture: "floor" });
    expect(store.resolve(node.id, runtime)).toMatchObject({
      effectiveMode: "always-ask", source: "system_default", launchPosture: "floor",
    });

    rigRepo.setRigPermissionPolicy(rig.id, "builtin:yolo");
    expect(store.resolve(node.id, runtime)).toMatchObject({
      effectiveMode: "yolo", source: "rig_spec", launchPosture: "full_bypass",
    });

    rigRepo.setNodePermissionPolicy(node.id, "builtin:locked");
    expect(store.resolve(node.id, runtime)).toMatchObject({
      effectiveMode: "always-ask", source: "member_spec", launchPosture: "floor",
    });
  });
});

function transport() {
  const send = vi.fn(async () => ({ ok: false as const, message: "inert boundary" }));
  const tmux = { sendShellCommand: send, sendText: send } as unknown as TmuxAdapter;
  const fsOps = { readFile: () => { throw new Error("missing"); }, exists: () => false,
    writeFile: vi.fn(() => { throw new Error("unexpected permission file write"); }), mkdirp: vi.fn(), copyFile: vi.fn() };
  const prepareTeamWorkspace = vi.fn(() => ["/configured/work space", "/configured/shared/rigs/workshop/state/dev"]);
  return { send, tmux, fsOps, prepareTeamWorkspace };
}
function assertDefault(cmd: string, runtime: string) {
  if (runtime === "claude-code") {
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, launchPosture: "floor" });
    expect(cmd, "team settings must reach the native command").toContain(args.map(arg => ` ${shellQuote(arg)}`).join(""));
    const settings = JSON.parse(args[1]);
    expect(Object.keys(settings)).toEqual(["permissions", "hooks"]);
    expect(settings.permissions.allow).toContain("Bash(rig:*)");
    expect(settings.permissions.allow).toContain("Bash(npm test:*)");
    expect(settings.permissions.allow).not.toContain("Bash(tmux:*)");
    expect(settings.permissions.allow).not.toContain("Bash(node:*)");
    expect(settings.permissions.ask).toBeUndefined();
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("claude-team-permissions.cjs");
    expect(settings.permissions.deny).toBeUndefined();
    expect(cmd).toContain("--permission-mode acceptEdits");
  } else {
    expect(cmd, "configured workspace must reach native command").toContain("--add-dir '/configured/work space'");
    expect(cmd).toContain("--add-dir '/configured/shared/rigs/workshop/state/dev'");
    expect(cmd).toContain("-s workspace-write");
    expect(cmd).not.toContain("-a never");
    expect(cmd).not.toContain("danger-full-access");
  }
}
describe("team launch permission defaults", () => {
  for (const runtime of ["claude-code", "codex"]) for (const mode of ["fresh", "resume", "fork"] as const) for (const policy of [null, "builtin:standard", "builtin:open"]) {
    it(`${runtime} ${mode}${policy ? ` with ${policy} recorded` : ""}: default reaches real launch command without permission files`, async () => {
      const f = fixture(runtime), t = transport();
      if (policy) f.db.prepare("UPDATE rigs SET permission_policy=? WHERE id=?").run(policy, f.rig.id);
      const b = f.store.apply(f.binding, runtime);
      const adapter = runtime === "claude-code" ? new ClaudeCodeAdapter(t) : new CodexRuntimeAdapter(t);
      await adapter.launchHarness(b, { name: f.session.sessionName,
        ...(mode === "resume" ? { resumeToken: "original" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
      assertDefault(t.send.mock.calls[0]![1], runtime);
      expect(t.fsOps.writeFile).not.toHaveBeenCalled();
      if (runtime === "codex") expect(t.prepareTeamWorkspace).toHaveBeenCalledExactlyOnceWith(f.session.sessionName, true);
    });
  }
  for (const runtime of ["claude-code", "codex"]) {
    it(`${runtime}: authored rig/member choices including none take precedence`, () => {
      const f = fixture(runtime);
      for (const policy of ["none", "builtin:locked", "builtin:yolo", "builtin:auto", "policy/custom.md"]) {
        for (const table of ["rigs", "nodes"]) {
          f.db.prepare(`UPDATE ${table} SET permission_policy=? WHERE id=?`).run(policy, table === "rigs" ? f.rig.id : f.node.id);
          expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
          f.db.prepare(`UPDATE ${table} SET permission_policy=NULL WHERE id=?`).run(table === "rigs" ? f.rig.id : f.node.id);
        }
      }
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
    });
    it(`${runtime}: a recorded standard or open keeps the team default, and the member's own choice decides over the rig's`, () => {
      const f = fixture(runtime);
      const set = (table: "rigs" | "nodes", policy: string | null) =>
        f.db.prepare(`UPDATE ${table} SET permission_policy=? WHERE id=?`).run(policy, table === "rigs" ? f.rig.id : f.node.id);
      for (const policy of ["builtin:standard", "builtin:open"]) {
        for (const table of ["rigs", "nodes"] as const) {
          set(table, policy);
          expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
          set(table, null);
        }
      }
      // A member's locked, none or custom policy wins over the rig's standard; a member's standard wins over the rig's locked.
      set("rigs", "builtin:standard");
      for (const member of ["builtin:locked", "none", "policy/custom.md"]) {
        set("nodes", member);
        expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
      }
      set("rigs", "builtin:locked");
      set("nodes", "builtin:open");
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
      // An explicit seat choice still replaces it.
      f.store.write(f.node.id, { runtime: runtime as "codex" | "claude-code", mode: runtime === "codex" ? "floor" : "plan" }, "person", "selected");
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
    });
    it(`${runtime}: an explicit seat choice overrides a stale team marker`, () => {
      const f = fixture(runtime);
      f.store.write(f.node.id, { runtime: runtime as "codex" | "claude-code", mode: runtime === "codex" ? "floor" : "plan" }, "person", "selected");
      expect(f.store.apply({ ...f.binding, teamPermissionDefault: true } as NodeBinding, runtime)).toMatchObject({ teamPermissionDefault: false });
      f.store.write(f.node.id, null, "person", "inherit");
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
    });
    it(`${runtime}: startup derives the default before launch`, async () => {
      const f = fixture(runtime);
      const launchHarness = vi.fn(async (_binding: NodeBinding) => ({ ok: false as const, error: "inert boundary" }));
      const adapter = { runtime, project: async () => ({ projected: [], skipped: [], failed: [] }),
        deliverStartup: async () => ({ delivered: [], failed: [] }), launchHarness } as unknown as RuntimeAdapter;
      const orchestrator = new StartupOrchestrator({ db: f.db, sessionRegistry: f.registry, eventBus: new EventBus(f.db), tmuxAdapter: {} as TmuxAdapter });
      await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id, binding: f.binding,
        adapter, plan: { entries: [] } as never, resolvedStartupFiles: [], startupActions: [] });
      expect(launchHarness.mock.calls[0]![0]).toMatchObject({ teamPermissionDefault: true, kernelAuthority: false });
    });
    it(`${runtime}: legacy restore reaches the same real command`, async () => {
      const f = fixture(runtime), t = transport();
      const actual = runtime === "codex" ? new CodexResumeAdapter(t.tmux, t) : new ClaudeResumeAdapter(t.tmux);
      const resume = (...args: unknown[]) => (actual.resume as (...args: unknown[]) => unknown)(...args);
      const ctx = { db: f.db, rigRepo: f.rigRepo, sessionRegistry: f.registry,
        claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
      await (RestoreOrchestrator.prototype as any).attemptResume.call(ctx, f.node.id, f.session.sessionName,
        runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor");
      assertDefault(t.send.mock.calls[0]![1], runtime);
      if (runtime === "codex") {
        const command = t.send.mock.calls[0]![1];
        // A spaced team workspace must not hide the conversation in an unquoted process line.
        expect(codexCommandResumeToken(command.replace(/'/g, ""))).toBe("original");
        expect(command).toContain("resume 'original' --add-dir '/configured/work space' --add-dir '/configured/shared/rigs/workshop/state/dev'");
        expect(t.prepareTeamWorkspace).toHaveBeenCalledExactlyOnceWith(f.session.sessionName, true);
      }
    });
  }
  it("named Codex profiles, kernel, Pi and terminal keep their previous path", () => {
    const f = fixture("codex");
    f.db.prepare("UPDATE nodes SET codex_config_profile='chosen' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, "codex")).toMatchObject({ teamPermissionDefault: false });
    for (const runtime of ["pi", "terminal"]) expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
    const kernel = fixture("codex", "kernel");
    expect(kernel.store.apply(kernel.binding, "codex")).toMatchObject({ teamPermissionDefault: false, kernelAuthority: true, launchPosture: "full_bypass" });
  });
  it("a recorded standard leaves the kernel's seats, a named Codex profile and a Claude seat's own rules as they were", () => {
    for (const runtime of ["codex", "claude-code"]) {
      const kernel = fixture(runtime, "kernel");
      kernel.db.prepare("UPDATE rigs SET permission_policy='builtin:standard' WHERE id=?").run(kernel.rig.id);
      expect(kernel.store.apply(kernel.binding, runtime)).toMatchObject({ teamPermissionDefault: false, kernelAuthority: false });
    }
    const codex = fixture("codex");
    codex.db.prepare("UPDATE rigs SET permission_policy='builtin:standard' WHERE id=?").run(codex.rig.id);
    codex.db.prepare("UPDATE nodes SET codex_config_profile='chosen' WHERE id=?").run(codex.node.id);
    expect(codex.store.apply(codex.binding, "codex")).toMatchObject({ teamPermissionDefault: false });
    // A seat's own native rules may be the policy applied, so they keep their meaning alone.
    const claude = fixture("claude-code");
    claude.db.prepare("UPDATE rigs SET permission_policy='builtin:standard' WHERE id=?").run(claude.rig.id);
    claude.db.prepare("UPDATE nodes SET claude_permissions_json=? WHERE id=?").run(JSON.stringify({ allow: ["Bash(rig ps *)"], deny: [] }), claude.node.id);
    expect(claude.store.apply(claude.binding, "claude-code")).toMatchObject({ teamPermissionDefault: false, claudePermissions: { allow: ["Bash(rig ps *)"] } });
  });
  it("an unavailable default lookup keeps existing behavior", () => {
    const f = fixture("codex"), prepare = f.db.prepare.bind(f.db);
    vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SELECT r.name")) throw new Error("metadata unavailable");
      return prepare(sql);
    });
    expect(f.store.apply(f.binding, "codex")).toMatchObject({ teamPermissionDefault: false, launchPosture: "floor" });
  });
  it("explicit native mode and non-interruptive flags are preserved", () => {
    expect(operationalLaunchArgs("claude-code", { teamPermissionDefault: true, permissionMode: "plan" } as any)).toEqual([]);
    const choice = { teamPermissionDefault: true, launchPosture: "full_bypass", nonInterruptive: true } as any;
    expect(operationalLaunchArgs("claude-code", choice)).toEqual(["--settings", '{"skipDangerousModePermissionPrompt":true}']);
  });
  // A starter or factory lead writes its team's roster (<workspace.root>/rosters/<rig>.json) with its file tool at first start, as
  // its guidance says. The launch itself adds that rule (teamRosterEditRules, #4806): the roster folder's JSON files, as Claude
  // Code's absolute-path rule (//path; Edit covers Write), on the team default only. It replaced this line's wider folder rule in
  // the team's settings list, so those settings carry no Edit or Write rule of their own.
  it("a team's Claude seats may write the team roster under workspace.root, and only there", () => {
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", "/w/space");
    const allow = (choice: Record<string, unknown>) => {
      const args = operationalLaunchArgs("claude-code", { managedCompaction: false, ...choice } as any);
      return (JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions: { allow: string[] } }).permissions.allow;
    };
    const team = allow({ teamPermissionDefault: true, launchPosture: "floor" });
    expect(team.filter((rule) => /^(Edit|Write)\b/.test(rule))).toEqual([]);
    expect(teamRosterEditRules({ teamPermissionDefault: true, launchPosture: "floor" } as any, "/w/space")).toEqual(["Edit(//w/space/rosters/*.json)"]);
    // The kernel keeps its own unscoped Edit and Write, without the team's rule.
    expect(teamRosterEditRules({ kernelAuthority: true } as any, "/w/space")).toEqual([]);
  });
  // Press on by default: an installed Press duty runs through the bundled digests script's own writer
  // operations without a prompt each time. Exactly the daily post's and the front page's draft and write, by the vendored
  // plugin's absolute path, beside the roster rule; never node itself or a wildcard command.
  it("a team's Claude seats may draft and write the Press with the bundled digests script, and nothing wider", () => {
    const home = mkdtempSync(join(tmpdir(), "press-allow-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", "/w/space");
    const plugin = join(home, "plugins", "openrig-core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
    const allow = (choice: Record<string, unknown>) => {
      const args = operationalLaunchArgs("claude-code", { managedCompaction: false, ...choice } as any);
      return (JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions: { allow: string[] } }).permissions.allow;
    };
    const team = () => allow({ teamPermissionDefault: true, launchPosture: "floor" });
    const press = (rules: string[]) => rules.filter((rule) => rule.includes("digests.mjs"));
    // Digests left out (skills.core_leave_out): no script, no rule.
    expect(press(team())).toEqual([]);
    const script = join(plugin, "skills", "digests", "scripts", "digests.mjs");
    mkdirSync(join(plugin, "skills", "digests", "scripts"), { recursive: true });
    writeFileSync(script, "");
    const ops = ["draft post", "write post", "draft journal", "write journal", "draft front-page", "write front-page"];
    // Each operation with its arguments (the duty's `draft post --pod dev`) and bare, as a lead runs one by hand.
    const expected = [...new Set([script, realpathSync(script)])].flatMap((at) => ops.flatMap((op) => [`Bash(node ${at} ${op})`, `Bash(node ${at} ${op} *)`]));
    expect(press(team())).toEqual(expected);
    // Nothing wider: no rule for node itself, as either spelling.
    expect(team().filter((rule) => ["Bash(node:*)", "Bash(node *)", "Bash(node)"].includes(rule))).toEqual([]);
    // The roster rule comes with the launch now (teamRosterEditRules), not this list; the kernel's list is its own.
    expect(team().filter((rule) => /^(Edit|Write)\b/.test(rule))).toEqual([]);
    expect(allow({ kernelAuthority: true }).filter((rule) => expected.includes(rule))).toEqual([]);
    // The session hook leaves these to Claude's own rules (no ask), as it does any other command it doesn't list.
    const hook = createRequire(import.meta.url)(fileURLToPath(new URL("../assets/claude-team-permissions.cjs", import.meta.url)));
    const command = `node ${script} draft post > draft.json`;
    expect(hook.decide(command, hook.teamPolicy(command, {}, () => false))).toBeUndefined();
    const bare = `node ${script} draft post`;
    expect(hook.decide(bare, hook.teamPolicy(bare, {}, () => false))).toBeUndefined();
  });

  // The decisions reader: a team seat reads the person's decisions for its work and cites the one it acts on without a prompt, by the
  // vendored script's absolute path; never node itself, and nothing for the kernel, whose own list already allows node.
  it("a team's Claude seats may read and cite decisions with the bundled decisions script, and nothing wider", () => {
    const home = mkdtempSync(join(tmpdir(), "decisions-allow-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", "/w/space");
    const plugin = join(home, "plugins", "openrig-core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
    const allow = (choice: Record<string, unknown>) => {
      const args = operationalLaunchArgs("claude-code", { managedCompaction: false, ...choice } as any);
      return (JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions: { allow: string[] } }).permissions.allow;
    };
    const team = () => allow({ teamPermissionDefault: true, launchPosture: "floor" });
    const reads = (rules: string[]) => rules.filter((rule) => rule.includes("decisions.mjs"));
    expect(reads(team())).toEqual([]);   // left out: no script, no rule
    const script = join(plugin, "skills", "decisions", "scripts", "decisions.mjs");
    mkdirSync(join(plugin, "skills", "decisions", "scripts"), { recursive: true });
    writeFileSync(script, "");
    const expected = [...new Set([script, realpathSync(script)])].flatMap((at) => [`Bash(node ${at})`, `Bash(node ${at} --json)`, `Bash(node ${at} show *)`, `Bash(node ${at} cite *)`]);
    expect(reads(team())).toEqual(expected);
    expect(team().filter((rule) => ["Bash(node:*)", "Bash(node *)", "Bash(node)"].includes(rule))).toEqual([]);
    expect(allow({ kernelAuthority: true }).filter((rule) => expected.includes(rule))).toEqual([]);
  });

  // A seat in Manual mode (or on any other per-seat mode) leaves the team default, and so its allow list: the decisions reader still runs
  // on every pickup and before every ask, so its four reads come with every Claude launch, as the restore read grants do. Claude Code
  // matches a Bash rule against the command's text without expanding `~`, and agents write the plugin path from `~`, so that spelling
  // is allowed too. Never node itself; nothing added for the kernel (its list allows node) or a launch that skips permissions.
  it("a Claude seat in Manual mode still reads and cites decisions without a prompt, by the absolute or the ~ path, and nothing wider", () => {
    const home = mkdtempSync(join(tmpdir(), "decisions-manual-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENRIG_HOME", join(home, ".openrig"));
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", "/w/space");
    const plugin = join(home, ".openrig", "plugins", "openrig-core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
    const script = join(plugin, "skills", "decisions", "scripts", "decisions.mjs");
    mkdirSync(join(plugin, "skills", "decisions", "scripts"), { recursive: true });
    writeFileSync(script, "");
    const launch = (choice: Record<string, unknown>) => operationalLaunchArgs("claude-code", { managedCompaction: false, ...choice } as any);
    const allow = (choice: Record<string, unknown>) => {
      const args = launch(choice), at = args.indexOf("--settings");
      return at < 0 ? [] : ((JSON.parse(args[at + 1]!) as { permissions?: { allow?: string[] } }).permissions?.allow ?? []);
    };
    const reads = (rules: string[]) => rules.filter((rule) => rule.includes("decisions.mjs"));
    const tilde = "~/.openrig/plugins/openrig-core/skills/decisions/scripts/decisions.mjs";
    const forms = (at: string) => [`Bash(node ${at})`, `Bash(node ${at} --json)`, `Bash(node ${at} show *)`, `Bash(node ${at} cite *)`];
    const expected = [...new Set([script, realpathSync(script)])].flatMap(forms);
    for (const choice of [{ permissionMode: "manual" }, { permissionMode: "manual", teamPermissionDefault: true, launchPosture: "floor" }, { launchPosture: "floor" }]) {
      const rules = allow(choice);
      expect(reads(rules)).toEqual(expect.arrayContaining([...expected, ...forms(tilde)]));
      expect(reads(rules).every((rule) => [...expected, ...forms(tilde)].includes(rule))).toBe(true);
      expect(rules.filter((rule) => ["Bash(node:*)", "Bash(node *)", "Bash(node)"].includes(rule))).toEqual([]);
    }
    // The team default carries the ~ spelling too, beside the absolute one it already had.
    expect(reads(allow({ teamPermissionDefault: true, launchPosture: "floor" }))).toEqual(expect.arrayContaining(forms(tilde)));
    // The kernel's own list and a launch that really skips permissions are as before.
    expect(allow({ kernelAuthority: true }).filter((rule) => rule.includes("decisions.mjs"))).toEqual([]);
    expect(launch({ nonInterruptive: true, launchPosture: "full_bypass" }).join(" ")).not.toContain("decisions.mjs");
    expect(launch({ nonInterruptive: true, launchPosture: "full_bypass", permissionMode: "bypassPermissions" }).join(" ")).not.toContain("decisions.mjs");
    // An explicit Manual selection beside a retained full_bypass posture (a handover keeps the rig's posture with the mode it
    // selects) is Manual, as claudePostureFlag and nonInterruptiveArgs judge it: it gets the rules.
    expect(reads(allow({ nonInterruptive: true, launchPosture: "full_bypass", permissionMode: "manual" }))).toEqual(expect.arrayContaining([...expected, ...forms(tilde)]));
    // The team hook leaves a `~` command to Claude Code's own rules (it never expands it), which is why the ~ rule is written.
    const hook = createRequire(import.meta.url)(fileURLToPath(new URL("../assets/claude-team-permissions.cjs", import.meta.url)));
    const typed = `node ${tilde}`;
    expect(hook.decide(typed, hook.teamPolicy(typed, {}, () => false))).toBeUndefined();
  });

  // A vendored path with a space (or `*`, `(`, `)`) would change what an exact-path rule means, so neither the Press's nor the decisions
  // reader's rules are written for it: the seat is asked instead.
  it("writes no exact-path script rule for a vendored path that holds a space", () => {
    const home = mkdtempSync(join(tmpdir(), "script allow "));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", "/w/space");
    const plugin = join(home, "plugins", "openrig-core");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
    for (const [skill, file] of [["digests", "digests.mjs"], ["decisions", "decisions.mjs"]]) {
      mkdirSync(join(plugin, "skills", skill, "scripts"), { recursive: true });
      writeFileSync(join(plugin, "skills", skill, "scripts", file), "");
    }
    const args = operationalLaunchArgs("claude-code", { managedCompaction: false, teamPermissionDefault: true, launchPosture: "floor" } as any);
    const rules = (JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions: { allow: string[] } }).permissions.allow;
    expect(rules.filter((rule) => rule.includes("digests.mjs") || rule.includes("decisions.mjs"))).toEqual([]);
  });
});
