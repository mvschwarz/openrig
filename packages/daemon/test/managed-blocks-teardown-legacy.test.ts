// Teardown keeps a block a person edited, in either marker form: a person who put a block's legacy RIGGED markers back after
// OpenRig wrote it still keeps their edit (#5439).
import { describe, expect, it } from "vitest";
import { removeManagedBlocksFromFile, type ManagedBlockCleanupFsOps } from "../src/domain/managed-blocks.js";

function memFs(files: Record<string, string>): ManagedBlockCleanupFsOps & { files: Record<string, string> } {
  return {
    files,
    exists: (p: string) => p in files,
    readFile: (p: string) => files[p]!,
    writeFile: (p: string, text: string) => { files[p] = text; },
    deleteFile: (p: string) => { delete files[p]; },
  } as never;
}

describe("removeManagedBlocksFromFile with a RIGGED-form block", () => {
  it("keeps one a person edited (its write record says so) and removes OpenRig's own text beside it", () => {
    const file = "/w/CLAUDE.md";
    const fs = memFs({ [file]: "# Mine\n\n<!-- BEGIN RIGGED MANAGED BLOCK: culture -->\nMy own culture words.\n<!-- END RIGGED MANAGED BLOCK: culture -->\n\n<!-- BEGIN OpenRig MANAGED BLOCK: start -->\nOpenRig's start.\n<!-- END OpenRig MANAGED BLOCK: start -->\n" });
    const r = removeManagedBlocksFromFile(fs, file, {}, (id) => id === "culture");
    expect(r.keptEdited).toEqual(["culture"]);
    expect(fs.files[file]).toContain("<!-- BEGIN RIGGED MANAGED BLOCK: culture -->\nMy own culture words.");
    expect(fs.files[file]).not.toContain("OpenRig's start.");
  });

  it("still removes a RIGGED block no record calls edited", () => {
    const file = "/w/CLAUDE.md";
    const fs = memFs({ [file]: "# Mine\n\n<!-- BEGIN RIGGED MANAGED BLOCK: culture -->\nOld words.\n<!-- END RIGGED MANAGED BLOCK: culture -->\n" });
    const r = removeManagedBlocksFromFile(fs, file, {}, () => false);
    expect(r.keptEdited).toEqual([]);
    expect(fs.files[file]).not.toContain("Old words.");
  });
});
