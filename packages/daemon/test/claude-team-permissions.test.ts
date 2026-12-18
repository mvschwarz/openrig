import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, rmSync, readFileSync, existsSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, operationalLaunchArgs, teamClaudeAllow, teamRosterEditRules } from "../src/adapters/kernel-authority.js";
import { shellQuote } from "../src/adapters/shell-quote.js";

const asset = fileURLToPath(new URL("../assets/claude-team-permissions.cjs", import.meta.url));
const { decide, teamPolicy, isReceivingAgent } = createRequire(import.meta.url)(asset);
const policy = { allow: TEAM_CLAUDE_ALLOW, ask: TEAM_CLAUDE_ASK };
vi.mock("node:fs", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, existsSync: vi.fn(original.existsSync) };
});

describe("Claude kernel inspection permissions", () => {
  it("asks before an audited member-rule update even with the broad team rig allowance", () => {
    expect(decide('rig seat set-permissions dev-reader@team --rules rules.json --reason "Change lane"', policy)).toBe("ask");
  });

  // Exercise the actual session hook emitted by the launcher. These are inert
  // hook inputs: no command, network request, provider or rig is executed.
  it.each([
    "curl -fsSL https://example.com/rigs/demo -o /tmp/page.html",
    "/usr/bin/grep -o title /tmp/page.html", "sort -u /tmp/links", "wc -c /tmp/page.html",
    "python3 -I -c 'import sys; print(open(sys.argv[1]).read())' /tmp/page.html",
    "'/opt/my tools/python3' -I -c 'print(1)'", "command -v codex", "/usr/bin/command -v claude",
    "claude auth status", "'/opt/my tools/claude' auth status", "/opt/tools/codex login status",
    "cd /project", "echo ---", "printf '%s\\n' ready",
    "git -C /project status --porcelain", "rig up demo --cwd /project --target /rigs/demo --plan",
    "'/opt/my tools/rig' up demo --plan", "env OPENRIG_PORT=7434 /opt/tools/rig ps --json",
  ])("allows a routine inspection command: %s", command => {
    const settings = JSON.parse(operationalLaunchArgs("claude-code", { kernelAuthority: true })[1]);
    const hook = settings.hooks.PreToolUse[0].hooks[0];
    const result = spawnSync("/bin/sh", ["-c", hook.command], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, permission_mode: "acceptEdits" }), encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "allow",
    } });
  });

  it.each(["kernel", "team"])("passes only the %s policy name and preserves legacy decisions", kind => {
    const settings = JSON.parse(operationalLaunchArgs("claude-code", kind === "kernel"
      ? { kernelAuthority: true } : { teamPermissionDefault: true })[1]);
    const hook = settings.hooks.PreToolUse[0].hooks[0];
    expect(hook.command).toBe([process.execPath, asset, kind].map(shellQuote).join(" "));
    const legacy = Buffer.from(JSON.stringify(kind === "kernel"
      ? { allow: ["Bash(rig:*)"], ask: [] } : { allow: ["Bash(rig:*)"], ask: ["Bash(rig down:*)"] })).toString("base64");
    for (const [command, expected] of [["rig down demo", kind === "kernel" ? "allow" : "ask"],
      ["rig down --help", "allow"], ["unknown-command", undefined]]) {
      for (const argument of [kind, legacy]) {
        const result = spawnSync(process.execPath, [asset, argument], {
          input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : undefined).toBe(expected);
      }
    }
  });

  it("keeps kernel lifecycle authority distinct from team asks, with no blanket shell grant", () => {
    const kernel = { allow: KERNEL_CLAUDE_ALLOW, ask: [] };
    expect(decide("rig down demo", kernel)).toBe("allow");
    expect(decide("rig down demo", policy)).toBe("ask");
    for (const command of ["claude auth login", "codex login", "command -v codex", "python3 -I -c 'print(1)'"])
      expect(decide(command, policy)).toBeUndefined();
    for (const command of ["claude auth login", "codex login", "sudo rig status", "./rig status",
      "PATH=/tmp rig status", "curl https://example.com | unknown-command", "rig status > /tmp/result"])
      expect(decide(command, kernel)).toBeUndefined();
  });

  it("keeps native kernel allowances when the optional hook is absent", () => {
    vi.mocked(existsSync).mockReturnValueOnce(false);
    expect(JSON.parse(operationalLaunchArgs("claude-code", { kernelAuthority: true })[1]))
      .toEqual({ permissions: { allow: KERNEL_CLAUDE_ALLOW } });
  });
});

describe("Claude team command permissions", () => {
  for (const rule of TEAM_CLAUDE_ASK) {
    const command = rule.slice(5, -3);
    it(`${command}: real action asks, help does not`, () => {
      expect(decide(`${command} example`, policy)).toBe("ask");
      for (const flag of ["--help", "-h"]) {
        expect(decide(`${command} ${flag}`, policy)).toBe("allow");
        expect(decide(`${command} example ${flag}`, policy)).toBe("allow");
        expect(decide(`${command} ${flag} example`, policy)).toBe("allow");
      }
    });
  }
  it.each([
    "rig whoami --json", "rig status # note", "rig queue claim example", "rig queue unclaim example",
    "rig queue handoff example --to worker@team", "rig help down",
    "/opt/tools/rig status", "'/opt/my tools/rig' queue list", '"/opt/my tools/rig" down --help',
    "r\\ig down -h", "env OPENRIG_PORT=7434 /opt/tools/rig status", "A=value rig status",
    "command -- /opt/tools/rig status", "/usr/bin/env -- command rig down --help",
    "exec /opt/tools/rig status", "rig --host remote down --help", "rig --host=remote down -h",
    "npm test", "/opt/tools/npm test", "'/project/node_modules/.bin/vitest' run test/unit.test.ts",
    "/private/tmp/project/node_modules/.bin/jest test/unit.test.ts", "python3 -m pytest",
    // Python's built-in test runner, as a project with no test dependency runs it.
    "python3 -m unittest -v test_weekly_digest", "python -m unittest",
    "rig send worker 'literal rig down text'", "rig send worker 'multiline\nrig down example'",
  ])("allows existing allowance spelling: %s", command => expect(decide(command, policy)).toBe("allow"));

  // Team agents run most rig commands without a prompt; the commands that start, stop or remove teams or agents still
  // ask, and so do four that change who decides an agent's permissions or context. These lists are written out, not
  // derived from TEAM_CLAUDE_ASK, so a change to that list is caught here.
  const STARTS_STOPS_OR_REMOVES = [
    "up", "down", "start", "launch", "restore", "fork", "bootstrap", "create", "add", "remove", "grow", "shrink", "expand",
    "destroy", "handover", "env down", "daemon start", "daemon stop", "bundle install", "seat launch", "seat stop", "seat handover",
    "seat restart",
  ];
  const KEPT_FOR_A_PERSON = [
    "import", // its --instantiate branch launches nodes, and the prefix rule can't tell its modes apart
    "seat set-permissions", "policy apply", "policy permissions apply", // an explicit permission choice stays with a person
    "seat decide-permission", // it answers a seat's permission prompt, its own included: also an explicit permission choice
    "setup", // its --policy option records a permission choice, and the prefix rule can't tell it from ordinary setup
    "compact", // it replaces a peer's working context
  ];
  const ORDINARY = [
    "archive", "unarchive", "adopt", "attach", "bind", "unclaim", "release", "reconcile-session",
    "config set", "config reset", "seat continue", "seat clean", "seat switch-client", "seat set-model", "seat set-effort",
  ];
  it.each([...STARTS_STOPS_OR_REMOVES, ...KEPT_FOR_A_PERSON])("rig %s asks", command =>
    expect(decide(`rig ${command} example`, policy)).toBe("ask"));
  it.each(ORDINARY)("rig %s doesn't start, stop or remove anything: no prompt", command =>
    expect(decide(`rig ${command} example`, policy)).toBe("allow"));
  it.each(["--verify"])("rig seat restart %s asks too, under the prefix rule; --help does not", flag => {
    expect(decide(`rig seat restart example@demo ${flag}`, policy)).toBe("ask");
    expect(decide("rig seat restart --help", policy)).toBe("allow");
  });
  // A lifecycle command's read-only form only shows a plan or a state, so it runs like help: a recovering seat that
  // checks `rig compact <seat> --state` isn't stopped at OpenRig's own prompt. The form that acts still asks.
  it.each([
    "rig compact main-p@s02 --state", "rig compact --state main-p@s02", "rig up spec.yaml --plan", "rig launch example --plan",
    "rig bootstrap spec.yaml --plan", "rig handover example --dry-run", "rig bundle install x.rigbundle --plan",
    "rig seat launch example@demo --fresh --plan", "rig seat launch example@demo --fresh --stop --plan",
    "rig seat handover example@demo --dry-run", "rig seat restart example@demo --keep-conversation --plan",
    "rig setup --dry-run", "rig --host remote compact example --state", "rig compact example --state --json",
    "rig compact example --json --state", "rig seat launch example@demo --fresh --reason why --plan",
  ])("a read-only form doesn't ask: %s", command => expect(decide(command, policy)).toBe("allow"));
  it.each([
    "rig compact main-p@s02", "rig destroy --state", "rig compact example -- --state", "rig -- compact example --state",
    'rig compact "$SEAT" --state', "rig compact example --state && rig compact example", "rig up spec.yaml --plan; rig down example",
    "rig compact example --plan", "rig up spec.yaml --state", "rig compact example --state=x",
    // The read flag as the value of an option before it: the option takes it, and the command acts.
    "rig seat launch example@demo --fresh --reason --plan", "rig seat restart example@demo --keep-conversation --reason --plan",
    "rig up spec.yaml --name --plan", "rig up spec.yaml --fresh --plan", "rig seat restart example@demo --keep-conversation --host --plan",
    // A lone `-` is an operand, so it takes no value: the options after it take theirs, and the last takes the read flag.
    "rig seat handover example@demo - --reason --reason --reason --dry-run", "rig seat handover - --reason --dry-run",
  ])("the form that acts still asks: %s", command => expect(decide(command, policy)).toBe("ask"));
  it("the ask list is exactly those 30", () => {
    expect([...TEAM_CLAUDE_ASK].sort()).toEqual([...STARTS_STOPS_OR_REMOVES, ...KEPT_FOR_A_PERSON].map(command => `Bash(rig ${command}:*)`).sort());
  });

  it.each([
    "/opt/tools/rig down example", "'/opt/my tools/rig' down example", "command rig down example",
    "env A=x rig up example", "rig --host remote down example", "rig --host=remote down example",
    "rig down -- --help", "rig down --cwd --help", 'rig down "$TEAM"', "rig down $(echo --help)",
    "rig down example && rig down --help", "rig status; /opt/tools/rig down example", "rig down example | cat",
    'echo "$(rig down example)"', "echo `rig up example`", "cat <<EOF\n$(rig down example)\nEOF",
    'git commit -m "multiline\nquoted" <<EOF\n$(rig down example)\nEOF',
    "timeout 30 rig down example", "time rig down example", "nice -n 5 rig down example",
    "nohup rig down example", "stdbuf -oL rig down example", "noglob rig down example",
    "xargs rig down", "if true; then rig down example; fi",
    "for s in example; do rig down $s; done", "{ rig down example; }", "! rig down example",
    "rig -- down example", "rig seat -- stop example@demo --reason maintenance",
    "rig -- down --help", "rig -- down -h", "rig -- down --help example", "rig seat -- stop --help example@demo",
    "ls # <<pwd\nrig down example\npwd", "ls # ' <<pwd\nrig down example\npwd",
    "echo $((1 <<value))\nrig down example\nvalue", "((1 <<value))\nrig down example\nvalue",
    "echo $((\n1 <<value))\nrig down example\nvalue",
    "PATH=/inert rig down example", "NODE_OPTIONS=--no-warnings rig down example", "./rig down example",
    "ls `pwd # x`; rig down example", "ls `pwd # x` && rig down example",
    "ls ${x:-a #b}; rig down example", "echo safe # $(rig down example)",
  ])("retains lifecycle confirmation: %s", command => expect(decide(command, policy)).toBe("ask"));

  it.each([
    "echo 'rig down example'", 'echo "rig down example"', "cat <<'EOF'\nrig down example\nEOF",
    'git commit -m "multi\nline" <<\'EOF\'\n$(rig down example)\nEOF',
    "rig status | python3 -c 'print(1)'", "rig status > result.txt", "rig status && npm test",
    "rig send worker $(cat message.txt)", 'rig send worker "$MESSAGE"',
    "sudo rig status", "env -i rig status", "command -v rig", "node arbitrary.js", "npm install",
    "'/opt/tools/rig down' example", "'A=value' rig status", "not-rig down example", "", "'unterminated",
    "PATH=/inert rig status", "LD_PRELOAD=/inert rig status", "DYLD_INSERT_LIBRARIES=/inert rig status",
    "env NODE_OPTIONS=--no-warnings rig status", "BASH_ENV=/inert rig status", "ENV=/inert rig status", "./rig status",
    "cat <<'EOF' # <<OTHER\nrig down example\nEOF\nOTHER",
  ])("leaves unrelated/data/complex forms to native checks: %s", command => expect(decide(command, policy)).toBeUndefined());

  it("falls back to native lifecycle asks when the launch asset is absent", () => {
    vi.mocked(existsSync).mockReturnValueOnce(false);
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true });
    expect(JSON.parse(args[1])).toEqual({ permissions: { allow: teamClaudeAllow(), ask: TEAM_CLAUDE_ASK } });
    expect(operationalLaunchArgs("claude-code", { teamPermissionDefault: true, permissionMode: "plan" })).toEqual([]);
  });

  it("executes the launch-provided hook via stdin without changing its input or settings", () => {
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true });
    const settings = JSON.parse(args[1]);
    expect(settings.permissions).toEqual({ allow: teamClaudeAllow() });
    const hook = settings.hooks.PreToolUse[0].hooks[0];
    expect(hook).toMatchObject({ type: "command", timeout: 5 });
    for (const [command, expected] of [["rig down --help", "allow"], ["/opt/tools/rig down example", "ask"]]) {
      const result = spawnSync("/bin/sh", ["-c", hook.command], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, permission_mode: "acceptEdits" }), encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: expected,
      } });
      expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toBeUndefined();
    }
    for (const input of ["invalid", JSON.stringify({ tool_name: "Read" }), JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm install" } })]) {
      const result = spawnSync("/bin/sh", ["-c", hook.command], { input, encoding: "utf8" });
      expect(result.status).toBe(0); expect(result.stdout).toBe("");
    }
  });

  describe("the host's receiving agent (agents.operator_session)", () => {
    const decidePermission = "rig seat decide-permission qitem-runner-permission-0123abcd --option allow --reason 'they said go ahead'";
    const env = { OPENRIG_SESSION_NAME: "lead-a@team" } as NodeJS.ProcessEnv;

    it("keeps decide-permission's no-prompt path on that seat only; every other ask stays", () => {
      expect(decide(decidePermission, teamPolicy(decidePermission, env, () => true))).toBe("allow");
      expect(decide(decidePermission, teamPolicy(decidePermission, env, () => false))).toBe("ask");
      for (const command of [`${decidePermission} && rig down example`, "rig seat set-permissions example --mode auto --reason x",
        "rig seat decide-permission example --option allow; rig policy apply example --seat x"])
        expect(decide(command, teamPolicy(command, env, () => true))).toBe("ask");
    });

    it("reads the setting only for a command that names decide-permission", () => {
      const receivingAgent = vi.fn(() => true);
      for (const command of ["rig down example", "rig status", "npm test"]) {
        expect(teamPolicy(command, env, receivingAgent).ask).toEqual(TEAM_CLAUDE_ASK);
      }
      expect(receivingAgent).not.toHaveBeenCalled();
      teamPolicy(decidePermission, env, receivingAgent);
      expect(receivingAgent).toHaveBeenCalledWith(env);
    });

    it("is the receiving agent only when its own rig names this seat's session; anything unreadable keeps the ask", () => {
      const answer = (stdout: string, status = 0) => vi.fn(() => ({ status, stdout }));
      expect(isReceivingAgent(env, answer('{"value":"lead-a@team","source":"file"}'))).toBe(true);
      expect(isReceivingAgent(env, answer('{"value":" lead-a@team\\n"}'))).toBe(true);
      expect(isReceivingAgent({ RIGGED_SESSION_NAME: "lead-a@team" } as NodeJS.ProcessEnv, answer('{"value":"lead-a@team"}'))).toBe(true);
      expect(isReceivingAgent(env, answer('{"value":"lead-b@team"}'))).toBe(false);
      expect(isReceivingAgent(env, answer('{"value":""}'))).toBe(false);
      expect(isReceivingAgent(env, answer('{"value":"lead-a@team"}', 1))).toBe(false);
      expect(isReceivingAgent(env, answer("not json"))).toBe(false);
      expect(isReceivingAgent(env, vi.fn(() => { throw new Error("spawn rig ENOENT"); }))).toBe(false);
      const unasked = answer('{"value":"lead-a@team"}');
      expect(isReceivingAgent({} as NodeJS.ProcessEnv, unasked)).toBe(false);
      expect(unasked).not.toHaveBeenCalled();
      const run = answer('{"value":"lead-a@team"}');
      isReceivingAgent(env, run);
      expect(run).toHaveBeenCalledWith("rig", ["config", "get", "agents.operator_session", "--json"], expect.objectContaining({ env, timeout: 3000 }));
    });

    it("the launched team hook asks or allows decide-permission by the seat's own rig config", () => {
      const dir = mkdtempSync(join(tmpdir(), "receiving-agent-"));
      try {
        const rig = join(dir, "rig");
        writeFileSync(rig, `#!/bin/sh\n[ "$*" = "config get agents.operator_session --json" ] || exit 2\nprintf '{"value":"%s"}' "$STUB_OPERATOR"\n`);
        chmodSync(rig, 0o755);
        const settings = JSON.parse(operationalLaunchArgs("claude-code", { teamPermissionDefault: true })[1]);
        const hook = settings.hooks.PreToolUse[0].hooks[0];
        const run = (operator: string, session: string | undefined, command = decidePermission) => {
          const result = spawnSync("/bin/sh", ["-c", hook.command], {
            input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8",
            env: { PATH: `${dir}:${process.env.PATH}`, STUB_OPERATOR: operator, ...(session ? { OPENRIG_SESSION_NAME: session } : {}) },
          });
          expect(result.status, result.stderr).toBe(0);
          return JSON.parse(result.stdout).hookSpecificOutput.permissionDecision;
        };
        expect(run("lead-a@team", "lead-a@team")).toBe("allow");
        expect(run("lead-a@team", "worker@team")).toBe("ask");
        expect(run("", "lead-a@team")).toBe("ask");
        expect(run("lead-a@team", undefined)).toBe("ask");
        expect(run("lead-a@team", "lead-a@team", "rig seat set-permissions lead-a@team --mode auto --reason x")).toBe("ask");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });

  it.each(["kernel", "team", "legacy"])("loads %s policy under an install path with spaces and quotes", kind => {
    const dir = mkdtempSync(join(tmpdir(), "claude-hook 'path "));
    try {
      const copy = join(dir, "hook.cjs"); copyFileSync(asset, copy);
      if (kind !== "legacy") copyFileSync(new URL("../assets/claude-permission-policies.cjs", import.meta.url), join(dir, "claude-permission-policies.cjs"));
      const argument = kind === "legacy" ? Buffer.from(JSON.stringify({ allow: ["Bash(rig:*)"], ask: ["Bash(rig down:*)"] })).toString("base64") : kind;
      const result = spawnSync("/bin/sh", ["-c", [process.execPath, copy, argument].map(shellQuote).join(" ")], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rig down --help" } }), encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("allow");
      expect(readFileSync(copy)).toEqual(readFileSync(asset));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the team's roster file", () => {
  it("is the team default's one write outside the project, at the configured root and where it resolves", () => {
    const root = mkdtempSync(join(tmpdir(), "roster-root-"));
    try {
      const rules = teamRosterEditRules({ teamPermissionDefault: true }, root);
      expect(rules).toContain(`Edit(/${join(root, "rosters")}/*.json)`);
      for (const rule of rules) expect(rule).toMatch(/^Edit\(\/\/.+\/rosters\/\*\.json\)$/);
      // Only a seat on the team default gets it, and only for an absolute root.
      expect(teamRosterEditRules({ teamPermissionDefault: false }, root)).toEqual([]);
      expect(teamRosterEditRules({ teamPermissionDefault: true, kernelAuthority: true }, root)).toEqual([]);
      expect(teamRosterEditRules({ teamPermissionDefault: true, permissionMode: "default" }, root)).toEqual([]);
      expect(teamRosterEditRules({ teamPermissionDefault: true, launchPosture: "full_bypass" }, root)).toEqual([]);
      expect(teamRosterEditRules({ teamPermissionDefault: true }, "relative/workspace")).toEqual([]);
      expect(teamRosterEditRules({ teamPermissionDefault: true }, null)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
