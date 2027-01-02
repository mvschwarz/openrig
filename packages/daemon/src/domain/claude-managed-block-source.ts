import nodePath from "node:path";
import { readFileSync } from "node:fs";
import { RigSpecCodec } from "./rigspec-codec.js";
import { validateManagedBlocks } from "./rigspec-schema.js";
import { DEFAULT_CLAUDE_MANAGED_BLOCK_FILE, type ClaudeManagedBlockFile } from "./managed-blocks.js";
import type { RigRepository } from "./rig-repository.js";

export interface ClaudeManagedBlockRefresh {
  file: ClaudeManagedBlockFile;
  /** The original rig spec couldn't be applied; the saved destination was kept. */
  warning?: string;
}

/** How this relates to the refresh of OpenRig's blocks (restore-guidance, seat-freshness): this picks which file a fresh
 *  Claude launch writes OpenRig's blocks to; that refresh decides what OpenRig's blocks hold, from their current sources,
 *  in the file the seat already uses at a resume or a managed compaction. A resume never picks the file again, and this
 *  never changes what a block says.
 *
 *  #4547: the Claude managed-block destination for a fresh Claude launch, re-read from the rig spec the rig was brought up
 *  from, so an edit to `managed_blocks.claude-code` reaches the next fresh launch. A rig whose spec path wasn't recorded
 *  as absolute, or whose spec is gone, keeps its saved destination; one whose spec can't be read or applied keeps it too,
 *  with a warning. Before the shared rig setting changes, every Claude seat whose saved startup context still follows it
 *  is pinned to the file it was launched with, so an exact resume of that seat keeps its blocks in one file. */
export function refreshRigClaudeManagedBlockFile(rigRepo: RigRepository, rigId: string): ClaudeManagedBlockRefresh {
  const saved = rigRepo.getRigClaudeManagedBlockFile(rigId);
  const kept = saved ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE;
  const source = rigRepo.getRigSpecBootstrapSource(rigId);
  if (!source || !nodePath.isAbsolute(source)) return { file: kept };
  let selected: ClaudeManagedBlockFile | null;
  try {
    const raw = RigSpecCodec.parse(readFileSync(source, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("expected a rig spec mapping");
    const managed = (raw as Record<string, unknown>)["managed_blocks"];
    const errors = managed === undefined ? [] : validateManagedBlocks(managed);
    if (errors.length) throw new Error(errors.join("; "));
    selected = (managed as { "claude-code"?: ClaudeManagedBlockFile } | undefined)?.["claude-code"] ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: kept };
    return { file: kept, warning: `Claude managed blocks: could not apply ${source} (${(error as Error).message}); kept ${kept}` };
  }
  if (selected !== saved) {
    const pin = rigRepo.db.prepare(
      "UPDATE node_startup_context SET guidance_file = ? WHERE node_id = ? AND runtime = 'claude-code' AND guidance_file IS NULL",
    );
    rigRepo.db.transaction(() => {
      for (const node of rigRepo.getRig(rigId)!.nodes) {
        if (node.cwd) pin.run(nodePath.join(node.cwd, kept), node.id);
      }
      rigRepo.setRigClaudeManagedBlockFile(rigId, selected);
    })();
  }
  return { file: selected ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE };
}
