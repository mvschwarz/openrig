import { describe, expect, it, vi } from "vitest";
import { PsmuxAdapter } from "../src/adapters/psmux.js";
import { bindNativeSessionName, NATIVE_LOGICAL_SESSION_OPTION } from "../src/domain/terminal/native-session-name.js";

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

// rig down and a successor launch compare a pane's session with the seat's own name. psmux keeps a name Windows can't use
// under an encoded one, with the seat's name in a marker on that session.
describe("psmux pane terminal", () => {
  it("names an encoded session by the seat's name", async () => {
    const { physical, marker } = bindNativeSessionName("dev:one@rig");
    const tmux = new PsmuxAdapter(async () => "", undefined, async argv =>
      argv.join(" ") === `tmux show-options -qv -t =${physical}: ${NATIVE_LOGICAL_SESSION_OPTION}` ? `${marker}\n` : "");
    vi.spyOn(tmux as never as { run: (argv: string[]) => Promise<string> }, "run").mockImplementation(async (argv: string[]) =>
      argv.includes("display-message") ? `$7|4242|1700000000|${physical}\n` : "");
    expect(await tmux.paneTerminal("%1")).toEqual({ sessionId: "$7", sessionName: "dev:one@rig", server: { pid: "4242", start: "1700000000" } });
  });

  // As on main, a marker that can't be read keeps the terminal under its encoded name, which matches no seat, so a
  // successor launch still refuses it. Red when the failed read loses the terminal (null skips that check).
  it("keeps the encoded name and the terminal when its marker can't be read", async () => {
    const { physical } = bindNativeSessionName("dev:one@rig");
    const tmux = new PsmuxAdapter(async () => "", undefined, async argv => {
      if (argv.includes("show-options")) throw new Error("psmux: no server");
      return "";
    });
    vi.spyOn(tmux as never as { run: (argv: string[]) => Promise<string> }, "run").mockImplementation(async (argv: string[]) =>
      argv.includes("display-message") ? `$7|4242|1700000000|${physical}\n` : "");
    expect(await tmux.paneTerminal("%1")).toEqual({ sessionId: "$7", sessionName: physical, server: { pid: "4242", start: "1700000000" } });
  });
});
