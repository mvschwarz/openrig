import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { describe, it, expect, vi, afterEach } from "vitest";
import { parse as parseToml } from "smol-toml";
import { shellWords } from "../src/domain/seat-restart-in-place.js";
import { codexEnvelopeArgs, parseCodexPermissionEnvelope, observeCodexRebuildPermissions } from "../src/domain/codex-rebuild-permissions.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

const payload = { cwd: "/project", approval_policy: "on-request", sandbox_policy: { type: "workspace-write",
  network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: true, writable_roots: ["/kept dir", "/kept'quote"] } };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("emits all observed workspace fields, with native TOML values and exact quoted roots", () => {
  const envelope = parseCodexPermissionEnvelope(payload)!;
  const args = shellWords(codexEnvelopeArgs(envelope));
  expect(args.slice(0, 4)).toEqual(["-s", "workspace-write", "-a", "on-request"]);
  // Each override is a dotted path; reconstruct their native table values without reading any user config.
  const fields: Record<string, unknown> = {};
  for (let at = 4; at < args.length; at += 2) Object.assign(fields, parseToml(args[at + 1]!).sandbox_workspace_write);
  expect(fields).toEqual({ writable_roots: payload.sandbox_policy.writable_roots, network_access: false,
    exclude_tmpdir_env_var: false, exclude_slash_tmp: true });
  const absent = parseCodexPermissionEnvelope({ ...payload, sandbox_policy: { ...payload.sandbox_policy, writable_roots: undefined } })!;
  expect(codexEnvelopeArgs(absent)).toContain("writable_roots=[]");
});

it.each(["read-only", "danger-full-access"] as const)("emits a supported %s policy with its approval choice", type => {
  const envelope = parseCodexPermissionEnvelope({ approval_policy: "never", sandbox_policy: { type } })!;
  expect(shellWords(codexEnvelopeArgs(envelope))).toEqual(["-s", type, "-a", "never"]);
});

it.each([
  { ...payload, approval_policy: { granular: {} } },
  { ...payload, sandbox_policy: { ...payload.sandbox_policy, network_access: undefined } },
  { ...payload, sandbox_policy: { ...payload.sandbox_policy, extra_policy: true } },
  { ...payload, sandbox_policy: { type: "external-sandbox", network_access: "enabled" } },
  { ...payload, sandbox_policy: { type: "read-only", network_access: true } },
])("does not turn a partial or unsupported policy into preservation: %j", input => {
  expect(parseCodexPermissionEnvelope(input)).toBeNull();
});

describe("the live predecessor record", () => {
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
  // `ps -o lstart=` prints local clock time with no zone; format the intended UTC instant in the host's local zone.
  function psLocalLstart(utcIso: string): string {
    const d = new Date(utcIso);
    const pad2 = (n: number) => String(n).padStart(2, "0");
    return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${d.getFullYear()}`;
  }
  function fixture(options: { wrongThread?: boolean; stale?: boolean; postBootPreLaunch?: boolean; incompleteLatest?: boolean; turnover?: boolean; argv?: string[] | null } = {}) {
    const root = mkdtempSync(join(tmpdir(), "codex-rebuild-")); roots.push(root);
    const path = join(root, "record.jsonl");
    writeFileSync(path, [
      { type: "session_meta", payload: { id: options.wrongThread ? "another" : "fixture-thread", base_instructions: "x".repeat(40_000) } },
      { type: "turn_context", timestamp: options.stale ? "2026-10-20T04:59:59Z"
        : options.postBootPreLaunch ? "2026-10-20T05:00:00.500Z" : "2026-10-20T05:01:00Z", payload },
      ...(options.incompleteLatest ? [{ type: "turn_context", timestamp: "2026-10-20T05:02:00Z", payload: { cwd: "/project", approval_policy: "never" } }] : []),
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const native = provenCodexResume("fixture-thread", { startedAt: psLocalLstart("2026-10-20T05:00:01Z") });
    let reads = 0;
    const listProcesses = vi.fn(() => {
      const rows = native.listProcesses().map(row => row.executableName === "codex" && options.argv !== undefined
        ? { ...row, command: options.argv?.join(" ") ?? row.command, argv: options.argv } : row);
      if (options.turnover && reads++ > 0) return rows.map(row => ({ ...row, startedAt: psLocalLstart("2026-10-20T05:02:01Z") }));
      return rows;
    });
    return { nodeId: "seat", sessionName: "member@team", cwd: "/project", path,
      tmux: { getPanePid: native.getPanePid }, listProcesses,
      readThreadId: vi.fn(async () => "fixture-thread"), rollout: vi.fn(() => path),
      sessions: { currentOccupantTenure: () => ({ generationUuid: "generation", bootAt: "2026-10-20T05:00:00Z" }),
        getBindingForNode: () => ({ tmuxSession: "member@team", tmuxPane: "%1" }),
        currentOccupantGenerationForSession: () => "generation" } as never };
  }
  it("joins the process, thread header, current working directory and post-launch context", async () => {
    const result = await observeCodexRebuildPermissions(fixture());
    expect(result).toMatchObject({ state: "observed", observedAt: "2026-10-20T05:01:00.000Z",
      envelope: { approvalPolicy: "on-request", sandboxPolicy: payload.sandbox_policy } });
  });
  it("does not carry a copied daemon-home policy when the running home is unproven", async () => {
    const input = fixture();
    const daemonHome = dirname(input.path), ownHome = join(daemonHome, "running-home");
    mkdirSync(ownHome);
    const ownPath = join(ownHome, "record.jsonl");
    writeFileSync(ownPath, [
      { type: "session_meta", payload: { id: "fixture-thread" } },
      { type: "turn_context", timestamp: "2026-10-20T05:01:00Z", payload: {
        cwd: "/project", approval_policy: "untrusted", sandbox_policy: { type: "read-only" },
      } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    for (const [home, path] of [[daemonHome, input.path], [ownHome, ownPath]] as const) {
      const state = new Database(join(home, "state_5.sqlite"));
      try {
        state.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)");
        state.prepare("INSERT INTO threads VALUES (?, ?)").run("fixture-thread", path);
      } finally { state.close(); }
    }
    const db = new Database(":memory:");
    let provenHome: string | undefined;
    const store = new ContextUsageStore(db, { stateDir: daemonHome, codexHome: daemonHome,
      resolveCodexObservationHome: async () => provenHome ? { kind: "home", home: provenHome } : { kind: "unknown" } });
    try {
      // Base wiring could prove process, thread, cwd and time yet take a policy from the wrong home.
      expect(await observeCodexRebuildPermissions({ ...input, rollout: thread => store.readCodexTranscriptPath(thread) }))
        .toMatchObject({ state: "observed", envelope: { sandboxPolicy: { type: "workspace-write" } } });
      const rollout = (thread: string) => store.readObservedCodexTranscriptPathForSession(thread, input.sessionName);
      expect(await observeCodexRebuildPermissions({ ...input, rollout })).toMatchObject({ state: "unverified" });
      provenHome = ownHome;
      expect(await observeCodexRebuildPermissions({ ...input, rollout }))
        .toMatchObject({ state: "observed", envelope: { approvalPolicy: "untrusted", sandboxPolicy: { type: "read-only" } } });
    } finally {
      // Claim and release both test readers through the public session API.
      for (const home of [daemonHome, ownHome]) {
        provenHome = home;
        await store.readObservedCodexTranscriptPathForSession("fixture-thread", input.sessionName);
        provenHome = undefined;
        await store.readObservedCodexTranscriptPathForSession("fixture-thread", input.sessionName);
      }
      db.close();
    }
  });
  it("reports a managed profile containing spaces from the selected process's exact argv", async () => {
    const argv = ["codex", "-p", "openrig desktop work", "resume", "fixture-thread"];
    expect(await observeCodexRebuildPermissions(fixture({ argv }))).toMatchObject({ state: "observed", profile: "openrig desktop work" });
  });
  it("retains the native-log join for a valid fresh Codex process", async () => {
    expect(await observeCodexRebuildPermissions(fixture({ argv: ["codex", "-p", "managed work"] })))
      .toMatchObject({ state: "observed", profile: "managed work" });
  });
  it("reports unverified when the latest record is after boot but before process start", async () => {
    // 05:00:00.500Z is after the fixture boot at 05:00:00Z and before its 05:00:01Z process start.
    expect(await observeCodexRebuildPermissions(fixture({ postBootPreLaunch: true })))
      .toMatchObject({ state: "unverified" });
  });
  it.each([null, [], ["codex", "resume", "fixture-thread", "bad\0argument"], ["node", "resume", "fixture-thread"]])(
    "does not inspect native records for an opaque or malformed predecessor argv: %j", async argv => {
      const input = fixture({ argv });
      expect(await observeCodexRebuildPermissions(input)).toMatchObject({ state: "unverified" });
      expect(input.readThreadId).not.toHaveBeenCalled();
      expect(input.rollout).not.toHaveBeenCalled();
    });
  it("refuses a thread named only inside a spaced option value", async () => {
    const argv = ["codex", "resume", "--add-dir", "/tmp/fixture-thread", "another-thread"];
    expect(await observeCodexRebuildPermissions(fixture({ argv }))).toMatchObject({ state: "unverified" });
  });
  it.each(["wrongThread", "stale", "incompleteLatest", "turnover"] as const)(
    "discloses unverified observation on %s, rather than using an older/different policy", async reason => {
      expect(await observeCodexRebuildPermissions(fixture({ [reason]: true }))).toMatchObject({ state: "unverified" });
    });
});
