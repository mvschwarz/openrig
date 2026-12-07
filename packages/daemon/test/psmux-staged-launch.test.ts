import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PsmuxAdapter, defaultPsmuxFileOps } from "../src/adapters/psmux.js";

describe("PsmuxAdapter staged launch", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("records the launch it staged once Enter succeeds, as the base adapter does", async () => {
    dir = mkdtempSync(join(tmpdir(), "psmux-staged-"));
    const names: string[] = [];
    const adapter = new PsmuxAdapter(async () => { throw new Error("no shell"); }, {
      ...defaultPsmuxFileOps(),
      tmpName: () => { names.push(join(dir!, `staged-${names.length}`)); return names.at(-1)!; },
      writeFile: async (path, content) => writeFileSync(path, content, { flag: "wx" }),
    }, async argv => argv.includes("#{pane_current_command}") ? "pwsh\n" : "");
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(false);
    expect(await adapter.sendShellCommand("owned-session", "codex")).toEqual({ ok: true });
    const script = names[0]!;
    // The pane's shell has not read the script yet: it is still there.
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(true);
    expect(adapter.stagedLaunchTypedLine("owned-session")).toBe(`& ([scriptblock]::Create([IO.File]::ReadAllText('${script}')))`);
    rmSync(script);
    expect(adapter.stagedLaunchUnread("owned-session")).toBe(false);
  });
});
