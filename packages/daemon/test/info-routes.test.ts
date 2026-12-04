import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { infoRoutes } from "../src/routes/info.js";
import { getOpenRigInstallRoot } from "../src/domain/cwd-resolution.js";

// OPR.0.3.2.22 Bug 3 — daemon-info surface for tactical CLI awareness
// paths. The CLI consumes /api/info to decide when path-form
// `rig up <spec>` lands inside the OpenRig install (the case that
// trips getOpenRigInstallCwdError at preflight unless --cwd is given).
describe("GET /api/info", () => {
  it("returns the daemon installRoot computed from cwd-resolution", async () => {
    const app = new Hono();
    app.route("/api/info", infoRoutes());

    const res = await app.request("/api/info");
    expect(res.status).toBe(200);
    const body = await res.json() as { installRoot: string };
    expect(body.installRoot).toBe(getOpenRigInstallRoot());
    expect(typeof body.installRoot).toBe("string");
    expect(body.installRoot.length).toBeGreaterThan(0);
  });

  // A paired machine's daemon reads this to label this machine for a person.
  function appWith(opts: { name?: string; hostname: string; rigs?: string[] }): Hono {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("settingsStore" as never, { resolveOne: () => opts.name === undefined
        ? { value: "localhost", source: "default" } : { value: opts.name, source: "file" } } as never);
      c.set("rigRepo" as never, { listUnarchivedRigNames: () => opts.rigs ?? [] } as never);
      await next();
    });
    app.route("/api/info", infoRoutes({ hostname: () => opts.hostname }));
    return app;
  }
  const nameOf = async (app: Hono) => ((await (await app.request("/api/info")).json()) as { name: string | null }).name;

  it("names this machine by its configured name, else its hostname, else its one rig", async () => {
    expect(await nameOf(appWith({ name: "Build box", hostname: "vps-a52d1599" }))).toBe("Build box");
    expect(await nameOf(appWith({ hostname: "vps-a52d1599" }))).toBe("vps-a52d1599");
    expect(await nameOf(appWith({ hostname: "localhost", rigs: ["kernel", "lab"] }))).toBe("lab");
  });

  it("reports no name, never a placeholder, when none is known", async () => {
    expect(await nameOf(appWith({ hostname: "localhost", rigs: ["lab", "ops"] }))).toBeNull();
  });
});
