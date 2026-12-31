import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { evaluateWaitTargets, deriveEnvHealth } from "../src/domain/services-readiness.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import type { RigServicesSpec } from "../src/domain/types.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

function mockExec(responses?: Record<string, string | Error>): ExecFn {
  return async (cmd: string) => {
    if (responses) {
      for (const [pattern, response] of Object.entries(responses)) {
        if (cmd.includes(pattern)) {
          if (response instanceof Error) throw response;
          return response;
        }
      }
    }
    return "";
  };
}

/** A local HTTP fixture the wait-target probe can reach. */
async function startHealthServer(status = 200): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(status, status === 101 ? { Connection: "Upgrade", Upgrade: "test" } : {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/sys/health`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** A port nothing listens on, so a probe fails by connection refusal. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const COMPOSE_PS_LINE = JSON.stringify({
  Service: "vault",
  Name: "myproject-vault-1",
  State: "running",
  Status: "Up 5 seconds",
  Health: "healthy",
  Labels: "com.docker.compose.oneoff=False",
});

const COMPOSE_PS_ARRAY = JSON.stringify([
  { Service: "vault", Name: "myproject-vault-1", State: "running", Status: "Up 5 seconds", Health: "healthy", Labels: "com.docker.compose.oneoff=False" },
  { Service: "redis", Name: "myproject-redis-1", State: "running", Status: "Up 3 seconds", Health: "", Labels: "com.docker.compose.oneoff=False" },
]);

describe("ComposeServicesAdapter", () => {
  it("up calls docker compose up -d with correct flags", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    await adapter.up({ composeFile: "/tmp/docker-compose.yml", projectName: "my-rig" });

    expect(exec).toHaveBeenCalledOnce();
    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("docker compose");
    expect(cmd).toContain("-f '/tmp/docker-compose.yml'");
    expect(cmd).toContain("-p 'my-rig'");
    expect(cmd).toContain("up -d");
    expect(cmd).not.toContain("--wait"); // readiness is separate
  });

  it("down calls docker compose down", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    await adapter.down({ composeFile: "/tmp/dc.yml", projectName: "rig", policy: "down" });

    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("down");
    expect(cmd).not.toContain("--volumes");
  });

  it("down with down_and_volumes passes --volumes", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    await adapter.down({ composeFile: "/tmp/dc.yml", projectName: "rig", policy: "down_and_volumes" });

    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("--volumes");
  });

  it("down with leave_running is a no-op", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.down({ composeFile: "/tmp/dc.yml", projectName: "rig", policy: "leave_running" });

    expect(result.ok).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });

  describe("without Docker Compose v2", () => {
    // Docker without its Compose plugin reads Compose's -f as its own flag, so every `docker compose` command fails.
    const noCompose = (containers: string | Error) => vi.fn<ExecFn>(async (cmd: string) => {
      if (cmd.startsWith("docker compose")) throw Object.assign(new Error("Command failed"), { stderr: "unknown shorthand flag: 'f' in -f" });
      if (cmd.startsWith("docker ps")) { if (containers instanceof Error) throw containers; return containers; }
      return "";
    });
    const down = (adapter: ComposeServicesAdapter) => adapter.down({ composeFile: "/rig/compose.yaml", projectName: "openrig-secrets", policy: "down" });

    it("says the Compose check failed, with its own diagnostic, without claiming one cause", async () => {
      const result = await new ComposeServicesAdapter(noCompose("")).composeAvailable();
      expect(result).toEqual({ ok: false, message: "Service bundles need Docker Compose v2, and `docker compose version` failed: unknown shorthand flag: 'f' in -f. Make sure this Docker has its Compose v2 plugin." });
    });

    it("names Docker's own reason, not the exec header or Docker's pointer to its help", async () => {
      // How the daemon's exec reports a failed `docker compose version` without the plugin.
      const exec = vi.fn<ExecFn>(async () => { throw new Error("Command failed: docker compose version 2>&1\ndocker: 'compose' is not a docker command.\nSee 'docker --help'"); });
      expect(await new ComposeServicesAdapter(exec).composeAvailable()).toEqual({ ok: false,
        message: "Service bundles need Docker Compose v2, and `docker compose version` failed: docker: 'compose' is not a docker command. Make sure this Docker has its Compose v2 plugin." });
    });

    it("up names the missing Compose before Docker's own error", async () => {
      const result = await new ComposeServicesAdapter(noCompose("")).up({ composeFile: "/rig/compose.yaml", projectName: "openrig-secrets" });
      expect(result).toMatchObject({ ok: false, code: "compose_up_failed", message: expect.stringMatching(/^Service bundles need Docker Compose v2[\s\S]*unknown shorthand flag/) });
    });

    it("down finds nothing to take down when plain Docker shows the project has no containers", async () => {
      const exec = noCompose("");
      expect(await down(new ComposeServicesAdapter(exec))).toEqual({ ok: true });
      expect(exec.mock.calls.map(([cmd]) => cmd)).toContainEqual("docker ps -aq --filter 'label=com.docker.compose.project=openrig-secrets' 2>&1");
    });

    it("any other failure is reported as it came, with no further Docker commands", async () => {
      const exec = vi.fn<ExecFn>(async () => { throw new Error("Cannot connect to the Docker daemon"); });
      const adapter = new ComposeServicesAdapter(exec);
      expect(await adapter.up({ composeFile: "/rig/compose.yaml", projectName: "openrig-secrets" })).toEqual({ ok: false, code: "compose_up_failed", message: "Cannot connect to the Docker daemon" });
      expect(await down(adapter)).toEqual({ ok: false, code: "compose_down_failed", message: "Cannot connect to the Docker daemon" });
      expect(exec).toHaveBeenCalledTimes(2);
    });

    it("down still fails, naming the missing Compose, when the project has containers or Docker can't be read", async () => {
      for (const containers of ["3f2a1b9c\n", new Error("Cannot connect to the Docker daemon")]) {
        expect(await down(new ComposeServicesAdapter(noCompose(containers)))).toMatchObject({ ok: false, code: "compose_down_failed",
          message: expect.stringContaining("Service bundles need Docker Compose v2") });
      }
    });
  });

  it("status parses one-object-per-line format", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue(COMPOSE_PS_LINE);
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(true);
    expect(result.services).toHaveLength(1);
    expect(result.services[0]!.name).toBe("vault");
    expect(result.services[0]!.health).toBe("healthy");
  });

  it("status parses JSON array format", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue(COMPOSE_PS_ARRAY);
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(true);
    expect(result.services).toHaveLength(2);
    expect(result.services[0]!.name).toBe("vault");
    expect(result.services[1]!.name).toBe("redis");
  });

  it("status returns an honest error for unparseable non-empty output", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("{not-json");
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("unparseable");
  });

  it("status accepts an empty JSON array as a project with no containers", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("[]\n");
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(true);
    expect(result.services).toEqual([]);
  });

  it("status ignores warning-only output and returns an empty service list", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue(
      'time="2026-04-09T06:06:45-07:00" level=warning msg="compose warning"',
    );
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(true);
    expect(result.services).toEqual([]);
  });

  it("status ignores warning lines before JSON payload", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue(
      'time="2026-04-09T06:06:45-07:00" level=warning msg="compose warning"\n'
        + COMPOSE_PS_LINE,
    );
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });

    expect(result.ok).toBe(true);
    expect(result.services[0]!.name).toBe("vault");
  });

  it("logs calls docker compose logs with service filter", async () => {
    const exec = vi.fn<ExecFn>().mockResolvedValue("vault log output");
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.logs({ composeFile: "/tmp/dc.yml", projectName: "rig", service: "vault", tail: 50 });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("vault log output");
    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("logs");
    expect(cmd).toContain("--tail 50");
    expect(cmd).toContain("'vault'");
  });

  it("captureReceipt builds normalized receipt from ps output", async () => {
    const adapter = new ComposeServicesAdapter(mockExec({ "ps --format json": COMPOSE_PS_LINE }));

    const result = await adapter.status({ composeFile: "/tmp/dc.yml", projectName: "rig" });
    expect(result.services[0]!.name).toBe("vault");
    expect(result.services[0]!.state).toBe("running");
    expect(result.services[0]!.health).toBe("healthy");
  });

  it("up surfaces underlying compose output on failure", async () => {
    const exec = vi.fn<ExecFn>().mockRejectedValue(
      Object.assign(new Error("Command failed: docker compose up -d"), {
        stdout: "unknown shorthand flag: 'f' in -f",
        stderr: "",
      }),
    );
    const adapter = new ComposeServicesAdapter(exec);

    const result = await adapter.up({ composeFile: "/tmp/docker-compose.yml", projectName: "my-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("unknown shorthand flag");
  });
});

describe("services-readiness", () => {
  it("evaluateWaitTargets — HTTP target healthy", async () => {
    const health = await startHealthServer();
    try {
      const adapter = new ComposeServicesAdapter(mockExec());

      const results = await evaluateWaitTargets([{ url: health.url }], adapter);

      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe("healthy");
    } finally {
      await health.close();
    }
  });

  it("evaluateWaitTargets — HTTP target unhealthy", async () => {
    const port = await closedPort();
    const adapter = new ComposeServicesAdapter(mockExec());

    const results = await evaluateWaitTargets(
      [{ url: `http://127.0.0.1:${port}/v1/sys/health` }],
      adapter,
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("unhealthy");
  });

  it("evaluateWaitTargets — condition:healthy via compose status", async () => {
    const adapter = new ComposeServicesAdapter(mockExec());

    const results = await evaluateWaitTargets(
      [{ service: "vault", condition: "healthy" }],
      adapter,
      [{ name: "vault", state: "running", status: "Up", health: "healthy" }],
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("healthy");
  });

  it("evaluateWaitTargets — condition:healthy but service unhealthy", async () => {
    const adapter = new ComposeServicesAdapter(mockExec());

    const results = await evaluateWaitTargets(
      [{ service: "vault", condition: "healthy" }],
      adapter,
      [{ name: "vault", state: "running", status: "Up", health: "starting" }],
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("pending");
  });

  it("deriveEnvHealth — all healthy", () => {
    expect(deriveEnvHealth([
      { target: { url: "http://x" }, status: "healthy", detail: null },
    ])).toBe("healthy");
  });

  it("deriveEnvHealth — mixed", () => {
    expect(deriveEnvHealth([
      { target: { url: "http://x" }, status: "healthy", detail: null },
      { target: { url: "http://y" }, status: "unhealthy", detail: "fail" },
    ])).toBe("degraded");
  });

  it("deriveEnvHealth — all unhealthy", () => {
    expect(deriveEnvHealth([
      { target: { url: "http://x" }, status: "unhealthy", detail: "fail" },
    ])).toBe("unhealthy");
  });
});

describe("ServiceOrchestrator", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
  });

  afterEach(() => { db.close(); });

  function seedRigWithServices(spec: RigServicesSpec) {
    const rig = rigRepo.createRig("test-rig");
    rigRepo.setServicesRecord(rig.id, {
      kind: "compose",
      specJson: JSON.stringify(spec),
      rigRoot: "/tmp/test-rig",
      composeFile: spec.composeFile,
      projectName: "test-rig",
    });
    return rig;
  }

  it("boot — boots services, waits for health, persists receipt", async () => {
    const health = await startHealthServer();
    try {
      const spec: RigServicesSpec = {
        kind: "compose",
        composeFile: "docker-compose.yml",
        waitFor: [{ url: health.url }],
      };
      const rig = seedRigWithServices(spec);

      const adapter = new ComposeServicesAdapter(mockExec({
        "up -d": "",
        "ps --format json": COMPOSE_PS_LINE,
      }));

      const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
      const result = await orchestrator.boot(rig.id, { waitTimeoutMs: 5000, waitPollIntervalMs: 100 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.health).toBe("healthy");
      expect(result.receipt.services).toHaveLength(1);
      expect(result.receipt.waitFor).toHaveLength(1);
      expect(result.receipt.waitFor[0]!.status).toBe("healthy");

      // Verify receipt persisted
      const record = rigRepo.getServicesRecord(rig.id);
      expect(record?.latestReceiptJson).toBeTruthy();
    } finally {
      await health.close();
    }
  });

  it("boot — wait target failure returns honest error with receipt", async () => {
    const port = await closedPort();
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
      waitFor: [{ url: `http://127.0.0.1:${port}/v1/sys/health` }],
    };
    const rig = seedRigWithServices(spec);

    const adapter = new ComposeServicesAdapter(mockExec({
      "up -d": "",
      "ps --format json": COMPOSE_PS_LINE,
    }));

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.boot(rig.id, { waitTimeoutMs: 500, waitPollIntervalMs: 100 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("wait_timeout");
    expect(result.error).toContain("not healthy");
    expect(result.receipt).toBeDefined();
    expect(result.receipt!.waitFor[0]!.status).toBe("unhealthy");
  });

  it("a 101 target lets readiness and boot finish with an unhealthy receipt", async () => {
    const health = await startHealthServer(101);
    try {
      const adapter = new ComposeServicesAdapter(mockExec({
        "up -d": "",
        "ps --format json": COMPOSE_PS_LINE,
      }));
      const target = { url: health.url };
      let readiness: Awaited<ReturnType<typeof evaluateWaitTargets>> | undefined;
      void evaluateWaitTargets([target], adapter).then((value) => { readiness = value; });
      await vi.waitFor(() => expect(readiness).toEqual([{
        target, status: "unhealthy", detail: `HTTP probe failed: ${health.url}`,
      }]), { timeout: 2000 });

      const rig = seedRigWithServices({ kind: "compose", composeFile: "docker-compose.yml", waitFor: [target] });
      const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
      let result: Awaited<ReturnType<typeof orchestrator.boot>> | undefined;
      void orchestrator.boot(rig.id, { waitTimeoutMs: 0, waitPollIntervalMs: 100 }).then((value) => { result = value; });
      await vi.waitFor(() => expect(result).toBeDefined(), { timeout: 2000 });
      expect(result!.ok).toBe(false);
      if (!result!.ok) {
        expect(result!.code).toBe("wait_timeout");
        expect(result!.receipt?.waitFor).toEqual(readiness);
        expect(JSON.parse(rigRepo.getServicesRecord(rig.id)!.latestReceiptJson!).waitFor).toEqual(readiness);
      }
    } finally {
      await health.close();
    }
  });

  it("teardown — tears down per down_policy", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
      downPolicy: "down_and_volumes",
    };
    const rig = seedRigWithServices(spec);

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.teardown(rig.id);

    expect(result.ok).toBe(true);
    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("down");
    expect(cmd).toContain("--volumes");

    // Receipt cleared after teardown
    const record = rigRepo.getServicesRecord(rig.id);
    expect(record?.latestReceiptJson).toBeNull();
  });

  it("teardown — without Docker Compose v2 and with no containers, the rig's services are down, so rig down can remove it", async () => {
    const rig = seedRigWithServices({ kind: "compose", composeFile: "docker-compose.yml" });
    const exec = vi.fn<ExecFn>(async (cmd: string) => {
      if (cmd.startsWith("docker compose")) throw new Error("unknown shorthand flag: 'f' in -f");
      return "";
    });
    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: new ComposeServicesAdapter(exec) });
    expect(await orchestrator.teardown(rig.id)).toEqual({ ok: true });
    expect(rigRepo.getServicesRecord(rig.id)?.latestReceiptJson).toBeNull();
  });

  it("teardown — leave_running policy skips compose down", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
      downPolicy: "leave_running",
    };
    const rig = seedRigWithServices(spec);

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.teardown(rig.id);

    expect(result.ok).toBe(true);
    expect(exec).not.toHaveBeenCalled(); // no docker compose command issued
  });

  it("teardown — policyOverride overrides persisted down_policy", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
      downPolicy: "down", // persisted policy is plain "down"
    };
    const rig = seedRigWithServices(spec);

    const exec = vi.fn<ExecFn>().mockResolvedValue("");
    const adapter = new ComposeServicesAdapter(exec);

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.teardown(rig.id, { policyOverride: "down_and_volumes" });

    expect(result.ok).toBe(true);
    const cmd = exec.mock.calls[0]![0] as string;
    expect(cmd).toContain("down");
    expect(cmd).toContain("--volumes"); // override wins over persisted "down"
  });

  it("boot — no services record returns honest error", async () => {
    const rig = rigRepo.createRig("bare-rig");

    const adapter = new ComposeServicesAdapter(mockExec());
    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.boot(rig.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("no_services");
  });

  it("boot — no wait targets still captures receipt", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
      // no waitFor
    };
    const rig = seedRigWithServices(spec);

    const adapter = new ComposeServicesAdapter(mockExec({
      "up -d": "",
      "ps --format json": COMPOSE_PS_LINE,
    }));

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.boot(rig.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt.services).toHaveLength(1);
    expect(result.receipt.waitFor).toHaveLength(0);
  });

  it("boot — no wait targets returns honest error when compose status fails", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
    };
    const rig = seedRigWithServices(spec);

    const adapter = new ComposeServicesAdapter(mockExec({
      "up -d": "",
      "ps --format json": new Error("compose ps failed"),
    }));

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });
    const result = await orchestrator.boot(rig.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("compose_status_failed");
    expect(result.error).toContain("compose ps failed");
  });

  it("captureReceipt throws when compose status cannot be read", async () => {
    const spec: RigServicesSpec = {
      kind: "compose",
      composeFile: "docker-compose.yml",
    };
    const rig = seedRigWithServices(spec);

    const adapter = new ComposeServicesAdapter(mockExec({
      "ps --format json": new Error("compose ps failed"),
    }));

    const orchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter: adapter });

    await expect(orchestrator.captureReceipt(rig.id)).rejects.toThrow("compose ps failed");
  });

  it("captureReceipt keeps a container's unknown kind", async () => {
    const rig = seedRigWithServices({ kind: "compose", composeFile: "docker-compose.yml" });
    const adapter = new ComposeServicesAdapter(mockExec({
      "ps --format json": JSON.stringify({ ID: "aa01", Service: "vault", State: "running", Status: "Up", Health: "" }),
      "docker inspect": new Error("no such container"),
    }));

    const receipt = await new ServiceOrchestrator({ rigRepo, composeAdapter: adapter }).captureReceipt(rig.id);

    expect(receipt!.services).toEqual([{ name: "vault", status: "running", health: null, kind: "unknown" }]);
  });
});
