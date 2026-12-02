import type { createDaemon } from "../../src/startup.js";

/** createDaemon composes services without starting index.ts's server/supervision tree.
 * Its file-backed workers still need to drain before a fixture removes their paths. */
export async function closeComposedDaemon(daemon: Awaited<ReturnType<typeof createDaemon>>): Promise<void> {
  try {
    // This worker can create instance/logs even after the main SQLite handle closes.
    // Keep fixtures that select OPENRIG_HOME before importing startup isolated.
    const { drainSlowOpRecorderOnShutdown } = await import("../../src/index.js");
    await drainSlowOpRecorderOnShutdown(daemon.deps.slowOpRecorder);
  } finally {
    try {
      await daemon.walCheckpointer?.stop();
    } finally {
      daemon.db.close();
    }
  }
}
