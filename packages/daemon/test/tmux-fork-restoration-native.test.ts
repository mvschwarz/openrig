import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";

const run = promisify(execFile);

describe.skipIf(process.platform === "win32")("native tmux Claude fork restoration", () => {
  it.each(["same window", "another window"])("restores the incumbent with a neighbor selected in %s", async layout => {
    const scratch = mkdtempSync(join(tmpdir(), "fork-"));
    const env = { ...process.env };
    delete env.TMUX;
    delete env.TMUX_TMPDIR;
    const tmux = async (args: string[]) =>
      (await run("tmux", ["-S", join(scratch, "s"), "-f", "/dev/null", ...args], { env })).stdout.trim();
    const adapter = new TmuxAdapter(async () => { throw new Error("Native fixture requires argv execution"); },
      undefined, async argv => tmux(argv.slice(1)));
    try {
      const start = (session: string) => tmux(["new-session", "-d", "-s", session, "-P", "-F", "#{pane_id}", "exec sleep 60"]);
      const successor = await start("seat");
      const incumbent = await start("stage");
      const neighborCommand = layout === "same window" ? ["split-window", "-t", successor] : ["new-window", "-t", "seat:"];
      const neighbor = await tmux([...neighborCommand, "-P", "-F", "#{pane_id}", "exec sleep 60"]);
      const selected = () => tmux(["display-message", "-p", "-t", "=seat:", "#{pane_id}"]);
      expect(await selected()).toBe(neighbor);

      const target = { nodeId: "fixture", canonicalSession: "seat", stagingSession: "stage",
        canonicalPane: successor, stagedPane: incumbent, allowOtherCanonicalPanes: true } as const;
      expect(await adapter.swapRuntimeSwitchPanes(target)).toMatchObject({ ok: false });
      expect(await adapter.swapRuntimeSwitchPanes({ ...target, restoreClaudeFork: true })).toEqual({ ok: true });
      expect((await adapter.listPanes("seat", true)).map(pane => pane.id).sort()).toEqual([incumbent, neighbor].sort());
      expect((await adapter.listPanes("stage", true)).map(pane => pane.id)).toEqual([successor]);
      expect(await selected()).toBe(neighbor);
    } finally {
      await tmux(["kill-server"]).catch(() => {});
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
