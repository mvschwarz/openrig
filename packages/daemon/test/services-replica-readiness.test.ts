import { describe, expect, it } from "vitest";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { evaluateWaitTargets } from "../src/domain/services-readiness.js";

describe("Compose replica readiness", () => {
  it("includes exited containers in status without treating old exits as live replicas", async () => {
    const stopped = { Service: "db", State: "exited", Health: "", Status: "Exited (1)", Labels: "com.docker.compose.oneoff=False" };
    const adapter = new ComposeServicesAdapter(async (cmd) => JSON.stringify(cmd.includes("--all") ? [stopped] : []));
    const { services } = await adapter.status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
    expect(services).toEqual([{ name: "db", state: "exited", health: null, status: "Exited (1)" }]);

    const targets = [{ service: "db", condition: "healthy" as const }];
    const [failed] = await evaluateWaitTargets(targets, adapter, services);
    expect(failed).toMatchObject({ status: "unhealthy", detail: "Service 'db' health: exited" });
    const running = { name: "db", state: "running", health: "healthy", status: "Up" };
    const [ready] = await evaluateWaitTargets(targets, adapter, [...services, running]);
    expect(ready!.status).toBe("healthy");
  });

  it.each([
    { Name: "owned-db-run-0123456789ab", Labels: "com.docker.compose.oneoff=True,com.docker.compose.service=db" },
    { Name: "my-shell", Labels: "com.docker.compose.service=db,com.docker.compose.oneoff=True" },
  ])("leaves out a one-off container of docker compose run: %o", async (oneOff) => {
    const replica = { Service: "db", State: "running", Health: "healthy", Status: "Up", Name: "owned-db-1", Labels: "com.docker.compose.oneoff=False" };
    const commands: string[] = [];
    const read = (rows: unknown[]) => new ComposeServicesAdapter(async (cmd) => {
      commands.push(cmd);
      return rows.map((row) => JSON.stringify(row)).join("\n");
    }).status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
    const run = { Service: "db", State: "running", Health: "unhealthy", Status: "Up", ...oneOff };
    expect((await read([run, replica])).services).toEqual([{ name: "db", state: "running", health: "healthy", status: "Up" }]);
    expect(await read([run])).toEqual({ ok: true, services: [] });
    expect(commands).toHaveLength(2); // the labels are in the rows, so nothing else is read
  });

  // Compose 2.20.0 and its like leave the labels out of the rows; the containers still have them.
  describe("on a Compose release without labels in its rows", () => {
    const row = (ID: string, Name: string, Health = "healthy") => ({ ID, Name, Service: "db", State: "running", Status: "Up", Health });
    const targets = [{ service: "db", condition: "healthy" as const }];
    const read = async (rows: unknown[], inspect: () => string) => {
      const inspects: string[] = [];
      const adapter = new ComposeServicesAdapter(async (cmd) => {
        if (!cmd.startsWith("docker inspect")) return JSON.stringify(rows);
        inspects.push(cmd);
        return inspect();
      });
      const { ok, services } = await adapter.status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
      const [wait] = await evaluateWaitTargets(targets, adapter, services);
      return { ok, services, wait: wait!, inspects };
    };

    it("lists a service whose own container_name ends like a one-off's", async () => {
      const { services, wait } = await read([row("aa01", "nightly-run-0123456789ab")], () => "aa01 oneoff=False\n");
      expect(services).toEqual([{ name: "db", state: "running", health: "healthy", status: "Up" }]);
      expect(wait.status).toBe("healthy");
    });

    it("leaves out a one-off started with docker compose run --name", async () => {
      const rows = [row("aa01", "my-shell", "unhealthy"), row("aa02", "owned-db-1")];
      const { services, wait, inspects } = await read(rows, () => "aa01 oneoff=True\naa02 oneoff=False\n");
      expect(services).toEqual([{ name: "db", state: "running", health: "healthy", status: "Up" }]);
      expect(wait.status).toBe("healthy");
      expect(inspects).toHaveLength(1);
      expect(inspects[0]).toContain("'aa01' 'aa02'");
    });

    it.each([
      ["fails", () => { throw new Error("no such container"); }],
      ["leaves the container out", () => "aa02 oneoff=False\n"],
    ])("keeps a row as unknown when the read %s", async (_, inspect) => {
      const { ok, services, wait } = await read([row("aa01", "owned-db-1")], inspect);
      expect(ok).toBe(true);
      expect(services).toEqual([{ name: "db", state: "running", health: "healthy", status: "Up", kind: "unknown" }]);
      expect(wait).toMatchObject({ status: "pending", detail: expect.stringContaining("docker inspect didn't say") });
    });

    it("lets an unknown row neither satisfy nor fail the wait beside a known one", async () => {
      const unknown = { name: "db", state: "running", health: "unhealthy", status: "Up", kind: "unknown" as const };
      const adapter = new ComposeServicesAdapter(async () => "");
      const beside = async (health: string) => (await evaluateWaitTargets(targets, adapter, [unknown, { name: "db", state: "running", health, status: "Up" }]))[0]!.status;
      expect(await beside("healthy")).toBe("pending");
      expect(await beside("unhealthy")).toBe("unhealthy");
    });
  });

  it.each([
    [["healthy", "healthy"], "healthy"],
    [["healthy", "unhealthy"], "unhealthy"],
    [["unhealthy", "healthy"], "unhealthy"],
    [["healthy", "starting"], "pending"],
    [["starting", "healthy"], "pending"],
    [["starting", "unhealthy"], "unhealthy"],
    [["healthy", ""], "unhealthy"],
    [[], "unhealthy"],
  ] as const)("aggregates replicas %j as %s", async (healths, expected) => {
    // The adapter retains one status per Compose ps JSON row, including replicas.
    const output = healths.map((Health, index) => JSON.stringify({
      Service: "fixture", Name: `owned-fixture-${index + 1}`, State: "running", Status: "Up", Health, Labels: "com.docker.compose.oneoff=False",
    })).join("\n");
    const adapter = new ComposeServicesAdapter(async () => output);
    const status = await adapter.status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
    const result = await evaluateWaitTargets([{ service: "fixture", condition: "healthy" }], adapter, status.services);
    expect(result[0]!.status).toBe(expected);
    if (expected === "unhealthy" && healths.length === 0) expect(result[0]!.detail).toContain("not found");
  });
});
