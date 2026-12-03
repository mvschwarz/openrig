// Runs as a child of fixture-home-cleanup.test.ts: loads the shared vitest setup in a plain Node process,
// prints the homes it ended up with, and exits.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import "../../../../test/hermetic-env.setup.js";
import { prepareHermeticEnv } from "../helpers/hermetic-env.js";

// What a test does: make a temp dir the usual way, with os.tmpdir().
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "test-scratch-"));
fs.writeFileSync(path.join(scratch, "file"), "x");
// With "retain", two scenario scaffolds, one of them retained as after an unconfirmed daemon. With
// "retain-unmarked", its marker can't be written: a link into a folder that doesn't exist stands where it goes.
const scaffolds = process.argv[3]?.startsWith("retain")
  ? [0, 1].map(() => prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"] } })) : [];
if (process.argv[3] === "retain-unmarked") {
  fs.symlinkSync(path.join(scaffolds[0]!.root, "missing", "file"), path.join(scaffolds[0]!.root, ".openrig-retained"));
}
scaffolds[0]?.retain(new Error("daemon not confirmed stopped"));
console.log(JSON.stringify({
  retained: scaffolds[0]?.root, released: scaffolds[1]?.root,
  openrigHome: process.env["OPENRIG_HOME"], home: process.env["HOME"], tmpdir: os.tmpdir(), scratch,
  osHome: os.homedir(), codexHome: process.env["CODEX_HOME"], claudeConfigDir: process.env["CLAUDE_CONFIG_DIR"],
  xdgConfig: process.env["XDG_CONFIG_HOME"],
  codexVersion: execFileSync("codex", ["--version"], { encoding: "utf-8", timeout: 5000 }).trim(),
}));
// With "wait", stay alive for the test to signal: a vitest worker is ended with SIGTERM while it is running.
if (process.argv[2] === "wait") setInterval(() => {}, 1000);
process.on("message", message => { if (message === "exit") process.exit(0); });
