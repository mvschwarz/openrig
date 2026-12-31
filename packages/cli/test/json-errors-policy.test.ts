// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig policy show of a custom policy that doesn't resolve", () => {
  it("--json prints { ok: false, error: { code: policy_unresolved } } on stdout and exits 1", async () => {
    const r = await runRig([...["policy", "show", "demo"], "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("policy_unresolved");
    expect(body.error.message).toMatch(/^Custom policy 'demo' does not resolve: /);
  });
  it("plain prints the same message on stderr and exits 1", async () => {
    const r = await runRig(["policy", "show", "demo"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^Custom policy 'demo' does not resolve: /);
  });
});
