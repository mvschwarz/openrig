import { describe, expect, it, vi } from "vitest";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { CodexMemberPermissions } from "../src/domain/codex-member-permissions.js";
import type { CodexPermissionEnvelope } from "../src/domain/codex-rebuild-permissions.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";

// Codex 0.180.0 hands an unset approvals reviewer to automatic review (a model decides) on OpenAI's provider with
// guardian_approval on, approval on-request and the workspace-write sandbox, and a conversation keeps it on every resume.
// OpenRig's floor and an explicit on-request choice ask a person, so they name the person on fresh, resume and fork.

const REVIEWER = ` -c 'approvals_reviewer="user"'`;
const HOME = "/codex-home";
const UNTRUSTED_STOP = "no longer accepts the untrusted approval policy";

function mockTmux(): TmuxAdapter {
  const proof = provenCodexResume("sess-456");
  return mockShellCommand({
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "codex"),
    capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    getPanePid: proof.getPanePid,
  } as unknown as TmuxAdapter);
}

function mockFs(files: Record<string, string> = {}): CodexAdapterFsOps {
  const store: Record<string, string> = { ...files };
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    readBytes: (p: string) => { if (p in store) return Buffer.from(store[p]!); throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    copyFile: (from: string, to: string) => { store[to] = store[from]!; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    listFiles: () => [],
  } as CodexAdapterFsOps;
}

function binding(extra: Partial<NodeBinding> = {}): NodeBinding {
  return { id: "b1", nodeId: "n1", tmuxSession: "r01-qa", tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project", ...extra };
}

type Mode = "fresh" | "resume" | "fork";
const MODES: Mode[] = ["fresh", "resume", "fork"];

async function launch(mode: Mode, seat: NodeBinding, opts: { files?: Record<string, string>; version?: string } = {}) {
  const tmux = mockTmux();
  const proof = provenCodexResume("sess-456");
  const adapter = new CodexRuntimeAdapter({
    tmux, fsOps: mockFs(opts.files), codexHome: HOME, codexSystemConfigDir: "/codex-system", sleep: async () => {},
    listProcesses: (mode === "resume" ? proof.listProcesses : () => []) as never, readResumeEvidence: proof.readResumeEvidence,
    verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    ...(opts.version ? { detectCodexVersion: async () => ({ value: opts.version }) } : {}),
  });
  const result = await adapter.launchHarness(seat, {
    name: "dev-qa@test-rig",
    ...(mode === "resume" ? { resumeToken: "sess-456" } : {}),
    ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-thread-id" } } : {}),
  });
  const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1] as string | undefined;
  return { result, command };
}

const times = (text: string | undefined, part: string) => (text ?? "").split(part).length - 1;

const onRequest: CodexMemberPermissions = { sandbox: "workspace-write", approval: "on-request" };
const onRequestFiles: CodexMemberPermissions = { approval: "on-request", filesystem: { ":minimal": "read", ":workspace_roots": "write" } };
const never: CodexMemberPermissions = { sandbox: "workspace-write", approval: "never" };
const untrusted: CodexMemberPermissions = { sandbox: "workspace-write", approval: "untrusted" };

describe("Codex approvals reviewer: the person on the floor and on-request (fresh, resume, fork)", () => {
  for (const mode of MODES) {
    describe(mode, () => {
      it("the default floor names the person, once", async () => {
        const { result, command } = await launch(mode, binding(), { version: "0.180.0" });
        if (mode !== "fork") expect(result.ok).toBe(true);
        expect(command).toContain(" -s workspace-write");
        expect(times(command, REVIEWER)).toBe(1);
      });

      it("an explicit on-request choice names the person, in the sandbox and filesystem forms", async () => {
        const sandbox = await launch(mode, binding({ codexPermissions: onRequest }), { version: "0.180.0" });
        expect(sandbox.command).toContain(" -s workspace-write -a on-request");
        expect(times(sandbox.command, REVIEWER)).toBe(1);
        if (mode === "fork") return; // a fork with a filesystem choice is checked by its own preflight
        const files = await launch(mode, binding({ codexPermissions: onRequestFiles }), { version: "0.180.0" });
        expect(files.command).toContain(" -a on-request");
        expect(times(files.command, REVIEWER)).toBe(1);
      });

      it("a reviewer the seat's own Codex config names is left to decide", async () => {
        const { command } = await launch(mode, binding(), { version: "0.180.0", files: { [`${HOME}/config.toml`]: 'approvals_reviewer = "auto_review"\n' } });
        expect(command).toContain(" -s workspace-write");
        expect(command).not.toContain("approvals_reviewer");
      });

      it("a reviewer the selected profile names is left to decide, in its file or its [profiles] table", async () => {
        const seat = binding({ codexConfigProfile: "work", codexPermissions: onRequest });
        const file = await launch(mode, seat, { version: "0.180.0", files: { [`${HOME}/work.config.toml`]: 'approvals_reviewer = "user"\n' } });
        expect(file.command).toContain(" -p 'work' -s workspace-write -a on-request");
        expect(file.command).not.toContain("approvals_reviewer");
        const table = await launch(mode, seat, { version: "0.180.0", files: { [`${HOME}/config.toml`]: '[profiles.work]\napprovals_reviewer = "auto_review"\n' } });
        expect(table.command).not.toContain("approvals_reviewer");
        // Another profile's table, or an app's own reviewer, isn't this seat's choice.
        const other = await launch(mode, seat, { version: "0.180.0", files: { [`${HOME}/config.toml`]: '[profiles.home]\napprovals_reviewer = "auto_review"\n[apps._default]\napprovals_reviewer = "auto_review"\n' } });
        expect(times(other.command, REVIEWER)).toBe(1);
      });

      it("never and full bypass are unchanged", async () => {
        const n = await launch(mode, binding({ codexPermissions: never }), { version: "0.180.0" });
        expect(n.command).toContain(" -s workspace-write -a never");
        expect(n.command).not.toContain("approvals_reviewer");
        const bypass = await launch(mode, binding({ launchPosture: "full_bypass" }), { version: "0.180.0" });
        expect(bypass.command).toContain(" -s danger-full-access -a never");
        expect(bypass.command).not.toContain("approvals_reviewer");
      });

      it("a named profile alone chooses its own approvals, so nothing is added", async () => {
        const { command } = await launch(mode, binding({ codexConfigProfile: "work" }), { version: "0.180.0" });
        expect(command).toContain(" -p 'work'");
        expect(command).not.toContain("approvals_reviewer");
      });
    });
  }

  it("ambient YOLO (danger-full-access, no workspace-write) is unchanged", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const { command } = await launch("fresh", binding(), { version: "0.180.0" });
      expect(command).toContain(" -s danger-full-access");
      expect(command).not.toContain("approvals_reviewer");
    } finally { vi.unstubAllEnvs(); }
  });

  it("an older Codex gets the same flag: it knows the key (0.115.0 and later) or ignores it", async () => {
    for (const version of ["0.114.0", "0.148.0", "0.171.0"]) {
      const { command } = await launch("fresh", binding(), { version });
      expect(times(command, REVIEWER)).toBe(1);
    }
  });

  it("a rebuild that carries on-request names the person too; one that carries never doesn't", async () => {
    const envelope = (approvalPolicy: CodexPermissionEnvelope["approvalPolicy"]) => ({ approvalPolicy, sandboxPolicy: { type: "workspace-write",
      network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false } }) satisfies CodexPermissionEnvelope;
    const a = await launch("fresh", binding({ codexRebuildPermissions: envelope("on-request") }), { version: "0.180.0" });
    expect(times(a.command, REVIEWER)).toBe(1);
    const b = await launch("fresh", binding({ codexRebuildPermissions: envelope("never") }), { version: "0.180.0" });
    expect(b.command).not.toContain("approvals_reviewer");
  });
});

describe("Codex untrusted approval: retired in Codex 0.149.0", () => {
  for (const mode of MODES) {
    it(`${mode}: on Codex 0.180.0 nothing is sent, and the launch says why and what to choose`, async () => {
      const { result, command } = await launch(mode, binding({ codexPermissions: untrusted }), { version: "0.180.0" });
      expect(command).toBeUndefined();
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(UNTRUSTED_STOP) });
      expect((result as { error: string }).error).toContain("on-request");
    });
  }

  it("Codex 0.148.0 still accepts -a untrusted, so it is sent there, with no reviewer", async () => {
    const { command } = await launch("fresh", binding({ codexPermissions: untrusted }), { version: "0.148.0" });
    expect(command).toContain(" -s workspace-write -a untrusted");
    expect(command).not.toContain("approvals_reviewer");
  });

  it("an unread version leaves the launch to Codex, as before", async () => {
    const { command } = await launch("fresh", binding({ codexPermissions: untrusted }));
    expect(command).toContain(" -a untrusted");
  });

  it("a rebuild that carries untrusted stops the same way on a Codex that retired it", async () => {
    const envelope = { approvalPolicy: "untrusted", sandboxPolicy: { type: "read-only" } } satisfies CodexPermissionEnvelope;
    const { result, command } = await launch("fresh", binding({ codexRebuildPermissions: envelope }), { version: "0.180.0" });
    expect(command).toBeUndefined();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(UNTRUSTED_STOP) });
  });
});

describe("restore's resume path", () => {
  const sendCommand = (adapter: CodexResumeAdapter, tmux: TmuxAdapter, permissions?: CodexMemberPermissions, profile?: string) =>
    adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", profile ?? null, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, permissions).then((result) => ({ result, command: vi.mocked(tmux.sendText).mock.calls[0]?.[1] as string | undefined }));

  it("the floor and on-request name the person; never doesn't", async () => {
    for (const [permissions, expected] of [[undefined, 1], [onRequest, 1], [never, 0]] as const) {
      const tmux = mockTmux();
      const { command } = await sendCommand(new CodexResumeAdapter(tmux, { sleep: async () => {}, codexVersion: async () => "0.180.0" }), tmux, permissions);
      expect(times(command, REVIEWER)).toBe(expected);
    }
  });

  it("asks the runtime adapter's reader, with the seat's home, folder, profile and approval", async () => {
    const tmux = mockTmux();
    const approvalsReviewerArg = vi.fn(() => "");
    const adapter = new CodexResumeAdapter(tmux, { sleep: async () => {}, codexHome: HOME, codexVersion: async () => "0.180.0", approvalsReviewerArg,
      exec: async () => "" });
    const { command } = await sendCommand(adapter, tmux, onRequest, "work");
    expect(approvalsReviewerArg).toHaveBeenCalledWith(HOME, { cwd: "/repo", profile: "work" }, "on-request");
    expect(command).not.toContain("approvals_reviewer");
  });

  it("untrusted on Codex 0.180.0 sends nothing and says why", async () => {
    const tmux = mockTmux();
    const { result, command } = await sendCommand(new CodexResumeAdapter(tmux, { sleep: async () => {}, codexVersion: async () => "0.180.0" }), tmux, untrusted);
    expect(command).toBeUndefined();
    expect(result).toMatchObject({ ok: false, code: "resume_failed", message: expect.stringContaining(UNTRUSTED_STOP) });
  });
});
