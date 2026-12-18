import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { windowsScopedLaunch } from "../src/adapters/windows-scoped-launch.js";

const run = promisify(execFile);

describe.runIf(process.platform === "win32")("a native seat's scoped launch starts its shell where psmux started it", () => {
  let root: string;
  beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "scoped-cwd-"))); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  // Windows PowerShell 5.1 reads a start directory with [ ] as a wildcard pattern, so Get-Location names its own install
  // directory there. The launch must take the process's directory, not PowerShell's location.
  for (const name of ["project space", "seat [1] dir", "a[b]"]) {
    it(`keeps the working directory "${name}"`, async () => {
      const cwd = path.join(root, name);
      fs.mkdirSync(cwd);
      const system = process.env.SystemRoot!;
      const script = path.join(root, "bootstrap.ps1");
      const launch = windowsScopedLaunch(path.join(system, "System32", "cmd.exe"), "cd",
        { SystemRoot: system, ComSpec: path.join(system, "System32", "cmd.exe"), PATH: path.join(system, "System32") }, script);
      fs.writeFileSync(script, launch.content);
      const { stdout } = await run(launch.argv[0]!, launch.argv.slice(1), { cwd, windowsHide: true });
      expect(stdout.trim()).toBe(cwd);
    });
  }
});
