// Where OpenRig keeps its home when HOME is empty or unset. os.homedir() hands an empty HOME back, and joining ".openrig"
// to it named a folder in the working directory: `rig daemon start` made a second installation there and status called
// the real daemon stopped. Hooks with no HOME fell back to /tmp/.openrig, which every user of the machine can write.
// One rule now: an empty HOME counts as unset and the OS account's home answers; nothing falls back to /tmp.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getOpenRigHome } from "../src/openrig-compat.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const ASSETS = resolve(HERE, "../assets");
const REFOCUS = join(ASSETS, "plugins/openrig-core/hooks/scripts/refocus.cjs");
const DIGESTS = join(ASSETS, "plugins/openrig-core/skills/digests/scripts/digests.mjs");

const saved = { HOME: process.env.HOME, OPENRIG_HOME: process.env.OPENRIG_HOME, RIGGED_HOME: process.env.RIGGED_HOME };
let scratch: string | undefined;
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe("the OpenRig home with an empty or unset HOME", () => {
  it("treats an empty HOME like an unset one, so the home is the account's, never a folder in the working directory", () => {
    process.env.HOME = "";
    delete process.env.OPENRIG_HOME;
    delete process.env.RIGGED_HOME;
    const home = getOpenRigHome();
    expect(isAbsolute(home)).toBe(true);
    expect(home).toBe(join(userInfo().homedir, ".openrig"));
  });

  it("keeps OPENRIG_HOME when it is set", () => {
    process.env.HOME = "";
    process.env.OPENRIG_HOME = "/srv/openrig-home";
    expect(getOpenRigHome()).toBe("/srv/openrig-home");
  });

  it("the refocus hook with no HOME keeps its state in the account's home, not /tmp/.openrig", () => {
    scratch = mkdtempSync(join(tmpdir(), "openrig-home-hook-"));
    const accountHome = join(scratch, "account");
    // The hook reads the account's home from os.userInfo(); point it at a scratch folder for this run only.
    const preload = join(scratch, "account-home.cjs");
    writeFileSync(preload, `const os = require("node:os"); const real = os.userInfo;
os.userInfo = (...a) => ({ ...real(...a), homedir: ${JSON.stringify(accountHome)} });\n`);
    const transcript = join(scratch, "t.jsonl");
    writeFileSync(transcript, "x".repeat(10));
    const shared = "/tmp/.openrig";
    const sharedBefore = existsSync(shared);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, OPENRIG_SESSION_NAME: "home-test@rig", OPENRIG_REFOCUS_ENABLED: "1",
      OPENRIG_REFOCUS_BYTES: "1000000", OPENRIG_REFOCUS_TREES: "work", OPENRIG_REFOCUS_WORK_NODE: scratch };
    const run = spawnSync(process.execPath, ["--require", preload, REFOCUS], {
      encoding: "utf8", env, cwd: scratch,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "home-test", transcript_path: transcript, prompt: "hello" }),
    });
    const wroteShared = !sharedBefore && existsSync(shared);
    if (wroteShared) rmSync(shared, { recursive: true, force: true });   // main's fallback; leave /tmp as it was
    expect(run.status, run.stderr).toBe(0);
    expect(wroteShared).toBe(false);
    expect(existsSync(join(accountHome, ".openrig", "refocus"))).toBe(true);
    expect(readdirSync(join(accountHome, ".openrig", "refocus")).length).toBeGreaterThan(0);
  });

  it("digests keeps its reminder specs in OPENRIG_HOME", async () => {
    const digests = await import(DIGESTS) as { digestSpecDir?: (flags: Record<string, unknown>, env?: NodeJS.ProcessEnv) => string };
    expect(typeof digests.digestSpecDir).toBe("function");
    expect(digests.digestSpecDir!({}, { OPENRIG_HOME: "/srv/openrig-home", HOME: "/home/pat" })).toBe("/srv/openrig-home/digests");
    expect(digests.digestSpecDir!({ "spec-dir": "/elsewhere" }, { OPENRIG_HOME: "/srv/openrig-home" })).toBe("/elsewhere");
  });

  it("no script finds the OpenRig home with a bare homedir(), an empty HOME, or a /tmp fallback", () => {
    const roots = ["packages/daemon/src", "packages/daemon/assets", "packages/cli/src", "packages/studio/server"].map((p) => join(REPO, p));
    const banned: Array<[RegExp, string]> = [
      [/homedir\(\),\s*["']\.openrig["']/, "joins .openrig to os.homedir(), which echoes an empty HOME"],
      [/HOME\s*(?:\|\||\?\?)\s*["']\/tmp["']/, "falls back to /tmp for a missing HOME"],
      [/HOME\s*\?\?\s*["']["']\s*,\s*["']\.openrig["']/, "joins .openrig to an empty HOME"],
      [/HOME["']?\]?\s*\?\?\s*["']~["']\s*,\s*["']\.openrig["']/, "joins .openrig to a literal ~"],
    ];
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") walk(file); continue; }
        if (!/\.(c|m)?[jt]s$/.test(entry.name) || /\.d\.c?ts$/.test(entry.name)) continue;
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
          for (const [re, why] of banned) if (re.test(line)) found.push(`${relative(REPO, file)}:${i + 1} ${why}`);
        });
      }
    };
    for (const root of roots) walk(root);
    expect(found).toEqual([]);
  });
});
