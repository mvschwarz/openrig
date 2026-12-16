// A Windows Claude started from npm runs as `node.exe <package>/cli.js`, not as `claude.exe`. The occupant readers must
// accept that process only when it is the npm package's own recognised entry, as the process lineage does.

import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paneClaudeSessionIdArgument, type ProcessRow } from "../src/domain/model-divergence/current-generation-record.js";

const sessionId = "daaeb7b4-841b-45cb-8a33-b062e0ce8296";
const deps = (processes: ProcessRow[]) => ({ getPanePid: async () => 1, listProcesses: async () => processes });

describe("Windows npm-launched Claude is read as Claude", () => {
  it.runIf(process.platform === "win32")("accepts node.exe running the installed package's recognised cli.js", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-npm-claude-"));
    try {
      const pkg = join(root, "node_modules", "@anthropic-ai", "claude-code");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", bin: { claude: "cli.js" } }));
      writeFileSync(join(pkg, "cli.js"), "");
      const entry = join(pkg, "cli.js");
      const node = process.execPath;
      const row: ProcessRow = { pid: 10, ppid: 1, platform: "win32", executablePath: node, executableName: "node.exe",
        command: `"${node}" "${entry}" --resume ${sessionId}` };
      expect(await paneClaudeSessionIdArgument("s", deps([{ pid: 1, ppid: 0, command: "pwsh.exe" }, row])))
        .toEqual({ ok: true, id: sessionId });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects node.exe running a script that is not the npm Claude package's entry", async () => {
    const node = process.execPath;
    const row: ProcessRow = { pid: 10, ppid: 1, platform: "win32", executablePath: node, executableName: "node.exe",
      command: `"${node}" "C:\\work\\tools\\helper.js" --resume ${sessionId}` };
    const out = await paneClaudeSessionIdArgument("s", deps([row]));
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain("no claude process");
  });
});
