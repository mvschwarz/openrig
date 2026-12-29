#!/usr/bin/env node

// Postinstall native-SQLite check for @openrig/cli.
// OpenRig supports Node.js 22 and 24. better-sqlite3 13 requires Node 22 or
// newer; on Node 20 it installs and loads, then crashes (SIGSEGV) the first
// time a database is opened. This check refuses unsupported majors BEFORE any
// native code runs, then proves the binding can actually open a database.
// The open runs in a child process so a native crash is reported, not silent.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";


const SUPPORTED_MAJORS = [22, 24];

const box = (lines) =>
  [
    "",
    "  ╔══════════════════════════════════════════════════════════════╗",
    ...lines.map((line) => `  ║  ${line.padEnd(60)}║`),
    "  ╚══════════════════════════════════════════════════════════════╝",
    "",
  ].join("\n");

const FIX_INSTALL = "Fix:  nvm install 22 && npm install -g @openrig/cli";

// better-sqlite3 13 is a Node-API addon with one prebuilt binary per platform and no install script, so
// `npm rebuild` does nothing for it: a missing or damaged binary comes back by reinstalling the package.
const FIX_REINSTALL = [
  "Fix:  reinstall @openrig/cli with the tool you installed it",
  "      with (for npm: npm install -g @openrig/cli).",
];

// The platforms better-sqlite3 13 ships a prebuilt binary for (its prebuilds/ folder; musl Linux included).
const PREBUILT_PLATFORMS = ["linux", "darwin", "win32"];
const PREBUILT_ARCHS = ["x64", "arm64"];

/**
 * @param {{
 *   nodeVersion: string,
 *   loadNativeAddon: () => void,
 *   openNativeDatabase?: () => { ok: true } | { ok: false, detail: string, notRun?: boolean, code?: string },
 *   platform?: string,
 *   arch?: string,
 * }} deps
 * @returns {{ ok: true, warning?: string } | { ok: false, message: string }}
 */
export function checkAbi({ nodeVersion, loadNativeAddon, openNativeDatabase, platform = process.platform, arch = process.arch }) {
  // Phase 1: version-range check. Runs before any native code is loaded.
  const match = nodeVersion.match(/^v?(\d+)/);
  const major = match ? parseInt(match[1], 10) : 0;

  const minorMatch = nodeVersion.match(/^v?22\.(\d+)/);
  if (major === 22 && minorMatch && Number(minorMatch[1]) < 14) {
    return {
      ok: false,
      message: box([
        "Node 22.14.0 or newer is required in the Node 22 line.",
        `Current: ${nodeVersion}`,
        "",
        "The SQLite binding requires Node-API 10.",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  if (major < SUPPORTED_MAJORS[0]) {
    return {
      ok: false,
      message: box([
        "@openrig/cli requires Node.js 22 or 24 (LTS).",
        `Current: ${nodeVersion}`,
        "",
        "Node 20 is no longer supported: the SQLite binding",
        "(better-sqlite3 13) crashes when it opens a database there.",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  if (major % 2 !== 0) {
    return {
      ok: false,
      message: box([
        "@openrig/cli does not support odd-numbered Node releases.",
        `Current: ${nodeVersion}`,
        "",
        "Supported: Node.js 22 and 24 (LTS).",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  // Even majors above the supported range are untested, not refused.
  const warning = SUPPORTED_MAJORS.includes(major)
    ? undefined
    : box([
        `Node ${major} is untested with @openrig/cli.`,
        `Current: ${nodeVersion}`,
        "",
        "Supported: Node.js 22 and 24 (LTS). The SQLite check below",
        "passed, but other behavior on this Node is unverified.",
      ]);

  // Phase 2: load the package (packaging / permission problems). better-sqlite3 13 loads its native binary
  // lazily, on the first database open, so this step can't see a missing or damaged binary: phase 3 does.
  try {
    loadNativeAddon();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message:
        box([
          "better-sqlite3 failed to load.",
          `Current: ${nodeVersion}`,
          "",
          ...FIX_REINSTALL,
        ]) + `  Detail: ${detail}\n`,
    };
  }

  // Phase 3: open an in-memory database. Loading alone does not prove the
  // binding works (Node 20 + better-sqlite3 13 loads, then segfaults here).
  if (openNativeDatabase) {
    const opened = openNativeDatabase();
    // The check's own child process couldn't start (a sandbox can refuse it). That says nothing about the binding,
    // which loaded, so it isn't a rebuild: say the open wasn't checked.
    if (!opened.ok && opened.notRun) {
      const lines = [
        "better-sqlite3 loaded, but the database check couldn't run:",
        "it couldn't start a Node process here, which a sandbox can",
        "block. Opening a database was not checked.",
      ];
      if (warning) lines.push("", `Node ${major} is also untested with @openrig/cli.`);
      return { ok: true, warning: box(lines) + `  Detail: ${opened.detail}\n` };
    }
    if (!opened.ok) {
      const target = `${platform}-${arch}`;
      const prebuilt = PREBUILT_PLATFORMS.includes(platform) && PREBUILT_ARCHS.includes(arch);
      let lines;
      if (opened.code === "MODULE_NOT_FOUND" && opened.detail.includes("better_sqlite3.node")) {
        lines = prebuilt
          ? [`The native binary for ${target} is missing from`, "better-sqlite3, so the install is incomplete.", "", ...FIX_REINSTALL]
          : [`better-sqlite3 13 has no binary for ${target}:`, "it ships them for Linux, macOS and Windows on x64",
            "and arm64, and OpenRig needs one of those."];
      } else if (opened.code === "ERR_DLOPEN_FAILED") {
        lines = [`The native binary for ${target} in better-sqlite3`, "could not be loaded (damaged, or built for another system).",
          "", ...FIX_REINSTALL, "",
          "On Linux, if the detail below names a GLIBC_ version,", "reinstalling won't help: this binary needs glibc 2.34",
          "or later. If it names GLIBCXX_, the system's C++ library", "(libstdc++) is older than this binary needs, and",
          "reinstalling won't help either: update libstdc++."];
      } else {
        lines = ["better-sqlite3 loaded but could not open a database.", `Current: ${nodeVersion} on ${target}`, "", ...FIX_REINSTALL,
          "If that fails, use Node 22 or 24."];
      }
      return { ok: false, message: box(lines) + `  Detail: ${opened.detail}\n` };
    }
  }

  return warning ? { ok: true, warning } : { ok: true };
}

/**
 * Open an in-memory database in a child process, so a native crash
 * (e.g. SIGSEGV) is observed as a signal instead of killing this script.
 * @param {string} addonPath absolute path resolved from this package
 */
const PROBE_ERROR = "check-abi-error ";

export function openInChildProcess(addonPath, spawnSync) {
  // An error thrown in the child is reported on one marked stderr line with its code, which tells a missing
  // binary (MODULE_NOT_FOUND) from one that can't be loaded (ERR_DLOPEN_FAILED); a crash still shows as a signal.
  const probe =
    `try {` +
    `const Database = require(${JSON.stringify(addonPath)});` +
    `const db = new Database(":memory:");` +
    `db.prepare("select sqlite_version() as v").get();` +
    `db.close();` +
    `} catch (e) {` +
    `process.stderr.write(${JSON.stringify(PROBE_ERROR)} + JSON.stringify({ code: e && e.code, message: String(e && e.message || e).split("\\n")[0] }) + "\\n");` +
    `process.exit(1);` +
    `}`;
  const result = spawnSync(process.execPath, ["-e", probe], {
    encoding: "utf8",
    timeout: 30_000,
  });
  // The child was refused permission to start (EPERM or EACCES, as in a sandbox): nothing was opened, so nothing
  // failed to open. Any other error, such as a timeout, still counts as a failed open.
  if (result.error) {
    const code = /** @type {NodeJS.ErrnoException} */ (result.error).code;
    return { ok: false, ...(code === "EPERM" || code === "EACCES" ? { notRun: true } : {}), detail: result.error.message };
  }
  if (result.signal) return { ok: false, detail: `database open was killed by ${result.signal}` };
  if (result.status !== 0) {
    const marked = (result.stderr || "").split("\n").find((line) => line.startsWith(PROBE_ERROR));
    if (marked) {
      try {
        const { code, message } = JSON.parse(marked.slice(PROBE_ERROR.length));
        return { ok: false, ...(typeof code === "string" ? { code } : {}), detail: String(message) };
      } catch { /* Not our line after all: fall through to the stderr tail. */ }
    }
    const stderr = (result.stderr || "").trim().split("\n").slice(-3).join(" ");
    return { ok: false, detail: `database open exited ${result.status}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true };
}

// --- Run when executed as postinstall script ---
let isMain = false;
try {
  isMain = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch { /* Imported without an existing entry file. */ }

if (isMain) {
  const { createRequire } = await import("node:module");
  const { spawnSync } = await import("node:child_process");
  const require = createRequire(import.meta.url);

  const result = checkAbi({
    nodeVersion: process.version,
    loadNativeAddon: () => require("better-sqlite3"),
    openNativeDatabase: () => openInChildProcess(require.resolve("better-sqlite3"), spawnSync),
  });

  if (!result.ok) {
    console.error(result.message);
    process.exitCode = 1;
  } else if (result.warning) {
    console.error(result.warning);
  }
}
