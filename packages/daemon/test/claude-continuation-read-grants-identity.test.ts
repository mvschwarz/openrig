// #4109 gives a continued Claude seat OpenRig's own restore Read grants as `--allowedTools` rules just before `--resume`.
// The identity readers took any argument they didn't know as no proof, so that continuation's conversation read as
// unverified. They read past exactly OpenRig's form of those grants, and any other rule still gives no proof.
import { describe, expect, it } from "vitest";
import { resumedClaudeArguments } from "../src/domain/claude-continuation-launch.js";
import { managedRestoreReadRules } from "../src/domain/managed-restore-read-access.js";
import { claudeCommandSessionToken, observeClaudeDelivery, verifyClaudePaneProcess, type NativeProcessRow }
  from "../src/domain/native-process-lineage.js";

const token = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const startedAt = "Sat Nov 28 10:00:00 2026";

const input = (command: string) => ({
  target: "%1", tmux: { getPanePid: async () => 10 }, expectedToken: token,
  listProcesses: (): NativeProcessRow[] => [
    { pid: 10, ppid: 1, pgid: 10, tpgid: 12, executableName: "bash", command: "-bash", startedAt },
    { pid: 12, ppid: 10, pgid: 12, tpgid: 12, executableName: "claude", command, startedAt },
  ],
});

// The running Claude's own arguments as a continuation keeps them; the continuation adds the grants and --resume.
const captured = ["--permission-mode", "auto", "--name", "dev-impl@my-rig", "--settings", '{"permissions":{"allow":[]}}'];
const continuation = (cwd: string, conversation = token) => ["claude", ...resumedClaudeArguments({ args: captured, warnings: [] }, [],
  conversation, undefined, undefined, undefined, undefined, undefined,
  managedRestoreReadRules({ openrigHome: "/home/u/.openrig", session: "dev-impl@my-rig", cwd, nativeSessionId: conversation }))].join(" ");

describe("a continuation's own restore Read grants keep its conversation readable (#4109)", () => {
  it.each([
    ["a plain project path", "/home/u/project"],
    ["a project path with a space, which ps splits", "/home/u/my project"],
  ])("proves the continuation with %s, to the strict check and to ordinary delivery", async (_name, cwd) => {
    const command = continuation(cwd);
    expect(command).toContain(" --allowedTools Read(//");
    expect(claudeCommandSessionToken(command)).toBe(token);
    expect((await verifyClaudePaneProcess(input(command)))?.process.pid).toBe(12);
    expect(await observeClaudeDelivery(input(command))).toMatchObject({ state: "verified" });
  });

  it("reads past the kebab spelling and the = form of one grant", () => {
    const grant = "Read(//home/u/project/NOTES.md)";
    expect(claudeCommandSessionToken(`claude --name x --allowed-tools ${grant} --resume ${token}`)).toBe(token);
    expect(claudeCommandSessionToken(`claude --name x --allowedTools=${grant} --resume ${token}`)).toBe(token);
  });

  it("reads past escaped specials in a grant's path", () => {
    expect(claudeCommandSessionToken(`claude --allowedTools Read(//home/u/a\\(b\\)/x\\*.md) Read(//home/u/c\\\\) --resume ${token}`))
      .toBe(token);
  });

  it("still refuses a continuation that names another conversation", async () => {
    const command = continuation("/home/u/project", other);
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it.each([
    ["no grant", "--allowedTools"],
    ["an empty = value", "--allowedTools="],
    ["a bare tool name", "--allowedTools Read"],
    ["a Bash rule", "--allowedTools Bash(git *)"],
    ["a relative Read rule", "--allowedTools Read(./SPEC.md)"],
    ["another tool's rule", "--allowedTools Edit(//home/u/SPEC.md)"],
    ["an unescaped parenthesis in the path", "--allowedTools Read(//home/u/a(b)/SPEC.md)"],
    ["an unclosed grant", "--allowedTools Read(//home/u/SPEC.md"],
    ["a closing parenthesis that is escaped", "--allowedTools Read(//home/u/SPEC.md\\)"],
    ["a grant holding identity text", `--allowedTools Read(//home/u/a --resume ${other} b)`],
    ["one of OpenRig's grants beside a foreign rule", "--allowedTools Read(//home/u/SPEC.md) Bash(git *)"],
  ])("gives no proof with %s", async (_name, flags) => {
    const command = `claude --name dev-impl@my-rig ${flags} --resume ${token}`;
    expect(claudeCommandSessionToken(command)).toBeNull();
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it("takes no identity from inside a grant when the argv names none outside it", () => {
    expect(claudeCommandSessionToken(`claude --allowedTools Read(//home/u/a --resume ${token} b)`)).toBeFalsy();
  });
});
