import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalRunId } from "../src/commands/run-id.js";

describe("run-id lookup compatibility", () => {
  it("keeps every spelling main finds, as the path of the record it selects", () => {
    expect(canonicalRunId("exec-1a2b3c4d", "/runs")).toBe("exec-1a2b3c4d");
    expect(canonicalRunId("./exec-1a2b3c4d", "/runs")).toBe("exec-1a2b3c4d");
    expect(canonicalRunId("/exec-1a2b3c4d", "/runs")).toBe("exec-1a2b3c4d");
    expect(canonicalRunId("nested/exec-1a2b3c4d", "/runs")).toBe("nested/exec-1a2b3c4d");
    expect(canonicalRunId("../escaped", "/runs")).toBe("../escaped");
  });

  it("only rejects an empty id or one holding a NUL", () => {
    expect(canonicalRunId("", "/runs")).toBeNull();
    expect(canonicalRunId("x\0y", "/runs")).toBeNull();
  });

  it("uses the record's on-disk spelling, so a differently-cased lookup keeps the same identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-run-id-"));
    try {
      writeFileSync(join(dir, "exec-ab.json"), "{}");
      const caseInsensitive = existsSync(join(dir, "EXEC-AB.json"));
      expect(canonicalRunId("EXEC-AB", dir)).toBe(caseInsensitive ? "exec-ab" : "EXEC-AB");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps a linked lookup as the same run instead of refusing it", () => {
    const base = mkdtempSync(join(tmpdir(), "rig-run-link-"));
    try {
      const runs = join(base, "runs");
      const outside = join(base, "outside");
      mkdirSync(runs, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "victim.json"), "{}");
      try { symlinkSync(outside, join(runs, "link"), "dir"); } catch { return; } // Windows without symlink privilege
      expect(canonicalRunId("link/victim", runs)).toBe("link/victim");
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});