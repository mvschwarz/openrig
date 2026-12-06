import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe.runIf(process.platform === "win32")("native Windows classic Claude launch", () => {
  it("moves every leading assignment, including the compaction packet root, into the child environment", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "win-claude-assign-")); roots.push(root);
    const cli = path.join(root, "rig.js"); writeFileSync(cli, "");
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "claude-code" };
    const tmux = { getSessionEnv: vi.fn(async (_s: string, key: string) => identity[key]), getPaneCommand: vi.fn(async () => "pwsh.exe") };
    const launch = new SeatLaunchEnvironment(tmux as never, { PATH: "C:\\Windows\\System32", OPENRIG_HOME: path.join(root, "home") }, root, cli, undefined, "win32");
    const packetRoot = path.join(root, "home", "run", "compaction-restore");
    const script = await launch.command("seat@rig",
      `OPENRIG_COMPACTION_PACKET_ROOT='${packetRoot}' OPENRIG_RESUME_LAUNCH='old' CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --resume 'old'`,
      { runtime: "claude-code", nodeId: "node" });
    expect(script).toContain("$openrigStart.FileName = 'claude'");
    expect(script).not.toMatch(/FileName = '[A-Z_]+=/);
    expect(script).toContain(packetRoot);
  });
});
