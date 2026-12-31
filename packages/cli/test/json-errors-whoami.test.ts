// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig whoami outside a managed session", () => {
  it("--json prints { ok: false, error: { code: identity_unknown } } on stdout and exits 1", async () => {
    const r = await runRig([...["whoami"], "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("identity_unknown");
    expect(body.error.message).toMatch(/^Cannot determine identity\. Run inside an OpenRig-managed session/);
  });
  it("plain prints the same message on stderr and exits 1", async () => {
    const r = await runRig(["whoami"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^Cannot determine identity\. Run inside an OpenRig-managed session/);
  });
});
