import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { isPathInsideRoot, getOpenRigInstallCwdError } from "../src/domain/cwd-resolution.js";

describe("directory boundaries", () => {
  it("recognizes literal dot-prefixed descendants without admitting siblings", () => {
    const base = mkdtempSync(join(tmpdir(), "openrig-path-boundary-"));
    const root = join(base, "install");
    const inside = join(root, "..cache", "workspace");
    const sibling = join(base, "install-neighbor");
    mkdirSync(inside, { recursive: true });
    mkdirSync(sibling);
    try {
      expect(isPathInsideRoot(inside, root)).toBe(true);
      expect(getOpenRigInstallCwdError(inside, undefined, root)).toContain("inside the OpenRig installation");
      expect(isPathInsideRoot(root, root)).toBe(true);
      expect(isPathInsideRoot(sibling, root)).toBe(false);
      expect(isPathInsideRoot(base, root)).toBe(false);
      expect(getOpenRigInstallCwdError(inside, sibling, root)).toBeNull();
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it("rejects Windows ..\\x and cross-drive paths while accepting ..-prefixed children under path.win32", async () => {
    vi.resetModules();
    vi.doMock("node:path", () => ({ default: path.win32, ...path.win32 }));
    try {
      const { isPathInsideRoot: isWinPathInsideRoot } = await import("../src/domain/cwd-resolution.js");
      expect(isWinPathInsideRoot("C:\\a\\b\\..notes.md", "C:\\a\\b")).toBe(true);
      expect(isWinPathInsideRoot("C:\\a\\b\\..dir\\guide.md", "C:\\a\\b")).toBe(true);
      expect(isWinPathInsideRoot("C:\\a\\b", "C:\\a\\b")).toBe(true);
      expect(isWinPathInsideRoot("C:\\a\\x", "C:\\a\\b")).toBe(false);
      expect(isWinPathInsideRoot("C:\\a\\b\\..\\x", "C:\\a\\b")).toBe(false);
      expect(isWinPathInsideRoot("C:\\a", "C:\\a\\b")).toBe(false);
      expect(isWinPathInsideRoot("D:\\a\\b\\file.md", "C:\\a\\b")).toBe(false);
    } finally {
      vi.doUnmock("node:path");
      vi.resetModules();
    }
  });
});
