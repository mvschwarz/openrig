import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceRunFile } from "../src/commands/acp.js";

// Windows refuses to replace a file while another process has it open, as a poll reading a run file does for a moment.
// Each case names the platform and uses a rename that refuses a set number of times, so it runs the same on any host.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function staged() {
  const dir = mkdtempSync(join(tmpdir(), "run-file-replace-"));
  dirs.push(dir);
  const target = join(dir, "exec-run.json");
  const temporary = join(dir, ".exec-run.json.1.tmp");
  writeFileSync(target, "old\n");
  writeFileSync(temporary, "new\n");
  return { target, temporary };
}

/** A rename that refuses its first `times` calls with `code`, then renames. */
function refusing(times: number, code = "EPERM") {
  let calls = 0;
  const errors: Error[] = [];
  const rename = (from: string, to: string) => {
    calls += 1;
    if (calls <= times) {
      const error = Object.assign(new Error(`${code}: refused, rename '${from}' -> '${to}' (call ${calls})`), { code, syscall: "rename" });
      errors.push(error);
      throw error;
    }
    renameSync(from, to);
  };
  return { rename, calls: () => calls, errors };
}

describe("replaceRunFile", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])("on Windows, tries a replace refused with %s again and replaces the file", (code) => {
    const { target, temporary } = staged();
    const fs = refusing(3, code);
    const pauses: number[] = [];
    replaceRunFile(temporary, target, { rename: fs.rename, platform: "win32", pause: (ms) => pauses.push(ms) });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(existsSync(temporary)).toBe(false);
    expect(fs.calls()).toBe(4);
    expect(pauses).toEqual([10, 20, 30]);
  });

  it("on Windows, gives up after five retries (150 ms), removes the staged file and throws the rename's own error", () => {
    const { target, temporary } = staged();
    const fs = refusing(6);
    const pauses: number[] = [];
    let thrown: unknown;
    try {
      replaceRunFile(temporary, target, { rename: fs.rename, platform: "win32", pause: (ms) => pauses.push(ms) });
    } catch (error) { thrown = error; }
    expect(thrown).toBe(fs.errors[5]);
    expect((thrown as NodeJS.ErrnoException).code).toBe("EPERM");
    expect(fs.calls()).toBe(6);
    expect(pauses).toEqual([10, 20, 30, 40, 50]);
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBe(150);
    expect(existsSync(temporary)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("old\n");
  });

  it.each(["linux", "darwin"] as const)("on %s, tries a refused replace once and throws its error", (platform) => {
    const { target, temporary } = staged();
    const fs = refusing(1);
    const pauses: number[] = [];
    expect(() => replaceRunFile(temporary, target, { rename: fs.rename, platform, pause: (ms) => pauses.push(ms) })).toThrow(/^EPERM: refused, rename .* \(call 1\)$/);
    expect(fs.calls()).toBe(1);
    expect(pauses).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe("old\n");
  });

  it("on Windows, doesn't retry a failure that isn't a refusal", () => {
    const { target, temporary } = staged();
    const fs = refusing(1, "EXDEV");
    const pauses: number[] = [];
    expect(() => replaceRunFile(temporary, target, { rename: fs.rename, platform: "win32", pause: (ms) => pauses.push(ms) })).toThrow(/^EXDEV: refused, rename .* \(call 1\)$/);
    expect(fs.calls()).toBe(1);
    expect(pauses).toEqual([]);
  });

  it("replaces the file with one rename when nothing refuses it", () => {
    const { target, temporary } = staged();
    const fs = refusing(0);
    replaceRunFile(temporary, target, { rename: fs.rename, platform: "win32", pause: () => { throw new Error("no pause expected"); } });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(fs.calls()).toBe(1);
  });
});
