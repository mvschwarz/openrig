// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig queue whoami with no session to resolve", () => {
  it("--json prints { ok: false, error: { code: session_required } } on stdout and exits 1", async () => {
    const r = await runRig([...["queue", "whoami"], "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("session_required");
    expect(body.error.message).toMatch(/^--session is required when OPENRIG_SESSION_NAME is not set/);
  });
  it("plain prints the same message on stderr and exits 1", async () => {
    const r = await runRig(["queue", "whoami"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^--session is required when OPENRIG_SESSION_NAME is not set/);
  });
});
