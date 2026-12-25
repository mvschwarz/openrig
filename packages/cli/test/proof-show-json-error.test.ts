// `rig proof show --json` with no daemon answering: a script reading stdout gets the shared JSON error, not nothing.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proofCommand } from "../src/commands/proof.js";

describe("proof show --json on a refused connection", () => {
  let home: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "proof-show-json-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:59999");
    vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); process.exitCode = undefined; });

  it("prints one parseable error object on stdout and fails", async () => {
    const cmd = proofCommand(); cmd.exitOverride();
    await cmd.parseAsync(["node", "proof", "show", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(logSpy.mock.calls[0]![0]));
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("daemon_unreachable");
    expect(body.error.outcome).toBe("not_delivered");
  });

  it("keeps the plain message on stderr without --json", async () => {
    const cmd = proofCommand(); cmd.exitOverride();
    await cmd.parseAsync(["node", "proof", "show"]);
    expect(process.exitCode).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/Cannot connect to the OpenRig daemon at http:\/\/127\.0\.0\.1:59999/);
  });
});
