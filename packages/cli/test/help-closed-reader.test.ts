import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { runProgram } from "../src/cli-error.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers", "long-help.ts");
const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Runs the fixture's help and closes the read end of its stdout after the first chunk. */
function helpWithReaderGone(): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", fixture, "long", "--help"], { cwd: packageDir, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdout.once("data", () => child.stdout.destroy());
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("help output when the reader has closed", () => {
  it("ends quietly, with exit 0 and nothing on stderr, however the close lands among the writes", async () => {
    for (let run = 0; run < 6; run++) {
      const { code, stderr } = await helpWithReaderGone();
      expect({ run, code, stderr }).toEqual({ run, code: 0, stderr: "" });
    }
  });

  describe("other stdout failures", () => {
    const listeners = process.stdout.listeners("error");
    afterEach(() => { for (const l of process.stdout.listeners("error")) if (!listeners.includes(l)) process.stdout.off("error", l); });

    it("are still raised once help has been written", async () => {
      const program = new Command("rig");
      program.exitOverride();
      const written: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((text: string) => { written.push(text); return true; }) as typeof process.stdout.write;
      try { expect(await runProgram(program, ["node", "rig", "--help"])).toBe(0); } finally { process.stdout.write = write; }
      expect(written.join("")).toContain("Usage: rig");
      expect(() => process.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();
      // macOS: stdout is a socket there, and a reader that has shut down can surface as ENOTCONN rather than EPIPE.
      expect(() => process.stdout.emit("error", Object.assign(new Error("write ENOTCONN"), { code: "ENOTCONN" }))).not.toThrow();
      expect(() => process.stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }))).toThrow("write EIO");
    });
  });
});
