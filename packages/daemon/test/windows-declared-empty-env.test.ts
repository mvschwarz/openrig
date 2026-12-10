// The managed Windows launch copies the selected pane variables into the child, then leaves out terminal, proxy and CA names
// that are empty. A name the seat declared stays even when empty, as the POSIX launch keeps it. This runs on any platform: the
// script's own two lists are applied the way PowerShell applies them (its hashtables don't distinguish a name's case).
import { describe, expect, it } from "vitest";
import { renderWindowsManagedLaunch } from "../src/adapters/windows-launch.js";
import { SEAT_PROXY_CA_ENV_VARS } from "../src/domain/seat-env.js";

const listAfter = (script: string, marker: string): string[] => {
  const line = script.split("\n").find((l) => l.includes(marker));
  if (!line) throw new Error(`no line with ${marker}`);
  return [...line.slice(0, line.indexOf(marker)).matchAll(/'([^']*)'/g)].map((m) => m[1]!);
};

/** The child's environment from a pane: each copied name the pane has, then each empty cleanup name removed. */
function childEnvironment(script: string, pane: Record<string, string>): Record<string, string> {
  const copied = listAfter(script, "if ($openrigPaneEnv.Contains($openrigName))");
  const cleanup = listAfter(script, "if ($openrigChildEnv.ContainsKey($openrigName) -and [string]::IsNullOrEmpty");
  const paneByName = new Map(Object.entries(pane).map(([k, v]) => [k.toUpperCase(), [k, v] as const]));
  const child = new Map<string, readonly [string, string]>();
  for (const name of copied) { const found = paneByName.get(name.toUpperCase()); if (found) child.set(name.toUpperCase(), found); }
  for (const name of cleanup) { const found = child.get(name.toUpperCase()); if (found && found[1] === "") child.delete(name.toUpperCase()); }
  return Object.fromEntries([...child.values()]);
}

describe("a managed Windows launch and the seat's proxy and CA variables", () => {
  it("keeps one the seat declared empty, leaves out an undeclared empty one, and forwards a non-empty one", () => {
    const terminal = [...SEAT_PROXY_CA_ENV_VARS];
    // The seat declared HTTPS_PROXY (as empty in its pane); it didn't declare NO_PROXY.
    const declared = ["HTTPS_PROXY"];
    const script = renderWindowsManagedLaunch("claude", [], "C:\\work", { OPENRIG_NODE_ID: "node" }, [...declared, ...terminal], "",
      terminal, declared);
    expect(childEnvironment(script, { HTTPS_PROXY: "", NO_PROXY: "", HTTP_PROXY: "http://proxy.example:3128" }))
      .toEqual({ HTTPS_PROXY: "", HTTP_PROXY: "http://proxy.example:3128" });
    // A declared name isn't dropped under its other spelling either: Windows names are the same in any case.
    expect(listAfter(script, "if ($openrigChildEnv.ContainsKey($openrigName)").map((n) => n.toUpperCase())).not.toContain("HTTPS_PROXY");
  });
});
