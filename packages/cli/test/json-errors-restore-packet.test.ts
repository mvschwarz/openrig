// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig restore-packet read of a folder with no summary", () => {
  it("--json prints { ok: false, error: { code: restore_summary_not_found } } on stdout and exits 2", async () => {
    const r = await runRig([...["restore-packet", "read", "/nonexistent/json-errors/packet"], "--json"]);
    expect(r.code).toBe(2);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("restore_summary_not_found");
    expect(body.error.message).toMatch(/^rig restore-packet read: restore-summary\.json not found at /);
  });
  it("plain prints the same message on stderr and exits 2", async () => {
    const r = await runRig(["restore-packet", "read", "/nonexistent/json-errors/packet"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^rig restore-packet read: restore-summary\.json not found at /);
  });
});
