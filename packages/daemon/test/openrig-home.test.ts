// Where OpenRig keeps its home when HOME is empty or unset. os.homedir() hands an empty HOME back, and joining ".openrig"
// to it named a folder in the working directory: `rig daemon start` made a second installation there and status called
// the real daemon stopped. Hooks with no HOME fell back to /tmp/.openrig, which every user of the machine can write.
// One rule now: an empty HOME counts as unset and the OS account's home answers; nothing falls back to /tmp.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getOpenRigHome } from "../src/openrig-compat.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const ASSETS = resolve(HERE, "../assets");
const REFOCUS = join(ASSETS, "plugins/openrig-core/hooks/scripts/refocus.cjs");
const DIGESTS = join(ASSETS, "plugins/openrig-core/skills/digests/scripts/digests.mjs");

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OPENRIG_HOME: process.env.OPENRIG_HOME,
  RIGGED_HOME: process.env.RIGGED_HOME };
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
    // On Windows an empty HOME falls to USERPROFILE first; without it, the account's home answers there too.
    delete process.env.USERPROFILE;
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
    // A seat name no other run uses: the old fallback (/tmp/.openrig) is shared, so the test looks for, and removes, only
    // the state files that carry this name, never the folder or anyone else's state.
    const token = `home-test-${process.pid}-${Date.now()}`;
    const shared = "/tmp/.openrig/refocus";
    const ours = () => { try { return readdirSync(shared).filter((name) => name.includes(token)); } catch { return []; } };
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, OPENRIG_SESSION_NAME: `${token}@rig`, OPENRIG_REFOCUS_ENABLED: "1",
      OPENRIG_REFOCUS_BYTES: "1000000", OPENRIG_REFOCUS_TREES: "work", OPENRIG_REFOCUS_WORK_NODE: scratch };
    const run = spawnSync(process.execPath, ["--require", preload, REFOCUS], {
      encoding: "utf8", env, cwd: scratch,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: token, transcript_path: transcript, prompt: "hello" }),
    });
    const leaked = ours();
    for (const name of leaked) rmSync(join(shared, name), { recursive: true, force: true });
    expect(run.status, run.stderr).toBe(0);
    expect(leaked).toEqual([]);
    const mine = join(accountHome, ".openrig", "refocus");
    expect(existsSync(mine)).toBe(true);
    expect(readdirSync(mine).some((name) => name.includes(token))).toBe(true);
  });

  it("digests keeps its reminder specs in OPENRIG_HOME", async () => {
    const digests = await import(DIGESTS) as { digestSpecDir?: (flags: Record<string, unknown>, env?: NodeJS.ProcessEnv) => string };
    expect(typeof digests.digestSpecDir).toBe("function");
    expect(digests.digestSpecDir!({}, { OPENRIG_HOME: "/srv/openrig-home", HOME: "/home/pat" })).toBe(join("/srv/openrig-home", "digests"));
    expect(digests.digestSpecDir!({ "spec-dir": "/elsewhere" }, { OPENRIG_HOME: "/srv/openrig-home" })).toBe("/elsewhere");
  });

  // The rule as every copy must apply it, run where the platform can be set: a set, non-empty HOME wins; USERPROFILE
  // only when HOME is absent or empty, and only on Windows; then the account's home; OPENRIG_HOME (or RIGGED_HOME) first.
  const CASES: Array<[string, NodeJS.ProcessEnv, string, string]> = [
    ["HOME set, Windows: HOME wins over USERPROFILE", { HOME: "D:/work-home", USERPROFILE: "C:/Users/pat" }, "win32", "D:/work-home"],
    ["HOME empty, Windows: USERPROFILE", { HOME: "", USERPROFILE: "C:/Users/pat" }, "win32", "C:/Users/pat"],
    ["HOME absent, Windows: USERPROFILE", { USERPROFILE: "C:/Users/pat" }, "win32", "C:/Users/pat"],
    ["HOME empty, Linux: the account's home, never USERPROFILE", { HOME: "", USERPROFILE: "C:/Users/pat" }, "linux", "ACCOUNT"],
    ["HOME set, Linux", { HOME: "/home/pat" }, "linux", "/home/pat"],
  ];
  const ACCOUNT = userInfo().homedir;

  it("the shared rule: HOME first, USERPROFILE only for a missing or empty HOME on Windows, then the account's home", () => {
    const shared = join(ASSETS, "plugins/openrig-core/hooks/scripts/openrig-home.cjs");
    for (const [what, env, platform, want] of CASES) {
      // The module reads process.platform when called, so each case runs with the platform it names.
      const run = spawnSync(process.execPath, ["-e", `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
const m = require(${JSON.stringify(shared)}); process.stdout.write(JSON.stringify([m.userHome(${JSON.stringify(env)}), m.openrigHome(${JSON.stringify(env)})]));`], { encoding: "utf8" });
      const home = want === "ACCOUNT" ? ACCOUNT : want;
      expect(JSON.parse(run.stdout || "null"), `${what}: ${run.stderr}`).toEqual([home, join(home, ".openrig")]);
    }
  });

  it("Studio's copy follows it: an existing ~ Files root stays on HOME when USERPROFILE is also set on Windows", () => {
    const studio = join(REPO, "packages/studio/server/openrig-home.mjs");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `Object.defineProperty(process, "platform", { value: "win32" });
const m = await import(${JSON.stringify(pathToFileURL(studio).href)}); process.stdout.write(m.userHome({ HOME: "D:/work-home", USERPROFILE: "C:/Users/pat" }));`], { encoding: "utf8" });
    expect(run.stdout, run.stderr).toBe("D:/work-home");
  });

  // Files that run on their own can't require openrig-home.cjs, so each carries its marked rule block, which must be the
  // shared one byte for byte. Any other file that works out a home is a failure here, as is an old pattern.
  const RULE = /\/\/ openrig-home rule[^\n]*\n[\s\S]*?\/\/ end openrig-home rule\n/;
  const COPIES = [
    "packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs",
    "packages/daemon/assets/claude-hook-bridge.cjs",
    "packages/daemon/assets/plugins/openrig/hooks/scripts/claude-hook-bridge.cjs",
    "packages/daemon/assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/precompact-hook.mjs",
    "packages/daemon/assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/restore-from-jsonl.mjs",
    "packages/daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs",
    "packages/daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs",
    "packages/daemon/assets/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs",
    "packages/studio/server/openrig-home.mjs",
    "packages/cli/src/bin-wrapper.ts",
  ];

  it("every file that can't require the shared rule carries it unchanged, and no other file works out a home itself", () => {
    const canonical = readFileSync(join(ASSETS, "plugins/openrig-core/hooks/scripts/openrig-home.cjs"), "utf8").match(RULE)?.[0];
    expect(canonical).toBeTruthy();
    for (const file of COPIES) expect(readFileSync(join(REPO, file), "utf8").match(RULE)?.[0], file).toBe(canonical);

    const roots = ["packages/daemon/src", "packages/daemon/assets", "packages/cli/src", "packages/studio/server"].map((p) => join(REPO, p));
    const banned: Array<[RegExp, string]> = [
      [/homedir\(\),\s*["']\.openrig["']/, "joins .openrig to os.homedir(), which echoes an empty HOME"],
      [/HOME\s*(?:\|\||\?\?)\s*["']\/tmp["']/, "falls back to /tmp for a missing HOME"],
      [/HOME\s*\?\?\s*["']["']\s*,\s*["']\.openrig["']/, "joins .openrig to an empty HOME"],
      [/HOME["']?\]?\s*\?\?\s*["']~["']\s*,\s*["']\.openrig["']/, "joins .openrig to a literal ~"],
      // Windows: a set HOME wins; USERPROFILE is only the fallback for a missing or empty HOME.
      [/USERPROFILE\s*\|\|\s*(?:env\.)?HOME|first\(env\.USERPROFILE,\s*env\.HOME\)/, "prefers USERPROFILE over a set HOME"],
    ];
    const allowed = new Set([...COPIES, "packages/daemon/assets/plugins/openrig-core/hooks/scripts/openrig-home.cjs"]);
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") walk(file); continue; }
        if (!/\.(c|m)?[jt]s$/.test(entry.name) || /\.d\.c?ts$/.test(entry.name)) continue;
        const rel = relative(REPO, file);
        const source = readFileSync(file, "utf8");
        const text = allowed.has(rel) ? source.replace(RULE, "") : source;
        text.split("\n").forEach((line, i) => {
          for (const [re, why] of banned) if (re.test(line)) found.push(`${rel}:${i + 1} ${why}`);
        });
      }
    };
    for (const root of roots) walk(root);
    expect(found).toEqual([]);
  });
});
