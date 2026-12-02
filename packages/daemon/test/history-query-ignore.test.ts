import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HistoryQuery } from "../src/domain/history-query.js";

it.skipIf(spawnSync("rg", ["--version"]).status !== 0)("searches captured transcripts even when ignore rules exclude logs", async () => {
  const root = mkdtempSync(join(tmpdir(), "history-ignore-"));
  try {
    const rig = join(root, "team");
    mkdirSync(rig);
    writeFileSync(join(rig, ".ignore"), "*.log\n");
    writeFileSync(join(rig, "builder.log"), "deployment approved\n");
    const history = new HistoryQuery({ transcriptsRoot: root, exec: async (command, args) => {
      const result = spawnSync(command, args, { encoding: "utf8" });
      return { stdout: result.stdout ?? "", exitCode: result.status ?? 2 };
    } });
    expect(await history.search("team", "deployment")).toMatchObject({
      backend: "rg", excerpts: ["deployment approved"], insufficient: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
