import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bashKinds, classifyTrigger, createClaudeTranscriptParser, createCodexRolloutParser, resolveTurn, sharesOf, tallyTurns, toolKinds,
  writeTargetKind, codexShellCommand, ownClass, type OverheadTurn, type ResolveMode, type ScriptMode,
} from "../src/domain/coordination-overhead.js";
import { claudeTranscript, codexRollout } from "./helpers/overhead-fixtures.js";

// Coordination overhead: the per-call classification of native transcripts. The reference numbers in
// fixtures/coordination-overhead/reference-shares.json were produced by the method's reference implementation on the
// same synthetic transcripts (helpers/overhead-fixtures.ts, seeds 1-5 Claude and 1-3 Codex), for every rule variant and
// three windows (all; one closed window; one open-ended window that cuts turns in half). The port must give the same
// cost per class and the same call counts.

interface Reference {
  file: string; since: string | null; until: string | null; mode: ResolveMode; scripts: ScriptMode;
  cost: Record<"P" | "C" | "O" | "H", number>; calls: Record<"P" | "C" | "O" | "H", number>;
}
const REFERENCE: Reference[] = JSON.parse(readFileSync(join(__dirname, "fixtures/coordination-overhead/reference-shares.json"), "utf8"));

function parse(file: string): OverheadTurn[] {
  const [kind, seed] = file.split(":") as ["claude" | "codex", string];
  const p = kind === "claude" ? createClaudeTranscriptParser() : createCodexRolloutParser();
  for (const line of kind === "claude" ? claudeTranscript(Number(seed), { agentName: `seat${seed}@team` }) : codexRollout(Number(seed))) p.feed(line);
  return p.turns;
}

describe("coordination overhead — the port gives the reference implementation's numbers", () => {
  const turnsOf = new Map<string, OverheadTurn[]>();
  for (const ref of REFERENCE) {
    it(`${ref.file} ${ref.mode}/${ref.scripts} ${ref.since ?? "start"}..${ref.until ?? "end"}`, () => {
      if (!turnsOf.has(ref.file)) turnsOf.set(ref.file, parse(ref.file));
      const t = tallyTurns(turnsOf.get(ref.file)!, { since: ref.since ?? undefined, until: ref.until ?? undefined, mode: ref.mode, scripts: ref.scripts });
      for (const k of ["P", "C", "O", "H"] as const) {
        expect(t.weight.cost[k]).toBeCloseTo(ref.cost[k], 1);
        expect(t.calls[k]).toBe(ref.calls[k]);
      }
    });
  }
  it("covers both runtimes, both modes, all script treatments and a window that splits turns", () => {
    expect(new Set(REFERENCE.map((r) => r.file.split(":")[0]))).toEqual(new Set(["claude", "codex"]));
    expect(new Set(REFERENCE.map((r) => `${r.mode}/${r.scripts}`)).size).toBe(6);
    expect(REFERENCE.some((r) => r.since && !r.until)).toBe(true);
  });
});

describe("coordination overhead — what one action counts as", () => {
  it.each([
    ["rig send peer@team hi", ["coord_msg"]],
    ["rig queue create --body-file /tmp/b.md", ["coord_msg"]],
    ["rig queue list", ["coord_board"]],
    ["rig whoami --json", ["orient"]],
    ["git commit -m x && git push", ["prod", "prod"]],
    ["git status; git log -1", ["read", "read"]],
    ["echo hi > out.txt", ["prod"]],
    ["echo hi > /tmp/body.md", ["scratch"]],
    ["echo hi >> ~/notes/RECAP.md", ["orient"]],
    ["cat x | tee out.txt", ["prod"]],
    ["sleep 5", ["wait"]],
    ["python3 check_status.py", ["script_read"]],
    ["python3 build.py", ["script_prod"]],
  ])("%s", (cmd, kinds) => { expect(bashKinds(cmd)).toEqual(kinds); });

  it("a heredoc script counts by what its body does, and only the kind is kept", () => {
    expect(bashKinds("python3 - <<'PY'\nopen('f','w').write('x')\nPY")).toEqual(["script_prod"]);
    expect(bashKinds("python3 - <<PY\nimport subprocess; subprocess.run(['rig','send','a@b','x'])\nPY")).toEqual(["script_msg"]);
    expect(bashKinds("python3 - <<PY\nprint(open('x').read())\nPY")).toEqual(["script_read"]);
  });

  it("file writes: code is production, restore notes are orientation, message drafts are scratch", () => {
    expect(writeTargetKind("/w/src/app.ts")).toBe("prod");
    expect(writeTargetKind("/w/seat/RECAP.md")).toBe("orient");
    expect(writeTargetKind("/w/scratchpad/reply.md")).toBe("scratch");
    expect(toolKinds("Edit", { file_path: "/w/src/app.ts" })).toEqual(["prod"]);
    expect(toolKinds("Agent", {})).toEqual(["prod"]);
    expect(toolKinds("Skill", {})).toEqual(["orient"]);
    expect(toolKinds("Read", {})).toEqual(["read"]);
  });

  it("rules v2: git's global options come before the subcommand, so `git -C <dir> commit` is a commit", () => {
    expect(bashKinds("git -C /w/repo commit -m x")).toEqual(["prod"]);
    expect(bashKinds("git -c user.name=x commit -m y")).toEqual(["prod"]);
    expect(bashKinds("git --no-pager -C repo push")).toEqual(["prod"]);
    expect(bashKinds("git -C repo status")).toEqual(["read"]);
    // A script whose only write is a git commit behind a global option (no other write marker): production only through the git rule.
    expect(bashKinds("bash <<'SH'\ngit -C r commit -m x\nSH")).toEqual(["script_prod"]);
  });

  it("rules v2: a source file is work whatever its name; orientation is a restore, recap, memory or handover document", () => {
    expect(writeTargetKind("/w/src/memory/store.ts")).toBe("prod");
    expect(writeTargetKind("/w/packages/core/compaction-service.ts")).toBe("prod");
    expect(writeTargetKind("/w/src/handoff.json")).toBe("prod");
    expect(writeTargetKind("/w/slices/compaction-tune/PLAN.md")).toBe("prod");
    expect(writeTargetKind("/w/notes/RESTORE-MAP.md")).toBe("orient");
    expect(writeTargetKind("/w/seat/memory/user.md")).toBe("orient");
    expect(writeTargetKind("/w/notes/handoff.json")).toBe("scratch");
  });

  it("rules v2.1: a Codex shell call is read by its command, in each shape Codex writes it", () => {
    expect(codexShellCommand(JSON.stringify({ cmd: "rig send a@b hi" }))).toBe("rig send a@b hi");
    expect(codexShellCommand(JSON.stringify({ command: ["bash", "-lc", "git commit -m x"] }))).toBe("git commit -m x");
    expect(codexShellCommand({ command: ["git", "commit", "-m", "two words", "it's"] })).toBe("git commit -m 'two words' it's");
    expect(codexShellCommand("not json")).toBe("");
    const kindsOf = (payload: Record<string, unknown>) => {
      const p = createCodexRolloutParser();
      p.feed(JSON.stringify({ type: "response_item", payload }));
      p.feed(JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 }, total_token_usage: { total_tokens: 9 } } } }));
      return p.turns[0]?.calls[0]?.kinds;
    };
    expect(kindsOf({ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "rig send a@b hi" }) })).toEqual({ coord_msg: 1 });
    expect(kindsOf({ type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "git push"] }) })).toEqual({ prod: 1 });
    expect(kindsOf({ type: "local_shell_call", action: { command: ["ls", "-la"] } })).toEqual({ read: 1 });
    // A patch applied through the shell is production, whatever text the patch carries (as Codex's patch tool already is): a doc edit
    // that mentions `rig send` is an edit, not a message.
    const patch = "*** Begin Patch\n*** Update File: docs/a.md\n@@\n-x\n+rig send peer@team hi\n*** End Patch";
    const callOf = (payload: Record<string, unknown>) => {
      const p = createCodexRolloutParser();
      p.feed(JSON.stringify({ type: "response_item", payload }));
      p.feed(JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 }, total_token_usage: { total_tokens: 9 } } } }));
      return p.turns[0]!.calls[0]!;
    };
    for (const payload of [
      { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["apply_patch", patch] }) },
      { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: `apply_patch <<'EOF'\n${patch}\nEOF` }) },
      { type: "local_shell_call", action: { command: ["apply_patch", patch] } },
    ]) {
      const call = callOf(payload);
      expect(call.kinds.prod).toBe(1);
      for (const mode of ["hint", "allprod", "neutral"] as const) expect(ownClass(call, mode)).toBe("P");
    }
    expect(kindsOf({ type: "function_call", name: "shell", arguments: "{}" })).toEqual({ script_read: 1 });
  });

  it("what started a turn", () => {
    expect(classifyTrigger("From: a@team\nTo: b@team\n---\nQueue handoff: qitem-1").trigger).toBe("agent_handoff");
    expect(classifyTrigger("From: a@team\nTo: b@team\n---\nFYI, no reply needed")).toEqual({ trigger: "agent_message", fyi: true });
    expect(classifyTrigger("[OpenRig watchdog] wake").trigger).toBe("watchdog");
    expect(classifyTrigger("This session is being continued from a previous conversation.").trigger).toBe("system");
    expect(classifyTrigger("<task-notification>x</task-notification>").trigger).toBe("subagent");
    expect(classifyTrigger("<system-reminder>r</system-reminder>please fix it").trigger).toBe("human");
  });
});

describe("coordination overhead — calls that only read or think take a neighbour's class", () => {
  const call = (kinds: Record<string, number>) => ({ ts: "2026-12-24T10:00:00Z", tokens: { input: 1, cacheWrite: 0, cacheRead: 0, output: 0, cacheWrite1h: 0 }, kinds });
  it("next action first, then the previous one, then the trigger", () => {
    const turn: OverheadTurn = { ts: "", trigger: "agent_message", fyi: false, calls: [call({ read: 1 }), call({ prod: 1 }), call({ read: 1 }), call({ coord_msg: 1 }), call({})] };
    expect(resolveTurn(turn)).toEqual(["P", "P", "C", "C", "C"]);
    expect(resolveTurn({ ...turn, calls: [call({}), call({ read: 1 })] })).toEqual(["C", "C"]);
    expect(resolveTurn({ ...turn, trigger: "human", calls: [call({})] })).toEqual(["H"]);
    expect(resolveTurn({ ...turn, trigger: "system", calls: [call({})] })).toEqual(["O"]);
  });
  it("nothing counted is not measurable, never 0%", () => {
    expect(sharesOf(tallyTurns([]))).toBeNull();
  });
});

describe("coordination overhead — parsing", () => {
  it("an assistant message split over several lines is one call, with its final usage", () => {
    const p = createClaudeTranscriptParser();
    p.feed(JSON.stringify({ type: "user", timestamp: "2026-12-24T10:00:00Z", message: { content: "go" } }));
    p.feed(JSON.stringify({ type: "assistant", timestamp: "2026-12-24T10:00:01Z", message: { id: "m1", content: [{ type: "thinking" }], usage: { input_tokens: 1, output_tokens: 1 } } }));
    p.feed(JSON.stringify({ type: "assistant", timestamp: "2026-12-24T10:00:01Z", message: { id: "m1", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/w/a.ts" } }], usage: { input_tokens: 1, output_tokens: 40 } } }));
    p.feed(JSON.stringify({ type: "user", timestamp: "2026-12-24T10:00:02Z", message: { content: [{ type: "tool_result", content: "ok" }] } }));
    p.feed("not json");
    expect(p.turns).toHaveLength(1);
    expect(p.turns[0]!.calls).toHaveLength(1);
    expect(p.turns[0]!.calls[0]!.tokens.output).toBe(40);
    expect(p.turns[0]!.calls[0]!.kinds).toEqual({ prod: 1 });
  });
  it("keeps no transcript text: only counts, kinds and times", () => {
    const p = createClaudeTranscriptParser();
    for (const line of claudeTranscript(9, { turns: 5 })) p.feed(line);
    const kept = JSON.stringify(p.turns);
    expect(kept).not.toContain("Working.");
    expect(kept).not.toContain("ready for review");
    expect(kept).not.toContain("/w/src");
  });
});
