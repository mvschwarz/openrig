// The --json error tests' harness runs the real program against a closed port. A headers file the shell exports that can't be
// read must not change what those tests see: the daemon reads as not running, not as unverified.
import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import { runRig } from "./json-errors-harness.js";

describe("runRig with OPENRIG_HEADERS_FILE inherited from the shell", () => {
  it("still gets the daemon_not_running envelope when that file can't be read", async () => {
    vi.stubEnv("OPENRIG_HEADERS_FILE", path.join(os.tmpdir(), "no-such-headers-file"));
    const r = await runRig(["context", "list", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "daemon_not_running", outcome: "not_delivered" });
  });
});
