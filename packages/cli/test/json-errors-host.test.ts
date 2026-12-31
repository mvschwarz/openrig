// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig host doctor on a machine with no host registry", () => {
  it("--json prints { ok: false, error: { code: host_registry_not_found } } on stdout and exits 1", async () => {
    const r = await runRig([...["host", "doctor", "demo"], "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("host_registry_not_found");
    expect(body.error.message).toMatch(/^host registry not found at /);
  });
  it("plain prints the same message on stderr and exits 1", async () => {
    const r = await runRig(["host", "doctor", "demo"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^host registry not found at /);
  });
});
