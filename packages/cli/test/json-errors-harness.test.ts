// The --json error tests' harness runs the real program against a closed port. A headers file the shell exports that can't be
// read must not change what those tests see: the daemon reads as not running, not as unverified. A seed that fails must not
// leave the harness's stubs behind for the tests after it.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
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

describe("runRig with a seed that throws", () => {
  it("restores the environment and removes the home it made", async () => {
    const urlBefore = process.env.OPENRIG_URL;
    let seeded = "";
    await expect(runRig(["context", "list", "--json"], {
      seed: (home) => { seeded = home; throw new Error("seed failed"); },
    })).rejects.toThrow("seed failed");
    expect(process.env.OPENRIG_URL).toBe(urlBefore);
    expect(seeded).not.toBe("");
    expect(fs.existsSync(seeded)).toBe(false);
  });
});
