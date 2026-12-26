// Shared by the CLI's --json error tests: run the real program with a fresh empty OPENRIG_HOME and a closed daemon port, capture
// console output, and report stdout, stderr and the exit code.
import { vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProgram } from "../src/index.js";
import { runProgram } from "../src/cli-error.js";

/** `seed` writes into the fresh OPENRIG_HOME before the command runs (a run record, say). */
export async function runRig(args: string[], opts: { seed?: (home: string) => void } = {}): Promise<{ out: string; err: string; code: number }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "json-errors-"));
  vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("HOME", home);
  vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:59999"); vi.stubEnv("OPENRIG_TRANSPORT_RETRY_ENABLED", "false");
  vi.stubEnv("OPENRIG_SESSION_NAME", ""); vi.stubEnv("RIGGED_SESSION_NAME", ""); vi.stubEnv("TMUX", ""); vi.stubEnv("TMUX_PANE", "");
  // A headers file inherited from the shell that can't be read would leave the daemon unverified before the closed port is probed.
  vi.stubEnv("OPENRIG_HEADERS_FILE", "");
  const out: string[] = []; const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
  const argv = process.argv; process.argv = ["node", "rig", ...args]; process.exitCode = undefined;
  try {
    // Inside the try, so a seed that throws still gets the stubs and the home cleaned up (Vitest doesn't unstub by itself).
    opts.seed?.(home);
    const code = await runProgram(createProgram(), ["node", "rig", ...args], { out: (l) => out.push(l), err: (l) => err.push(l), exit: () => {} });
    return { out: out.join("\n"), err: err.join("\n"), code: typeof process.exitCode === "number" ? process.exitCode : code };
  } finally {
    process.argv = argv; process.exitCode = undefined; log.mockRestore(); error.mockRestore(); vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
