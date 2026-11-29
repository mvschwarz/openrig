// Temp folders and child processes a node:test test owns. One t.after hook releases them newest first, so a child
// started in a folder has ended before the folder is removed. Register each as soon as it exists.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const owned = new WeakMap();

function defer(t, release) {
  let releases = owned.get(t);
  if (!releases) {
    owned.set(t, (releases = []));
    t.after(async () => {
      const errors = [];
      while (releases.length) {
        try { await releases.pop()(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "test fixture cleanup failed");
    });
  }
  releases.push(release);
}

export function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  defer(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// For a child spawned with `detached: true` (it leads its own process group) whose fake leg waits for `releaseFile`.
// Cleanup writes that file and waits for the child's pipes to close, which its descendants hold too. After `graceMs`
// it kills the child's group, which only this test's processes belong to.
export function ownChild(t, child, releaseFile, graceMs = 10_000) {
  const closed = new Promise((resolve) => child.on("close", resolve));
  defer(t, async () => {
    const fallback = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group has already ended */ }
    }, graceMs);
    try {
      if (releaseFile) writeFileSync(releaseFile, "cleanup\n");
      await closed;
    } finally {
      clearTimeout(fallback);
    }
  });
  return closed;
}
