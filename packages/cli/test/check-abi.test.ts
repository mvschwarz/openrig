import { describe, it, expect } from "vitest";
import { checkAbi, openInChildProcess } from "../scripts/check-abi.mjs";

describe("postinstall ABI check", () => {
  it("passes on supported even-numbered LTS with working native addon", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {},
    });
    expect(result.ok).toBe(true);
  });

  it("refuses Node 20 before loading the native addon", () => {
    let addonCalled = false;
    const result = checkAbi({
      nodeVersion: "v20.20.2",
      loadNativeAddon: () => { addonCalled = true; },
    });
    expect(result.ok).toBe(false);
    expect(addonCalled).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("requires Node.js 22 or 24");
    expect(result.message).toContain("Node 20 is no longer supported");
    expect(result.message).toContain("v20.20.2");
    expect(result.message).toContain("nvm install 22");
  });

  it("passes on Node 24 LTS", () => {
    const result = checkAbi({
      nodeVersion: "v24.0.0",
      loadNativeAddon: () => {},
    });
    expect(result.ok).toBe(true);
  });

  it("fails on odd-numbered Node 25 with honest error + fix command", () => {
    const result = checkAbi({
      nodeVersion: "v25.8.0",
      loadNativeAddon: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("odd-numbered");
    expect(result.message).toContain("v25.8.0");
    expect(result.message).toContain("nvm install 22");
  });

  it("fails on odd-numbered Node 23 with honest error", () => {
    const result = checkAbi({
      nodeVersion: "v23.5.0",
      loadNativeAddon: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("odd-numbered");
  });

  it("fails on Node below 22 with version-too-low error", () => {
    const result = checkAbi({
      nodeVersion: "v18.20.0",
      loadNativeAddon: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("requires Node.js 22 or 24");
    expect(result.message).toContain("nvm install 22");
  });

  // better-sqlite3 13 is Node-API with one prebuilt binary per platform and no install script: `npm rebuild` does
  // nothing for it, so a load failure points at reinstalling, and the error itself rides in the detail.
  it("reports a package that fails to load with reinstall advice, never npm rebuild", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {
        throw new Error(
          "The module was compiled against a different Node.js version using NODE_MODULE_VERSION 127. " +
          "This version of Node.js requires NODE_MODULE_VERSION 131."
        );
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("better-sqlite3 failed to load");
    expect(result.message).toContain("reinstall @openrig/cli with the tool you installed it");
    expect(result.message).toContain("NODE_MODULE_VERSION");
    expect(result.message).not.toContain("npm rebuild");
  });

  it("reports generic native-load-failure for MODULE_NOT_FOUND (not ABI-mismatch text)", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {
        const err = new Error("Cannot find module 'better-sqlite3'");
        (err as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND";
        throw err;
      },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("better-sqlite3 failed to load");
    expect(result.message).toContain("Cannot find module");
    expect(result.message).toContain("reinstall @openrig/cli");
    expect(result.message).not.toContain("npm rebuild");
  });

  it("reports generic native-load-failure for filesystem permission errors", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {
        throw new Error("EACCES: permission denied, open '/usr/local/lib/better_sqlite3.node'");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("better-sqlite3 failed to load");
    expect(result.message).toContain("EACCES");
  });

  it("skips native addon check entirely for odd versions (fast path)", () => {
    let addonCalled = false;
    const result = checkAbi({
      nodeVersion: "v25.8.0",
      loadNativeAddon: () => { addonCalled = true; },
    });
    expect(result.ok).toBe(false);
    // Version check short-circuits before trying to load the addon
    expect(addonCalled).toBe(false);
  });

  it("warns but passes on an untested even major above 24 when the database opens", () => {
    const result = checkAbi({
      nodeVersion: "v26.1.0",
      loadNativeAddon: () => {},
      openNativeDatabase: () => ({ ok: true }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warning).toContain("Node 26 is untested");
    expect(result.warning).toContain("Supported: Node.js 22 and 24");
  });

  it("does not warn on supported majors", () => {
    const result = checkAbi({
      nodeVersion: "v24.21.0",
      loadNativeAddon: () => {},
      openNativeDatabase: () => ({ ok: true }),
    });
    expect(result).toEqual({ ok: true });
  });

  it("fails when the addon loads but a database cannot be opened, naming the Node version and the platform", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {},
      openNativeDatabase: () => ({ ok: false, detail: "database open was killed by SIGSEGV" }),
      platform: "linux",
      arch: "arm64",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("better-sqlite3 loaded but could not open a database");
    expect(result.message).toContain("Current: v22.22.1 on linux-arm64");
    expect(result.message).toContain("SIGSEGV");
    expect(result.message).toContain("reinstall @openrig/cli");
    expect(result.message).not.toContain("npm rebuild");
  });

  // better-sqlite3 13 loads its binary lazily, on the first open, so these all pass "load" and fail "open". The child's
  // error code tells them apart; none of them loaded, so none may say "loaded".
  const binaryMissing = { ok: false as const, code: "MODULE_NOT_FOUND",
    detail: "Cannot find module '/x/better-sqlite3/build/Release/better_sqlite3.node'" };

  it("names the platform when its prebuilt binary is missing from the install", () => {
    const result = checkAbi({ nodeVersion: "v22.22.1", loadNativeAddon: () => {}, openNativeDatabase: () => binaryMissing,
      platform: "linux", arch: "x64" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("The native binary for linux-x64 is missing from");
    expect(result.message).toContain("reinstall @openrig/cli with the tool you installed it");
    expect(result.message).toContain("better_sqlite3.node");
    expect(result.message).not.toContain("loaded");
    expect(result.message).not.toContain("npm rebuild");
  });

  it("says no binary exists for a platform better-sqlite3 13 ships none for, without reinstall advice", () => {
    const result = checkAbi({ nodeVersion: "v22.22.1", loadNativeAddon: () => {}, openNativeDatabase: () => binaryMissing,
      platform: "linux", arch: "riscv64" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("better-sqlite3 13 has no binary for linux-riscv64");
    expect(result.message).toContain("Linux, macOS and Windows on x64");
    expect(result.message).not.toContain("reinstall");
    expect(result.message).not.toContain("loaded");
  });

  it("says a binary that can't be loaded is damaged or for another system", () => {
    const result = checkAbi({ nodeVersion: "v22.22.1", loadNativeAddon: () => {}, platform: "darwin", arch: "arm64",
      openNativeDatabase: () => ({ ok: false, code: "ERR_DLOPEN_FAILED", detail: "/x/prebuilds/darwin-arm64.node: invalid ELF header" }) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("The native binary for darwin-arm64 in better-sqlite3");
    expect(result.message).toContain("damaged, or built for another system");
    expect(result.message).toContain("reinstall @openrig/cli");
    expect(result.message).toContain("invalid ELF header");
    expect(result.message).not.toContain("loaded but");
    // An old glibc (GLIBC_) and an old C++ library (GLIBCXX_) are told apart: each is fixed in a different system package.
    expect(result.message).toContain("names a GLIBC_ version");
    expect(result.message).toContain("If it names GLIBCXX_");
  });

  it("keeps the could-not-open message for a missing module that isn't the binary", () => {
    const result = checkAbi({ nodeVersion: "v22.22.1", loadNativeAddon: () => {}, platform: "linux", arch: "x64",
      openNativeDatabase: () => ({ ok: false, code: "MODULE_NOT_FOUND", detail: "Cannot find module 'bindings'" }) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("better-sqlite3 loaded but could not open a database");
  });

  it("keeps every failure line inside the box, even for long platform names", () => {
    const opens = [binaryMissing, { ok: false as const, code: "ERR_DLOPEN_FAILED", detail: "x" }, { ok: false as const, detail: "x" }];
    for (const open of opens) {
      for (const [platform, arch] of [["linux", "x64"], ["freebsd", "loong64"], ["android", "mips64el"]]) {
        const result = checkAbi({ nodeVersion: "v22.22.1", loadNativeAddon: () => {}, openNativeDatabase: () => open, platform, arch });
        if (result.ok) throw new Error("expected a failure");
        for (const line of result.message.split("\n").filter((l) => l.includes("║"))) expect(line.length, line).toBe(66);
      }
    }
  });

  // A Codex sandbox refused the check's child process (spawnSync /usr/bin/node EPERM); the rebuild advice sent the agent
  // the wrong way.
  it("passes with a not-checked warning, and no rebuild advice, when the check's child can't start", () => {
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => {},
      openNativeDatabase: () => ({ ok: false, notRun: true, detail: "spawnSync /usr/bin/node EPERM" }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warning).toContain("database check couldn't run");
    expect(result.warning).toContain("Opening a database was not checked.");
    expect(result.warning).toContain("spawnSync /usr/bin/node EPERM");
    expect(result.warning).not.toContain("npm rebuild");
  });

  it("does not open a database when the addon fails to load", () => {
    let opened = false;
    const result = checkAbi({
      nodeVersion: "v22.22.1",
      loadNativeAddon: () => { throw new Error("dlopen failed"); },
      openNativeDatabase: () => { opened = true; return { ok: true }; },
    });
    expect(result.ok).toBe(false);
    expect(opened).toBe(false);
  });
});

describe("openInChildProcess", () => {
  const fake = (r: Record<string, unknown>) => () => ({ status: null, signal: null, stderr: "", ...r });

  it("reports a native crash signal instead of dying", () => {
    const out = openInChildProcess("/x/better-sqlite3", fake({ signal: "SIGSEGV" }));
    expect(out).toEqual({ ok: false, detail: "database open was killed by SIGSEGV" });
  });

  it("reports a non-zero exit with the tail of stderr", () => {
    const out = openInChildProcess("/x/better-sqlite3", fake({ status: 1, stderr: "a\nb\nError: boom" }));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.detail).toContain("exited 1");
    expect(out.detail).toContain("Error: boom");
  });

  it("marks a child refused permission to start as not run, and a timeout as a failed open", () => {
    const refused = (code: string) => fake({ error: Object.assign(new Error(`spawnSync /usr/bin/node ${code}`), { code }) });
    expect(openInChildProcess("/x/better-sqlite3", refused("EPERM"))).toEqual({ ok: false, notRun: true, detail: "spawnSync /usr/bin/node EPERM" });
    expect(openInChildProcess("/x/better-sqlite3", refused("EACCES"))).toMatchObject({ ok: false, notRun: true });
    const timedOut = openInChildProcess("/x/better-sqlite3", refused("ETIMEDOUT"));
    expect(timedOut).toEqual({ ok: false, detail: "spawnSync /usr/bin/node ETIMEDOUT" });
  });

  it("reads the child's marked error line, so the error code survives", () => {
    const stderr = "check-abi-error " + JSON.stringify({ code: "ERR_DLOPEN_FAILED", message: "/x/linux-x64.node: invalid ELF header" }) + "\n";
    expect(openInChildProcess("/x/better-sqlite3", fake({ status: 1, stderr })))
      .toEqual({ ok: false, code: "ERR_DLOPEN_FAILED", detail: "/x/linux-x64.node: invalid ELF header" });
  });

  it("passes the resolved addon path to a fresh Node process", () => {
    let argv: string[] = [];
    const out = openInChildProcess("/abs/better-sqlite3/lib/index.js", (_cmd: string, args: string[]) => {
      argv = args;
      return { status: 0, signal: null, stderr: "" };
    });
    expect(out).toEqual({ ok: true });
    expect(argv[0]).toBe("-e");
    expect(argv[1]).toContain('require("/abs/better-sqlite3/lib/index.js")');
    expect(argv[1]).toContain('new Database(":memory:")');
  });
});
