// OPR.0.5.9.13 — no name-keyed pointer or transcript recency signal is occupant identity. Resolve
// the canonical current generation through its binding and verified pane/process instead.

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  paneClaudeSessionIdArgument,
  resolveIdentityVerifiedClaudeRecord,
  resolveLiveCodexThreadId,
  verifiedPaneProcessChain,
  type ProcessRow,
} from "../src/domain/model-divergence/current-generation-record.js";

describe("resolveIdentityVerifiedClaudeRecord — canonical occupant identity", () => {
  const canonicalId = "f16594c5-179a-4be7-bf5e-fd759b2b87a3";
  const reserveId = "9e1ac0df-505a-4050-857b-a494b46dabc6";
  const bootAt = "2026-09-04T02:00:00.000Z";
  const canonicalSession = "orch-advisor@v-openrig-build";
  const processes: ProcessRow[] = [
    { pid: 10, ppid: 1, command: "-zsh" },
    { pid: 20, ppid: 10, command: `claude --model claude-fable-5-1 --resume ${canonicalId} --name ${canonicalSession}` },
    { pid: 30, ppid: 1, command: "-zsh" },
    { pid: 40, ppid: 30, command: `claude --model claude-fable-5 --resume ${reserveId} --name ${canonicalSession}` },
  ];

  function input(transcriptPath: string) {
    return {
      sessionName: canonicalSession,
      generation: "generation-current",
      occupantBootAt: bootAt,
      binding: { tmuxSession: canonicalSession, tmuxPane: "%156" },
      identity: {
        verdict: "verified",
        sessionName: canonicalSession,
        observedAt: "2026-09-04T02:30:00.000Z",
        evidence: { registeredPane: "%156", observedPid: 10 },
      },
      sidecar: {
        session_id: canonicalId,
        session_name: canonicalSession,
        transcript_path: transcriptPath,
        sampled_at: "2026-09-04T02:31:00.000Z",
      },
    } as const;
  }

  it("the verified canonical pane wins while the retained alias reserve advances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-current-occupant-"));
    try {
      const canonicalPath = join(dir, `${canonicalId}.jsonl`);
      const reservePath = join(dir, `${reserveId}.jsonl`);
      writeFileSync(canonicalPath, '{"model":"claude-fable-5-1"}\n');
      writeFileSync(reservePath, '{"model":"claude-opus-5"}\n');
      utimesSync(canonicalPath, new Date("2026-09-04T02:20:00Z"), new Date("2026-09-04T02:20:00Z"));
      utimesSync(reservePath, new Date("2026-09-04T02:40:00Z"), new Date("2026-09-04T02:40:00Z"));

      const base = input(reservePath);
      const out = await resolveIdentityVerifiedClaudeRecord(
        {
          ...base,
          sidecar: {
            ...base.sidecar,
            session_id: reserveId,
            occupant_generation: "generation-retained-predecessor",
          },
        },
        {
          getPanePid: async (target) => target === "%156" ? 10 : null,
          listProcesses: async () => processes,
          readThreadIdByPid: () => undefined,
        },
        (path) => { try { return statSync(path).isFile(); } catch { return false; } },
      );

      expect(out).toEqual({
        ok: true,
        id: canonicalId,
        path: canonicalPath,
        source: "verified-pane-argument",
      });
      expect(statSync(reservePath).mtimeMs).toBeGreaterThan(statSync(canonicalPath).mtimeMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a shell root that only names claude in its arguments isn't counted beside the verified Claude child", async () => {
    // The shell stays while its second command runs, and its argv still holds the first command's conversation.
    const wrapped: ProcessRow[] = [
      { pid: 10, ppid: 1, command: `bash -c claude --resume ${reserveId}; claude --resume ${canonicalId}; wait` },
      { pid: 20, ppid: 10, command: `claude --resume ${canonicalId} --name ${canonicalSession}` },
    ];
    const base = input(`/tmp/${canonicalId}.jsonl`);
    const out = await resolveIdentityVerifiedClaudeRecord(
      { ...base, identity: { ...base.identity, evidence: { registeredPane: "%156", observedPid: 20, observedPanePid: 10 } } },
      { getPanePid: async (target) => target === "%156" ? 10 : null, listProcesses: async () => wrapped, readThreadIdByPid: () => undefined },
      () => true,
    );
    expect(out).toMatchObject({ ok: true, id: canonicalId });
  });

  it("missing, stale, changed, or ambiguous pane identity is explicit and never transcript-recency-selected", async () => {
    const readable = () => true;
    const base = input(`/tmp/${canonicalId}.jsonl`);
    const cases = [
      { value: { ...base, generation: null }, reason: "occupant generation is unknown" },
      { value: { ...base, identity: null }, reason: "no verified pane identity" },
      { value: { ...base, identity: { ...base.identity, observedAt: "2026-09-04T01:59:59.000Z" } }, reason: "predates occupant generation" },
      { value: { ...base, identity: { ...base.identity, evidence: { ...base.identity.evidence, registeredPane: "%6" } } }, reason: "registered pane does not match" },
    ];
    for (const testCase of cases) {
      const out = await resolveIdentityVerifiedClaudeRecord(testCase.value, {
        getPanePid: async () => 10,
        listProcesses: async () => processes,
        readThreadIdByPid: () => undefined,
      }, readable);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toContain(testCase.reason);
    }

    const changed = await resolveIdentityVerifiedClaudeRecord(base, {
      getPanePid: async () => 999,
      listProcesses: async () => processes,
      readThreadIdByPid: () => undefined,
    }, readable);
    expect(!changed.ok && changed.reason).toContain("changed since identity verification");

    const ambiguous = await resolveIdentityVerifiedClaudeRecord(base, {
      getPanePid: async () => 10,
      listProcesses: async () => [...processes, {
        pid: 21,
        ppid: 10,
        command: "claude --resume 11111111-1111-4111-8111-111111111111",
      }],
      readThreadIdByPid: () => undefined,
    }, readable);
    expect(!ambiguous.ok && ambiguous.reason).toContain("multiple claude session ids");
  });

  it("a generation-stamped sidecar may name a provider rollover inside the verified occupant", async () => {
    const rolledId = "22222222-2222-4222-8222-222222222222";
    const base = input(`/tmp/${rolledId}.jsonl`);
    const out = await resolveIdentityVerifiedClaudeRecord({
      ...base,
      sidecar: { ...base.sidecar, session_id: rolledId, occupant_generation: "generation-current" },
    }, {
      getPanePid: async () => 10,
      listProcesses: async () => processes,
      readThreadIdByPid: () => undefined,
    }, () => true);
    expect(out).toMatchObject({ ok: true, id: rolledId, source: "generation-sidecar" });
  });
});

const TABLE: ProcessRow[] = [
  { pid: 10, ppid: 1, command: "-zsh" },
  { pid: 20, ppid: 10, command: "claude --permission-mode acceptEdits --session-id daaeb7b4-841b-45cb-8a33-b062e0ce8296 --name dev-planner@r" },
  { pid: 30, ppid: 10, command: "/usr/local/bin/codex --yolo resume 019f6343-aaaa-bbbb-cccc-ddddeeeeffff" },
  { pid: 40, ppid: 20, command: "node some-child" },
];

const deps = {
  getPanePid: async () => 10,
  listProcesses: async () => TABLE,
  readThreadIdByPid: (pid: number) => (pid === 30 ? "thread-live-123" : undefined),
};

describe("paneClaudeSessionIdArgument (a CANDIDATE source, never the answer alone)", () => {
  it("reads the launch-argument session uuid (the specimen shape)", async () => {
    const out = await paneClaudeSessionIdArgument("dev-planner@r", deps);
    expect(out).toEqual({ ok: true, id: "daaeb7b4-841b-45cb-8a33-b062e0ce8296" });
  });

  it("finds a claude that IS the pane process (exec'd at launch), not only one under a shell", async () => {
    const out = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: async () => [
      { pid: 10, ppid: 1, command: "claude --resume daaeb7b4-841b-45cb-8a33-b062e0ce8296" },
    ] });
    expect(out).toEqual({ ok: true, id: "daaeb7b4-841b-45cb-8a33-b062e0ce8296" });
  });

  it("finds a native install's Claude, whose process runs as its versioned path, not as claude", async () => {
    const out = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: async () => [
      { pid: 10, ppid: 1, command: "/home/u/.local/share/claude/versions/2.1.316 --resume daaeb7b4-841b-45cb-8a33-b062e0ce8296" },
    ] });
    expect(out).toEqual({ ok: true, id: "daaeb7b4-841b-45cb-8a33-b062e0ce8296" });
  });

  it("no pane pid / no claude process / no id argument each yield a NAMED reason, never a silent null", async () => {
    const none = await paneClaudeSessionIdArgument("s", { ...deps, getPanePid: async () => null });
    expect(!none.ok && none.reason).toContain("no live pane pid");
    const noClaude = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: async () => [{ pid: 10, ppid: 1, command: "-zsh" }] });
    expect(!noClaude.ok && noClaude.reason).toContain("no claude process");
    const noArg = await paneClaudeSessionIdArgument("s", { ...deps, listProcesses: async () => [{ pid: 20, ppid: 10, command: "claude --name x" }, { pid: 10, ppid: 1, command: "-zsh" }] });
    expect(!noArg.ok && noArg.reason).toContain("no --session-id/--resume argument");
  });
});

describe("resolveLiveCodexThreadId", () => {
  it("joins through the live codex pid's logs, bypassing any stored token", async () => {
    const out = await resolveLiveCodexThreadId("s", deps);
    expect(out).toEqual({ ok: true, id: "thread-live-123" });
  });

  it("a codex process whose logs yield nothing is a NAMED reason", async () => {
    const out = await resolveLiveCodexThreadId("s", { ...deps, readThreadIdByPid: () => undefined });
    expect(!out.ok && out.reason).toContain("yielded no thread id");
  });

  it("uses the same executable-aware matcher for preloaded node launchers and chain validation, while skipping tool children", async () => {
    const rows: ProcessRow[] = [
      { pid: 10, ppid: 1, command: "-zsh", startedAt: "Fri Oct  2 20:00:00 2026" },
      { pid: 31, ppid: 10, command: "node --require preload.js /path/to/codex resume 019f6343-aaaa-bbbb-cccc-ddddeeeeffff", startedAt: "Fri Oct  2 20:00:00 2026" },
      { pid: 32, ppid: 31, command: "grep codex src/app.ts", startedAt: "Fri Oct  2 20:00:00 2026" },
      { pid: 33, ppid: 31, command: "sh -c echo claude codex", startedAt: "Fri Oct  2 20:00:00 2026" },
      { pid: 34, ppid: 31, command: "node --require /path/to/codex /tmp/other.js", startedAt: "Fri Oct  2 20:00:00 2026" },
    ];
    const readPids: number[] = [];
    const out = await resolveLiveCodexThreadId("s", {
      getPanePid: async () => 10,
      listProcesses: async () => rows,
      readThreadIdByPid: (pid) => { readPids.push(pid); return pid === 31 ? "thread-preloaded" : "wrong-thread"; },
    });
    expect(out).toEqual({ ok: true, id: "thread-preloaded" });
    expect(readPids).toEqual([31]);
    const chain = JSON.parse(verifiedPaneProcessChain(rows, 10, "codex")) as Array<Array<[number, number, string | null, string]>>;
    expect(chain.flat().map(([pid]) => pid).sort((a, b) => a - b)).toEqual([10, 31]);
  });

  it("recognises a Windows codex.exe by its executable, whether or not its folder has a space", async () => {
    const startedAt = "2026-12-15T04:00:00.0000000Z";
    const windowsRow = (pid: number, ppid: number, executablePath: string, args: string): ProcessRow => ({
      platform: "win32", pid, ppid, executablePath, executableName: executablePath.split("\\").pop()!, startedAt,
      command: `${executablePath.includes(" ") ? `"${executablePath}"` : executablePath} ${args}`,
    });
    const rows: ProcessRow[] = [
      windowsRow(10, 1, "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoLogo"),
      windowsRow(31, 10, "C:\\Program Files\\Codex\\codex.exe", "resume 019f6343-aaaa-bbbb-cccc-ddddeeeeffff"),
      // A space-split first word naming codex is not a Codex process.
      windowsRow(32, 10, "C:\\Users\\me\\codex tools\\rg.exe", "codex src"),
    ];
    const readPids: number[] = [];
    const out = await resolveLiveCodexThreadId("s", {
      getPanePid: async () => 10,
      listProcesses: async () => rows,
      readThreadIdByPid: (pid) => { readPids.push(pid); return pid === 31 ? "thread-windows" : "wrong-thread"; },
    });
    expect(out).toEqual({ ok: true, id: "thread-windows" });
    expect(readPids).toEqual([31]);
  });
});

describe("resolveIdentityVerifiedClaudeRecord — occupant boot_at is a SQLite UTC stamp", () => {
  it("accepts an identity verified after boot on a non-UTC host", async () => {
    // occupant_tenures.boot_at comes from datetime('now'): UTC with no zone marker. Read as local
    // time on a UTC-7 host it lands 7h late, so a fresh identity looked like it predated the boot.
    const originalTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const sessionId = "f16594c5-179a-4be7-bf5e-fd759b2b87a3";
      const out = await resolveIdentityVerifiedClaudeRecord(
        {
          sessionName: "seat@rig",
          generation: "generation-current",
          occupantBootAt: "2026-09-04 02:00:00",
          binding: { tmuxSession: "seat@rig", tmuxPane: "%1" },
          identity: {
            verdict: "verified",
            sessionName: "seat@rig",
            observedAt: "2026-09-04T02:30:00.000Z",
            evidence: { registeredPane: "%1", observedPid: 10 },
          },
          sidecar: {
            session_id: sessionId,
            session_name: "seat@rig",
            transcript_path: `/transcripts/${sessionId}.jsonl`,
            sampled_at: "2026-09-04T02:31:00.000Z",
            occupant_generation: "generation-current",
          },
        },
        {
          getPanePid: async () => 10,
          listProcesses: async () => [
            { pid: 10, ppid: 1, command: "-zsh" },
            { pid: 20, ppid: 10, command: `claude --resume ${sessionId}` },
          ],
          readThreadIdByPid: () => undefined,
        },
        () => true,
      );
      expect(out).toMatchObject({ ok: true, id: sessionId, source: "generation-sidecar" });
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});
