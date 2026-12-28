// Synthetic native transcripts for the coordination-overhead tests: deterministic (seeded), invented content only.
// Shapes follow Claude Code's transcript JSONL and Codex's rollout JSONL closely enough to exercise every rule:
// assistant messages split across lines (one content block each, same message id), tool results, meta lines,
// skipped record types, the agent-name line, compaction and handoff triggers, heredoc scripts and compound commands.

/** mulberry32: a small seeded PRNG, so a seed always gives the same transcript. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

export const COMMANDS: readonly string[] = [
  "rig send peer@team 'ready for review'", "rig queue create --destination peer@team --body-file /tmp/body.md", "rig queue list",
  "rig queue show qitem-1 --full", "rig whoami --json", "rig context get help", "rig capture peer@team", "rig ps", "rig queue claim q-1",
  "ssh box 'rig send peer@team hi'", "ssh box uptime", "git status", "git commit -m change", "git branch", "git branch -vv", "git branch topic",
  "gh pr create --fill", "gh pr view 5", "gh api repos/o/r -X POST -f a=b", "curl -s http://127.0.0.1:1/x", "curl -X POST http://127.0.0.1:1/x",
  "sed -i s/a/b/ f.txt", "sed -n 1,5p f.txt", "echo hi > out.txt", "echo hi > /tmp/x", "echo note >> ~/notes/LEARNED.md", "echo hi > /dev/null",
  "ls -la", "npm test", "pytest -q", "python3 build.py", "python3 check_status.py", "python3 -c 'print(1)'", "./run.sh", "sleep 5",
  "FOO=1 BAR='x y' npm run build", "timeout 10 curl http://127.0.0.1:1/x", "cd src && npm run build", "for f in *; do echo $f; done",
  "mkdir -p a/b", "cat x | tee out.txt", "cat x | grep y", "printf '%s' x > \"$BODY\"", "cat > /tmp/msg.md <<'EOF'\nhello\nEOF",
  "python3 - <<'PY'\nopen('f.txt','w').write('x')\nPY", "python3 - <<PY\nimport subprocess; subprocess.run(['rig','send','peer@team','x'])\nPY",
  "python3 - <<PY\nprint(open('x').read())\nPY", "cat <<E > reply-1.md\nx\nE", "du -sh * | sort -h", "awk '{print $1}' f", "true",
  // Rules v2: git's global options come before the subcommand.
  "git -C /w/repo commit -m change", "git -c user.name=x commit -m y", "git --no-pager log -1", "git -C repo status", "git -C repo push",
];

export const TOOLS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["Edit", { file_path: "/w/src/app.ts" }], ["Write", { file_path: "/w/notes/RECAP.md" }], ["Write", { file_path: "/w/scratchpad/draft.md" }],
  ["Read", { file_path: "/w/src/app.ts" }], ["Grep", { pattern: "x" }], ["Skill", { skill: "s" }], ["Agent", { prompt: "p" }],
  ["SendMessage", { to: "x" }], ["ListAgents", {}], ["ScheduleWakeup", {}], ["mcp__srv__create_item", {}], ["mcp__srv__list_items", {}],
  ["Artifact", {}], ["UnknownTool", {}],
  // Rules v2: a source file is work whatever its name; orientation is a restore, recap, memory or handover document.
  ["Write", { file_path: "/w/src/memory/store.ts" }], ["Edit", { file_path: "/w/packages/core/compaction-service.ts" }],
  ["Write", { file_path: "/w/src/handoff.json" }], ["Write", { file_path: "/w/notes/RESTORE-MAP.md" }], ["Edit", { file_path: "/w/slices/compaction-tune/PLAN.md" }],
];

const OPENERS: readonly string[] = [
  "From: lead@team\nTo: builder@team\n---\nPlease look at the build.", "From: lead@team\nTo: builder@team\n---\nQueue handoff: qitem-20261224-abc - check your queue.",
  "From: peer@team\nTo: builder@team\n---\nFYI the tests pass, no reply needed.", "[OpenRig watchdog] wake: you have open work",
  "This session is being continued from a previous conversation.", "<task-notification>done</task-notification>",
  "Can you fix the failing test?", "<system-reminder>ignore</system-reminder>What changed today?",
];

/** Every user and assistant line carries the conversation's sessionId, as Claude writes it (default `session-<seed>`). */
export function claudeTranscript(seed: number, opts: { turns?: number; start?: string; agentName?: string; sessionId?: string } = {}): string[] {
  const r = rng(seed), lines: string[] = [], sessionId = opts.sessionId ?? `session-${seed}`;
  let t = Date.parse(opts.start ?? "2026-12-24T10:00:00Z"), msg = 0;
  const ts = () => { t += Math.floor(r() * 20_000) + 1000; return new Date(t).toISOString(); };
  if (opts.agentName) lines.push(JSON.stringify({ type: "agent-name", agentName: opts.agentName }));
  lines.push(JSON.stringify({ type: "permission-mode", mode: "default" }));
  const usage = () => ({ input_tokens: Math.floor(r() * 50), cache_creation_input_tokens: Math.floor(r() * 4000), cache_read_input_tokens: Math.floor(r() * 400_000),
    output_tokens: Math.floor(r() * 900), cache_creation: { ephemeral_1h_input_tokens: r() < 0.5 ? Math.floor(r() * 2000) : 0 } });
  for (let turn = 0; turn < (opts.turns ?? 30); turn++) {
    const open = pick(r, OPENERS);
    lines.push(JSON.stringify({ type: "user", sessionId, timestamp: ts(), message: { role: "user", content: r() < 0.5 ? open : [{ type: "text", text: open }] } }));
    if (r() < 0.1) lines.push(JSON.stringify({ type: "user", sessionId, isMeta: true, timestamp: ts(), message: { role: "user", content: "meta" } }));
    const calls = 1 + Math.floor(r() * 6);
    for (let c = 0; c < calls; c++) {
      const id = `msg_${seed}_${msg++}`, u = usage(), when = ts();
      // A thinking block, maybe text, then 0-2 tool uses: each on its own line with the same message id, usage growing.
      lines.push(JSON.stringify({ type: "assistant", sessionId, timestamp: when, message: { id, role: "assistant", content: [{ type: "thinking", thinking: "..." }], usage: { ...u, output_tokens: 1 } } }));
      if (r() < 0.4) lines.push(JSON.stringify({ type: "assistant", sessionId, timestamp: when, message: { id, role: "assistant", content: [{ type: "text", text: "Working." }], usage: u } }));
      const nTools = Math.floor(r() * 3);
      for (let k = 0; k < nTools; k++) {
        const [name, input] = r() < 0.6 ? ["Bash", { command: pick(r, COMMANDS) }] as [string, Record<string, unknown>] : pick(r, TOOLS);
        lines.push(JSON.stringify({ type: "assistant", sessionId, timestamp: when, message: { id, role: "assistant", content: [{ type: "tool_use", id: `tu_${id}_${k}`, name, input }], usage: u } }));
        lines.push(JSON.stringify({ type: "user", sessionId, timestamp: ts(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${id}_${k}`, content: "ok" }] } }));
      }
      if (r() < 0.05) lines.push(JSON.stringify({ type: "system", subtype: "x", timestamp: ts() }));
    }
  }
  return lines;
}

const CODEX_EXEC: readonly string[] = COMMANDS.slice(0, 30);

/** The rollout's first line is its session_meta, naming the conversation (default `rollout-<seed>`). */
export function codexRollout(seed: number, opts: { turns?: number; start?: string; id?: string } = {}): string[] {
  const r = rng(seed), lines: string[] = [];
  let t = Date.parse(opts.start ?? "2026-12-24T10:00:00Z"), total = 0;
  const ts = () => { t += Math.floor(r() * 20_000) + 1000; return new Date(t).toISOString(); };
  lines.push(JSON.stringify({ type: "session_meta", timestamp: ts(), payload: { id: opts.id ?? `rollout-${seed}`, cwd: "/w/team/seat" } }));
  lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } }));
  for (let turn = 0; turn < (opts.turns ?? 20); turn++) {
    lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: pick(r, OPENERS) }] } }));
    const calls = 1 + Math.floor(r() * 5);
    for (let c = 0; c < calls; c++) {
      const nTools = Math.floor(r() * 3);
      for (let k = 0; k < nTools; k++) {
        const roll = r();
        if (roll < 0.35) lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "custom_tool_call", name: "exec", input: `const r = await tools.exec({ cmd: ${JSON.stringify(pick(r, CODEX_EXEC))} });` } }));
        // Rules v2.1: shell calls are read by their command, in each shape Codex writes them.
        else if (roll < 0.45) lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: pick(r, CODEX_EXEC) }) } }));
        else if (roll < 0.52) lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", pick(r, CODEX_EXEC)] }) } }));
        else if (roll < 0.6) lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "local_shell_call", action: { type: "exec", command: pick(r, [["git", "commit", "-m", "two words"], ["rig", "send", "a@b", "hi there"], ["ls", "-la"], ["git", "-C", "repo", "push"]]) } } }));
        else if (roll < 0.75) lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" } }));
        else lines.push(JSON.stringify({ type: "response_item", timestamp: ts(), payload: { type: "function_call", name: pick(r, ["send_message", "list_agents", "wait", "spawn_agent", "other"]), arguments: "{}" } }));
      }
      const inp = Math.floor(r() * 300_000), cached = Math.floor(inp * r()), out = Math.floor(r() * 800);
      total += inp + out;
      lines.push(JSON.stringify({ type: "event_msg", timestamp: ts(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: inp, cached_input_tokens: cached, output_tokens: out }, total_token_usage: { total_tokens: total } } } }));
      // A repeated token_count (same total) is not a new call.
      if (r() < 0.1) lines.push(JSON.stringify({ type: "event_msg", timestamp: ts(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 }, total_token_usage: { total_tokens: total } } } }));
    }
  }
  return lines;
}
