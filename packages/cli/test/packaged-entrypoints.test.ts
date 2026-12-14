import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const readSource = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

describe("published Node entry points", () => {
  it.each([
    ["cli", "scripts-src", "scripts", "check-abi.mjs"],
    ["acp", "src", "bin", "openrig-acp.js"],
  ])("ships the compiler output for %s", (pkg, project, out, file) => {
    const directory = mkdtempSync(join(tmpdir(), "openrig-entrypoint-"));
    try {
      const result = spawnSync(process.execPath, [tsc, "-p", join(packages, pkg, project), "--outDir", directory], {
        encoding: "utf8",
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readSource(join(packages, pkg, out, file))).toBe(readSource(join(directory, file)));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs the packaged ACP executable with its pinned CLI and forwards stdin and arguments", () => {
    const directory = mkdtempSync(join(tmpdir(), "openrig-acp-entrypoint-"));
    try {
      const launcher = join(directory, "node_modules", "@openrig", "acp");
      const cli = join(launcher, "node_modules", "@openrig", "cli");
      mkdirSync(join(launcher, "bin"), { recursive: true });
      mkdirSync(cli, { recursive: true });
      copyFileSync(join(packages, "acp", "package.json"), join(launcher, "package.json"));
      const { dependencies } = JSON.parse(readSource(join(launcher, "package.json")));
      writeFileSync(join(cli, "package.json"), JSON.stringify({
        version: dependencies["@openrig/cli"],
        bin: { rig: "rig.cjs" },
      }));
      writeFileSync(join(cli, "rig.cjs"), `
        const fs = require("node:fs");
        console.log(JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }));
        process.exitCode = 7;
      `);
      const entry = join(launcher, "bin", "openrig-acp.js");
      copyFileSync(join(packages, "acp", "bin", "openrig-acp.js"), entry);

      const result = spawnSync(process.execPath, [entry, "with space"], { encoding: "utf8", input: "ACP request" });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(7);
      expect(JSON.parse(result.stdout)).toEqual({ args: ["acp", "serve", "with space"], stdin: "ACP request" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
