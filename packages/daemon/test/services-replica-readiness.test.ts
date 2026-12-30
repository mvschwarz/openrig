import { describe, expect, it } from "vitest";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { evaluateWaitTargets } from "../src/domain/services-readiness.js";

describe("Compose replica readiness", () => {
  it("includes exited containers in status without treating old exits as live replicas", async () => {
    const stopped = { Service: "db", State: "exited", Health: "", Status: "Exited (1)" };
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
    { Name: "owned-db-run-0123456789ab" }, // a release without labels
  ])("leaves out a one-off container of docker compose run: %o", async (oneOff) => {
    const replica = { Service: "db", State: "running", Health: "healthy", Status: "Up", Name: "owned-db-1", Labels: "com.docker.compose.oneoff=False" };
    const read = (rows: unknown[]) => new ComposeServicesAdapter(async () => rows.map((row) => JSON.stringify(row)).join("\n"))
      .status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
    const run = { Service: "db", State: "running", Health: "unhealthy", Status: "Up", ...oneOff };
    expect((await read([run, replica])).services).toEqual([{ name: "db", state: "running", health: "healthy", status: "Up" }]);
    expect(await read([run])).toEqual({ ok: true, services: [] });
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
      Service: "fixture", Name: `owned-fixture-${index + 1}`, State: "running", Status: "Up", Health,
    })).join("\n");
    const adapter = new ComposeServicesAdapter(async () => output);
    const status = await adapter.status({ composeFile: "/owned/compose.yaml", projectName: "owned" });
    const result = await evaluateWaitTargets([{ service: "fixture", condition: "healthy" }], adapter, status.services);
    expect(result[0]!.status).toBe(expected);
    if (expected === "unhealthy" && healths.length === 0) expect(result[0]!.detail).toContain("not found");
  });
});
