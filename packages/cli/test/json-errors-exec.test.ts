// Under --json, this local error is one JSON object on stdout; the plain run and the exit code are as before.
import { describe, it, expect } from "vitest";
import { runRig } from "./json-errors-harness.js";

describe("rig exec history and status with nothing to show", () => {
  it.each([
    [["exec", "history"], "no_current_rig", /^No current rig\. Use rig exec history --rig <name> outside a managed seat\.$/],
    [["exec", "status", "demo"], "exec_run_not_found", /^No rig exec run for demo on this machine$/],
  ])("%j: --json prints one JSON error on stdout; plain is unchanged", async (args, code, message) => {
    const j = await runRig([...(args as string[]), "--json"]);
    expect(j.code).toBe(1);
    const body = JSON.parse(j.out);
    expect(body.ok).toBe(false); expect(body.error.code).toBe(code); expect(body.error.message).toMatch(message as RegExp);
    const p = await runRig(args as string[]);
    expect(p.code).toBe(1); expect(p.out).toBe(""); expect(p.err).toMatch(message as RegExp);
  });
});
