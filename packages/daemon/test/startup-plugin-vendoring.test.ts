// Daemon start vendors the bundled openrig-core locally and doesn't request the plugin's release download. That request
// used to be awaited at every start; its status was only logged and its content installed nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDaemon } from "../src/startup.js";
import { getDefaultOpenRigPath } from "../src/openrig-compat.js";

it("daemon start vendors openrig-core locally and makes no request to the plugin release download", async () => {
  const originalFetch = globalThis.fetch;
  const oldNoKernel = process.env.OPENRIG_NO_KERNEL;
  process.env.OPENRIG_NO_KERNEL = "1";
  const fetched: string[] = [];
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetched.push(url);
    throw new Error(`unexpected startup fetch: ${url}`);
  };
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  try {
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxExec: async () => "" } as never);
    expect(fetched.filter((url) => url.includes("openrig-plugins/releases"))).toEqual([]);
    const plugin = join(getDefaultOpenRigPath("plugins"), "openrig-core");
    for (const manifest of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      expect(JSON.parse(readFileSync(join(plugin, manifest), "utf8")).version).toMatch(/^\d+\.\d+\.\d+$/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    daemon?.eventLoopMonitor.stop();
    daemon?.db.close();
    if (oldNoKernel === undefined) delete process.env.OPENRIG_NO_KERNEL;
    else process.env.OPENRIG_NO_KERNEL = oldNoKernel;
  }
});
