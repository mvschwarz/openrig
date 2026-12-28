// V0.3.1 slice 05 kernel-rig-as-default — kernel auto-boot tests.
//
// Covers HG-2 (variant selection), HG-3 (auth-block 3-part error),
// HG-4 (already-managed short-circuit), HG-6 (--no-kernel flag via
// OPENRIG_NO_KERNEL env). Forward-fix #3 architectural amendment:
// bootKernelIfNeeded now returns a KernelBootTracker; the bootstrap
// runs in the background. Tests await microtasks to observe the
// post-bootstrap tracker state.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  bootKernelIfNeeded,
  expectedKernelSeats,
  selectVariant,
  kernelAlreadyManaged,
  authBlockMessage,
  chosenRuntimes,
  probeCodexReadiness,
  selectCodexProviderAuth,
  type KernelBootDeps,
  type RuntimeAuthStatus,
} from "../src/domain/kernel-boot.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import type { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createTestApp } from "./helpers/test-app.js";

function makeRigRepo(existingRigs: Array<{ id?: string; name: string }>): RigRepository {
  return {
    listRigs: () => existingRigs,
    findRigsByName: (name: string) => existingRigs.filter((r) => r.name === name),
    findUnarchivedRigsByName: (name: string) => existingRigs.filter((r) => r.name === name),
    getRig: () => null,
    getKernelVariantFromBootstrap: () => null,
  } as unknown as RigRepository;
}

function makeSessionRegistry(sessionsByRig: Record<string, Array<{ sessionName: string; runtime?: string; startupStatus: string }>> = {}): SessionRegistry {
  return {
    getSessionsForRig: (rigId: string) => sessionsByRig[rigId] ?? [],
  } as unknown as SessionRegistry;
}

function makeEventBus(): { bus: EventBus; emitted: Array<{ type: string }> } {
  const emitted: Array<{ type: string }> = [];
  const bus = {
    emit: (event: { type: string }) => {
      emitted.push(event);
      return event;
    },
  } as unknown as EventBus;
  return { bus, emitted };
}

function makeBootstrapMock(result?: { errors?: string[]; throwError?: Error }) {
  return {
    bootstrap: vi.fn(async () => {
      if (result?.throwError) throw result.throwError;
      return {
        runId: "test",
        status: "ok",
        stages: [],
        errors: result?.errors ?? [],
        warnings: [],
      };
    }),
  } as unknown as BootstrapOrchestrator;
}

/** Await pending microtasks so tracker's bootstrap-promise handlers can
 *  fire before status is read. The setImmediate hop is enough for
 *  vi.fn-wrapped async mocks that resolve in the same tick. */
async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeBaseDeps(
  overrides: Partial<KernelBootDeps>,
  specsDir: string,
): KernelBootDeps {
  return {
    rigRepo: makeRigRepo([]),
    sessionRegistry: makeSessionRegistry(),
    eventBus: makeEventBus().bus,
    bootstrapOrchestrator: makeBootstrapMock(),
    specsDir,
    cwdOverride: specsDir,
    probeRuntimes: async () => ({ claudeCode: "ok", codex: "ok" }),
    log: () => {},
    degradedTimeoutMs: 0, // disable degraded timer for default tests
    ...overrides,
  };
}

let tmpSpecsDir: string;

// An ambient no-kernel opt-out is an operator override. These tests exercise the flag themselves, so
// start from unset and restore the ambient value when the file ends, even after a failure.
beforeAll(() => { vi.stubEnv("OPENRIG_NO_KERNEL", undefined); });
afterAll(() => { vi.unstubAllEnvs(); });

beforeEach(() => {
  tmpSpecsDir = mkdtempSync(join(tmpdir(), "kernel-boot-"));
  const kernelDir = join(tmpSpecsDir, "rigs/launch/kernel");
  mkdirSync(kernelDir, { recursive: true });
  writeFileSync(join(kernelDir, "rig.yaml"), "name: kernel\n");
  writeFileSync(join(kernelDir, "rig-claude-only.yaml"), "name: kernel\n");
  writeFileSync(join(kernelDir, "rig-codex-only.yaml"), "name: kernel\n");
});

afterEach(() => {
  delete process.env.OPENRIG_NO_KERNEL;
  if (tmpSpecsDir) rmSync(tmpSpecsDir, { recursive: true, force: true });
});

it("cold-boots a shipped kernel through the real bootstrap and persists built-in grouping provenance", async () => {
  const db = cloneAllMigrationsTestDb();
  const setup = createTestApp(db, { podInstantiatorFsOps: {
    readFile: (path) => readFileSync(path, "utf8"),
    exists: existsSync,
  } });
  // startup.ts resolves ../specs from the daemon's src/ or dist/; use that shipped directory, not tmpSpecsDir.
  const specsDir = fileURLToPath(new URL("../specs", import.meta.url));
  const bootstrap = vi.spyOn(setup.bootstrapOrchestrator, "bootstrap");
  const tracker = await bootKernelIfNeeded(makeBaseDeps({
    rigRepo: setup.rigRepo,
    sessionRegistry: setup.sessionRegistry,
    eventBus: setup.eventBus,
    bootstrapOrchestrator: setup.bootstrapOrchestrator,
    cwdOverride: tmpSpecsDir,
    selectedProviders: () => "claude",
    probeRuntimes: async () => ({ claudeCode: "ok", codex: "unavailable" }),
  }, specsDir));
  try {
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(bootstrap.mock.calls[0]?.[0].sourceRef).toBe(join(specsDir, "rigs/launch/kernel/rig-claude-only.yaml"));
    const boot = bootstrap.mock.results[0];
    if (!boot || boot.type !== "return") throw new Error("Kernel boot did not call bootstrap");
    const result = await boot.value;
    expect(result.errors).toEqual([]);
    expect(result.status).toBe("completed");
    if (!result.rigId) throw new Error("Kernel boot returned no rig id");
    const kernel = setup.rigRepo.getRig(result.rigId);
    if (!kernel) throw new Error("Kernel boot created no rig");
    expect(kernel.nodes.map(n => n.logicalId).sort()).toEqual(["advisor.lead", "operator.agent", "operator.human", "queue.worker"]);
    for (const node of kernel.nodes) {
      expect(setup.rigRepo.getNodeBuiltinKernelSeatSliceRig(node.id)).toBe("kernel");
      expect(setup.rigRepo.getNodeSeatSliceRig(node.id)).toBeUndefined();
    }
  } finally {
    tracker.stop();
    db.close();
  }
});

describe("selectVariant — auth-state → variant mapping", () => {
  it("picks rig.yaml when both runtimes available", () => {
    expect(selectVariant({ claudeCode: "ok", codex: "ok" })).toBe("rig.yaml");
  });
  it("picks rig-claude-only.yaml when only Claude available", () => {
    expect(selectVariant({ claudeCode: "ok", codex: "unavailable" })).toBe("rig-claude-only.yaml");
  });
  it("picks rig-codex-only.yaml when only Codex available", () => {
    expect(selectVariant({ claudeCode: "unavailable", codex: "ok" })).toBe("rig-codex-only.yaml");
  });
});

describe("kernel variant from existing bootstrap history", () => {
  it.each([
    ["rig.yaml", false], ["rig-claude-only.yaml", false], ["rig-codex-only.yaml", false],
    ["rig.yaml", true], ["rig-claude-only.yaml", true], ["rig-codex-only.yaml", true],
  ] as const)("reads an older kernel's %s selection (opt-out: %s)", async (variant, optOut) => {
    const db = cloneAllMigrationsTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("kernel");
      db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref, rig_id, status) VALUES (?, ?, ?, ?, ?)")
        .run("older-boot", "rig_spec", join(tmpSpecsDir, "rigs/launch/kernel", variant), rig.id, "partial");
      if (optOut) process.env.OPENRIG_NO_KERNEL = "1";
      const probe = vi.fn(async () => ({ claudeCode: "ok", codex: "ok" } as const));
      const restore = vi.fn(async () => ({ errors: [] }));
      const bootstrap = makeBootstrapMock();
      const tracker = await bootKernelIfNeeded(makeBaseDeps({
        rigRepo, probeRuntimes: probe, restoreLostKernel: restore, bootstrapOrchestrator: bootstrap,
      }, tmpSpecsDir));
      try {
        expect(tracker.getStatus().variant).toBe(variant);
        expect(probe).not.toHaveBeenCalled();
        expect(restore).not.toHaveBeenCalled();
        expect(bootstrap.bootstrap).not.toHaveBeenCalled();
      } finally { tracker.stop(); }
    } finally { db.close(); }
  });
});

describe("kernel variant persistence", () => {
  it.each([
    ["ok", "ok", "rig.yaml"],
    ["ok", "unavailable", "rig-claude-only.yaml"],
    ["unavailable", "ok", "rig-codex-only.yaml"],
  ] as const)("keeps the %s/%s selection after reopening the database", async (claudeCode, codex, variant) => {
    const dbPath = join(tmpSpecsDir, "kernel.db");
    let db = createDb(dbPath);
    try {
      migrate(db, ALL_MIGRATIONS);
      let rigRepo = new RigRepository(db);
      const bootstrap = makeBootstrapMock();
      let rigId = "";
      vi.mocked(bootstrap.bootstrap).mockImplementationOnce(async (input) => {
        rigId = rigRepo.createRig("kernel").id;
        const history = new BootstrapRepository(db);
        const run = history.createRun(input.sourceKind, input.sourceRef);
        history.updateRunStatus(run.id, "completed", { rigId });
        return { runId: run.id, status: "completed", rigId, stages: [], errors: [], warnings: [] };
      });
      const tracker = await bootKernelIfNeeded(makeBaseDeps({
        rigRepo, bootstrapOrchestrator: bootstrap,
        probeRuntimes: async () => ({ claudeCode, codex }),
      }, tmpSpecsDir));
      await flushPromises();
      tracker.stop();
      expect(rigRepo.getKernelVariantFromBootstrap(rigId, tmpSpecsDir)).toBe(variant);
      db.close();
      db = createDb(dbPath);
      rigRepo = new RigRepository(db);
      const probe = vi.fn(async () => ({ claudeCode: "unavailable", codex: "unavailable" } as const));
      const restarted = await bootKernelIfNeeded(makeBaseDeps({ rigRepo, probeRuntimes: probe }, tmpSpecsDir));
      expect(restarted.getStatus().variant).toBe(variant);
      expect(probe).not.toHaveBeenCalled();
      expect(rigRepo.getKernelVariantFromBootstrap(rigId, tmpSpecsDir)).toBe(variant);
      restarted.stop();
    } finally {
      db.close();
    }
  });

  it("records a partially launched kernel by the bootstrap result's id", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const bootstrap = makeBootstrapMock();
      let rigId = "";
      let otherId = "";
      vi.mocked(bootstrap.bootstrap).mockImplementationOnce(async (input) => {
        otherId = rigRepo.createRig("kernel").id;
        rigRepo.archiveRig(otherId);
        rigId = rigRepo.createRig("kernel").id;
        const history = new BootstrapRepository(db);
        const run = history.createRun(input.sourceKind, input.sourceRef);
        history.updateRunStatus(run.id, "partial", { rigId });
        return { runId: run.id, status: "partial", rigId, stages: [], errors: ["seat failed"], warnings: [] };
      });
      const tracker = await bootKernelIfNeeded(makeBaseDeps({ rigRepo, bootstrapOrchestrator: bootstrap }, tmpSpecsDir));
      await flushPromises();
      expect(tracker.getStatus().kernelState).toBe("bootstrap_failed");
      expect(rigRepo.getKernelVariantFromBootstrap(rigId, tmpSpecsDir)).toBe("rig.yaml");
      expect(rigRepo.getKernelVariantFromBootstrap(otherId, tmpSpecsDir)).toBeNull();
      tracker.stop();
    } finally {
      db.close();
    }
  });

  it("leaves an existing kernel without a recorded selection unmarked", async () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("kernel");
      const tracker = await bootKernelIfNeeded(makeBaseDeps({ rigRepo }, tmpSpecsDir));
      expect(tracker.getStatus().variant).toBeNull();
      expect(rigRepo.getKernelVariantFromBootstrap(rig.id, tmpSpecsDir)).toBeNull();
      tracker.stop();
    } finally {
      db.close();
    }
  });
});

describe("kernelAlreadyManaged — short-circuit predicate", () => {
  it("returns true when a rig named 'kernel' exists", () => {
    expect(kernelAlreadyManaged(makeRigRepo([{ name: "kernel" }, { name: "other" }]))).toBe(true);
  });
  it("returns false when no rig is named 'kernel' (case-sensitive)", () => {
    expect(kernelAlreadyManaged(makeRigRepo([{ name: "Kernel" }, { name: "other" }]))).toBe(false);
  });
  it("returns false on an empty rig list", () => {
    expect(kernelAlreadyManaged(makeRigRepo([]))).toBe(false);
  });
});

describe("authBlockMessage — 3-part error contract", () => {
  it("includes Error/Reason/Fix lines per building-agent-software skill discipline", () => {
    const msg = authBlockMessage();
    expect(msg).toMatch(/^Error:/m);
    expect(msg).toMatch(/^Reason:/m);
    expect(msg).toMatch(/^Fix:/m);
    expect(msg).toContain("claude auth login");
    expect(msg).toContain("codex login");
  });
});

describe("bootKernelIfNeeded — short-circuit branches", () => {
  it("returns skipped tracker when OPENRIG_NO_KERNEL=1", async () => {
    process.env.OPENRIG_NO_KERNEL = "1";
    const bootstrap = makeBootstrapMock();
    const tracker = await bootKernelIfNeeded(makeBaseDeps({ bootstrapOrchestrator: bootstrap }, tmpSpecsDir));
    expect(tracker.getStatus().kernelState).toBe("skipped");
    expect(tracker.getStatus().detail).toBe("OPENRIG_NO_KERNEL=1");
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).not.toHaveBeenCalled();
  });

  it("returns skipped tracker when a kernel rig is already managed", async () => {
    const bootstrap = makeBootstrapMock();
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      rigRepo: makeRigRepo([{ name: "kernel" }]),
      bootstrapOrchestrator: bootstrap,
    }, tmpSpecsDir));
    expect(tracker.getStatus().kernelState).toBe("skipped");
    expect(tracker.getStatus().detail).toContain("already managed");
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).not.toHaveBeenCalled();
  });

  it("returns auth_blocked tracker when neither runtime is available", async () => {
    const bootstrap = makeBootstrapMock();
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      bootstrapOrchestrator: bootstrap,
      probeRuntimes: async () => ({ claudeCode: "unavailable", codex: "unavailable" }),
    }, tmpSpecsDir));
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("auth_blocked");
    expect(status.detail).toMatch(/^Error: Kernel rig cannot boot/);
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).not.toHaveBeenCalled();
  });

  it("returns spec_missing tracker when the chosen variant file doesn't exist", async () => {
    rmSync(join(tmpSpecsDir, "rigs/launch/kernel/rig.yaml"));
    const bootstrap = makeBootstrapMock();
    const tracker = await bootKernelIfNeeded(makeBaseDeps({ bootstrapOrchestrator: bootstrap }, tmpSpecsDir));
    expect(tracker.getStatus().kernelState).toBe("spec_missing");
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).not.toHaveBeenCalled();
  });
});

describe("bootKernelIfNeeded — fire-and-forget bootstrap", () => {
  it("fires bootstrap in the background with the resolved variant + correct opts", async () => {
    // Hold the bootstrap mock open so we can observe the in-flight
    // booting state deterministically before the promise resolves.
    let release: () => void = () => {};
    const blocked = new Promise<void>((r) => { release = r; });
    const bootstrap = {
      bootstrap: vi.fn(async () => {
        await blocked;
        return { runId: "t", status: "ok", stages: [], errors: [], warnings: [] };
      }),
    } as unknown as BootstrapOrchestrator;
    const tracker = await bootKernelIfNeeded(makeBaseDeps({ bootstrapOrchestrator: bootstrap }, tmpSpecsDir));
    expect(tracker.getStatus().kernelState).toBe("booting");
    expect(tracker.getStatus().variant).toBe("rig.yaml");
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).toHaveBeenCalledOnce();
    const opts = (bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap.mock.calls[0]![0];
    expect(opts.mode).toBe("apply");
    expect(opts.sourceRef).toBe(join(tmpSpecsDir, "rigs/launch/kernel", "rig.yaml"));
    expect(opts.sourceKind).toBe("rig_spec");
    expect(opts.autoApprove).toBe(true);
    // A new kernel works in the workspace's own `kernel` folder, prepared here, not in the workspace above its projects.
    expect(opts.cwdOverride).toBe(join(tmpSpecsDir, "kernel"));
    expect(statSync(join(tmpSpecsDir, "kernel")).isDirectory()).toBe(true);
    release();
    tracker.stop();
  });

  it("starts a new kernel in the workspace root, as before, when its folder can't be prepared, and refuses nothing", async () => {
    // A file where the folder would go, and a workspace root that doesn't exist.
    writeFileSync(join(tmpSpecsDir, "kernel"), "a user's file\n");
    const missing = join(tmpSpecsDir, "no-workspace");
    for (const workspaceRoot of [tmpSpecsDir, missing]) {
      const bootstrap = makeBootstrapMock();
      const warnings: string[] = [];
      const tracker = await bootKernelIfNeeded(makeBaseDeps({ bootstrapOrchestrator: bootstrap, cwdOverride: workspaceRoot,
        log: (level, message) => { if (level === "warn") warnings.push(message); } }, tmpSpecsDir));
      expect(tracker.getStatus().kernelState).toBe("booting");
      const opts = (bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap.mock.calls[0]![0];
      expect(opts.cwdOverride).toBe(workspaceRoot);
      expect(warnings).toEqual([expect.stringContaining(join(workspaceRoot, "kernel"))]);
      tracker.stop();
    }
    expect(readFileSync(join(tmpSpecsDir, "kernel"), "utf8")).toBe("a user's file\n");
    expect(existsSync(missing)).toBe(false);
  });

  it("transitions to bootstrap_failed when orchestrator returns errors (post-flush)", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      bootstrapOrchestrator: makeBootstrapMock({ errors: ["preflight: tmux missing"] }),
    }, tmpSpecsDir));
    await flushPromises();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toContain("tmux missing");
    tracker.stop();
  });

  it("transitions to bootstrap_failed and surfaces thrown error message (post-flush)", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      bootstrapOrchestrator: makeBootstrapMock({ throwError: new Error("network blip") }),
    }, tmpSpecsDir));
    await flushPromises();
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("bootstrap_failed");
    expect(status.detail).toBe("network blip");
    tracker.stop();
  });

  it("uses the claude-only variant when only Claude is available", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      probeRuntimes: async () => ({ claudeCode: "ok", codex: "unavailable" }),
    }, tmpSpecsDir));
    expect(tracker.getStatus().variant).toBe("rig-claude-only.yaml");
    tracker.stop();
  });

  it("uses the codex-only variant when only Codex is available", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      probeRuntimes: async () => ({ claudeCode: "unavailable", codex: "ok" }),
    }, tmpSpecsDir));
    expect(tracker.getStatus().variant).toBe("rig-codex-only.yaml");
    tracker.stop();
  });
});

// The providers the person chose at rig setup --providers (provider.selected).
describe("bootKernelIfNeeded — only the providers chosen at setup count", () => {
  it("boots the Codex-only kernel when Codex was chosen, even with Claude signed in", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({ selectedProviders: () => "codex" }, tmpSpecsDir));
    expect(tracker.getStatus().variant).toBe("rig-codex-only.yaml");
    tracker.stop();
  });

  it("keeps today's choice when no providers were recorded", async () => {
    const tracker = await bootKernelIfNeeded(makeBaseDeps({ selectedProviders: () => "" }, tmpSpecsDir));
    expect(tracker.getStatus().variant).toBe("rig.yaml");
    tracker.stop();
  });

  it("reads the choice from the provider.selected setting by default", async () => {
    process.env["OPENRIG_PROVIDER_SELECTED"] = "claude";
    try {
      const tracker = await bootKernelIfNeeded(makeBaseDeps({}, tmpSpecsDir));
      expect(tracker.getStatus().variant).toBe("rig-claude-only.yaml");
      tracker.stop();
    } finally {
      delete process.env["OPENRIG_PROVIDER_SELECTED"];
    }
  });

  it("names the chosen provider and its login when it isn't signed in, instead of falling back to another", async () => {
    const bootstrap = makeBootstrapMock();
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      bootstrapOrchestrator: bootstrap,
      selectedProviders: () => "codex",
      probeRuntimes: async () => ({ claudeCode: "ok", codex: "unavailable" }),
    }, tmpSpecsDir));
    const status = tracker.getStatus();
    expect(status.kernelState).toBe("auth_blocked");
    expect(status.detail).toMatch(/^Error: .*\(codex\)/m);
    expect(status.detail).toMatch(/^Reason: .*provider\.selected/m);
    expect(status.detail).toMatch(/^Fix: Run `codex login`, or change the choice with rig setup --providers/m);
    expect(status.detail).not.toContain("claude auth login");
    expect((bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap).not.toHaveBeenCalled();
  });

  it("marks only unchosen providers unavailable", () => {
    const both = { claudeCode: "ok", codex: "ok" } as const;
    expect(chosenRuntimes(both, "")).toEqual(both);
    expect(chosenRuntimes(both, "claude,codex")).toEqual(both);
    expect(chosenRuntimes(both, "claude")).toEqual({ claudeCode: "ok", codex: "unavailable" });
    expect(chosenRuntimes({ claudeCode: "unavailable", codex: "ok" }, "codex")).toEqual({ claudeCode: "unavailable", codex: "ok" });
  });
});

// Issue #194 — a Codex provider that does not use an OpenAI login.
const BEDROCK_CONFIG = [
  'model_provider = "bedrock-runtime-us"',
  "",
  "[model_providers.bedrock-runtime-us]",
  'name = "Amazon Bedrock Runtime"',
  'env_key = "AWS_BEARER_TOKEN_BEDROCK"',
  'wire_api = "responses"',
  "requires_openai_auth = false",
  "",
].join("\n");

function codexProbe(opts: { config: string | null; env?: Record<string, string>; loggedIn?: boolean; installed?: boolean }) {
  const ran: string[] = [];
  const run = async (cmd: string): Promise<RuntimeAuthStatus> => {
    ran.push(cmd);
    if (opts.installed === false) return "unavailable";
    if (cmd === "codex login status") return opts.loggedIn ? "ok" : "unavailable";
    return "ok";
  };
  return { ran, deps: { run, readConfig: () => opts.config, env: opts.env ?? {} } };
}

describe("selectCodexProviderAuth — provider-aware Codex readiness (#194)", () => {
  it("uses the credential variable only for an explicit non-OpenAI provider with env_key", () => {
    expect(selectCodexProviderAuth(BEDROCK_CONFIG)).toEqual({
      kind: "env-key", providerId: "bedrock-runtime-us", envKey: "AWS_BEARER_TOKEN_BEDROCK",
    });
  });

  it("keeps the OpenAI login check for every unresolved or OpenAI-auth case", () => {
    expect(selectCodexProviderAuth(null)).toEqual({ kind: "openai-login" });
    expect(selectCodexProviderAuth('model_provider = "openai"\n')).toEqual({ kind: "openai-login" });
    expect(selectCodexProviderAuth(BEDROCK_CONFIG.replace("requires_openai_auth = false", "requires_openai_auth = true")).kind).toBe("openai-login");
    expect(selectCodexProviderAuth(BEDROCK_CONFIG.replace("requires_openai_auth = false", "")).kind).toBe("openai-login");
    expect(selectCodexProviderAuth(BEDROCK_CONFIG.replace('env_key = "AWS_BEARER_TOKEN_BEDROCK"', "")).kind).toBe("openai-login");
    expect(selectCodexProviderAuth(BEDROCK_CONFIG.replace('model_provider = "bedrock-runtime-us"', 'model_provider = "missing"')).kind).toBe("openai-login");
    expect(selectCodexProviderAuth('model_provider = "__proto__"\n')).toEqual({ kind: "openai-login" });
    expect(selectCodexProviderAuth("model_provider = [broken")).toEqual({ kind: "openai-login", unresolved: "config.toml could not be parsed" });
    expect(selectCodexProviderAuth(`profile = "work"\n${BEDROCK_CONFIG}`).kind).toBe("openai-login");
  });
});

describe("probeCodexReadiness — the kernel's Codex probe (#194)", () => {
  it("reports ok for the Bedrock provider with its token set and no OpenAI login, without running codex login status", async () => {
    const probe = codexProbe({ config: BEDROCK_CONFIG, env: { AWS_BEARER_TOKEN_BEDROCK: "synthetic-token" }, loggedIn: false });
    expect(await probeCodexReadiness(probe.deps)).toBe("ok");
    expect(probe.ran).toEqual(["codex --version"]);
  });

  it("reports unavailable when the provider's variable is missing or blank", async () => {
    for (const env of [{}, { AWS_BEARER_TOKEN_BEDROCK: "   " }]) {
      const probe = codexProbe({ config: BEDROCK_CONFIG, env, loggedIn: true });
      expect(await probeCodexReadiness(probe.deps)).toBe("unavailable");
      expect(probe.ran).not.toContain("codex login status");
    }
  });

  it("reports unavailable when the Codex executable is missing even with the token set", async () => {
    const probe = codexProbe({ config: BEDROCK_CONFIG, env: { AWS_BEARER_TOKEN_BEDROCK: "synthetic-token" }, installed: false });
    expect(await probeCodexReadiness(probe.deps)).toBe("unavailable");
  });

  it("keeps the OpenAI login result for default, OpenAI-auth and malformed configurations", async () => {
    for (const config of [null, 'model_provider = "openai"\n', "model_provider = [broken"]) {
      for (const loggedIn of [true, false]) {
        const probe = codexProbe({ config, env: { AWS_BEARER_TOKEN_BEDROCK: "synthetic-token" }, loggedIn });
        expect(await probeCodexReadiness(probe.deps)).toBe(loggedIn ? "ok" : "unavailable");
        expect(probe.ran).toEqual(["codex login status"]);
      }
    }
  });

  it("lets the kernel select the Codex variant for a Bedrock-only machine", async () => {
    const probe = codexProbe({ config: BEDROCK_CONFIG, env: { AWS_BEARER_TOKEN_BEDROCK: "synthetic-token" }, loggedIn: false });
    const tracker = await bootKernelIfNeeded(makeBaseDeps({
      probeRuntimes: async () => ({ claudeCode: "unavailable", codex: await probeCodexReadiness(probe.deps) }),
    }, tmpSpecsDir));
    expect(tracker.getStatus().variant).toBe("rig-codex-only.yaml");
    tracker.stop();
  });
});

describe("expectedKernelSeats — the roster a boot failure must recover (#1042)", () => {
  it("reads each pod member of the shipped kernel variants as pod.member", () => {
    const kernelDir = fileURLToPath(new URL("../specs/rigs/launch/kernel/", import.meta.url));
    for (const variant of ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"]) {
      expect(expectedKernelSeats(join(kernelDir, variant))).toEqual(["advisor.lead", "operator.human", "operator.agent", "queue.worker"]);
    }
  });

  it("returns null when the roster can't be known, so a failure stays current", () => {
    const cases: Record<string, string> = {
      "no-pods.yaml": "name: kernel\n",
      "empty-pods.yaml": "name: kernel\npods: []\n",
      "member-without-id.yaml": "name: kernel\npods:\n  - id: queue\n    members:\n      - runtime: codex\n",
      "malformed.yaml": "name: kernel\npods: [\n",
    };
    for (const [file, yaml] of Object.entries(cases)) {
      writeFileSync(join(tmpSpecsDir, file), yaml);
      expect(expectedKernelSeats(join(tmpSpecsDir, file))).toBeNull();
    }
    expect(expectedKernelSeats(join(tmpSpecsDir, "missing.yaml"))).toBeNull();
  });
});
