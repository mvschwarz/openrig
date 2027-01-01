// The kernel's Claude sign-in check: a signed-out answer counts only where it can be trusted, and a check that can't
// decide starts Claude with its sign-in reported as unconfirmed. Claude Code doesn't pass CLAUDE_CODE_OAUTH_TOKEN to the
// commands it runs, so a daemon it starts can't see a token login.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as kernelBoot from "../src/domain/kernel-boot.js";
import * as parentSessionEnv from "../src/domain/parent-session-env.js";
import type { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";

const { bootKernelIfNeeded, defaultProbeRuntimes } = kernelBoot;

// Claude Code 2.1.330's answers, as a token-only lane gave them: signed in, exit 0; signed out, exit 1.
const FAKE_CLAUDE = `#!/bin/sh
case "$FAKE_CLAUDE" in
  in) echo '{"loggedIn": true, "authMethod": "oauth_token"}'; exit 0;;
  out) echo '{"loggedIn": false, "authMethod": "none"}'; exit 1;;
  broken) echo 'unexpected failure' >&2; exit 2;;
esac
exit 3
`;
const FAKE_CODEX = "#!/bin/sh\necho 'Not logged in'\nexit 1\n";

let dir: string, specsDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kernel-claude-sign-in-"));
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE); chmodSync(join(dir, "claude"), 0o755);
  writeFileSync(join(dir, "codex"), FAKE_CODEX); chmodSync(join(dir, "codex"), 0o755);
  specsDir = mkdtempSync(join(tmpdir(), "kernel-claude-specs-"));
  const kernelDir = join(specsDir, "rigs/launch/kernel");
  mkdirSync(kernelDir, { recursive: true });
  for (const file of ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"]) writeFileSync(join(kernelDir, file), "name: kernel\n");
  vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
  vi.stubEnv("CODEX_HOME", join(dir, "codex-home"));
  vi.stubEnv("OPENRIG_NO_KERNEL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  parentSessionEnv.recordLaunchingSessionEnv?.([]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(specsDir, { recursive: true, force: true });
});

function deps(probeRuntimes: () => ReturnType<typeof defaultProbeRuntimes>) {
  const bootstrap = vi.fn(async () => ({ runId: "t", status: "ok", stages: [], errors: [], warnings: [] }));
  const warnings: string[] = [];
  return {
    bootstrap,
    warnings,
    deps: {
      rigRepo: { listRigs: () => [], findRigsByName: () => [], findUnarchivedRigsByName: () => [], getRig: () => null,
        getKernelVariantFromBootstrap: () => null } as unknown as RigRepository,
      sessionRegistry: { getSessionsForRig: () => [] } as unknown as SessionRegistry,
      eventBus: { emit: (event: unknown) => event } as unknown as EventBus,
      bootstrapOrchestrator: { bootstrap } as unknown as BootstrapOrchestrator,
      specsDir,
      cwdOverride: specsDir,
      probeRuntimes,
      selectedProviders: () => "claude",
      log: (level: string, message: string) => { if (level === "warn") warnings.push(message); },
      degradedTimeoutMs: 0,
    },
  };
}

describe.skipIf(process.platform === "win32")("the kernel's Claude sign-in check", () => {
  it("a token login answers ok", async () => {
    vi.stubEnv("FAKE_CLAUDE", "in");
    expect((await defaultProbeRuntimes()).claudeCode).toBe("ok");
  });

  it("a signed-out answer from a daemon a plain shell started keeps Claude out", async () => {
    vi.stubEnv("FAKE_CLAUDE", "out");
    expect((await defaultProbeRuntimes({ startedFromClaudeCode: false })).claudeCode).toBe("unavailable");
  });

  it("a signed-out answer from a daemon Claude Code started is unconfirmed, with why", async () => {
    vi.stubEnv("FAKE_CLAUDE", "out");
    const probe = await defaultProbeRuntimes({ startedFromClaudeCode: true });
    expect(probe.claudeCode).toBe("unconfirmed");
    expect(probe.claudeCodeNote).toMatch(/started by a command Claude Code ran.*CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it("an answer it can't use (another exit) is unconfirmed, not signed out", async () => {
    vi.stubEnv("FAKE_CLAUDE", "broken");
    const probe = await defaultProbeRuntimes({ startedFromClaudeCode: false });
    expect(probe.claudeCode).toBe("unconfirmed");
    expect(probe.claudeCodeNote).toContain("exit 2");
  });

  it("no claude on the daemon's PATH keeps Claude out", async () => {
    // An empty folder only: a machine can have its own claude in /usr/bin. exec runs /bin/sh by its absolute path.
    const empty = mkdtempSync(join(dir, "empty-"));
    vi.stubEnv("PATH", empty);
    expect((await defaultProbeRuntimes({ startedFromClaudeCode: true })).claudeCode).toBe("unavailable");
  });

  it("leaves the Codex reading as it was: signed out keeps it out", async () => {
    vi.stubEnv("FAKE_CLAUDE", "in");
    expect((await defaultProbeRuntimes()).codex).toBe("unavailable");
  });

  it("a kernel Claude Code started for a token-only person boots Claude and says its sign-in wasn't confirmed", async () => {
    vi.stubEnv("FAKE_CLAUDE", "out");
    const { deps: d, bootstrap, warnings } = deps(() => defaultProbeRuntimes({ startedFromClaudeCode: true }));
    const tracker = await bootKernelIfNeeded(d);
    const status = tracker.getStatus();
    expect(status.kernelState).not.toBe("auth_blocked");
    expect(status.variant).toBe("rig-claude-only.yaml");
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(status.signInUnconfirmed).toMatch(/Claude's sign-in wasn't confirmed/);
    expect(warnings.some((line) => line.includes("Claude's sign-in wasn't confirmed"))).toBe(true);
    tracker.stop();
  });

  it("a kernel a plain shell started for a signed-out Claude is still auth_blocked", async () => {
    vi.stubEnv("FAKE_CLAUDE", "out");
    const { deps: d, bootstrap } = deps(() => defaultProbeRuntimes({ startedFromClaudeCode: false }));
    const tracker = await bootKernelIfNeeded(d);
    expect(tracker.getStatus().kernelState).toBe("auth_blocked");
    expect(tracker.getStatus().signInUnconfirmed).toBeUndefined();
    expect(bootstrap).not.toHaveBeenCalled();
    tracker.stop();
  });

  it("a signed-in Claude boots with nothing unconfirmed", async () => {
    vi.stubEnv("FAKE_CLAUDE", "in");
    const { deps: d } = deps(() => defaultProbeRuntimes({ startedFromClaudeCode: true }));
    const tracker = await bootKernelIfNeeded(d);
    expect(tracker.getStatus().variant).toBe("rig-claude-only.yaml");
    expect(tracker.getStatus().signInUnconfirmed).toBeUndefined();
    tracker.stop();
  });
});

describe("claudeAuthProbeStatus and the daemon's record of what started it", () => {
  const outcome = (o: Partial<kernelBoot.ProbeOutcome>): kernelBoot.ProbeOutcome =>
    ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, notFound: false, ...o });

  it("reads each answer", () => {
    const read = kernelBoot.claudeAuthProbeStatus;
    expect(read(outcome({ stdout: '{"loggedIn":true}' }), false).status).toBe("ok");
    expect(read(outcome({ exitCode: 1, stdout: '{"loggedIn":false}' }), false).status).toBe("unavailable");
    expect(read(outcome({ exitCode: 1, stdout: '{"loggedIn":false}' }), true).status).toBe("unconfirmed");
    // An older text answer says the same.
    expect(read(outcome({ exitCode: 0, stdout: "Not logged in" }), false).status).toBe("unavailable");
    expect(read(outcome({ exitCode: 0, stdout: "Not logged in" }), true).status).toBe("unconfirmed");
    expect(read(outcome({ exitCode: null, timedOut: true, signal: "SIGTERM" }), false))
      .toMatchObject({ status: "unconfirmed", note: expect.stringContaining("didn't answer within 5 s") });
    expect(read(outcome({ exitCode: 127, notFound: true }), true).status).toBe("unavailable");
    expect(read(outcome({ exitCode: null, signal: "SIGKILL" }), false))
      .toMatchObject({ status: "unconfirmed", note: expect.stringContaining("signal SIGKILL") });
  });

  it("an unconfirmed Claude still chooses a Claude variant", () => {
    expect(kernelBoot.selectVariant({ claudeCode: "unconfirmed", codex: "unavailable" })).toBe("rig-claude-only.yaml");
    expect(kernelBoot.selectVariant({ claudeCode: "unconfirmed", codex: "ok" })).toBe("rig.yaml");
  });

  it("knows the daemon was started from Claude Code once its entry removed CLAUDECODE", () => {
    parentSessionEnv.recordLaunchingSessionEnv([]);
    expect(parentSessionEnv.startedFromClaudeCode()).toBe(false);
    parentSessionEnv.recordLaunchingSessionEnv(["HERDR_PANE_ID"]);
    expect(parentSessionEnv.startedFromClaudeCode()).toBe(false);
    parentSessionEnv.recordLaunchingSessionEnv(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]);
    expect(parentSessionEnv.startedFromClaudeCode()).toBe(true);
  });
});
