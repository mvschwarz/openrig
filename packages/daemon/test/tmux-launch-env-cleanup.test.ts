// A seat's launch environment file removes itself on a host without /bin/rm (NixOS, for one). The pane's sh starts
// under `env -i` with no PATH of its own, so the file's removal runs after its exports, through the seat's PATH, as
// the pasted-command file's does (#1310). The file holds the seat's whole environment, credentials included.
//
// The tmux transport is a fake; the pane command it is given runs for real under /bin/sh, as tmux would run it.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";

type Planner = { scopedLaunchCommand(env: Record<string, string>, command: string): Promise<string[] | null> };

describe.skipIf(process.platform === "win32")("a seat's launch environment file", () => {
  it("removes itself through the seat's PATH when /bin/rm is unavailable, and the seat's command still runs", async () => {
    const root = mkdtempSync(join(tmpdir(), "launch-env-cleanup-"));
    try {
      const bin = join(root, "bin");
      const marker = join(root, "rm-arguments");
      const file = join(root, "seat env 'quoted'");
      mkdirSync(bin);
      // The seat's PATH has only an rm that records its arguments and hands them to the real one.
      const realRm = execFileSync("/bin/sh", ["-c", "command -v rm"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "rm"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(marker)}\nexec ${shellQuote(realRm)} "$@"\n`, { mode: 0o755 });
      const writes = new Map<string, string>();
      const respond = async (args: string[]) => (args.some(arg => arg.includes("default-shell")) ? "/bin/sh" : "");
      const adapter = new TmuxAdapter(command => respond([command]), {
        writeFile: async (p: string, content: string) => { writes.set(p, content); }, unlink: async () => {},
        tmpName: () => file, bufferName: () => "unused",
      }, respond);
      adapter.launchEnvironment = () => ({ inheritTmuxEnvironment: false, env: { PATH: bin } });
      const plan = await (adapter as unknown as Planner)
        .scopedLaunchCommand({ OPENRIG_NODE_ID: "synthetic-node" }, `printf '%s' "$OPENRIG_NODE_ID"`);
      expect(plan).not.toBeNull();
      writeFileSync(file, writes.get(file)!, { mode: 0o600 });

      const ran = execFileSync(plan![0]!, plan!.slice(1), {
        encoding: "utf8", env: { TMUX: "/tmp/synthetic-tmux,1,0", TMUX_PANE: "%1", TERM: "dumb", SHELL: "/bin/sh" },
      });

      expect(ran).toBe("synthetic-node");
      expect(existsSync(file)).toBe(false);
      // A host with /bin/rm keeps using it; the PATH fallback is the route of a host without it.
      expect(existsSync(marker)).toBe(!existsSync("/bin/rm"));
      if (!existsSync("/bin/rm")) expect(readFileSync(marker, "utf8")).toBe(`-f\n--\n${file}\n`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
