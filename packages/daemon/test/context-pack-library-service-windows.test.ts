// A separate file: the module mock swaps node:path for its Windows flavour in every module this file imports,
// so the Windows path logic runs on any host.
import { describe, expect, it, vi } from "vitest";
import type { ContextPackEntry } from "../src/domain/context-packs/context-pack-types.js";

vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, ...actual.win32, default: actual.win32, win32: actual.win32, posix: actual.posix };
});

const { ContextPackLibraryService } = await import("../src/domain/context-packs/context-pack-library-service.js");

describe("resolveFileWithinPack with Windows paths", () => {
  const lib = new ContextPackLibraryService({ roots: [] });
  const entry = { id: "context-pack:guard", sourcePath: "C:\\packs\\guard" } as ContextPackEntry;

  it.each([
    ["a file in the pack", "notes.md", "C:\\packs\\guard\\notes.md"],
    ["a file in a subfolder, written with a forward slash", "docs/notes.md", "C:\\packs\\guard\\docs\\notes.md"],
  ])("resolves %s", (_name, relPath, expected) => {
    expect(lib.resolveFileWithinPack(entry, relPath)).toBe(expected);
  });

  it.each([
    ["a parent segment", "..\\other\\notes.md"],
    ["a parent segment with a forward slash", "../other/notes.md"],
    ["a leading slash", "/notes.md"],
  ])("still rejects %s", (_name, relPath) => {
    expect(() => lib.resolveFileWithinPack(entry, relPath)).toThrow(/inside the pack/);
  });
});
