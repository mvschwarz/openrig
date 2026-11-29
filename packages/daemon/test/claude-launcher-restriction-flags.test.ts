// A seat's `claude` launcher can narrow what Claude loads or may use by adding `--setting-sources` and
// `--disallowedTools` to the argv OpenRig emitted. Neither names a conversation, so neither may hide the one the argv
// does name. They never relax which conversation counts as proof.
import { describe, expect, it } from "vitest";
import { claudeCommandSessionToken, observeClaudeDelivery, verifyClaudePaneProcess, type NativeProcessRow }
  from "../src/domain/native-process-lineage.js";

const token = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const startedAt = "Sat Nov 28 10:00:00 2026";

// As `ps` shows a wrapped launch: the launcher's merged inline settings, then its additions at the end.
const settings = `{"claudeMdExcludes": ["/home/user/.claude/CLAUDE.md", "/home/user/.claude/rules/**"]}`;
const wrapped = `claude --permission-mode auto --session-id ${token} --name seat@rig --settings ${settings}`
  + " --setting-sources project,local --disallowedTools Artifact ArtifactComments SendFeedback";

const input = (command: string) => ({
  target: "%1", tmux: { getPanePid: async () => 10 }, expectedToken: token,
  listProcesses: (): NativeProcessRow[] => [
    { pid: 10, ppid: 1, pgid: 10, tpgid: 12, executableName: "bash", command: "-bash", startedAt },
    { pid: 12, ppid: 10, pgid: 12, tpgid: 12, executableName: "claude", command, startedAt },
  ],
});

describe("a launcher's --setting-sources and --disallowedTools keep the named conversation readable", () => {
  it("proves the wrapped fresh launch, to the strict check and to ordinary delivery", async () => {
    expect((await verifyClaudePaneProcess(input(wrapped)))?.process.pid).toBe(12);
    expect(await observeClaudeDelivery(input(wrapped))).toMatchObject({ state: "verified" });
  });

  it.each([
    ["one setting source", "--setting-sources user"],
    ["the = form of --setting-sources", "--setting-sources=user,project,local"],
    ["one denied tool", "--disallowedTools Artifact"],
    ["a comma-separated list", "--disallowedTools Artifact,SendFeedback"],
    ["a comma-and-space list", "--disallowedTools Artifact, SendFeedback"],
    ["the kebab-case spelling", "--disallowed-tools Artifact SendFeedback"],
    ["the = form of --disallowedTools", "--disallowedTools=Artifact,SendFeedback"],
    ["MCP tool names", "--disallowedTools mcp__server__tool mcp__other__*"],
  ])("reads past %s, before or after the identity option", (_name, flags) => {
    expect(claudeCommandSessionToken(`claude ${flags} --session-id ${token}`)).toBe(token);
    expect(claudeCommandSessionToken(`claude --resume ${token} ${flags}`)).toBe(token);
  });

  it("still refuses a wrapped launch that names another conversation", async () => {
    const command = wrapped.replace(token, other);
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it("still refuses a wrapped launch that names no conversation", async () => {
    const command = wrapped.replace(` --session-id ${token}`, "");
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it.each([
    ["no setting sources", "--setting-sources"],
    ["an empty setting-sources value", "--setting-sources="],
    ["an unknown setting source", "--setting-sources project,managed"],
    ["a word after the setting sources", "--setting-sources project stray"],
    ["no denied tool", "--disallowedTools"],
    ["an empty denied-tool value", "--disallowedTools="],
    // ps drops argument boundaries, so text inside a rule could pass for an identity option. Rules stay unread.
    ["a permission rule", "--disallowedTools Bash(git *)"],
    ["a rule holding identity text", `--disallowedTools Bash(echo --session-id ${token} *)`],
    ["an unknown flag", "--not-a-claude-flag"],
  ])("gives no proof with %s", async (_name, flags) => {
    const command = `claude --session-id ${token} ${flags}`;
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it("takes no identity from inside a rule when the argv names none outside it", () => {
    expect(claudeCommandSessionToken(`claude --disallowedTools Bash(echo --resume ${token} *)`)).toBeFalsy();
  });

  // Nothing else in this argv could refuse it: with a bare tool name in the rule's place, the conversation reads.
  it("refuses rule text by the tool-name check alone", () => {
    expect(claudeCommandSessionToken(`claude --disallowedTools Bash --resume ${token}`)).toBe(token);
    expect(claudeCommandSessionToken(`claude --disallowedTools Bash(x) --resume ${token}`)).toBeNull();
  });
});

// `ps` joins argv with spaces, so a reader sees one string for argument lists that Claude would tell apart.
describe("what a flattened Claude command can and cannot distinguish", () => {
  const flatten = (first: string[], second: string[]): string => {
    expect(first).not.toEqual(second);
    expect(first.join(" ")).toBe(second.join(" "));
    return first.join(" ");
  };

  it("reads separate denied tools and one space-joined value alike", () => {
    const command = flatten(
      ["claude", "--disallowedTools", "Artifact", "SendFeedback", "--resume", token],
      ["claude", "--disallowedTools", "Artifact SendFeedback", "--resume", token],
    );
    expect(claudeCommandSessionToken(command)).toBe(token);
  });

  // A limit, not a guarantee: the second list passes no --resume option, yet its text reads as one.
  it.each([
    ["a denied-tool value", "--disallowedTools", "Artifact"],
    ["a --name value", "--name", "seat@rig"],
  ])("cannot tell a real --resume from the same words inside %s", async (_name, flag, value) => {
    const command = flatten(
      ["claude", flag, value, "--resume", token],
      ["claude", flag, `${value} --resume ${token}`],
    );
    expect(claudeCommandSessionToken(command)).toBe(token);
    expect((await verifyClaudePaneProcess(input(command)))?.process.pid).toBe(12);

    // What bounds the limit: the conversation read must still be the seat's own.
    const foreign = command.replace(token, other);
    expect(await verifyClaudePaneProcess(input(foreign))).toBeNull();
    expect((await observeClaudeDelivery(input(foreign))).state).not.toBe("verified");
  });

  it("gives no proof when words inside a value add a second conversation to a real one", async () => {
    const command = flatten(
      ["claude", "--session-id", token, "--disallowedTools", "Artifact", "--resume", other],
      ["claude", "--session-id", token, "--disallowedTools", `Artifact --resume ${other}`],
    );
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });

  it("leaves a parenthesised rule unread however its words were split", async () => {
    const command = flatten(
      ["claude", "--disallowedTools", `Bash(x) --resume ${token}`],
      ["claude", "--disallowedTools", "Bash(x)", "--resume", token],
    );
    expect(claudeCommandSessionToken(command)).toBeNull();
    expect(await verifyClaudePaneProcess(input(command))).toBeNull();
    expect((await observeClaudeDelivery(input(command))).state).not.toBe("verified");
  });
});
