// `rig spec validate|audit|preflight` and `rig agent validate` on a file they can't read: under --json, a script gets
// one JSON error on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

const missing = "/nonexistent/json-errors/demo.yaml";
describe.each([["spec", "validate"], ["spec", "audit"], ["spec", "preflight"], ["agent", "validate"]])("rig %s %s on an unreadable file", (group, verb) => {
  it("--json prints { ok: false, error: { code: file_unreadable } } on stdout and exits 1", async () => {
    const r = await runRig([group, verb, missing, "--json"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body).toEqual({ ok: false, error: { code: "file_unreadable", message: `Cannot read file: ${missing}` } });
  });
  it("plain prints the same message on stderr and exits 1", async () => {
    const r = await runRig([group, verb, missing]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(`Cannot read file: ${missing}`);
  });
});
