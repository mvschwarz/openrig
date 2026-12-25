import { describe, expect, it, vi } from "vitest";
import { PsmuxAdapter } from "../src/adapters/psmux.js";

// The marker read before a managed stop must address the session on the psmux server of the pane it was read from:
// a bare `$N` id is not unique across psmux servers.
describe("seat marker read scope", () => {
  const pane = `psmux:${Buffer.from("a").toString("base64url")}:%1`;
  const scopedId = `psmux:${Buffer.from("a").toString("base64url")}:$7`;

  it("reads the stop target's marker at the session address scoped to its pane", async () => {
    const tmux = new PsmuxAdapter(async () => "", undefined, async () => "");
    const reads: string[][] = [];
    vi.spyOn(tmux as never as { run: (argv: string[]) => Promise<string> }, "run").mockImplementation(async (argv: string[]) => {
      if (argv.includes("show-environment")) { reads.push(argv); return "OPENRIG_NODE_ID=node-a\n"; }
      // psmux prints its native pane id; the scope prefix is only OpenRig's routing address.
      if (argv.includes("display-message")) return "$7|4242|1700000000|%1|0|a|1|1\n";
      return "";
    });
    expect(await tmux.standbyPaneIdentity({ session: "a", pane, nodeId: "node-a" }, false)).toBe(`$7|4242|1700000000|${pane}`);
    expect(reads.map(argv => argv[argv.indexOf("-t") + 1])).toEqual([scopedId]);
  });

  it("prints a psmux stop that kill-session accepts: =name, not =name:", async () => {
    const tmux = new PsmuxAdapter(async () => "", undefined, async () => "");
    vi.spyOn(tmux as never as { run: (argv: string[]) => Promise<string> }, "run").mockResolvedValue("OPENRIG_NODE_ID=node-b\n");
    const refusal = await (tmux as never as { unprovenSeatSession: (n: string, id: string, a: string, node: string) => Promise<{ message: string }> })
      .unprovenSeatSession("a", "$7", scopedId, "node-a");
    expect(refusal.message).toContain("kill-session -t '=a'`");
  });
});
